// Engineer — Stage 1 simulation core + Stage 2 (engines: airflow,
// oxygen combustion, wind, vacuum) + ambient heat, melt rules, unlock.
// A Powder Toy-style cellular automaton on a fixed grid.
// Each cell has a material, a temperature (Celsius) and a pressure
// (sim units; ambient air = 0). Per tick:
//   1. heat conduction between neighbours + ambient-heat exchange
//   2. pressure diffusion + decay
//   3. material transitions (melt / freeze / boil / condense / ignite / shatter)
//      + fire/oxygen combustion, wind pressure, vacuum, life expiry
//   4. movement: pressure pushes loose material downwind, then powders
//      fall, liquids flow, gases rise; unlocked solids fall as rigid items
//      whose speed and downward load follow mass
//
// Bare globals, classic script, like Pressure Point — no modules, no build.

// Grid size fills the stage exactly: the grid's aspect matches the
// stage's aspect (the area left after the sidebar, top bar, strip and
// bottom bar), so the canvas fills the stage with no black border.
// Desktop long side is 1200 cells (was 800). Phones stay at 800 so a
// large grid does not stall a small device. Measured from the real
// stage element; falls back to the window size if the stage isn't in
// the DOM (e.g. a test harness loading the sim standalone).
function stageSize() {
  const el = document.getElementById("stage");
  if (el) {
    const r = el.getBoundingClientRect();
    if (r.width > 100 && r.height > 100) return [r.width, r.height];
  }
  const sideW = window.innerWidth <= 560 ? 38 : 104;
  return [Math.max(200, window.innerWidth - sideW), Math.max(200, window.innerHeight - 92)];
}
const [STAGE_W, STAGE_H] = stageSize();
const STAGE_ASPECT = STAGE_W / STAGE_H;
const SIM_LONG = (Math.min(STAGE_W, STAGE_H) < 500) ? 800 : 1200;
let SIM_W, SIM_H;
if (STAGE_ASPECT >= 1) {
  SIM_W = SIM_LONG;
  SIM_H = Math.max(240, Math.min(SIM_LONG, Math.round(SIM_LONG / STAGE_ASPECT)));
} else {
  SIM_H = SIM_LONG;
  SIM_W = Math.max(240, Math.min(SIM_LONG, Math.round(SIM_LONG * STAGE_ASPECT)));
}
const SIM_PORTRAIT = STAGE_ASPECT < 1;
const AMBIENT_TEMP = 20;
const SIM_N = SIM_W * SIM_H;
const CHUNK = 16;
const CHUNK_COLS = Math.ceil(SIM_W / CHUNK);
const CHUNK_ROWS = Math.ceil(SIM_H / CHUNK);

const sim = {
  mat: new Uint8Array(SIM_N),      // material id per cell
  temp: new Float32Array(SIM_N),   // Celsius
  press: new Float32Array(SIM_N),  // sim pressure units
  rad: new Float32Array(SIM_N),    // radiation field (dose rate)
  pressPrev: new Float32Array(SIM_N), // pressure last tick (adiabatic)
  life: new Uint8Array(SIM_N),     // remaining life for fire/smoke
  moved: new Uint8Array(SIM_N),    // moved-this-tick flag
  free: new Uint8Array(SIM_N),     // 1 = unlocked solid, free to fall
  vy: new Float32Array(SIM_N),     // fall speed for powders / liquids
  load: new Float32Array(SIM_N),   // kg resting on this cell from above
  chunkBusy: new Uint8Array(CHUNK_COLS * CHUNK_ROWS),
  tick: 0,
  running: true,
  ambient: true, // ambient heat bath; the UI can turn it off
  windDir: 0, // global wind direction: 0 right, 1 down, 2 left, 3 up
  thrust: 0, // computed thrust this tick (game units; see bell nozzle)
  nozzles: [], // registered bell nozzles {chamber, throat, exit, dir, widths}
  pressActive: false, // any nonzero pressure (skip the adiabatic pass when idle)
  radActive: false, // any nonzero radiation (skip the radiation pass when idle)
  freeCount: 0, // unlocked solid cells (skip the free-body pass when 0)
};

function sChunkAt(x, y) {
  return ((y / CHUNK) | 0) * CHUNK_COLS + ((x / CHUNK) | 0);
}

function sMarkChunks() {
  const busy = sim.chunkBusy;
  busy.fill(0);
  const mat = sim.mat, temp = sim.temp, press = sim.press;
  const n = SIM_N;
  for (let i = 0; i < n; i++) {
    if (mat[i] !== 0 || press[i] !== 0 || temp[i] < 19.4 || temp[i] > 20.6) {
      const x = i % SIM_W, y = (i / SIM_W) | 0;
      busy[((y / CHUNK) | 0) * CHUNK_COLS + ((x / CHUNK) | 0)] = 1;
    }
  }
}

function sChunkIdle(x, y) {
  const c = sChunkAt(x, y);
  if (sim.chunkBusy[c]) return false;
  const cx = (x / CHUNK) | 0, cy = (y / CHUNK) | 0;
  if (cx + 1 < CHUNK_COLS && sim.chunkBusy[c + 1]) return false;
  if (cy + 1 < CHUNK_ROWS && sim.chunkBusy[c + CHUNK_COLS]) return false;
  if (cx > 0 && sim.chunkBusy[c - 1]) return false;
  if (cy > 0 && sim.chunkBusy[c - CHUNK_COLS]) return false;
  return true;
}

function sIdx(x, y) { return y * SIM_W + x; }
function sIn(x, y) { return x >= 0 && x < SIM_W && y >= 0 && y < SIM_H; }

// Place a material, giving it a sensible starting temperature.
function sSet(x, y, id) {
  if (!sIn(x, y)) return;
  const i = sIdx(x, y);
  if (sim.free[i]) { sim.free[i] = 0; sim.freeCount = Math.max(0, sim.freeCount - 1); }
  sim.mat[i] = id;
  sim.life[i] = 0;
  sim.vy[i] = 0;
  const m = MATERIALS[id];
  const spawn = MAT_SPAWN[id];
  if (spawn === spawn) { // NaN !== NaN; spawnTemp overrides the defaults
    sim.temp[i] = spawn;
    if (m.life) sim.life[i] = m.life;
  } else if (id === 16) { sim.temp[i] = 900; sim.life[i] = m.life; }       // fire
  else if (id === 3) sim.temp[i] = 1500;                              // molten steel
  else if (id === 5) sim.temp[i] = 1100;                              // molten copper
  else if (id === 9) sim.temp[i] = 1600;                              // molten glass
  else if (id === 20) sim.temp[i] = 1550;                             // molten iron
  else if (id === 22) sim.temp[i] = 3450;                             // molten tungsten
  else if (id === 24) sim.temp[i] = 1080;                             // molten gold
  else if (id === 26) sim.temp[i] = 1680;                             // molten titanium
  else if (id === 28) sim.temp[i] = 970;                              // molten bronze
  else if (id === 30) sim.temp[i] = 1510;                             // molten cobalt
  else if (id === 41) sim.temp[i] = -196;                             // liquid nitrogen
  else if (id === 43) sim.temp[i] = -183;                             // liquid oxygen
  else if (id === 45) sim.temp[i] = -269;                             // liquid helium
  else if (id === 61) sim.temp[i] = -253;                             // liquid hydrogen
  else if (id === 51) { sim.temp[i] = 300; sim.life[i] = m.life; }   // exhaust
  else if (id === 52) sim.life[i] = m.life;                           // wind
  else if (id === 55 || id === 56 || id === 57) sim.life[i] = m.life; // particles
  else if (id === 59) sim.temp[i] = 340;                              // molten lead
  else if (id === 64) sim.temp[i] = 254;                              // molten polonium
  else if (id === 65) sim.temp[i] = 640;                              // molten plutonium
  else if (id === 66) sim.temp[i] = 1132;                             // molten uranium
  else if (id === 17) { sim.temp[i] = 120; sim.life[i] = m.life; }   // smoke
  else sim.temp[i] = AMBIENT_TEMP;
  sim.press[i] = 0;
  sim.pressPrev[i] = 0;
}

