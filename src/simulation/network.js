import {
  MARGIN, M_PER_PX, MAX_SPEED, ROAD_DEFAULT_SPEEDS,
  ROAD_SPEC, CROSSWALK_W, STOP_GAP, CURB_PAD, PLAZA_R, CAR_BODY_PX, CAR_BODY_W_PX, GREEN, isGroundRoadClass
} from './constants.js';
import { createMetroNetwork } from './metro.js';
import { createWalkNetwork } from './walk.js';
import { createCurve, curvePointAt, minimumCurveRadius, reverseControl, reverseCurve } from './geometry.js';
import { clamp, lerp } from './utils.js';

const gridKey = (gx, gy) => `${gx},${gy}`;
const JUNCTION_MARGIN_PX = 0.25;

// 弯道路段的舒适过弯速度 v = sqrt(2·R)，低于限速时才限速；直线路段没有该字段。
function curveSpeedCap(a, b, control, speed) {
  if (!control) return undefined;
  const radiusPx = minimumCurveRadius(a, b, control);
  if (!Number.isFinite(radiusPx) || radiusPx >= 500) return undefined;
  const cap = clamp(Math.sqrt(2 * radiusPx * M_PER_PX), 4.2, speed);
  return cap < speed - 1e-9 ? cap : undefined;
}

const finitePoint = p => (p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: p.x, y: p.y } : null);
const roadControl = road => {
  const control = road?.control;
  if (Array.isArray(control)) {
    const a = finitePoint(control[0]);
    const b = finitePoint(control[1]);
    return a && b ? [a, b] : null;
  }
  return finitePoint(control);
};

