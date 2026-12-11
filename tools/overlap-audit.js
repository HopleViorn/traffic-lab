// 车身重叠审计：在真实 24 小时作息下，默认自动抽查早、晚两个高峰，
// 逐帧检查任意两辆车的车身（4.5m×1.8m，像素尺寸由 M_PER_PX 派生）是否真的相交。
// 用法：node tools/overlap-audit.js [seed] [每个高峰审计秒数]
import { createSimulation } from '../src/simulation/simulation.js';
import { carPoint } from '../src/render/agents.js';
import { mulberry32 } from '../src/simulation/utils.js';
import { CAR_BODY_PX, CAR_BODY_W_PX, M_PER_PX } from '../src/simulation/constants.js';

// 仿真 0 点对应每天 06:00：07:30 = 5400s，16:30 = 37800s。
const PEAKS = [
  { label: '早高峰 07:30 起', start: 90 * 60 },
  { label: '晚高峰 16:30 起', start: 10.5 * 3600 }
];

// 车身矩形：中心点 + 朝向（车头方向）
export function carRect(net, car) {
  const p = carPoint(net, car);
  const c = Math.cos(p.angle);
  const s = Math.sin(p.angle);
  const hl = Math.max(CAR_BODY_PX, car.length / M_PER_PX) / 2;   // 半车长（像素）
  const hw = CAR_BODY_W_PX / 2;
  return {
    x: p.x, y: p.y, angle: p.angle,
    fx: c, fy: s,        // 前进方向
    rx: -s, ry: c,       // 右法线
    hl, hw
  };
}

// 分离轴（SAT）：两个矩形是否相交
export function rectsOverlap(A, B) {
  return rectPenetration(A, B) > 0;
}

// 两个矩形的最小分离距离（>0 表示相交的深度，像素）：用于衡量重叠有多明显
export function rectPenetration(A, B) {
  const dx = B.x - A.x, dy = B.y - A.y;
  if (Math.hypot(dx, dy) > A.hl + B.hl + A.hw + B.hw + 1) return 0;
  const axes = [
    [A.fx, A.fy], [A.rx, A.ry], [B.fx, B.fy], [B.rx, B.ry]
  ];
  let depth = Infinity;
  for (const [ax, ay] of axes) {
    const proj = (r) => Math.abs((r.fx * ax + r.fy * ay)) * r.hl + Math.abs((r.rx * ax + r.ry * ay)) * r.hw;
    const sep = Math.abs(dx * ax + dy * ay) - (proj(A) + proj(B));
    if (sep >= 0) return 0;
    depth = Math.min(depth, -sep);
  }
  return depth;
}

const ELEVATED = new Set(['expressway', 'ramp']);
// 与碰撞测试同一判法：过路口时以出口路段为准。
const roadClassOf = (sim, car) => sim.net.edges[car.cross ? car.cross.toEdgeId : car.edge].roadClass;
const isElevated = (sim, car) => ELEVATED.has(roadClassOf(sim, car));

export function auditOverlap(sim, steps, dt = 0.1, onFrame) {
  const hits = new Map();
  for (let i = 0; i < steps; i++) {
    sim.step(dt);
    const cars = sim.cars;
    for (let a = 0; a < cars.length; a++) {
      const A = cars[a];
      const ra = carRect(sim.net, A);
      for (let b = a + 1; b < cars.length; b++) {
        const B = cars[b];
        const rb = carRect(sim.net, B);
        if (Math.hypot(ra.x - rb.x, ra.y - rb.y) > ra.hl + rb.hl + 2) continue;
        const depth = rectPenetration(ra, rb);
        if (depth <= 0) continue;
        // 只有高架/匝道与地面在画面上会投影到一起，不是同层车身碰撞；
        // 两辆同在高架（快速路/匝道）上的车仍按真实同层重叠统计。
        // 过路口时沿用 collision.test.js 的出口路段判法。
        const projected = isElevated(sim, A) !== isElevated(sim, B);
        const layer = projected ? 'P' : 'G';
        const key = `${layer}${A.cross ? 'X' : 'E'}${A.edge} / ${B.cross ? 'X' : 'E'}${B.edge}`;
        const rec = hits.get(key) || { layer, frames: 0, sample: null, worst: 0 };
        rec.frames++;
        if (depth > rec.worst) {
          rec.worst = depth;
          rec.worstAt = +sim.time.toFixed(1);
        }
        if (!rec.sample) {
          rec.sample = {
            t: +sim.time.toFixed(1),
            layers: [roadClassOf(sim, A), roadClassOf(sim, B)],
            a: { id: A.id, edge: A.edge, cross: !!A.cross, s: +A.s.toFixed(2), v: +A.v.toFixed(2) },
            b: { id: B.id, edge: B.edge, cross: !!B.cross, s: +B.s.toFixed(2), v: +B.v.toFixed(2) },
            d: +Math.hypot(ra.x - rb.x, ra.y - rb.y).toFixed(2)
          };
        }
        hits.set(key, rec);
      }
    }
    if (onFrame) onFrame(sim, hits);
  }
  return hits;
}

