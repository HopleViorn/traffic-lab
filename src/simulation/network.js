import {
  COLS, ROWS, GRID_COUNT, SPACING, MARGIN, M_PER_PX,
  LOCAL_SPEED, ARTERIAL_SPEED, EXPRESS_SPEED, RAMP_SPEED, MAX_SPEED,
  ROAD_SPEC, CROSSWALK_W, STOP_GAP, CURB_PAD, PLAZA_R,
  EXPRESS_NODES, EXPRESS_RAMPS, STATION_COLS, LINE_ROW, NUM_TRAINS, GREEN
} from './constants.js';
import { createMetroNetwork } from './metro.js';
import { createWalkNetwork } from './walk.js';
import { clamp, lerp } from './utils.js';

const gridId = (gx, gy) => gy * COLS + gx;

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
  const { lanes = spec.lanes } = road;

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
    // 右侧通行：右法线 = (-uy, ux)
    e.ax = A.x + e.ux * dA - e.uy * e.laneOff;
    e.ay = A.y + e.uy * dA + e.ux * e.laneOff;
    e.ex = B.x - e.ux * dB - e.uy * e.laneOff;
    e.ey = B.y - e.uy * dB + e.ux * e.laneOff;
  }

  buildLanePeers();
  connectors.clear();
}

/**
 * 同车道并线：两条有向路段并入同一个停止线、行驶方向一致、车道中心线重合时
 * （典型情况是高架匝道正好落在地面道路的车道正上方），它们在平面上就是同一条车道。
 * 仿真必须按一条车道排队、共用净距，否则两条路段各自排一辆车，画面上就是两台车叠在一起。
 * shift = 本路段长度 − 对端长度，把对端路段的 s 换算成本路段的 s：
 * s_this = s_other + shift（两条车道的终点是同一个停止线）。
 * 只并“进同一条停止线”的合流侧：出路口后重新分岔的两条路段各自排队，
 * 若也强行并线会把路口出口堵死（出口排队 = 路口进不去 = 全网点堵）。
 */
function buildLanePeers() {
  for (const e of edges) {
    e.peers = [];
    e.startPeers = [];
  }
  for (let i = 0; i < edges.length; i++) {
    for (let j = i + 1; j < edges.length; j++) {
      const a = edges[i];
      const b = edges[j];
      if (a.ux * b.ux + a.uy * b.uy < 0.9995) continue;   // 不是同向
      // 合流：终点（停止线）重合 —— 一条车道，排队和净距都要共用
      if (Math.hypot(a.ex - b.ex, a.ey - b.ey) <= 0.6) {
        a.peers.push({ edgeId: b.id, shift: a.length - b.length });
        b.peers.push({ edgeId: a.id, shift: b.length - a.length });
      }
      // 分岔：起点（停止线）重合 —— 出路口后共用一小段，只用来避免同时放车
      if (Math.hypot(a.ax - b.ax, a.ay - b.ay) <= 0.6) {
        a.startPeers.push({ edgeId: b.id, shift: 0 });
        b.startPeers.push({ edgeId: a.id, shift: 0 });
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

function lanePointAt(edge, sMeters) {
  const px = sMeters / M_PER_PX;
  return {
    x: edge.ax + edge.ux * px,
    y: edge.ay + edge.uy * px,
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
 * 生成 fromEdge 出口停止线 → toEdge 入口停止线的连接线。
 * 两端分别落在两条车道的中心线上、切线分别与两条路段平行，
 * 因此车身的位置和朝向在两端都是连续的；直行时就是一条直线。
 */
function makeConnector(fromEdge, toEdge) {
  const p0 = { x: fromEdge.ex, y: fromEdge.ey };
  const p1 = { x: toEdge.ax, y: toEdge.ay };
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
    pts,
    cum,
    totalPx,
    len: totalPx * M_PER_PX,
    vCap
  };
}

function getConnector(fromEdgeId, toEdgeId) {
  const k = fromEdgeId + '>' + toEdgeId;
  let c = connectors.get(k);
  if (!c) {
    c = makeConnector(edges[fromEdgeId], edges[toEdgeId]);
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

  return {
    nodes, edges, edgeMap, outgoing, incomingEdges, connectors, metro, walk,
    stationNodes, stationPositions, lineLength, lineY, homeColumns, workColumns, bounds,
    nodeId, key, pointOf, stationPoint, nearestStation,
    lanePointAt, getConnector, connPoint
  };
}
