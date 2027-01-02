import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createGateway } from '../src/gateway.mjs'
import { apply } from '../plugin/lib/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 5000, label = 'condition') {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return
    await sleep(25)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function makeCtx({ withManager = false } = {}) {
  const mcpRegistrations = []
  const kinds = []
  const published = []
  const prompts = []
  const cleanups = []
  const daybreak = {
    ready: Promise.resolve(),
    registerContextKind(registration) {
      kinds.push(registration)
      return () => {}
    },
    async publish(input) {
      published.push(input)
    },
  }
  const sessionController = {
    async prompt(request) {
      prompts.push(request)
    },
  }
  const services = {
    mcpManager: {
      register(name, entry) {
        mcpRegistrations.push({ name, entry })
        return () => {}
      },
    },
    sessionController,
    ...(withManager ? { daybreakSentinel: daybreak } : {}),
  }
  const ctx = {
    get(service) { return services[service] },
    effect(fn) {
      const dispose = fn()
      cleanups.push(dispose)
      return dispose
    },
    inject(names, callback) {
      if (names.includes('daybreakSentinel') && services.daybreakSentinel) {
        const scope = { get: (name) => services[name] }
        const dispose = callback(scope)
        if (typeof dispose === 'function') cleanups.push(dispose)
      }
    },
  }
  return { ctx, mcpRegistrations, kinds, published, prompts }
}

test('plugin registers ayla-pet MCP and delivers standalone pet-message to sessionController', async () => {
  const gateway = await createGateway({ port: 0, mcpToken: 'plugin-mcp', adminToken: 'plugin-admin' })
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'p0-plugin-'))
  const harness = makeCtx()
  try {
    const dispose = await apply(harness.ctx, {
      gatewayUrl: gateway.url,
      mcpToken: 'plugin-mcp',
      mode: 'standalone',
      targetSessionId: 'session-p0',
      stateDir,
    })
    assert.equal(harness.mcpRegistrations.length, 1)
    assert.equal(harness.mcpRegistrations[0].name, 'ayla-pet')
    assert.equal(harness.mcpRegistrations[0].entry.transport, 'stdio')
    assert.equal(harness.mcpRegistrations[0].entry.env.PET_GATEWAY_URL, gateway.url)
    assert.match(harness.mcpRegistrations[0].entry.args[0], /src[\\/]mcp-server\.mjs$/)
    await sleep(150)
    const sent = await fetch(`${gateway.url}/admin/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer plugin-admin' },
      body: JSON.stringify({ from: 'owner', text: '晚上好' }),
    })
    assert.equal(sent.status, 200)
    await waitFor(() => harness.prompts.length === 1, 3000, 'standalone prompt delivery')
    const prompt = harness.prompts[0]
    assert.equal(prompt.sessionId, 'session-p0')
    assert.equal(prompt.mode, 'queue')
    assert.match(prompt.content[0].text, /晚上好/)
    assert.match(prompt.content[0].text, /Ayla 妖精消息/)
    await dispose()
  } finally {
    await gateway.close()
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('plugin in managed mode registers kinds and publishes through daybreakSentinel', async () => {
  const gateway = await createGateway({ port: 0, mcpToken: 'plugin-mcp-2', adminToken: 'plugin-admin-2' })
  const harness = makeCtx({ withManager: true })
  try {
    const dispose = await apply(harness.ctx, {
      gatewayUrl: gateway.url,
      mcpToken: 'plugin-mcp-2',
      mode: 'managed',
    })
    await waitFor(() => harness.kinds.length >= 2, 3000, 'daybreak kind registration')
    assert.ok(harness.kinds.some((kind) => kind.kind === 'devouring-ouroboros.pet-message' && kind.nameZh === '妖精消息'))
    assert.ok(harness.kinds.some((kind) => kind.kind === 'devouring-ouroboros.pet-interaction' && kind.nameZh === '桌宠互动'))
    await sleep(150)
    const sent = await fetch(`${gateway.url}/admin/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer plugin-admin-2' },
      body: JSON.stringify({ from: 'owner', text: '在吗' }),
    })
    assert.equal(sent.status, 200)
    await waitFor(() => harness.published.length === 1, 3000, 'managed publish')
    const event = harness.published[0]
    assert.equal(event.kind, 'devouring-ouroboros.pet-message')
    assert.equal(event.active, true)
    assert.equal(event.dedupeKey.startsWith('devouring-ouroboros:'), true)
    assert.match(event.content[0].text, /在吗/)
    assert.equal(harness.prompts.length, 0, 'managed mode must not also deliver standalone')
    await dispose()
  } finally {
    await gateway.close()
  }
})