// 两个高峰做逐帧碰撞检查；中间只推进仿真，保持白天出行和地铁连续。
export function auditPeaks({ seed = 7, secondsPerPeak = 60 * 60 } = {}) {
  if (!Number.isFinite(secondsPerPeak) || secondsPerPeak <= 0 || secondsPerPeak > PEAKS[1].start - PEAKS[0].start) {
    throw new Error('每个高峰的审计时间须大于零，且不能让两个高峰窗口重叠。');
  }
  const sim = createSimulation({ random: mulberry32(seed) });
  sim.reset();
  const frames = Math.max(1, Math.round(secondsPerPeak / 0.1));
  const windows = [];
  const all = new Map();

  for (const peak of PEAKS) {
    while (sim.time < peak.start - 1 - 1e-6) sim.step(0.1);
    const hits = auditOverlap(sim, frames);
    let ground = 0;
    let projection = 0;
    for (const [key, rec] of hits) {
      if (rec.layer === 'G') ground += rec.frames;
      else projection += rec.frames;
      const merged = all.get(key) ?? { layer: rec.layer, frames: 0, worst: 0, worstAt: null, sample: null };
      merged.frames += rec.frames;
      if (rec.worst > merged.worst) {
        merged.worst = rec.worst;
        merged.worstAt = rec.worstAt;
        merged.sample = rec.sample;
      }
      all.set(key, merged);
    }
    windows.push({ peak, hits, ground, projection, end: sim.time, counts: sim.counts });
  }
  return { sim, windows, hits: all };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const seed = Number(process.argv[2] || 7);
  const secondsPerPeak = Number(process.argv[3] || 60 * 60);
  const { sim, windows, hits } = auditPeaks({ seed, secondsPerPeak });
  const rows = [...hits.entries()].sort((a, b) => b[1].frames - a[1].frames);
  const groundRows = rows.filter(([, rec]) => rec.layer === 'G');
  const projectionRows = rows.filter(([, rec]) => rec.layer === 'P');
  const framesOf = (list) => list.reduce((sum, [, rec]) => sum + rec.frames, 0);
  console.log(`车身 ${CAR_BODY_PX.toFixed(2)}×${CAR_BODY_W_PX.toFixed(2)}px（4.5m×1.8m），真实高峰抽查，每峰 ${secondsPerPeak}s，seed=${seed}`);
  for (const { peak, ground, projection, end, counts } of windows) {
    console.log(` ${peak.label}：${Math.round(secondsPerPeak)}s，到 ${Math.round(end)}s，`
      + `同层重叠帧次 ${ground}，跨层投影帧次 ${projection}，`
      + `早完成 ${counts.morningDone} / 晚完成 ${counts.eveningDone}`);
  }
  console.log('同层真实重叠：类别', groundRows.length, '总帧次', framesOf(groundRows));
  console.log('跨层投影（高架/匝道与地面，不计碰撞）：类别', projectionRows.length, '总帧次', framesOf(projectionRows));
  for (const [k, v] of [...groundRows, ...projectionRows].slice(0, 12)) {
    const tag = v.layer === 'G' ? '同层' : '投影';
    console.log(' ', tag, k, 'frames=', v.frames, '最深=', v.worst.toFixed(2) + 'px', '@', v.worstAt, JSON.stringify(v.sample));
  }
  console.log('统计', JSON.stringify(sim.counts), 'day', sim.dayIndex, 'cars', sim.cars.length);
  if (groundRows.length > 0) process.exitCode = 1;
}