function sClear() {
  sim.mat.fill(0);
  sim.temp.fill(AMBIENT_TEMP);
  sim.press.fill(0);
  sim.rad.fill(0);
  sim.pressPrev.fill(0);
  sim.life.fill(0);
  sim.free.fill(0);
  sim.vy.fill(0);
  sim.load.fill(0);
  sim.chunkBusy.fill(0);
  sim.thrust = 0;
  sim.nozzles.length = 0;
  sim.pressActive = false;
  sim.radActive = false;
  sim.freeCount = 0;
  // Rotors live in rotors.js (loaded after sim.js); the typeof guard
  // keeps sClear safe for harnesses that load sim.js alone.
  if (typeof sClearRotors === "function") sClearRotors();
  // Same for the presets library (presets.js): Clear must also stop
  // the active preset's per-tick work, or it would keep refilling
  // chambers on the cleared grid.
  if (typeof sClearPreset === "function") sClearPreset();
}

// --- Explosions -----------------------------------------------------------
// A blast: big pressure spike that falls off with distance, a fireball in
// the core, and a lot of heat. Pressure is what breaks brittle materials
// and shoves loose powder and gas around.
function sExplode(cx, cy, radius, power) {
  for (let y = Math.max(0, cy - radius); y <= Math.min(SIM_H - 1, cy + radius); y++) {
    for (let x = Math.max(0, cx - radius); x <= Math.min(SIM_W - 1, cx + radius); x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d > radius) continue;
      const i = sIdx(x, y);
      const fall = 1 - d / radius;
      sim.press[i] += power * fall;
      sim.temp[i] += 600 * fall;
      if (d < radius * 0.45 && sim.mat[i] !== 1) sSet(x, y, 16);
    }
  }
  sim.pressActive = true;
}

function sIgnite(x, y) {
  if (!sIn(x, y)) return;
  const i = sIdx(x, y);
  const m = MATERIALS[sim.mat[i]];
  if (m.igniteTemp !== undefined) {
    // Heat a flammable material past its ignition point so it catches
    // through its own behaviour (gunpowder explodes, fuel burns).
    sim.temp[i] = Math.max(sim.temp[i], m.igniteTemp + 100);
    sim.press[i] += 2;
    sim.pressActive = true;
  } else if (sim.mat[i] !== 1) {
    sSet(x, y, 16);
    sim.press[i] += 2;
    sim.pressActive = true;
  }
}

// Spawn a particle (neutron/proton/electron) into a random adjacent air cell.
function sEmitParticle(x, y, id) {
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]];
  const [dx, dy] = dirs[(Math.random() * dirs.length) | 0];
  const nx = x + dx, ny = y + dy;
  if (sIn(nx, ny) && sim.mat[sIdx(nx, ny)] === 0) sSet(nx, ny, id);
}

