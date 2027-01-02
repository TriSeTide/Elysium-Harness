/**
 * Convert a screenshot pixel coordinate into a physical desktop coordinate.
 * @param {{origin:{x:number,y:number}, width:number, height:number, scale?:number}} capture
 * @param {number} x screenshot pixel X
 * @param {number} y screenshot pixel Y
 * @returns {{screenX:number, screenY:number}}
 */
function toScreenPoint(capture, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= capture.width || y >= capture.height) {
    const error = new Error(`点击坐标超出最近截图范围（${capture.width}x${capture.height}）`)
    error.code = 'invalid_args'
    throw error
  }
  const scale = Number(capture.scale) > 0 ? Number(capture.scale) : 1
  return {
    screenX: (capture.origin?.x || 0) + Math.round(x / scale),
    screenY: (capture.origin?.y || 0) + Math.round(y / scale),
  }
}

module.exports = { toScreenPoint }
