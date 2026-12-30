// Engineer — Powder Toy-style UI: right category menu, element strip
// with left/right select, heat / cool / ignite / erase / unlock tools,
// ambient-heat toggle, heat-map view, FPS + cursor readout.
// Bare globals, classic script.

const CELL = SIM_W >= 1000 ? 1 : 2; // 1 px/cell on the large desktop grid
const canvas = document.getElementById("c");
const ctx = canvas.getContext("2d");
canvas.width = SIM_W * CELL;
canvas.height = SIM_H * CELL;
const ov = document.getElementById("ov");
const octx = ov.getContext("2d");
ov.width = SIM_W; ov.height = SIM_H;
const stage = document.getElementById("stage");
const box = document.getElementById("canvasBox");
const gridEl = document.getElementById("grid");
const fpsEl = document.getElementById("fps");
const infoEl = document.getElementById("info");
const heatLegend = document.getElementById("heatLegend");

const img = ctx.createImageData(SIM_W, SIM_H);
const viewCanvas = document.createElement("canvas");
viewCanvas.width = SIM_W;
viewCanvas.height = SIM_H;
const viewCtx = viewCanvas.getContext("2d");

const S = (p) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;

let leftMat = 2, rightMat = 10;   // Steel, Water
let tool = "paint";               // paint | heat | cool | ignite | erase | unlock
let shape = "brush";              // brush | rect | line
const SHAPES = ["brush", "rect", "line"];
const BR = [1, 2, 3, 5, 8, 12, 16, 24]; // brush radii; button shows diameter
let bi = 5;                       // radius 12 (diameter 25, the old default)
let viewMode = "normal";          // normal | heat | pressure | radiation
let ambient = true;               // ambient heat bath on by default
let gridOn = false;
let down = false, btn = 0, mx = -1, my = -1, ax = 0, ay = 0, lx = 0, ly = 0;
let parts = 0;

// --- Fit the sandbox to the stage, keeping the grid's aspect -------------
// The grid is sized to the stage's aspect at load, so the canvas fills
// the stage exactly (no black border). If the window was resized after
// load and the aspects no longer match, fall back to aspect-fit.
function fitCanvas() {
  const r = stage.getBoundingClientRect();
  const gridAspect = SIM_W / SIM_H;
  const stageAspect = r.width / r.height;
  let w, h;
  if (Math.abs(gridAspect - stageAspect) / stageAspect < 0.01) {
    w = Math.floor(r.width); h = Math.floor(r.height);
  } else {
    const scale = Math.min(r.width / SIM_W, r.height / SIM_H);
    w = Math.max(50, Math.floor(SIM_W * scale));
    h = Math.max(50, Math.floor(SIM_H * scale));
  }
  box.style.width = w + "px"; box.style.height = h + "px";
  canvas.style.width = w + "px"; canvas.style.height = h + "px";
  ov.style.width = w + "px"; ov.style.height = h + "px";
  gridEl.style.backgroundSize = (w / SIM_W) + "px " + (h / SIM_H) + "px";
}
window.addEventListener("resize", fitCanvas);

// --- Rendering -------------------------------------------------------------
function tempColor(t) {
  // Heat-map regions: cryo blue -> ambient dark -> red -> orange -> white.
  if (t < -40) {
    const f = Math.max(0, Math.min(1, (-40 - t) / 230));
    return [Math.round(20 + 40 * f), Math.round(80 + 80 * f), 255];
  }
  if (t < 20) {
    const f = Math.max(0, Math.min(1, (20 - t) / 60));
    return [Math.round(16 + 30 * f), Math.round(24 + 50 * f), Math.round(40 + 180 * f)];
  }
  if (t < 80) {
    const f = (t - 20) / 60;
    return [Math.round(24 + 80 * f), Math.round(18 + 10 * f), Math.round(28 - 8 * f)];
  }
  if (t < 300) {
    const f = (t - 80) / 220;
    return [Math.round(104 + 96 * f), 20, 20];
  }
  if (t < 900) {
    const f = (t - 300) / 600;
    return [200, Math.round(20 + 90 * f), 0];
  }
  const f = Math.min(1, (t - 900) / 800);
  return [255, Math.round(140 + 115 * f), Math.round(40 + 215 * f)];
}

