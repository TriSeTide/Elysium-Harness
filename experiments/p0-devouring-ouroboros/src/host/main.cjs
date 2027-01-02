const { app, BrowserWindow, ipcMain, screen } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const http = require('node:http')
const crypto = require('node:crypto')
const { execFile } = require('node:child_process')
const { toScreenPoint } = require('./coords.cjs')

const GATEWAY_URL = (process.env.PET_GATEWAY_URL || 'http://127.0.0.1:8787').replace(/\/+$/u, '')
const HOST_ID = process.env.P0_HOST_ID || `host-${os.hostname()}-${process.pid}`
const HOST_NAME = process.env.P0_HOST_NAME || os.hostname()
const LIFETIME_MS = Number(process.env.P0_HOST_LIFETIME_MS || 0)
const ARTIFACTS_DIR = process.env.P0_ARTIFACTS_DIR || ''
const SHOW_ON_START = process.env.P0_SHOW_ON_START === '1'
const SCREENSHOT_FORMAT = process.env.P0_SCREENSHOT_FORMAT === 'png' ? 'png' : 'jpeg'
const SCREENSHOT_QUALITY = Number(process.env.P0_SCREENSHOT_QUALITY || 82)
const SCREENSHOT_MAX_WIDTH = Number(process.env.P0_SCREENSHOT_MAX_WIDTH || 1600)
const DEBUG = process.env.P0_HOST_DEBUG === '1'
const LIVE2D_MODEL = process.env.P0_LIVE2D_MODEL || ''
const PS1 = path.join(__dirname, 'windows-desktop.ps1')
const LOG_FILE = process.env.P0_HOST_LOG || ''
const WIN_WIDTH = 340
const WIN_HEIGHT = 400
const PET_HIT = { left: 60, top: 140, width: 220, height: 250 }

let win
let hostToken = null
let lastSeq = 0
let placed = false
let activeEpoch = 0
let lastCapture = null
let running = true
let pollAbort = null
let dragging = false
let ignoring = true
let wasInside = false
let modelServer = null
let modelUrl = null

function log(...args) {
  const line = `[p0-host ${new Date().toISOString()}] ${args.join(' ')}`
  process.stderr.write(`${line}\n`)
  if (LOG_FILE) {
    try {
      fs.appendFileSync(LOG_FILE, `${line}\n`)
    } catch {
      // Logging must never crash the host.
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function api(pathname, options = {}) {
  const controller = new AbortController()
  const timeout = options.timeoutMs ?? 10_000
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const headers = { ...(options.headers || {}) }
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    if (options.token || hostToken) headers.authorization = `Bearer ${options.token || hostToken}`
    const response = await fetch(`${GATEWAY_URL}${pathname}`, {
      method: options.method || 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    })
    let data = null
    try {
      data = await response.json()
    } catch {
      data = null
    }
    return { status: response.status, ok: response.ok, data }
  } finally {
    clearTimeout(timer)
  }
}

function postCommand(command) {
  win?.webContents.send('pet:command', command)
}

function applyIgnore(ignore) {
  if (!win || win.isDestroyed()) return
  if (ignoring === ignore) return
  ignoring = ignore
  win.setIgnoreMouseEvents(ignore, { forward: true })
}

function hitTestLoop() {
  if (!win || win.isDestroyed()) return
  if (!placed) {
    wasInside = false
    applyIgnore(true)
    return
  }
  if (dragging) {
    applyIgnore(false)
    return
  }
  const point = screen.getCursorScreenPoint()
  const bounds = win.getBounds()
  const inside = point.x >= bounds.x + PET_HIT.left
    && point.x < bounds.x + PET_HIT.left + PET_HIT.width
    && point.y >= bounds.y + PET_HIT.top
    && point.y < bounds.y + PET_HIT.top + PET_HIT.height
  const nextIgnore = !inside
  if (inside && !wasInside) {
    // Other topmost windows (including our P0 click target) may have been
    // raised after this host was shown. Re-assert the host on hover so a real
    // click lands on the pet, not on whatever was raised above it.
    try {
      win.setAlwaysOnTop(true, 'screen-saver')
      win.moveTop()
    } catch {}
  }
  wasInside = inside
  if (DEBUG && nextIgnore !== ignoring) {
    log('hit-test ignore=', nextIgnore, 'cursor=', JSON.stringify(point), 'bounds=', JSON.stringify(bounds), 'inside=', inside)
  }
  applyIgnore(nextIgnore)
}

function applyState(state) {
  if (!state || typeof state !== 'object') return
  const nowPlaced = state.state === 'active' && state.hostId === HOST_ID
  activeEpoch = Number(state.epoch) || 0
  placed = nowPlaced
  if (nowPlaced) {
    if (!win.isVisible()) win.showInactive()
    postCommand({ kind: 'state', state: 'active', epoch: activeEpoch, grantedCaps: state.grantedCaps || [] })
  } else {
    lastCapture = null
    if (win && win.isVisible()) win.hide()
    postCommand({ kind: 'state', state: 'resting', epoch: activeEpoch })
  }
}

function runPowerShell(args, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PS1, ...args],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`PowerShell ${args[0]} 失败：${error.message}${stderr ? ` / ${stderr.trim()}` : ''}`))
          return
        }
        try {
          const lines = stdout.trim().split(/\r?\n/u).filter(Boolean)
          const parsed = JSON.parse(lines[lines.length - 1])
          if (!parsed.ok) {
            reject(new Error(parsed.error || 'PowerShell 返回失败'))
            return
          }
          resolve(parsed)
        } catch (parseError) {
          reject(new Error(`PowerShell 输出无法解析：${parseError.message}`))
        }
      },
    )
    child.on('error', reject)
  })
}

