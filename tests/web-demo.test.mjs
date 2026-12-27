// Run after scripts/build-web.py: node --test tests/web-demo.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { beginTouch, advanceTouch, isTap } from '../web/site/touch.js'
import { openLeagueSurface } from '../target/web-demo/app.js'
import { EV } from '../target/web-demo/abi.js'

test('touch tap slop, axis lock, and returned deltas', () => {
  const tap = beginTouch(100, 100, 1600, 1600)
  assert.equal(advanceTouch(tap, 105, 105), null)
  assert.equal(isTap(tap, 105, 105), true)
  assert.equal(isTap(tap, 150, 100), false)
  const horizontal = beginTouch(100, 100, 1600, 1600)
  assert.deepEqual(advanceTouch(horizontal, 70, 105), { axis: 'horizontal', began: true, dx: -30, dy: 5 })
  assert.deepEqual(advanceTouch(horizontal, 65, 20), { axis: 'horizontal', began: false, dx: -5, dy: -85 })
  assert.equal(isTap(horizontal, 100, 100), false)
  const vertical = beginTouch(100, 100, 1600, 1600)
  assert.deepEqual(advanceTouch(vertical, 101, 80), { axis: 'vertical', began: true, dx: 1, dy: -20 })
  assert.deepEqual(advanceTouch(vertical, 120, 55), { axis: 'vertical', began: false, dx: 19, dy: -25 })
  assert.equal(isTap(vertical, 100, 100), false)
})

async function surface() {
  const bytes = await readFile(new URL('../target/web-demo/surface.wasm', import.meta.url))
  const ui = await openLeagueSurface(bytes, 980, 640, true)
  let t = 0, f = ui.step(t)
  function step(kind = EV.tick, mods = 0, a = 0, b = 0, ms = 20) {
    f = ui.step(t += ms, kind, mods, a, b)
    return f
  }
  function click(prefix) {
    const control = f.controls.find(c => c.name.startsWith(prefix))
    assert.ok(control, `Missing control: ${prefix}`)
    const [x, y, w, h] = control.rect
    const px = Math.round((x + w / 2) * 16), py = Math.round((y + h / 2) * 16)
    for (const ev of [EV.move, EV.down, EV.up]) step(ev, 0, px, py)
    step(EV.tick, 0, 0, 0, 350)
  }
  return { ui, step, click, frame: () => f }
}

for (const label of ['Copy username', 'Copy account ID', 'Copy password']) {
  test(`WASM: ${label} is explicitly simulated`, async () => {
    const s = await surface()
    s.click('More actions:')
    s.click(label)
    const text = s.frame().runs.map(r => r.text).join('\n')
    assert.match(text, /Copy simulated\. Nothing was written to your clipboard\./)
    assert.doesNotMatch(text, /password copied|clipboard.*seconds/i)
  })
}

test('WASM: the same precise scroll event used by a swipe moves the account list without activating a card', async () => {
  const s = await surface()
  const visible = () => s.frame().controls.filter(c => c.name.startsWith('More actions:')).map(c => c.name)
  const before = visible()
  assert.ok(before.length > 0)
  const touch = beginTouch(100, 300, 1600, 4800)
  const motion = advanceTouch(touch, 100, 100)
  assert.equal(motion.axis, 'vertical')
  s.step(EV.move, 0, touch.x, touch.y)
  s.step(EV.scroll, 0x00400000, 0, motion.dy * 16)
  s.step(EV.tick, 0, 0, 0, 350)
  assert.notDeepEqual(visible(), before)
  assert.ok(!s.frame().modal)
  assert.equal(isTap(touch, 100, 100), false)
})
