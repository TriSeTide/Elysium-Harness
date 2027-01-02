#!/usr/bin/env node
/**
 * P0 Electron end-to-end spike.
 *
 * Launches a real Electron transparent pet host and a harmless always-on-top
 * click-target window, then drives the host through the gateway:
 * placement -> pose/say/move -> whole-desktop screenshot -> whole-desktop click
 * on the target. The target click is verified from its own click log, not from
 * the click request's return value.
 */
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createGateway, L2_CAPABILITIES } from '../src/gateway.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HOST_APP = path.join(ROOT, 'src', 'host')
const TARGET_APP = path.join(ROOT, 'src', 'click-target')
const ARTIFACTS = path.join(ROOT, 'artifacts', 'e2e')
const ELECTRON = process.env.P0_ELECTRON || path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
const MCP_TOKEN = 'e2e-mcp-token'
const ADMIN_TOKEN = 'e2e-admin-token'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function electronEnv(extra) {
  const env = { ...process.env, ...extra }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_NO_ATTACH
  return env
}

function spawnElectron(name, appPath, extraEnv, userDataDir) {
  const logPath = path.join(ARTIFACTS, `${name}.log`)
  const out = fs.openSync(logPath, 'a')
  const child = spawn(
    ELECTRON,
    [`--user-data-dir=${userDataDir}`, appPath],
    { env: electronEnv(extraEnv), stdio: ['ignore', out, out], windowsHide: true },
  )
  child.on('exit', (code, signal) => {
    fs.appendFileSync(logPath, `\n[${name}] exited code=${code} signal=${signal}\n`)
  })
  return { child, logPath }
}

function killTree(child) {
  if (!child || !child.pid) return
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  } catch {
    // Process may already be gone.
  }
}

async function postJson(url, pathname, token, body) {
  const response = await fetch(url + pathname, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body ?? {}),
  })
  let data = null
  try { data = await response.json() } catch {}
  return { status: response.status, data }
}

async function tool(gateway, name, args = {}) {
  const response = await postJson(gateway.url, '/mcp/tool', MCP_TOKEN, { name, arguments: args })
  assert.equal(response.status, 200, `tool HTTP ${response.status}`)
  return response.data
}

async function waitFor(predicate, timeoutMs, label) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return
    await sleep(200)
  }
  throw new Error(`timeout waiting for ${label}`)
}

