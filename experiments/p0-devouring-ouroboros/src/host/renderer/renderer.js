const pet = document.getElementById('pet')
const bubble = document.getElementById('bubble')
const closeButton = document.getElementById('close')
const live2dCanvas = document.getElementById('live2d-canvas')
const bridge = window.petBridge

let ignoring = true
let dragging = false
let moved = false
let dragOffset = { x: 0, y: 0 }
let downPoint = { x: 0, y: 0 }
let lastTapAt = 0
let sayTimer = null
let poseTimer = null
let live2dModel = null
let pendingPose = 'idle'

function insidePet(x, y) {
  const rect = pet.getBoundingClientRect()
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
}

function setIgnore(ignore) {
  if (ignoring === ignore) return
  ignoring = ignore
  bridge.debug?.(`ignore=${ignore}`)
  bridge.setIgnore(ignore)
}

pet.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return
  event.preventDefault()
  bridge.debug?.(`pointerdown ${Math.round(event.clientX)},${Math.round(event.clientY)}`)
  setIgnore(false)
  bridge.dragging?.(true)
  pet.setPointerCapture(event.pointerId)
  dragging = true
  moved = false
  downPoint = { x: event.screenX, y: event.screenY }
  dragOffset = {
    x: event.screenX - window.screenX,
    y: event.screenY - window.screenY,
  }
})

pet.addEventListener('pointermove', (event) => {
  if (!dragging) return
  const distance = Math.hypot(event.screenX - downPoint.x, event.screenY - downPoint.y)
  if (distance > 4) moved = true
  if (moved) {
    bridge.drag(event.screenX - dragOffset.x, event.screenY - dragOffset.y)
  }
})

pet.addEventListener('pointerup', (event) => {
  if (!dragging) return
  dragging = false
  bridge.dragging?.(false)
  bridge.debug?.(`pointerup moved=${moved}`)
  try { pet.releasePointerCapture(event.pointerId) } catch {}
  if (!moved) {
    const now = Date.now()
    const type = now - lastTapAt < 360 ? 'double_tap' : 'tap'
    lastTapAt = now
    bridge.interaction(type, { x: Math.round(event.screenX), y: Math.round(event.screenY) })
    pulsePose(type === 'double_tap' ? 'happy' : 'nod')
  } else {
    bridge.interaction('drag', {
      from: { x: Math.round(downPoint.x), y: Math.round(downPoint.y) },
      to: { x: Math.round(event.screenX), y: Math.round(event.screenY) },
    })
  }
})

pet.addEventListener('pointercancel', () => {
  dragging = false
  bridge.dragging?.(false)
})

closeButton.addEventListener('pointerdown', (event) => {
  event.stopPropagation()
  bridge.quit()
})

function pulsePose(pose) {
  pet.dataset.pose = pose
  applyLive2DPose(pose)
  clearTimeout(poseTimer)
  poseTimer = setTimeout(() => {
    pet.dataset.pose = 'idle'
  }, 1600)
}

function showSay(text) {
  bubble.textContent = text
  bubble.classList.add('show')
  clearTimeout(sayTimer)
  const duration = Math.min(9000, Math.max(3000, text.length * 120))
  sayTimer = setTimeout(() => bubble.classList.remove('show'), duration)
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = src
    script.onload = () => resolve()
    script.onerror = () => reject(new Error(`script load failed: ${src}`))
    document.head.appendChild(script)
  })
}

function reportLive2DResult(label, result) {
  if (result && typeof result.then === 'function') {
    result.then((ok) => bridge.debug?.(`live2d ${label} -> ${String(ok)}`)).catch((error) => bridge.debug?.(`live2d ${label} error: ${error.message}`))
  } else {
    bridge.debug?.(`live2d ${label} -> ${String(result)}`)
  }
}