// Heat view paints every cell. A 1°C lookup keeps the large grid
// responsive instead of recomputing the gradient per pixel.
// tempColor reaches white at 1700°C; colder than -270°C is already full cryo.
const HEAT_LO = -500, HEAT_HI = 1700;
const heatLut = new Uint32Array(HEAT_HI - HEAT_LO + 1);

function heatRegion(t) {
  if (t < -40) return "Cryo";
  if (t < 0) return "Freezing";
  if (t < 40) return "Ambient";
  if (t < 200) return "Warm";
  if (t < 600) return "Hot";
  if (t < 1200) return "Very hot";
  return "White hot";
}

function pressureColor(p) {
  // Ambient = dark; high pressure = bright white-blue.
  const f = Math.max(0, Math.min(1, p / 40));
  return [Math.round(20 + 235 * f), Math.round(24 + 200 * f), Math.round(32 + 223 * f)];
}

function radColor(r) {
  // No radiation = dark; hot zone = bright green.
  const f = Math.max(0, Math.min(1, r / 20));
  return [Math.round(20 + 40 * f), Math.round(24 + 220 * f), Math.round(32 + 60 * f)];
}

const pix = new Uint32Array(img.data.buffer);
function packRGB(r, g, b) { return (255 << 24) | (b << 16) | (g << 8) | r; }
for (let t = HEAT_LO; t <= HEAT_HI; t++) {
  const c = tempColor(t);
  heatLut[t - HEAT_LO] = packRGB(c[0], c[1], c[2]);
}
function heatPacked(t) {
  let k = Math.round(t) - HEAT_LO;
  if (k < 0) k = 0;
  else if (k >= heatLut.length) k = heatLut.length - 1;
  return heatLut[k];
}

function render() {
  parts = 0;
  const n = SIM_W * SIM_H;
  for (let i = 0; i < n; i++) {
    const mid = sim.mat[i];
    if (mid !== 0) parts++;
    const m = MATERIALS[mid];
    let r, g, b;
    if (viewMode === "heat") {
      pix[i] = heatPacked(sim.temp[i]);
      continue;
    } else if (viewMode === "pressure") {
      [r, g, b] = pressureColor(sim.press[i]);
    } else if (viewMode === "radiation") {
      [r, g, b] = radColor(sim.rad[i]);
    } else {
      [r, g, b] = m.color;
      // Unlocked solids get a faint cyan edge so free items read clearly.
      if (sim.free[i]) {
        r = Math.min(255, r + 20);
        b = Math.min(255, b + 50);
      }
      // Hot solids glow.
      if (sim.temp[i] > 400 && m.cat !== "gas") {
        const glow = Math.min(1, (sim.temp[i] - 400) / 800);
        r = Math.round(r + (255 - r) * glow * 0.8);
        g = Math.round(g + (120 - g) * glow * 0.5);
      }
      // Fire flickers.
      if (mid === 16) {
        const f = 0.75 + Math.random() * 0.5;
        r = Math.min(255, Math.round(r * f));
        g = Math.min(255, Math.round(g * f));
      }
    }
    pix[i] = packRGB(r, g, b);
  }
  viewCtx.putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(viewCanvas, 0, 0, canvas.width, canvas.height);
}

