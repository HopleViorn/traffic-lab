import {
  CROSSWALK_W, CURB_PAD, M_PER_PX, ROAD_SPEC, WALK_SPEED, isGroundRoadClass
} from './constants.js';
import { createCurve, curvePointAt } from './geometry.js';

const EPS = 1e-6;
const PARALLEL_EPS = 1e-4;
// 人行道中线相对路缘再外扩一点，让行人站在车行道外侧
const WALK_INSET = 1.6;
// 曲线人行道/车行带按固定长度采样，既贴合曲率，也保证检查用矩形足够细。
const CURVE_STEP_PX = 6;

const finitePoint = p => (p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: p.x, y: p.y } : null);
// 地面道路的实际车行道半宽：按这条路自己的车道数收窄，与 network.js 的 addRoad 一致。
// 编辑器只按等级建路，但存档可能带少于默认值的 lanes，步行几何必须同步。
function roadHalfWidth(road) {
  const spec = ROAD_SPEC[road.roadClass] ?? ROAD_SPEC.local;
  const lanes = Math.max(1, Math.min(spec.lanes, Math.round(road.lanes ?? spec.lanes) || 1));
  return lanes * spec.laneWidth;
}
const controlOf = road => {
  const control = road?.control;
  if (Array.isArray(control)) {
    const a = finitePoint(control[0]);
    const b = finitePoint(control[1]);
    return a && b ? [a, b] : null;
  }
  return finitePoint(control);
};

function curveOf(a, b, road) {
  const control = controlOf(road);
  return control ? createCurve({ x: a.x, y: a.y }, { x: b.x, y: b.y }, control) : null;
}

function curveRects(curve, halfWidth, roadId) {
  const rects = [];
  if (!curve) return rects;
  const count = Math.max(1, Math.ceil(curve.length / CURVE_STEP_PX));
  let previous = curve.points[0];
  for (let i = 1; i <= count; i++) {
    const point = curvePointAt(curve, curve.length * (i / count));
    const dx = point.x - previous.x;
    const dy = point.y - previous.y;
    const length = Math.hypot(dx, dy);
    if (length > EPS) {
      const ux = dx / length;
      const uy = dy / length;
      rects.push({
        center: previous, ux, uy, left: { x: -uy, y: ux },
        halfWidth, length, roadId
      });
    }
    previous = point;
  }
  return rects;
}

const polylineLength = points => {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return total;
};

// 兼容旧导出：地面等级判断的真源在 constants.js 的 isGroundRoadClass。
export const isGroundArm = (roadClass) => isGroundRoadClass(roadClass);

// 出口编号 A…Z、AA、AB…，任意路臂数都不重名。
function exitLabel(index) {
  let n = index;
  let label = '';
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return label;
}

function project(point, center, ux, uy) {
  return (point.x - center.x) * ux + (point.y - center.y) * uy;
}

// 两条直线 p + t·d 的交点；平行时返回 null。
function lineCross(p1, d1, p2, d2) {
  const den = d1.x * d2.y - d1.y * d2.x;
  if (Math.abs(den) < PARALLEL_EPS) return null;
  const t = ((p2.x - p1.x) * d2.y - (p2.y - p1.y) * d2.x) / den;
  return { x: p1.x + d1.x * t, y: p1.y + d1.y * t };
}

function addPoint(a, b, k) {
  return { x: a.x + b.x * k, y: a.y + b.y * k };
}

// 线段是否真正穿过某条路臂的矩形（近端到 halfWidth + 路缘）。只擦到路缘不算。
function segmentHitsArm(p, q, center, arm) {
  const local = (pt) => {
    const dx = pt.x - center.x;
    const dy = pt.y - center.y;
    return {
      along: dx * arm.ux + dy * arm.uy,
      side: dx * arm.left.x + dy * arm.left.y
    };
  };
  const a = local(p);
  const b = local(q);
  const limit = arm.halfWidth + CURB_PAD - 0.05;
  const slabs = [
    [a.along, b.along - a.along, 0, arm.length],
    [a.side, b.side - a.side, -limit, limit]
  ];
  let t0 = 0;
  let t1 = 1;
  for (const [origin, delta, min, max] of slabs) {
    if (Math.abs(delta) < 1e-9) {
      if (origin < min || origin > max) return false;
      continue;
    }
    let u0 = (min - origin) / delta;
    let u1 = (max - origin) / delta;
    if (u0 > u1) [u0, u1] = [u1, u0];
    t0 = Math.max(t0, u0);
    t1 = Math.min(t1, u1);
    if (t0 > t1) return false;
  }
  return t1 - t0 > 1e-6;
}

