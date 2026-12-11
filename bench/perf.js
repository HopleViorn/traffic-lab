// 性能基准页面：只跑仿真 + Canvas 绘制，不启动 UI。
// 用法：/bench/perf.html?n=1000&metro=0&seed=20251209
import { createDefaultNetworkDefinition, createNetwork } from '../src/simulation/network.js';
import { createSimulation } from '../src/simulation/simulation.js';
import { createScene } from '../src/render/scene.js';
import { DAY_LENGTH, POPULATION, SIM_STEP_SECONDS, normalizePopulation } from '../src/simulation/constants.js';
import { createPlaybackClock, mulberry32 } from '../src/simulation/utils.js';

const canvas = document.getElementById('view');
const query = new URLSearchParams(location.search);
const cfg = {
  n: normalizePopulation(query.get('n')) ?? POPULATION,
  metro: query.get('metro') !== '0',
  seed: Number(query.get('seed')) || 20251209
};
let sim = null;
let scene = null;
let ctx = null;

const now = () => performance.now();

function init() {
  const t0 = now();
  const def = createDefaultNetworkDefinition();
  if (!cfg.metro) { def.stations = []; def.lines = []; }
  const network = createNetwork(def);
  const netMs = now() - t0;
  const t1 = now();
  sim = createSimulation({ network, population: cfg.n, random: mulberry32(cfg.seed) });
  sim.reset();
  const simMs = now() - t1;
  const t2 = now();
  scene = createScene(canvas, sim);
  scene.resize();
  scene.fit(false);
  scene.draw();
  const sceneMs = now() - t2;
  ctx = canvas.getContext('2d');
  return {
    cfg,
    canvas: { w: canvas.clientWidth, h: canvas.clientHeight, dpr: window.devicePixelRatio },
    metro: { stations: network.metro.stations.length, lines: network.metro.lines.length, trains: sim.trains.length },
    people: sim.people.length,
    initMs: { network: netMs, simulation: simMs, scene: sceneMs, total: now() - t0 }
  };
}

function stats() {
  let walking = 0, waiting = 0, onTrain = 0, driving = 0, atWork = 0, home = 0;
  for (const p of sim.people) {
    switch (p.state) {
      case 'walking_to_station': case 'walking_to_dest': walking++; break;
      case 'waiting': waiting++; break;
      case 'on_train': onTrain++; break;
      case 'driving': driving++; break;
      case 'at_work': atWork++; break;
      default: home++;
    }
  }
  let cross = 0, stopped = 0, sumV = 0;
  for (const c of sim.cars) {
    if (c.cross) cross++;
    if (c.v < 0.25) stopped++;
    sumV += c.v;
  }
  return {
    t: sim.time, cars: sim.cars.length, cross, stopped,
    avgV: sim.cars.length ? sumV / sim.cars.length : 0,
    people: { walking, waiting, onTrain, driving, atWork, home },
    leisure: sim.leisureWalkers.length
  };
}

const quantile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)))];

function median(list) {
  const a = [...list].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
}

// 固定 dt 推进到 until；记录每一步耗时、车辆数，并在指定整点分钟采样 draw。
function runDay({ dt = SIM_STEP_SECONDS, until = DAY_LENGTH, bucket = 300, drawTimes = [], drawSamples = 12, drawSync = true } = {}) {
  const cap = Math.ceil(until / dt) + 200;
  const times = new Float32Array(cap);
  const clock = new Float32Array(cap);
  const carCount = new Uint16Array(cap);
  const crossCount = new Uint16Array(cap);
  let steps = 0;
  let peak = { cars: 0, t: 0 };
  const drawSet = new Set(drawTimes);
  const draws = [];
  const t0 = now();
  let stepCpu = 0;

  while (sim.time < until && steps < cap) {
    const a = now();
    sim.step(dt);
    const ms = now() - a;
    stepCpu += ms;
    times[steps] = ms;
    clock[steps] = sim.time;
    carCount[steps] = sim.cars.length;
    let cross = 0;
    for (const c of sim.cars) if (c.cross) cross++;
    crossCount[steps] = cross;
    steps++;
    if (sim.cars.length > peak.cars) peak = { cars: sim.cars.length, t: sim.time, cross };

    const minute = Math.floor(sim.time);
    if (drawSet.has(minute) && !draws.some(d => d.t === minute)) {
      const js = [], flush = [];
      for (let i = 0; i < drawSamples; i++) {
        const d0 = now();
        scene.draw();
        const d1 = now();
        if (drawSync) ctx.getImageData(0, 0, 1, 1);
        const d2 = now();
        js.push(d1 - d0);
        flush.push(d2 - d1);
      }
      draws.push({
        t: minute, cars: sim.cars.length, cross,
        js: median(js), jsP95: quantile([...js].sort((a, b) => a - b), 0.95),
        flush: median(flush), flushP95: quantile([...flush].sort((a, b) => a - b), 0.95)
      });
    }
  }

  const rows = [];
  for (let lo = 0; lo < until; lo += bucket) {
    const hi = lo + bucket;
    const list = [], cars = [], cross = [];
    for (let i = 0; i < steps; i++) {
      if (clock[i] < lo || clock[i] >= hi) continue;
      list.push(times[i]); cars.push(carCount[i]); cross.push(crossCount[i]);
    }
    if (!list.length) continue;
    list.sort((a, b) => a - b);
    const mean = list.reduce((s, v) => s + v, 0) / list.length;
    rows.push({
      t: lo, n: list.length,
      stepMean: mean,
      stepP50: quantile(list, 0.5),
      stepP95: quantile(list, 0.95),
      stepP99: quantile(list, 0.99),
      stepMax: list.at(-1),
      cars: cars.reduce((s, v) => s + v, 0) / cars.length,
      cross: cross.reduce((s, v) => s + v, 0) / cross.length
    });
  }

  return {
    config: cfg, dt, until, steps,
    wallMs: now() - t0,
    stepCpuMs: stepCpu,
    simSecondsPerWallSecond: (until / (now() - t0)) * 1000,
    peak, rows, draws,
    final: stats()
  };
}