// --- Painting --------------------------------------------------------------
// One cell's worth of the current tool. Paint only fills empty space
// (air) or transient gas (fire, smoke, steam) — it never eats something
// you already built; use Erase to clear a material first.
function applyCell(x, y, matId) {
  if (!sIn(x, y)) return;
  const i = sIdx(x, y);
  if (tool === "paint") {
    const cur = sim.mat[i];
    if (cur !== 0 && cur !== 11 && cur !== 16 && cur !== 17 && cur !== 51 && cur !== 52) return;
    sSet(x, y, matId);
  } else if (tool === "erase") {
    // Kill the rotor first — once the bearing/blade cell is gone there
    // is nothing left to find. (Kills the whole rotor; a later bind
    // pass rebinds whatever solid is still touching the bearing.)
    if (typeof sKillRotorAt === "function") sKillRotorAt(x, y);
    if (sim.mat[i] !== 1) sSet(x, y, 0);
  } else if (tool === "heat") {
    sim.temp[i] += 60;
  } else if (tool === "cool") {
    sim.temp[i] = Math.max(-50, sim.temp[i] - 60);
  } else if (tool === "ignite") {
    sIgnite(x, y);
  } else if (tool === "unlock") {
    // One cell only. applyBrush / strokeBrush / commitShape already
    // visit the current circle, rectangle, or line footprint.
    sUnlockAt(x, y);
  }
}

function applyBrush(cx, cy, matId) {
  const r = BR[bi];
  for (let y = cy - r; y <= cy + r; y++) {
    for (let x = cx - r; x <= cx + r; x++) {
      if (Math.hypot(x - cx, y - cy) > r + 0.5) continue;
      applyCell(x, y, matId);
    }
  }
}

function strokeBrush(x0, y0, x1, y1, matId) {
  const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) || 1;
  for (let k = 0; k <= n; k++) {
    applyBrush(Math.round(x0 + (x1 - x0) * k / n), Math.round(y0 + (y1 - y0) * k / n), matId);
  }
}

// Rect / line tools: preview on the overlay canvas while dragging,
// commit on release.
function preview() {
  octx.clearRect(0, 0, SIM_W, SIM_H);
  octx.strokeStyle = "#fff"; octx.lineWidth = 1; octx.beginPath();
  if (shape === "rect") {
    octx.rect(Math.min(ax, mx) + .5, Math.min(ay, my) + .5, Math.abs(mx - ax), Math.abs(my - ay));
  } else {
    octx.moveTo(ax + .5, ay + .5); octx.lineTo(mx + .5, my + .5);
  }
  octx.stroke();
}

// Hover outline so brush size is visible before a stroke. Rect / line
// keep their drag preview; the circle still shows the stroke width.
function drawCursor() {
  if (down && shape !== "brush") return;
  octx.clearRect(0, 0, SIM_W, SIM_H);
  if (!sIn(mx, my)) return;
  octx.strokeStyle = "#fff";
  octx.lineWidth = 1;
  octx.beginPath();
  octx.arc(mx + 0.5, my + 0.5, BR[bi] + 0.5, 0, Math.PI * 2);
  octx.stroke();
}

function syncBrush() {
  const el = document.getElementById("br");
  if (el) el.textContent = BR[bi] * 2 + 1;
}

function nudgeBrush(dir) {
  bi = Math.max(0, Math.min(BR.length - 1, bi + dir));
  syncBrush();
  drawCursor();
}

function cycleShape() {
  const i = SHAPES.indexOf(shape);
  shape = SHAPES[(i + 1) % SHAPES.length];
  if (typeof syncShape === "function") syncShape();
  drawCursor();
}

function pickMaterial() {
  if (!sIn(mx, my)) return;
  const id = sim.mat[sIdx(mx, my)];
  const m = MATERIALS[id];
  // Palette-only: Air, Bearing, and decay particles stay unpaintable.
  if (!m || !PAINTABLE.includes(m.name)) return;
  leftMat = id;
  tool = "paint";
  const name = MATERIALS[id].name;
  for (let n = 0; n < CATEGORIES.length; n++) {
    if (CATEGORIES[n].items.includes(name) && cat !== n) {
      cat = n;
      catBtns.forEach((x, k) => x.classList.toggle("on", k === n));
      strip();
      break;
    }
  }
  mark();
  syncUnlock();
  syncSel();
}