const axisOf = (ux, uy) => (Math.abs(ux) >= Math.abs(uy) ? 'h' : 'v');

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
  const ground = new Map();
  const elevated = new Map();
  const byClass = ROAD_DEFAULT_SPEEDS;
  const nodeAt = ([x, y], express = false) => {
    const layer = express ? elevated : ground;
    const key = gridKey(x, y);
    if (!layer.has(key)) {
      layer.set(key, nodes.length);
      nodes.push({ id: nodes.length, x, y, express, signalized: false, signalOffset: (x / 55 + y / 67) % GREEN });
    }
    return layer.get(key);
  };
  const add = (from, to, roadClass, name) => {
    roads.push({ id: roads.length, from, to, roadClass, name, speed: byClass[roadClass],
      walkable: isGroundRoadClass(roadClass), lanes: ROAD_SPEC[roadClass].lanes });
  };
  const corridor = (roadClass, points, name) => {
    const ids = points.map(point => nodeAt(point, roadClass === 'expressway'));
    for (let i = 1; i < ids.length; i++) add(ids[i - 1], ids[i], roadClass, name);
  };

  // 三条跨河干线串联岸内纵向骨架，不在每条线上都设置通穿的横向街道。
  corridor('arterial', [[215, 265], [370, 265], [455, 265], [850, 265], [1000, 265], [1130, 265], [1255, 265]], '北岸大道');
  corridor('arterial', [[125, 470], [215, 470], [355, 470], [455, 470], [850, 470], [1000, 470], [1130, 470], [1280, 470]], '东西大道');
  corridor('arterial', [[215, 690], [355, 690], [455, 690], [850, 690], [1000, 690], [1130, 690], [1255, 690]], '南港大道');
  corridor('arterial', [[215, 150], [215, 265], [215, 365], [215, 470], [215, 590], [215, 690], [215, 830]], '西城大道');
  corridor('arterial', [[1130, 150], [1130, 265], [1130, 380], [1130, 470], [1130, 590], [1130, 690], [1130, 830]], '东城大道');
  corridor('arterial', [[455, 265], [455, 365], [455, 470], [455, 545], [455, 625], [455, 690], [455, 830]], '西滨河路');
  corridor('arterial', [[850, 470], [850, 590], [850, 690]], '东滨河路');

  // 次干路收集街区流量，支路在片区内结束，不复制整城的棋盘网格。
  for (const points of [
    [[215, 365], [335, 365], [370, 265]], [[215, 590], [295, 590], [355, 690]],
    [[215, 830], [350, 830], [455, 830]], [[1000, 265], [1000, 380], [1130, 380]],
    [[850, 590], [1000, 590], [1130, 590]], [[1130, 830], [1240, 830]],
    [[355, 470], [355, 545], [455, 545], [540, 545]], [[1000, 470], [1000, 380]],
    [[335, 365], [455, 365]]
  ]) corridor('collector', points);
  for (const points of [
    [[125, 470], [125, 365]], [[215, 150], [330, 150], [425, 150]],
    [[295, 590], [295, 500]], [[350, 830], [350, 745]], [[1130, 150], [1250, 150]],
    [[1130, 380], [1240, 380]], [[1280, 470], [1280, 575]], [[1000, 690], [950, 805], [850, 805]],
    [[1240, 830], [1240, 750]], [[540, 545], [540, 625], [455, 625]]
  ]) corridor('local', points);

  const degree = Array(nodes.length).fill(0);
  const onArterial = new Set();
  for (const { from, to, roadClass } of roads) {
    for (const id of [from, to]) {
      degree[id]++;
      if (roadClass === 'arterial') onArterial.add(id);
    }
  }
  for (const n of nodes) n.signalized = degree[n.id] >= 3 && onArterial.has(n.id);

  // 外环只经匝道连接地面；两次跨河，四角用独立斜段过渡。
  const ring = [[65, 200], [180, 85], [365, 85], [1000, 85], [1225, 85], [1340, 200],
    [1340, 420], [1340, 820], [1225, 935], [990, 935], [365, 935], [180, 935], [65, 820], [65, 405]];
  corridor('expressway', [...ring, ring[0]], '外环快速路');
  for (const [high, surface] of [
    [[365, 85], [455, 265]], [[1000, 85], [1000, 265]], [[1340, 420], [1280, 470]],
    [[990, 935], [1130, 830]], [[365, 935], [355, 690]], [[65, 405], [125, 470]]
  ]) add(nodeAt(high, true), nodeAt(surface), 'ramp');

  const stations = [
    [[125, 470], '西苑'], [[355, 470], '老城'], [[850, 470], '滨江中心'], [[1130, 470], '东城'], [[1280, 470], '东湖'],
    [[1130, 150], '北站'], [[1000, 380], '大学城'], [[850, 590], '科创园'], [[1130, 830], '南站']
  ].map(([point, name], id) => ({ id, nodeId: nodeAt(point), name }));
  const lines = [
    { id: 0, name: 'M1 东西线', color: '#38bdf8', stationIds: [0, 1, 2, 3, 4], trainCount: 8 },
    { id: 1, name: 'M2 南北线', color: '#c084fc', stationIds: [5, 6, 2, 7, 8], trainCount: 6 }
  ];
  const districts = groups => groups.map(group => group.map(point => nodeAt(point)));
  const homeColumns = districts([
    [[125, 365], [215, 365], [335, 365], [455, 365], [330, 150]],
    [[295, 500], [215, 830], [350, 830], [350, 745], [455, 830]],
    [[1250, 150], [1255, 265], [1240, 380], [1280, 470]],
    [[1280, 575], [1255, 690], [1240, 750], [1240, 830]]
  ]);
  const workColumns = districts([
    [[355, 470], [355, 545], [455, 545], [455, 625]],
    [[1130, 150], [1000, 265], [1000, 380], [1130, 380]],
    [[850, 470], [1000, 470], [1130, 470], [1000, 590]],
    [[850, 590], [1000, 690], [950, 805], [1130, 830]]
  ]);
  const river = [[685, 0], [673, 175], [701, 402], [682, 560], [714, 760], [696, 1013]];
  // 方式选择计入寻位及停车后步行；车辆行驶时间仍由实际路况决定。
  const parkingSeconds = 50;
  return { nodes, roads, homeColumns, workColumns, stations, lines, river, parkingSeconds };
}