function drawBench({ samples = 20, sync = true } = {}) {
  const js = [], flush = [];
  for (let i = 0; i < samples; i++) {
    const a = now();
    scene.draw();
    const b = now();
    if (sync) ctx.getImageData(0, 0, 1, 1);
    const c = now();
    js.push(b - a); flush.push(c - b);
  }
  const sortedJs = [...js].sort((a, b) => a - b);
  const sortedFlush = [...flush].sort((a, b) => a - b);
  return {
    t: sim.time, cars: sim.cars.length,
    js: median(js), jsP95: quantile(sortedJs, 0.95),
    flush: median(flush), flushP95: quantile(sortedFlush, 0.95)
  };
}

// 与 main.js 使用同样的墙钟上限、固定仿真步长和每帧算力预算。
// at：相对 06:00 的仿真秒；例如 2.25 小时后为 08:15，先推进到该时刻再测帧循环。
async function frameBench({ seconds = 6, speed = 1, at = null } = {}) {
  if (at !== null && sim.time < at) fastForward(at);
  return new Promise(resolve => {
    const frames = [];
    const playback = createPlaybackClock();
    const start = now();
    const simStart = sim.time;
    let lastTs = start;
    let lastWall = start;
    function frame(ts) {
      const wall = now();
      const elapsed = Math.max(0, (ts - lastTs) / 1000);
      const raw = Math.min(0.1, elapsed);
      const intervalWall = wall - lastWall;
      lastTs = ts;
      lastWall = wall;
      let steps = 0;
      const a = now();
      let playbackStatus = null;
      if (!document.hidden) {
        playback.advance(raw, speed, dt => { sim.step(dt); steps++; }, elapsed);
        playbackStatus = playback.status();
      }
      const b = now();
      scene.updateView(Math.min(0.05, elapsed));
      scene.draw();
      const c = now();
      frames.push({
        interval: intervalWall, rawDt: raw * 1000, sim: b - a, draw: c - b, work: c - a, steps,
        limited: !!playbackStatus?.limited, backlog: playbackStatus?.backlogSeconds ?? 0
      });
      if (now() - start < seconds * 1000) requestAnimationFrame(frame);
      else resolve(summarizeFrames(frames, sim.time - simStart, now() - start, speed));
    }
    requestAnimationFrame(frame);
  });
}

// 08:15 已有早高峰在途车辆，再测 240× / 480× 的实际推进倍率。
function peakFrameBench({ peakAt = 2.25 * 3600, speed = 480, seconds = 6 } = {}) {
  return frameBench({ at: peakAt, speed, seconds }).then(result => ({
    ...result, peakAt, at: sim.time, cars: sim.cars.length, people: sim.people.length
  }));
}

function summarizeFrames(frames, simAdvanced, wallMs, targetSpeed = 1) {
  const q = (arr, p) => {
    const a = [...arr].sort((x, y) => x - y);
    return a[Math.min(a.length - 1, Math.floor(a.length * p))];
  };
  const intervals = frames.map(f => f.interval);
  const total = wallMs;
  const mean = arr => arr.reduce((s, v) => s + v, 0) / arr.length;
  return {
    frames: frames.length,
    fps: frames.length / (total / 1000),
    wallMs: total,
    intervalP50: q(intervals, 0.5), intervalP95: q(intervals, 0.95), intervalMax: Math.max(...intervals),
    rawDtP50: q(frames.map(f => f.rawDt), 0.5),
    workMean: mean(frames.map(f => f.work)),
    workP50: q(frames.map(f => f.work), 0.5),
    workP95: q(frames.map(f => f.work), 0.95),
    workMax: Math.max(...frames.map(f => f.work)),
    simP50: q(frames.map(f => f.sim), 0.5),
    simP95: q(frames.map(f => f.sim), 0.95),
    drawP50: q(frames.map(f => f.draw), 0.5),
    drawP95: q(frames.map(f => f.draw), 0.95),
    stepsMean: mean(frames.map(f => f.steps)),
    stepsP95: q(frames.map(f => f.steps), 0.95),
    stepsMax: Math.max(...frames.map(f => f.steps)),
    throttledPct: 100 * frames.filter(f => f.limited).length / frames.length,
    backlogP95: q(frames.map(f => f.backlog), 0.95),
    simAdvanced, simRate: simAdvanced / (total / 1000),
    targetSpeed,
    achievedPct: targetSpeed > 0 ? 100 * (simAdvanced / (total / 1000)) / targetSpeed : 0
  };
}

