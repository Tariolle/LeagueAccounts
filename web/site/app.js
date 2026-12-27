// League Accounts browser host over Blood's `ui.web` WASM surface.
// Renders all bands in exact order (quads -> tris -> images -> strokes -> text runs)
// onto a single HiDPI Canvas 2D, with:
//   - Pre-scaled wallpaper cache (avoids resampling 12 MP magic.jpg every frame)
//   - Static base-layer offscreen cache (overlays/login/modals blit base in <0.2 ms)
//   - 1/4-resolution cached frost blur (avoids full-res 2880x1620 blur every frame)
//   - Single-pass band bucketing & minimal ctx.clip/font state churn
//   - rAF-coalesced pointermove (caps mousemove paints to display refresh rate)
//   - Upstream `bindEditor` text editing, password masking, and bulk-add textarea bridge

import {
  ABI_VERSION, HEADER_WORDS, HEADER_BYTES, MAX_EDIT_BYTES,
  FLAG_RING, FLAG_QUIT, FLAG_HAS_FOCUS_VALUE, FLAG_MODAL, CTRL_OVERLAY,
  QUAD_OVERLAY, QUAD_FROST, QUAD_CLIP_INDEX, QUAD_OVERLAY_BAND_SHIFT, QUAD_OVERLAY_BAND_MASK,
  STROKE_KIND, CAP_ROUND, CAP_DASH, NO_CLIP,
  HEADER, STRIDE, QUAD, STROKE, CLIP, A11Y, ROLE, A11Y_FLAG, A11Y_ACT, EV, EDIT_OP,
  decodeWakeup,
} from './abi.js'
import { bindEditor } from './editor.js'
import { decodeHalf, drawQuads2d, readRuns } from './render.js'
import { formatTrap } from './trap.js'
import { beginTouch, advanceTouch, isTap } from './touch.js'

const IMAGE_CLIP_INDEX = 32
const IMAGE_BAND_SHIFT = 8
const IMAGE_BAND_MASK = 0xff00
const BUTTON_RIGHT_MOD = 1 << 16
const UI_WHEEL_PRECISE = 0x00400000
const MAX_I32 = 0x7fffffff
const MAX_U64 = 0xffffffffffffffffn
const MAX_U64_MS = Number(MAX_U64) / 1e6
const TAU = Math.PI * 2

const IS_MAC = typeof navigator !== 'undefined'
  && /Mac|iPhone|iPad|iPod/i.test(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '')

// Exact weights matching each font's OS/2 usWeightClass so Canvas 2D never synthesizes faux bold.
const LATIN_FACES = {
  0: '400 {s}px "LA-Body", system-ui, sans-serif',
  1: '500 {s}px "LA-Strong", system-ui, sans-serif',
  2: '500 {s}px "LA-Strong", system-ui, sans-serif',
  3: '700 {s}px "LA-Title", Georgia, serif',
  4: '400 {s}px ui-monospace, Consolas, monospace',
  5: '400 {s}px "LA-Body", system-ui, sans-serif',
  6: '400 {s}px ui-monospace, Consolas, monospace',
  16: '700 {s}px "LA-Title", Georgia, serif',
  17: '700 {s}px "LA-Caps", Georgia, serif',
  18: '500 {s}px "LA-Heading", Georgia, serif',
  19: '400 {s}px "LA-Body", system-ui, sans-serif',
  20: '500 {s}px "LA-Strong", system-ui, sans-serif',
  21: '500 {s}px "LA-Mask", monospace',
  22: '400 {s}px "LA-Prose", system-ui, sans-serif',
}

const CJK_FACES = {
  ...LATIN_FACES,
  16: '500 {s}px "LA-ZhTitle", "LA-Title", serif',
  17: '500 {s}px "LA-ZhTitle", "LA-Caps", serif',
  18: '500 {s}px "LA-ZhTitle", "LA-Heading", serif',
  19: '400 {s}px "LA-ZhBody", system-ui, sans-serif',
  20: '700 {s}px "LA-ZhBold", system-ui, sans-serif',
  22: '400 {s}px "LA-ZhBody", system-ui, sans-serif',
}

const DEFAULT_LINE_EM = {
  latin: { 16: 1.264, 17: 1.264, 18: 1.264, 19: 1.1, 20: 1.1, 21: 1.1, 22: 1.42 },
  cjk: { 16: 1.184, 17: 1.184, 18: 1.184, 19: 1.448, 20: 1.448, 21: 1.1, 22: 1.448 },
}

const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
const encoder = new TextEncoder()

function msToNs(now) {
  if (typeof now !== 'number' || !Number.isFinite(now) || now <= 0) return 0n
  if (now >= MAX_U64_MS) return MAX_U64
  const ns = BigInt(Math.round(now * 1e6))
  return ns <= 0n ? 0n : ns > MAX_U64 ? MAX_U64 : ns
}

function toBasisU64(basis, fallback) {
  if (basis === undefined || basis === null) return fallback
  if (typeof basis === 'bigint') {
    if (basis < 0n || basis > MAX_U64) throw RangeError(`Invalid edit basis (${basis})`)
    return basis
  }
  if (typeof basis === 'number' && Number.isSafeInteger(basis) && basis >= 0) return BigInt(basis)
  throw RangeError(`Invalid edit basis (${basis})`)
}

// ---------------------------------------------------------------------------
// Pre-rendered browser art slots from `art.json`
// ---------------------------------------------------------------------------
function makeCanvas(w, h) {
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(w))
  c.height = Math.max(1, Math.round(h))
  return c
}

async function loadArtSlots(entries, dpr) {
  const scale = Math.max(1, Math.min(2, dpr))
  const uniqueUrls = [...new Set(entries.map(e => e.file))]
  const rawImages = new Map()
  await Promise.all(uniqueUrls.map(async url => {
    const img = new Image()
    img.decoding = 'async'
    img.src = url
    try {
      await img.decode()
      rawImages.set(url, img)
    } catch (err) {
      console.warn('Art failed to decode:', url, err)
    }
  }))

  const slots = new Map()
  let ringSlotId = 0
  let bgSlotId = 0

  for (const e of entries) {
    const img = rawImages.get(e.file)
    if (!img) continue
    if (e.kind === 'raw') {
      slots.set(e.id, img)
      if (e.name === 'backgrounds/magic.jpg') bgSlotId = e.id
      continue
    }
    if (e.kind === 'icon') {
      const s = Math.max(1, Math.round(e.size * scale))
      const c = makeCanvas(s, s)
      const cx = c.getContext('2d')
      const ratio = Math.min(s / img.naturalWidth, s / img.naturalHeight)
      const tw = Math.max(1, Math.round(img.naturalWidth * ratio))
      const th = Math.max(1, Math.round(img.naturalHeight * ratio))
      cx.drawImage(img, Math.floor((s - tw) / 2), Math.floor((s - th) / 2), tw, th)
      cx.globalCompositeOperation = 'source-in'
      const r = (e.rgb >> 16) & 255, g = (e.rgb >> 8) & 255, b = e.rgb & 255
      cx.fillStyle = `rgb(${r},${g},${b})`
      cx.fillRect(0, 0, s, s)
      if (e.mobileCrop) {
        const mw = Math.max(1, Math.round(10 * scale))
        const mh = Math.max(1, Math.round(14 * scale))
        const mc = makeCanvas(mw, mh)
        mc.getContext('2d').drawImage(c, Math.floor((s - mw) / 2), Math.floor((s - mh) / 2), mw, mh, 0, 0, mw, mh)
        slots.set(e.id, mc)
      } else {
        slots.set(e.id, c)
      }
      continue
    }
    if (e.kind === 'fit' || e.kind === 'faded' || e.kind === 'lit' || e.kind === 'ring') {
      const w = Math.max(1, Math.round(e.w * scale))
      const h = Math.max(1, Math.round(e.h * scale))
      const c = makeCanvas(w, h)
      const cx = c.getContext('2d')
      const ratio = Math.min(w / img.naturalWidth, h / img.naturalHeight)
      const tw = Math.max(1, Math.round(img.naturalWidth * ratio))
      const th = Math.max(1, Math.round(img.naturalHeight * ratio))
      if (e.kind === 'faded') cx.filter = 'grayscale(85%) brightness(75%)'
      if (e.kind === 'lit') cx.filter = 'brightness(122%)'
      cx.drawImage(img, Math.floor((w - tw) / 2), Math.floor((h - th) / 2), tw, th)
      cx.filter = 'none'
      slots.set(e.id, c)
      if (e.kind === 'ring') ringSlotId = e.id
      continue
    }
    if (e.kind === 'sprite') {
      const sw = img.naturalWidth
      const sh = img.naturalHeight / e.states
      const w = Math.max(1, Math.round(e.w * scale))
      const h = Math.max(1, Math.round(e.h * scale))
      const c = makeCanvas(w, h)
      c.getContext('2d').drawImage(img, 0, sh * e.state, sw, sh, 0, 0, w, h)
      slots.set(e.id, c)
      continue
    }
    if (e.kind === 'rail') {
      const c = makeCanvas(Math.round(4 * scale), Math.round(4 * scale))
      const cx = c.getContext('2d')
      let sx = 0, sy = 0
      if (e.edge === 'right') sx = Math.max(0, img.naturalWidth - 4)
      if (e.edge === 'bottom') sy = Math.max(0, img.naturalHeight - 4)
      cx.drawImage(img, sx, sy, 4, 4, 0, 0, c.width, c.height)
      slots.set(e.id, c)
    }
  }
  return { slots, ringSlotId, bgSlotId, bgCache: null, bgW: 0, bgH: 0 }
}

