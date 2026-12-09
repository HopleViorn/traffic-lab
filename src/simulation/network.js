import {
  COLS, ROWS, GRID_COUNT, SPACING, MARGIN, M_PER_PX,
  LOCAL_SPEED, ARTERIAL_SPEED, EXPRESS_SPEED, RAMP_SPEED, MAX_SPEED,
  ROAD_SPEC, CROSSWALK_W, STOP_GAP, CURB_PAD, PLAZA_R, CAR_BODY_PX, CAR_BODY_W_PX,
  EXPRESS_NODES, EXPRESS_RAMPS, STATION_COLS, LINE_ROW, NUM_TRAINS, GREEN
} from './constants.js';
import { createMetroNetwork } from './metro.js';
import { createWalkNetwork } from './walk.js';
import { clamp, lerp } from './utils.js';

const gridId = (gx, gy) => gy * COLS + gx;
const JUNCTION_MARGIN_PX = 0.25;

// 每一条折线段上的朝向固定：把车身矩形沿该段平移，其扫掠区域恰好是一个矩形。
function sweptBox(a, b, ux, uy) {
  return {
    x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, ux, uy,
    halfLength: (CAR_BODY_PX + Math.hypot(b.x - a.x, b.y - a.y)) / 2 + JUNCTION_MARGIN_PX,
    width: CAR_BODY_W_PX / 2 + JUNCTION_MARGIN_PX
  };
}

function sweptBoxesOverlap(a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const cos = Math.abs(a.ux * b.ux + a.uy * b.uy);
  const sin = Math.abs(a.ux * b.uy - a.uy * b.ux);
  return Math.abs(dx * a.ux + dy * a.uy) <= a.halfLength + b.halfLength * cos + b.width * sin
    && Math.abs(dy * a.ux - dx * a.uy) <= a.width + b.halfLength * sin + b.width * cos
    && Math.abs(dx * b.ux + dy * b.uy) <= b.halfLength + a.halfLength * cos + a.width * sin
    && Math.abs(dy * b.ux - dx * b.uy) <= b.width + a.halfLength * sin + a.width * cos;
}

export function createDefaultNetworkDefinition() {
  const nodes = [];
  const roads = [];
  const stations = STATION_COLS.map((c, id) => ({ id, nodeId: gridId(c, LINE_ROW), name: `S${id}` }));
  const lines = [{ id: 0, name: 'M1', color: '#38bdf8', stationIds: stations.map(s => s.id), trainCount: NUM_TRAINS }];
  const demandColumns = (columns) => columns.map(gx => [1, 2, 3, 4].map(gy => gridId(gx, gy)));
  const homeColumns = demandColumns([0, 1]);
  const workColumns = demandColumns([3, 4]);

  for (let gy = 0; gy < ROWS; gy++) {
    for (let gx = 0; gx < COLS; gx++) {
      const id = gridId(gx, gy);
      nodes.push({
        id, gx, gy, x: MARGIN + gx * SPACING, y: MARGIN + gy * SPACING,
        express: false,
        signalized: [0, 3, 5].includes(gy) || [0, 2, 4].includes(gx),
        signalOffset: (gx * 1.7 + gy * 2.3) % GREEN
      });
    }
  }
  for (const [i, point] of EXPRESS_NODES.entries()) {
    nodes.push({ id: GRID_COUNT + i, gx: null, gy: null, ...point, express: true });
  }

  const add = (from, to, roadClass, speed, walkable = true) => {
    roads.push({ id: roads.length, from, to, roadClass, speed, walkable, lanes: ROAD_SPEC[roadClass].lanes });
  };
  for (const { id, gx, gy, express } of nodes) {
    if (express) continue;
    if (gx < COLS - 1) {
      const arterial = [0, 3, 5].includes(gy);
      add(id, gridId(gx + 1, gy), arterial ? 'arterial' : 'local', arterial ? ARTERIAL_SPEED : LOCAL_SPEED);
    }
    if (gy < ROWS - 1) {
      const arterial = [0, 2, 4].includes(gx);
      add(id, gridId(gx, gy + 1), arterial ? 'arterial' : 'local', arterial ? ARTERIAL_SPEED : LOCAL_SPEED);
    }
  }
  add(GRID_COUNT, GRID_COUNT + 1, 'expressway', EXPRESS_SPEED, false);
  add(GRID_COUNT + 1, GRID_COUNT + 2, 'expressway', EXPRESS_SPEED, false);
  for (const [i, gx, gy] of EXPRESS_RAMPS) {
    add(GRID_COUNT + i, gridId(gx, gy), 'ramp', RAMP_SPEED, false);
  }
  return { nodes, roads, homeColumns, workColumns, stations, lines };
}