function startModelServer(modelFile) {
  const modelDir = path.resolve(path.dirname(modelFile))
  const modelName = path.basename(modelFile)
  const token = crypto.randomBytes(18).toString('hex')
  const prefix = `/model/${token}/`
  const mime = {
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.moc3': 'application/octet-stream',
    '.js': 'text/javascript; charset=utf-8',
  }
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      if (req.method !== 'GET' || !url.pathname.startsWith(prefix)) {
        res.writeHead(404)
        res.end()
        return
      }
      const relative = decodeURIComponent(url.pathname.slice(prefix.length))
      const file = path.resolve(modelDir, relative)
      if (file !== modelDir && !file.startsWith(modelDir + path.sep)) {
        res.writeHead(403)
        res.end()
        return
      }
      fs.readFile(file, (error, data) => {
        if (error) {
          res.writeHead(404)
          res.end()
          return
        }
        res.writeHead(200, {
          'content-type': mime[path.extname(file).toLowerCase()] || 'application/octet-stream',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
        })
        res.end(data)
      })
    } catch {
      res.writeHead(400)
      res.end()
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve({
        server,
        url: `http://127.0.0.1:${address.port}${prefix}${encodeURIComponent(modelName)}`,
      })
    })
  })
}

async function captureDesktop() {
  const stamp = Date.now()
  const extension = SCREENSHOT_FORMAT === 'png' ? '.png' : '.jpg'
  const tmpFile = path.join(os.tmpdir(), `p0-pet-shot-${stamp}${extension}`)
  const result = await runPowerShell([
    '-Action', 'screenshot',
    '-OutFile', tmpFile,
    '-Format', SCREENSHOT_FORMAT,
    '-Quality', String(SCREENSHOT_QUALITY),
    '-MaxWidth', String(SCREENSHOT_MAX_WIDTH),
  ], 30_000)
  let bytes
  try {
    bytes = fs.readFileSync(tmpFile)
  } finally {
    if (!ARTIFACTS_DIR) {
      try { fs.unlinkSync(tmpFile) } catch {}
    }
  }
  if (ARTIFACTS_DIR) {
    try {
      fs.mkdirSync(ARTIFACTS_DIR, { recursive: true })
      fs.copyFileSync(tmpFile, path.join(ARTIFACTS_DIR, `last-screen${extension}`))
      fs.writeFileSync(
        path.join(ARTIFACTS_DIR, 'last-screen.json'),
        JSON.stringify({
          width: result.width,
          height: result.height,
          desktopWidth: result.desktopWidth,
          desktopHeight: result.desktopHeight,
          scale: result.scale,
          format: result.format,
          origin: result.origin,
          displays: result.displays,
          capturedAt: new Date().toISOString(),
        }, null, 2),
      )
      try { fs.unlinkSync(tmpFile) } catch {}
    } catch (error) {
      log('save artifact failed:', error.message)
    }
  }
  lastCapture = {
    width: result.width,
    height: result.height,
    desktopWidth: result.desktopWidth,
    desktopHeight: result.desktopHeight,
    scale: result.scale,
    origin: result.origin || { x: 0, y: 0 },
    displays: result.displays || [],
    capturedAt: new Date().toISOString(),
  }
  return {
    ...lastCapture,
    mimeType: extension === '.png' ? 'image/png' : 'image/jpeg',
    imageBase64: bytes.toString('base64'),
    byteLength: bytes.length,
  }
}