// --- One simulation tick ---------------------------------------------------
function sStep() {
  sim.tick++;
  const W = SIM_W, H = SIM_H;
  const mat = sim.mat, temp = sim.temp, press = sim.press, life = sim.life, rad = sim.rad;
  sMarkChunks();

  // 1. Heat conduction — exchange with right and down neighbours only
  // (symmetric update, so each pair is handled once).
  // Fast path: an air-air pair both sitting at ambient temperature
  // exchanges nothing worth computing, so skip it. Idle 16×16 chunks
  // (and their neighbours) skip the inner work entirely so a large
  // empty grid stays cheap.
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (sChunkIdle(x, y)) { x += CHUNK - 1 - (x % CHUNK); continue; }
      const i = y * W + x;
      const ti = temp[i];
      const airAmbient = mat[i] === 0 && ti > 19.9 && ti < 20.1;
      if (x + 1 < W) {
        const j = i + 1;
        const tj = temp[j];
        if (!(airAmbient && mat[j] === 0 && tj > 19.9 && tj < 20.1)) {
          const k = (MAT_COND[mat[i]] + MAT_COND[mat[j]]) * 0.5 * 0.08;
          const f = k * (tj - ti);
          temp[i] += f; temp[j] -= f;
        }
      }
      if (y + 1 < H) {
        const j = i + W;
        const tj = temp[j];
        if (!(airAmbient && mat[j] === 0 && tj > 19.9 && tj < 20.1)) {
          const k = (MAT_COND[mat[i]] + MAT_COND[mat[j]]) * 0.5 * 0.08;
          const f = k * (tj - ti);
          temp[i] += f; temp[j] -= f;
        }
      }
      // Ambient heat: cells exchange with the 20°C bath. Air and cells
      // exposed to air couple faster, so ice in open air warms and
      // melts while a sealed block stays cold longer. Off when the UI
      // disables ambient heat. Air already at ambient is a no-op.
      if (sim.ambient) {
        const tNow = temp[i];
        if (!(mat[i] === 0 && tNow > 19.95 && tNow < 20.05)) {
          let airN = 0;
          if (mat[i] !== 0) {
            if (x > 0 && mat[i - 1] === 0) airN++;
            if (x + 1 < W && mat[i + 1] === 0) airN++;
            if (y > 0 && mat[i - W] === 0) airN++;
            if (y + 1 < H && mat[i + W] === 0) airN++;
          }
          const rate = mat[i] === 0 ? 0.006 : (0.0012 + airN * 0.0018);
          temp[i] += (AMBIENT_TEMP - tNow) * rate;
        }
      }
    }
  }

  // 2. Pressure diffusion + decay.
  // Fast path: a pair of cells both at exactly zero pressure diffuses
  // nothing. Tiny pressures snap to zero in the decay step so this
  // skip keeps working once a blast has faded.
  let anyPress = false;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!sim.pressActive && sChunkIdle(x, y)) { x += CHUNK - 1 - (x % CHUNK); continue; }
      const i = y * W + x;
      if (press[i] !== 0) anyPress = true;
      if (x + 1 < W) {
        const j = i + 1;
        if (press[i] !== 0 || press[j] !== 0) {
          const f = 0.06 * (press[j] - press[i]);
          press[i] += f; press[j] -= f;
        }
      }
      if (y + 1 < H) {
        const j = i + W;
        if (press[i] !== 0 || press[j] !== 0) {
          const f = 0.06 * (press[j] - press[i]);
          press[i] += f; press[j] -= f;
        }
      }
      if (press[i] > -0.01 && press[i] < 0.01) press[i] = 0;
      else press[i] *= 0.99;
    }
  }
  // The adiabatic pass (2c) runs only while pressure is live anywhere;
  // pressActive is re-derived here each tick from the actual field, so
  // pressure set directly (a test, an explosion) arms it the same tick.
  sim.pressActive = anyPress;

  // 2b. Radiation diffusion + absorption.
  // The field spreads through air almost freely but dense materials
  // shield it: the exchange between two cells is divided by their
  // combined density, and dense materials absorb the field and turn it
  // into heat (that's why a lead wall gets warm and the far side stays
  // cool). Fast path: skip pairs where both cells have no radiation.
  // The whole pass is skipped when the field is dead (radActive flag).
  if (sim.radActive) {
  let anyRad = false;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (rad[i] !== 0) anyRad = true;
      if (x + 1 < W) {
        const j = i + 1;
        if (rad[i] !== 0 || rad[j] !== 0) {
          // Shielding is absorption, not reflection: radiation enters a
          // dense wall freely and gets eaten there, so the pair factor
          // uses the LIGHTER side (a dense source still radiates out).
          const sh = 1 / (1 + Math.min(MAT_DENSITY[mat[i]], MAT_DENSITY[mat[j]]) * 0.3);
          const f = 0.15 * sh * (rad[j] - rad[i]);
          rad[i] += f; rad[j] -= f;
        }
      }
      if (y + 1 < H) {
        const j = i + W;
        if (rad[i] !== 0 || rad[j] !== 0) {
          const sh = 1 / (1 + Math.min(MAT_DENSITY[mat[i]], MAT_DENSITY[mat[j]]) * 0.3);
          const f = 0.15 * sh * (rad[j] - rad[i]);
          rad[i] += f; rad[j] -= f;
        }
      }
      if (rad[i] > 0) {
        // Absorption: dense materials soak the field up as heat.
        const absorb = Math.min(0.5, MAT_DENSITY[mat[i]] * 0.03);
        const taken = rad[i] * absorb;
        temp[i] += taken * 2;
        rad[i] = (rad[i] - taken) * 0.995;
        if (rad[i] < 0.001) rad[i] = 0;
      }
    }
  }
  if (!anyRad) sim.radActive = false;
  }

  // 2c. Adiabatic compression/expansion: squeezing a gas heats it,
  // letting it expand cools it. T follows P^((γ-1)/γ), γ = 1.4 for air,
  // with absolute pressure = sim pressure + 10 (so ambient air = 10
  // units = 1 atm; a gunpowder blast at +30 is ~4 atm). Only gases are
  // compressible enough for this to matter. This is what makes a
  // compressor heat intake air and a nozzle bell cool exhaust.
  // Skipped when no pressure is active anywhere.
  if (sim.pressActive) {
  const pressPrev = sim.pressPrev;
  for (let i = 0; i < W * H; i++) {
    if (MAT_IS_GAS[mat[i]]) {
      const pAbs = Math.max(0.5, press[i] + 10);
      const pPrev = Math.max(0.5, pressPrev[i] + 10);
      const ratio = pAbs / pPrev;
      if (ratio > 1.01 || ratio < 0.99) {
        const tK = Math.max(1, temp[i] + 273.15) * Math.pow(ratio, 0.2857);
        temp[i] = Math.max(-273, tK - 273.15);
      }
    }
    pressPrev[i] = press[i];
  }
  }

  // 3. Material transitions.
  // Fast path: air cells have no transitions at all (fire and smoke are
  // their own materials), so skip them outright.
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (mat[i] === 0) continue;
      const m = MATERIALS[mat[i]];
      const t = temp[i];
      const id0 = mat[i]; // material before any transition this tick
      // Melt only when this material has a real molten product.
      // noMelt / missing meltTo keeps Wall, ceramic, graphite, wood,
      // carbides, nozzles and similar solids intact even when hot.
      if (MAT_MELT_TO[id0] >= 0 && t > MAT_MELT_PT[id0]) {
        sSet(x, y, MAT_MELT_TO[id0]); temp[i] = t;
      } else if (m.freezePoint !== undefined && t < m.freezePoint && m.freezeTo !== undefined) {
        sSet(x, y, m.freezeTo); temp[i] = t;
      } else if (m.boilPoint !== undefined && t > m.boilPoint && m.boilTo !== undefined) {
        sSet(x, y, m.boilTo); temp[i] = t;
      } else if (m.condensePoint !== undefined && t < m.condensePoint && m.condenseTo !== undefined) {
        sSet(x, y, m.condenseTo); temp[i] = t;
      } else if (m.igniteTemp !== undefined && t > m.igniteTemp) {
        if (m.explosive) {
          sSet(x, y, 0);
          sExplode(x, y, 9, 30);
        } else {
          // Liquid oxygen next to a burning fuel is a rocket
          // propellant: it is consumed straight into exhaust and the
          // burn runs at ~3000°C (hydrogen/oxygen ~3200°C) with a much
          // bigger pressure spike. This is what makes RP-1/LOX and
          // LH2/LOX chambers work; the ordinary O2-gas burn stays
          // at 1200°C (see the fire branch below).
          let loxJ = -1;
          for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const nx = x + dx, ny = y + dy;
            if (!sIn(nx, ny)) continue;
            if (mat[sIdx(nx, ny)] === 43) { loxJ = sIdx(nx, ny); break; }
          }
          sSet(x, y, m.burnTo); life[i] = MATERIALS[m.burnTo].life || 0;
          if (loxJ >= 0) {
            sSet(loxJ % W, (loxJ / W) | 0, 51); temp[loxJ] = 300;
            temp[i] = (id0 === 61 || id0 === 62 || id0 === 40) ? 3200 : 3000;
            press[i] += 5;
          } else {
            temp[i] = 900; press[i] += 1.5;
          }
        }
      } else if (m.pressureTol !== undefined && press[i] > m.pressureTol && m.breakTo !== undefined) {
        // Brittle failure: the material shatters into debris.
        sSet(x, y, m.breakTo); temp[i] = t;
        press[i] *= 0.5;
      }
      // Radioactive materials heat themselves (and everything around
      // them, through conduction).
      if (m.selfHeat) temp[i] += m.selfHeat;
      // Radioactivity: emit into the radiation field, occasionally spit
      // out a neutron, and rarely decay into the next material down
      // the chain (emitting a neutron burst as it does).
      // Stage E: radiation emission is decoupled from selfHeat
      // (radEmission) — real uranium barely self-heats (selfHeat 0.05)
      // but is still a strong radiation source (radEmission 0.5).
      // Tying emission to selfHeat would have cut uranium's radiation
      // ~10x when its selfHeat was corrected to the real value.
      const re = m.radEmission;
      if (re) {
        rad[i] += re;
        sim.radActive = true;
        if (Math.random() < re * 0.005) sEmitParticle(x, y, 55);
        if (m.decayTo !== undefined && Math.random() < m.decayP) {
          sSet(x, y, m.decayTo); temp[i] = t;
          sEmitParticle(x, y, 55); sEmitParticle(x, y, 55);
        }
      }
      // Radiation particles heat the solid/liquid neighbours they touch.
      if (mat[i] === 55 || mat[i] === 56 || mat[i] === 57) {
        const dose = mat[i] === 55 ? 2 : 0.5;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx, ny = y + dy;
          if (!sIn(nx, ny)) continue;
          const j = sIdx(nx, ny);
          const cj = MATERIALS[mat[j]].cat;
          if (cj === "solid" || cj === "liquid" || cj === "powder" || cj === "static") temp[j] += dose;
        }
      }
      // Fire burns out into smoke; smoke fades into air.
      if (mat[i] === 16) {
        press[i] += 0.4; // combustion pressurises the cell
        // Direct flame heating: conduction alone is too slow to spread a
        // fire (a rising flame only touches each fuel cell for a tick or
        // two), so a burning cell heats flammable neighbours hard.
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx, ny = y + dy;
          if (!sIn(nx, ny)) continue;
          const j = sIdx(nx, ny);
          if (MATERIALS[mat[j]].igniteTemp !== undefined) temp[j] += 200;
        }
        // Oxygen-fed combustion: fire next to oxygen burns hotter and
        // pressurises the chamber — the oxygen is consumed into exhaust.
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx, ny = y + dy;
          if (!sIn(nx, ny)) continue;
          const j = sIdx(nx, ny);
          if (mat[j] === 44) {
            sSet(nx, ny, 51); temp[j] = 300;
            press[i] += 1.0; temp[i] = 1200;
            break;
          }
        }
        if (--life[i] <= 0 || temp[i] < 300) { sSet(x, y, 17); temp[i] = 150; }
      } else if (mat[i] === 17) {
        if (--life[i] <= 0) { sSet(x, y, 0); temp[i] = AMBIENT_TEMP; }
      } else if (mat[i] === 55) {
        // Free neutrons beta-decay: proton + electron.
        if (--life[i] <= 0) {
          sSet(x, y, 56); temp[i] = t;
          sEmitParticle(x, y, 57);
        }
      } else if (MATERIALS[mat[i]].life) {
        // Other short-lived materials (exhaust, wind): on expiry they
        // become their lifeTo material, or plain air.
        if (--life[i] <= 0) {
          const fm = MATERIALS[mat[i]];
          if (fm.lifeTo !== undefined) { sSet(x, y, fm.lifeTo); temp[i] = t; }
          else { sSet(x, y, 0); temp[i] = AMBIENT_TEMP; }
        }
      }
      // Wind pushes air ahead of it: each wind cell pressurises the
      // cell downwind, and the pressure-push in step 4 shoves loose
      // material along with it.
      if (mat[i] === 52) {
        const [dx, dy] = [[1, 0], [0, 1], [-1, 0], [0, -1]][sim.windDir];
        const nx = x + dx, ny = y + dy;
        if (sIn(nx, ny)) {
          const j = sIdx(nx, ny);
          press[j] = Math.min(40, press[j] + 2);
        }
      }
      // Vac: eats adjacent gas and pulls the local pressure down.
      if (mat[i] === 54) {
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx, ny = y + dy;
          if (!sIn(nx, ny)) continue;
          const j = sIdx(nx, ny);
          if (mat[j] !== 0 && MATERIALS[mat[j]].cat === "gas") sSet(nx, ny, 0);
          press[j] = Math.max(-10, press[j] - 0.5);
        }
        press[i] = Math.max(-10, press[i] - 0.5);
      }
    }
  }

  // 4. Movement — bottom-up so falling things don't get processed twice.
  // Fast path: air never moves on its own — it only gets displaced when
  // something denser falls into it (handled by the swap in the falling
  // cell's move), so skip air cells outright. Same for walls and solids.
  sim.moved.fill(0);
  // Bell nozzles run here, before the normal movement: thrust is
  // computed from the fresh combustion state, and the plume flow shoves
  // bell gas toward the exit BEFORE it can rise away (gas rises in the
  // movement loop below — if the flow ran after it, the throat gas
  // would already have left the bell). Cells the flow moves are marked
  // moved, so the movement loop doesn't also rise them this tick.
  let totalThrust = 0;
  for (const n of sim.nozzles) {
    totalThrust += sNozzleThrust(n);
    sNozzleFlow(n);
  }
  sim.thrust = sim.thrust * 0.9 + totalThrust * 0.1;
  const leftFirst = (sim.tick % 2) === 0;
  for (let y = H - 1; y >= 0; y--) {
    for (let xi = 0; xi < W; xi++) {
      const x = leftFirst ? xi : (W - 1 - xi);
      const i = y * W + x;
      if (sim.moved[i]) continue;
      const id = mat[i];
      if (id === 0 || id === 1) continue;
      const m = MATERIALS[id];
      // Airflow: a strong pressure gradient shoves loose material toward
      // lower pressure — this is what makes combustion chambers vent,
      // explosions blow debris downwind, and wind push things along.
      if (m.cat === "powder" || m.cat === "liquid" || m.cat === "gas") {
        if (sPressurePush(x, y, i)) continue;
      }
      if (m.cat === "powder") sMovePowder(x, y, i);
      else if (m.cat === "liquid") sMoveLiquid(x, y, i);
      else if (m.cat === "gas") sMoveGas(x, y, i);
    }
  }

  // 5. Unlocked solids fall as rigid connected items. Mass decides how
  // hard a cluster presses, whether it can tip, and whether it shoves a
  // lighter support. Locked ground still receives that load and stays put.
  if (sim.freeCount > 0) sStepUnlocked();
  sStepWeight();
  sCrushUnderLoad();
}

