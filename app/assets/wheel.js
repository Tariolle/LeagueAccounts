// The account list as a wheel that turns without end. Shared by the switch panel
// and by the League client plugin, which gets this file's text: no imports here.

/** Height of the wheel, in the client's pixels. Up to `MANY` rows need none. */
export const WHEEL = 184;
export const MANY = 6;

const RADIUS = 96;
const STEP = Math.PI / 7.5;
const ROW = 38;

/** Turn `list`'s children, buttons of one row each, into a wheel. Answers what tells which one is in the middle. */
export function wheel(list, { radius = RADIUS, row: height = ROW, start = 0 } = {}) {
  const rows = [...list.children];
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  let at = start;
  let target = start;
  let frame = 0;
  let last = 0;
  let settle = 0;
  let drag = null;
  let dragged = false;

  /** Rows between this one and the middle, by the shorter way around. */
  const away = (index, from) => {
    const turn = (((index - from) % rows.length) + rows.length) % rows.length;
    return turn > rows.length / 2 ? turn - rows.length : turn;
  };

  function draw() {
    rows.forEach((row, index) => {
      const offset = away(index, at);
      const angle = offset * STEP;
      const visible = Math.abs(offset) < 3.5;
      row.style.visibility = visible ? "" : "hidden";
      row.tabIndex = Math.abs(offset) < 0.5 ? 0 : -1;
      if (!visible) return;
      row.style.opacity = String(1 - 0.25 * Math.abs(offset));
      row.style.transform = `translateY(${radius * Math.sin(angle)}px) translateZ(${radius * (Math.cos(angle) - 1)}px) rotateX(${-angle}rad)`;
    });
  }

  function step(now) {
    const passed = Math.min(now - last, 50);
    last = now;
    at += (target - at) * (still.matches ? 1 : 1 - Math.exp(-passed / 70));
    if (Math.abs(target - at) < 0.002) at = target;
    draw();
    frame = at === target ? 0 : requestAnimationFrame(step);
  }

  function turnTo(position) {
    target = position;
    if (frame) return;
    last = performance.now();
    frame = requestAnimationFrame(step);
  }

  list.addEventListener("wheel", (event) => {
    event.preventDefault();
    // One notch is one row; a touchpad sends many small parts of one.
    const rowsTurned = event.deltaMode ? Math.sign(event.deltaY) : Math.max(-1, Math.min(1, event.deltaY / 100));
    turnTo(target + rowsTurned);
    clearTimeout(settle);
    settle = setTimeout(() => turnTo(Math.round(target)), 140);
  }, { passive: false });

  list.addEventListener("keydown", (event) => {
    const by = { ArrowUp: -1, ArrowDown: 1, PageUp: -5, PageDown: 5 }[event.key];
    if (!by) return;
    event.preventDefault();
    const next = Math.round(target) + by;
    turnTo(next);
    const row = rows[((next % rows.length) + rows.length) % rows.length];
    // A hidden row cannot take the focus.
    row.style.visibility = "";
    row.focus({ preventScroll: true });
  });

  list.addEventListener("pointerdown", (event) => {
    dragged = false;
    if (event.button === 0) drag = { id: event.pointerId, y: event.clientY, from: target, speed: 0, time: event.timeStamp, last: event.clientY };
  });
  list.addEventListener("pointermove", (event) => {
    if (drag?.id !== event.pointerId) return;
    if (!dragged && Math.abs(event.clientY - drag.y) < 5) return;
    if (!dragged) list.setPointerCapture(event.pointerId);
    dragged = true;
    drag.speed = (drag.last - event.clientY) / Math.max(event.timeStamp - drag.time, 1);
    drag.last = event.clientY;
    drag.time = event.timeStamp;
    turnTo(drag.from + (drag.y - event.clientY) / height);
  });
  for (const type of ["pointerup", "pointercancel"]) {
    list.addEventListener(type, (event) => {
      if (drag?.id !== event.pointerId) return;
      // A flick keeps turning, unless the pointer had stopped before it was lifted.
      const speed = event.timeStamp - drag.time < 60 ? drag.speed : 0;
      drag = null;
      if (dragged) turnTo(Math.round(target + (speed * 180) / height));
    });
  }
  // Letting go of the wheel is not picking the account under the pointer.
  list.addEventListener("click", (event) => {
    if (!dragged) return;
    dragged = false;
    event.stopPropagation();
    event.preventDefault();
  }, true);

  draw();
  return () => ((Math.round(target) % rows.length) + rows.length) % rows.length;
}