function segmentHitsRects(p, q, rects, excludeRoadId = null) {
  return rects.some(rect =>
    rect.roadId !== excludeRoadId && segmentHitsArm(p, q, rect.center, rect));
}

function normalizeArm(arm) {
  const ux = arm.ux;
  const uy = arm.uy;
  return {
    ...arm,
    ux, uy,
    left: { x: -uy, y: ux },
    right: { x: uy, y: -ux },
    angle: Math.atan2(uy, ux)
  };
}

/**
 * 一个路口的人行道几何：每条地面路臂在停止线外侧有两个行人端点（两侧各一），
 * 相邻路臂的端点沿街角折线相连，同一条路臂的两个端点用横穿边相连。
 * 路臂按角度排序，因此任意臂数（1/2/3/4/5/6…）都能得到闭合的街角环。
 * 返回的坐标同时供步行图、渲染和编辑器预览使用。
 */
export function junctionLayout(center, rawArms, { signalized = false, armRects = null } = {}) {
  const arms = rawArms
    .filter(a => Number.isFinite(a.ux) && Number.isFinite(a.uy) && (a.ux || a.uy))
    .map(normalizeArm)
    .sort((a, b) => a.angle - b.angle);

  const layout = { center, arms, corners: [], crosswalks: [], exits: [] };
  const count = arms.length;
  const rects = armRects || arms.flatMap(arm => (arm.curve
    ? curveRects(arm.curve, arm.halfWidth, arm.roadId)
    : [{
      center,
      ux: arm.ux, uy: arm.uy, left: arm.left,
      halfWidth: arm.halfWidth,
      length: Number.isFinite(arm.length) ? arm.length : Infinity,
      roadId: arm.roadId
    }]));
  if (!count) return layout;

  const oblique = arms.some(a => Math.abs(a.ux) > EPS && Math.abs(a.uy) > EPS);
  const maxHalf = Math.max(...arms.map(a => a.halfWidth));
  const horizontal = arms.filter(a => Math.abs(a.uy) <= EPS);
  const vertical = arms.filter(a => Math.abs(a.ux) <= EPS);
  // 与 finalizeGeometry 的箱体一致：横臂的 reach 由纵向道路半宽决定，纵臂相反；
  // 没有垂直/水平路臂时，路口箱体在该方向长度为 0。
  const horizontalHalf = horizontal.length ? Math.max(...horizontal.map(a => a.halfWidth)) : 0;
  const verticalHalf = vertical.length ? Math.max(...vertical.map(a => a.halfWidth)) : 0;

  for (const arm of arms) {
    const horizontalArm = Math.abs(arm.uy) <= EPS;
    // 横穿带中心尽量靠近停止线：停止线 - 间隙 - 半个斑马线宽
    arm.reach = oblique ? maxHalf : horizontalArm ? verticalHalf : horizontalHalf;
    arm.base = arm.reach + CURB_PAD + CROSSWALK_W / 2;
    arm.off = arm.halfWidth + CURB_PAD + WALK_INSET;
    arm.dir = { x: arm.ux, y: arm.uy };
    // 街角/过街点不能因为极窄分叉被推到很远：离路口中心最多约 60m，
    // 超过这个距离就按“夹角里没有可站立街角”隔断，横穿边留在停止线附近。
    arm.stubLimit = Math.min(
      Number.isFinite(arm.length) && arm.length > 0 ? arm.length * 0.5 : Infinity,
      60 / M_PER_PX
    );
  }

  // 斜向路口是圆形铺装：近端所有人行道统一按最宽半宽外扩，避免街角落进圆盘里。
  // 纵向人行道连接到相邻路口各自的偏移，线段自然完成宽度过渡。
  if (oblique) {
    const common = maxHalf + CURB_PAD + WALK_INSET;
    for (const arm of arms) arm.off = common;
  }

  // 相邻两臂之间：臂 A 左侧人行道线与臂 B 右侧人行道线的交点就是街角。
  const hasCorners = count > 1;
  for (let i = 0; hasCorners && i < count; i++) {
    const a = arms[i];
    const b = arms[(i + 1) % count];
    const p1 = addPoint(center, a.left, a.off);
    const p2 = addPoint(center, b.right, b.off);
    const raw = lineCross(p1, a.dir, p2, b.dir);
    let point = raw;
    let projA = raw ? project(raw, center, a.ux, a.uy) : 0;
    let projB = raw ? project(raw, center, b.ux, b.uy) : 0;
    const fits = raw
      && projA <= a.stubLimit + 1e-6
      && projB <= b.stubLimit + 1e-6
      && Math.hypot(point.x - center.x, point.y - center.y) <= Math.max(a.stubLimit, b.stubLimit);
    let broken = false;

    if (!fits) {
      const dot = a.ux * b.ux + a.uy * b.uy;
      if (dot < -0.9) {
        // 接近反向、宽度又不同时，两条人行道线几乎平行，直接求交会发散到很远。
        // 用路口侧缘上的有界折点接合：两侧各自沿自己的人行道线外扩到这里。
        const off = Math.max(a.off, b.off);
        point = addPoint(center, a.left, off);
        projA = project(point, center, a.ux, a.uy);
        projB = project(point, center, b.ux, b.uy);
      } else {
        // 同向重叠或路臂太短，夹角里没有可站立的街角：明确隔断。
        broken = true;
        point ??= addPoint(center, a.left, Math.max(a.off, b.off));
        projA = project(point, center, a.ux, a.uy);
        projB = project(point, center, b.ux, b.uy);
      }
    }
    layout.corners.push({
      x: point.x,
      y: point.y,
      armA: i,
      armB: (i + 1) % count,
      walkable: a.walkable || b.walkable,
      broken,
      projA,
      projB
    });
  }

  // 每条臂的两个行人端点取在两侧街角都不再更靠近路口的位置：
  // 夹角很小时街角会外移，端点也跟着外移，避免横穿边压到相邻路臂。
  for (let i = 0; i < count; i++) {
    const arm = arms[i];
    let dist = arm.base;
    if (hasCorners) {
      const prev = layout.corners[(i - 1 + count) % count];
      const next = layout.corners[i];
      if (!prev.broken) dist = Math.max(dist, prev.projB);
      if (!next.broken) dist = Math.max(dist, next.projA);
    }
    arm.stubDist = Math.min(dist, arm.stubLimit);
    if (!Number.isFinite(arm.stubDist) || arm.stubDist < arm.base) arm.stubDist = arm.base;
    if (arm.curve) {
      // 弯曲路臂的端点落在偏移曲线上，横穿边按该处的切向摆放。
      const at = curvePointAt(arm.curve, arm.stubDist, 0);
      const left = curvePointAt(arm.curve, arm.stubDist, arm.off);
      const right = curvePointAt(arm.curve, arm.stubDist, -arm.off);
      arm.stubUx = at.ux;
      arm.stubUy = at.uy;
      arm.stubLeft = { x: left.x, y: left.y };
      arm.stubRight = { x: right.x, y: right.y };
    } else {
      const mid = addPoint(center, arm.dir, arm.stubDist);
      arm.stubUx = arm.ux;
      arm.stubUy = arm.uy;
      arm.stubLeft = addPoint(mid, arm.left, arm.off);
      arm.stubRight = addPoint(mid, arm.right, arm.off);
    }
  }

  for (let i = 0; i < count; i++) {
    const arm = arms[i];
    // 横穿边整段都不能落进相邻路臂的车行带；夹角极小时明确隔断。
    const blocked = count <= 1 ||
      segmentHitsRects(arm.stubLeft, arm.stubRight, rects, arm.roadId);
    layout.crosswalks.push({
      arm: i,
      a: arm.stubLeft,
      b: arm.stubRight,
      ux: arm.stubUx,
      uy: arm.stubUy,
      nx: -arm.stubUy,
      ny: arm.stubUx,
      off: arm.off,
      halfWidth: arm.halfWidth,
      signalized: !!signalized,
      walkable: arm.walkable,
      blocked
    });
  }

  for (let i = 0; i < layout.corners.length; i++) {
    const corner = layout.corners[i];
    // 街角两段折线也不能横切同路口的其它车行带。
    const a = arms[corner.armA];
    const b = arms[corner.armB];
    const cuts = segmentHitsRects(corner, a.stubLeft, rects)
      || segmentHitsRects(corner, b.stubRight, rects);
    if (cuts) corner.broken = true;
  }

  for (const corner of layout.corners) {
    if (corner.broken || !corner.walkable) continue;
    layout.exits.push({
      x: corner.x,
      y: corner.y,
      angle: Math.atan2(corner.y - center.y, corner.x - center.x),
      corner
    });
  }

  if (count === 1) {
    // 死胡同：在路臂背后（铺装端头之外）用 U 形绕行连接两侧，唯一出口放在端头外缘。
    const arm = arms[0];
    const back = Math.max(arm.halfWidth + CURB_PAD, 6);
    const tip = addPoint(center, arm.dir, -back);
    const left = addPoint(tip, arm.left, arm.off);
    const right = addPoint(tip, arm.right, arm.off);
    const blocked = [
      [arm.stubLeft, left],
      [left, tip],
      [tip, right],
      [right, arm.stubRight]
    ].some(([a, b]) => segmentHitsRects(a, b, rects));
    layout.deadEnd = { back, tip, left, right, blocked };
    if (arm.walkable && !blocked) {
      layout.exits.push({
        x: tip.x,
        y: tip.y,
        angle: Math.atan2(arm.uy, arm.ux),
        corner: null
      });
    }
  }
  return layout;
}

