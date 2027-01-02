import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { toScreenPoint } = require('../src/host/coords.cjs')

test('maps screenshot pixels to physical screen pixels across scale and origin', () => {
  const capture = { origin: { x: 100, y: -50 }, width: 1600, height: 900, scale: 1600 / 1920 }
  assert.deepEqual(toScreenPoint(capture, 0, 0), { screenX: 100, screenY: -50 })
  assert.deepEqual(toScreenPoint(capture, 800, 450), { screenX: 1060, screenY: 490 })
  assert.deepEqual(toScreenPoint(capture, 1600 - 1, 900 - 1), { screenX: 100 + 1919, screenY: -50 + 1079 })
})

test('uses 1:1 coordinates when scale is absent and rejects out-of-range points', () => {
  const capture = { origin: { x: 0, y: 0 }, width: 1920, height: 1080 }
  assert.deepEqual(toScreenPoint(capture, 550, 325), { screenX: 550, screenY: 325 })
  assert.throws(() => toScreenPoint(capture, 1920, 0), (error) => error.code === 'invalid_args')
  assert.throws(() => toScreenPoint(capture, -1, 0), (error) => error.code === 'invalid_args')
  assert.throws(() => toScreenPoint(capture, 0, 1080), (error) => error.code === 'invalid_args')
})