// 统计一帧的 Canvas API 调用次数。
function canvasOps() {
  const proto = CanvasRenderingContext2D.prototype;
  const names = ['fill', 'stroke', 'fillRect', 'strokeRect', 'clearRect', 'beginPath', 'closePath',
    'arc', 'arcTo', 'ellipse', 'rect', 'moveTo', 'lineTo', 'bezierCurveTo', 'quadraticCurveTo',
    'fillText', 'strokeText', 'save', 'restore', 'translate', 'rotate', 'scale', 'setTransform',
    'createLinearGradient', 'createRadialGradient', 'drawImage', 'clip', 'setLineDash'];
  const counts = {};
  const originals = {};
  for (const name of names) {
    if (typeof proto[name] !== 'function') continue;
    originals[name] = proto[name];
    counts[name] = 0;
    proto[name] = function (...args) {
      counts[name]++;
      return originals[name].apply(this, args);
    };
  }
  const t0 = now();
  scene.draw();
  const t1 = now();
  for (const name of names) if (originals[name]) proto[name] = originals[name];
  return { t: sim.time, cars: sim.cars.length, msWithWrapping: t1 - t0, counts };
}

// 不依赖 rAF 的纯 CPU 帧预算：固定执行 steps 个仿真子步 + 1 次 draw。
function budgetBench({ samples = 40, steps = 1, dt = SIM_STEP_SECONDS, draw = true } = {}) {
  const sims = [], draws = [], works = [];
  // 预热
  for (let i = 0; i < 5; i++) {
    const a = now();
    for (let k = 0; k < steps; k++) sim.step(dt);
    const b = now();
    if (draw) scene.draw();
    const c = now();
    sims.push(b - a); draws.push(c - b); works.push(c - a);
  }
  sims.length = 0; draws.length = 0; works.length = 0;
  for (let i = 0; i < samples; i++) {
    const a = now();
    for (let k = 0; k < steps; k++) sim.step(dt);
    const b = now();
    if (draw) scene.draw();
    const c = now();
    sims.push(b - a); draws.push(c - b); works.push(c - a);
  }
  const q = (arr, p) => {
    const a = [...arr].sort((x, y) => x - y);
    return a[Math.min(a.length - 1, Math.floor(a.length * p))];
  };
  const mean = arr => arr.reduce((s, v) => s + v, 0) / arr.length;
  return {
    t: sim.time, cars: sim.cars.length, steps, dt, samples,
    simMean: mean(sims), simP50: q(sims, 0.5), simP95: q(sims, 0.95),
    drawMean: draw ? mean(draws) : 0, drawP50: draw ? q(draws, 0.5) : 0, drawP95: draw ? q(draws, 0.95) : 0,
    workMean: mean(works), workP50: q(works, 0.5), workP95: q(works, 0.95),
    budgetPct: mean(works) / (1000 / 60) * 100
  };
}

// 不记录耗时地推进到某个时刻。
function fastForward(target, dt = 0.1) {
  const t0 = now();
  let steps = 0;
  while (sim.time < target) { sim.step(Math.min(dt, target - sim.time)); steps++; }
  return { t: sim.time, steps, wallMs: now() - t0, ...stats() };
}

// 快照：把某个时刻的完整状态存下来，后续页面可直接恢复，避免每次重新跑 600 秒。
function snapshot() {
  return sim.createSnapshot();
}

function restore(snap, { fit = true, metro = cfg.metro } = {}) {
  const def = createDefaultNetworkDefinition();
  if (!metro) { def.stations = []; def.lines = []; }
  const network = createNetwork(def);
  const next = createSimulation({ network, snapshot: snap });
  sim = next;
  scene.setSimulation(next);
  scene.resize();
  if (fit) scene.fit(false);
  scene.draw();
  return stats();
}

// 固定 CPU 工作量的校准，用来判断机器是否热节流。
function cpuCalib(iterations = 3000000) {
  let x = 0;
  const t0 = now();
  for (let i = 0; i < iterations; i++) x += Math.sqrt(i) * 0.5;
  return { ms: now() - t0, x: x > 0 };
}

window.bench = {
  init, stats, runDay, drawBench, frameBench, peakFrameBench, budgetBench, canvasOps, fastForward,
  snapshot, restore, cpuCalib,
  get sim() { return sim; },
  get scene() { return scene; }
};
window.benchReady = true;