function commitShape(matId) {
  if (shape === "line") { strokeBrush(ax, ay, mx, my, matId); return; }
  const x0 = Math.max(0, Math.min(ax, mx)), x1 = Math.min(SIM_W - 1, Math.max(ax, mx));
  const y0 = Math.max(0, Math.min(ay, my)), y1 = Math.min(SIM_H - 1, Math.max(ay, my));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) applyCell(x, y, matId);
  }
}

function canvasCell(e) {
  const r = canvas.getBoundingClientRect();
  const x = Math.floor((e.clientX - r.left) / r.width * SIM_W);
  const y = Math.floor((e.clientY - r.top) / r.height * SIM_H);
  return [x, y];
}

function updateInfo() {
  if (!sIn(mx, my)) { infoEl.innerHTML = "&nbsp;"; return; }
  const i = sIdx(mx, my);
  const m = MATERIALS[sim.mat[i]];
  const lock = sim.free[i] ? "Unlocked" : (m.cat === "solid" ? "Locked" : "");
  const mass = (typeof MAT_MASS !== "undefined" ? MAT_MASS[sim.mat[i]] : m.density);
  const load = sim.load ? sim.load[i] : 0;
  infoEl.innerHTML = `${m.name}${lock ? " · " + lock : ""}, Temp: ${sim.temp[i].toFixed(0)}°C (${heatRegion(sim.temp[i])}), Pressure: ${sim.press[i].toFixed(1)}, Rad: ${sim.rad[i].toFixed(1)}<br>Mass: ${mass.toFixed(2)} kg, Load: ${load.toFixed(1)} kg<br>#${i}, X:${mx} Y:${my}`;
}

canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener("auxclick", (e) => e.preventDefault());
canvas.addEventListener("mousedown", (e) => {
  if (e.button === 1) e.preventDefault();
});
// Wheel notches vary by browser (often about 120 px or 3 lines, and a
// few px on some macOS mice). A notched wheel reports a wheelDelta tick
// near 120 and moves one size step. Continuous pixel deltas accumulate,
// including when a trackpad gesture pauses. One leftover small pixel
// stream that stays under one step still changes the size once when
// the gesture ends.
let wheelAcc = 0, wheelSign = 0, wheelBurst = 0, wheelStepped = false, wheelTimer = 0;
const WHEEL_NOTCH_PX = 40;
const WHEEL_STREAM_MS = 160;
const WHEEL_TICK = 120;
const MAC_LINE_PX = 40; // Chromium/WebKit: one macOS mouse line is 40 px
function wheelDpr() {
  const d = window.devicePixelRatio;
  return d > 0 ? d : 1;
}
function nearMultiple(value, quantum, tol) {
  const n = Math.round(Math.abs(value) / quantum);
  return n >= 1 && Math.abs(Math.abs(value) - n * quantum) <= tol;
}
function wheelPixels(e) {
  if (e.deltaMode === 1) return e.deltaY * 16;
  if (e.deltaMode === 2) return e.deltaY * (window.innerHeight || 800);
  return e.deltaY;
}
function wheelTick(e) {
  if (e.deltaMode !== 0) return true;
  const dpr = wheelDpr();
  const dy = e.deltaY;
  const wd = e.wheelDeltaY;
  const hasWd = typeof wd === "number" && isFinite(wd) && wd !== 0;
  // Blink reports CSS pixels and truncates wheelDelta after dividing by
  // devicePixelRatio, so compare in device pixels.
  const devicePx = Math.abs(dy) * dpr;
  // On macOS, mouse notches and trackpads both often report wheelDeltaY
  // near -3 * deltaY. That ratio alone is not a trackpad. A mouse notch
  // is a whole number of 40 px lines, including an accelerated notch
  // whose deltaY grew past one line, and a display-scaled notch.
  const macRatio = hasWd && Math.abs(wd + 3 * dy) <= Math.max(2, dpr);
  const macLine = nearMultiple(devicePx, MAC_LINE_PX, 1) || nearMultiple(dy, MAC_LINE_PX, 1);
  if (macRatio && macLine) return true;
  if (!hasWd) return macLine;
  // A precise pixel scroll can land on a 120 tick after scaling. Keep
  // those events on the accumulation path unless they are a mouse line.
  if (macRatio) return false;
  const ticks = Math.abs(wd) * dpr / WHEEL_TICK;
  const nearest = Math.round(ticks);
  return nearest >= 1 && Math.abs(ticks - nearest) <= 0.15;
}
function resetWheel() {
  if (wheelTimer) { clearTimeout(wheelTimer); wheelTimer = 0; }
  wheelAcc = 0;
  wheelBurst = 0;
  wheelStepped = false;
}
function flushWheel() {
  wheelTimer = 0;
  // A trackpad swipe or a burst of small Mac pixel deltas can end
  // below the 40 px step. Apply one size step so that scroll still
  // changes the brush, without jumping across the size list.
  // Use the signed remainder so a small reverse cannot flip the step.
  if (!wheelStepped && wheelAcc) {
    nudgeBrush(wheelAcc < 0 ? 1 : -1);
  }
  wheelAcc = 0;
  wheelBurst = 0;
  wheelStepped = false;
}
function settleWheel() {
  if (!wheelTimer) return;
  clearTimeout(wheelTimer);
  flushWheel();
}
// Listen on the stage, not only the canvas. After a resize the canvas
// can letterbox, and a wheel over the sandbox margin hits canvasWrap
// instead of the canvas. Sidebar and strip stay outside the stage.
stage.addEventListener("wheel", (e) => {
  e.preventDefault();
  // Pinch-zoom and Ctrl-wheel arrive with ctrlKey. Skip the size
  // change; keep preventDefault so this matches the previous handler.
  if (e.ctrlKey) return;
  const dy = wheelPixels(e);
  if (!dy) return;
  const sign = dy > 0 ? 1 : -1;
  const step = sign < 0 ? 1 : -1; // scroll up grows the brush
  if (e.deltaMode !== 0 || wheelTick(e)) {
    resetWheel();
    nudgeBrush(step);
    return;
  }
  // Keep a signed pixel remainder across a reverse. Dropping the
  // earlier delta and then flushing the new direction can grow the
  // brush when the net scroll went the other way.
  wheelSign = sign;
  wheelBurst++;
  wheelAcc += dy;
  while (Math.abs(wheelAcc) >= WHEEL_NOTCH_PX) {
    const accSign = wheelAcc > 0 ? 1 : -1;
    nudgeBrush(accSign < 0 ? 1 : -1);
    wheelAcc -= accSign * WHEEL_NOTCH_PX;
    wheelStepped = true;
  }
  if (wheelTimer) clearTimeout(wheelTimer);
  wheelTimer = setTimeout(flushWheel, WHEEL_STREAM_MS);
}, { passive: false });
canvas.addEventListener("pointerdown", (e) => {
  // A small pixel notch waits briefly so a trackpad stream can accumulate.
  // Apply that pending step before the stroke uses the brush size.
  settleWheel();
  // Mouse-only extras: right click cycles shape, middle click eyedrops.
  // Touch / pen still paint, erase, and drag as before.
  // macOS Chrome/Safari report Control-click as button 0 with ctrlKey.
  // On Windows and Linux, Control-click is still a primary paint click.
  const apple = /Mac|iPhone|iPad|iPod/.test(navigator.platform || "")
    || /Mac OS X|Macintosh/.test(navigator.userAgent || "");
  const secondary = e.button === 2 || (apple && e.button === 0 && e.ctrlKey);
  if (e.pointerType === "mouse" && secondary) {
    e.preventDefault();
    [mx, my] = canvasCell(e);
    cycleShape();
    updateInfo();
    return;
  }
  if (e.pointerType === "mouse" && e.button === 1) {
    e.preventDefault();
    [mx, my] = canvasCell(e);
    pickMaterial();
    updateInfo();
    drawCursor();
    return;
  }
  down = true;
  btn = e.button === 2 ? rightMat : leftMat;
  canvas.setPointerCapture(e.pointerId);
  [mx, my] = canvasCell(e);
  ax = lx = mx; ay = ly = my;
  if (shape === "brush") applyBrush(mx, my, btn);
  updateInfo();
});
canvas.addEventListener("pointermove", (e) => {
  const [x, y] = canvasCell(e);
  mx = x; my = y;
  if (!down) { updateInfo(); drawCursor(); return; }
  if (shape === "brush") { strokeBrush(lx, ly, x, y, btn); lx = x; ly = y; drawCursor(); }
  else preview();
  updateInfo();
});
addEventListener("pointerup", () => {
  if (!down) return;
  down = false;
  if (shape !== "brush") { commitShape(btn); octx.clearRect(0, 0, SIM_W, SIM_H); }
  drawCursor();
});
canvas.addEventListener("pointerleave", () => {
  if (!down) { mx = -1; my = -1; octx.clearRect(0, 0, SIM_W, SIM_H); }
});