function applyLive2DPose(pose) {
  pendingPose = pose || 'idle'
  if (!live2dModel) return
  const priority = (window.PIXI && window.PIXI.live2d && window.PIXI.live2d.MotionPriority) || { IDLE: 1, NORMAL: 2, FORCE: 3 }
  try {
    if (pendingPose === 'wave') {
      reportLive2DResult('motion Show#1', live2dModel.motion('Show', 1, priority.FORCE))
    } else if (pendingPose === 'happy') {
      reportLive2DResult('expression 笑容 OK', live2dModel.expression('笑容 OK'))
      reportLive2DResult('motion Show#12', live2dModel.motion('Show', 12, priority.FORCE))
    } else if (pendingPose === 'think') {
      reportLive2DResult('motion Show#10', live2dModel.motion('Show', 10, priority.FORCE))
    } else if (pendingPose === 'sleep') {
      reportLive2DResult('expression 轻合右眼', live2dModel.expression('轻合右眼'))
    } else if (pendingPose === 'nod') {
      reportLive2DResult('motion Show#0', live2dModel.motion('Show', 0, priority.FORCE))
    } else {
      reportLive2DResult('motion Idle#0', live2dModel.motion('Idle', 0, priority.IDLE))
    }
    bridge.debug?.(`live2d pose applied: ${pendingPose}`)
  } catch (error) {
    bridge.debug?.(`live2d pose error: ${error.message}`)
  }
}

async function initLive2D(modelUrl) {
  await loadScript('vendor/pixi.min.js')
  await loadScript('vendor/live2dcubismcore.min.js')
  await loadScript('vendor/cubism4.min.js')
  if (!window.PIXI || !window.PIXI.live2d || !window.PIXI.live2d.Live2DModel) {
    throw new Error('PIXI.live2d.Live2DModel unavailable')
  }
  const app = new window.PIXI.Application({
    view: live2dCanvas,
    width: 220,
    height: 250,
    backgroundAlpha: 0,
    antialias: true,
    autoDensity: true,
    resolution: window.devicePixelRatio || 1,
    preserveDrawingBuffer: true,
  })
  const model = await window.PIXI.live2d.Live2DModel.from(modelUrl)
  const modelWidth = model.width
  const modelHeight = model.height
  app.stage.addChild(model)
  const margin = 4
  const scale = Math.min((220 - margin * 2) / modelWidth, (250 - margin * 2) / modelHeight)
  if (model.anchor && typeof model.anchor.set === 'function') model.anchor.set(0.5, 0.5)
  model.scale.set(scale)
  model.x = 110
  model.y = 125
  pet.classList.add('live2d')
  live2dModel = model
  window.__p0Live2D = { app, model }
  bridge.debug?.(`live2d loaded size=${Math.round(modelWidth)}x${Math.round(modelHeight)} scale=${scale.toFixed(4)}`)
  applyLive2DPose(pendingPose)
}

if (bridge) {
  bridge.onCommand((command) => {
    if (!command || typeof command !== 'object') return
    if (command.kind === 'pose' && typeof command.pose === 'string') {
      pet.dataset.pose = command.pose
      applyLive2DPose(command.pose)
      clearTimeout(poseTimer)
      if (command.pose !== 'idle' && command.pose !== 'sleep' && command.pose !== 'think') {
        poseTimer = setTimeout(() => { pet.dataset.pose = 'idle' }, 2400)
      }
    } else if (command.kind === 'say') {
      showSay(String(command.text || ''))
    } else if (command.kind === 'state' && command.state === 'resting') {
      pet.dataset.pose = 'idle'
      applyLive2DPose('idle')
      bubble.classList.remove('show')
    }
  })
}

// Start in pass-through mode; the first forwarded move enters the hit area.
bridge.setIgnore(true)
const live2dUrl = new URLSearchParams(location.search).get('model')
if (live2dUrl) {
  initLive2D(live2dUrl).catch((error) => {
    bridge.debug?.(`live2d load failed: ${error.message}`)
  })
}
window.setTimeout(() => {
  const rect = pet.getBoundingClientRect()
  bridge.debug?.(`layout inner=${window.innerWidth}x${window.innerHeight} pet=${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`)
}, 300)