// 文档 ID 保持稳定；密集的运行时编号只在本次仿真中有效。
export function createNetwork(definition = createDefaultNetworkDefinition()) {
  const nodes = definition.nodes.map((n, id) => ({ ...n, sourceId: n.id, id }));
  const runtimeBySource = new Map(nodes.map(n => [n.sourceId, n.id]));
  const gridNodes = new Map(nodes.filter(n => n.gx != null && n.gy != null)
    .map(n => [gridKey(n.gx, n.gy), n.id]));
  const edges = [];
  const edgeMap = new Map();
  const outgoing = new Map(nodes.map(n => [n.id, []]));
  const incomingEdges = new Map(nodes.map(n => [n.id, []]));
  const connectors = new Map();
  const roadCurves = new Map();
  const connectorSweeps = new WeakMap();
  const connectorClearances = new WeakMap();
  const connectorFollowingLimits = new WeakMap();
  const homeColumns = definition.homeColumns.map(ids => ids.map(id => runtimeBySource.get(id)));
  const workColumns = definition.workColumns.map(ids => ids.map(id => runtimeBySource.get(id)));
  const bounds = nodes.reduce((bounds, n) => ({
    minX: Math.min(bounds.minX, n.x - MARGIN), minY: Math.min(bounds.minY, n.y - MARGIN),
    maxX: Math.max(bounds.maxX, n.x + MARGIN), maxY: Math.max(bounds.maxY, n.y + MARGIN)
  }), { minX: 0, minY: 0, maxX: 0, maxY: 0 });

  const nodeId = (gx, gy) => gridNodes.get(gridKey(gx, gy));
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
  const straightLen = Math.hypot(dx, dy);
  const control = roadControl(road);
  const curve = control ? createCurve({ x: a.x, y: a.y }, { x: b.x, y: b.y }, control) : null;
  const lenPx = curve ? curve.length : straightLen;
  const startUx = curve ? curvePointAt(curve, 0).ux : dx / straightLen;
  const startUy = curve ? curvePointAt(curve, 0).uy : dy / straightLen;
  const endUx = curve ? curvePointAt(curve, lenPx).ux : dx / straightLen;
  const endUy = curve ? curvePointAt(curve, lenPx).uy : dy / straightLen;
  const axis = axisOf(startUx, startUy);
  const endAxis = axisOf(endUx, endUy);
  const { id: roadId, roadClass, name, speed, walkable } = road;
  const spec = ROAD_SPEC[roadClass];
  const lanes = clamp(Math.round(road.lanes ?? spec.lanes) || 1, 1, spec.lanes);
  const reverse = reverseCurve(curve);
  // 急弯按曲率限速：画得再急也能应用，车辆会自然减速通过。
  const curveVCap = curveSpeedCap({ x: a.x, y: a.y }, { x: b.x, y: b.y }, control, speed);

  const baseProps = {
    roadId,
    length: lenPx * M_PER_PX,   // finalizeGeometry 会用箱体边界重算
    lenPx,
    speed, roadClass, name, lanes, walkable,
    curveVCap,
    halfWidth: spec.width / 2,
    laneOff: spec.laneOff,
    spec,
    control
  };
  const e1 = {
    id: edges.length, from: a.id, to: b.id, ...baseProps,
    curve, ux: startUx, uy: startUy,
    startUx, startUy, endUx, endUy,
    axis, endAxis
  };
  const e2 = {
    id: edges.length + 1, from: b.id, to: a.id, ...baseProps,
    // 控制点随有向路段翻转，渲染按方向读取时仍是同一条物理曲线。
    control: reverseControl(control),
    curve: reverse, ux: -endUx, uy: -endUy,
    startUx: -endUx, startUy: -endUy,
    endUx: -startUx, endUy: -startUy,
    axis: endAxis, endAxis: axis
  };

  if (curve) {
    roadCurves.set(roadId, curve);
    // 旧二次曲线仍只用采样点，避免老存档的全图范围发生变化；
    // 三次曲线额外计入完整控制点，防止极值落在采样点之间被裁掉。
    const points = Array.isArray(control) ? [...curve.points, ...control] : curve.points;
    for (const p of points) {
      bounds.minX = Math.min(bounds.minX, p.x - MARGIN);
      bounds.minY = Math.min(bounds.minY, p.y - MARGIN);
      bounds.maxX = Math.max(bounds.maxX, p.x + MARGIN);
      bounds.maxY = Math.max(bounds.maxY, p.y + MARGIN);
    }
  }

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
    n.degree = approaches.length;
    const defaultSignal = n.degree >= 3 && approaches.some(e => e.roadClass === 'arterial');
    n.signalized = !n.express && (n.signalized ?? defaultSignal);
    n.stopSign = !n.express && !n.signalized && n.degree >= 3;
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
    // 出口处的切向可能已随曲线转开，停止线按终点切向取。
    const dB = stopDistance(B, e.endUx, e.endUy);
    e.inDist = dA;
    e.outDist = dB;
    e.length = Math.max(8, e.lenPx - dA - dB) * M_PER_PX;
    e.startDistPx = Math.min(dA, e.lenPx);
    e.endDistPx = Math.max(e.startDistPx, e.lenPx - dB);
    // 停止线处的真实切向：连接线和路口扫掠都以它为端点方向，车身朝向才连续。
    if (e.curve) {
      const atStart = curvePointAt(e.curve, e.startDistPx, 0);
      const atEnd = curvePointAt(e.curve, e.endDistPx, 0);
      e.startStopUx = atStart.ux;
      e.startStopUy = atStart.uy;
      e.endStopUx = atEnd.ux;
      e.endStopUy = atEnd.uy;
    } else {
      e.startStopUx = e.ux;
      e.startStopUy = e.uy;
      e.endStopUx = e.endUx;
      e.endStopUy = e.endUy;
    }
    const offsets = laneOffsetsFor(e.spec, e.lanes);
    // 右侧通行：右法线 = (-uy, ux)。laneCenters[0] 就是原来的单车道，
    // e.ax/e.ay/e.ex/e.ey/e.laneOff 继续指向它，老代码和路径无需改动。
    // 直线仍走原来的逐分量公式，保证旧路网的浮点结果完全不变。
    e.laneCenters = offsets.map((off) => (e.curve ? (() => {
      const start = curvePointAt(e.curve, e.startDistPx, off);
      const end = curvePointAt(e.curve, e.endDistPx, off);
      return { ax: start.x, ay: start.y, ex: end.x, ey: end.y };
    })() : {
      ax: A.x + e.ux * dA - e.uy * off,
      ay: A.y + e.uy * dA + e.ux * off,
      ex: B.x - e.ux * dB - e.uy * off,
      ey: B.y - e.uy * dB + e.ux * off
    })).map((center, index) => ({
      ...center,
      offset: offsets[index],   // 车道中心相对道路中线的横向偏移；内侧最小，向外递增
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
      // 合流看终点切向，分岔看起点切向：弯曲路段两端方向可以不同。
      const startDot = a.ux * b.ux + a.uy * b.uy;
      const endDot = a.endUx * b.endUx + a.endUy * b.endUy;
      if (Math.max(startDot, endDot) < 0.9995) continue;   // 两端都不同向
      for (let la = 0; la < a.laneCenters.length; la++) {
        const ca = a.laneCenters[la];
        for (let lb = 0; lb < b.laneCenters.length; lb++) {
          const cb = b.laneCenters[lb];
          // 合流：终点（停止线）重合 —— 一条车道，排队和净距都要共用
          if (endDot >= 0.9995 && Math.hypot(ca.ex - cb.ex, ca.ey - cb.ey) <= 0.6) {
            ca.peers.push({ edgeId: b.id, lane: lb, shift: a.length - b.length });
            cb.peers.push({ edgeId: a.id, lane: la, shift: b.length - a.length });
          }
          // 分岔：起点（停止线）重合 —— 出路口后共用一小段，只用来避免同时放车
          if (startDot >= 0.9995 && Math.hypot(ca.ax - cb.ax, ca.ay - cb.ay) <= 0.6) {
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
  finalizeGeometry();

  const walk = createWalkNetwork({ nodes, edges, edgeMap, outgoing, key });
  const metro = createMetroNetwork(definition, runtimeBySource, nodes, walk);
  // 轨道弧线（尤其是三次贝塞尔）可能伸出路网节点范围，运行视图必须把它计入全图 bounds。
  for (const line of metro.lines) {
    for (const segment of line.segments) {
      const points = Array.isArray(segment.control)
        ? [...segment.curve.points, ...segment.control]
        : segment.curve.points;
      for (const p of points) {
        bounds.minX = Math.min(bounds.minX, p.x - MARGIN);
        bounds.minY = Math.min(bounds.minY, p.y - MARGIN);
        bounds.maxX = Math.max(bounds.maxX, p.x + MARGIN);
        bounds.maxY = Math.max(bounds.maxY, p.y + MARGIN);
      }
    }
  }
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
  if (edge.curve) {
    // 恰好到达路段终点时直接用停止线距离，避免米/像素换算的浮点尾差。
    const d = sMeters >= edge.length ? edge.endDistPx : Math.min(edge.endDistPx, edge.startDistPx + px);
    const p = curvePointAt(edge.curve, d, c.offset);
    return { x: p.x, y: p.y, angle: p.angle };
  }
  return {
    x: c.ax + edge.ux * px,
    y: c.ay + edge.uy * px,
    angle: Math.atan2(edge.uy, edge.ux)
  };
}

// 从起点路口中心沿有向路段取点。直线与旧公式完全一致，曲线走二次贝塞尔。
function roadPointAt(edge, distancePx, offset = 0) {
  if (edge.curve) return curvePointAt(edge.curve, distancePx, offset);
  const A = nodes[edge.from];
  return {
    x: A.x + edge.ux * distancePx - edge.uy * offset,
    y: A.y + edge.uy * distancePx + edge.ux * offset,
    ux: edge.ux, uy: edge.uy,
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
  // 出口端用出口停止线处切向，入口端用入口停止线处切向；直线时二者就是原来的 ux/uy。
  const fux = fromEdge.endStopUx;
  const fuy = fromEdge.endStopUy;
  const tux = toEdge.startStopUx;
  const tuy = toEdge.startStopUy;
  const dot = fux * tux + fuy * tuy;
  const crs = fux * tuy - fuy * tux;
  const nearlyStraight = dot >= Math.cos(0.35);
  // 多车道转弯或跨车道衔接先顺着进口走出半个车身，避免提前外摆。
  const leadIn = fromEdge.lanes > 1 && (!nearlyStraight || fromLane !== toLane) ? CAR_BODY_PX / 2 : 0;
  const start = leadIn ? { x: p0.x + fux * leadIn, y: p0.y + fuy * leadIn } : p0;
  const chord = Math.hypot(p1.x - start.x, p1.y - start.y);

  let c1, c2;
  if (nearlyStraight) {
    // 近似同向时两条切线可能在远处相交，改用有限长度的 S 形衔接。
    const d = Math.max(2, chord / 3);
    c1 = { x: start.x + fux * d, y: start.y + fuy * d };
    c2 = { x: p1.x - tux * d, y: p1.y - tuy * d };
  } else {
    // 转弯：控制点沿两端切线布置，避免急转时控制点越过切线交点。
    let t = chord * 0.5;
    const rx = tux;
    const ry = tuy;
    const den = fux * (-ry) - fuy * (-rx);
    if (Math.abs(den) > 1e-6) {
      t = ((p1.x - start.x) * (-ry) - (p1.y - start.y) * (-rx)) / den;
    }
    const T = { x: start.x + fux * t, y: start.y + fuy * t };
    const armIn = Math.max(1.5, t);
    const armOut = Math.max(1.5, (p1.x - T.x) * rx + (p1.y - T.y) * ry);
    c1 = { x: start.x + fux * armIn * 0.62, y: start.y + fuy * armIn * 0.62 };
    c2 = { x: p1.x - tux * armOut * 0.62, y: p1.y - tuy * armOut * 0.62 };
  }

  const pts = leadIn ? [p0] : [];
  const divisions = 40;
  for (let i = 0; i <= divisions; i++) pts.push(bezier3(start, c1, c2, p1, i / divisions));
  const N = pts.length - 1;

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
      && Math.abs((p1.x - p0.x) * fuy - (p1.y - p0.y) * fux) < 1e-9,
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
  sweep = [{ ...sweptBox(lanePointAt(from, from.length - halfBody, conn.fromLane), first, from.endStopUx, from.endStopUy), end: halfBody }];
  for (let i = 1; i < conn.pts.length; i++) {
    const a = conn.pts[i - 1];
    const b = conn.pts[i];
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    sweep.push({ ...sweptBox(a, b, Math.cos(angle), Math.sin(angle)), end: conn.cum[i] * M_PER_PX + halfBody });
  }
  sweep.push({ ...sweptBox(last, lanePointAt(to, halfBody, conn.toLane), to.startStopUx, to.startStopUy), end: conn.len + 2 * halfBody });
  connectorSweeps.set(conn, sweep);
  return sweep;
}

// 前车在某段时，后车最多到第一个可能与该段车身扫掠范围相交的位置。
// 取前车当前及后续各段的最严限制，使限位只会随前车前进而向前移动。
function connectorFollowingLimit(conn, frontD) {
  if (conn.straight || frontD === Infinity) return Infinity;
  let limits = connectorFollowingLimits.get(conn);
  if (!limits) {
    const halfBody = CAR_BODY_PX * M_PER_PX / 2;
    const from = edges[conn.fromId];
    const to = edges[conn.toId];
    const approach = -2 * halfBody;
    const sweep = [];
    const addLaneSweep = (edge, lane, offset, begin, end) => {
      for (let d = begin; d < end;) {
        const next = Math.min(d + 0.5 * M_PER_PX, end);
        const a = lanePointAt(edge, offset + d - halfBody, lane);
        const b = lanePointAt(edge, offset + next - halfBody, lane);
        // 曲线上的车身扫掠要随当地切向旋转；直线保持原来的整体方向。
        const ux = edge.curve ? Math.cos(a.angle) : edge.ux;
        const uy = edge.curve ? Math.sin(a.angle) : edge.uy;
        sweep.push({ ...sweptBox(a, b, ux, uy), end: next });
        d = next;
      }
    };
    addLaneSweep(from, conn.fromLane, from.length, approach, halfBody);
    sweep.push(...connectorSweep(conn).slice(1, -1));
    addLaneSweep(to, conn.toLane, -conn.len, conn.len + halfBody, conn.len + 4 * halfBody);
    limits = sweep.map((front, i) => {
      const first = sweep.findIndex((back, j) => j <= i && sweptBoxesOverlap(front, back));
      return { end: front.end, limit: (first === 0 ? approach : sweep[first - 1].end) - 1e-6 };
    });
    for (let i = limits.length - 2; i >= 0; i--) limits[i].limit = Math.min(limits[i].limit, limits[i + 1].limit);
    connectorFollowingLimits.set(conn, limits);
  }
  return limits.find(box => frontD < box.end)?.limit ?? Infinity;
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
    nodes, edges, edgeMap, outgoing, incomingEdges, connectors, roadCurves, metro, walk,
    stationNodes, stationPositions, lineLength, lineY, homeColumns, workColumns, bounds,
    river: definition.river ?? [], parkingSeconds: definition.parkingSeconds ?? 0,
    nodeId, key, pointOf, stationPoint, nearestStation,
    lanePointAt, roadPointAt, getConnector, connPoint, connectorsConflict, connectorClearance, connectorFollowingLimit
  };
}
