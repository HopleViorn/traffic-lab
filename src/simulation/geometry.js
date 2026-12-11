import { clamp, lerp } from './utils.js';
import { LANE_CHANGE_SECONDS, M_PER_PX } from './constants.js';

// 车身中心沿同一份车道和连接线几何投影，供画面与碰撞连续性检查共用。
export function carPoint(net, car) {
  const { edges } = net;
  const half = car.length / 2;
  if (car.cross) {
    const c = car.cross;
    const bodyD = c.d - half;
    if (bodyD < 0) {
      const from = edges[c.fromEdgeId];
      return net.lanePointAt(from, from.length + bodyD, c.fromLane ?? car.lane ?? 0);
    }
    if (bodyD > c.conn.len) return net.lanePointAt(edges[c.toEdgeId], bodyD - c.conn.len, c.toLane ?? 0);
    return net.connPoint(c.conn, bodyD);
  }

  const edge = edges[car.edge];
  const s = car.s - half;
  const change = car.laneChange;
  if (!change || change.from === change.to) return net.lanePointAt(edge, s, car.lane ?? 0);

  const from = net.lanePointAt(edge, s, change.from);
  const to = net.lanePointAt(edge, s, change.to);
  const x = clamp(change.progress, 0, 1);
  const t = x * x * (3 - 2 * x);
  const slope = 6 * x * (1 - x);
  const ux = Math.cos(from.angle);
  const uy = Math.sin(from.angle);
  const lateral = (to.x - from.x) * -uy + (to.y - from.y) * ux;
  const vLong = Math.max(0.5, car.v) / M_PER_PX;
  const vLat = lateral * slope / LANE_CHANGE_SECONDS;
  // 小角度限制避免车身矩形偏转时蹭入相邻车道。
  const tilt = clamp(Math.atan(vLat / vLong), -0.08, 0.08);
  return { x: lerp(from.x, to.x, t), y: lerp(from.y, to.y, t), angle: from.angle + tilt };
}

export const trackKey = (a, b) => a < b ? `${a}:${b}` : `${b}:${a}`;
export const mixPoint = (a, b, t) => ({ x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) });

// control 原位兼容三种形态：null/undefined 为直线，{x,y} 为旧版二次控制点，
// [{x,y},{x,y}] 为新的三次贝塞尔控制点。所有方向相关的处理都以传入的 a→b 为准。
export const isCubicControl = control => Array.isArray(control) && control.length === 2;

/**
 * 把任意控制点提升成三次贝塞尔的两个控制点。
 * - 旧二次控制点与二次曲线严格等价：c1 = a + 2/3(P-a)，c2 = b + 2/3(P-b)。
 * - 没有控制点时返回三等分点（即直线）。
 */
export function cubicControls(a, b, control) {
  if (Array.isArray(control)) {
    return [
      { x: control[0].x, y: control[0].y },
      { x: control[1].x, y: control[1].y }
    ];
  }
  if (!control) return [mixPoint(a, b, 1 / 3), mixPoint(a, b, 2 / 3)];
  return [
    { x: a.x + (control.x - a.x) * 2 / 3, y: a.y + (control.y - a.y) * 2 / 3 },
    { x: b.x + (control.x - b.x) * 2 / 3, y: b.y + (control.y - b.y) * 2 / 3 }
  ];
}

// 反向只对三次控制点有意义；二次控制点与方向无关，保持原样。
export function reverseControl(control) {
  return Array.isArray(control) && control.length === 2 ? [control[1], control[0]] : control;
}

// 渲染按几何分组：必须把二次点、三次点、直线区分开，否则不同曲线会被合到一组。
export function controlKey(control) {
  if (!control) return '';
  if (Array.isArray(control)) return `c:${control.map(p => (p ? `${p.x},${p.y}` : '')).join(';')}`;
  return `q:${control.x},${control.y}`;
}

