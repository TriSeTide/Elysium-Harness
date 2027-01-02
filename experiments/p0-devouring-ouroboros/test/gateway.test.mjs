import assert from 'node:assert/strict'
import test from 'node:test'
import { createGateway, L0_CAPABILITIES } from '../src/gateway.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function post(url, token, pathname, body) {
  const response = await fetch(url + pathname, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body ?? {}),
  })
  return { status: response.status, data: await response.json() }
}

test('rest cancels pending command and rejects stale late host result', async () => {
  const mcpToken = 'stale-mcp'
  const adminToken = 'stale-admin'
  const gateway = await createGateway({
    port: 0,
    ttlMs: 30_000,
    commandTimeoutMs: 2_000,
    mcpToken,
    adminToken,
  })
  try {
    const registration = await post(gateway.url, '', '/host/register', { hostId: 'h1', name: 'H1', capabilities: L0_CAPABILITIES })
    assert.equal(registration.status, 200)
    const hostToken = registration.data.hostToken
    const placed = await post(gateway.url, adminToken, '/admin/place', { hostId: 'h1', caps: L0_CAPABILITIES })
    assert.equal(placed.status, 200)
    const epoch = placed.data.state.epoch

    const toolPromise = post(gateway.url, mcpToken, '/mcp/tool', { name: 'pet_say', arguments: { text: '迟到的回答' } })
    await sleep(100)
    const command = gateway.commands().find((item) => item.method === 'pet_say')
    assert.ok(command, 'expected a queued pet_say command')
    assert.equal(command.epoch, epoch)

    // Owner rests the pet before the host answers. The waiting MCP call must
    // resolve with stale_epoch, not wait for its timeout.
    const rest = await post(gateway.url, adminToken, '/admin/rest', {})
    assert.equal(rest.status, 200)
    const toolResult = await toolPromise
    assert.equal(toolResult.status, 200)
    assert.equal(toolResult.data.ok, false)
    assert.equal(toolResult.data.error.code, 'stale_epoch')

    const late = await post(gateway.url, hostToken, '/host/results', {
      commandId: command.commandId,
      ok: true,
      result: { shown: true },
    })
    assert.equal(late.status, 409)
    assert.equal(late.data.ok, false)
    assert.equal(late.data.error.code, 'stale_epoch')
  } finally {
    await gateway.close()
  }
})

test('lease expiry cancels a pending command with stale_epoch', async () => {
  const gateway = await createGateway({
    port: 0,
    ttlMs: 150,
    commandTimeoutMs: 5_000,
    mcpToken: 'lease-mcp',
    adminToken: 'lease-admin',
  })
  try {
    const registration = await post(gateway.url, '', '/host/register', { hostId: 'h2', name: 'H2', capabilities: L0_CAPABILITIES })
    assert.equal(registration.status, 200)
    await post(gateway.url, 'lease-admin', '/admin/place', { hostId: 'h2', caps: L0_CAPABILITIES })
    const started = Date.now()
    const toolResult = await post(gateway.url, 'lease-mcp', '/mcp/tool', { name: 'pet_pose', arguments: { pose: 'wave' } })
    assert.equal(toolResult.status, 200)
    assert.equal(toolResult.data.ok, false)
    assert.equal(toolResult.data.error.code, 'stale_epoch')
    assert.ok(Date.now() - started < 1_500, 'cancellation should not wait for the 5s command timeout')
  } finally {
    await gateway.close()
  }
})
