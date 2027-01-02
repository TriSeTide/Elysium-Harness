#!/usr/bin/env node
/**
 * P0 mock Ayla Pet Gateway.
 *
 * This is a dependency-free local spike of the control plane described in
 * docs/architecture/devouring-ouroboros.zh.md §6-§9:
 * - one active Placement with a short lease and a monotonic epoch;
 * - host long-poll command delivery and result acknowledgement;
 * - capability grants for pet pose/say, pet move, whole-desktop screenshot and
 *   whole-desktop click;
 * - Ayla-side inbox events for the DSH plugin's inbound adapter;
 * - MCP tool calls over a local HTTP endpoint.
 *
 * It is deliberately loopback-only and single-process. It is not a production
 * gateway: there is no TLS, database, multi-tenant auth, or durable queue.
 */
import http from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

export const ALL_CAPABILITIES = Object.freeze([
  'pet.pose',
  'pet.say',
  'pet.move',
  'screen.read',
  'desktop.input',
])
export const L0_CAPABILITIES = Object.freeze(['pet.pose', 'pet.say'])
export const L1_CAPABILITIES = Object.freeze([...L0_CAPABILITIES, 'pet.move', 'screen.read'])
export const L2_CAPABILITIES = Object.freeze([...L1_CAPABILITIES, 'desktop.input'])
export const POSES = Object.freeze(['idle', 'wave', 'happy', 'think', 'sleep', 'nod'])

const MAX_BODY_BYTES = 8 * 1024 * 1024
const MAX_TEXT_BYTES = 512
const HOST_ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/

function now() {
  return Date.now()
}

function json(res, status, body) {
  const data = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  })
  res.end(data)
}

function fail(res, status, code, message) {
  json(res, status, { ok: false, error: { code, message } })
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { status: 413, code: 'body_too_large' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {})
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { status: 400, code: 'invalid_json' }))
      }
    })
    req.on('error', reject)
  })
}

function bearer(req) {
  const value = req.headers.authorization
  if (typeof value !== 'string' || !value.startsWith('Bearer ')) return ''
  return value.slice(7).trim()
}

