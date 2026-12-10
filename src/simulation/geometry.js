import { clamp, lerp } from './utils.js';

export const trackKey = (a, b) => a < b ? `${a}:${b}` : `${b}:${a}`;
export const mixPoint = (a, b, t) => ({ x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) });

export function bezierPoint(a, b, control, t) {
  return control ? mixPoint(mixPoint(a, control, t), mixPoint(control, b, t), t) : mixPoint(a, b, t);
}

export function createCurve(a, b, control) {
  const bend = control ? Math.hypot(a.x - 2 * control.x + b.x, a.y - 2 * control.y + b.y) : 0;
  // 二次曲线每段的最大弦偏差为 bend / (4 * count²)。
  const count = control ? clamp(Math.ceil(Math.sqrt(bend / 0.4)), 8, 256) : 1;
  const points = [a];
  const lengths = [0];
  for (let i = 1; i <= count; i++) {
    const p = i === count ? b : bezierPoint(a, b, control, i / count);
    const last = points[i - 1];
    points.push(p);
    lengths.push(lengths[i - 1] + Math.hypot(p.x - last.x, p.y - last.y));
  }
  return { a, b, control, points, lengths, length: lengths.at(-1) };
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
  const tangent = control ? mixPoint({ x: control.x - a.x, y: control.y - a.y },
    { x: b.x - control.x, y: b.y - control.y }, t) : { x: b.x - a.x, y: b.y - a.y };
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

export function minimumCurveRadius(a, b, control) {
  if (!control) return Infinity;
  const ux = control.x - a.x, uy = control.y - a.y;
  const vx = b.x - 2 * control.x + a.x, vy = b.y - 2 * control.y + a.y;
  const squared = vx * vx + vy * vy;
  const t = squared ? clamp(-(ux * vx + uy * vy) / squared, 0, 1) : 0;
  const norm = Math.hypot(ux + t * vx, uy + t * vy);
  if (norm < 1e-7) return 0;
  const cross = Math.abs(ux * vy - uy * vx);
  return cross > 0 ? 2 * norm ** 3 / cross : Infinity;
}