// ---------------------------------------------------------------------------
// Single-pass band bucketing & fast base-layer digest
// ---------------------------------------------------------------------------
function bucketFrame(frame, ringSlotId) {
  const mkLayer = () => ({
    maxBand: -1,
    hasQuad: new Uint8Array(16),
    tris: [],
    images: [],
    strokes: [],
    runs: [],
    hasRing: false,
  })
  const base = mkLayer()
  const ov = mkLayer()
  let frost = null

  const ensureBand = (layer, b) => {
    if (b > layer.maxBand) layer.maxBand = b
    if (b >= layer.hasQuad.length) {
      const next = new Uint8Array(b + 8)
      next.set(layer.hasQuad)
      layer.hasQuad = next
    }
  }

  let h1 = 0x811c9dc5
  const mix = v => { h1 = Math.imul(h1 ^ (v >>> 0), 0x01000193) >>> 0 }
  const mixSlice = (u8, off, len) => {
    for (let k = 0; k + 4 <= len; k += 4) {
      mix(u8[off + k] | (u8[off + k + 1] << 8) | (u8[off + k + 2] << 16) | (u8[off + k + 3] << 24))
    }
  }

  if (frame.count) {
    const dv = new DataView(frame.quads.buffer, frame.quads.byteOffset, frame.count * STRIDE.quad)
    const u8 = frame.quads
    for (let i = 0; i < frame.count; i++) {
      const p = i * STRIDE.quad
      const f = dv.getUint32(p + QUAD.flags, true)
      if (f & QUAD_FROST) {
        const alpha = decodeHalf(dv.getUint16(p + QUAD.border + 6, true))
        if (alpha > 0.01 && (!frost || alpha > frost.alpha)) {
          frost = { alpha: Math.min(1, alpha), top: dv.getFloat32(p + QUAD.rect + 4, true) }
        }
      }
      const b = (f & QUAD_OVERLAY_BAND_MASK) >>> QUAD_OVERLAY_BAND_SHIFT
      const layer = (f & QUAD_OVERLAY) ? ov : base
      ensureBand(layer, b)
      layer.hasQuad[b] = 1
      if (!(f & QUAD_OVERLAY)) mixSlice(u8, p, STRIDE.quad)
    }
  }

  if (frame.triCount) {
    const dv = new DataView(frame.tris.buffer, frame.tris.byteOffset, frame.triCount * STRIDE.tri)
    const u8 = frame.tris
    for (let i = 0; i < frame.triCount; i++) {
      const p = i * STRIDE.tri
      const f = dv.getUint32(p + 52, true)
      const b = (f & 0xff00) >>> 8
      const layer = (f & QUAD_OVERLAY) ? ov : base
      ensureBand(layer, b)
      ;(layer.tris[b] ??= []).push(p)
      if (!(f & QUAD_OVERLAY)) mixSlice(u8, p, STRIDE.tri)
    }
  }

  if (frame.imageCount) {
    const dv = new DataView(frame.images.buffer, frame.images.byteOffset, frame.imageCount * STRIDE.image)
    const u8 = frame.images
    for (let i = 0; i < frame.imageCount; i++) {
      const p = i * STRIDE.image
      const f = dv.getUint32(p + 60, true)
      const b = (f & IMAGE_BAND_MASK) >>> IMAGE_BAND_SHIFT
      const layer = (f & QUAD_OVERLAY) ? ov : base
      ensureBand(layer, b)
      ;(layer.images[b] ??= []).push(p)
      if (!(f & QUAD_OVERLAY)) {
        if (dv.getUint32(p + 56, true) === ringSlotId) layer.hasRing = true
        mixSlice(u8, p, STRIDE.image)
      }
    }
  }

  if (frame.strokeCount) {
    const dv = new DataView(frame.strokes.buffer, frame.strokes.byteOffset, frame.strokeCount * STRIDE.stroke)
    const u8 = frame.strokes
    for (let i = 0; i < frame.strokeCount; i++) {
      const p = i * STRIDE.stroke
      const f = dv.getUint32(p + STROKE.meta + 8, true)
      const b = (f & 0xff00) >>> 8
      const layer = (f & QUAD_OVERLAY) ? ov : base
      ensureBand(layer, b)
      ;(layer.strokes[b] ??= []).push(p)
      if (!(f & QUAD_OVERLAY)) mixSlice(u8, p, STRIDE.stroke)
    }
  }

  for (let i = 0; i < frame.runs.length; i++) {
    const r = frame.runs[i]
    const b = r.band || 0
    const layer = r.overlay ? ov : base
    ensureBand(layer, b)
    ;(layer.runs[b] ??= []).push(r)
    if (!r.overlay) {
      mix(Math.round(r.x * 16)); mix(Math.round(r.y * 16))
      mix(Math.round(r.w * 16)); mix(Math.round(r.h * 16))
      mix(r.face); mix(r.text.length)
      for (let k = 0; k < r.text.length; k++) mix(r.text.charCodeAt(k))
      for (let k = 0; k < r.ink.length; k++) mix(r.ink.charCodeAt(k))
    }
  }

  if (frame.clipCount) {
    mixSlice(frame.clips, 0, frame.clipCount * STRIDE.clip)
  }

  return { base, ov, frost, baseDigest: h1 }
}

// ---------------------------------------------------------------------------
// Band-aware Canvas 2D painters
// ---------------------------------------------------------------------------
function roundedRectPath(ctx, x, y, w, h, tl, tr, br, bl) {
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, [tl, tr, br, bl])
}

function applyClip(ctx, cx, cy, cw, ch, hasIdx, clipIdx, clipsView, clipCount, scale) {
  if (hasIdx) {
    if (clipIdx >= clipCount) return false
    const cp = clipIdx * STRIDE.clip
    const x = clipsView.getFloat32(cp + CLIP.rect, true)
    const y = clipsView.getFloat32(cp + CLIP.rect + 4, true)
    const w = clipsView.getFloat32(cp + CLIP.rect + 8, true)
    const h = clipsView.getFloat32(cp + CLIP.rect + 12, true)
    if (x === 0 && y === 0 && w === 0 && h === 0) return true
    if (!(w > 0 && h > 0)) return false
    const tl = Math.max(0, clipsView.getFloat32(cp + CLIP.radii, true)) * scale
    const tr = Math.max(0, clipsView.getFloat32(cp + CLIP.radii + 4, true)) * scale
    const br = Math.max(0, clipsView.getFloat32(cp + CLIP.radii + 8, true)) * scale
    const bl = Math.max(0, clipsView.getFloat32(cp + CLIP.radii + 12, true)) * scale
    roundedRectPath(ctx, x * scale, y * scale, w * scale, h * scale, tl, tr, br, bl)
    ctx.clip()
    return true
  }
  if (cx === 0 && cy === 0 && cw === 0 && ch === 0) return true
  if (!(cw > 0 && ch > 0)) return false
  ctx.beginPath()
  ctx.rect(cx * scale, cy * scale, cw * scale, ch * scale)
  ctx.clip()
  return true
}

function linearToSrgb(c) {
  if (!(c > 0)) return 0
  if (c >= 1) return 1
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055
}

function premulHalfColor(dv, off) {
  const rawA = decodeHalf(dv.getUint16(off + 6, true))
  if (!(rawA > 0.0005) || !Number.isFinite(rawA)) return null
  const r = decodeHalf(dv.getUint16(off, true))
  const g = decodeHalf(dv.getUint16(off + 2, true))
  const b = decodeHalf(dv.getUint16(off + 4, true))
  const a = Math.min(1, rawA)
  const sr = Math.round(linearToSrgb(r / rawA) * 255)
  const sg = Math.round(linearToSrgb(g / rawA) * 255)
  const sb = Math.round(linearToSrgb(b / rawA) * 255)
  return `rgba(${sr},${sg},${sb},${a})`
}