// --- Bell nozzles + thrust -------------------------------------------------
// A nozzle is registered with chamber/throat/exit geometry (presets do
// this; a player-built nozzle still flows gas through pressure, but has
// no thrust meter). Thrust uses real isentropic relations in SI units
// with 1 cell = 0.1 m: flow chokes at the throat (Mach 1), expands
// supersonically in the bell, and ambient pressure decides
// over/under-expansion (Pe < Pa costs thrust, Pe > Pa adds it).
// Gamma 1.2 and R 400 J/kg·K are RP-1/LOX exhaust values.
const NOZ_GAMMA = 1.2;
const NOZ_R = 400;
const NOZ_CELL = 0.1; // metres per cell
const NOZ_PA = 101325; // ambient pressure, Pa

function sRegisterNozzle(o) {
  const n = { cx: o.cx, cy: o.cy, tx: o.tx, ty: o.ty, ex: o.ex, ey: o.ey,
    dx: o.dx, dy: o.dy, throatW: o.throatW, exitW: o.exitW,
    name: o.name || "Nozzle", thrust: 0, mdot: 0, ve: 0, me: 0, pe: 0 };
  sim.nozzles.push(n);
  return n;
}

// Thrust of one registered nozzle this tick (Newtons). Returns 0 when
// the chamber isn't firing or the throat is blocked.
function sNozzleThrust(n) {
  n.thrust = 0; n.mdot = 0; n.ve = 0; n.me = 0; n.pe = 0;
  // Sample chamber pressure/temp over a small disc around the chamber
  // point (pressure is a field; temperature counts gas cells only).
  let pSum = 0, pN = 0, tSum = 0, tN = 0;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    if (dx * dx + dy * dy > 4) continue;
    const x = n.cx + dx, y = n.cy + dy;
    if (!sIn(x, y)) continue;
    const i = sIdx(x, y);
    pSum += sim.press[i]; pN++;
    if (MAT_IS_GAS[sim.mat[i]]) { tSum += sim.temp[i]; tN++; }
  }
  if (!pN) return 0;
  const pcPa = Math.max(0.5, (pSum / pN + 10) / 10) * NOZ_PA; // absolute
  const tcK = Math.max(300, (tN ? tSum / tN : AMBIENT_TEMP) + 273.15);
  if (pcPa <= NOZ_PA * 1.05 || tcK < 500) return 0; // not firing
  // Throat blocked? No gas in the throat cross-section (checked over
  // a 3-cell band along the axis, since gas flows through it) = no flow.
  let throatGas = 0;
  for (let a = -1; a <= 1; a++) for (let k = 0; k < n.throatW; k++) {
    const off = k - (n.throatW - 1) / 2;
    const x = Math.round(n.tx + n.dx * a + (n.dy !== 0 ? off : 0));
    const y = Math.round(n.ty + n.dy * a + (n.dx !== 0 ? off : 0));
    if (sIn(x, y) && MAT_IS_GAS[sim.mat[sIdx(x, y)]]) throatGas++;
  }
  if (!throatGas) return 0;
  const g = NOZ_GAMMA, R = NOZ_R;
  const At = n.throatW * NOZ_CELL * NOZ_CELL;
  const Ae = n.exitW * NOZ_CELL * NOZ_CELL;
  // Choked mass flow at the throat (Mach 1).
  const choke = Math.pow(1 + (g - 1) / 2, -(g + 1) / (2 * (g - 1)));
  const mdot = pcPa * At * Math.sqrt(g / (R * tcK)) * choke;
  // Exit Mach from the area ratio (supersonic branch, bisection).
  const areaRatio = Ae / At;
  let me = 1;
  if (areaRatio > 1) {
    const areaMach = (m) => (1 / m) * Math.sqrt(Math.pow((2 / (g + 1)) * (1 + (g - 1) / 2 * m * m), (g + 1) / (g - 1)));
    let lo = 1, hi = 6;
    for (let it = 0; it < 40; it++) {
      const mid = (lo + hi) / 2;
      if (areaMach(mid) < areaRatio) lo = mid; else hi = mid;
    }
    me = (lo + hi) / 2;
  }
  const te = tcK / (1 + (g - 1) / 2 * me * me);
  const ve = me * Math.sqrt(g * R * te);
  const pe = pcPa / Math.pow(1 + (g - 1) / 2 * me * me, g / (g - 1));
  const thrust = mdot * ve + (pe - NOZ_PA) * Ae;
  n.mdot = mdot; n.ve = ve; n.me = me; n.pe = pe;
  n.thrust = thrust;
  return thrust;
}

