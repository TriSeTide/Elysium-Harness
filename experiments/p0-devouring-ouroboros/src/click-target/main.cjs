const { app, BrowserWindow, ipcMain, screen } = require('electron')
const path = require('node:path')
const fs = require('node:fs')

const LOG = process.env.P0_TARGET_LOG || path.join(app.getPath('temp'), 'p0-target-clicks.jsonl')
const READY = process.env.P0_TARGET_READY || path.join(app.getPath('temp'), 'p0-target-ready.json')
const WIDTH = 560
const HEIGHT = 320
const LIFETIME_MS = Number(process.env.P0_TARGET_LIFETIME_MS || 60_000)
const TOPMOST = process.env.P0_TARGET_TOPMOST !== '0'
const TOPMOST_LEVEL = process.env.P0_TARGET_LEVEL || 'screen-saver'

let win

function append(payload) {
  fs.appendFileSync(LOG, `${JSON.stringify({ at: new Date().toISOString(), ...payload })}\n`)
}

app.whenReady().then(() => {
  const area = screen.getPrimaryDisplay().workArea
  const x = Number(process.env.P0_TARGET_X ?? 160)
  const y = Number(process.env.P0_TARGET_Y ?? 100)
  win = new BrowserWindow({
    x: Math.max(area.x, Math.min(x, area.x + area.width - WIDTH)),
    y: Math.max(area.y, Math.min(y, area.y + area.height - HEIGHT)),
    width: WIDTH,
    height: HEIGHT,
    alwaysOnTop: TOPMOST,
    title: 'P0 Click Target',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })
  if (TOPMOST) win.setAlwaysOnTop(true, TOPMOST_LEVEL)
  win.loadFile(path.join(__dirname, 'index.html'))
  win.show()
  win.moveTop()
  win.focus()
  win.webContents.once('did-finish-load', () => {
    const bounds = win.getBounds()
    const center = { x: bounds.x + Math.floor(bounds.width / 2), y: bounds.y + Math.floor(bounds.height / 2) }
    let physicalCenter = center
    try {
      physicalCenter = screen.dipToScreenPoint(center)
    } catch {}
    fs.writeFileSync(READY, JSON.stringify({
      bounds,
      center,
      physicalCenter,
      scaleFactor: screen.getPrimaryDisplay().scaleFactor,
      at: new Date().toISOString(),
    }, null, 2))
  })
  setTimeout(() => app.quit(), LIFETIME_MS)
})

ipcMain.on('target:click', (_event, payload) => {
  append({ kind: 'click', ...payload })
})

app.on('window-all-closed', () => app.quit())
