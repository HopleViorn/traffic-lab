// 车身重叠审计：跑一整天，逐帧检查任意两辆车的车身（按画面上 9×5px 的矩形）是否真的相交。
// 用法：node tools/overlap-audit.js [seed] [seconds]
import { createSimulation } from '../src/simulation/simulation.js';
import { carPoint } from '../src/render/agents.js';
import { mulberry32 } from '../src/simulation/utils.js';
import { CAR_BODY_PX, CAR_BODY_W_PX, DAY_LENGTH, M_PER_PX } from '../src/simulation/constants.js';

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
        const key = `${A.cross ? 'X' : 'E'}${A.edge} / ${B.cross ? 'X' : 'E'}${B.edge}`;
        const rec = hits.get(key) || { frames: 0, sample: null, worst: 0 };
        rec.frames++;
        if (depth > rec.worst) {
          rec.worst = depth;
          rec.worstAt = +sim.time.toFixed(1);
        }
        if (!rec.sample) {
          rec.sample = {
            t: +sim.time.toFixed(1),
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

if (import.meta.url === `file://${process.argv[1]}`) {
  const seed = Number(process.argv[2] || 7);
  const seconds = Number(process.argv[3] || DAY_LENGTH);
  const sim = createSimulation({ random: mulberry32(seed) });
  sim.reset();
  const hits = auditOverlap(sim, Math.round(seconds / 0.1));
  const rows = [...hits.entries()].sort((a, b) => b[1].frames - a[1].frames);
  console.log(`车身 ${CAR_BODY_PX}×${CAR_BODY_W_PX}px，审计 ${seconds}s，seed=${seed}`);
  console.log('重叠类别数', rows.length, '总帧次', rows.reduce((s, r) => s + r[1].frames, 0));
  for (const [k, v] of rows.slice(0, 12)) {
    console.log(' ', k, 'frames=', v.frames, '最深重叠=', v.worst.toFixed(2) + 'px', '@', v.worstAt, JSON.stringify(v.sample));
  }
  console.log('统计', JSON.stringify(sim.counts), 'day', sim.dayIndex, 'cars', sim.cars.length);
}
