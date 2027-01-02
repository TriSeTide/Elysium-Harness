const pet = document.getElementById('pet')
const bubble = document.getElementById('bubble')
const closeButton = document.getElementById('close')
const bridge = window.petBridge

let ignoring = true
let dragging = false
let moved = false
let dragOffset = { x: 0, y: 0 }
let downPoint = { x: 0, y: 0 }
let lastTapAt = 0
let sayTimer = null
let poseTimer = null

function insidePet(x, y) {
  const rect = pet.getBoundingClientRect()
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
}

function setIgnore(ignore) {
  if (ignoring === ignore) return
  ignoring = ignore
  bridge.setIgnore(ignore)
}

window.addEventListener('mousemove', (event) => {
  if (dragging) return
  setIgnore(!insidePet(event.clientX, event.clientY))
})

window.addEventListener('mouseleave', () => {
  if (!dragging) setIgnore(true)
})

pet.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return
  event.preventDefault()
  setIgnore(false)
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
  setIgnore(!insidePet(event.clientX, event.clientY))
})

pet.addEventListener('pointercancel', () => {
  dragging = false
})

closeButton.addEventListener('pointerdown', (event) => {
  event.stopPropagation()
  bridge.quit()
})

function pulsePose(pose) {
  pet.dataset.pose = pose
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

if (bridge) {
  bridge.onCommand((command) => {
    if (!command || typeof command !== 'object') return
    if (command.kind === 'pose' && typeof command.pose === 'string') {
      pet.dataset.pose = command.pose
      clearTimeout(poseTimer)
      if (command.pose !== 'idle' && command.pose !== 'sleep' && command.pose !== 'think') {
        poseTimer = setTimeout(() => { pet.dataset.pose = 'idle' }, 2400)
      }
    } else if (command.kind === 'say') {
      showSay(String(command.text || ''))
    } else if (command.kind === 'state' && command.state === 'resting') {
      pet.dataset.pose = 'idle'
      bubble.classList.remove('show')
    }
  })
}

// Start in pass-through mode; the first forwarded move enters the hit area.
bridge.setIgnore(true)