async function clickDesktop(params) {
  if (!lastCapture) {
    const error = new Error('需要先调用 pet_look 获取截图坐标')
    error.code = 'capture_required'
    throw error
  }
  const x = Number(params.x)
  const y = Number(params.y)
  const { screenX, screenY } = toScreenPoint(lastCapture, x, y)
  if (DEBUG) log('desktop_click screen=', screenX, screenY, 'capture=', JSON.stringify(lastCapture), 'cursor=', JSON.stringify(screen.getCursorScreenPoint()), 'bounds=', JSON.stringify(win.getBounds()), 'ignoring=', ignoring)
  const result = await runPowerShell([
    '-Action', 'click',
    '-X', String(screenX),
    '-Y', String(screenY),
    '-Button', params.button === 'right' ? 'right' : 'left',
    '-Count', String(params.count === 2 ? 2 : 1),
  ], 15_000)
  return {
    clicked: true,
    screenshotX: Math.round(x),
    screenshotY: Math.round(y),
    screenX,
    screenY,
    cursorX: result.cursorX,
    cursorY: result.cursorY,
    button: result.button,
    count: result.count,
    epoch: activeEpoch,
  }
}

function movePet(params) {
  const display = screen.getPrimaryDisplay()
  const area = display.workArea
  const maxX = Math.max(0, area.width - WIN_WIDTH)
  const maxY = Math.max(0, area.height - WIN_HEIGHT)
  const x = Math.round(area.x + Math.max(0, Math.min(1, Number(params.x))) * maxX)
  const y = Math.round(area.y + Math.max(0, Math.min(1, Number(params.y))) * maxY)
  win.setPosition(x, y)
  return { x, y, display: { x: area.x, y: area.y, width: area.width, height: area.height } }
}

async function handleCommand(command) {
  const epochOk = placed && command.epoch === activeEpoch
  let response
  if (!epochOk) {
    response = { ok: false, error: { code: 'stale_epoch', message: '命令 epoch 已失效，宿主拒绝执行' } }
  } else {
    try {
      if (command.method === 'pet_pose') {
        postCommand({ kind: 'pose', pose: command.params?.pose || 'idle' })
        response = { ok: true, result: { applied: true, pose: command.params?.pose, epoch: command.epoch } }
      } else if (command.method === 'pet_say') {
        postCommand({ kind: 'say', text: command.params?.text || '' })
        response = { ok: true, result: { shown: true, text: command.params?.text, epoch: command.epoch } }
      } else if (command.method === 'pet_move') {
        response = { ok: true, result: movePet(command.params || {}) }
      } else if (command.method === 'pet_look') {
        response = { ok: true, result: await captureDesktop() }
      } else if (command.method === 'desktop_click') {
        response = { ok: true, result: await clickDesktop(command.params || {}) }
      } else {
        response = { ok: false, error: { code: 'unknown_method', message: `未知命令：${command.method}` } }
      }
    } catch (error) {
      response = { ok: false, error: { code: error.code || 'host_error', message: error.message } }
    }
  }
  try {
    await api('/host/results', {
      method: 'POST',
      body: { commandId: command.commandId, ...response },
      timeoutMs: 10_000,
    })
  } catch (error) {
    log('post result failed:', error.message)
  }
}