// 文档 ID 保持稳定；密集的运行时编号只在本次仿真中有效。
export function createNetwork(definition = createDefaultNetworkDefinition()) {
  const nodes = definition.nodes.map((n, id) => ({ ...n, sourceId: n.id, id }));
  const runtimeBySource = new Map(nodes.map(n => [n.sourceId, n.id]));
  const gridNodes = new Map(nodes.filter(n => n.gx != null && n.gy != null)
    .map(n => [gridId(n.gx, n.gy), n.id]));
  const edges = [];
  const edgeMap = new Map();
  const outgoing = new Map(nodes.map(n => [n.id, []]));
  const incomingEdges = new Map(nodes.map(n => [n.id, []]));
  const connectors = new Map();
  const connectorSweeps = new WeakMap();
  const connectorClearances = new WeakMap();
  const homeColumns = definition.homeColumns.map(ids => ids.map(id => runtimeBySource.get(id)));
  const workColumns = definition.workColumns.map(ids => ids.map(id => runtimeBySource.get(id)));
  const bounds = nodes.reduce((bounds, n) => ({
    minX: Math.min(bounds.minX, n.x - MARGIN), minY: Math.min(bounds.minY, n.y - MARGIN),
    maxX: Math.max(bounds.maxX, n.x + MARGIN), maxY: Math.max(bounds.maxY, n.y + MARGIN)
  }), { minX: 0, minY: 0, maxX: 0, maxY: 0 });

  const nodeId = (gx, gy) => gridNodes.get(gridId(gx, gy));
  const key = (a, b) => a + '>' + b;

function blendHex(list) {
  if (!list.length) return ROAD_SPEC.local.fill;
  let r = 0, g = 0, b = 0;
  for (const c of list) {
    r += parseInt(c.slice(1, 3), 16);
    g += parseInt(c.slice(3, 5), 16);
    b += parseInt(c.slice(5, 7), 16);
  }
  const n = list.length;
  const h = (v) => Math.round(v / n).toString(16).padStart(2, '0');
  return '#' + h(r) + h(g) + h(b);
}

function addRoad(a, b, road) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenPx = Math.hypot(dx, dy);
  const ux = dx / lenPx;
  const uy = dy / lenPx;
  const axis = Math.abs(dx) >= Math.abs(dy) ? 'h' : 'v';
  const { id: roadId, roadClass, speed, walkable } = road;
  const spec = ROAD_SPEC[roadClass];
  const lanes = clamp(Math.round(road.lanes ?? spec.lanes) || 1, 1, spec.lanes);

  const props = {
    roadId,
    length: lenPx * M_PER_PX,   // finalizeGeometry 会用箱体边界重算
    lenPx,
    ux, uy,
    speed, axis, roadClass, lanes, walkable,
    halfWidth: spec.width / 2,
    laneOff: spec.laneOff,
    spec
  };
  const e1 = { id: edges.length, from: a.id, to: b.id, ...props };
  const e2 = { id: edges.length + 1, from: b.id, to: a.id, ...props, ux: -ux, uy: -uy };

  edges.push(e1, e2);
  edgeMap.set(key(a.id, b.id), e1);
  edgeMap.set(key(b.id, a.id), e2);
  outgoing.get(a.id).push(e1);
  outgoing.get(b.id).push(e2);
  incomingEdges.get(b.id).push(e1);
  incomingEdges.get(a.id).push(e2);
}

