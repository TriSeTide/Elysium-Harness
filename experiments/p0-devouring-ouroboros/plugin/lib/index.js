/**
 * P0 DSH plugin spike for Devouring Ouroboros.
 *
 * This file is intentionally plain ESM so the spike can be mounted without a
 * full TypeScript build. The production plugin follows the ElyH spec with
 * Host + Client in one package, Daybreak managed/standalone modes, a settings
 * page, and tests.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const name = 'devouring-ouroboros-p0'
export const inject = ['mcpManager']
export const managedBy = 'daybreakSentinel'

const KIND_MESSAGE = 'devouring-ouroboros.pet-message'
const KIND_INTERACTION = 'devouring-ouroboros.pet-interaction'
const MCP_SERVER_NAME = 'ayla-pet'
const DEFAULT_GATEWAY = 'http://127.0.0.1:8787'
const MCP_SERVER_PATH = fileURLToPath(new URL('../../src/mcp-server.mjs', import.meta.url))

function log(ctx, message) {
  try {
    ctx?.logger?.info?.(`[devouring-ouroboros-p0] ${message}`)
  } catch {
    // The P0 plugin must not fail on an optional logger implementation.
  }
}

function eventText(event) {
  if (event.type === 'pet-interaction') {
    const interaction = event.payload?.interaction ?? 'interaction'
    return `[来源] Ayla 桌宠互动 · ${interaction} · ${event.payload?.hostId ?? ''}\n用户与桌宠发生了 ${interaction} 互动。`
  }
  const from = event.payload?.from ?? 'owner'
  const text = event.payload?.text ?? ''
  return `[来源] Ayla 妖精消息 · 发送者 ${from} · 消息 ${event.payload?.messageId ?? event.eventId}\n${text}`
}

function eventKind(event) {
  return event.type === 'pet-interaction' ? KIND_INTERACTION : KIND_MESSAGE
}

function eventSummary(event) {
  if (event.type === 'pet-interaction') return `桌宠互动 · ${event.payload?.interaction ?? 'unknown'}`
  return `妖精消息 · ${event.payload?.from ?? 'owner'}`
}

function readCursor(stateDir) {
  if (!stateDir) return 0
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, 'p0-state.json'), 'utf8'))
    return Number.isInteger(parsed.cursor) && parsed.cursor >= 0 ? parsed.cursor : 0
  } catch {
    return 0
  }
}

function writeCursor(stateDir, cursor) {
  if (!stateDir) return
  try {
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, 'p0-state.json'), JSON.stringify({ version: 1, cursor }), 'utf8')
  } catch {
    // Cursor persistence is best-effort in P0.
  }
}

/**
 * Mount the P0 plugin.
 * @param {object} ctx - Cordis context carrying mcpManager.
 * @param {object} config - gatewayUrl, tokens, mode, targetSessionId, stateDir.
 */