export function bezierPoint(a, b, control, t) {
  if (Array.isArray(control)) {
    const [c1, c2] = control;
    const u = 1 - t;
    const uu = u * u;
    const tt = t * t;
    return {
      x: uu * u * a.x + 3 * uu * t * c1.x + 3 * u * tt * c2.x + tt * t * b.x,
      y: uu * u * a.y + 3 * uu * t * c1.y + 3 * u * tt * c2.y + tt * t * b.y
    };
  }
  return control ? mixPoint(mixPoint(a, control, t), mixPoint(control, b, t), t) : mixPoint(a, b, t);
}

/**
 * De Casteljau 拆分：返回 [headControl, tailControl]。
 * 二次沿用原来的 mixPoint 结果，三次同时给出两段的新控制点，拼起来与原曲线完全重合。
 */
export function splitCurveControl(a, b, control, t) {
  if (control == null) return [null, null];
  if (Array.isArray(control)) {
    const [c1, c2] = control;
    const p01 = mixPoint(a, c1, t);
    const p12 = mixPoint(c1, c2, t);
    const p23 = mixPoint(c2, b, t);
    return [[p01, mixPoint(p01, p12, t)], [mixPoint(p12, p23, t), p23]];
  }
  return [mixPoint(a, control, t), mixPoint(control, b, t)];
}

// 曲线的切向只取方向，二次分支保持旧的表达式以维持既有浮点结果。
function curveTangent(a, b, control, t) {
  if (Array.isArray(control)) {
    const [c1, c2] = control;
    const u = 1 - t;
    return {
      x: 3 * u * u * (c1.x - a.x) + 6 * u * t * (c2.x - c1.x) + 3 * t * t * (b.x - c2.x),
      y: 3 * u * u * (c1.y - a.y) + 6 * u * t * (c2.y - c1.y) + 3 * t * t * (b.y - c2.y)
    };
  }
  if (!control) return { x: b.x - a.x, y: b.y - a.y };
  return mixPoint({ x: control.x - a.x, y: control.y - a.y },
    { x: b.x - control.x, y: b.y - control.y }, t);
}

// 三次曲线的两个二阶差分；采样密度按它估计，保证曲线偏差不超过约 0.1px。
function cubicBend(a, c1, c2, b) {
  return Math.max(
    Math.hypot(a.x - 2 * c1.x + c2.x, a.y - 2 * c1.y + c2.y),
    Math.hypot(c1.x - 2 * c2.x + b.x, c1.y - 2 * c2.y + b.y)
  );
}

export function createCurve(a, b, control) {
  const cubic = Array.isArray(control);
  let count;
  if (cubic) {
    count = clamp(Math.ceil(Math.sqrt(cubicBend(a, control[0], control[1], b) / 0.15)), 12, 256);
  } else {
    const bend = control ? Math.hypot(a.x - 2 * control.x + b.x, a.y - 2 * control.y + b.y) : 0;
    // 二次曲线每段的最大弦偏差为 bend / (4 * count²)。
    count = control ? clamp(Math.ceil(Math.sqrt(bend / 0.4)), 8, 256) : 1;
  }
  const points = [a];
  const lengths = [0];
  for (let i = 1; i <= count; i++) {
    const p = i === count ? b : bezierPoint(a, b, control, i / count);
    const last = points[i - 1];
    points.push(p);
    lengths.push(lengths[i - 1] + Math.hypot(p.x - last.x, p.y - last.y));
  }
  return { a, b, control, cubic, points, lengths, length: lengths.at(-1) };
}

// 同一段曲线正反两个方向必须复用完全相同的采样，避免长度和切向的浮点差异。
export function reverseCurve(curve) {
  if (!curve) return null;
  const total = curve.length;
  return {
    a: curve.b, b: curve.a, control: reverseControl(curve.control), cubic: curve.cubic,
    points: curve.points.slice().reverse(),
    lengths: curve.lengths.map(length => total - length).reverse(),
    length: total
  };
}

