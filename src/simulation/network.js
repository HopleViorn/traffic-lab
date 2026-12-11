import {
  MARGIN, M_PER_PX, MAX_SPEED, ROAD_DEFAULT_SPEEDS,
  ROAD_SPEC, CROSSWALK_W, STOP_GAP, CURB_PAD, PLAZA_R, CAR_BODY_PX, CAR_BODY_W_PX, SIGNAL_CYCLE, isGroundRoadClass
} from './constants.js';
import { createMetroNetwork } from './metro.js';
import { createWalkNetwork } from './walk.js';
import { createCurve, curvePointAt, minimumCurveRadius, reverseControl, reverseCurve } from './geometry.js';
import { clamp, lerp } from './utils.js';

const gridKey = (gx, gy) => `${gx},${gy}`;
const JUNCTION_MARGIN_PX = 0.25;

// 弯道路段的舒适过弯速度 v = sqrt(a·R)（a≈2m/s²），低于限速时才限速；直线路段没有该字段。
// 半径超过 300m 的弯道按道路限速通过，不再额外限速。
const CURVE_CAP_MIN_RADIUS_M = 300;
function curveSpeedCap(a, b, control, speed) {
  if (!control) return undefined;
  const radiusM = minimumCurveRadius(a, b, control) * M_PER_PX;
  if (!Number.isFinite(radiusM) || radiusM >= CURVE_CAP_MIN_RADIUS_M) return undefined;
  const cap = clamp(Math.sqrt(2 * radiusM), 4.2, speed);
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

export const DESTINATION_KINDS = Object.freeze(['market', 'school', 'park', 'leisure']);

// 世界坐标 1px = 1.5625m。城市按真实尺度从头布局，而不是把旧小城整体放大：
// 东西约 5.0km、南北约 4.0km，最远两个道路节点约 6.3km。
// 河流东西向穿过城市，北岸是老城商业与居住，南岸是中央商务区和南部就业，
// 三座地面桥连接两岸：主通勤桥单车道，西桥单车道，东桥双车道作为替代路线。
export function createDefaultNetworkDefinition() {
  const nodes = [];
  const roads = [];
  const ground = new Map();
  const elevated = new Map();
  const byClass = ROAD_DEFAULT_SPEEDS;
  const nodeAt = (point, express = false) => {
    const [x, y] = point;
    const layer = express ? elevated : ground;
    const key = gridKey(x, y);
    if (!layer.has(key)) {
      layer.set(key, nodes.length);
      nodes.push({ id: nodes.length, x, y, express, signalized: false, signalOffset: (x / 55 + y / 67) % SIGNAL_CYCLE });
    }
    return layer.get(key);
  };
  const add = (from, to, roadClass, name, options = {}) => {
    const control = options.control ?? null;
    roads.push({
      id: roads.length, from, to, roadClass, name, speed: byClass[roadClass],
      walkable: isGroundRoadClass(roadClass),
      lanes: options.lanes ?? ROAD_SPEC[roadClass].lanes,
      ...(control ? { control } : {})
    });
  };
  const corridor = (roadClass, points, name, options = {}) => {
    const ids = points.map(point => nodeAt(point, roadClass === 'expressway'));
    for (let i = 1; i < ids.length; i++) {
      add(ids[i - 1], ids[i], roadClass, name, { lanes: options.lanes, control: options.controls?.[i - 1] });
    }
  };
  const link = (a, b, roadClass, name, options = {}) => {
    add(nodeAt(a, roadClass === 'expressway'), nodeAt(b, roadClass === 'expressway'), roadClass, name, options);
  };

  // 用 Catmull-Rom 切线生成每段三次曲线的两个手柄：曲线穿过每个节点，端点切向连续。
  const controlPoint = (p, q) => ({ x: (q[0] - p[0]) / 6, y: (q[1] - p[1]) / 6 });
  const smoothControls = points => points.slice(1).map((b, i) => {
    const a = points[i];
    const prev = points[i - 1] ?? a;
    const next = points[i + 2] ?? b;
    const t0 = controlPoint(prev, b);
    const t1 = controlPoint(a, next);
    return [{ x: a[0] + t0.x, y: a[1] + t0.y }, { x: b[0] - t1.x, y: b[1] - t1.y }];
  });

  // ---------- 北岸：西住宅、老城商业、东北住宅 ----------
  // 北环地面主干路（y=300），贯穿西住宅、老城北缘与东北住宅。
  const northBelt = [[280, 300], [560, 300], [840, 300], [1200, 300], [1500, 300],
    [1800, 300], [2120, 300], [2400, 300], [2760, 300], [3160, 300]];
  corridor('arterial', northBelt, '北环大道');

  // 西北住宅：两排街坊，纵向支路在 y=880 处收进老城。
  for (const x of [280, 560, 840]) link([x, 300], [x, 880], 'local', '西苑街');
  link([280, 880], [560, 880], 'collector', '西苑南路');
  link([560, 880], [840, 880], 'collector', '西苑南路');

  // 老城商业：3×2 街坊，市场街贯穿东西；中央大街直对主通勤桥。
  for (const x of [1000, 1240, 1480]) link([x, 880], [x, 1120], 'local', '老城巷');
  link([1000, 880], [1240, 880], 'collector', '老城北街');
  link([1240, 880], [1480, 880], 'collector', '老城北街');
  link([1000, 1120], [1240, 1120], 'collector', '老城市场街');
  link([1240, 1120], [1480, 1120], 'collector', '老城市场街');
  link([840, 880], [1000, 880], 'collector', '西苑东路');

  // 东北住宅：3×2 街坊，东缘一条南北向支路接到滨河路。
  for (const x of [2120, 2400, 2760]) link([x, 300], [x, 700], 'local', '东苑街');
  link([2120, 700], [2400, 700], 'collector', '东苑南路');
  link([2400, 700], [2760, 700], 'collector', '东苑南路');
  link([3160, 300], [3160, 700], 'local', '东堤街');

  // 弯曲滨河路：节点沿海岸线布置，再用连续切线拟合河道弯曲。
  const northBank = [[240, 1315], [620, 1360], [1000, 1310], [1240, 1285], [1600, 1235],
    [2120, 1301], [2400, 1365], [2760, 1320], [3160, 1268]];
  corridor('arterial', northBank, '北岸滨河路', { controls: smoothControls(northBank) });

  // 放射路：住宅与老城通过弯曲支路接滨河路/北环。
  link([240, 1315], [280, 880], 'collector', '西堤路', {
    control: [{ x: 250, y: 1150 }, { x: 262, y: 1010 }]
  });
  link([560, 880], [620, 1360], 'collector', '西苑放射路', {
    control: [{ x: 610, y: 1050 }, { x: 648, y: 1210 }]
  });
  link([1000, 1120], [1000, 1310], 'collector', '老城西巷', {
    control: [{ x: 978, y: 1170 }, { x: 972, y: 1250 }]
  });
  link([1240, 1120], [1240, 1285], 'arterial', '中央大街', { lanes: 2 });
  link([1480, 1120], [1600, 1235], 'collector', '老城东巷', {
    control: [{ x: 1520, y: 1150 }, { x: 1568, y: 1200 }]
  });
  link([1240, 880], [1200, 300], 'arterial', '老城北放射路', {
    control: [{ x: 1170, y: 700 }, { x: 1172, y: 470 }]
  });
  link([1480, 880], [1500, 300], 'collector', '老城东北放射路', {
    control: [{ x: 1532, y: 700 }, { x: 1528, y: 470 }]
  });
  for (const [from, to] of [
    [[2120, 700], [2120, 1301]], [[2400, 700], [2400, 1365]], [[2760, 700], [2760, 1320]]
  ]) {
    link(from, to, 'arterial', '东苑放射路', {
      control: [{ x: from[0] + 22, y: 950 }, { x: to[0] + 26, y: 1150 }]
    });
  }
  link([3160, 700], [3160, 1268], 'collector', '东堤放射路', {
    control: [{ x: 3182, y: 900 }, { x: 3178, y: 1100 }]
  });

  // ---------- 南岸：中央商务区、西南与东南住宅 ----------
  const southCols = [320, 620, 920, 1240, 1600, 1960, 2320, 2640, 2960];
  corridor('arterial', southCols.map(x => [x, 1720]), '南岸大道');
  corridor('arterial', southCols.map(x => [x, 2200]), '南港大道');
  for (const x of [320, 620, 920]) link([x, 1720], [x, 2200], 'local', '南苑街');
  for (const x of [2320, 2640, 2960]) link([x, 1720], [x, 2200], 'local', '科苑街');
  for (const x of [1240, 1600, 1960]) {
    link([x, 1720], [x, 1960], 'collector', '商务街');
    link([x, 1960], [x, 2200], 'collector', '商务街');
  }
  link([1240, 1960], [1600, 1960], 'collector', '商务北街');
  link([1600, 1960], [1960, 1960], 'collector', '商务北街');

  const southBank = [[240, 1565], [620, 1610], [1000, 1560], [1240, 1535], [1600, 1485],
    [2120, 1551], [2400, 1615], [2760, 1570], [3160, 1518]];
  corridor('arterial', southBank, '南岸滨河路', { controls: smoothControls(southBank) });

  for (const [from, to, control] of [
    [[240, 1565], [320, 1720], [{ x: 250, y: 1610 }, { x: 282, y: 1670 }]],
    [[1000, 1560], [920, 1720], [{ x: 992, y: 1615 }, { x: 968, y: 1670 }]],
    [[2120, 1551], [1960, 1720], [{ x: 2082, y: 1600 }, { x: 2016, y: 1668 }]],
    [[2760, 1570], [2640, 1720], [{ x: 2722, y: 1618 }, { x: 2672, y: 1672 }]],
    [[3160, 1518], [2960, 1720], [{ x: 3108, y: 1580 }, { x: 3032, y: 1660 }]]
  ]) link(from, to, 'collector', '南岸放射路', { control });

  // 桥头直连：主桥两端保持直线，避免进桥前出现急弯。
  link([620, 1610], [620, 1720], 'collector', '西桥引道');
  link([1240, 1535], [1240, 1720], 'arterial', '主桥引道', { lanes: 2 });
  link([1600, 1485], [1600, 1720], 'arterial', '滨河大道', { lanes: 2 });
  link([2400, 1615], [2320, 1720], 'collector', '东桥引道');

  // ---------- 三座跨河桥 ----------
  // 主通勤桥每个方向只有一条车道，桥头设信号；两岸住宅的车流在此汇聚，形成真实排队。
  link([620, 1360], [620, 1610], 'collector', '西桥', { lanes: 1 });
  link([1240, 1285], [1240, 1535], 'collector', '主通勤桥', { lanes: 1 });
  link([2400, 1365], [2400, 1615], 'arterial', '东桥', { lanes: 2 });
  for (const point of [[620, 1360], [620, 1610], [1240, 1285], [1240, 1535], [2400, 1365], [2400, 1615]]) {
    nodes[nodeAt(point)].signalized = true;
  }

  // 桥头在上面已显式设为信号。其余三臂及以上地面路口在 finalizeGeometry 里统一
  // 自动设灯（取消停牌）；桥头灯是显式设置的子集，不会被覆盖。

  // ---------- 简化外环：四角斜段，经四条匝道接地面 ----------
  const ring = [[60, 220], [220, 60], [3220, 60], [3380, 220],
    [3380, 2460], [3220, 2620], [220, 2620], [60, 2460]];
  corridor('expressway', [...ring, ring[0]], '外环快速路');
  for (const [high, surface] of [
    [[220, 60], [280, 300]], [[3220, 60], [3160, 300]],
    [[220, 2620], [320, 2200]], [[3220, 2620], [2960, 2200]]
  ]) add(nodeAt(high, true), nodeAt(surface), 'ramp', '外环匝道');

  // ---------- 地铁：两条线路都直接跨越两岸居住—就业 ----------
  const stations = [];
  const stationByNode = new Map();
  const station = (point, name) => {
    const nodeId = nodeAt(point);
    if (!stationByNode.has(nodeId)) {
      const id = stations.length;
      stations.push({ id, nodeId, name });
      stationByNode.set(nodeId, id);
    }
    return stationByNode.get(nodeId);
  };
  const m1 = [
    [[560, 300], '西北苑'], [[840, 880], '老城北'], [[1240, 1120], '老城中心'],
    [[1240, 1720], '中央商务区'], [[1600, 1720], '商务中心'], [[1960, 1720], '商务东'],
    [[1960, 2200], '南岸东'], [[1240, 2200], '南岸中'], [[620, 2200], '南岸西']
  ].map(([point, name]) => station(point, name));
  const m2 = [
    [[280, 300], '西湖北'], [[840, 880], '老城北'], [[1240, 1120], '老城中心'],
    [[1600, 1235], '滨江公园'], [[2120, 700], '东苑'], [[2400, 700], '东岸公园'],
    [[2760, 1320], '东堤'], [[2640, 1720], '科创园'], [[2960, 2200], '东南苑']
  ].map(([point, name]) => station(point, name));
  // 站距约 0.4–1.2km，多数车站落在居住/就业锚点；M1 6 列、M2 6 列车，间隔约 3.8/3.9 分钟。
  const lines = [
    { id: 0, name: 'M1 跨河通勤线', color: '#38bdf8', stationIds: m1, trainCount: 6 },
    { id: 1, name: 'M2 东西联络线', color: '#c084fc', stationIds: m2, trainCount: 6 }
  ];

  const columns = groups => groups.map(group => group.map(point => nodeAt(point)));
  const homeColumns = columns([
    [[280, 300], [560, 300], [840, 300], [280, 880], [560, 880], [840, 880]],
    [[2120, 300], [2400, 300], [2760, 300], [2120, 700], [2400, 700], [2760, 700]],
    [[320, 1720], [620, 1720], [920, 1720], [320, 2200], [620, 2200], [920, 2200]],
    [[2320, 2200], [2640, 2200], [2960, 2200]]
  ]);
  const workColumns = columns([
    [[1000, 880], [1240, 880], [1480, 880], [1000, 1120], [1240, 1120], [1480, 1120]],
    [[1240, 1720], [1600, 1720], [1960, 1720], [1240, 2200], [1600, 2200], [1960, 2200]],
    [[2320, 1720], [2640, 1720], [2960, 1720], [2960, 2200]]
  ]);

  // 6–10 个显式目的地，分布在老城、滨河、中央商务区、住宅区与东南科创园。
  const destinations = [
    ['老城集市', [1240, 1120], 'market'],
    ['老城剧院', [1000, 880], 'leisure'],
    ['滨江公园', [1600, 1235], 'park'],
    ['西苑学校', [560, 300], 'school'],
    ['中央公园', [1600, 1720], 'park'],
    ['河畔集市', [620, 1610], 'market'],
    ['科创中心', [2640, 1720], 'leisure'],
    ['南岸小学', [620, 2200], 'school'],
    ['东岸运动公园', [2400, 700], 'leisure']
  ].map(([name, point, kind]) => ({ nodeId: nodeAt(point), name, kind }));

  // ---------- 街区支路加密 ----------
  // 上面几条主次干路留下 400–900m 的大街坊，这里用 120–300m 的短支路把它们细分。
  // 只新增直街，并在既有直路中间按坐标原子拆分出新路口：先拆路再把节点接上，
  // 任何时刻都不会出现“道路跨过无共用路口的节点”或悬空端点。
  // 既有路口按坐标复用，节点编号只追加，原有 A 路口、车站与桥位全部保持不变。
  const splitStreetAt = (x, y) => {
    const at = { x, y };
    for (let i = 0; i < roads.length; i++) {
      const road = roads[i];
      if (road.roadClass === 'expressway' || road.roadClass === 'ramp' || road.control) continue;
      const A = nodes[road.from];
      const B = nodes[road.to];
      const dx = B.x - A.x;
      const dy = B.y - A.y;
      const len = Math.hypot(dx, dy);
      if (!len) continue;
      // 点在直线上且严格落在两端之间，才是需要新建路口的既有路段。
      if (Math.abs(((x - A.x) * dy - (y - A.y) * dx) / len) > 1e-6) continue;
      const t = ((x - A.x) * dx + (y - A.y) * dy) / (len * len);
      if (t <= 1e-6 || t >= 1 - 1e-6) continue;
      const mid = nodeAt([x, y]);
      roads.splice(i, 1);
      roads.push({ ...road, to: mid });
      roads.push({ ...road, id: roads.length, from: mid });
      return mid;
    }
    throw new Error(`街区支路无法接入 ${x},${y}：没有可拆分的直线地面道路`);
  };

  // 西北住宅（西苑）：把 440m 宽的街坊切到约 220m，再横穿一条中街。
  for (const [x, y] of [[280, 590], [560, 590], [840, 590],
    [420, 300], [700, 300], [420, 880], [700, 880]]) splitStreetAt(x, y);
  for (const [a, b] of [
    [[280, 590], [420, 590]], [[420, 590], [560, 590]],
    [[560, 590], [700, 590]], [[700, 590], [840, 590]]
  ]) link(a, b, 'local', '西苑中街');
  link([420, 300], [420, 590], 'local', '西苑一巷');
  link([420, 590], [420, 880], 'local', '西苑一巷');
  link([700, 300], [700, 590], 'local', '西苑二巷');
  link([700, 590], [700, 880], 'local', '西苑二巷');

  // 老城商业：在两条纵向老城巷之间加石板街与书院街，形成 290m 见方的街坊。
  for (const [x, y] of [[1120, 880], [1360, 880], [1120, 1120], [1360, 1120]]) splitStreetAt(x, y);
  link([1120, 880], [1120, 1120], 'local', '老城石板街');
  link([1360, 880], [1360, 1120], 'local', '老城书院街');

  // 东北住宅（东苑）：一条北街加一条巷子，街区约 220m × 310m。
  for (const [x, y] of [[2260, 300], [2260, 700], [2120, 500], [2400, 500], [2760, 500]]) splitStreetAt(x, y);
  link([2120, 500], [2260, 500], 'local', '东苑北街');
  link([2260, 500], [2400, 500], 'local', '东苑北街');
  link([2400, 500], [2760, 500], 'local', '东苑北街');
  link([2260, 300], [2260, 500], 'local', '东苑一巷');
  link([2260, 500], [2260, 700], 'local', '东苑一巷');

  // 南岸大型住宅（南苑）：一条西巷和一条中街，把 470m × 750m 的街坊切成 230m 宽。
  for (const [x, y] of [[470, 1720], [470, 2200]]) splitStreetAt(x, y);
  link([470, 1720], [470, 2200], 'local', '南苑西巷');
  for (const [x, y] of [[320, 1960], [620, 1960], [920, 1960], [470, 1960]]) splitStreetAt(x, y);
  link([320, 1960], [470, 1960], 'local', '南苑中街');
  link([470, 1960], [620, 1960], 'local', '南苑中街');
  link([620, 1960], [920, 1960], 'local', '南苑中街');

  // 南岸商务区：三条纵向短街把 500m 街坊收窄到 250m，中街把 750m 长的街坊一分为二。
  for (const [x, y] of [[1080, 1720], [1080, 2200],
    [1420, 1720], [1420, 2200], [1420, 1960],
    [2120, 1720], [2120, 2200]]) splitStreetAt(x, y);
  link([1080, 1720], [1080, 2200], 'collector', '商务西街');
  link([1420, 1720], [1420, 1960], 'collector', '商务中街');
  link([1420, 1960], [1420, 2200], 'collector', '商务中街');
  link([2120, 1720], [2120, 2200], 'collector', '商务东街');
  for (const [x, y] of [[1080, 1960], [2120, 1960], [2320, 1960]]) splitStreetAt(x, y);
  link([920, 1960], [1080, 1960], 'collector', '商务北街');
  link([1080, 1960], [1240, 1960], 'collector', '商务北街');
  link([1960, 1960], [2120, 1960], 'collector', '商务北街');
  link([2120, 1960], [2320, 1960], 'collector', '商务北街');

  // 东南科创片区：科苑街之间再补两条支路，街坊从 500m 收到 250m。
  for (const [x, y] of [[2480, 1720], [2480, 2200], [2800, 1720], [2800, 2200]]) splitStreetAt(x, y);
  link([2480, 1720], [2480, 2200], 'local', '科苑西街');
  link([2800, 1720], [2800, 2200], 'local', '科苑东街');

  // 河道东西向贯穿全城，南北摆动形成弯曲水岸；桥位在 x=620/1240/2400 附近。
  const river = [[0, 1480], [300, 1430], [650, 1490], [1000, 1435], [1350, 1375],
    [1700, 1350], [2050, 1410], [2360, 1490], [2750, 1445], [3100, 1385], [3440, 1410]];
  // 方式选择计入寻位及停车后步行；车辆行驶时间仍由实际路况决定。
  // 480s 代表到达后寻位、停车并步行到目的地的总耗时（不进入实际驾驶计时），
  // 让跨河通勤在地铁与驾车之间有可比的两种选择，而不是让免费停车把地铁压成摆设。
  const parkingSeconds = 480;
  return { nodes, roads, homeColumns, workColumns, destinations, stations, lines, river, parkingSeconds };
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
  // 目的地是显式定义的真实目的地；存档/自定义路网可以没有 destinations。
  const destinations = (definition.destinations ?? [])
    .map(d => ({ ...d, nodeId: runtimeBySource.get(d.nodeId) }))
    .filter(d => d.nodeId != null);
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
  // 车行道宽随这条路的实际车道数变化（存档可能少于等级默认值），
  // 不能沿用 ROAD_SPEC.width 把 1 车道主干路仍画成 13m 宽、每条 6.5m。
  const laneWidth = spec.laneWidth;
  const width = 2 * lanes * laneWidth;
  const corridor = width + 2 * spec.sidewalk;
  const reverse = reverseCurve(curve);
  // 急弯按曲率限速：画得再急也能应用，车辆会自然减速通过。
  const curveVCap = curveSpeedCap({ x: a.x, y: a.y }, { x: b.x, y: b.y }, control, speed);

  const baseProps = {
    roadId,
    length: lenPx * M_PER_PX,   // finalizeGeometry 会用箱体边界重算
    lenPx,
    speed, roadClass, name, lanes, walkable,
    curveVCap,
    width, corridor, laneWidth,
    halfWidth: width / 2,
    laneOff: laneWidth / 2,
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
 * 车道宽是等级常量（3–3.5m），与这条路的实际车道数无关；
 * 第 i 条车道中心 = laneWidth×(i+0.5)，单车道时就是半个车道宽。
 * 少车道道路的车行道宽在 addRoad 里按 2×lanes×laneWidth 收窄，不会把车道撑宽。
 */
function laneOffsetsFor(spec, lanes) {
  const count = Math.max(1, Math.round(lanes) || 1);
  const offsets = [];
  for (let i = 0; i < count; i++) offsets.push(spec.laneWidth * (i + 0.5));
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

// 停止线到路口中心的距离：铺装边缘 + 斑马线 + 间隙（全部以米换算成世界像素）。
function stopDistance(node, ux, uy) {
  if (node.express) return PLAZA_R + 1.0 / M_PER_PX;
  const m = node.signalized ? CROSSWALK_W + STOP_GAP : STOP_GAP;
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
    // 城市路口取消停牌：非高架的三臂及以上路口一律自动设灯；只有一/两臂的路口
    // 保留显式可选的信号（例如端点设灯），高架节点始终无信号。
    n.signalized = !n.express && (n.signalized || n.degree >= 3);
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
    stationNodes, stationPositions, lineLength, lineY, homeColumns, workColumns, destinations, bounds,
    river: definition.river ?? [], parkingSeconds: definition.parkingSeconds ?? 0,
    nodeId, key, pointOf, stationPoint, nearestStation,
    lanePointAt, roadPointAt, getConnector, connPoint, connectorsConflict, connectorClearance, connectorFollowingLimit
  };
}