// Plume flow: gas cells inside the bell get shoved toward the exit,
// up to 2 cells per tick — exhaust is fast, and 1 cell/tick barely
// beats buoyancy. Moves by flowing forward (not swapping) so the
// pressure it built up ahead stays ahead.
function sNozzleFlow(n) {
  if (n.thrust <= 0) return;
  const steps = Math.max(1, Math.round(Math.hypot(n.ex - n.tx, n.ey - n.ty)));
  // Iterate exit-first so a cell pushed toward the exit lands in a
  // spot already processed this pass (no double-push).
  for (let s = steps; s >= 0; s--) {
    const ax = Math.round(n.tx + n.dx * s), ay = Math.round(n.ty + n.dy * s);
    const hw = Math.round((n.throatW + (n.exitW - n.throatW) * (s / steps)) / 2);
    for (let k = -hw; k <= hw; k++) {
      const x = ax + (n.dy !== 0 ? k : 0), y = ay + (n.dx !== 0 ? k : 0);
      if (!sIn(x, y)) continue;
      let ci = sIdx(x, y);
      if (!MAT_IS_GAS[sim.mat[ci]]) continue;
      let cx = x, cy = y;
      for (let push = 0; push < 2; push++) {
        const nx = cx + n.dx, ny = cy + n.dy;
        if (!sIn(nx, ny)) break;
        const j = sIdx(nx, ny);
        if (sim.mat[j] !== 0) break;
        sim.mat[j] = sim.mat[ci]; sim.temp[j] = sim.temp[ci]; sim.life[j] = sim.life[ci];
        sim.pressPrev[j] = sim.pressPrev[ci]; sim.vy[j] = sim.vy[ci]; sim.moved[j] = 1;
        sim.mat[ci] = 0; sim.temp[ci] = AMBIENT_TEMP; sim.press[ci] = 0; sim.life[ci] = 0;
        sim.pressPrev[ci] = 0; sim.vy[ci] = 0; sim.moved[ci] = 1;
        cx = nx; cy = ny; ci = j;
      }
    }
  }
}

function sSwap(a, b) {
  const mat = sim.mat, temp = sim.temp, press = sim.press, life = sim.life;
  let t = mat[a]; mat[a] = mat[b]; mat[b] = t;
  t = temp[a]; temp[a] = temp[b]; temp[b] = t;
  t = press[a]; press[a] = press[b]; press[b] = t;
  t = life[a]; life[a] = life[b]; life[b] = t;
  // pressPrev travels with the material too: the adiabatic term compares
  // a cell's pressure against ITS OWN last-tick pressure, so a swap
  // must not leave a stale history behind (that read as a phantom
  // pressure jump and heated/cooled cells by hundreds of degrees).
  t = sim.pressPrev[a]; sim.pressPrev[a] = sim.pressPrev[b]; sim.pressPrev[b] = t;
  t = sim.free[a]; sim.free[a] = sim.free[b]; sim.free[b] = t;
  t = sim.vy[a]; sim.vy[a] = sim.vy[b]; sim.vy[b] = t;
  sim.moved[a] = 1; sim.moved[b] = 1;
}

// Can cell `a` displace cell `b` by falling into it? (b is fluid or gas
// with lower density, or air.)
function sCanFallInto(a, b) {
  if (b < 0 || b >= sim.mat.length) return false;
  const mb = MATERIALS[sim.mat[b]];
  if (mb.cat === "static" || mb.cat === "solid") return false;
  return MATERIALS[sim.mat[a]].density > mb.density;
}

function sMovePowder(x, y, i) {
  const W = SIM_W;
  // Gravity: powders pick up fall speed and can drop several cells in
  // one tick through open air, then settle when they land.
  let cy = y, ci = i;
  sim.vy[ci] = Math.min(4, sim.vy[ci] + 0.45);
  const steps = Math.max(1, sim.vy[ci] | 0);
  for (let s = 0; s < steps; s++) {
    if (cy + 1 >= SIM_H) { sim.vy[ci] = 0; break; }
    const below = ci + W;
    if (!sCanFallInto(ci, below)) { sim.vy[ci] = 0; break; }
    sSwap(ci, below);
    cy++; ci = below;
  }
  if (sim.moved[ci] && sim.vy[ci] > 0 && cy + 1 < SIM_H && sCanFallInto(ci, ci + W)) return;
  const dir = (sim.tick + x) % 2 === 0 ? -1 : 1;
  for (const dx of [dir, -dir]) {
    const nx = (ci % W) + dx, ny = cy + 1;
    if (nx < 0 || nx >= W || ny >= SIM_H) continue;
    const j = ny * W + nx;
    if (sCanFallInto(ci, j)) { sSwap(ci, j); sim.vy[j] = 0; return; }
  }
}

function sMoveLiquid(x, y, i) {
  const W = SIM_W;
  let cy = y, ci = i;
  sim.vy[ci] = Math.min(3, sim.vy[ci] + 0.35);
  const steps = Math.max(1, sim.vy[ci] | 0);
  for (let s = 0; s < steps; s++) {
    if (cy + 1 >= SIM_H) { sim.vy[ci] = 0; break; }
    const below = ci + W;
    if (!sCanFallInto(ci, below)) { sim.vy[ci] = 0; break; }
    sSwap(ci, below);
    cy++; ci = below;
  }
  const dir = (sim.tick + x) % 2 === 0 ? -1 : 1;
  // Spread one cell sideways. A farther jump would skip intervening
  // cells and leave holes in the pool.
  for (const dx of [dir, -dir]) {
    const nx = (ci % W) + dx;
    if (nx < 0 || nx >= W) continue;
    const j = cy * W + nx;
    if (sCanFallInto(ci, j)) { sSwap(ci, j); return; }
  }
}

// --- Unlock: free a grid-locked solid so it can fall --------------------
// Solids stay glued to the grid until the Unlock tool marks them.
// Unlock marks one cell. The UI applies that to every cell in the
// current brush footprint (circle, rectangle, or line). Cells outside
// that footprint stay locked, even when they belong to the same
// connected piece. Each tick a free cluster of 4-neighbour unlocked
// cells tries to fall, then slide, as one rigid piece.
const sUnlockSeen = new Uint16Array(SIM_N);
let sUnlockGen = 1;
const sUnlockQueue = [];

function sUnlockResetSeen() {
  sUnlockGen++;
  if (sUnlockGen === 65535) {
    sUnlockSeen.fill(0);
    sUnlockGen = 1;
  }
}
function sUnlockMarked(i) { return sUnlockSeen[i] === sUnlockGen; }
function sUnlockMark(i) { sUnlockSeen[i] = sUnlockGen; }

function sCanUnlock(id) {
  if (!id) return false;
  const m = MATERIALS[id];
  if (!m || m.cat === "static" || m.cat !== "solid") return false;
  if (id === 63) return false; // Bearing stays a pivot
  return true;
}

function sUnlockAt(x, y) {
  if (!sIn(x, y)) return 0;
  const i = sIdx(x, y);
  if (!sCanUnlock(sim.mat[i]) || sim.free[i]) return 0;
  // Unlocking a blade cell drops that rotor. Remaining locked blades
  // can rebind on a later bind pass; unlocked cells stay free.
  if (typeof sKillRotorAt === "function") sKillRotorAt(x, y);
  sim.free[i] = 1;
  sim.freeCount++;
  return 1;
}

function sClusterDestOpen(c, j) {
  if (sUnlockMarked(j)) return true;
  const t = sim.mat[j];
  if (t === 0) return true;
  const cat = MATERIALS[t].cat;
  if (cat === "gas") return true;
  // Dense unlocked solids sink through lighter liquid or powder.
  if ((cat === "liquid" || cat === "powder") && MAT_DENSITY[sim.mat[c]] > MAT_DENSITY[t]) return true;
  return false;
}

function sClusterCanShift(cells, dx, dy) {
  for (let k = 0; k < cells.length; k++) {
    const c = cells[k];
    const nx = (c % SIM_W) + dx, ny = ((c / SIM_W) | 0) + dy;
    if (!sIn(nx, ny)) return false;
    if (!sClusterDestOpen(c, ny * SIM_W + nx)) return false;
  }
  if (dx !== 0 && dy !== 0) {
    // A diagonal step is allowed only when the whole cluster could
    // also take one orthogonal step. That lets a piece slide off a
    // partial support, and it stops a piece from cutting between
    // opposing blockers when neither sideways nor downward is clear.
    if (!sClusterCanShift(cells, dx, 0) && !sClusterCanShift(cells, 0, dy)) return false;
  }
  return true;
}