async function main() {
  assert.ok(fs.existsSync(ELECTRON), `Electron binary not found: ${ELECTRON}; set P0_ELECTRON to electron.exe`)
  fs.mkdirSync(ARTIFACTS, { recursive: true })
  const runId = `${Date.now()}-${process.pid}`
  const userDataHost = path.join(os.tmpdir(), `p0-host-ud-${runId}`)
  const userDataTarget = path.join(os.tmpdir(), `p0-target-ud-${runId}`)
  const targetLog = path.join(ARTIFACTS, 'target-clicks.jsonl')
  const targetReady = path.join(ARTIFACTS, 'target-ready.json')
  const target2Log = path.join(ARTIFACTS, 'target2-clicks.jsonl')
  const target2Ready = path.join(ARTIFACTS, 'target2-ready.json')
  const hostLog = path.join(ARTIFACTS, 'host-events.log')
  for (const file of [
    targetLog,
    targetReady,
    target2Log,
    target2Ready,
    hostLog,
    path.join(ARTIFACTS, 'last-screen.png'),
    path.join(ARTIFACTS, 'last-screen.jpg'),
    path.join(ARTIFACTS, 'last-screen-copy.png'),
    path.join(ARTIFACTS, 'last-screen-copy.jpg'),
    path.join(ARTIFACTS, 'last-screen.json'),
  ]) {
    try { fs.rmSync(file, { force: true }) } catch {}
  }

  const gateway = await createGateway({
    port: 0,
    ttlMs: 30_000,
    commandTimeoutMs: 20_000,
    mcpToken: MCP_TOKEN,
    adminToken: ADMIN_TOKEN,
  })
  console.log('gateway', gateway.url)
  let target = null
  let host = null
  try {
    target = spawnElectron('target', TARGET_APP, {
      P0_TARGET_LOG: targetLog,
      P0_TARGET_READY: targetReady,
      P0_TARGET_LIFETIME_MS: '90000',
    }, userDataTarget)
    await waitFor(() => fs.existsSync(targetReady), 15_000, 'click target ready file')
    const ready = JSON.parse(fs.readFileSync(targetReady, 'utf8'))
    console.log('click target ready', ready.center)

    host = spawnElectron('host', HOST_APP, {
      PET_GATEWAY_URL: gateway.url,
      P0_HOST_ID: 'p0-electron-host',
      P0_HOST_NAME: 'P0 Electron Host',
      P0_HOST_LIFETIME_MS: '120000',
      P0_HOST_LOG: hostLog,
      P0_ARTIFACTS_DIR: ARTIFACTS,
      P0_HOST_DEBUG: '1',
      ...(process.env.P0_LIVE2D_MODEL ? { P0_LIVE2D_MODEL: process.env.P0_LIVE2D_MODEL } : {}),
    }, userDataHost)

    // The host registers on startup; /admin/place returns 404 until it has.
    await waitFor(async () => {
      const response = await postJson(gateway.url, '/admin/place', ADMIN_TOKEN, {
        hostId: 'p0-electron-host',
        caps: L2_CAPABILITIES,
      })
      return response.status === 200
    }, 25_000, 'Electron host registration and placement')
    await sleep(1200)
    console.log('host placed with L2 capabilities')

    const state = await tool(gateway, 'pet_state')
    assert.equal(state.ok, true)
    assert.equal(state.result.state, 'active')
    assert.ok(state.result.grantedCaps.includes('desktop.input'))

    const pose = await tool(gateway, 'pet_pose', { pose: 'wave' })
    assert.equal(pose.ok, true, `pose failed: ${JSON.stringify(pose)}`)
    await sleep(700)
    const happy = await tool(gateway, 'pet_pose', { pose: 'happy' })
    assert.equal(happy.ok, true, `happy pose failed: ${JSON.stringify(happy)}`)
    await sleep(700)
    const sleepPose = await tool(gateway, 'pet_pose', { pose: 'sleep' })
    assert.equal(sleepPose.ok, true, `sleep pose failed: ${JSON.stringify(sleepPose)}`)
    await sleep(700)
    const say = await tool(gateway, 'pet_say', { text: 'P0 透明宿主在线' })
    assert.equal(say.ok, true, `say failed: ${JSON.stringify(say)}`)
    const move = await tool(gateway, 'pet_move', { x: 0.1, y: 0.1 })
    assert.equal(move.ok, true, `move failed: ${JSON.stringify(move)}`)
    console.log('PASS pose/say/move on real Electron host:', JSON.stringify(move.result))

    const look = await tool(gateway, 'pet_look')
    assert.equal(look.ok, true, `pet_look failed: ${JSON.stringify(look).slice(0, 300)}`)
    assert.ok(look.result.imageBase64 && look.result.imageBase64.length > 1000, 'screenshot base64 missing')
    assert.ok(look.result.width >= 800 && look.result.height >= 600, 'screenshot dimensions unexpected')
    const screenshot = Buffer.from(look.result.imageBase64, 'base64')
    const shotExt = look.result.mimeType === 'image/jpeg' ? '.jpg' : '.png'
    fs.writeFileSync(path.join(ARTIFACTS, `last-screen-copy${shotExt}`), screenshot)
    console.log('PASS whole-desktop screenshot:', look.result.width, 'x', look.result.height, 'bytes', screenshot.length, 'origin', look.result.origin, 'scale', look.result.scale)

    const origin = look.result.origin || { x: 0, y: 0 }
    const physicalTarget = ready.physicalCenter || ready.center
    const scale = Number(look.result.scale) > 0 ? Number(look.result.scale) : 1
    const clickX = Math.round((physicalTarget.x - origin.x) * scale)
    const clickY = Math.round((physicalTarget.y - origin.y) * scale)
    assert.ok(clickX >= 0 && clickY >= 0 && clickX < look.result.width && clickY < look.result.height)
    const click = await tool(gateway, 'desktop_click', { x: clickX, y: clickY, button: 'left', count: 1 })
    assert.equal(click.ok, true, `desktop_click failed: ${JSON.stringify(click)}`)
    console.log('desktop_click returned:', JSON.stringify(click.result))
    await waitFor(() => {
      if (!fs.existsSync(targetLog)) return false
      const lines = fs.readFileSync(targetLog, 'utf8').trim().split(/\r?\n/u).filter(Boolean)
      return lines.some((line) => {
        try {
          const entry = JSON.parse(line)
          return Math.abs(entry.screenX - ready.center.x) <= 2 && Math.abs(entry.screenY - ready.center.y) <= 2
        } catch {
          return false
        }
      })
    }, 8_000, 'click target to record the real click')
    console.log('PASS click reached the target window:', fs.readFileSync(targetLog, 'utf8').trim())

    // ---- mouse hit region / pass-through test ----
    // A second target is placed behind the always-on-top pet host. The pet
    // host has a transparent window with one interactive pet rect.
    killTree(target.child)
    target = null
    await sleep(500)
    target = spawnElectron('target2', TARGET_APP, {
      P0_TARGET_LOG: target2Log,
      P0_TARGET_READY: target2Ready,
      P0_TARGET_TOPMOST: '1',
      P0_TARGET_LEVEL: 'floating',
      P0_TARGET_LIFETIME_MS: '90000',
    }, `${userDataTarget}-2`)
    await waitFor(() => fs.existsSync(target2Ready), 15_000, 'second click target ready file')
    const ready2 = JSON.parse(fs.readFileSync(target2Ready, 'utf8'))
    await sleep(600)
    const sf = Number(ready2.scaleFactor) > 0 ? Number(ready2.scaleFactor) : 1
    const dipToPhysical = (dipX, dipY) => ({ x: Math.round(dipX * sf), y: Math.round(dipY * sf) })
    const petCenterOffset = { x: 170, y: 265 }
    const workArea = move.result.display
    const desiredHostLeft = ready2.center.x - petCenterOffset.x
    const desiredHostTop = ready2.center.y - petCenterOffset.y
    const normX = (desiredHostLeft - workArea.x) / (workArea.width - 340)
    const normY = (desiredHostTop - workArea.y) / (workArea.height - 400)
    const hostMove = await tool(gateway, 'pet_move', {
      x: Math.max(0, Math.min(1, normX)),
      y: Math.max(0, Math.min(1, normY)),
    })
    assert.equal(hostMove.ok, true, `interaction host move failed: ${JSON.stringify(hostMove)}`)
    const hostPos = hostMove.result
    await sleep(500)
    console.log('interaction phase host DIP:', hostPos.x, hostPos.y, 'target center DIP:', ready2.center, 'scaleFactor:', sf)
    const diag = await tool(gateway, 'pet_look')
    if (diag.ok && diag.result.imageBase64) {
      const diagExt = diag.result.mimeType === 'image/jpeg' ? '.jpg' : '.png'
      fs.writeFileSync(path.join(ARTIFACTS, `interaction${diagExt}`), Buffer.from(diag.result.imageBase64, 'base64'))
    }

    async function getEvents() {
      const response = await fetch(`${gateway.url}/events?since=0&wait=0`, {
        headers: { authorization: `Bearer ${MCP_TOKEN}` },
      })
      const data = await response.json()
      assert.equal(data.ok, true)
      return data.events
    }
    const eventsBefore = (await getEvents()).filter((event) => event.type === 'pet-interaction').length
    const petPhysical = dipToPhysical(hostPos.x + petCenterOffset.x, hostPos.y + petCenterOffset.y)
    const petShot = {
      x: Math.round((petPhysical.x - origin.x) * scale),
      y: Math.round((petPhysical.y - origin.y) * scale),
    }
    const petClick = await tool(gateway, 'desktop_click', { x: petShot.x, y: petShot.y, button: 'left', count: 1 })
    assert.equal(petClick.ok, true, `pet hit click failed: ${JSON.stringify(petClick)}`)
    await sleep(900)
    const firstInteractions = (await getEvents()).filter((event) => event.type === 'pet-interaction')
    if (firstInteractions.length === eventsBefore) {
      // Windows may consume the first click on an inactive transparent window
      // to activate it. Record this and try once more, as a real user would.
      console.log('NOTE first click did not produce interaction (likely window activation); clicking again')
      const secondClick = await tool(gateway, 'desktop_click', { x: petShot.x, y: petShot.y, button: 'left', count: 1 })
      assert.equal(secondClick.ok, true, `second pet hit click failed: ${JSON.stringify(secondClick)}`)
    }
    await waitFor(async () => {
      const interactions = (await getEvents()).filter((event) => event.type === 'pet-interaction')
      return interactions.length > eventsBefore
    }, 5_000, 'pet interaction event after clicking pet hit region')
    const interactionsAfter = (await getEvents()).filter((event) => event.type === 'pet-interaction')
    const lastInteraction = interactionsAfter[interactionsAfter.length - 1]
    assert.ok(['tap', 'double_tap'].includes(lastInteraction.payload.interaction), 'unexpected interaction type')
    const target2AfterPet = fs.existsSync(target2Log)
      ? fs.readFileSync(target2Log, 'utf8').trim().split(/\r?\n/u).filter(Boolean)
      : []
    assert.equal(target2AfterPet.length, 0, `pet click leaked through to target: ${target2AfterPet.join(' | ')}`)
    console.log('PASS pet hit region received click; interaction event:', JSON.stringify(lastInteraction.payload.interaction))

    const transparentDip = { x: hostPos.x + 10, y: hostPos.y + 160 }
    const transparentPhysical = dipToPhysical(transparentDip.x, transparentDip.y)
    const transparentShot = {
      x: Math.round((transparentPhysical.x - origin.x) * scale),
      y: Math.round((transparentPhysical.y - origin.y) * scale),
    }
    const passClick = await tool(gateway, 'desktop_click', { x: transparentShot.x, y: transparentShot.y, button: 'left', count: 1 })
    assert.equal(passClick.ok, true, `pass-through click failed: ${JSON.stringify(passClick)}`)
    await waitFor(() => {
      if (!fs.existsSync(target2Log)) return false
      const lines = fs.readFileSync(target2Log, 'utf8').trim().split(/\r?\n/u).filter(Boolean)
      return lines.some((line) => {
        try {
          const entry = JSON.parse(line)
          return Math.abs(entry.screenX - transparentDip.x) <= 3 && Math.abs(entry.screenY - transparentDip.y) <= 3
        } catch {
          return false
        }
      })
    }, 5_000, 'transparent region click to pass through to target')
    await sleep(400)
    const interactionsAfterPass = (await getEvents()).filter((event) => event.type === 'pet-interaction')
    assert.equal(interactionsAfterPass.length, interactionsAfter.length, 'click in transparent region unexpectedly produced a pet interaction')
    console.log('PASS transparent region click passed through to target:', fs.readFileSync(target2Log, 'utf8').trim())
    console.log('ARTIFACTS:', ARTIFACTS)
  } catch (error) {
    console.error('P0 Electron e2e FAILED:', error)
    for (const file of [path.join(ARTIFACTS, 'host-events.log'), path.join(ARTIFACTS, 'host.log'), path.join(ARTIFACTS, 'target.log'), path.join(ARTIFACTS, 'target2.log')]) {
      if (fs.existsSync(file)) console.error(`--- ${path.basename(file)} ---\n${fs.readFileSync(file, 'utf8').slice(-4000)}`)
    }
    process.exitCode = 1
  } finally {
    killTree(host?.child)
    killTree(target?.child)
    await gateway.close()
  }
  // Give child process cleanup a moment before Node exits.
  await sleep(300)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