function drawTrisList(ctx, list, dv, clipsView, clipCount, scale) {
  if (!list || !list.length) return
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  for (let i = 0; i < list.length; i++) {
    const p = list[i]
    const clipIx = dv.getUint32(p + 48, true)
    const c0 = premulHalfColor(dv, p + 24)
    const c1 = premulHalfColor(dv, p + 32)
    const c2 = premulHalfColor(dv, p + 40)
    if (!c0 && !c1 && !c2) continue
    const x0 = dv.getFloat32(p, true) * scale, y0 = dv.getFloat32(p + 4, true) * scale
    const x1 = dv.getFloat32(p + 8, true) * scale, y1 = dv.getFloat32(p + 12, true) * scale
    const x2 = dv.getFloat32(p + 16, true) * scale, y2 = dv.getFloat32(p + 20, true) * scale
    const needsClip = clipIx !== NO_CLIP
    if (needsClip) {
      ctx.save()
      if (!applyClip(ctx, 0, 0, 0, 0, true, clipIx, clipsView, clipCount, scale)) { ctx.restore(); continue }
    }
    if (c0 === c1 && c1 === c2) {
      ctx.fillStyle = c0
    } else {
      const g = ctx.createLinearGradient(x0, y0, (x1 + x2) / 2, (y1 + y2) / 2)
      g.addColorStop(0, c0 || 'rgba(0,0,0,0)')
      g.addColorStop(1, c1 || c2 || 'rgba(0,0,0,0)')
      ctx.fillStyle = g
    }
    ctx.beginPath()
    ctx.moveTo(x0, y0)
    ctx.lineTo(x1, y1)
    ctx.lineTo(x2, y2)
    ctx.closePath()
    ctx.fill()
    if (needsClip) ctx.restore()
  }
}

function bezierSpeedInt(x, d2, eps) {
  const r = Math.sqrt(x * x + d2)
  let lt = 0
  if (d2 > eps) lt = d2 * Math.sign(x) * Math.log(Math.max((Math.abs(x) + r) / Math.sqrt(d2), 1))
  return 0.5 * (x * r + lt)
}

function bezierArcLen(ax, ay, bx, by, t) {
  const c2 = ax * ax + ay * ay
  const a2 = bx * bx + by * by
  if (a2 <= 1e-4 * c2) return t * Math.hypot(ax + 0.5 * t * bx, ay + 0.5 * t * by)
  const sa = Math.sqrt(a2)
  const u0 = (ax * bx + ay * by) / sa
  const u1 = u0 + sa * t
  const d2 = Math.max(c2 - u0 * u0, 0)
  const eps = 1e-10 * Math.max(c2, a2)
  return Math.max((bezierSpeedInt(u1, d2, eps) - bezierSpeedInt(u0, d2, eps)) / sa, 0)
}

function bezierTForS(ax, ay, bx, by, total, sNorm) {
  if (sNorm <= 0 || sNorm >= 1 || total <= 1e-6) return sNorm
  const goal = sNorm * total
  let lo = 0, hi = 1, t = sNorm
  for (let i = 0; i < 6; i++) {
    const err = bezierArcLen(ax, ay, bx, by, t) - goal
    if (Math.abs(err) <= 1e-5 * total) return t
    if (err < 0) lo = t
    else hi = t
    const spd = Math.hypot(ax + t * bx, ay + t * by)
    const mid = 0.5 * (lo + hi)
    const cand = spd > 1e-5 ? t - err / spd : mid
    t = cand > lo && cand < hi ? cand : mid
  }
  return t
}

function trimBezier2d(x0, y0, cx, cy, x1, y1, lo, hi) {
  if (lo === 0 && hi === 1) return [x0, y0, cx, cy, x1, y1]
  const ax = cx - x0, ay = cy - y0
  const bx = x0 - 2 * cx + x1, by = y0 - 2 * cy + y1
  let curved = false, total = 0
  if (bx * bx + by * by > 1e-4 * (ax * ax + ay * ay)) {
    total = bezierArcLen(ax, ay, bx, by, 1)
    curved = Number.isFinite(total) && total > 1e-6
  }
  const t0 = curved ? bezierTForS(ax, ay, bx, by, total, lo) : lo
  const t1 = curved ? Math.max(t0, bezierTForS(ax, ay, bx, by, total, hi)) : hi
  const lerp = (a, b, t) => a + (b - a) * t
  const p01x = lerp(x0, cx, t0), p01y = lerp(y0, cy, t0)
  const p12x = lerp(cx, x1, t0), p12y = lerp(cy, y1, t0)
  const px = lerp(p01x, p12x, t0), py = lerp(p01y, p12y, t0)
  const t = t0 >= 1 ? 0 : (t1 - t0) / (1 - t0)
  const c1x = lerp(px, p12x, t), c1y = lerp(py, p12y, t)
  const r2x = lerp(p12x, x1, t), r2y = lerp(p12y, y1, t)
  return [px, py, c1x, c1y, lerp(c1x, r2x, t), lerp(c1y, r2y, t)]
}

function drawStrokesList(ctx, list, dv, clipsView, clipCount, scale) {
  if (!list || !list.length) return
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  ctx.lineJoin = 'round'
  for (let i = 0; i < list.length; i++) {
    const p = list[i]
    const clipIx = dv.getUint32(p + STROKE.meta, true)
    if (clipIx !== NO_CLIP && clipIx >= clipCount) continue
    const caps = dv.getUint32(p + STROKE.meta + 8, true)
    const kind = dv.getUint32(p + STROKE.meta + 12, true)
    const col = premulHalfColor(dv, p + STROKE.ink)
    if (!col) continue
    const hw = dv.getFloat32(p + STROKE.endW + 8, true)
    const lenPt = dv.getFloat32(p + STROKE.endW + 12, true)
    if (!Number.isFinite(hw) || !(hw > 0)) continue
    const s0 = decodeHalf(dv.getUint16(p + STROKE.arc, true))
    const s1 = decodeHalf(dv.getUint16(p + STROKE.arc + 2, true))
    const period = decodeHalf(dv.getUint16(p + STROKE.arc + 6, true))
    if (!Number.isFinite(s0) || !Number.isFinite(s1) || !(s1 > s0)) continue
    const lo = Math.max(0, s0), hi = Math.min(1, s1)
    if (!(hi > lo)) continue
    const x0 = dv.getFloat32(p + STROKE.ctrl, true)
    const y0 = dv.getFloat32(p + STROKE.ctrl + 4, true)
    const cx = dv.getFloat32(p + STROKE.ctrl + 8, true)
    const cy = dv.getFloat32(p + STROKE.ctrl + 12, true)
    const x1 = dv.getFloat32(p + STROKE.endW, true)
    const y1 = dv.getFloat32(p + STROKE.endW + 4, true)
    const dutyQ8 = dv.getUint32(p + STROKE.meta + 4, true)
    const roundCap = (caps & CAP_ROUND) !== 0
    const dashed = (caps & CAP_DASH) !== 0 && Number.isFinite(period) && period > 0.01
    const duty = dashed ? Math.min(255, dutyQ8) / 255 : 1
    const useLen = Number.isFinite(lenPt) ? lenPt : 0
    const activeDash = dashed && useLen !== 0 && duty < 1

    const needsSave = clipIx !== NO_CLIP || activeDash
    if (needsSave) {
      ctx.save()
      if (clipIx !== NO_CLIP && !applyClip(ctx, 0, 0, 0, 0, true, clipIx, clipsView, clipCount, 1)) {
        ctx.restore()
        continue
      }
    }
    ctx.strokeStyle = col
    ctx.fillStyle = col
    ctx.lineWidth = hw * 2
    ctx.lineCap = roundCap && !activeDash ? 'round' : 'butt'
    if (activeDash) {
      ctx.setLineDash([period * duty, period * (1 - duty)])
      ctx.lineDashOffset = useLen > 0
        ? (lo * useLen) % period
        : (lo * -useLen + period * duty) % period
    }
    ctx.beginPath()
    if (kind === STROKE_KIND.line) {
      if (x0 === x1 && y0 === y1) {
        ctx.arc(x0, y0, hw, 0, TAU)
        ctx.fill()
      } else {
        ctx.moveTo(x0 + (x1 - x0) * lo, y0 + (y1 - y0) * lo)
        ctx.lineTo(x0 + (x1 - x0) * hi, y0 + (y1 - y0) * hi)
        ctx.stroke()
      }
    } else if (kind === STROKE_KIND.bezier) {
      const [bx0, by0, bcx, bcy, bx1, by1] = trimBezier2d(x0, y0, cx, cy, x1, y1, lo, hi)
      ctx.moveTo(bx0, by0)
      ctx.quadraticCurveTo(bcx, bcy, bx1, by1)
      ctx.stroke()
    } else if (kind === STROKE_KIND.arc) {
      const sweep = cy - cx
      if (Number.isFinite(sweep) && sweep !== 0 && Number.isFinite(x1) && x1 >= 0) {
        const arcStart = cx + sweep * lo
        let arcEnd = cx + sweep * hi
        if (Math.abs(arcEnd - arcStart) >= TAU - 1e-6) arcEnd = arcStart + (sweep > 0 ? TAU : -TAU)
        if (x1 === 0) {
          ctx.arc(x0, y0, hw, 0, TAU)
          ctx.fill()
        } else {
          ctx.arc(x0, y0, x1, arcStart, arcEnd, sweep < 0)
          ctx.stroke()
        }
      }
    }
    if (needsSave) ctx.restore()
  }
}