function nonNegInt(value, fallback = 0) {
  const n = Number(value)
  return Number.isInteger(n) && n >= 0 ? n : fallback
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/**
 * Start the P0 gateway.
 * @param {{port?: number, host?: string, ttlMs?: number, mcpToken?: string, adminToken?: string, eventToken?: string, pollWaitMs?: number}} options
 */
export async function createGateway(options = {}) {
  const host = options.host ?? '127.0.0.1'
  const requestedPort = options.port ?? 8787
  const ttlMs = options.ttlMs ?? 45_000
  const pollWaitMs = options.pollWaitMs ?? 20_000
  const mcpToken = options.mcpToken ?? process.env.PET_MCP_TOKEN ?? 'p0-mcp-token'
  const adminToken = options.adminToken ?? process.env.PET_ADMIN_TOKEN ?? 'p0-admin-token'
  const eventToken = options.eventToken ?? process.env.PET_EVENT_TOKEN ?? mcpToken
  const commandTimeoutOverride = Number.isFinite(options.commandTimeoutMs) ? options.commandTimeoutMs : undefined

  const pet = {
    petId: options.petId ?? 'p0-pet',
    state: 'resting', // resting | active
    hostId: null,
    epoch: 0,
    leaseExpiresAt: 0,
    grantedCaps: [],
    capabilities: [],
  }
  const hosts = new Map()
  const commands = []
  const pending = new Map()
  const hostWaiters = new Set()
  const events = []
  let commandSeq = 0
  let eventSeq = 0
  const eventWaiters = new Set()
  let leaseTimer = null
  let closed = false

  function publicState() {
    const activeHost = pet.hostId === null ? undefined : hosts.get(pet.hostId)
    return {
      petId: pet.petId,
      state: pet.state,
      hostId: pet.hostId,
      hostName: activeHost?.name ?? null,
      epoch: pet.epoch,
      leaseExpiresAt: pet.leaseExpiresAt,
      grantedCaps: [...pet.grantedCaps],
      capabilities: [...pet.capabilities],
      serverTime: now(),
    }
  }

  function pushEvent(type, payload) {
    const event = {
      seq: ++eventSeq,
      eventId: `${pet.petId}:${eventSeq}`,
      type,
      payload,
      createdAt: new Date().toISOString(),
    }
    events.push(event)
    if (events.length > 500) events.splice(0, events.length - 500)
    for (const waiter of [...eventWaiters]) {
      if (waiter.since < event.seq) {
        clearTimeout(waiter.timer)
        eventWaiters.delete(waiter)
        json(waiter.res, 200, { ok: true, events: events.filter((item) => item.seq > waiter.since), nextSince: eventSeq })
      }
    }
    return event
  }

  function rejectHostWaiters(reason) {
    for (const waiter of [...hostWaiters]) {
      clearTimeout(waiter.timer)
      hostWaiters.delete(waiter)
      json(waiter.res, 200, { ok: true, revoked: true, reason, state: publicState(), commands: [] })
    }
  }

  function cancelPending(reason) {
    for (const command of commands) {
      if (command.cancelled) continue
      const resolve = pending.get(command.commandId)
      if (!resolve) continue
      command.cancelled = true
      pending.delete(command.commandId)
      resolve({
        ok: false,
        error: {
          code: 'stale_epoch',
          message: `命令所属 epoch ${command.epoch} 已失效（${reason}）`,
          commandId: command.commandId,
        },
      })
    }
  }

  function expireLease() {
    if (pet.state === 'active' && pet.leaseExpiresAt <= now()) {
      if (leaseTimer) {
        clearTimeout(leaseTimer)
        leaseTimer = null
      }
      pet.state = 'resting'
      pet.hostId = null
      pet.epoch += 1
      pet.leaseExpiresAt = 0
      pet.grantedCaps = []
      pet.capabilities = []
      cancelPending('lease_expired')
      rejectHostWaiters('lease_expired')
      pushEvent('placement', { state: 'resting', reason: 'lease_expired', epoch: pet.epoch })
    }
  }

  function armLeaseTimer() {
    if (leaseTimer) {
      clearTimeout(leaseTimer)
      leaseTimer = null
    }
    if (pet.state !== 'active') return
    const delay = Math.max(0, pet.leaseExpiresAt - now()) + 10
    leaseTimer = setTimeout(() => {
      leaseTimer = null
      expireLease()
      if (pet.state === 'active') armLeaseTimer()
    }, delay)
    leaseTimer.unref?.()
  }

  function requireCapability(cap) {
    if (!pet.grantedCaps.includes(cap)) {
      return { ok: false, error: { code: 'capability_denied', message: `缺少能力授权：${cap}` } }
    }
    return null
  }

  function queueCommand(hostId, epoch, method, params, timeoutMs) {
    const effectiveTimeoutMs = commandTimeoutOverride ?? timeoutMs
    expireLease()
    if (pet.state !== 'active') {
      return Promise.resolve({ ok: false, error: { code: 'not_placed', message: '妖精当前不在任何宿主上' } })
    }
    if (pet.hostId !== hostId || pet.epoch !== epoch) {
      return Promise.resolve({ ok: false, error: { code: 'stale_epoch', message: '宿主或 epoch 已失效' } })
    }
    const command = {
      seq: ++commandSeq,
      commandId: randomUUID(),
      hostId,
      epoch,
      method,
      params,
      createdAt: now(),
      settled: false,
    }
    commands.push(command)
    if (commands.length > 500) commands.splice(0, commands.length - 500)
    const promise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!pending.has(command.commandId)) return
        pending.delete(command.commandId)
        resolve({
          ok: false,
          error: {
            code: 'timeout_unknown',
            message: `宿主在 ${effectiveTimeoutMs}ms 内未返回结果；不要盲目重试非幂等动作`,
            commandId: command.commandId,
          },
        })
      }, effectiveTimeoutMs)
      pending.set(command.commandId, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
    })
    // Wake long polling hosts with the next command.
    for (const waiter of [...hostWaiters]) {
      if (waiter.hostId !== hostId || waiter.since >= command.seq) continue
      clearTimeout(waiter.timer)
      hostWaiters.delete(waiter)
      json(waiter.res, 200, {
        ok: true,
        revoked: false,
        state: publicState(),
        commands: commands.filter((item) => item.hostId === hostId && item.epoch === pet.epoch && item.seq > waiter.since),
      })
    }
    return promise
  }

  async function handleTool(name, args) {
    expireLease()
    if (name === 'pet_state') {
      return { ok: true, result: publicState() }
    }
    if (pet.state !== 'active') {
      return { ok: false, error: { code: 'not_placed', message: '妖精当前不在任何宿主上' } }
    }
    if (name === 'pet_pose') {
      const denied = requireCapability('pet.pose')
      if (denied) return denied
      if (typeof args.pose !== 'string' || !POSES.includes(args.pose)) {
        return { ok: false, error: { code: 'invalid_args', message: `pose 必须是 ${POSES.join('/')} 之一` } }
      }
      return queueCommand(pet.hostId, pet.epoch, 'pet_pose', { pose: args.pose }, 8_000)
    }
    if (name === 'pet_say') {
      const denied = requireCapability('pet.say')
      if (denied) return denied
      const text = typeof args.text === 'string' ? args.text.trim() : ''
      if (text === '' || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
        return { ok: false, error: { code: 'invalid_args', message: `text 必须非空且不超过 ${MAX_TEXT_BYTES} 字节` } }
      }
      return queueCommand(pet.hostId, pet.epoch, 'pet_say', { text }, 8_000)
    }
    if (name === 'pet_move') {
      const denied = requireCapability('pet.move')
      if (denied) return denied
      const x = Number(args.x)
      const y = Number(args.y)
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
        return { ok: false, error: { code: 'invalid_args', message: 'x、y 必须是 0 到 1 的归一化坐标' } }
      }
      return queueCommand(pet.hostId, pet.epoch, 'pet_move', { x, y }, 8_000)
    }
    if (name === 'pet_look') {
      const denied = requireCapability('screen.read')
      if (denied) return denied
      return queueCommand(pet.hostId, pet.epoch, 'pet_look', {}, 20_000)
    }
    if (name === 'desktop_click') {
      const denied = requireCapability('desktop.input')
      if (denied) return denied
      const x = Number(args.x)
      const y = Number(args.y)
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
        return { ok: false, error: { code: 'invalid_args', message: 'x、y 必须是非负截图坐标' } }
      }
      const button = args.button === 'right' ? 'right' : 'left'
      const count = args.count === 2 ? 2 : 1
      return queueCommand(pet.hostId, pet.epoch, 'desktop_click', { x, y, button, count }, 15_000)
    }
    return { ok: false, error: { code: 'unknown_tool', message: `未知工具：${name}` } }
  }

  function authAdmin(req) {
    const token = bearer(req)
    return token !== '' && (token === adminToken || token === mcpToken)
  }

  async function route(req, res, url) {
    const pathname = url.pathname
    if (req.method === 'GET' && pathname === '/health') {
      json(res, 200, { ok: true, gateway: 'p0', state: pet.state, epoch: pet.epoch })
      return
    }
    if (req.method === 'POST' && pathname === '/host/register') {
      const body = await readJson(req)
      const hostId = String(body.hostId ?? '')
      if (!HOST_ID_PATTERN.test(hostId)) {
        fail(res, 400, 'invalid_args', 'hostId 只允许 1-64 位字母、数字、点、下划线和连字符')
        return
      }
      const capabilities = isStringArray(body.capabilities)
        ? body.capabilities.filter((item) => ALL_CAPABILITIES.includes(item))
        : []
      const hostToken = randomBytes(24).toString('hex')
      const existing = hosts.get(hostId)
      hosts.set(hostId, {
        hostId,
        name: typeof body.name === 'string' ? body.name.slice(0, 128) : hostId,
        capabilities,
        token: hostToken,
        lastSeen: now(),
        registeredAt: existing?.registeredAt ?? now(),
      })
      // A restarted host must not replay commands it never received.
      const resumeSeq = commandSeq
      json(res, 200, {
        ok: true,
        hostId,
        hostToken,
        commandSeq: resumeSeq,
        state: publicState(),
      })
      return
    }
    const hostToken = bearer(req)
    const hostRecord = [...hosts.values()].find((item) => item.token === hostToken)
    if (hostRecord) hostRecord.lastSeen = now()

    if (req.method === 'POST' && pathname === '/host/heartbeat') {
      if (!hostRecord) {
        fail(res, 401, 'unauthorized', '宿主令牌无效')
        return
      }
      expireLease()
      if (pet.state === 'active' && pet.hostId === hostRecord.hostId) {
        pet.leaseExpiresAt = now() + ttlMs
        armLeaseTimer()
      }
      json(res, 200, {
        ok: true,
        leaseOk: pet.state === 'active' && pet.hostId === hostRecord.hostId,
        state: publicState(),
      })
      return
    }
    if (req.method === 'GET' && pathname === '/host/poll') {
      if (!hostRecord) {
        fail(res, 401, 'unauthorized', '宿主令牌无效')
        return
      }
      expireLease()
      if (pet.state !== 'active' || pet.hostId !== hostRecord.hostId) {
        json(res, 200, { ok: true, revoked: true, reason: 'not_placed', state: publicState(), commands: [] })
        return
      }
      const since = nonNegInt(url.searchParams.get('since'), 0)
      const wait = Math.min(25_000, Math.max(0, Number(url.searchParams.get('wait')) || pollWaitMs))
      const available = commands.filter(
        (item) => item.hostId === hostRecord.hostId && item.epoch === pet.epoch && item.seq > since,
      )
      if (available.length > 0 || wait === 0) {
        json(res, 200, { ok: true, revoked: false, state: publicState(), commands: available })
        return
      }
      const waiter = {
        hostId: hostRecord.hostId,
        since,
        res,
        timer: undefined,
      }
      waiter.timer = setTimeout(() => {
        hostWaiters.delete(waiter)
        expireLease()
        if (pet.state !== 'active' || pet.hostId !== hostRecord.hostId) {
          json(res, 200, { ok: true, revoked: true, state: publicState(), commands: [] })
          return
        }
        json(res, 200, { ok: true, revoked: false, state: publicState(), commands: [] })
      }, wait)
      hostWaiters.add(waiter)
      res.on('close', () => {
        clearTimeout(waiter.timer)
        hostWaiters.delete(waiter)
      })
      return
    }
    if (req.method === 'POST' && pathname === '/host/results') {
      if (!hostRecord) {
        fail(res, 401, 'unauthorized', '宿主令牌无效')
        return
      }
      const body = await readJson(req)
      const command = commands.find((item) => item.commandId === body.commandId)
      if (!command || command.hostId !== hostRecord.hostId) {
        fail(res, 404, 'unknown_command', '命令不存在或不属于该宿主')
        return
      }
      if (command.cancelled || command.epoch !== pet.epoch || pet.state !== 'active' || pet.hostId !== hostRecord.hostId) {
        fail(res, 409, 'stale_epoch', '命令所属 epoch 已失效，宿主迟到结果被拒绝')
        return
      }
      const alreadySettled = command.settled
      command.settled = true
      command.result = {
        ok: body.ok === true,
        result: body.result,
        error: body.error,
      }
      const resolve = pending.get(command.commandId)
      if (resolve) {
        pending.delete(command.commandId)
        resolve(command.result)
      }
      json(res, 200, { ok: true, duplicate: alreadySettled })
      return
    }
    if (req.method === 'POST' && pathname === '/host/interactions') {
      if (!hostRecord) {
        fail(res, 401, 'unauthorized', '宿主令牌无效')
        return
      }
      expireLease()
      const body = await readJson(req)
      const type = typeof body.type === 'string' ? body.type.slice(0, 64) : ''
      if (type === '') {
        fail(res, 400, 'invalid_args', '缺少 interaction type')
        return
      }
      if (pet.state !== 'active' || pet.hostId !== hostRecord.hostId) {
        fail(res, 409, 'not_placed', '妖精不在此宿主上')
        return
      }
      const event = pushEvent('pet-interaction', {
        petId: pet.petId,
        hostId: hostRecord.hostId,
        epoch: pet.epoch,
        interaction: type,
        ...(typeof body.detail === 'object' && body.detail !== null ? { detail: body.detail } : {}),
        at: new Date().toISOString(),
      })
      json(res, 200, { ok: true, eventId: event.eventId, seq: event.seq })
      return
    }

    if (req.method === 'POST' && pathname === '/admin/place') {
      if (!authAdmin(req)) {
        fail(res, 401, 'unauthorized', '管理令牌无效')
        return
      }
      const body = await readJson(req)
      const hostId = String(body.hostId ?? '')
      const targetHost = hosts.get(hostId)
      if (!targetHost) {
        fail(res, 404, 'host_unknown', '目标宿主不存在或尚未注册')
        return
      }
      expireLease()
      if (pet.state === 'active' && pet.hostId !== hostId) {
        fail(res, 409, 'target_busy', '妖精当前在另一台宿主上，先休息或等租约过期')
        return
      }
      const requestedCaps = isStringArray(body.caps) ? body.caps : L0_CAPABILITIES
      if (requestedCaps.some((cap) => !ALL_CAPABILITIES.includes(cap))) {
        fail(res, 400, 'invalid_args', '包含未知能力')
        return
      }
      const caps = [...new Set(requestedCaps)]
      cancelPending('replaced')
      pet.state = 'active'
      pet.hostId = hostId
      pet.epoch += 1
      pet.leaseExpiresAt = now() + ttlMs
      pet.grantedCaps = caps
      pet.capabilities = [...targetHost.capabilities]
      armLeaseTimer()
      rejectHostWaiters('epoch_changed')
      pushEvent('placement', { state: 'active', hostId, epoch: pet.epoch, grantedCaps: caps })
      json(res, 200, { ok: true, state: publicState() })
      return
    }
    if (req.method === 'POST' && pathname === '/admin/grant') {
      if (!authAdmin(req)) {
        fail(res, 401, 'unauthorized', '管理令牌无效')
        return
      }
      const body = await readJson(req)
      if (!isStringArray(body.caps) || body.caps.some((cap) => !ALL_CAPABILITIES.includes(cap))) {
        fail(res, 400, 'invalid_args', 'caps 必须是已知能力数组')
        return
      }
      expireLease()
      if (pet.state !== 'active') {
        fail(res, 409, 'not_placed', '妖精当前不在宿主上')
        return
      }
      pet.grantedCaps = [...new Set(body.caps)]
      json(res, 200, { ok: true, state: publicState() })
      return
    }
    if (req.method === 'POST' && pathname === '/admin/rest') {
      if (!authAdmin(req)) {
        fail(res, 401, 'unauthorized', '管理令牌无效')
        return
      }
      cancelPending('owner_rest')
      pet.state = 'resting'
      pet.hostId = null
      pet.epoch += 1
      pet.leaseExpiresAt = 0
      pet.grantedCaps = []
      pet.capabilities = []
      armLeaseTimer()
      rejectHostWaiters('rest')
      pushEvent('placement', { state: 'resting', reason: 'owner_rest', epoch: pet.epoch })
      json(res, 200, { ok: true, state: publicState() })
      return
    }
    if (req.method === 'POST' && pathname === '/admin/message') {
      if (!authAdmin(req)) {
        fail(res, 401, 'unauthorized', '管理令牌无效')
        return
      }
      const body = await readJson(req)
      const text = typeof body.text === 'string' ? body.text.trim() : ''
      if (text === '' || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
        fail(res, 400, 'invalid_args', `text 必须非空且不超过 ${MAX_TEXT_BYTES} 字节`)
        return
      }
      const from = typeof body.from === 'string' ? body.from.slice(0, 128) : 'owner'
      const event = pushEvent('pet-message', {
        petId: pet.petId,
        from,
        text,
        messageId: randomUUID(),
        at: new Date().toISOString(),
      })
      json(res, 200, { ok: true, eventId: event.eventId, seq: event.seq })
      return
    }
    if (req.method === 'GET' && pathname === '/events') {
      const token = bearer(req)
      if (token === '' || (token !== eventToken && token !== adminToken && token !== mcpToken)) {
        fail(res, 401, 'unauthorized', '事件令牌无效')
        return
      }
      const since = nonNegInt(url.searchParams.get('since'), 0)
      const wait = Math.min(25_000, Math.max(0, Number(url.searchParams.get('wait')) || 0))
      const available = events.filter((event) => event.seq > since)
      if (available.length > 0 || wait === 0) {
        json(res, 200, { ok: true, events: available, nextSince: eventSeq })
        return
      }
      const waiter = { since, res, timer: undefined }
      waiter.timer = setTimeout(() => {
        eventWaiters.delete(waiter)
        json(res, 200, { ok: true, events: [], nextSince: eventSeq })
      }, wait)
      eventWaiters.add(waiter)
      res.on('close', () => {
        clearTimeout(waiter.timer)
        eventWaiters.delete(waiter)
      })
      return
    }
    if (req.method === 'GET' && pathname === '/state') {
      if (!authAdmin(req)) {
        fail(res, 401, 'unauthorized', '管理令牌无效')
        return
      }
      expireLease()
      json(res, 200, { ok: true, state: publicState() })
      return
    }
    if (req.method === 'POST' && pathname === '/mcp/tool') {
      if (bearer(req) !== mcpToken) {
        fail(res, 401, 'unauthorized', 'MCP 令牌无效')
        return
      }
      const body = await readJson(req)
      const result = await handleTool(String(body.name ?? ''), body.arguments && typeof body.arguments === 'object' ? body.arguments : {})
      json(res, 200, result)
      return
    }
    fail(res, 404, 'not_found', '未知端点')
  }

  const server = http.createServer((req, res) => {
    if (closed) {
      fail(res, 503, 'closed', 'gateway 已关闭')
      return
    }
    let url
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      fail(res, 400, 'invalid_url', '无效 URL')
      return
    }
    route(req, res, url).catch((error) => {
      const status = typeof error?.status === 'number' ? error.status : 500
      const code = typeof error?.code === 'string' ? error.code : 'internal_error'
      if (!res.headersSent) fail(res, status, code, error instanceof Error ? error.message : String(error))
      else res.end()
    })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(requestedPort, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : requestedPort

  return {
    port,
    url: `http://${host}:${port}`,
    tokens: { mcpToken, adminToken, eventToken },
    state: publicState,
    events: () => events.slice(),
    commands: () => commands.map(({ resolve, ...rest }) => rest),
    async close() {
      closed = true
      for (const waiter of [...hostWaiters]) clearTimeout(waiter.timer)
      hostWaiters.clear()
      for (const waiter of [...eventWaiters]) clearTimeout(waiter.timer)
      eventWaiters.clear()
      if (leaseTimer) {
        clearTimeout(leaseTimer)
        leaseTimer = null
      }
      for (const resolve of pending.values()) {
        resolve({ ok: false, error: { code: 'gateway_closed', message: 'gateway 已关闭' } })
      }
      pending.clear()
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

async function main() {
  const portArg = process.argv.find((arg) => arg.startsWith('--port='))
  const port = portArg ? Number(portArg.slice('--port='.length)) : Number(process.env.PET_PORT ?? 8787)
  const gateway = await createGateway({ port })
  process.stdout.write(`P0 pet gateway listening on ${gateway.url}\n`)
  process.stdout.write(`MCP token: ${gateway.tokens.mcpToken}\n`)
  process.stdout.write(`Admin token: ${gateway.tokens.adminToken}\n`)
  const shutdown = async () => {
    await gateway.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
    process.exit(1)
  })
}