export async function apply(ctx, config = {}) {
  const gatewayUrl = String(config.gatewayUrl ?? process.env.PET_GATEWAY_URL ?? DEFAULT_GATEWAY).replace(/\/+$/u, '')
  const mcpToken = String(config.mcpToken ?? process.env.PET_MCP_TOKEN ?? 'p0-mcp-token')
  const eventToken = String(config.eventToken ?? process.env.PET_EVENT_TOKEN ?? mcpToken)
  const mode = config.mode === 'managed' ? 'managed' : 'standalone'
  const targetSessionId = String(config.targetSessionId ?? '')
  const stateDir = config.stateDir ? String(config.stateDir) : ''
  const mcpManager = ctx.get('mcpManager')
  if (!mcpManager || typeof mcpManager.register !== 'function') {
    throw new Error('devouring-ouroboros-p0: 宿主没有 mcpManager，无法注册 Ayla pet MCP')
  }

  let disposed = false
  const cleanups = []
  const mcpEnv = {
    PET_GATEWAY_URL: gatewayUrl,
    PET_MCP_TOKEN: mcpToken,
  }
  const registerMcp = () => mcpManager.register(MCP_SERVER_NAME, {
    transport: 'stdio',
    command: process.execPath,
    args: [MCP_SERVER_PATH],
    cwd: dirname(MCP_SERVER_PATH),
    env: mcpEnv,
    startupTimeoutMs: 30_000,
  })
  if (typeof ctx.effect === 'function') {
    cleanups.push(ctx.effect(registerMcp, 'devouring-ouroboros-p0: MCP registration'))
  } else {
    cleanups.push(registerMcp())
  }

  let gate = null
  const kindDisposers = []
  if (mode === 'managed' && typeof ctx.inject === 'function') {
    ctx.inject(['daybreakSentinel'], (scope) => {
      const nextGate = scope.get('daybreakSentinel')
      if (!nextGate) return
      gate = nextGate
      const registerKinds = () => {
        kindDisposers.push(nextGate.registerContextKind({
          kind: KIND_MESSAGE,
          nameZh: '妖精消息',
          description: 'Ayla 侧给桌宠的消息；插件只负责唤醒与提供上下文。',
          activeByDefault: true,
          ttlMs: 10 * 60_000,
          maxBytes: 64 * 1024,
          maxQueueDepth: 64,
        }))
        kindDisposers.push(nextGate.registerContextKind({
          kind: KIND_INTERACTION,
          nameZh: '桌宠互动',
          description: '用户点击、双击、拖动桌宠产生的互动事件。',
          activeByDefault: false,
          ttlMs: 60_000,
          maxBytes: 16 * 1024,
          maxQueueDepth: 32,
        }))
      }
      if (nextGate.ready && typeof nextGate.ready.then === 'function') {
        nextGate.ready.then(() => { if (!disposed && gate === nextGate) registerKinds() }).catch(() => {})
      } else {
        registerKinds()
      }
      return () => {
        if (gate === nextGate) gate = null
        for (const dispose of kindDisposers.splice(0)) {
          try { dispose() } catch {}
        }
      }
    })
  }

  let cursor = readCursor(stateDir)
  const abortController = new AbortController()
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  async function deliver(event) {
    if (mode === 'managed' && gate && typeof gate.publish === 'function') {
      await gate.publish({
        kind: eventKind(event),
        source: 'devouring-ouroboros',
        summary: eventSummary(event),
        params: event.payload,
        content: [{ type: 'text', text: eventText(event) }],
        active: event.type === 'pet-message',
        dedupeKey: `devouring-ouroboros:${event.eventId}`,
        origin: { plugin: 'devouring-ouroboros', channel: 'ayla' },
      })
      return
    }
    if (mode === 'managed') {
      throw new Error('Daybreak-Sentinel 尚未就绪，managed 模式不降级')
    }
    const controller = ctx.get('sessionController')
    if (!targetSessionId || !controller || typeof controller.prompt !== 'function') {
      throw new Error('standalone 模式缺少 targetSessionId 或 sessionController')
    }
    await controller.prompt({
      requestId: `devouring-ouroboros-p0:${event.eventId}:${targetSessionId}`,
      sessionId: targetSessionId,
      mode: 'queue',
      content: [{ type: 'text', text: eventText(event) }],
    }, abortController.signal)
  }

  async function pollOnce() {
    const response = await fetch(`${gatewayUrl}/events?since=${cursor}&wait=20000`, {
      headers: { authorization: `Bearer ${eventToken}` },
      signal: abortController.signal,
    })
    if (!response.ok) throw new Error(`event poll HTTP ${response.status}`)
    const data = await response.json()
    if (!data?.ok) throw new Error('event poll returned ok=false')
    for (const event of data.events || []) {
      if (event.seq <= cursor) continue
      if (event.type === 'pet-message' || event.type === 'pet-interaction') {
        await deliver(event)
      }
      cursor = event.seq
      writeCursor(stateDir, cursor)
    }
    if (Number.isInteger(data.nextSince) && data.nextSince > cursor) {
      cursor = data.nextSince
      writeCursor(stateDir, cursor)
    }
  }

  async function pollLoop() {
    if (!readCursor(stateDir)) {
      // Start from the current gateway cursor so a new plugin does not replay
      // old spikes from a previous run. Production uses a durable ack cursor.
      try {
        const response = await fetch(`${gatewayUrl}/events?since=0&wait=0`, {
          headers: { authorization: `Bearer ${eventToken}` },
          signal: abortController.signal,
        })
        if (response.ok) {
          const data = await response.json()
          if (Number.isInteger(data.nextSince)) {
            cursor = data.nextSince
            writeCursor(stateDir, cursor)
          }
        }
      } catch {
        // Gateway may start after the plugin; pollOnce will retry.
      }
    }
    while (!disposed) {
      try {
        await pollOnce()
      } catch (error) {
        if (disposed) break
        log(ctx, `event poll error: ${error instanceof Error ? error.message : String(error)}`)
        await sleep(1500)
      }
    }
  }
  pollLoop().catch((error) => log(ctx, `poll loop stopped: ${error instanceof Error ? error.message : String(error)}`))

  return () => {
    disposed = true
    abortController.abort()
    for (const cleanup of cleanups) {
      try { cleanup?.() } catch {}
    }
  }
}
