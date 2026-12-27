// A touch starts as a possible tap; after crossing the threshold, its axis is
// fixed for the entire gesture. Keep this independent of DOM/WASM for tests.
const TAP_SLOP = 10

export function beginTouch(clientX, clientY, x, y) {
  return { axis: null, startX: clientX, startY: clientY, lastX: clientX, lastY: clientY, x, y }
}

export function advanceTouch(touch, clientX, clientY) {
  let began = false
  if (touch.axis === null) {
    const dx = clientX - touch.startX, dy = clientY - touch.startY
    if (Math.hypot(dx, dy) < TAP_SLOP) return null
    touch.axis = Math.abs(dx) > Math.abs(dy) ? 'horizontal' : 'vertical'
    began = true
  }
  const motion = { axis: touch.axis, began, dx: clientX - touch.lastX, dy: clientY - touch.lastY }
  touch.lastX = clientX
  touch.lastY = clientY
  return motion
}

export function isTap(touch, clientX, clientY) {
  return touch.axis === null && Math.hypot(clientX - touch.startX, clientY - touch.startY) < TAP_SLOP
}
