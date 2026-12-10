export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const lerp = (a, b, t) => a + (b - a) * t;

export function turnAngle(from, to) {
  // from 是驶入路口的路段，取它到达路口时的切向；直线路段的 endUx/endUy 就是 ux/uy。
  const fx = from.endUx ?? from.ux;
  const fy = from.endUy ?? from.uy;
  return Math.atan2(fx * to.uy - fy * to.ux, fx * to.ux + fy * to.uy);
}

export function turnDirection(from, to) {
  const angle = turnAngle(from, to);
  if (Math.abs(angle) > 2.62) return 'uturn';
  if (Math.abs(angle) < 0.35) return 'straight';
  return angle > 0 ? 'right' : 'left';
}

function laneMovement(from, to, node) {
  if (node.express && to.roadClass === 'ramp') return 'right';
  // 两臂节点只有一个合法去向，弯道也是道路延续而非分流。
  if (!node.signalized && node.degree === 2) return 'straight';
  return turnDirection(from, to);
}

export function requiredTurnLane(from, to, node) {
  if (!to || from.lanes === 1) return null;
  const turn = laneMovement(from, to, node);
  if (turn === 'left') return 0;
  if (turn === 'right') return from.lanes - 1;
  return null;
}

export function exitLaneFor(from, to, lane, node) {
  if (from.roadClass === 'ramp' && node.express) return to.lanes - 1;
  const turn = laneMovement(from, to, node);
  if (turn === 'left') return 0;
  if (turn === 'right') return to.lanes - 1;
  return Math.min(lane, to.lanes - 1);
}

// 可复现随机源，保留内部状态以便从存档继续。
export function mulberry32(seed) {
  let a = seed >>> 0;
  function random() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  random.getState = () => a;
  random.setState = state => { a = state >>> 0; };
  return random;
}