export function groundArmsFromRoads(nodes, roads, nodeId) {
  const node = nodes instanceof Map ? nodes.get(nodeId) : nodes.find(n => n.id === nodeId);
  if (!node) return [];
  const byId = nodes instanceof Map ? nodes : new Map(nodes.map(n => [n.id, n]));
  const arms = [];
  for (const road of roads) {
    if (!isGroundRoadClass(road.roadClass)) continue;
    if (road.from !== nodeId && road.to !== nodeId) continue;
    const other = byId.get(road.from === nodeId ? road.to : road.from);
    if (!other) continue;
    const dx = other.x - node.x;
    const dy = other.y - node.y;
    const straight = Math.hypot(dx, dy);
    if (straight < EPS) continue;
    const curve = curveOf(node, other, road);
    const length = curve ? curve.length : straight;
    const at = curve ? curvePointAt(curve, 0) : { ux: dx / straight, uy: dy / straight };
    arms.push({
      roadId: road.id,
      walkable: !!road.walkable,
      halfWidth: roadHalfWidth(road),
      ux: at.ux,
      uy: at.uy,
      length,
      curve
    });
  }
  return arms;
}

// 草稿/运行图共用的车行带矩形：每条地面道路在两端各有一个近端矩形。
export function buildArmRects(nodes, roads) {
  const byId = nodes instanceof Map ? nodes : new Map(nodes.map(n => [n.id, n]));
  const rects = [];
  for (const road of roads) {
    if (!isGroundRoadClass(road.roadClass)) continue;
    const a = byId.get(road.from);
    const b = byId.get(road.to);
    if (!a || !b) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const length = Math.hypot(dx, dy);
    if (length < EPS) continue;
    const ux = dx / length;
    const uy = dy / length;
    const halfWidth = roadHalfWidth(road);
    const curve = curveOf(a, b, road);
    if (curve) {
      rects.push(...curveRects(curve, halfWidth, road.id));
      continue;
    }
    rects.push({
      center: a, ux, uy, left: { x: -uy, y: ux },
      halfWidth, length, roadId: road.id
    });
    rects.push({
      center: b, ux: -ux, uy: -uy, left: { x: uy, y: -ux },
      halfWidth, length, roadId: road.id
    });
  }
  return rects;
}