export function curvePointAt(curve, distance, offset = 0) {
  const { a, b, control, points, lengths, length } = curve;
  const d = clamp(distance, 0, length);
  let i = 0;
  let j = points.length - 1;
  while (j - i > 1) {
    const mid = (i + j) >> 1;
    if (lengths[mid] <= d) i = mid;
    else j = mid;
  }
  const span = lengths[j] - lengths[i];
  const t = (i + (span > 0 ? (d - lengths[i]) / span : 0)) / (points.length - 1);
  const p = bezierPoint(a, b, control, t);
  const tangent = curveTangent(a, b, control, t);
  const norm = Math.hypot(tangent.x, tangent.y) || 1;
  const ux = tangent.x / norm, uy = tangent.y / norm;
  return { x: p.x - uy * offset, y: p.y + ux * offset, ux, uy, angle: Math.atan2(uy, ux) };
}

export function closestCurveParameter(curve, point) {
  const { a, b, control, points } = curve;
  const count = points.length - 1;
  let best = Infinity;
  let seed = 0;
  const distanceSquared = p => (point.x - p.x) ** 2 + (point.y - p.y) ** 2;
  for (let i = 0; i < count; i++) {
    const u = points[i], v = points[i + 1];
    const dx = v.x - u.x, dy = v.y - u.y;
    const s = clamp(((point.x - u.x) * dx + (point.y - u.y) * dy) / (dx * dx + dy * dy || 1), 0, 1);
    const dist = distanceSquared(mixPoint(u, v, s));
    if (dist < best) { best = dist; seed = (i + s) / count; }
  }
  if (!control) return seed;

  let lo = Math.max(0, seed - 1 / count), hi = Math.min(1, seed + 1 / count);
  const at = t => distanceSquared(bezierPoint(a, b, control, t));
  for (let i = 0; i < 48; i++) {
    const l = lerp(lo, hi, 1 / 3), r = lerp(lo, hi, 2 / 3);
    if (at(l) < at(r)) hi = r;
    else lo = l;
  }
  const t = (lo + hi) / 2;
  return at(0) <= at(t) ? 0 : at(1) <= at(t) ? 1 : t;
}

// 求 c0 + c1·t + c2·t² = 0 在 [0,1] 内的实根。用数值稳定的配方避免大系数失精。
function quadraticRoots(c0, c1, c2) {
  if (Math.abs(c2) < 1e-12) {
    return Math.abs(c1) < 1e-12 ? [] : [-c0 / c1].filter(t => t >= 0 && t <= 1);
  }
  const disc = c1 * c1 - 4 * c2 * c0;
  if (disc < 0) return [];
  const sqrt = Math.sqrt(disc);
  const q = -0.5 * (c1 + (c1 >= 0 ? sqrt : -sqrt));
  const roots = q === 0 ? [-c1 / (2 * c2)] : [q / c2, c0 / q];
  return roots.filter(t => Number.isFinite(t) && t >= 0 && t <= 1);
}

const cubicDerivative = (a, control, b, t) => {
  const [c1, c2] = control;
  const u = 1 - t;
  return {
    x: 3 * u * u * (c1.x - a.x) + 6 * u * t * (c2.x - c1.x) + 3 * t * t * (b.x - c2.x),
    y: 3 * u * u * (c1.y - a.y) + 6 * u * t * (c2.y - c1.y) + 3 * t * t * (b.y - c2.y)
  };
};

// 导数各分量都是 t 的二次式。纯共线反折的 cusp 可能恰好落在两个采样点之间，
// 只靠均匀采样会漏掉，因此显式求分量零点并检查真实速度。
function cubicCusps(a, control, b) {
  const [c1, c2] = control;
  const coefficient = (p0, p1, p2, p3) => [p1 - p0, 2 * (p2 - 2 * p1 + p0), p3 - 3 * p2 + 3 * p1 - p0];
  const roots = new Set([
    ...quadraticRoots(...coefficient(a.x, c1.x, c2.x, b.x)),
    ...quadraticRoots(...coefficient(a.y, c1.y, c2.y, b.y))
  ]);
  for (const t of roots) {
    const d = cubicDerivative(a, control, b, t);
    if (Math.hypot(d.x, d.y) < 1e-4) return true;
  }
  return false;
}