function sShiftCluster(cells, dx, dy) {
  // Move bottom-up when falling so destination cells are vacated first
  // if they belong to the same cluster... actually destinations inside
  // the cluster are handled by moving into a scratch copy.
  const n = cells.length;
  const mats = new Uint8Array(n), lives = new Uint8Array(n);
  const temps = new Float32Array(n), press = new Float32Array(n), pprev = new Float32Array(n);
  const vys = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const c = cells[k];
    mats[k] = sim.mat[c]; temps[k] = sim.temp[c]; press[k] = sim.press[c];
    pprev[k] = sim.pressPrev[c]; lives[k] = sim.life[c]; vys[k] = sim.vy[c];
  }
  // Loose material in destination cells is saved, then put back into
  // the cells the cluster vacates.
  const displaced = [];
  for (let k = 0; k < n; k++) {
    const c = cells[k];
    const nx = (c % SIM_W) + dx, ny = ((c / SIM_W) | 0) + dy;
    const j = ny * SIM_W + nx;
    if (sUnlockMarked(j) || sim.mat[j] === 0) continue;
    displaced.push([j, sim.mat[j], sim.temp[j], sim.press[j], sim.pressPrev[j], sim.life[j], sim.vy[j]]);
    sim.mat[j] = 0;
  }
  for (let k = 0; k < n; k++) {
    const c = cells[k];
    sim.free[c] = 0;
    sim.mat[c] = 0; sim.temp[c] = AMBIENT_TEMP; sim.press[c] = 0;
    sim.pressPrev[c] = 0; sim.life[c] = 0; sim.vy[c] = 0;
  }
  for (let k = 0; k < n; k++) {
    const c = cells[k];
    const nx = (c % SIM_W) + dx, ny = ((c / SIM_W) | 0) + dy;
    const j = ny * SIM_W + nx;
    sim.mat[j] = mats[k]; sim.temp[j] = temps[k]; sim.press[j] = press[k];
    sim.pressPrev[j] = pprev[k]; sim.life[j] = lives[k]; sim.vy[j] = vys[k];
    sim.free[j] = 1; sim.moved[j] = 1;
  }
  let vacant = 0;
  for (const [j, m, tt, pp, ppr, ll, vv] of displaced) {
    let dest = -1;
    if (sim.mat[j] === 0) dest = j;
    else {
      while (vacant < n && sim.mat[cells[vacant]] !== 0) vacant++;
      if (vacant < n) dest = cells[vacant];
    }
    if (dest < 0) continue;
    sim.mat[dest] = m; sim.temp[dest] = tt; sim.press[dest] = pp;
    sim.pressPrev[dest] = ppr; sim.life[dest] = ll; sim.vy[dest] = vv;
    sim.moved[dest] = 1;
  }
}

function sFindFreeClusters() {
  sUnlockResetSeen();
  const clusters = [];
  for (let i = 0; i < SIM_N; i++) {
    if (!sim.free[i] || sUnlockMarked(i) || !sCanUnlock(sim.mat[i])) {
      if (sim.free[i] && !sCanUnlock(sim.mat[i])) {
        sim.free[i] = 0; sim.freeCount = Math.max(0, sim.freeCount - 1);
      }
      continue;
    }
    const cells = [];
    sUnlockQueue.length = 0;
    sUnlockQueue.push(i);
    sUnlockMark(i);
    while (sUnlockQueue.length) {
      const c = sUnlockQueue.pop();
      cells.push(c);
      const cx = c % SIM_W, cy = (c / SIM_W) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = cx + dx, ny = cy + dy;
        if (!sIn(nx, ny)) continue;
        const j = sIdx(nx, ny);
        if (sUnlockMarked(j) || !sim.free[j] || !sCanUnlock(sim.mat[j])) continue;
        sUnlockMark(j);
        sUnlockQueue.push(j);
      }
    }
    clusters.push(cells);
  }
  return clusters;
}

function sStructMass(id) {
  if (!id || MAT_IS_GAS[id]) return 0;
  return MAT_MASS[id];
}

// Solid under a loose cell, walking down its column. -1 = still falling
// through air or gas, -2 = resting on the bottom of the world.
function sLooseSupport(i) {
  const x = i % SIM_W;
  let y = ((i / SIM_W) | 0) + 1;
  while (y < SIM_H) {
    const j = y * SIM_W + x;
    const id = sim.mat[j];
    if (!id || MAT_IS_GAS[id]) return -1;
    const cat = MATERIALS[id].cat;
    if (cat === "liquid" || cat === "powder") { y++; continue; }
    return j;
  }
  return -2;
}

function sLoadTransfers(above, below) {
  const ia = sim.mat[above], ib = sim.mat[below];
  if (!ia || MAT_IS_GAS[ia] || !ib || MAT_IS_GAS[ib]) return false;
  const catA = MATERIALS[ia].cat, catB = MATERIALS[ib].cat;
  if (catB === "solid" || catB === "static") return true;
  if (catA === "liquid" || catA === "powder" || catA === "solid" || catA === "static") {
    return MAT_DENSITY[ia] <= MAT_DENSITY[ib];
  }
  return false;
}

function sClusterMassCom(cells) {
  sUnlockResetSeen();
  for (const c of cells) sUnlockMark(c);
  let mass = 0, mx = 0, my = 0;
  for (const c of cells) {
    const m = sStructMass(sim.mat[c]);
    const x = c % SIM_W, y = (c / SIM_W) | 0;
    mass += m; mx += m * x; my += m * y;
  }
  // Liquid or powder sitting in or on the cluster counts as its cargo.
  let x0 = SIM_W, x1 = 0, y0 = SIM_H, y1 = 0;
  for (const c of cells) {
    const x = c % SIM_W, y = (c / SIM_W) | 0;
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  x0 = Math.max(0, x0 - 1); x1 = Math.min(SIM_W - 1, x1 + 1);
  y0 = 0; y1 = Math.min(SIM_H - 1, y1);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = sIdx(x, y);
      const cat = MATERIALS[sim.mat[i]] && MATERIALS[sim.mat[i]].cat;
      if (cat !== "liquid" && cat !== "powder") continue;
      const support = sLooseSupport(i);
      if (support < 0 || !sUnlockMarked(support)) continue;
      const m = sStructMass(sim.mat[i]);
      mass += m; mx += m * x; my += m * y;
    }
  }
  if (mass <= 0) mass = 0.001;
  return { mass, comX: mx / mass, comY: my / mass };
}

function sClusterContacts(cells) {
  let minX = SIM_W, maxX = -1, n = 0, supportMass = 0, unlockedSupport = false;
  const belowClusters = [];
  for (const c of cells) {
    const x = c % SIM_W, y = (c / SIM_W) | 0;
    if (y + 1 >= SIM_H) {
      minX = Math.min(minX, x); maxX = Math.max(maxX, x); n++;
      continue;
    }
    const j = c + SIM_W;
    if (sUnlockMarked(j)) continue;
    if (sClusterDestOpen(c, j)) continue;
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); n++;
    supportMass += sStructMass(sim.mat[j]) || MAT_MASS[sim.mat[j]] || 0;
    if (sim.free[j] && sCanUnlock(sim.mat[j])) {
      unlockedSupport = true;
      belowClusters.push(j);
    }
  }
  return { minX, maxX, n, supportMass, unlockedSupport, belowClusters, supported: n > 0 };
}

function sShiftClusterCells(cells, dx, dy) {
  sShiftCluster(cells, dx, dy);
  const step = dy * SIM_W + dx;
  for (let k = 0; k < cells.length; k++) cells[k] += step;
}

