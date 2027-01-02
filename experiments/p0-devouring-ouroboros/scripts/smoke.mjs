#!/usr/bin/env node
/**
 * P0 smoke: gateway + MCP stdio + a simulated host.
 *
 * This validates placement/lease/epoch, capability denial, MCP initialize/
 * tools/list/tools/call, long-poll command delivery, image results, click
 * results, timeout_unknown and inbound event publication. It does not start
 * Electron or touch the real desktop.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import readline from 'node:readline'
import { createGateway, L0_CAPABILITIES, L2_CAPABILITIES } from '../src/gateway.mjs'

const MCP_SERVER = fileURLToPath(new URL('../src/mcp-server.mjs', import.meta.url))
const MCP_TOKEN = 'smoke-mcp-token'
const ADMIN_TOKEN = 'smoke-admin-token'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function post(url, token, path, body) {
  const response = await fetch(url + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body ?? {}),
  })
  const data = await response.json()
  return { status: response.status, data }
}

async function get(url, token, path) {
  const response = await fetch(url + path, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })
  return { status: response.status, data: await response.json() }
}

function spawnMcp(gatewayUrl) {
  const child = spawn(process.execPath, [MCP_SERVER], {
    env: { ...process.env, PET_GATEWAY_URL: gatewayUrl, PET_MCP_TOKEN: MCP_TOKEN },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const pending = new Map()
  const lines = readline.createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    if (!line.trim()) return
    const message = JSON.parse(line)
    const resolver = pending.get(message.id)
    if (resolver) {
      pending.delete(message.id)
      resolver(message)
    }
  })
  child.stderr.on('data', (chunk) => process.stderr.write(`[mcp stderr] ${chunk}`))
  let nextId = 1
  return {
    child,
    request(method, params = {}) {
      const id = nextId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`MCP timeout for ${method}`))
        }, 10_000)
        pending.set(id, (message) => {
          clearTimeout(timer)
          resolve(message)
        })
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    },
  }
}

function parseToolResult(response) {
  assert.equal(response.error, undefined, `unexpected JSON-RPC error: ${JSON.stringify(response.error)}`)
  const text = response.result?.content?.find((item) => item.type === 'text')?.text ?? ''
  let parsed = null
  try { parsed = JSON.parse(text) } catch {}
  return { result: response.result, text, parsed }
}

async function main() {
  const gateway = await createGateway({
    port: 0,
    ttlMs: 1500,
    commandTimeoutMs: 500,
    mcpToken: MCP_TOKEN,
    adminToken: ADMIN_TOKEN,
  })
  const mcp = spawnMcp(gateway.url)
  let simulatorRunning = true
  let simulatorToken = ''
  let lastSeq = 0
  let commandLog = []

  try {
    const init = await mcp.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'p0-smoke', version: '0.0.1' },
    })
    assert.equal(init.result.serverInfo.name, 'ayla-pet')
    mcp.notify('notifications/initialized')
    const tools = await mcp.request('tools/list')
    const toolNames = tools.result.tools.map((tool) => tool.name)
    for (const name of ['pet_state', 'pet_pose', 'pet_say', 'pet_move', 'pet_look', 'desktop_click']) {
      assert.ok(toolNames.includes(name), `missing tool ${name}`)
    }
    console.log('PASS MCP initialize / tools/list:', toolNames.join(', '))

    const resting = parseToolResult(await mcp.request('tools/call', { name: 'pet_state', arguments: {} }))
    assert.equal(resting.parsed.state, 'resting')
    console.log('PASS pet_state before placement:', resting.parsed.state)

    const registration = await post(gateway.url, '', '/host/register', {
      hostId: 'sim-host',
      name: 'Simulated Windows Host',
      capabilities: ['pet.pose', 'pet.say', 'pet.move', 'screen.read', 'desktop.input'],
    })
    assert.equal(registration.status, 200)
    simulatorToken = registration.data.hostToken
    lastSeq = registration.data.commandSeq

    async function simulatorLoop() {
      while (simulatorRunning) {
        try {
          const response = await fetch(`${gateway.url}/host/poll?since=${lastSeq}&wait=1000`, {
            headers: { authorization: `Bearer ${simulatorToken}` },
          })
          const data = await response.json()
          if (data.revoked) {
            await sleep(100)
            continue
          }
          for (const command of data.commands || []) {
            if (command.seq <= lastSeq) continue
            lastSeq = command.seq
            commandLog.push(command.method)
            let result
            if (command.method === 'pet_pose') result = { applied: true, pose: command.params.pose, epoch: command.epoch }
            else if (command.method === 'pet_say') result = { shown: true, text: command.params.text, epoch: command.epoch }
            else if (command.method === 'pet_look') result = {
              imageBase64: Buffer.from('fake-png').toString('base64'),
              mimeType: 'image/png',
              width: 1920,
              height: 1080,
              origin: { x: 0, y: 0 },
              displays: [{ device: 'SIM', primary: true, x: 0, y: 0, width: 1920, height: 1080 }],
              capturedAt: new Date().toISOString(),
            }
            else if (command.method === 'desktop_click') result = { clicked: true, screenX: command.params.x, screenY: command.params.y, epoch: command.epoch }
            else result = { ok: true }
            await post(gateway.url, simulatorToken, '/host/results', { commandId: command.commandId, ok: true, result })
          }
        } catch {
          await sleep(100)
        }
      }
    }
    const simPromise = simulatorLoop()

    const place = await post(gateway.url, ADMIN_TOKEN, '/admin/place', { hostId: 'sim-host', caps: L0_CAPABILITIES })
    assert.equal(place.status, 200)
    assert.equal(place.data.state.state, 'active')
    console.log('PASS placement active epoch=', place.data.state.epoch, 'caps=', place.data.state.grantedCaps.join(','))

    const pose = parseToolResult(await mcp.request('tools/call', { name: 'pet_pose', arguments: { pose: 'wave' } }))
    assert.equal(pose.result.isError, false)
    assert.equal(pose.parsed.applied, true)
    const say = parseToolResult(await mcp.request('tools/call', { name: 'pet_say', arguments: { text: '你好，主人' } }))
    assert.equal(say.parsed.shown, true)
    console.log('PASS L0 pet_pose / pet_say round trip')

    const denied = parseToolResult(await mcp.request('tools/call', { name: 'pet_look', arguments: {} }))
    assert.equal(denied.result.isError, true)
    assert.match(denied.text, /capability_denied/)
    console.log('PASS capability denial for pet_look without screen.read')

    const grant = await post(gateway.url, ADMIN_TOKEN, '/admin/grant', { caps: L2_CAPABILITIES })
    assert.equal(grant.status, 200)
    const lookResponse = await mcp.request('tools/call', { name: 'pet_look', arguments: {} })
    const look = parseToolResult(lookResponse)
    assert.equal(look.result.isError, false)
    assert.ok(look.result.content.some((item) => item.type === 'image' && item.mimeType === 'image/png'))
    assert.equal(look.result.structuredContent.width, 1920)
    const click = parseToolResult(await mcp.request('tools/call', {
      name: 'desktop_click',
      arguments: { x: 100, y: 120, button: 'left', count: 1 },
    }))
    assert.equal(click.result.isError, false)
    assert.equal(click.parsed.screenX, 100)
    console.log('PASS L1 pet_look image result and L2 desktop_click round trip')

    // Timeout: stop the simulator, place again so a new epoch accepts commands,
    // then call pet_say. The gateway must return timeout_unknown instead of
    // pretending success or retrying a non-idempotent action.
    simulatorRunning = false
    await simPromise
    await post(gateway.url, ADMIN_TOKEN, '/admin/rest', {})
    const replaced = await post(gateway.url, ADMIN_TOKEN, '/admin/place', { hostId: 'sim-host', caps: L2_CAPABILITIES })
    assert.equal(replaced.status, 200)
    const timedOut = parseToolResult(await mcp.request('tools/call', { name: 'pet_say', arguments: { text: '宿主没响应' } }))
    assert.equal(timedOut.result.isError, true)
    assert.match(timedOut.text, /timeout_unknown/)
    console.log('PASS timeout_unknown when host does not answer')

    const rest = await post(gateway.url, ADMIN_TOKEN, '/admin/rest', {})
    assert.equal(rest.data.state.state, 'resting')
    const afterRest = parseToolResult(await mcp.request('tools/call', { name: 'pet_pose', arguments: { pose: 'happy' } }))
    assert.equal(afterRest.result.isError, true)
    assert.match(afterRest.text, /not_placed/)
    console.log('PASS rest revokes placement; further tool call returns not_placed')

    const message = await post(gateway.url, ADMIN_TOKEN, '/admin/message', { from: 'owner', text: '在吗？' })
    assert.equal(message.data.ok, true)
    const events = await get(gateway.url, MCP_TOKEN, '/events?since=0&wait=0')
    assert.ok(events.data.events.some((event) => event.type === 'pet-message' && event.payload.text === '在吗？'))
    console.log('PASS pet-message appears on /events for inbound plugin')

    // Lease expiry: place, let the short TTL pass without a heartbeat, then
    // expect the state to become resting with an incremented epoch.
    const beforeExpiry = await post(gateway.url, ADMIN_TOKEN, '/admin/place', { hostId: 'sim-host', caps: L0_CAPABILITIES })
    const epochBefore = beforeExpiry.data.state.epoch
    await sleep(1700)
    const afterExpiry = await get(gateway.url, ADMIN_TOKEN, '/state')
    assert.equal(afterExpiry.data.state.state, 'resting')
    assert.equal(afterExpiry.data.state.epoch, epochBefore + 1)
    console.log('PASS lease expiry hides placement and increments epoch (', epochBefore, '->', afterExpiry.data.state.epoch, ')')

    console.log('P0 gateway/MCP smoke PASSED. Commands delivered:', commandLog.join(', '))
  } finally {
    simulatorRunning = false
    mcp.child.stdin.end()
    mcp.child.kill()
    await gateway.close()
  }
}

main().catch((error) => {
  console.error('P0 smoke FAILED:', error)
  process.exitCode = 1
})