async function registerHost() {
  const response = await api('/host/register', {
    method: 'POST',
    token: '',
    body: {
      hostId: HOST_ID,
      name: HOST_NAME,
      capabilities: ['pet.pose', 'pet.say', 'pet.move', 'screen.read', 'desktop.input'],
    },
  })
  if (!response.ok || !response.data?.ok) {
    throw new Error(`register failed (HTTP ${response.status})`)
  }
  hostToken = response.data.hostToken
  lastSeq = Number(response.data.commandSeq) || 0
  log('registered hostId=' + HOST_ID + ' token=*** seq=' + lastSeq)
  applyState(response.data.state)
}

async function pollLoop() {
  while (running) {
    try {
      if (!hostToken) await registerHost()
      const response = await api(`/host/poll?since=${lastSeq}&wait=20000`, { timeoutMs: 26_000 })
      if (response.status === 401) {
        hostToken = null
        await sleep(1000)
        continue
      }
      if (!response.ok || !response.data?.ok) {
        await sleep(1000)
        continue
      }
      const data = response.data
      if (data.state) applyState(data.state)
      if (data.revoked) {
        await sleep(800)
        continue
      }
      for (const command of data.commands || []) {
        if (command.seq <= lastSeq) continue
        lastSeq = command.seq
        await handleCommand(command)
      }
    } catch (error) {
      if (!running) break
      log('poll error:', error.message)
      await sleep(1500)
    }
  }
}

async function heartbeatLoop() {
  while (running) {
    await sleep(10_000)
    if (!running || !hostToken) continue
    try {
      const response = await api('/host/heartbeat', { method: 'POST', body: {}, timeoutMs: 8_000 })
      if (response.ok && response.data?.ok && response.data.state) applyState(response.data.state)
    } catch (error) {
      log('heartbeat error:', error.message)
    }
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: WIN_WIDTH,
    height: WIN_HEIGHT,
    transparent: true,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    show: SHOW_ON_START,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })
  try {
    win.setAlwaysOnTop(true, 'screen-saver')
  } catch {}
  win.setIgnoreMouseEvents(true, { forward: true })
  ignoring = true
  const indexPath = path.join(__dirname, 'renderer', 'index.html')
  if (modelUrl) win.loadFile(indexPath, { query: { model: modelUrl } })
  else win.loadFile(indexPath)
  win.on('closed', () => {
    running = false
    app.quit()
  })
}

ipcMain.on('pet:ignore', (_event, ignore) => {
  if (dragging) return
  applyIgnore(Boolean(ignore))
})
ipcMain.on('pet:dragging', (_event, active) => {
  dragging = Boolean(active)
  applyIgnore(!dragging)
})
ipcMain.on('pet:drag', (_event, point) => {
  if (!win || win.isDestroyed()) return
  if (Number.isFinite(point?.x) && Number.isFinite(point?.y)) win.setPosition(Math.round(point.x), Math.round(point.y))
})
ipcMain.on('pet:interaction', async (_event, interaction) => {
  if (!interaction || typeof interaction.type !== 'string') return
  try {
    await api('/host/interactions', {
      method: 'POST',
      body: { type: interaction.type, detail: interaction.detail },
      timeoutMs: 5_000,
    })
  } catch (error) {
    log('interaction failed:', error.message)
  }
})
ipcMain.on('pet:debug', (_event, message) => {
  if (DEBUG) log('renderer:', String(message))
})
ipcMain.on('pet:quit', () => app.quit())

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.whenReady().then(async () => {
    if (LIVE2D_MODEL) {
      try {
        const started = await startModelServer(LIVE2D_MODEL)
        modelServer = started.server
        modelUrl = started.url
        log('model server ready:', LIVE2D_MODEL)
      } catch (error) {
        log('model server failed:', error.message)
      }
    }
    createWindow()
    setInterval(hitTestLoop, 33).unref?.()
    log('started pid=' + process.pid + ' gateway=' + GATEWAY_URL)
    pollLoop().catch((error) => log('poll loop exited:', error.message))
    heartbeatLoop().catch(() => {})
    if (LIFETIME_MS > 0) {
      setTimeout(() => {
        log('lifetime reached; quitting')
        app.quit()
      }, LIFETIME_MS)
    }
  })
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', () => {
    running = false
    pollAbort?.abort()
    try { modelServer?.close() } catch {}
  })
}