function sRelocateCluster(cells, dests) {
  const n = cells.length;
  const mats = new Uint8Array(n), lives = new Uint8Array(n);
  const temps = new Float32Array(n), press = new Float32Array(n), pprev = new Float32Array(n);
  const vys = new Float32Array(n);
  const destSet = new Set(dests);
  for (let k = 0; k < n; k++) {
    const c = cells[k];
    mats[k] = sim.mat[c]; temps[k] = sim.temp[c]; press[k] = sim.press[c];
    pprev[k] = sim.pressPrev[c]; lives[k] = sim.life[c]; vys[k] = sim.vy[c];
  }
  const displaced = [];
  for (let k = 0; k < n; k++) {
    const j = dests[k];
    if (sUnlockMarked(j) || sim.mat[j] === 0) continue;
    displaced.push([j, sim.mat[j], sim.temp[j], sim.press[j], sim.pressPrev[j], sim.life[j], sim.vy[j]]);
    sim.mat[j] = 0;
  }
  for (let k = 0; k < n; k++) {
    const c = cells[k];
    if (destSet.has(c)) continue;
    sim.free[c] = 0;
    sim.mat[c] = 0; sim.temp[c] = AMBIENT_TEMP; sim.press[c] = 0;
    sim.pressPrev[c] = 0; sim.life[c] = 0; sim.vy[c] = 0;
  }
  for (let k = 0; k < n; k++) {
    const j = dests[k];
    sim.mat[j] = mats[k]; sim.temp[j] = temps[k]; sim.press[j] = press[k];
    sim.pressPrev[j] = pprev[k]; sim.life[j] = lives[k]; sim.vy[j] = vys[k];
    sim.free[j] = 1; sim.moved[j] = 1;
  }
  const vacated = [];
  for (const c of cells) if (!destSet.has(c) && sim.mat[c] === 0) vacated.push(c);
  let vacant = 0;
  for (const [j, m, tt, pp, ppr, ll, vv] of displaced) {
    let dest = -1;
    if (sim.mat[j] === 0) dest = j;
    else if (vacant < vacated.length) dest = vacated[vacant++];
    if (dest < 0) continue;
    sim.mat[dest] = m; sim.temp[dest] = tt; sim.press[dest] = pp;
    sim.pressPrev[dest] = ppr; sim.life[dest] = ll; sim.vy[dest] = vv;
    sim.moved[dest] = 1;
  }
  for (let k = 0; k < n; k++) cells[k] = dests[k];
}

// dir -1 tips left (left side drops), +1 tips right. Pivot is the
// support-edge cell on that side.
function sClusterTipDests(cells, dir, pivotX, pivotY) {
  const dests = [];
  for (const c of cells) {
    const x = c % SIM_W, y = (c / SIM_W) | 0;
    const dx = x - pivotX, dy = y - pivotY;
    let nx, ny;
    if (dir < 0) { nx = pivotX + dy; ny = pivotY - dx; }
    else { nx = pivotX - dy; ny = pivotY + dx; }
    if (!sIn(nx, ny)) return null;
    dests.push(ny * SIM_W + nx);
  }
  return dests;
}

function sClusterCanOccupy(cells, dests) {
  const seen = new Set();
  for (let k = 0; k < dests.length; k++) {
    const j = dests[k];
    if (seen.has(j)) return false;
    seen.add(j);
    if (sUnlockMarked(j)) continue;
    const t = sim.mat[j];
    if (t === 0 || MAT_IS_GAS[t]) continue;
    const cat = MATERIALS[t].cat;
    if ((cat === "liquid" || cat === "powder") && MAT_DENSITY[sim.mat[cells[k]]] > MAT_DENSITY[t]) continue;
    return false;
  }
  return true;
}

function sTryTipCluster(cells, body, contacts) {
  if (!contacts.supported) return false;
  const margin = 0.55 / (1 + body.mass * 0.01);
  let dir = 0;
  if (body.comX < contacts.minX - margin) dir = -1;
  else if (body.comX > contacts.maxX + margin) dir = 1;
  else {
    let solid = 0, minCX = SIM_W, maxCX = 0;
    for (const c of cells) {
      solid += sStructMass(sim.mat[c]);
      const x = c % SIM_W;
      if (x < minCX) minCX = x;
      if (x > maxCX) maxCX = x;
    }
    const cargo = body.mass - solid;
    const span = contacts.maxX - contacts.minX;
    const width = maxCX - minCX;
    // A wide floor keeps a filled bowl upright. A narrow support that
    // held the empty piece tips once cargo adds enough extra weight.
    if (cargo > 4 && span <= 2 && width >= span + 3) {
      const mid = (contacts.minX + contacts.maxX) * 0.5;
      dir = body.comX < mid ? -1 : 1;
    }
  }
  if (!dir) return false;
  const pivotX = dir < 0 ? contacts.minX : contacts.maxX;
  let pivotY = -1;
  for (const c of cells) {
    if ((c % SIM_W) === pivotX) pivotY = Math.max(pivotY, (c / SIM_W) | 0);
  }
  if (pivotY < 0) return false;
  const dests = sClusterTipDests(cells, dir, pivotX, pivotY);
  if (!dests || !sClusterCanOccupy(cells, dests)) {
    // A blocked full tip can still slide off toward the heavy side.
    if (sClusterCanShift(cells, dir, 1)) { sShiftClusterCells(cells, dir, 1); return true; }
    if (sClusterCanShift(cells, dir, 0)) { sShiftClusterCells(cells, dir, 0); return true; }
    return false;
  }
  sRelocateCluster(cells, dests);
  return true;
}

function sPushLighterSupport(cells, body, contacts) {
  if (!contacts.unlockedSupport || !contacts.belowClusters.length) return false;
  // Gather the unlocked support piece under this cluster.
  const seed = contacts.belowClusters[0];
  if (!sim.free[seed] || !sCanUnlock(sim.mat[seed])) return false;
  const support = [];
  sUnlockResetSeen();
  sUnlockQueue.length = 0;
  sUnlockQueue.push(seed);
  sUnlockMark(seed);
  while (sUnlockQueue.length) {
    const c = sUnlockQueue.pop();
    support.push(c);
    const cx = c % SIM_W, cy = (c / SIM_W) | 0;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx, ny = cy + dy;
      if (!sIn(nx, ny)) continue;
      const j = sIdx(nx, ny);
      if (sUnlockMarked(j) || !sim.free[j] || !sCanUnlock(sim.mat[j])) continue;
      // Do not absorb the pressing cluster itself.
      let own = false;
      for (const a of cells) if (a === j) { own = true; break; }
      if (own) continue;
      sUnlockMark(j);
      sUnlockQueue.push(j);
    }
  }
  const supportBody = sClusterMassCom(support);
  if (body.mass <= supportBody.mass) return false;
  sUnlockResetSeen();
  for (const c of support) sUnlockMark(c);
  if (sClusterCanShift(support, 0, 1)) {
    sShiftClusterCells(support, 0, 1);
    return true;
  }
  const dir = body.comX < supportBody.comX ? -1 : 1;
  if (sClusterCanShift(support, dir, 0)) {
    sShiftClusterCells(support, dir, 0);
    return true;
  }
  if (sClusterCanShift(support, -dir, 0)) {
    sShiftClusterCells(support, -dir, 0);
    return true;
  }
  return false;
}

function sStepUnlocked() {
  const clusters = sFindFreeClusters();
  // Fall lowest clusters first so a stack of unlocked pieces can settle.
  clusters.sort((a, b) => {
    let ay = 0, by = 0;
    for (const c of a) ay = Math.max(ay, (c / SIM_W) | 0);
    for (const c of b) by = Math.max(by, (c / SIM_W) | 0);
    return by - ay;
  });
  for (const cells of clusters) {
    sUnlockResetSeen();
    for (const c of cells) sUnlockMark(c);
    const body = sClusterMassCom(cells);
    const avgD = body.mass / Math.max(1, cells.length);
    let vy = 0;
    for (const c of cells) vy = Math.max(vy, sim.vy[c]);
    const vmax = Math.min(4, Math.max(1, 0.85 + avgD * 0.16));
    vy = Math.min(vmax, vy + 0.42);
    const steps = Math.max(1, vy | 0);
    let fell = false;
    for (let s = 0; s < steps; s++) {
      sUnlockResetSeen();
      for (const c of cells) sUnlockMark(c);
      let dy = 1, dx = 0;
      if (!sClusterCanShift(cells, 0, 1)) {
        const dir = (sim.tick & 1) ? 1 : -1;
        if (sClusterCanShift(cells, dir, 1)) { dx = dir; dy = 1; }
        else if (sClusterCanShift(cells, -dir, 1)) { dx = -dir; dy = 1; }
        else break;
      }
      sShiftClusterCells(cells, dx, dy);
      fell = true;
    }
    for (const c of cells) sim.vy[c] = fell ? vy : 0;
    if (fell) continue;
    sUnlockResetSeen();
    for (const c of cells) sUnlockMark(c);
    const settled = sClusterMassCom(cells);
    const contacts = sClusterContacts(cells);
    if (sTryTipCluster(cells, settled, contacts)) continue;
    sUnlockResetSeen();
    for (const c of cells) sUnlockMark(c);
    sPushLighterSupport(cells, settled, contacts);
  }
}