// 编辑器草稿：只算车站所在路口的出口，不构建整个步行图。
export function draftStationExits(nodes, roads, station, armRects = buildArmRects(nodes, roads)) {
  const node = nodes instanceof Map ? nodes.get(station.nodeId) : nodes.find(n => n.id === station.nodeId);
  if (!node) return [];
  const arms = groundArmsFromRoads(nodes, roads, station.nodeId);
  if (!arms.length) return [];
  return junctionLayout(node, arms, { signalized: !!node.signalized, armRects }).exits;
}

export function draftStationExitsForStations(nodes, roads, stations) {
  const rects = buildArmRects(nodes, roads);
  return new Map(stations.map(station => [
    station.id,
    draftStationExits(nodes, roads, station, rects)
  ]));
}

class MinHeap {
  constructor() { this.items = []; }
  get size() { return this.items.length; }
  push(item) {
    const a = this.items;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].cost < a[i].cost || (a[p].cost === a[i].cost && a[p].id <= a[i].id)) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.items;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let best = i;
        if (l < a.length && (a[l].cost < a[best].cost ||
          (a[l].cost === a[best].cost && a[l].id < a[best].id))) best = l;
        if (r < a.length && (a[r].cost < a[best].cost ||
          (a[r].cost === a[best].cost && a[r].id < a[best].id))) best = r;
        if (best === i) break;
        [a[best], a[i]] = [a[i], a[best]];
        i = best;
      }
    }
    return top;
  }
}