/**
 * 每个方向的车道中心相对道路中线的偏移（像素，右侧通行，正值朝右）。
 * 内侧（lane 0）沿用原来的 spec.laneOff，保证单车道和既有路径不变；
 * 外侧按整条路幅均分：路面半宽 half，单向 lanes 条，最外侧中心 = half - 车道宽/2。
 * arterial：4.1 → 9.75，expressway：4.8 → 12.75，与 5px 车宽留出净距且不压出路缘。
 */
function laneOffsetsFor(spec, lanes) {
  const count = Math.max(1, Math.round(lanes) || 1);
  if (count === 1) return [spec.laneOff];
  const half = spec.width / 2;
  const laneWidth = spec.width / (2 * count);
  const outer = half - laneWidth / 2;
  const inner = Math.min(spec.laneOff, outer);
  const offsets = [];
  for (let i = 0; i < count; i++) {
    offsets.push(inner + (outer - inner) * (i / (count - 1)));
  }
  return offsets;
}

function laneAt(edge, lane = 0) {
  const lanes = edge.laneCenters;
  const index = Math.max(0, Math.min(lanes.length - 1, lane | 0));
  return { lane: lanes[index], index };
}

// 从路口中心沿着 (ux,uy) 走到路口铺装边缘的距离（像素）
function boxExitDistance(node, ux, uy) {
  const ax = Math.abs(ux);
  const ay = Math.abs(uy);
  if (ax < 1e-4) return node.by;
  if (ay < 1e-4) return node.bx;
  return Math.min(node.bx / ax, node.by / ay);
}

// 停止线到路口中心的距离：铺装边缘 + 斑马线 + 间隙
function stopDistance(node, ux, uy) {
  if (node.express) return PLAZA_R + 1.5;
  const m = node.signalized ? CROSSWALK_W + STOP_GAP : 2.0;
  const reach = node.oblique ? node.radius : boxExitDistance(node, ux, uy);
  return reach + CURB_PAD + m;
}

/**
 * 正交路口保留矩形铺装及四向路臂；任一斜向路臂改用圆形铺装，
 * 渲染从 outgoing 读取完整方向。每条有向路段沿自身方向裁到两端停止线。
 */
function finalizeGeometry() {
  for (const n of nodes) {
    const approaches = outgoing.get(n.id);
    n.arms = {};
    n.bx = n.by = 0;
    n.radius = n.express ? PLAZA_R : 0;
    n.oblique = !n.express && approaches.some(e => e.ux !== 0 && e.uy !== 0);
    if (n.express) {
      n.bx = n.by = n.radius;
      continue;
    }
    for (const e of approaches) {
      if (n.oblique) n.radius = Math.max(n.radius, e.halfWidth);
      if (e.uy === 0) {
        n.by = Math.max(n.by, e.halfWidth);
        n.arms[e.ux > 0 ? 'E' : 'W'] ??= e;
      } else if (e.ux === 0) {
        n.bx = Math.max(n.bx, e.halfWidth);
        n.arms[e.uy > 0 ? 'S' : 'N'] ??= e;
      }
    }
    if (n.oblique) n.bx = n.by = n.radius;
    const arms = n.oblique ? approaches : Object.values(n.arms);
    n.fill = blendHex([...new Set(arms.map(e => e.spec.fill))]);
  }

  for (const e of edges) {
    const A = nodes[e.from];
    const B = nodes[e.to];
    const dA = stopDistance(A, e.ux, e.uy);
    const dB = stopDistance(B, e.ux, e.uy);
    e.inDist = dA;
    e.outDist = dB;
    e.length = Math.max(8, e.lenPx - dA - dB) * M_PER_PX;
    // 右侧通行：右法线 = (-uy, ux)。laneCenters[0] 就是原来的单车道，
    // e.ax/e.ay/e.ex/e.ey/e.laneOff 继续指向它，老代码和路径无需改动。
    const offsets = laneOffsetsFor(e.spec, e.lanes);
    e.laneCenters = offsets.map((off) => ({
      ax: A.x + e.ux * dA - e.uy * off,
      ay: A.y + e.uy * dA + e.ux * off,
      ex: B.x - e.ux * dB - e.uy * off,
      ey: B.y - e.uy * dB + e.ux * off,
      offset: off,   // 车道中心相对道路中线的横向偏移；内侧最小，向外递增
      peers: [],
      startPeers: []
    }));
    e.ax = e.laneCenters[0].ax;
    e.ay = e.laneCenters[0].ay;
    e.ex = e.laneCenters[0].ex;
    e.ey = e.laneCenters[0].ey;
  }

  buildLanePeers();
  connectors.clear();
}

