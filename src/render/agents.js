// agent / 车辆在世界坐标里的位置。scene、paths、controls 共用，避免三处各算一遍。
import { M_PER_PX, LANE_CHANGE_SECONDS } from '../simulation/constants.js';
import { clamp, lerp } from '../simulation/utils.js';

// 偏角上限（弧度）。刻意取小值：车身矩形一转，横向占位就变大，
// 相邻车道中心只隔 5.65px（主干路），偏角大了世界坐标里就可能擦到邻车。
const MAX_LANE_TILT = 0.08;

const smoothstep = (t) => {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
};
const smoothstepSlope = (t) => {
  const x = clamp(t, 0, 1);
  return 6 * x * (1 - x);
};

export function homeAnchor(n) {
  return { x: n.x - n.bx - 11, y: n.y - n.by - 11 };
}

export function workAnchor(n) {
  return { x: n.x + n.bx + 11, y: n.y + n.by + 11 };
}

export function personAnchor(p, nodes) {
  return p.state === 'at_work' ? workAnchor(nodes[p.work]) : homeAnchor(nodes[p.home]);
}

// 在家 / 在公司时，人散落在锚点周围的小圈上（画和点选都用它）
export function idleSpot(p, nodes) {
  const a = personAnchor(p, nodes);
  const angle = (p.id * 2.399) % (Math.PI * 2);
  const radius = 8 + (p.id % 3) * 2.5;
  return { x: a.x + Math.cos(angle) * radius, y: a.y + Math.sin(angle) * radius };
}

// 车身中心点：s 是前保险杠位置，所以往后退半个车长取点。
// 在路口内时沿连接线取点，出路口后由 toEdge 的 s=0 接上，位置天然连续。
// 车道号一路带上：路段上用 car.lane，过路口时用 cross.fromLane / cross.toLane，
// 换道过程中在两条车道中心之间按 smoothstep 横向插值。
// 纯函数：只读 car / net，不缓存任何观测状态，碰撞审计和画面永远一致。
export function carPoint(net, car) {
  const edges = net.edges;
  const half = car.length / 2;

  if (car.cross) {
    const c = car.cross;
    const bodyD = c.d - half;
    if (bodyD < 0) {
      // 车身中心还在进入段上
      const from = edges[c.fromEdgeId];
      return net.lanePointAt(from, from.length + bodyD, c.fromLane ?? car.lane ?? 0);
    }
    if (bodyD > c.conn.len) {
      // 车身中心已经越过出口停止线
      return net.lanePointAt(edges[c.toEdgeId], bodyD - c.conn.len, c.toLane ?? 0);
    }
    return net.connPoint(c.conn, bodyD);
  }

  const edge = edges[car.edge];
  const s = car.s - half;
  const change = car.laneChange;
  if (!change || change.from === change.to) {
    return net.lanePointAt(edge, s, car.lane ?? 0);
  }

  // 换道：两条车道平行，同一 s 上的两点做插值就是纯横向移动。
  const from = net.lanePointAt(edge, s, change.from);
  const to = net.lanePointAt(edge, s, change.to);
  const t = smoothstep(change.progress);
  const ux = Math.cos(from.angle);
  const uy = Math.sin(from.angle);
  // 右法线 (-uy, ux) 上的有符号横移量（像素）：正值 = 往外侧车道靠
  const lateral = (to.x - from.x) * -uy + (to.y - from.y) * ux;

  return {
    x: lerp(from.x, to.x, t),
    y: lerp(from.y, to.y, t),
    angle: from.angle + laneChangeTilt(car, change, lateral)
  };
}

// 换道时车头跟着横移方向偏一点：偏角 = atan(横向速度 / 纵向速度)。
// 横向速度由 progress 的斜率给出，纵向速度取 car.v，两者都是当前状态里的量。
function laneChangeTilt(car, change, lateralPx) {
  const vLong = Math.max(0.5, car.v) / M_PER_PX;                       // 像素/秒
  const vLat = lateralPx * smoothstepSlope(change.progress) / LANE_CHANGE_SECONDS;
  return clamp(Math.atan(vLat / vLong), -MAX_LANE_TILT, MAX_LANE_TILT);
}

export function trainPoint(net, train) {
  const p = net.metro.pointAt(train.lineId, train.pos);
  return { x: p.x, y: p.y, angle: p.angle + (train.dir < 0 ? Math.PI : 0) };
}

export function personPoint(sim, p) {
  const net = sim.net;
  if (p.state === 'driving' && p.carId) {
    const car = sim.cars.find(c => c.id === p.carId);
    if (car) return carPoint(net, car);
  }
  if (p.state === 'on_train') {
    const train = sim.trains.find(t => t.id === p.trainId);
    if (train) return trainPoint(net, train);
  }
  if (p.state === 'waiting') {
    const station = net.metro.stationById.get(p.originStation);
    if (station) return station;
  }
  if (p.state === 'at_work' || p.state === 'home' || p.state === 'done') {
    return personAnchor(p, net.nodes);
  }
  return { x: p.x, y: p.y };
}