// --- Sidebar + material strip ----------------------------------------------
const ICONS = {
  Solids: '<rect x="5" y="5" width="14" height="14"/>',
  Powders: '<path d="M3 20c4 0 5-9 9-9s5 9 9 9z"/>',
  Liquids: '<path d="M12 3c4 5 6 8 6 11a6 6 0 0 1-12 0c0-3 2-6 6-11z"/>',
  Gases: '<path d="M5 19c0-3 3-3 3-6s-3-3-3-6M12 19c0-3 3-3 3-6s-3-3-3-6M19 19c0-3-3-3-3-6s3-3 3-6"/>',
  Tools: '<path d="M14 4a4 4 0 0 0-4 5L4 15v4h4l6-6a4 4 0 0 0 5-4l-3 2-2-2z"/>',
  Devices: '<path d="M4 4h16l-6 7v6l-4 2v-8z"/>',
};
const TOOLS = ["Heat", "Cool", "Ignite", "Erase", "Unlock"];
const SIDEBAR_CATS = [...CATEGORIES.map((c) => c.name), "Tools"];
const stripEl = document.getElementById("strip");
const g2el = document.getElementById("g2");
let cat = 0; // Solids

// Red border = left material, blue border = right material.
function mark() {
  document.querySelectorAll("#strip .el[data-i]").forEach((d) => {
    const i = +d.dataset.i;
    d.classList.toggle("L", i === leftMat);
    d.classList.toggle("R", i === rightMat);
  });
  document.querySelectorAll("#strip .el.tool").forEach((d) => {
    d.classList.toggle("on", d.dataset.tool === tool);
  });
}

function strip() {
  stripEl.innerHTML = "";
  stripEl.scrollLeft = 0;
  const name = SIDEBAR_CATS[cat];
  if (name === "Tools") {
    TOOLS.forEach((t) => {
      const d = document.createElement("div");
      d.className = "el tool" + (t === "Unlock" ? " unlock" : "");
      d.textContent = t;
      d.dataset.tool = t.toLowerCase();
      d.onclick = () => { tool = t.toLowerCase(); mark(); syncUnlock(); };
      stripEl.appendChild(d);
    });
  } else {
    const c = CATEGORIES.find((x) => x.name === name);
    c.items.forEach((nm) => {
      const m = MAT[nm];
      const d = document.createElement("div");
      d.className = "el";
      d.textContent = m.name;
      d.dataset.i = m.id;
      d.style.background = `rgb(${m.color[0]},${m.color[1]},${m.color[2]})`;
      const lum = 0.299 * m.color[0] + 0.587 * m.color[1] + 0.114 * m.color[2];
      if (lum > 150) d.style.color = "#000";
      const meltTxt = (m.noMelt || m.meltTo === undefined)
        ? (m.igniteTemp !== undefined ? `burns ${m.igniteTemp}°C` : "does not melt")
        : `melts ${m.meltPoint}°C`;
      d.title = `${m.name} — ${meltTxt}, pressure tol ${m.pressureTol ?? "—"}`;
      // Click = left material (+ paint mode). Long-press (450ms) or
      // right-click = right material.
      let lp, fired = false;
      d.onpointerdown = () => {
        fired = false;
        lp = setTimeout(() => { fired = true; rightMat = m.id; mark(); syncSel(); }, 450);
      };
      d.onpointerup = d.onpointerleave = d.onpointercancel = () => clearTimeout(lp);
      d.onclick = () => { if (!fired) { leftMat = m.id; tool = "paint"; mark(); syncUnlock(); syncSel(); } };
      d.oncontextmenu = (ev) => { ev.preventDefault(); rightMat = m.id; mark(); syncSel(); };
      stripEl.appendChild(d);
    });
  }
  mark();
}