/**
 * 按车道建立并线关系：两条有向路段并入同一个停止线、行驶方向一致、
 * 车道中心线重合时（典型情况是高架匝道正好落在地面道路的车道上），
 * 它们在平面上就是同一条车道。仿真必须按一条车道排队、共用净距，
 * 否则两条路段各自排一辆车，画面上就是两台车叠在一起。
 * shift = 本路段长度 − 对端长度，把对端路段的 s 换算成本路段的 s：
 * s_this = s_other + shift（两条车道的终点是同一个停止线）。
 * 只并“进同一条停止线”的合流侧：出路口后重新分岔的两条路段各自排队，
 * 若也强行并线会把路口出口堵死（出口排队 = 路口进不去 = 全网点堵）。
 * 车道中心相距 5px 以上，0.6px 容差不会把相邻车道误判成并线。
 */
function buildLanePeers() {
  for (const e of edges) {
    for (const lane of e.laneCenters) {
      lane.peers = [];
      lane.startPeers = [];
    }
  }
  for (let i = 0; i < edges.length; i++) {
    for (let j = i + 1; j < edges.length; j++) {
      const a = edges[i];
      const b = edges[j];
      if (a.ux * b.ux + a.uy * b.uy < 0.9995) continue;   // 不是同向
      for (let la = 0; la < a.laneCenters.length; la++) {
        const ca = a.laneCenters[la];
        for (let lb = 0; lb < b.laneCenters.length; lb++) {
          const cb = b.laneCenters[lb];
          // 合流：终点（停止线）重合 —— 一条车道，排队和净距都要共用
          if (Math.hypot(ca.ex - cb.ex, ca.ey - cb.ey) <= 0.6) {
            ca.peers.push({ edgeId: b.id, lane: lb, shift: a.length - b.length });
            cb.peers.push({ edgeId: a.id, lane: la, shift: b.length - a.length });
          }
          // 分岔：起点（停止线）重合 —— 出路口后共用一小段，只用来避免同时放车
          if (Math.hypot(ca.ax - cb.ax, ca.ay - cb.ay) <= 0.6) {
            ca.startPeers.push({ edgeId: b.id, lane: lb, shift: 0 });
            cb.startPeers.push({ edgeId: a.id, lane: la, shift: 0 });
          }
        }
      }
    }
  }
}

  for (const road of definition.roads) {
    addRoad(nodes[runtimeBySource.get(road.from)], nodes[runtimeBySource.get(road.to)], road);
  }
  for (const n of nodes) {
    n.signalized = !n.express && (n.signalized ?? outgoing.get(n.id).some(e => e.roadClass === 'arterial'));
  }
  finalizeGeometry();

  const walk = createWalkNetwork({ nodes, edges, edgeMap, outgoing, key });
  const metro = createMetroNetwork(definition, runtimeBySource, nodes, walk);
  // 旧单线路接口仅供兼容；仿真与渲染使用 metro 的真实折线和车站。
  const firstLine = metro.lines[0];
  const stationNodes = firstLine?.stationIds.map(id => metro.stationById.get(id).nodeId) ?? [];
  const stationPositions = firstLine?.stationPositions ?? [];
  const lineLength = firstLine?.length ?? 0;
  const lineY = firstLine ? metro.stationById.get(firstLine.stationIds[0]).y : 0;

function pointOf(nodeIndex) {
  return { x: nodes[nodeIndex].x, y: nodes[nodeIndex].y };
}

function stationPoint(index) {
  const id = stationNodes[index];
  return id == null ? null : pointOf(id);
}