// 用解析曲率估计三次曲线的最小曲率半径；速度过小说明内部出现 cusp。
function cubicMinimumRadius(a, control, b) {
  if (cubicCusps(a, control, b)) return 0;
  const [c1, c2] = control;
  let min = Infinity;
  const samples = 96;
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    const u = 1 - t;
    const d1x = 3 * u * u * (c1.x - a.x) + 6 * u * t * (c2.x - c1.x) + 3 * t * t * (b.x - c2.x);
    const d1y = 3 * u * u * (c1.y - a.y) + 6 * u * t * (c2.y - c1.y) + 3 * t * t * (b.y - c2.y);
    const d2x = 6 * u * (c2.x - 2 * c1.x + a.x) + 6 * t * (b.x - 2 * c2.x + c1.x);
    const d2y = 6 * u * (c2.y - 2 * c1.y + a.y) + 6 * t * (b.y - 2 * c2.y + c1.y);
    const speed = Math.hypot(d1x, d1y);
    if (speed < 1e-5) return 0;
    const cross = Math.abs(d1x * d2y - d1y * d2x);
    if (cross < 1e-9) continue;
    const radius = speed ** 3 / cross;
    if (radius < min) min = radius;
  }
  return min;
}

// 单段三次曲线自交（回折成圈）会污染运行形状，用采样非相邻边的严格相交判定。
export function cubicSelfIntersects(a, b, control) {
  if (!Array.isArray(control)) return false;
  const samples = 64;
  const points = [a];
  for (let i = 1; i < samples; i++) points.push(bezierPoint(a, b, control, i / samples));
  points.push(b);
  const side = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const between = (v, p, q, eps = 1e-9) => v >= Math.min(p, q) - eps && v <= Math.max(p, q) + eps;
  const onSegment = (p, q, r) => between(r.x, p.x, q.x) && between(r.y, p.y, q.y);
  // points 有 samples+1 个点、samples 条边，两层循环都要覆盖最后一条边。
  for (let i = 0; i < samples; i++) {
    const p = points[i];
    const q = points[i + 1];
    for (let j = i + 2; j < samples; j++) {
      const r = points[j];
      const s = points[j + 1];
      const s1 = side(p, q, r);
      const s2 = side(p, q, s);
      const s3 = side(r, s, p);
      const s4 = side(r, s, q);
      if (((s1 > 1e-9 && s2 < -1e-9) || (s1 < -1e-9 && s2 > 1e-9))
        && ((s3 > 1e-9 && s4 < -1e-9) || (s3 < -1e-9 && s4 > 1e-9))) return true;
      // 端点落在另一段内部也视为自交；共线回折由 cusp 判定处理。
      if (Math.abs(s1) <= 1e-9 && onSegment(p, q, r)) return true;
      if (Math.abs(s2) <= 1e-9 && onSegment(p, q, s)) return true;
      if (Math.abs(s3) <= 1e-9 && onSegment(r, s, p)) return true;
      if (Math.abs(s4) <= 1e-9 && onSegment(r, s, q)) return true;
    }
  }
  return false;
}

export function minimumCurveRadius(a, b, control) {
  if (!control) return Infinity;
  if (Array.isArray(control)) return cubicMinimumRadius(a, control, b);
  const ux = control.x - a.x, uy = control.y - a.y;
  const vx = b.x - 2 * control.x + a.x, vy = b.y - 2 * control.y + a.y;
  const squared = vx * vx + vy * vy;
  const t = squared ? clamp(-(ux * vx + uy * vy) / squared, 0, 1) : 0;
  const norm = Math.hypot(ux + t * vx, uy + t * vy);
  if (norm < 1e-7) return 0;
  const cross = Math.abs(ux * vy - uy * vx);
  return cross > 0 ? 2 * norm ** 3 / cross : Infinity;
}