const catBtns = SIDEBAR_CATS.map((name, n) => {
  const d = document.createElement("div");
  d.className = "sb";
  d.innerHTML = `<i>${S(ICONS[name])}</i><span>${name}</span>`;
  d.onclick = () => {
    cat = n;
    catBtns.forEach((x, k) => x.classList.toggle("on", k === n));
    strip();
  };
  g2el.appendChild(d);
  return d;
});
catBtns[cat].classList.add("on");
strip();

// --- Top bar: view switcher, ambient heat, grid overlay --------------------
const VN = ["Normal", "Heat", "Pressure", "Radiation"];
const VM = ["normal", "heat", "pressure", "radiation"];
let viewIdx = 0;
const tb = document.getElementById("top");
tb.innerHTML = `<div class="b" id="vw">${S('<circle cx="12" cy="12" r="3"/><path d="M2 12c3-5 7-7 10-7s7 2 10 7c-3 5-7 7-10 7s-7-2-10-7z"/>')}<span style="margin-left:5px">Normal</span></div><div style="flex:1"></div><div class="b sq on" id="am">${S('<path d="M10 14V5a2 2 0 0 1 4 0v9a4 4 0 1 1-4 0z"/>')}</div><div class="b sq" id="gr">${S('<path d="M4 4h16v16H4zM4 9.3h16M4 14.7h16M9.3 4v16M14.7 4v16"/>')}</div>`;
const vw = document.getElementById("vw");
vw.onclick = () => {
  viewIdx = (viewIdx + 1) % VN.length;
  viewMode = VM[viewIdx];
  vw.querySelector("span").textContent = VN[viewIdx];
  heatLegend.style.display = viewMode === "heat" ? "block" : "none";
};
const am = document.getElementById("am");
am.title = "Ambient heat (U)";
am.onclick = () => { ambient = am.classList.toggle("on"); sim.ambient = ambient; };
const gr = document.getElementById("gr");
gr.onclick = () => {
  gridOn = gr.classList.toggle("on");
  gridEl.style.display = gridOn ? "block" : "none";
};

// --- Bottom bar: clear, furnace, brush, wind direction, rect, line, pause --
const bar = document.getElementById("bar");
const ib = (p, id) => `<div class="b sq" ${id ? `id="${id}"` : ""}>${S(p)}</div>`;
const WIND_ARROWS = ["→", "↓", "←", "↑"]; // 0 right, 1 down, 2 left, 3 up
bar.innerHTML =
  ib('<path d="M20 12a8 8 0 1 1-3-6.2M20 4v5h-5"/>', "clear") +
  ib('<path d="M10 14V5a2 2 0 0 1 4 0v9a4 4 0 1 1-4 0z"/>', "furnace") +
  '<div class="b" id="br">' + (BR[bi] * 2 + 1) + "</div>" +
  '<div class="b" id="unlockBtn" title="Unlock solids under the current brush so they can fall freely">Unlock</div>' +
  '<div class="b" id="sel"></div>' +
  '<div class="b" id="wind" title="Wind direction">' + WIND_ARROWS[sim.windDir] + "</div>" +
  ib('<rect x="5" y="7" width="14" height="10"/>', "tr") +
  ib('<path d="M5 19L19 5"/>', "tl") +
  '<div style="flex:1"></div>' +
  ib('<path d="M8 5v14M16 5v14"/>', "pause");