function nearestStation(nodeIndex) {
  let best = -1;
  let bestD = Infinity;
  for (let i = 0; i < stationNodes.length; i++) {
    const d = Math.hypot(
      nodes[nodeIndex].x - nodes[stationNodes[i]].x,
      nodes[nodeIndex].y - nodes[stationNodes[i]].y
    );
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

function lanePointAt(edge, sMeters, lane = 0) {
  const { lane: c } = laneAt(edge, lane);
  const px = sMeters / M_PER_PX;
  return {
    x: c.ax + edge.ux * px,
    y: c.ay + edge.uy * px,
    angle: Math.atan2(edge.uy, edge.ux)
  };
}

function bezier3(p0, c1, c2, p1, t) {
  const u = 1 - t;
  return {
    x: u * u * u * p0.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p1.x,
    y: u * u * u * p0.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p1.y
  };
}

/**
 * 生成 fromEdge 出口车道 → toEdge 入口车道的连接线。
 * 两端分别落在两条车道的中心线上、切线分别与两条路段平行，
 * 因此车身的位置和朝向在两端都是连续的；直行时就是一条直线。
 */
function makeConnector(fromEdge, toEdge, fromLane, toLane) {
  const from = laneAt(fromEdge, fromLane).lane;
  const to = laneAt(toEdge, toLane).lane;
  const p0 = { x: from.ex, y: from.ey };
  const p1 = { x: to.ax, y: to.ay };
  const crs = fromEdge.ux * toEdge.uy - fromEdge.uy * toEdge.ux;
  const dot = fromEdge.ux * toEdge.ux + fromEdge.uy * toEdge.uy;
  const chord = Math.hypot(p1.x - p0.x, p1.y - p0.y);

  let c1, c2;
  if (Math.abs(crs) < 0.02 && dot > 0) {
    // 同向（直行）：控制点沿切线，横向偏移用 S 形缓过来
    const d = Math.max(2, chord * 0.5);
    c1 = { x: p0.x + fromEdge.ux * d, y: p0.y + fromEdge.uy * d };
    c2 = { x: p1.x - toEdge.ux * d, y: p1.y - toEdge.uy * d };
  } else {
    // 转弯：控制点放在两条切线的交点上，曲线会自然外摆，半径接近真实转弯轨迹
    let t = chord * 0.5;
    const rx = toEdge.ux;
    const ry = toEdge.uy;
    const den = fromEdge.ux * (-ry) - fromEdge.uy * (-rx);
    if (Math.abs(den) > 1e-6) {
      t = ((p1.x - p0.x) * (-ry) - (p1.y - p0.y) * (-rx)) / den;
    }
    const T = { x: p0.x + fromEdge.ux * t, y: p0.y + fromEdge.uy * t };
    const armIn = Math.max(1.5, Math.hypot(T.x - p0.x, T.y - p0.y));
    const armOut = Math.max(1.5, Math.hypot(T.x - p1.x, T.y - p1.y));
    c1 = { x: p0.x + fromEdge.ux * armIn * 0.62, y: p0.y + fromEdge.uy * armIn * 0.62 };
    c2 = { x: p1.x - toEdge.ux * armOut * 0.62, y: p1.y - toEdge.uy * armOut * 0.62 };
  }

  const N = 40;
  const pts = [];
  for (let i = 0; i <= N; i++) pts.push(bezier3(p0, c1, c2, p1, i / N));

  const cum = [0];
  for (let i = 1; i <= N; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  }
  const totalPx = cum[N];

  // 用三点外接圆估计半径，取 25 分位作为“这个转弯有多急”，换算成过弯限速
  const radii = [];
  for (let i = 1; i < N; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1];
    const area2 = Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
    if (area2 < 1e-9) { radii.push(1e4); continue; }
    const ab = Math.hypot(b.x - a.x, b.y - a.y);
    const bc = Math.hypot(c.x - b.x, c.y - b.y);
    const ca = Math.hypot(a.x - c.x, a.y - c.y);
    radii.push((ab * bc * ca) / (2 * area2));
  }
  radii.sort((a, b) => a - b);
  const rPx = radii.length ? radii[Math.floor(radii.length * 0.25)] : 1e4;
  const vCap = clamp(Math.sqrt(2.0 * rPx * M_PER_PX), 4.2, MAX_SPEED);

  return {
    fromId: fromEdge.id,
    toId: toEdge.id,
    fromLane: laneAt(fromEdge, fromLane).index,
    toLane: laneAt(toEdge, toLane).index,
    pts,
    cum,
    totalPx,
    len: totalPx * M_PER_PX,
    // 只有没有横向偏移的直线能直接用弧长净距保证车身不重叠。
    straight: dot > 0 && Math.abs(crs) < 1e-9
      && Math.abs((p1.x - p0.x) * fromEdge.uy - (p1.y - p0.y) * fromEdge.ux) < 1e-9,
    vCap
  };
}

function getConnector(fromEdgeId, toEdgeId, fromLane = 0, toLane = 0) {
  const fl = laneAt(edges[fromEdgeId], fromLane).index;
  const tl = laneAt(edges[toEdgeId], toLane).index;
  const k = fromEdgeId + '>' + toEdgeId + ':' + fl + ':' + tl;
  let c = connectors.get(k);
  if (!c) {
    c = makeConnector(edges[fromEdgeId], edges[toEdgeId], fl, tl);
    connectors.set(k, c);
  }
  return c;
}

function connPoint(conn, dMeters) {
  const d = clamp(dMeters, 0, conn.len) / M_PER_PX;
  const cum = conn.cum;
  let lo = 0;
  let hi = cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= d) lo = mid; else hi = mid;
  }
  const seg = cum[hi] - cum[lo];
  const t = seg > 1e-9 ? clamp((d - cum[lo]) / seg, 0, 1) : 0;
  const a = conn.pts[lo];
  const b = conn.pts[hi];
  return {
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    angle: Math.atan2(b.y - a.y, b.x - a.x)
  };
}