function drawImagesList(ctx, list, data, clipsView, clipCount, art, scale, nowMs) {
  if (!list || !list.length) return
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  for (let i = 0; i < list.length; i++) {
    const p = list[i]
    const slotId = data.getUint32(p + 56, true)
    const bmp = art.slots.get(slotId)
    if (!bmp) continue
    const x = data.getFloat32(p, true)
    const y = data.getFloat32(p + 4, true)
    const w = data.getFloat32(p + 8, true)
    const h = data.getFloat32(p + 12, true)
    if (!(w > 0 && h > 0)) continue
    const alpha = Math.max(0, Math.min(1, decodeHalf(data.getUint16(p + 54, true))))
    if (alpha <= 0.001) continue
    const flags = data.getUint32(p + 60, true)
    const cx = data.getFloat32(p + 16, true)
    const cy = data.getFloat32(p + 20, true)
    const cw = data.getFloat32(p + 24, true)
    const ch = data.getFloat32(p + 28, true)
    const u0 = data.getFloat32(p + 32, true)
    const v0 = data.getFloat32(p + 36, true)
    const u1 = data.getFloat32(p + 40, true)
    const v1 = data.getFloat32(p + 44, true)
    const hasIdx = !!(flags & IMAGE_CLIP_INDEX)
    const hasInlineClip = !hasIdx && !(cx === 0 && cy === 0 && cw === 0 && ch === 0)
    const isRing = slotId === art.ringSlotId
    const needsSave = hasIdx || hasInlineClip || isRing || alpha < 0.999

    const dx = x * scale, dy = y * scale, dw = w * scale, dh = h * scale
    if (needsSave) {
      ctx.save()
      if ((hasIdx || hasInlineClip) && !applyClip(ctx, cx, cy, cw, ch, hasIdx, flags >>> 16, clipsView, clipCount, scale)) {
        ctx.restore()
        continue
      }
      if (alpha < 0.999) ctx.globalAlpha = alpha
    }

    if (isRing) {
      const angle = ((nowMs % 4000) / 4000) * TAU
      ctx.translate(dx + dw / 2, dy + dh / 2)
      ctx.rotate(angle)
      ctx.drawImage(bmp, -dw / 2, -dh / 2, dw, dh)
    } else if (slotId === art.bgSlotId && u0 === 0 && v0 === 0 && u1 === 1 && v1 === 1) {
      // Cache the 4220x2880 wallpaper at exact target pixel size so frames blit 1:1 instead of resampling 12 MP.
      const tw = Math.max(1, Math.round(dw)), th = Math.max(1, Math.round(dh))
      if (!art.bgCache || art.bgW !== tw || art.bgH !== th) {
        art.bgCache = makeCanvas(tw, th)
        art.bgW = tw
        art.bgH = th
        art.bgCache.getContext('2d', { alpha: false }).drawImage(bmp, 0, 0, tw, th)
      }
      ctx.drawImage(art.bgCache, Math.round(dx), Math.round(dy))
    } else if (u0 === 0 && v0 === 0 && u1 === 1 && v1 === 1) {
      ctx.drawImage(bmp, dx, dy, dw, dh)
    } else {
      const sw = bmp.width || bmp.naturalWidth
      const sh = bmp.height || bmp.naturalHeight
      ctx.drawImage(bmp, u0 * sw, v0 * sh, (u1 - u0) * sw, (v1 - v0) * sh, dx, dy, dw, dh)
    }

    if (needsSave) ctx.restore()
  }
}

function wrapLines(ctx, text, maxPx) {
  const limit = Math.max(1, maxPx)
  const out = []
  const paragraphs = text.split('\n')
  for (const para of paragraphs) {
    if (!para.length) { out.push(''); continue }
    let line = ''
    let word = ''
    const flushWord = () => {
      if (!word) return
      if (!line) {
        line = word
      } else if (ctx.measureText(`${line} ${word}`).width <= limit) {
        line = `${line} ${word}`
      } else {
        out.push(line)
        line = word
      }
      word = ''
    }
    for (const ch of para) {
      if (ch === ' ') { flushWord(); continue }
      const cp = ch.codePointAt(0)
      if (cp >= 0x2e80) {
        flushWord()
        if (!line) line = ch
        else if (ctx.measureText(line + ch).width <= limit) line += ch
        else { out.push(line); line = ch }
        continue
      }
      if (word && ctx.measureText(word + ch).width > limit) {
        if (line) { out.push(line); line = '' }
        out.push(word)
        word = ch
      } else {
        word += ch
      }
    }
    flushWord()
    out.push(line)
  }
  return out
}

const ALIGN_NAMES = ['left', 'center', 'right']

function drawRunsList(ctx, list, scale, faces, lineEmMap) {
  if (!list || !list.length) return
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.textBaseline = 'middle'
  let lastFont = '', lastFill = '', lastAlign = ''
  for (let i = 0; i < list.length; i++) {
    const r = list[i]
    if (!r.text || !(r.w > 0 && r.h > 0)) continue

    let hasParentClip = false
    if (r.bounds) {
      const [bx, by, bw, bh] = r.bounds
      if (!(bx === 0 && by === 0 && bw === 0 && bh === 0)) {
        if (!(bw > 0 && bh > 0)) continue
        hasParentClip = true
      }
    }
    const lineEm = lineEmMap[r.face] ?? 1.25
    const lineH = lineEm * r.size
    const isMultiline = r.text.includes('\n') || r.h > lineH * 1.45
    const hasScaleY = !!(r.scaleY && Math.abs(r.scaleY - 1) > 0.001)
    // Skip expensive ctx.save()/clip()/restore() on simple unclipped single-line runs.
    const needsSave = hasParentClip || isMultiline || hasScaleY

    const fontTpl = faces[r.face] ?? faces[19] ?? faces[0]
    const fontStr = fontTpl.replace('{s}', String(r.size * scale))
    const alignStr = ALIGN_NAMES[r.align] ?? 'left'
    const tx = (r.align === 1 ? r.x + r.w / 2 : r.align === 2 ? r.x + r.w : r.x) * scale

    if (needsSave) {
      ctx.save()
      if (hasParentClip) {
        const [bx, by, bw, bh] = r.bounds
        if (r.radii) {
          roundedRectPath(ctx, bx * scale, by * scale, bw * scale, bh * scale,
            r.radii[0] * scale, r.radii[1] * scale, r.radii[2] * scale, r.radii[3] * scale)
        } else {
          ctx.beginPath()
          ctx.rect(bx * scale, by * scale, bw * scale, bh * scale)
        }
        ctx.clip()
      }
      if (isMultiline) {
        ctx.beginPath()
        ctx.rect(r.x * scale, r.y * scale, (r.w + 0.5) * scale, (r.h + 0.5) * scale)
        ctx.clip()
      }
      ctx.font = fontStr
      ctx.fillStyle = r.ink
      ctx.textAlign = alignStr
      ctx.textBaseline = 'middle'
      if (isMultiline) {
        const lines = wrapLines(ctx, r.text, (r.w + 0.5) * scale)
        for (let li = 0; li < lines.length; li++) {
          const ty = Math.round((r.y + lineH * (li + 0.5)) * scale)
          if (lines[li]) ctx.fillText(lines[li], tx, ty)
        }
      } else {
        const ty = Math.round((r.y + r.h / 2) * scale)
        if (hasScaleY) {
          ctx.translate(tx, ty)
          ctx.scale(1, r.scaleY)
          ctx.fillText(r.text, 0, 0)
        } else {
          ctx.fillText(r.text, tx, ty)
        }
      }
      ctx.restore()
      lastFont = ''; lastFill = ''; lastAlign = ''
    } else {
      if (fontStr !== lastFont) { ctx.font = fontStr; lastFont = fontStr }
      if (r.ink !== lastFill) { ctx.fillStyle = r.ink; lastFill = r.ink }
      if (alignStr !== lastAlign) { ctx.textAlign = alignStr; lastAlign = alignStr }
      ctx.fillText(r.text, tx, Math.round((r.y + r.h / 2) * scale))
    }
  }
}

function drawLayer(ctx, frame, layer, layerName, logW, logH, renderScale, art, faces, lineEmMap, nowMs) {
  if (layer.maxBand < 0) return
  const clipsView = frame.clipCount
    ? new DataView(frame.clips.buffer, frame.clips.byteOffset, frame.clipCount * STRIDE.clip)
    : null
  const triView = frame.triCount
    ? new DataView(frame.tris.buffer, frame.tris.byteOffset, frame.triCount * STRIDE.tri)
    : null
  const imgView = frame.imageCount
    ? new DataView(frame.images.buffer, frame.images.byteOffset, frame.imageCount * STRIDE.image)
    : null
  const strokeView = frame.strokeCount
    ? new DataView(frame.strokes.buffer, frame.strokes.byteOffset, frame.strokeCount * STRIDE.stroke)
    : null

  for (let b = 0; b <= layer.maxBand; b++) {
    if (layer.hasQuad[b]) drawQuads2d(ctx, frame, logW, logH, renderScale, layerName, false, b)
    if (layer.tris[b]) drawTrisList(ctx, layer.tris[b], triView, clipsView, frame.clipCount, renderScale)
    if (layer.images[b]) drawImagesList(ctx, layer.images[b], imgView, clipsView, frame.clipCount, art, renderScale, nowMs)
    if (layer.strokes[b]) drawStrokesList(ctx, layer.strokes[b], strokeView, clipsView, frame.clipCount, renderScale)
    if (layer.runs[b]) drawRunsList(ctx, layer.runs[b], renderScale, faces, lineEmMap)
  }
}