document.getElementById("clear").onclick = () => sClear();
document.getElementById("furnace").onclick = () => sPresetFurnace();
function syncUnlock() {
  const b = document.getElementById("unlockBtn");
  if (b) b.classList.toggle("on", tool === "unlock");
}
function syncSel() {
  const el = document.getElementById("sel");
  if (!el) return;
  el.textContent = MATERIALS[leftMat].name + " / " + MATERIALS[rightMat].name;
}
document.getElementById("unlockBtn").onclick = () => {
  tool = tool === "unlock" ? "paint" : "unlock";
  mark(); syncUnlock();
};
syncSel();
document.getElementById("br").onclick = function () {
  settleWheel();
  bi = (bi + 1) % BR.length;
  syncBrush();
  drawCursor();
};
document.getElementById("wind").onclick = function () {
  sim.windDir = (sim.windDir + 1) % 4;
  this.textContent = WIND_ARROWS[sim.windDir];
};
const tr = document.getElementById("tr"), tl = document.getElementById("tl");
const syncShape = () => {
  tr.classList.toggle("on", shape === "rect");
  tl.classList.toggle("on", shape === "line");
};
tr.onclick = () => { shape = shape === "rect" ? "brush" : "rect"; syncShape(); };
tl.onclick = () => { shape = shape === "line" ? "brush" : "line"; syncShape(); };
const pb = document.getElementById("pause");
pb.onclick = () => {
  sim.running = !sim.running;
  pb.innerHTML = S(sim.running
    ? '<path d="M8 5v14M16 5v14"/>'
    : '<path d="M8 5l11 7-11 7z"/>');
};

// --- Main loop ---------------------------------------------------------------
let last = performance.now();
let acc = 0, frames = 0, lastFps = last;
function frame(now) {
  const dt = Math.min(100, now - last);
  last = now;
  if (sim.running) {
    acc += dt;
    let n = 0;
    while (acc >= 33 && n < 3) {
      sStep();
      sStepRotors(); // rotors spin once per sim tick, after the sim
      sPresetTick(); // active preset's per-tick work (firing, feeds)
      acc -= 33; n++;
    }
    // Rebind rotors every 15 ticks (mirrors Sam's bindRotors cadence):
    // picks up newly built wheels and rebinds after a blade breaks.
    if (n > 0 && sim.tick % 15 === 0) sBindRotors();
    if (n === 3) acc = 0; // drop backlog rather than spiral
  }
  render();
  frames++;
  if (now - lastFps > 500) {
    const f = frames * 1000 / (now - lastFps);
    frames = 0; lastFps = now;
    fpsEl.textContent = `FPS: ${Math.min(60, f).toFixed(2)} Parts: ${parts} ${SIM_W}×${SIM_H}` +
      (sim.thrust > 10 ? ` Thrust: ${(sim.thrust / 1000).toFixed(1)} kN` : "");
  }
  requestAnimationFrame(frame);
}

addEventListener("keydown", (e) => {
  if (e.key === " " || e.code === "Space") {
    e.preventDefault();
    pb.onclick();
  } else if (e.key === "u" || e.key === "U") {
    am.onclick();
  } else if (e.key >= "1" && e.key <= "4") {
    viewIdx = (+e.key) - 1;
    viewMode = VM[viewIdx];
    vw.querySelector("span").textContent = VN[viewIdx];
    heatLegend.style.display = viewMode === "heat" ? "block" : "none";
  }
});

sClear();
fitCanvas();
sInitLibraryUI(); // Library button in the top bar (presets.js)
requestAnimationFrame(frame);