/**
 * 显式人行道有向图：
 * - 每条可步行地面道路的两侧各是一条独立人行道，每条人行道有两个方向弧；
 * - 每个路口的街角环由横穿边和街角边组成，所有边都双向；
 * - 快速路与匝道不参与人行道几何。
 */
export function createWalkNetwork(net) {
  const { nodes, edges, edgeMap, outgoing } = net;
  const walkNodes = [];
  const arcs = [];
  const outgoingArcs = new Map();
  const ports = new Map();          // `${edgeId}:L` / `${edgeId}:R` → walk node id
  const nodePorts = new Map(nodes.map(n => [n.id, []]));
  const junctions = new Map();
  const roadSides = [];
  const crosswalks = [];
  const corners = [];
  const exits = [];
  const exitsByStation = new Map();
  let nextExitId = 0;

  // 所有地面路臂的矩形，供纵向人行道做整段检查（防止窄角处压到相邻车道）。
  const armRects = [];
  for (const node of nodes) {
    if (node.express) continue;
    for (const e of outgoing.get(node.id) || []) {
      if (!isGroundRoadClass(e.roadClass)) continue;
      if (e.curve) {
        armRects.push(...curveRects(e.curve, e.halfWidth, e.roadId));
        continue;
      }
      armRects.push({
        center: node,
        ux: e.ux, uy: e.uy,
        left: { x: -e.uy, y: e.ux },
        halfWidth: e.halfWidth,
        length: e.lenPx,
        roadId: e.roadId
      });
    }
  }
  const hitsAnyArm = (a, b) => armRects.some(arm => segmentHitsArm(a, b, arm.center, arm));

  const addWalkNode = (x, y, kind, extra = {}) => {
    const id = walkNodes.length;
    walkNodes.push({ id, x, y, kind, ...extra });
    outgoingArcs.set(id, []);
    return id;
  };

  const addArc = (from, to, kind, extra = {}) => {
    if (from === to) return;
    const a = walkNodes[from];
    const b = walkNodes[to];
    // 弯曲人行道带一串采样点；直线仍按两端点计算，保持原有长度。
    const length = extra.points ? polylineLength(extra.points) : Math.hypot(a.x - b.x, a.y - b.y);
    // 几何上重合的两个行人节点仍然保留零长弧，避免街角环被切断。
    const arc = { id: arcs.length, from, to, kind, length, ...extra };
    arcs.push(arc);
    outgoingArcs.get(from).push(arc);
  };

  const link = (from, to, kind, extra) => {
    addArc(from, to, kind, extra);
    const reverse = extra ? { ...extra } : extra;
    if (reverse?.points) reverse.points = reverse.points.slice().reverse();
    addArc(to, from, kind, reverse);
  };

  const portKey = (edgeId, side) => `${edgeId}:${side}`;

  // ---------- 路人行道节点 + 街角环 ----------
  for (const node of nodes) {
    if (node.express) continue;
    const arms = (outgoing.get(node.id) || [])
      .filter(e => isGroundRoadClass(e.roadClass))
      .map(e => ({
        edgeId: e.id,
        roadId: e.roadId,
        roadClass: e.roadClass,
        walkable: !!e.walkable,
        halfWidth: e.halfWidth,
        ux: e.ux,
        uy: e.uy,
        length: e.lenPx,
        curve: e.curve
      }));
    if (!arms.length) {
      junctions.set(node.id, junctionLayout(node, [], { signalized: !!node.signalized, armRects }));
      continue;
    }
    const layout = junctionLayout(node, arms, { signalized: !!node.signalized, armRects });
    junctions.set(node.id, layout);

    for (let i = 0; i < layout.arms.length; i++) {
      const arm = layout.arms[i];
      const left = addWalkNode(arm.stubLeft.x, arm.stubLeft.y, 'stub', { nodeId: node.id, side: 'L', arm: i });
      const right = addWalkNode(arm.stubRight.x, arm.stubRight.y, 'stub', { nodeId: node.id, side: 'R', arm: i });
      ports.set(portKey(arm.edgeId, 'L'), left);
      ports.set(portKey(arm.edgeId, 'R'), right);
      nodePorts.get(node.id).push(left, right);
      layout.arms[i].stubWalkLeft = left;
      layout.arms[i].stubWalkRight = right;

      // 横穿本路臂：两端就是两侧人行道的端点。夹角过小导致端点落进相邻车道时明确隔断。
      const cw = layout.crosswalks[i];
      if (layout.arms.length > 1 && !cw.blocked) {
        link(left, right, 'crosswalk', { nodeId: node.id, roadId: arm.roadId, arm: i });
        crosswalks.push({
          nodeId: node.id, roadId: arm.roadId, arm: i,
          a: cw.a, b: cw.b, ux: cw.ux, uy: cw.uy,
          nx: cw.nx, ny: cw.ny,
          halfWidth: arm.halfWidth, signalized: !!node.signalized
        });
      }
    }

    if (layout.arms.length === 1 && layout.deadEnd && !layout.deadEnd.blocked) {
      const arm = layout.arms[0];
      const dead = layout.deadEnd;
      const backLeft = addWalkNode(dead.left.x, dead.left.y, 'stub', { nodeId: node.id, side: 'L', deadEnd: true });
      const backRight = addWalkNode(dead.right.x, dead.right.y, 'stub', { nodeId: node.id, side: 'R', deadEnd: true });
      const tip = addWalkNode(dead.tip.x, dead.tip.y, 'corner', { nodeId: node.id, deadEnd: true });
      link(arm.stubWalkLeft, backLeft, 'corner', { nodeId: node.id, deadEnd: true });
      link(backLeft, tip, 'corner', { nodeId: node.id, deadEnd: true });
      link(tip, backRight, 'corner', { nodeId: node.id, deadEnd: true });
      link(backRight, arm.stubWalkRight, 'corner', { nodeId: node.id, deadEnd: true });
      layout.deadEndWalk = { backLeft, backRight, tip };
      corners.push({ x: dead.tip.x, y: dead.tip.y, nodeId: node.id, walkable: arm.walkable, deadEnd: true, walkId: tip });
    }

    for (let i = 0; i < layout.corners.length; i++) {
      const corner = layout.corners[i];
      if (corner.broken) continue;
      const armA = layout.arms[corner.armA];
      const armB = layout.arms[corner.armB];
      const walkId = addWalkNode(corner.x, corner.y, 'corner', { nodeId: node.id, corner: i });
      link(walkId, armA.stubWalkLeft, 'corner', { nodeId: node.id, corner: i });
      link(walkId, armB.stubWalkRight, 'corner', { nodeId: node.id, corner: i });
      corners.push({ ...corner, nodeId: node.id, walkId });
      corner.walkId = walkId;
    }
  }

  // ---------- 道路两侧的纵向人行道（显式双向弧） ----------
  for (const e of edges) {
    if (!isGroundRoadClass(e.roadClass) || !e.walkable) continue;
    const r = edgeMap.get(net.key(e.to, e.from));
    if (!r || e.id > r.id) continue;
    const aL = ports.get(portKey(e.id, 'L'));
    const aR = ports.get(portKey(e.id, 'R'));
    const bL = ports.get(portKey(r.id, 'L'));
    const bR = ports.get(portKey(r.id, 'R'));
    if ([aL, aR, bL, bR].some(id => id == null)) continue;
    const point = (id) => walkNodes[id];
    const fromArm = junctions.get(e.from)?.arms.find(arm => arm.edgeId === e.id);
    const toArm = junctions.get(e.to)?.arms.find(arm => arm.edgeId === r.id);

    // 弯曲路段：从两端街角出口的 stubDist 之间沿偏移曲线采样；直线仍走两端点。
    const sidePath = (sign, startId, endId) => {
      if (!e.curve || !fromArm || !toArm) return null;
      const startDist = fromArm.stubDist;
      const endDist = e.lenPx - toArm.stubDist;
      if (!(endDist > startDist)) return null;
      const startOff = sign * fromArm.off;
      const endOff = sign * toArm.off;
      const count = Math.max(1, Math.ceil((endDist - startDist) / CURVE_STEP_PX));
      const path = [point(startId)];
      for (let i = 1; i < count; i++) {
        const t = i / count;
        const p = curvePointAt(e.curve, startDist + (endDist - startDist) * t,
          startOff + (endOff - startOff) * t);
        const last = path.at(-1);
        if (Math.hypot(last.x - p.x, last.y - p.y) > 1e-4) path.push({ x: p.x, y: p.y });
      }
      path.push(point(endId));
      return path;
    };
    const hitsPath = (path, fallbackStart, fallbackEnd) => {
      if (!path) return hitsAnyArm(point(fallbackStart), point(fallbackEnd));
      for (let i = 1; i < path.length; i++) {
        if (hitsAnyArm(path[i - 1], path[i])) return true;
      }
      return false;
    };

    const leftPath = sidePath(1, aL, bR);
    const rightPath = sidePath(-1, aR, bL);
    // 极窄夹角时一侧人行道可能整段落在相邻车道里：该侧不连、不画，由另一侧接驳。
    const leftClear = !hitsPath(leftPath, aL, bR);
    const rightClear = !hitsPath(rightPath, aR, bL);
    // e 的左侧 = r 的右侧（同一物理侧）
    if (leftClear) {
      const extra = { roadId: e.roadId, side: 'L' };
      if (leftPath) extra.points = leftPath;
      link(aL, bR, 'sidewalk', extra);
      roadSides.push({ ...extra, from: aL, to: bR });
    }
    if (rightClear) {
      const extra = { roadId: e.roadId, side: 'R' };
      if (rightPath) extra.points = rightPath;
      link(aR, bL, 'sidewalk', extra);
      roadSides.push({ ...extra, from: aR, to: bL });
    }
  }

  // ---------- 查询 ----------
  const pointOf = (id) => {
    const n = walkNodes[id];
    return { x: n.x, y: n.y };
  };

  const directCache = new Map();
  const exitCache = new Map();

  function search(starts, goals) {
    if (!starts.length || !goals.length) return null;
    const goalSet = new Set(goals);
    const dist = new Map();
    const prev = new Map();
    const prevArc = new Map();
    const heap = new MinHeap();
    for (const id of starts) {
      if (dist.has(id)) continue;
      dist.set(id, 0);
      heap.push({ id, cost: 0 });
    }
    let found = null;
    const settled = new Set();
    while (heap.size) {
      const cur = heap.pop();
      if (settled.has(cur.id)) continue;
      if (cur.cost !== dist.get(cur.id)) continue;
      settled.add(cur.id);
      if (goalSet.has(cur.id)) { found = cur.id; break; }
      for (const arc of outgoingArcs.get(cur.id) || []) {
        const next = cur.cost + arc.length;
        const known = dist.get(arc.to);
        if (known != null && next >= known - 1e-9) continue;
        dist.set(arc.to, next);
        prev.set(arc.to, cur.id);
        prevArc.set(arc.to, arc.id);
        heap.push({ id: arc.to, cost: next });
      }
    }
    if (found == null) return null;
    const chain = [];
    let at = found;
    while (at != null) {
      chain.push(at);
      at = prev.get(at);
    }
    chain.reverse();
    const arcIds = [];
    for (let n = found; prev.has(n); n = prev.get(n)) arcIds.push(prevArc.get(n));
    arcIds.reverse();
    const points = [];
    const pushPoint = p => {
      const last = points[points.length - 1];
      if (last && Math.hypot(last.x - p.x, last.y - p.y) < 1e-4) return;
      points.push(p);
    };
    pushPoint(pointOf(chain[0]));
    // 弯曲人行道的弧自带采样点；直线弧回落到两端点，路径与旧版完全一致。
    for (const arcId of arcIds) {
      const arc = arcs[arcId];
      if (arc.points) for (let i = 1; i < arc.points.length; i++) pushPoint(arc.points[i]);
      else pushPoint(pointOf(arc.to));
    }
    const px = dist.get(found);
    const meters = px * M_PER_PX;
    return {
      points,
      arcIds,
      meters,
      seconds: meters / WALK_SPEED,
      fromWalkId: chain[0],
      toWalkId: found
    };
  }

  function pathBetweenNodes(fromNode, toNode) {
    if (fromNode === toNode) {
      const stub = nodePorts.get(fromNode)?.[0];
      if (stub == null) return null;
      const p = pointOf(stub);
      return { points: [p], arcIds: [], meters: 0, seconds: 0, fromWalkId: stub, toWalkId: stub };
    }
    const cacheKey = `${fromNode}>${toNode}`;
    if (directCache.has(cacheKey)) return directCache.get(cacheKey);
    const path = search(nodePorts.get(fromNode) || [], nodePorts.get(toNode) || []);
    directCache.set(cacheKey, path);
    return path;
  }

  function pathToExit(fromNode, exit) {
    const cacheKey = `${fromNode}>exit${exit.id}`;
    if (exitCache.has(cacheKey)) return exitCache.get(cacheKey);
    const path = search(nodePorts.get(fromNode) || [], [exit.walkNodeId]);
    exitCache.set(cacheKey, path);
    return path;
  }

  function pathFromExit(exit, toNode) {
    const cacheKey = `exit${exit.id}>${toNode}`;
    if (exitCache.has(cacheKey)) return exitCache.get(cacheKey);
    const path = search([exit.walkNodeId], nodePorts.get(toNode) || []);
    exitCache.set(cacheKey, path);
    return path;
  }

  function createStationExits(stationId, nodeId, stationName) {
    const layout = junctions.get(nodeId);
    const list = [];
    if (layout) {
      for (const corner of layout.corners) {
        if (corner.broken || !corner.walkable || corner.walkId == null) continue;
        list.push({
          id: nextExitId++,
          stationId,
          nodeId,
          walkNodeId: corner.walkId,
          x: corner.x,
          y: corner.y,
          angle: Math.atan2(corner.y - layout.center.y, corner.x - layout.center.x)
        });
      }
      if (layout.arms.length === 1 && layout.arms[0].walkable && layout.deadEndWalk) {
        const dead = layout.deadEnd;
        list.push({
          id: nextExitId++,
          stationId,
          nodeId,
          walkNodeId: layout.deadEndWalk.tip,
          x: dead.tip.x,
          y: dead.tip.y,
          angle: Math.atan2(layout.arms[0].uy, layout.arms[0].ux)
        });
      }
    }
    list.forEach((exit, i) => {
      exit.label = exitLabel(i);
      exit.name = stationName ? `${stationName} ${exit.label} 口` : `${exit.label} 口`;
      exits.push(exit);
    });
    exitsByStation.set(stationId, list);
    return list;
  }

  return {
    nodes: walkNodes,
    arcs,
    outgoing: outgoingArcs,
    nodePorts,
    junctions,
    roadSides,
    crosswalks,
    corners,
    exits,
    exitsByStation,
    pointOf,
    pathBetweenNodes,
    pathToExit,
    pathFromExit,
    createStationExits
  };
}