// ---------------------------------------------------------------------------
// Hardened WASM wrapper (ABI v2 checks, safe growth, trap poisoning, demo hooks)
// ---------------------------------------------------------------------------
export async function openLeagueSurface(wasmBytes, width, height, reduced) {
  const { module, instance: { exports: e } } = await WebAssembly.instantiate(wasmBytes, {})
  if (WebAssembly.Module.imports(module).length) throw Error('Unexpected WASM imports')
  let dead = false
  let lastFocus = 0n
  let lastFocusRev = 0n

  function guard(fn) {
    if (dead) throw Error('Blood WASM surface trapped and must be reopened')
    try {
      return fn()
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        dead = true
        throw formatTrap(e, err)
      }
      throw err
    }
  }

  function alloc(bytesLen) {
    if (!Number.isSafeInteger(bytesLen) || bytesLen <= 0 || bytesLen > MAX_I32) {
      throw RangeError(`WASM allocation size invalid (${bytesLen})`)
    }
    const ptr = e.blood_alloc(bytesLen, 16) >>> 0
    if (!ptr) throw Error(`blood_alloc(${bytesLen}) failed`)
    if (ptr + bytesLen > e.memory.buffer.byteLength) {
      throw RangeError(`WASM allocation out of bounds (${bytesLen} at ${ptr})`)
    }
    return ptr
  }

  if (typeof e.__wasm_call_ctors === 'function') guard(() => e.__wasm_call_ctors())
  const handle = guard(() => e.open_surface(width, height, reduced ? 1 : 0))
  if (!handle) throw Error('open_surface failed')

  const headerPtr = guard(() => alloc(HEADER_BYTES))
  const planes = {
    quads: { stride: STRIDE.quad, fn: e.read_surface_quads, ptr: 0, cap: 0 },
    tris: { stride: STRIDE.tri, fn: e.read_surface_tris, ptr: 0, cap: 0 },
    icons: { stride: STRIDE.icon, fn: e.read_surface_icons, ptr: 0, cap: 0 },
    runs: { stride: STRIDE.run, fn: e.read_surface_runs, ptr: 0, cap: 0 },
    glyphs: { stride: STRIDE.glyph, fn: e.read_surface_glyphs, ptr: 0, cap: 0 },
    strokes: { stride: STRIDE.stroke, fn: e.read_surface_strokes, ptr: 0, cap: 0 },
    images: { stride: STRIDE.image, fn: e.read_surface_images, ptr: 0, cap: 0 },
    clips: { stride: STRIDE.clip, fn: e.read_surface_clips, ptr: 0, cap: 0 },
    text: { stride: 1, fn: e.read_surface_text, ptr: 0, cap: 0 },
    controls: { stride: STRIDE.control, fn: e.read_surface_controls, ptr: 0, cap: 0 },
    names: { stride: 1, fn: e.read_surface_names, ptr: 0, cap: 0 },
    input: { stride: 1, fn: null, ptr: 0, cap: 0 },
    many: { stride: 1, fn: null, ptr: 0, cap: 0 },
  }

  function ensure(pl, count) {
    if (!Number.isSafeInteger(count) || count < 0 || count > 0xffffffff) {
      throw RangeError(`Invalid plane count (${count})`)
    }
    if (count <= pl.cap) return
    let next = pl.cap > 0 ? pl.cap : 32
    while (next < count) next *= 2
    let bytesLen = next * pl.stride
    if (!Number.isSafeInteger(bytesLen) || bytesLen > MAX_I32) {
      next = count
      bytesLen = count * pl.stride
    }
    const nextPtr = alloc(bytesLen)
    const oldPtr = pl.ptr
    const oldBytes = pl.cap * pl.stride
    pl.ptr = nextPtr
    pl.cap = next
    if (oldPtr) e.blood_free(oldPtr, oldBytes)
  }

  function pull(pl, count) {
    if (!count) return 0
    ensure(pl, count)
    const got = pl.fn(handle, pl.ptr, pl.cap) >>> 0
    if (got > pl.cap) return 0
    return got < count ? got : count
  }

  const view = (pl, count) => (count && pl.ptr) ? new Uint8Array(e.memory.buffer, pl.ptr, count * pl.stride) : new Uint8Array(0)

  return {
    get dead() { return dead },
    setPanel(on) { return guard(() => !!e.set_demo_panel(handle, on ? 1 : 0)) },
    isPanelMode() { return guard(() => !!e.is_panel_mode(handle)) },
    isChinese() { return guard(() => !!e.is_chinese(handle)) },
    uiScale() { return guard(() => (e.ui_scale(handle) >>> 0) || 100) },
    demoWakeupMs() { return guard(() => e.demo_wakeup_ms(handle) >>> 0) },
    cursor() { return guard(() => e.cursor_of(handle) >>> 0) },
    maskedFieldId() { return guard(() => e.masked_field_id(handle)) },
    manyControlId() { return guard(() => e.many_control_id(handle)) },
    setManyText(text) {
      const bytes = encoder.encode(text)
      if (bytes.length > MAX_EDIT_BYTES) return false
      return guard(() => {
        ensure(planes.many, Math.max(bytes.length, 1))
        if (bytes.length) new Uint8Array(e.memory.buffer, planes.many.ptr, bytes.length).set(bytes)
        return !!e.set_many_text(handle, planes.many.ptr, bytes.length)
      })
    },
    readManyText() {
      return guard(() => {
        ensure(planes.many, 64)
        let n = e.read_many_text(handle, planes.many.ptr, planes.many.cap) >>> 0
        if (n > planes.many.cap) {
          ensure(planes.many, n)
          n = e.read_many_text(handle, planes.many.ptr, planes.many.cap) >>> 0
        }
        return n ? decoder.decode(new Uint8Array(e.memory.buffer, planes.many.ptr, n)) : ''
      })
    },
    edit(now, id, op, anchor, caret, data = '', basis = undefined) {
      const bytes = encoder.encode(data)
      if (bytes.length > MAX_EDIT_BYTES) return false
      const basisRev = toBasisU64(basis, id === lastFocus ? lastFocusRev : 0n)
      return guard(() => {
        ensure(planes.input, Math.max(bytes.length, 1))
        if (bytes.length) new Uint8Array(e.memory.buffer, planes.input.ptr, bytes.length).set(bytes)
        return !!e.edit_surface(handle, id, msToNs(now), basisRev, op, anchor, caret, planes.input.ptr, bytes.length)
      })
    },
    step(now, kind = 0, mods = 0, a = 0, b = 0) {
      return guard(() => {
        const ok = e.step_surface(handle, msToNs(now), kind, mods, a, b, headerPtr, HEADER_WORDS)
        if (!ok) throw Error('step_surface returned 0')
        const hv = new DataView(e.memory.buffer, headerPtr, HEADER_BYTES)
        const abi = hv.getUint32(HEADER.abi, true)
        if (abi !== ABI_VERSION) throw Error(`Unsupported ui_web ABI version ${abi}`)
        const flags = hv.getUint32(HEADER.flags, true)
        const wantQuads = hv.getUint32(HEADER.quads, true)
        const wantTris = hv.getUint32(HEADER.tris, true)
        const wantRuns = hv.getUint32(HEADER.runs, true)
        const wantStrokes = hv.getUint32(HEADER.strokes, true)
        const wantImages = hv.getUint32(HEADER.images, true)
        const wantClips = hv.getUint32(HEADER.clips, true)
        const wantText = hv.getUint32(HEADER.textBytes, true)
        const wantCtrl = hv.getUint32(HEADER.controls, true)
        const wantNames = hv.getUint32(HEADER.nameBytes, true)
        const focus = hv.getBigUint64(HEADER.focus, true)
        const deadlineNs = hv.getBigUint64(HEADER.deadlineNs, true)
        const anchor = hv.getUint32(HEADER.selectionAnchor, true)
        const caret = hv.getUint32(HEADER.selectionCaret, true)
        const focusRev = hv.getBigUint64(HEADER.focusRev, true)
        const hasFocusValue = !(flags & FLAG_QUIT) && !!(flags & FLAG_HAS_FOCUS_VALUE)
        const focusValueAt = hasFocusValue ? hv.getUint32(HEADER.focusValueAt, true) : 0
        const focusValueLen = hasFocusValue ? hv.getUint32(HEADER.focusValueLen, true) : 0

        const nq = pull(planes.quads, wantQuads)
        const nt = pull(planes.tris, wantTris)
        const nr = pull(planes.runs, wantRuns)
        const ns = pull(planes.strokes, wantStrokes)
        const nim = pull(planes.images, wantImages)
        const nc = pull(planes.clips, wantClips)
        const ntext = pull(planes.text, wantText)
        const nctrl = pull(planes.controls, wantCtrl)
        const nnames = pull(planes.names, wantNames)

        const buf = e.memory.buffer
        const clips = view(planes.clips, nc)
        const runs = readRuns(buf, planes.runs.ptr, nr, planes.text.ptr, ntext, clips, nc)
        const controls = []
        for (let i = 0; i < nctrl; i++) {
          const p = planes.controls.ptr + i * STRIDE.control
          const d = new DataView(buf, p, STRIDE.control)
          const at = d.getUint32(A11Y.labelAt, true), len = d.getUint32(A11Y.labelLen, true)
          const vat = d.getUint32(A11Y.valueAt, true), vlen = d.getUint32(A11Y.valueLen, true)
          if (at + len > nnames || vat + vlen > nnames) throw Error('Invalid control name range')
          const cflags = d.getUint8(A11Y.flags)
          controls.push({
            id: d.getBigUint64(A11Y.id, true),
            role: d.getUint8(A11Y.role),
            flags: cflags,
            overlay: !!(cflags & CTRL_OVERLAY),
            name: decoder.decode(new Uint8Array(buf, planes.names.ptr + at, len)),
            value: decoder.decode(new Uint8Array(buf, planes.names.ptr + vat, vlen)),
            rect: [d.getFloat32(A11Y.x, true), d.getFloat32(A11Y.y, true), d.getFloat32(A11Y.w, true), d.getFloat32(A11Y.h, true)],
          })
        }
        let focusValue = null
        if (hasFocusValue) {
          if (focusValueAt + focusValueLen > ntext) throw Error('Invalid focus value range')
          focusValue = focusValueLen > 0
            ? decoder.decode(new Uint8Array(buf, planes.text.ptr + focusValueAt, focusValueLen))
            : ''
        }
        lastFocus = focus
        lastFocusRev = focusRev
        return {
          abi,
          quit: !!(flags & FLAG_QUIT),
          ring: !!(flags & FLAG_RING),
          modal: !(flags & FLAG_QUIT) && !!(flags & FLAG_MODAL),
          selection: [anchor, caret],
          focus,
          focusRev,
          focusValue,
          quads: view(planes.quads, nq), count: nq,
          tris: view(planes.tris, nt), triCount: nt,
          strokes: view(planes.strokes, ns), strokeCount: ns,
          images: view(planes.images, nim), imageCount: nim,
          clips, clipCount: nc,
          runs, controls,
          wakeup: decodeWakeup(flags, deadlineNs),
        }
      })
    },
  }
}