// 每段同时记录车身扫掠范围和车头进度上界。即使车辆在冲突区停车，也不会提前解锁。
function connectorSweep(conn) {
  let sweep = connectorSweeps.get(conn);
  if (sweep) return sweep;

  const from = edges[conn.fromId];
  const to = edges[conn.toId];
  const halfBody = CAR_BODY_PX * M_PER_PX / 2;
  const first = conn.pts[0];
  const last = conn.pts.at(-1);
  sweep = [{ ...sweptBox(lanePointAt(from, from.length - halfBody, conn.fromLane), first, from.ux, from.uy), end: halfBody }];
  for (let i = 1; i < conn.pts.length; i++) {
    const a = conn.pts[i - 1];
    const b = conn.pts[i];
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    sweep.push({ ...sweptBox(a, b, Math.cos(angle), Math.sin(angle)), end: conn.cum[i] * M_PER_PX + halfBody });
  }
  sweep.push({ ...sweptBox(last, lanePointAt(to, halfBody, conn.toLane), to.ux, to.uy), end: conn.len + 2 * halfBody });
  connectorSweeps.set(conn, sweep);
  return sweep;
}

// a 实际驶过最后一段可能与 b 重叠的区域后，b 才能进入；不预测 a 的速度或到达时间。
function connectorClearance(a, b) {
  if (edges[a.fromId].to !== edges[b.fromId].to) return -Infinity;
  let pairs = connectorClearances.get(a);
  if (pairs?.has(b)) return pairs.get(b);

  let clearA = -Infinity;
  let clearB = -Infinity;
  for (const boxA of connectorSweep(a)) {
    for (const boxB of connectorSweep(b)) {
      if (!sweptBoxesOverlap(boxA, boxB)) continue;
      clearA = Math.max(clearA, boxA.end);
      clearB = Math.max(clearB, boxB.end);
    }
  }
  if (!pairs) connectorClearances.set(a, pairs = new WeakMap());
  pairs.set(b, clearA);
  if (a !== b) {
    let reverse = connectorClearances.get(b);
    if (!reverse) connectorClearances.set(b, reverse = new WeakMap());
    reverse.set(a, clearB);
  }
  return clearA;
}

function connectorsConflict(a, b) {
  return connectorClearance(a, b) !== -Infinity;
}

  return {
    nodes, edges, edgeMap, outgoing, incomingEdges, connectors, metro, walk,
    stationNodes, stationPositions, lineLength, lineY, homeColumns, workColumns, bounds,
    nodeId, key, pointOf, stationPoint, nearestStation,
    lanePointAt, getConnector, connPoint, connectorsConflict, connectorClearance
  };
}