// Downward load in kilograms. Each resting solid, liquid, or powder
// passes its mass, plus whatever rests on it, to the cell below.
function sStepWeight() {
  const load = sim.load;
  const acc = sAccM;
  const mat = sim.mat;
  load.fill(0);
  acc.fill(0);
  let x0 = SIM_W, x1 = -1, y0 = SIM_H, y1 = -1;
  for (let i = 0; i < SIM_N; i++) {
    const id = mat[i];
    if (!id || MAT_IS_GAS[id]) continue;
    const x = i % SIM_W, y = (i / SIM_W) | 0;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  if (x1 < 0) return;
  y1 = Math.min(SIM_H - 1, y1 + 1);
  // Top to bottom so a cell already knows the mass resting on it
  // before that mass is passed to the cell below.
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * SIM_W + x;
      const id = mat[i];
      const above = i - SIM_W;
      const aboveAcc = y > 0 ? acc[above] : 0;
      if (!id && aboveAcc === 0) continue;
      const own = id && !MAT_IS_GAS[id] ? MAT_MASS[id] : 0;
      let m = own;
      if (aboveAcc > 0 && sLoadTransfers(above, i)) m += aboveAcc;
      acc[i] = m;
      load[i] = m - own;
    }
  }
}

const sAccM = new Float32Array(SIM_N);
const LOAD_TO_PRESS = 1.6;

// Brittle solids break when the weight on them, mapped into the same
// pressure units as blasts, exceeds their tolerance. Locked cells can
// shatter; they still do not fall as a free cluster.
function sCrushUnderLoad() {
  for (let i = 0; i < SIM_N; i++) {
    const id = sim.mat[i];
    if (!id || sim.load[i] <= 0) continue;
    const m = MATERIALS[id];
    if (m.pressureTol === undefined || m.breakTo === undefined) continue;
    const crush = sim.press[i] + sim.load[i] * LOAD_TO_PRESS;
    if (crush > m.pressureTol) {
      const x = i % SIM_W, y = (i / SIM_W) | 0;
      const t = sim.temp[i];
      sSet(x, y, m.breakTo);
      sim.temp[i] = t;
    }
  }
}

// Push a loose cell one step toward lower pressure, if the gradient is
// strong enough. Returns true if the cell moved.
function sPressurePush(x, y, i) {
  const W = SIM_W, H = SIM_H, press = sim.press;
  const gx = (x > 0 ? press[i - 1] : 0) - (x < W - 1 ? press[i + 1] : 0);
  const gy = (y > 0 ? press[i - W] : 0) - (y < H - 1 ? press[i + W] : 0);
  if (Math.abs(gx) < 1.5 && Math.abs(gy) < 1.5) return false;
  if (Math.random() >= 0.7) return false;
  const nx = x + (gx > 1.5 ? 1 : gx < -1.5 ? -1 : 0);
  const ny = y + (gy > 1.5 ? 1 : gy < -1.5 ? -1 : 0);
  if (nx < 0 || nx >= W || ny < 0 || ny >= H) return false;
  const j = ny * W + nx;
  if (sim.mat[j] !== 0) return false; // only into empty space
  sSwap(i, j);
  return true;
}

function sMoveGas(x, y, i) {
  const W = SIM_W;
  const myD = MATERIALS[sim.mat[i]].density;
  // Radiation particles zip: up to 3 steps per tick in random
  // directions through air, so they cross a room in a second or two.
  if (sim.mat[i] === 55 || sim.mat[i] === 56 || sim.mat[i] === 57) {
    let cx = x, cy = y, ci = i;
    for (let s = 0; s < 3; s++) {
      const dx = ((Math.random() * 3) | 0) - 1, dy = ((Math.random() * 3) | 0) - 1;
      if (!dx && !dy) continue;
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || nx >= W || ny < 0 || ny >= SIM_H) break;
      const j = ny * W + nx;
      if (sim.mat[j] === 0) { sSwap(ci, j); cx = nx; cy = ny; ci = j; }
      else break;
    }
    return;
  }
  // Wind flows in the global wind direction first, then diffuses like
  // any other gas. It moves by flowing forward, not by swapping: the
  // pressure it built up in front of it stays in front of it (a swap
  // would drag that pressure back behind the wind, and nothing
  // downwind would ever get pushed).
  if (sim.mat[i] === 52) {
    const [dx, dy] = [[1, 0], [0, 1], [-1, 0], [0, -1]][sim.windDir];
    const nx = x + dx, ny = y + dy;
    if (nx >= 0 && nx < W && ny >= 0 && ny < SIM_H) {
      const j = ny * W + nx;
      if (sim.mat[j] === 0) {
        sim.mat[j] = 52; sim.temp[j] = sim.temp[i]; sim.life[j] = sim.life[i];
        sim.pressPrev[j] = sim.pressPrev[i]; sim.vy[j] = sim.vy[i];
        sim.moved[j] = 1;
        sim.mat[i] = 0; sim.temp[i] = AMBIENT_TEMP; sim.press[i] = 0; sim.life[i] = 0;
        sim.pressPrev[i] = 0; sim.vy[i] = 0;
        sim.moved[i] = 1;
        return;
      }
    }
  }
  // Gases rise with random sideways wander instead of straight columns:
  // try diagonal-up, straight up, then sideways, with a random left/right
  // lean each move. Sideways, a gas also diffuses through other gases of
  // equal or lower density (that's what makes smoke billow instead of
  // stacking into lines). Rising into a denser fluid still works as
  // buoyancy; air is always displaceable.
  const dir = Math.random() < 0.5 ? -1 : 1;
  const cands = [[dir, -1], [-dir, -1], [0, -1], [dir, 0], [-dir, 0]];
  for (const [dx, dy] of cands) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= SIM_H) continue;
    const j = ny * W + nx;
    const tm = sim.mat[j];
    if (tm === 0) {
      if (sim.mat[i] !== 0) { sSwap(i, j); return; }
    } else {
      const t = MATERIALS[tm];
      if (dy === -1 && (t.cat === "liquid" || t.cat === "powder" || t.cat === "gas")
        && t.density > myD) { sSwap(i, j); return; }
      if (dy === 0 && t.cat === "gas" && t.density <= myD && Math.random() < 0.5) {
        sSwap(i, j); return;
      }
    }
  }
}

// --- Preset scenes ---------------------------------------------------------
// A sealed steel test chamber with a fuel pool and a gunpowder pile.
// Light it and watch heat and pressure do their work: the fuel burns,
// pressure climbs, and anything brittle inside shatters.
function sPresetFurnace() {
  sClear();
  // Chamber sized relative to the grid so the preset works in both
  // landscape (200x120) and portrait (120x200) shapes.
  const x0 = Math.floor(SIM_W * 0.35), x1 = Math.floor(SIM_W * 0.65);
  const y0 = SIM_H - 35, y1 = SIM_H - 5;
  const cx = Math.floor((x0 + x1) / 2);
  for (let x = x0; x <= x1; x++) {
    sSet(x, y1, 2);            // floor: steel
    sSet(x, y0, 2);            // roof: steel
  }
  for (let y = y0; y <= y1; y++) {
    sSet(x0, y, 2);            // left wall
    sSet(x1, y, 2);            // right wall
  }
  // Ceramic lining on the inside floor (brittle — watch it under pressure).
  for (let x = x0 + 2; x <= x1 - 2; x++) sSet(x, y1 - 1, 6);
  // Fuel pool on the floor.
  for (let x = x0 + 3; x <= x1 - 3; x++) {
    sSet(x, y1 - 2, 12);
    sSet(x, y1 - 3, 12);
  }
  // A gunpowder pile in the middle.
  for (let x = cx - 4; x <= cx + 4; x++) { sSet(x, y1 - 4, 18); sSet(x, y1 - 5, 18); }
  // Light the fuel.
  sIgnite(cx, y1 - 3);
}