async function preloadFonts(cjk = false) {
  const specs = cjk
    ? ['500 16px "LA-ZhTitle"', '400 14px "LA-ZhBody"', '700 14px "LA-ZhBold"']
    : [
        '700 16px "LA-Title"', '700 14px "LA-Caps"', '500 20px "LA-Heading"',
        '400 13px "LA-Body"', '500 13px "LA-Strong"', '500 14px "LA-Mask"', '400 13px "LA-Prose"',
      ]
  await Promise.allSettled(specs.map(s => document.fonts.load(s)))
}

// ---------------------------------------------------------------------------
// Main boot
// ---------------------------------------------------------------------------
async function main() {
  const surface = document.getElementById('surface')
  const stage = surface.closest('.stage')
  const canvas = document.getElementById('canvas')
  const accessBase = document.getElementById('access')
  const accessOverlay = document.getElementById('access-overlay')
  const statusEl = document.getElementById('status')
  const btnMain = document.getElementById('mode-main')
  const btnPanel = document.getElementById('mode-panel')
  const ctx = canvas.getContext('2d', { alpha: false })

  // Offscreen caches: static base layer + 1/4-resolution frost blur.
  const baseCache = document.createElement('canvas')
  const baseCtx = baseCache.getContext('2d', { alpha: false })
  const frostSmall = document.createElement('canvas')
  const frostSmallCtx = frostSmall.getContext('2d', { alpha: false })
  let cachedBaseKey = ''
  let cachedFrostKey = ''

  const [wasmBytes, artDoc] = await Promise.all([
    fetch('surface.wasm').then(r => r.arrayBuffer()),
    fetch('art.json').then(r => r.json()),
    preloadFonts(false).then(() => document.fonts.ready),
  ])
  const entries = Array.isArray(artDoc) ? artDoc : artDoc.slots
  const lineEmTables = (!Array.isArray(artDoc) && artDoc.lineEm) ? artDoc.lineEm : DEFAULT_LINE_EM
  const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1))
  const art = await loadArtSlots(entries, dpr)
  const ui = await openLeagueSurface(wasmBytes, surface.clientWidth, surface.clientHeight,
    matchMedia('(prefers-reduced-motion: reduce)').matches)

  statusEl.textContent = `WASM ${(wasmBytes.byteLength / 1024).toFixed(0)} KB · ${art.slots.size} assets`

  let timer = 0, raf = 0, moveRaf = 0, failed = false
  let pendingMove = null
  let domPanelMode = false
  let curUiScale = 1
  let cjkLoaded = false
  let syncingDom = false
  let activePointer = null
  let touchGesture = null
  let pointerCaptured = false
  let detachWindowPointer = null
  let lastCursor = ''
  const inputNodes = new Map()
  let bulkTextarea = null
  let bulkComposing = false

  function clearSchedule() {
    if (timer) { clearTimeout(timer); timer = 0 }
    if (raf) { cancelAnimationFrame(raf); raf = 0 }
    if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0; pendingMove = null }
  }

  function failFatal(err) {
    failed = true
    clearSchedule()
    releasePointer()
    console.error(err)
    if (statusEl) statusEl.textContent = `Error: ${err?.message ?? String(err)}`
  }

  function a11yFocus(id) {
    step(EV.a11yAction, A11Y_ACT.focus, Number(id & 0xffffffffn), Number(id >> 32n))
  }

  function logicalSize() {
    const cssW = Math.max(1, surface.clientWidth)
    const cssH = Math.max(1, surface.clientHeight)
    const scale = domPanelMode ? 1 : curUiScale
    return [cssW / scale, cssH / scale, scale]
  }

  const INPUT_PASSTHROUGH_CMD = new Set(['F', 'N', 'R', '1', '2', ','])

  function syncInputs(frame) {
    const wantInert = !!frame.modal
    if (accessBase.inert !== wantInert) accessBase.inert = wantInert
    const manyId = ui.manyControlId()
    let hasTextField = false
    for (let i = 0; i < frame.controls.length; i++) {
      if (frame.controls[i].role === ROLE.textField) { hasTextField = true; break }
    }
    if (!hasTextField && inputNodes.size === 0 && !bulkTextarea && !manyId) return

    syncingDom = true
    try {
      const maskedId = hasTextField ? ui.maskedFieldId() : 0n
      const chinese = ui.isChinese()
      const [, , uiScale] = logicalSize()
      const live = new Set()

      for (const c of frame.controls) {
        if (c.role !== ROLE.textField) continue
        const key = c.id.toString()
        live.add(key)
        let rec = inputNodes.get(key)
        const parent = c.overlay ? accessOverlay : accessBase
        if (!rec) {
          const el = document.createElement('input')
          el.type = 'text'
          const syncEditor = bindEditor(el, c.id, (cid, op, anchor, caret, text, basis) => {
            if (failed || ui.dead) return false
            try {
              const ok = ui.edit(performance.now(), cid, op, anchor, caret, text, basis)
              step(EV.tick)
              return ok
            } catch (err) {
              failFatal(err)
              return false
            }
          })
          el.addEventListener('focus', () => {
            if (syncingDom || failed || ui.dead) return
            a11yFocus(c.id)
          })
          el.addEventListener('blur', e => {
            if (syncingDom || failed || ui.dead) return
            const next = e.relatedTarget
            if (!next || (!accessBase.contains(next) && !accessOverlay.contains(next))) {
              a11yFocus(0n)
            }
          })
          el.addEventListener('keydown', e => {
            if (e.isComposing || el.isComposing?.()) return
            const mods = keyMods(e)
            if (e.key === 'Escape' || e.key === 'Enter') {
              e.preventDefault()
              step(EV.key, mods, e.key === 'Enter' ? 13 : 27, 0)
            } else if (e.key === 'F5' || ((mods & 1) && INPUT_PASSTHROUGH_CMD.has(e.key.toUpperCase()))) {
              e.preventDefault()
              const code = e.key === 'F5' ? 0xF708 : e.key.toLowerCase().charCodeAt(0)
              step(EV.key, mods, code, 0)
            }
          })
          parent.appendChild(el)
          rec = { el, syncEditor, geom: '', font: '' }
          inputNodes.set(key, rec)
        } else if (rec.el.parentNode !== parent) {
          parent.appendChild(rec.el)
        }

        const { el, syncEditor } = rec
        const wantType = c.id === maskedId ? 'password' : 'text'
        if (el.type !== wantType) el.type = wantType
        const disabled = !!(c.flags & A11Y_FLAG.disabled)
        const readOnly = !!(c.flags & A11Y_FLAG.readOnly)
        if (el.disabled !== disabled) el.disabled = disabled
        if (el.readOnly !== readOnly) el.readOnly = readOnly
        if (el.ariaLabel !== c.name) el.ariaLabel = c.name

        const geom = `${c.rect[0] * uiScale}|${c.rect[1] * uiScale}|${c.rect[2] * uiScale}|${c.rect[3] * uiScale}`
        if (rec.geom !== geom) {
          rec.geom = geom
          el.style.left = `${c.rect[0] * uiScale}px`
          el.style.top = `${c.rect[1] * uiScale}px`
          el.style.width = `${c.rect[2] * uiScale}px`
          el.style.height = `${c.rect[3] * uiScale}px`
        }
        const fontPx = (c.rect[2] <= 36 ? 12 : c.overlay ? 14 : 13) * uiScale
        const fontCss = `400 ${fontPx}px ${chinese ? '"LA-ZhBody"' : '"LA-Body"'}, system-ui, sans-serif`
        if (rec.font !== fontCss) { rec.font = fontCss; el.style.font = fontCss }

        syncEditor(c, frame)
        if (frame.focus === c.id && document.activeElement !== el && !el.disabled) {
          el.focus({ preventScroll: true })
        }
      }

      for (const [k, rec] of inputNodes) {
        if (!live.has(k)) { rec.el.remove(); inputNodes.delete(k) }
      }

      const manyCtrl = manyId ? frame.controls.find(c => c.id === manyId) : null
      if (manyCtrl) {
        if (!bulkTextarea) {
          const ta = document.createElement('textarea')
          ta.className = 'bulk-input'
          ta.autocomplete = 'off'
          ta.spellcheck = false
          ta.addEventListener('focus', () => {
            if (syncingDom || failed || ui.dead) return
            const id = ui.manyControlId()
            if (id) a11yFocus(id)
          })
          ta.addEventListener('blur', e => {
            if (syncingDom || failed || ui.dead) return
            const next = e.relatedTarget
            if (!next || (!accessBase.contains(next) && !accessOverlay.contains(next))) {
              a11yFocus(0n)
            }
          })
          ta.addEventListener('compositionstart', () => { bulkComposing = true })
          ta.addEventListener('compositionend', () => {
            bulkComposing = false
            if (failed || ui.dead) return
            ui.setManyText(ta.value)
            step(EV.tick)
          })
          ta.addEventListener('input', () => {
            if (bulkComposing || failed || ui.dead) return
            ui.setManyText(ta.value)
            step(EV.tick)
          })
          ta.addEventListener('keydown', e => {
            if (e.isComposing || bulkComposing) return
            if (e.key === 'Escape') { e.preventDefault(); step(EV.key, 0, 27, 0) }
          })
          accessOverlay.appendChild(ta)
          bulkTextarea = ta
        }
        bulkTextarea.ariaLabel = manyCtrl.name
        bulkTextarea.style.left = `${manyCtrl.rect[0] * uiScale}px`
        bulkTextarea.style.top = `${manyCtrl.rect[1] * uiScale}px`
        bulkTextarea.style.width = `${manyCtrl.rect[2] * uiScale}px`
        bulkTextarea.style.height = `${manyCtrl.rect[3] * uiScale}px`
        if (!bulkComposing) {
          const bloodVal = ui.readManyText()
          if (bulkTextarea.value !== bloodVal) bulkTextarea.value = bloodVal
        }
      } else if (bulkTextarea) {
        bulkTextarea.remove()
        bulkTextarea = null
        bulkComposing = false
      }
    } finally {
      syncingDom = false
    }
  }

  function paint(frame, nowMs) {
    const cssW = surface.clientWidth, cssH = surface.clientHeight
    const [logW, logH, uiScale] = logicalSize()
    const renderScale = dpr * uiScale
    const pw = Math.max(1, Math.round(cssW * dpr))
    const ph = Math.max(1, Math.round(cssH * dpr))
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw; canvas.height = ph
      baseCache.width = pw; baseCache.height = ph
      cachedBaseKey = ''; cachedFrostKey = ''
    } else if (baseCache.width !== pw || baseCache.height !== ph) {
      baseCache.width = pw; baseCache.height = ph
      cachedBaseKey = ''; cachedFrostKey = ''
    }

    const chinese = ui.isChinese()
    if (chinese && !cjkLoaded) {
      cjkLoaded = true
      preloadFonts(true).then(() => { if (!failed && !ui.dead) { cachedBaseKey = ''; step(EV.tick) } })
    }
    const faces = chinese ? CJK_FACES : LATIN_FACES
    const lineEmMap = chinese ? lineEmTables.cjk : lineEmTables.latin

    const { base, ov, frost, baseDigest } = bucketFrame(frame, art.ringSlotId)

    // Reuse cached static base layer when overlays/login/modals animate on top.
    const baseKey = base.hasRing ? '' : `${pw}x${ph}|${renderScale}|${chinese ? 1 : 0}|${baseDigest}`
    if (!baseKey || baseKey !== cachedBaseKey) {
      baseCtx.setTransform(1, 0, 0, 1, 0, 0)
      baseCtx.fillStyle = '#010a13'
      baseCtx.fillRect(0, 0, pw, ph)
      drawLayer(baseCtx, frame, base, 'base', logW, logH, renderScale, art, faces, lineEmMap, nowMs)
      cachedBaseKey = baseKey
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.drawImage(baseCache, 0, 0)

    // 1/4-resolution cached frost blur (16x fewer pixels + cached while base is static).
    if (frost) {
      const sw = Math.max(1, pw >> 2)
      const sh = Math.max(1, ph >> 2)
      const frostKey = `${baseKey || nowMs}|${sw}x${sh}`
      if (frostKey !== cachedFrostKey) {
        if (frostSmall.width !== sw || frostSmall.height !== sh) {
          frostSmall.width = sw; frostSmall.height = sh
        }
        frostSmallCtx.setTransform(1, 0, 0, 1, 0, 0)
        frostSmallCtx.filter = `blur(${(1.75 * uiScale).toFixed(2)}px)`
        frostSmallCtx.drawImage(baseCache, 0, 0, sw, sh)
        frostSmallCtx.filter = 'none'
        cachedFrostKey = frostKey
      }
      ctx.save()
      const topPx = Math.round(frost.top * renderScale)
      ctx.beginPath()
      ctx.rect(0, topPx, pw, ph - topPx)
      ctx.clip()
      ctx.globalAlpha = frost.alpha
      ctx.drawImage(frostSmall, 0, 0, pw, ph)
      ctx.restore()
    }

    if (ov.maxBand >= 0) {
      drawLayer(ctx, frame, ov, 'overlay', logW, logH, renderScale, art, faces, lineEmMap, nowMs)
    }

    syncInputs(frame)
  }

  function schedule(wakeup, demoMs) {
    if (timer) { clearTimeout(timer); timer = 0 }
    if (raf) { cancelAnimationFrame(raf); raf = 0 }
    if (failed || ui.dead) return
    if (wakeup.kind === 'now' || demoMs === 1) {
      raf = requestAnimationFrame(() => { raf = 0; step(EV.tick) })
      return
    }
    let delay = null
    if (wakeup.kind === 'at') {
      delay = Math.max(0, Math.min(60_000, wakeup.deadline - performance.now()))
    }
    if (demoMs >= 2) {
      delay = delay === null ? demoMs : Math.min(delay, demoMs)
    }
    if (delay !== null) {
      timer = setTimeout(() => { timer = 0; step(EV.tick) }, Math.ceil(delay))
    }
  }

  function applyDomPanelMode(on) {
    domPanelMode = !!on
    btnMain.classList.toggle('active', !domPanelMode)
    btnPanel.classList.toggle('active', domPanelMode)
    surface.classList.toggle('panel-mode', domPanelMode)
  }

  const CURSORS = ['default', 'pointer', 'text']
  let inStep = false
  function step(kind = 0, mods = 0, a = 0, b = 0) {
    if (failed || ui.dead || inStep) return
    inStep = true
    try {
      const now = performance.now()
      const frame = ui.step(now, kind, mods, a, b)
      if (frame.quit) { clearSchedule(); return }
      const wantPanel = ui.isPanelMode()
      const wantScale = Math.max(0.5, Math.min(2, ui.uiScale() / 100))
      const modeChanged = wantPanel !== domPanelMode
      const scaleChanged = !wantPanel && Math.abs(wantScale - curUiScale) > 0.001
      if (modeChanged) applyDomPanelMode(wantPanel)
      if (scaleChanged) curUiScale = wantScale
      if (modeChanged || scaleChanged) {
        cachedBaseKey = ''; cachedFrostKey = ''
        const [logW, logH] = logicalSize()
        const resized = ui.step(now, EV.resize, 0, Math.round(logW * 16), Math.round(logH * 16))
        const cur = CURSORS[ui.cursor()] ?? 'default'
        if (cur !== lastCursor) { lastCursor = cur; surface.style.cursor = cur }
        paint(resized, now)
        schedule(resized.wakeup, ui.demoWakeupMs())
        return
      }
      const cur = CURSORS[ui.cursor()] ?? 'default'
      if (cur !== lastCursor) { lastCursor = cur; surface.style.cursor = cur }
      paint(frame, now)
      schedule(frame.wakeup, ui.demoWakeupMs())
    } catch (err) {
      failFatal(err)
    } finally {
      inStep = false
    }
  }

  function flushPendingMove() {
    if (!pendingMove) return
    const mv = pendingMove
    pendingMove = null
    if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0 }
    step(EV.move, mv.mods, mv.x, mv.y)
  }

  function keyMods(e) {
    const cmd = IS_MAC ? e.metaKey : (e.ctrlKey || e.metaKey)
    const ctrl = IS_MAC ? e.ctrlKey : false
    return (cmd ? 1 : 0) | (e.shiftKey ? 2 : 0) | (e.altKey ? 4 : 0) | (ctrl ? 8 : 0)
  }

  function posOf(e) {
    const r = surface.getBoundingClientRect()
    const [logW, logH] = logicalSize()
    return [
      Math.round(16 * (e.clientX - r.left) * logW / (r.width || 1)),
      Math.round(16 * (e.clientY - r.top) * logH / (r.height || 1)),
    ]
  }

  function sendResize() {
    cachedBaseKey = ''; cachedFrostKey = ''
    const [logW, logH] = logicalSize()
    step(EV.resize, 0, Math.round(logW * 16), Math.round(logH * 16))
  }

  function releasePointer() {
    if (detachWindowPointer) {
      const detach = detachWindowPointer
      detachWindowPointer = null
      detach()
    }
    if (activePointer === null) return
    const id = activePointer
    const wasCaptured = pointerCaptured
    activePointer = null
    touchGesture = null
    pointerCaptured = false
    if (wasCaptured && typeof surface.releasePointerCapture === 'function') {
      try {
        if (typeof surface.hasPointerCapture !== 'function' || surface.hasPointerCapture(id)) {
          surface.releasePointerCapture(id)
        }
      } catch {}
    }
  }

  function onPointerUp(e) {
    if (activePointer !== null && e.pointerId !== activePointer) return
    if (e.pointerType === 'touch') {
      if (!touchGesture || e.pointerId !== activePointer) return
      const tap = isTap(touchGesture, e.clientX, e.clientY)
      const [x, y] = posOf(e)
      releasePointer()
      if (tap) {
        surface.focus({ preventScroll: true })
        step(EV.move, 0, x, y)
        step(EV.down, 0, x, y)
        step(EV.up, 0, x, y)
      }
      return
    }
    if (e.button !== 0 && e.button !== 2) return
    flushPendingMove()
    releasePointer()
    const [x, y] = posOf(e)
    const mods = keyMods(e) | (e.button === 2 ? BUTTON_RIGHT_MOD : 0)
    step(EV.up, mods, x, y)
  }

  function onPointerCancel(e) {
    if (activePointer === null || e.pointerId !== activePointer) return
    pendingMove = null
    if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0 }
    releasePointer()
    step(EV.blur)
  }

  surface.addEventListener('contextmenu', e => e.preventDefault())
  surface.addEventListener('pointerdown', e => {
    if (failed || ui.dead) return
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return
    if (e.button !== 0 && e.button !== 2) return
    if (activePointer !== null || (e.pointerType === 'touch' && !e.isPrimary)) return
    flushPendingMove()
    if (e.pointerType !== 'touch') surface.focus({ preventScroll: true })
    const [x, y] = posOf(e)
    const mods = keyMods(e) | (e.button === 2 ? BUTTON_RIGHT_MOD : 0)
    if (e.button === 0 && activePointer === null) {
      activePointer = e.pointerId
      pointerCaptured = false
      if (typeof surface.setPointerCapture === 'function') {
        try { surface.setPointerCapture(e.pointerId); pointerCaptured = true } catch {}
      }
      if (!pointerCaptured) {
        window.addEventListener('pointerup', onPointerUp, true)
        window.addEventListener('pointercancel', onPointerCancel, true)
        detachWindowPointer = () => {
          window.removeEventListener('pointerup', onPointerUp, true)
          window.removeEventListener('pointercancel', onPointerCancel, true)
        }
      }
    }
    if (e.pointerType === 'touch') {
      // Defer all activation until release. A swipe must not press a card,
      // delete button or other control along the path.
      touchGesture = beginTouch(e.clientX, e.clientY, x, y)
      return
    }
    step(EV.down, mods, x, y)
  })

  // Coalesce high-frequency pointermove bursts to at most once per animation frame.
  surface.addEventListener('pointermove', e => {
    if (failed || ui.dead) return
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return
    if (activePointer !== null && e.pointerId !== activePointer) return
    if (e.pointerType === 'touch') {
      const touch = touchGesture
      if (!touch || e.pointerId !== activePointer) return
      const motion = advanceTouch(touch, e.clientX, e.clientY)
      if (!motion) return
      if (motion.axis === 'horizontal') {
        stage.scrollLeft -= motion.dx
      } else {
        // Wheel routing follows the original hovered control, not a row
        // that happens to pass beneath the finger during the gesture.
        if (motion.began) step(EV.move, 0, touch.x, touch.y)
        const rect = surface.getBoundingClientRect()
        const [, logH] = logicalSize()
        step(EV.scroll, UI_WHEEL_PRECISE, 0, Math.round(motion.dy * logH / (rect.height || 1) * 16))
      }
      return
    }
    const [x, y] = posOf(e)
    pendingMove = { mods: keyMods(e), x, y }
    if (!moveRaf) {
      moveRaf = requestAnimationFrame(() => {
        moveRaf = 0
        if (!pendingMove) return
        const mv = pendingMove
        pendingMove = null
        step(EV.move, mv.mods, mv.x, mv.y)
      })
    }
  })

  surface.addEventListener('pointerup', onPointerUp)
  surface.addEventListener('pointercancel', onPointerCancel)
  surface.addEventListener('lostpointercapture', onPointerCancel)
  surface.addEventListener('pointerleave', () => {
    if (activePointer === null) {
      pendingMove = null
      if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0 }
      step(EV.move, 0, -16, -16)
    }
  })
  window.addEventListener('blur', () => {
    if (activePointer !== null) { releasePointer(); step(EV.blur) }
  })

  surface.addEventListener('wheel', e => {
    if (failed || ui.dead) return
    if (e.ctrlKey || e.metaKey) return
    e.preventDefault()
    flushPendingMove()
    const mult = e.deltaMode === 1 ? 24 : e.deltaMode === 2 ? (surface.clientHeight || 600) : 1
    const dx = -e.deltaX * mult
    const dy = -e.deltaY * mult
    const precise = e.deltaMode === 0 && (Math.abs(e.deltaY) < 40 || !Number.isInteger(e.deltaY) || e.deltaX !== 0)
    const mods = keyMods(e) | (precise ? UI_WHEEL_PRECISE : 0)
    step(EV.scroll, mods, Math.round(dx * 16), Math.round(dy * 16))
  }, { passive: false })

  const KEY_CODES = {
    Backspace: 127, Tab: 9, Enter: 13, Escape: 27, ' ': 32,
    ArrowUp: 0xF700, ArrowDown: 0xF701, ArrowLeft: 0xF702, ArrowRight: 0xF703,
    F5: 0xF708, Delete: 0xF728, Home: 0xF729, End: 0xF72B, PageUp: 0xF72C, PageDown: 0xF72D,
  }
  const HANDLED_CMD_KEYS = new Set(['F', 'N', 'R', 'C', 'V', '1', '2', ','])
  const isExternalInteractive = node => !!node && !surface.contains(node)
    && !!node.closest?.('a,button,input,textarea,select,[contenteditable]')

  window.addEventListener('keydown', e => {
    if (failed || ui.dead || e.defaultPrevented || e.isComposing) return
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return
    if (isExternalInteractive(e.target) || isExternalInteractive(document.activeElement)) return
    const mods = keyMods(e)
    const hasPrimary = (mods & 1) !== 0
    if (e.key === 'F5' || (hasPrimary && HANDLED_CMD_KEYS.has(e.key.toUpperCase()))) {
      e.preventDefault()
    }
    const code = KEY_CODES[e.key] ?? (e.key.length === 1 ? e.key.toLowerCase().charCodeAt(0) : 0)
    if (code) step(EV.key, mods, code, 0)
    if (!hasPrimary && !e.altKey && !e.ctrlKey && !e.metaKey && !KEY_CODES[e.key]) {
      const scalars = [...e.key]
      if (scalars.length === 1) {
        const cp = scalars[0].codePointAt(0)
        if (cp >= 32) step(EV.text, 0, 0, cp)
      }
    }
  })

  new ResizeObserver(() => sendResize()).observe(surface)

  btnMain.addEventListener('click', () => {
    if (failed || ui.dead) return
    applyDomPanelMode(false)
    ui.setPanel(false)
    sendResize()
  })
  btnPanel.addEventListener('click', () => {
    if (failed || ui.dead) return
    applyDomPanelMode(true)
    ui.setPanel(true)
    sendResize()
  })

  sendResize()
}

if (typeof document !== 'undefined') main().catch(err => {
  console.error(err)
  const el = document.getElementById('status')
  if (el) el.textContent = `Error: ${err.message}`
})
