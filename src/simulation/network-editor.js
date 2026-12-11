import {
  CAR_LENGTH, ENTRY_CLEARANCE, MAX_SPEED, M_PER_PX, MIN_CURVE_RADIUS_PX, ROAD_DEFAULT_SPEEDS, ROAD_SPEC,
  isGroundRoadClass
} from './constants.js';
import {
  bezierPoint, closestCurveParameter, createCurve, cubicSelfIntersects, minimumCurveRadius,
  reverseControl, splitCurveControl, trackKey
} from './geometry.js';
import { createMetroPlanner, STATION_OFFSET } from './metro.js';
import { createNetwork, DESTINATION_KINDS } from './network.js';
import { createRouter } from './routing.js';

export const MIN_EDIT_SPEED = 10 / 3.6;
export const MAX_EDIT_TRAINS = 12;
const GEOMETRY_EPSILON = 1e-7;
const isGround = ({ roadClass }) => isGroundRoadClass(roadClass);
const validId = (id) => Number.isSafeInteger(id) && id >= 0;
const samePair = (road, a, b) => (road.from === a && road.to === b) || (road.from === b && road.to === a);
export const roadSpeedLimit = roadClass => roadClass === 'expressway' ? MAX_SPEED : 100 / 3.6;
const validSpeed = (speed, roadClass) => Number.isFinite(speed) && speed >= MIN_EDIT_SPEED && speed <= roadSpeedLimit(roadClass);
const atSamePoint = (a, b) => a.x === b.x && a.y === b.y;
const validName = (name) => typeof name === 'string' && name.trim().length > 0;
const METRO_PALETTE = [
  '#34d399', '#fb7185', '#fbbf24', '#60a5fa', '#fb923c', '#c084fc',
  '#22d3ee', '#f472b6', '#a3e635', '#f87171', '#a78bfa', '#2dd4bf'
];

function nextMetroColor(lines) {
  const used = new Set(lines.map(line => line.color.toLowerCase()));
  const preset = METRO_PALETTE.find(color => !used.has(color));
  if (preset) return preset;
  // 用互质步长遍历 RGB，避免连续线路落在相邻色值。
  const colorSpace = 0x1000000;
  for (let i = 0; i < colorSpace; i++) {
    const rgb = (0x89a2cf + Math.imul(i, 0x9e3779)) & (colorSpace - 1);
    const color = `#${rgb.toString(16).padStart(6, '0')}`;
    const r = rgb >> 16, g = (rgb >> 8) & 255, b = rgb & 255;
    if (Math.max(r, g, b) >= 170 && Math.max(r, g, b) - Math.min(r, g, b) >= 75 && !used.has(color)) return color;
  }
  for (let rgb = 0; rgb < colorSpace; rgb++) {
    const color = `#${rgb.toString(16).padStart(6, '0')}`;
    if (!used.has(color)) return color;
  }
  fail('所有线路颜色都已使用。');
}

function fail(message, target = {}) {
  throw Object.assign(new Error(message), target);
}

/**
 * 连接限制的自动转换：按两端已知层级把所选等级修正为唯一合法的等级。
 * layers 只包含已知端（true = 高架），新建端点由返回的等级决定层级：
 * - 地面 ↔ 高架：匝道；
 * - 高架 ↔ 高架：快速路；
 * - 地面 ↔ 地面：保留所选地面等级，选高架/匝道时降为地面（快速路→主干路，匝道→支路）；
 * - 一端已知、一端新建：从地面起画快速路会改用匝道，新端随之成为高架。
 */
export function resolveRoadClass(selected, layers) {
  if (!Object.hasOwn(ROAD_SPEC, selected)) fail('请选择有效的道路等级。');
  if (layers.length === 2) {
    if (layers[0] !== layers[1]) return 'ramp';
    if (layers[0]) return 'expressway';
    if (isGroundRoadClass(selected)) return selected;
    return selected === 'expressway' ? 'arterial' : 'local';
  }
  if (layers.length === 1) {
    if (layers[0]) return isGroundRoadClass(selected) ? 'ramp' : selected;
    return isGroundRoadClass(selected) ? selected : 'ramp';
  }
  return selected;
}

const samePoint = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y;
const controlPoints = control => (Array.isArray(control) ? control : control ? [control] : []);

// 端点等价：同一个已有路口，或落在同一坐标的世界点；用来识别“首尾闭合”的环路。
function sameEndpoint(a, b) {
  if (a.node && b.node) return a.node.id === b.node.id;
  if (a.node) return samePoint(a.node, b.point);
  if (b.node) return samePoint(a.point, b.node);
  return samePoint(a.point, b.point);
}

// 编辑期只拒绝几何退化：自交、尖点和离谱的远程手柄。
// 弯道有多急不在这里拦，运行期按曲率限速（见 network.js 的 curveVCap）；
// 但半径必须大于车辆可操纵半径（常量里的 6m 换算成世界像素）。
const MAX_HANDLE_SPAN_RATIO = 40;

function validateControl(a, b, control, target) {
  if (control == null) return;
  // 支持旧二次点与新的三次控制点数组；数组必须是两个有限坐标点。
  if (Array.isArray(control) ? control.length !== 2 : typeof control !== 'object') {
    fail('曲线控制点坐标无效。', target);
  }
  // 显式取两个下标，稀疏数组的空位也会变成 undefined 被检查到。
  const points = Array.isArray(control) ? [control[0], control[1]] : [control];
  if (points.some(p => !p || !Number.isFinite(p.x) || !Number.isFinite(p.y))) {
    fail('曲线控制点坐标无效。', target);
  }
  const chord = Math.hypot(b.x - a.x, b.y - a.y);
  const span = Math.max(...points.flatMap(p => [
    Math.hypot(p.x - a.x, p.y - a.y), Math.hypot(p.x - b.x, p.y - b.y)
  ]));
  const maxSpan = Math.max(MAX_HANDLE_SPAN_RATIO * chord, 4000);
  if (!chord || !Number.isFinite(span) || span > maxSpan
    || minimumCurveRadius(a, b, control) < MIN_CURVE_RADIUS_PX || cubicSelfIntersects(a, b, control)) {
    fail('曲线弯得太急或控制点太远，请减小弯曲幅度。', target);
  }
}

// 存档保存控制点副本，避免外部数组被后续编辑就地改写。
const storeControl = control => (control == null ? null
  : Array.isArray(control)
    ? control.map(p => ({ x: p.x, y: p.y }))
    : { x: control.x, y: control.y });

const sameControl = (a, b) => {
  if (a == null || b == null) return a == null && b == null;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((p, i) => samePoint(p, b[i]));
  return samePoint(a, b);
};

// 三次控制点的第一个手柄属于 from 端、第二个属于 to 端；拖动路口时整体平移，
// 曲线在端点处的切线方向保持不变。旧二次控制点与端点没有绑定关系，保持原样。
function shiftEndpointControls(doc, nodeId, dx, dy) {
  if (!dx && !dy) return;
  const shift = p => ({ x: p.x + dx, y: p.y + dy });
  for (const road of doc.roads) {
    if (!Array.isArray(road.control)) continue;
    if (road.from === nodeId) road.control[0] = shift(road.control[0]);
    if (road.to === nodeId) road.control[1] = shift(road.control[1]);
  }
  const stationIds = doc.stations.filter(s => s.nodeId === nodeId).map(s => s.id);
  if (!stationIds.length) return;
  for (const line of doc.lines) {
    if (!line.controls) continue;
    for (const [key, control] of Object.entries(line.controls)) {
      if (!Array.isArray(control)) continue;
      const [lo, hi] = key.split(':').map(Number);
      if (stationIds.includes(lo)) control[0] = shift(control[0]);
      if (stationIds.includes(hi)) control[1] = shift(control[1]);
    }
  }
}

const stationPoint = node => ({ x: node.x, y: node.y + STATION_OFFSET });
const lineTrackKeys = ids => new Set(ids.slice(1).map((id, i) => trackKey(ids[i], id)));

function retainLineControls(line) {
  if (!line.controls) return;
  const allowed = lineTrackKeys(line.stationIds);
  for (const key of Object.keys(line.controls)) if (!allowed.has(key)) delete line.controls[key];
  if (!Object.keys(line.controls).length) delete line.controls;
}

// 城市路口信号归一：非高架的三臂及以上路口自动设灯（取消停牌），
// 一/两臂地面路口保留显式可选信号，高架节点始终无信号。
// 草稿每次提交后立即归一，编辑器里的勾选状态与运行时 finalizeGeometry 保持一致；
// 因此即使界面明示关闭三臂路口的信号，也会被归一回开灯。
function normalizeSignals(doc) {
  const degree = new Map(doc.nodes.map(n => [n.id, 0]));
  for (const road of doc.roads) {
    if (!isGround(road)) continue;
    if (degree.has(road.from)) degree.set(road.from, degree.get(road.from) + 1);
    if (degree.has(road.to)) degree.set(road.to, degree.get(road.to) + 1);
  }
  for (const n of doc.nodes) {
    n.signalized = !n.express && (n.signalized || degree.get(n.id) >= 3);
  }
}

export function createNetworkEditor(definition) {
  let draft = structuredClone(definition);
  // 自定义路网可以没有 destinations；字段存在但不是数组时按缺省处理，避免编辑器渲染/存档崩溃。
  if (draft.destinations !== undefined && !Array.isArray(draft.destinations)) delete draft.destinations;
  normalizeSignals(draft);
  const past = [];
  const future = [];
  const nextId = (field, items) => items.reduce((id, item) => Math.max(id, item.id + 1), draft[field] ?? 0);
  let nextNodeId = nextId('nextNodeId', draft.nodes);
  let nextRoadId = nextId('nextRoadId', draft.roads);
  let nextStationId = nextId('nextStationId', draft.stations);
  let nextLineId = nextId('nextLineId', draft.lines);

  function commit(update) {
    const next = structuredClone(draft);
    const before = JSON.stringify(draft);
    const result = update(next);
    if (result === false) return;
    normalizeSignals(next);
    // 归一后没有任何净变化（例如尝试关闭三臂路口的灯）不写入历史。
    if (JSON.stringify(next) === before) return;
    past.push(draft);
    future.length = 0;
    draft = next;
    return result;
  }

  function getNode(doc, id) {
    return doc.nodes.find(n => n.id === id) ?? fail('找不到这个路口。', { nodeId: id });
  }

  function getRoad(doc, id) {
    return doc.roads.find(r => r.id === id) ?? fail('找不到这条道路。', { roadId: id });
  }

  function getStation(doc, id) {
    return doc.stations.find(s => s.id === id) ?? fail('找不到这个车站。', { stationId: id });
  }

  function checkStationNode(doc, nodeId, stationId) {
    checkStationLocation(nodeId, doc.nodes.find(n => n.id === nodeId), stationId);
    if (doc.stations.some(s => s.id !== stationId && s.nodeId === nodeId)) {
      fail('每个路口只能关联一个地铁站。', { nodeId, stationId });
    }
  }

  function removeStations(doc, ids) {
    if (!ids.size) return;
    doc.stations = doc.stations.filter(s => !ids.has(s.id));
    for (const line of doc.lines) {
      line.stationIds = line.stationIds.filter(id => !ids.has(id));
      retainLineControls(line);
    }
  }

  function updateRole(doc, node, field, value) {
    if (value === undefined) return false;
    const columns = doc[field];
    if (typeof value !== 'boolean') fail('通勤路口属性无效。', { nodeId: node.id });
    if (columns.some(column => column.includes(node.id)) === value) return false;
    if (!value) {
      doc[field] = columns.map(column => column.filter(id => id !== node.id)).filter(column => column.length);
    } else {
      const column = node.gx == null ? null : columns.find(ids => ids.some(id => getNode(doc, id).gx === node.gx));
      if (column) column.push(node.id);
      else columns.push([node.id]);
    }
    return true;
  }

  function checkPosition(doc, x, y, id) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) fail('请输入有效的路口坐标。');
    if (doc.nodes.some(n => n.id !== id && atSamePoint(n, { x, y }))) {
      fail('这里已有路口。', { nodeId: id });
    }
  }

  // 端点既可以是已有节点 id、世界坐标，也可以落在某条道路上：
  // { roadId, x, y } 表示在该道路的投影点插入新路口（原子分段），之后复用这个节点。
  function endpointOf(doc, value) {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      if (!Number.isFinite(value.x) || !Number.isFinite(value.y)) fail('请输入有效的路口坐标。');
      if (value.roadId != null) {
        return { road: value.roadId, point: { x: value.x, y: value.y }, node: null };
      }
      return { point: { x: value.x, y: value.y }, node: null };
    }
    return { node: getNode(doc, value), point: null };
  }

  // 按投影点把道路分成两段并返回新路口；编号推进走 cursors，便于整笔绘制一次提交。
  function splitRoadAt(doc, roadId, x, y, cursors) {
    const road = getRoad(doc, roadId);
    if (!Number.isFinite(x) || !Number.isFinite(y)) fail('请输入有效的路口坐标。');
    const a = getNode(doc, road.from);
    const b = getNode(doc, road.to);
    if (atSamePoint(a, b)) fail('道路端点重合，无法分段。', { roadId });
    const t = closestCurveParameter(createCurve(a, b, road.control), { x, y });
    if (t <= GEOMETRY_EPSILON || 1 - t <= GEOMETRY_EPSILON) {
      fail('请在道路中间添加路口。', { roadId });
    }
    const { x: px, y: py } = bezierPoint(a, b, road.control, t);
    checkPosition(doc, px, py);

    const id = cursors.node++;
    const tailId = cursors.road++;
    const oldTo = road.to;
    doc.nodes.push({
      id, x: px, y: py, gx: null, gy: null,
      // 高架与匝道的中点也属于高架层，地面道路的中点仍是地面路口。
      express: !isGroundRoadClass(road.roadClass), signalized: false
    });
    // 原道路保留编号、属性和 from→to 方向，缩短到新路口；新增后半段继续到原终点。
    const tail = { ...road, id: tailId, from: id, to: oldTo };
    if (road.control != null) {
      // De Casteljau 拆分保证两段曲线拼起来与原曲线完全重合。
      const [headControl, tailControl] = splitCurveControl(a, b, road.control, t);
      tail.control = storeControl(tailControl);
      road.control = storeControl(headControl);
    }
    doc.roads.push(tail);
    road.to = id;
    return id;
  }

  function appendRoad(doc, a, b, roadClass, cursors) {
    if (a.node && b.node && a.node.id === b.node.id) fail('请选择两个不同的路口。', { nodeId: a.node.id });
    if (!a.node && !b.node && a.road == null && b.road == null && atSamePoint(a.point, b.point)) {
      fail('两个路口不能重合。');
    }
    if (a.node && b.node && doc.roads.some(r => samePair(r, a.node.id, b.node.id))) {
      fail('这两个路口之间已有道路。');
    }
    for (const end of [a, b]) {
      // 落在道路上的端点由 splitRoadAt 自己检查投影点，原始坐标不必再查重。
      if (!end.node && end.road == null) checkPosition(doc, end.point.x, end.point.y);
    }

    // 未指定等级时保留原有推断：两端高架为快速路，一端高架为匝道，否则地面支路。
    // 只有一个已有端点时，新端点按同样的规律补出另一侧；两端都是新点时建地面节点。
    // 落在道路上的端点已知所在层（随被分段道路），也参与等级推断。
    const knownLayer = end => {
      if (end.node) return Boolean(end.node.express);
      if (end.road != null) return !isGroundRoadClass(getRoad(doc, end.road).roadClass);
      return null;
    };
    const layers = [a, b].map(knownLayer).filter(layer => layer !== null);
    // 未指定等级时按既有端点推断；指定了但与两端层级不兼容时自动转换，
    // 例如地面路口接快速路口不管选什么都会落成匝道。
    const inferred = roadClass ?? (layers.length === 2
      ? (layers[0] && layers[1] ? 'expressway' : layers[0] || layers[1] ? 'ramp' : 'local')
      : (layers.some(Boolean) ? 'ramp' : 'local'));
    const selected = resolveRoadClass(inferred, layers);

    const layerOf = (end, index) => {
      if (selected === 'expressway') return true;
      if (isGroundRoadClass(selected)) return false;
      if (end.node) return Boolean(end.node.express);
      if (end.road != null) return !isGroundRoadClass(getRoad(doc, end.road).roadClass);
      // 匝道：已有端点决定另一侧；两端都为空时从地面接到高架。
      return layers.length === 1 ? !layers[0] : index === 1;
    };

    const materialize = (end, index) => {
      if (end.node) return end.node.id;
      // 目标点落在道路上：先原子分段插入路口，再把它当作端点使用。
      if (end.road != null) {
        const id = splitRoadAt(doc, end.road, end.point.x, end.point.y, cursors);
        end.node = getNode(doc, id);
        return id;
      }
      const id = cursors.node++;
      const node = {
        id, x: end.point.x, y: end.point.y, gx: null, gy: null,
        express: layerOf(end, index), signalized: false
      };
      doc.nodes.push(node);
      end.node = node;
      return id;
    };
    const fromId = materialize(a, 0);
    const toId = materialize(b, 1);
    const id = cursors.road++;
    doc.roads.push({
      id, from: fromId, to: toId, speed: ROAD_DEFAULT_SPEEDS[selected], roadClass: selected,
      lanes: ROAD_SPEC[selected].lanes, walkable: isGroundRoadClass(selected)
    });
    return id;
  }

  function applyControlToRoad(doc, id, control) {
    if (control == null) return;
    const road = getRoad(doc, id);
    validateControl(getNode(doc, road.from), getNode(doc, road.to), control, { roadId: id });
    road.control = storeControl(control);
  }

  const stationPointOf = (doc, stationId) => stationPoint(getNode(doc, getStation(doc, stationId).nodeId));

  function metroStationAt(doc, nodeId, cursors) {
    // 地面路口已有车站就复用，否则原子地补一个。
    const existing = doc.stations.find(s => s.nodeId === nodeId);
    if (existing) return existing.id;
    const id = cursors.station++;
    doc.stations.push({ id, nodeId, name: `S${id}` });
    return id;
  }

  function applyTrackControls(doc, line, nodeIds, stationIds, controls) {
    for (let i = 0; i < nodeIds.length - 1; i++) {
      const raw = controls?.[i];
      if (raw == null) continue;
      const from = stationIds[i];
      const to = stationIds[i + 1];
      // 存档与 updateTrackCurve 都以站 ID 小到大为方向；外部传入按路径方向。
      const control = from < to ? raw : reverseControl(raw);
      const lo = Math.min(from, to);
      const hi = Math.max(from, to);
      validateControl(stationPointOf(doc, lo), stationPointOf(doc, hi), control, { lineId: line.id });
      (line.controls ??= {})[trackKey(from, to)] = storeControl(control);
    }
  }

  function appendMetroPath(doc, nodeIds, lineId, controls, anchor, cursors) {
    if (!Array.isArray(nodeIds) || nodeIds.length < 2) fail('地铁线路至少需要两个车站。');
    // 首尾同站表示闭合环路：至少三站，其余站不得重复；延长既有线路时不允许成环。
    const closes = nodeIds.length > 2 && nodeIds[0] === nodeIds.at(-1);
    if (closes && nodeIds.length < 4) fail('环路至少需要三个不同的车站。');
    const body = closes ? nodeIds.slice(0, -1) : nodeIds;
    const duplicate = body.find((id, i) => body.indexOf(id) !== i);
    if (duplicate !== undefined) fail('请选择不同的路口。', { nodeId: duplicate });
    if (controls != null && (!Array.isArray(controls) || controls.length !== nodeIds.length - 1)) {
      fail('曲线控制点数量与轨道分段不一致。');
    }
    for (const nodeId of nodeIds) {
      const node = getNode(doc, nodeId);
      checkStationLocation(nodeId, node, null);
    }
    const stationIds = nodeIds.map(nodeId => metroStationAt(doc, nodeId, cursors));

    if (lineId === undefined || lineId === null) {
      const id = cursors.line++;
      const line = {
        id, name: `M${id + 1}`, color: nextMetroColor(doc.lines),
        stationIds: [...stationIds], trainCount: 2
      };
      doc.lines.push(line);
      applyTrackControls(doc, line, nodeIds, stationIds, controls);
      return id;
    }

    const line = doc.lines.find(l => l.id === lineId) ?? fail('找不到这条地铁线路。', { lineId });
    if (line.stationIds.length === 0) {
      // 兼容旧版先建空线路再连站的流程。
      line.stationIds = [...stationIds];
      applyTrackControls(doc, line, nodeIds, stationIds, controls);
      return line.id;
    }
    if (line.stationIds[0] === line.stationIds.at(-1)) {
      fail('环路不能再延长，请新建一条线路。', { lineId });
    }
    if (closes) fail('延长线路时不能闭合环路。', { lineId });

    const start = line.stationIds[0];
    const end = line.stationIds.at(-1);
    const anchors = anchor === 'from' ? [0] : [0, nodeIds.length - 1];
    const candidates = [];
    for (const index of anchors) {
      const station = stationIds[index];
      const isStart = station === start;
      const isEnd = station === end;
      if (!isStart && !isEnd) continue;
      const others = index === 0 ? stationIds.slice(1) : stationIds.slice(0, -1);
      // 路径方向从端点向外时直接延伸；反向时整段翻转后再接到起点/终点。
      const order = index === 0
        ? (isStart ? others.slice().reverse() : others)
        : (isStart ? others : others.slice().reverse());
      candidates.push({ atStart: isStart, order });
    }
    if (!candidates.length) fail('只能从线路端点向外延伸。', { lineId, nodeId: nodeIds[0] });
    const existing = new Set(line.stationIds);
    const valid = candidates.find(candidate => candidate.order.every(id => !existing.has(id)));
    if (!valid) {
      const stationId = candidates[0].order.find(id => existing.has(id));
      fail('这条线路已经停靠该车站。', { lineId, stationId });
    }
    line.stationIds = valid.atStart
      ? [...valid.order, ...line.stationIds]
      : [...line.stationIds, ...valid.order];
    applyTrackControls(doc, line, nodeIds, stationIds, controls);
    return line.id;
  }

  return {
    get draft() { return { ...draft, nextNodeId, nextRoadId, nextStationId, nextLineId }; },
    get canUndo() { return past.length > 0; },
    get canRedo() { return future.length > 0; },
    addNode: (x, y) => commit(doc => {
      checkPosition(doc, x, y);
      const id = nextNodeId++;
      doc.nodes.push({ id, x, y, gx: null, gy: null, express: false, signalized: false });
      return id;
    }),
    moveNode: (id, x, y) => commit(doc => {
      const n = getNode(doc, id);
      checkPosition(doc, x, y, id);
      if (atSamePoint(n, { x, y })) return false;
      shiftEndpointControls(doc, id, x - n.x, y - n.y);
      Object.assign(n, { x, y });
    }),
    updateNode: (id, { express, signalized, home, work }) => commit(doc => {
      const n = getNode(doc, id);
      let changed = false;
      for (const [field, value] of Object.entries({ express, signalized })) {
        if (value === undefined) continue;
        if (typeof value !== 'boolean') fail('路口属性无效。', { nodeId: id });
        if ((field === 'express' ? Boolean(n.express) : n.signalized) === value) continue;
        n[field] = value;
        changed = true;
      }
      const homeChanged = updateRole(doc, n, 'homeColumns', home);
      const workChanged = updateRole(doc, n, 'workColumns', work);
      return changed || homeChanged || workChanged ? undefined : false;
    }),
    removeNode: (id) => commit(doc => {
      const n = getNode(doc, id);
      updateRole(doc, n, 'homeColumns', false);
      updateRole(doc, n, 'workColumns', false);
      if (doc.destinations) doc.destinations = doc.destinations.filter(d => d.nodeId !== id);
      doc.nodes = doc.nodes.filter(n => n.id !== id);
      doc.roads = doc.roads.filter(r => r.from !== id && r.to !== id);
      removeStations(doc, new Set(doc.stations.filter(s => s.nodeId === id).map(s => s.id)));
    }),
    addRoad: (from, to, roadClass) => commit(doc => {
      const cursors = { node: nextNodeId, road: nextRoadId };
      const id = appendRoad(doc, endpointOf(doc, from), endpointOf(doc, to), roadClass, cursors);
      nextNodeId = cursors.node;
      nextRoadId = cursors.road;
      return id;
    }),
    // 一次性画出折线道路；points 可混用节点 id 与世界坐标，controls 按路径方向
    // 给每段一个三次控制点数组或 null。整条路径成功后才写入一次历史。
    // 末点与路径中某个已有端点重合时表示闭合：回到首点是环线，回到中间点是 ρ 形
    // （保留前面的引线）；两种情况都复用同一个端点，不会新建重复路口。
    addRoadPath: (points, roadClass, controls) => commit(doc => {
      if (!Array.isArray(points) || points.length < 2) fail('道路至少需要两个端点。');
      if (controls != null && (!Array.isArray(controls) || controls.length !== points.length - 1)) {
        fail('曲线控制点数量与道路分段不一致。');
      }
      // 路径绘制时把与既有路口重合的坐标直接吸到该路口，便于首尾闭合与连线。
      const snapExisting = value => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
        const hit = doc.nodes.find(n => n.x === value.x && n.y === value.y);
        return hit ? hit.id : value;
      };
      const endpoints = points.map(value => endpointOf(doc, snapExisting(value)));
      const last = endpoints.length - 1;
      let closeIndex = -1;
      for (let i = 0; i < last; i++) {
        if (sameEndpoint(endpoints[i], endpoints[last])) { closeIndex = i; break; }
      }
      if (closeIndex >= 0) {
        // 环路 / ρ 形的回折段复用同一个端点对象：坐标点物化后就是同一个节点。
        endpoints[last] = endpoints[closeIndex];
        // 闭环至少要有三段（三个不同的路口），ρ 形的环部分同样如此。
        if (last - closeIndex < 3) fail('环路至少需要三个路口。');
      }
      // 除回折点外不允许重复路口；相邻重复由 appendRoad 单独报错。
      const bodyIds = endpoints.slice(0, last).filter(end => end.node).map(end => end.node.id);
      if (new Set(bodyIds).size !== bodyIds.length) {
        fail('请选择不同的路口。', { nodeId: bodyIds.find((id, i) => bodyIds.indexOf(id) !== i) });
      }
      const cursors = { node: nextNodeId, road: nextRoadId };
      const ids = [];
      for (let i = 0; i < endpoints.length - 1; i++) {
        const id = appendRoad(doc, endpoints[i], endpoints[i + 1], roadClass, cursors);
        applyControlToRoad(doc, id, controls?.[i]);
        ids.push(id);
      }
      nextNodeId = cursors.node;
      nextRoadId = cursors.road;
      return ids;
    }),
    updateRoad: (id, patch) => commit(doc => {
      const r = getRoad(doc, id);
      const { roadClass = r.roadClass, walkable = r.walkable } = patch;
      if (!Object.hasOwn(ROAD_SPEC, roadClass)) fail('请选择有效的道路等级。', { roadId: id });
      // 只改等级而未显式给限速时，跟着该等级的默认限速走。
      const speed = patch.speed !== undefined ? patch.speed
        : roadClass !== r.roadClass ? ROAD_DEFAULT_SPEEDS[roadClass] : r.speed;
      if (!validSpeed(speed, roadClass)) {
        const maxKmh = Math.round(roadSpeedLimit(roadClass) * 3.6);
        fail(`限速必须在 ${Math.round(MIN_EDIT_SPEED * 3.6)}–${maxKmh} km/h 之间。`, { roadId: id });
      }
      if (typeof walkable !== 'boolean') fail('道路步行属性无效。', { roadId: id });
      const control = patch.control === undefined ? r.control : patch.control;
      if (control != null) validateControl(getNode(doc, r.from), getNode(doc, r.to), control, { roadId: id });
      if (r.roadClass === roadClass && r.speed === speed && r.walkable === walkable
        && sameControl(control, r.control)) return false;
      Object.assign(r, { roadClass, speed, walkable, lanes: ROAD_SPEC[roadClass].lanes });
      if (control == null) delete r.control;
      else r.control = storeControl(control);
    }),
    removeRoad: (id) => commit(doc => {
      getRoad(doc, id);
      doc.roads = doc.roads.filter(r => r.id !== id);
    }),
    splitRoad: (roadId, x, y) => commit(doc => {
      const cursors = { node: nextNodeId, road: nextRoadId };
      const id = splitRoadAt(doc, roadId, x, y, cursors);
      nextNodeId = cursors.node;
      nextRoadId = cursors.road;
      return id;
    }),
    addStation: (nodeId) => commit(doc => {
      checkStationNode(doc, nodeId);
      const id = nextStationId++;
      doc.stations.push({ id, nodeId, name: `S${id}` });
      return id;
    }),
    updateStation: (id, patch) => commit(doc => {
      const station = getStation(doc, id);
      const { nodeId = station.nodeId, name = station.name } = patch;
      if (!validName(name)) fail('请输入车站名称。', { stationId: id });
      // 仅更新名称时，允许暂留由其他草稿更改造成的无效车站关联。
      if (nodeId !== station.nodeId) checkStationNode(doc, nodeId, id);
      if (nodeId === station.nodeId && name.trim() === station.name) return false;
      Object.assign(station, { nodeId, name: name.trim() });
    }),
    removeStation: (id) => commit(doc => {
      getStation(doc, id);
      removeStations(doc, new Set([id]));
    }),
    addLine: () => commit(doc => {
      const color = nextMetroColor(doc.lines);
      const id = nextLineId++;
      doc.lines.push({ id, name: `M${id + 1}`, color, stationIds: [], trainCount: 2 });
      return id;
    }),
    updateLine: (id, patch) => commit(doc => {
      const line = doc.lines.find(l => l.id === id) ?? fail('找不到这条地铁线路。', { lineId: id });
      const { name = line.name, color = line.color, stationIds = line.stationIds, trainCount = line.trainCount } = patch;
      validateLine({ id, name, color, stationIds, trainCount }, new Set(doc.stations.map(s => s.id)), false);
      if (name.trim() === line.name && color === line.color && trainCount === line.trainCount &&
        stationIds.length === line.stationIds.length && stationIds.every((stationId, i) => stationId === line.stationIds[i])) return false;
      Object.assign(line, { name: name.trim(), color, stationIds: [...stationIds], trainCount });
      retainLineControls(line);
    }),
    updateTrackCurve: (lineId, fromStationId, toStationId, control) => commit(doc => {
      const line = doc.lines.find(l => l.id === lineId) ?? fail('找不到这条地铁线路。', { lineId });
      const key = trackKey(fromStationId, toStationId);
      if (!lineTrackKeys(line.stationIds).has(key)) fail('只能编辑线路上相邻车站之间的轨道。', { lineId });
      // control 以站 ID 小到大为方向，与存档一致；from/to 的先后不影响几何。
      const lo = Math.min(fromStationId, toStationId);
      const hi = Math.max(fromStationId, toStationId);
      if (control == null) {
        if (!line.controls?.[key]) return false;
        delete line.controls[key];
        retainLineControls(line);
      } else {
        validateControl(stationPointOf(doc, lo), stationPointOf(doc, hi), control, { lineId });
        if (line.controls?.[key] && sameControl(line.controls[key], control)) return false;
        (line.controls ??= {})[key] = storeControl(control);
      }
    }),
    // 一次提交多条曲线修改（道路控制点或轨道控制点），无实际变化时不写历史。
    updateCurves: (changes) => commit(doc => {
      if (!Array.isArray(changes) || !changes.length) return false;
      let changed = false;
      for (const change of changes) {
        if (!change || typeof change !== 'object') fail('曲线变更无效。');
        if (change.kind === 'road') {
          const road = getRoad(doc, change.id);
          const control = change.control ?? null;
          if (control != null) validateControl(getNode(doc, road.from), getNode(doc, road.to), control, { roadId: road.id });
          if (sameControl(control, road.control)) continue;
          if (control == null) delete road.control;
          else road.control = storeControl(control);
          changed = true;
        } else if (change.kind === 'track') {
          const line = doc.lines.find(l => l.id === change.lineId) ?? fail('找不到这条地铁线路。', { lineId: change.lineId });
          const key = trackKey(change.from, change.to);
          if (!lineTrackKeys(line.stationIds).has(key)) fail('只能编辑线路上相邻车站之间的轨道。', { lineId: line.id });
          const control = change.control ?? null;
          if (control == null) {
            if (!line.controls?.[key]) continue;
            delete line.controls[key];
            retainLineControls(line);
          } else {
            const lo = Math.min(change.from, change.to);
            const hi = Math.max(change.from, change.to);
            validateControl(stationPointOf(doc, lo), stationPointOf(doc, hi), control, { lineId: line.id });
            if (line.controls?.[key] && sameControl(line.controls[key], control)) continue;
            (line.controls ??= {})[key] = storeControl(control);
          }
          changed = true;
        } else {
          fail('未知的曲线类型。');
        }
      }
      return changed;
    }),
    removeLine: (id) => commit(doc => {
      if (!doc.lines.some(l => l.id === id)) fail('找不到这条地铁线路。', { lineId: id });
      doc.lines = doc.lines.filter(l => l.id !== id);
    }),
    // 旧单段接口保持兼容：只允许从 from 所在的线路端点向外延伸。
    connectMetro: (fromNodeId, toNodeId, lineId) => commit(doc => {
      if (fromNodeId === toNodeId) fail('请选择两个不同的路口。', { nodeId: fromNodeId });
      const cursors = { station: nextStationId, line: nextLineId };
      const id = appendMetroPath(doc, [fromNodeId, toNodeId], lineId, null, 'from', cursors);
      nextStationId = cursors.station;
      nextLineId = cursors.line;
      return id;
    }),
    // 一次性连接整条地铁路径；路径方向可以任意，起端或末端落在既有线路端点时自动向外延长，
    // controls 按传入路径方向逐段给出，存档仍转为站 ID 小到大方向。
    connectMetroPath: (nodeIds, lineId, controls) => commit(doc => {
      if (!Array.isArray(nodeIds) || nodeIds.length < 2) fail('地铁线路至少需要两个车站。');
      const cursors = { station: nextStationId, line: nextLineId };
      const id = appendMetroPath(doc, nodeIds, lineId, controls, 'either', cursors);
      nextStationId = cursors.station;
      nextLineId = cursors.line;
      return id;
    }),
    undo() {
      if (!past.length) return;
      future.push(draft);
      draft = past.pop();
    },
    redo() {
      if (!future.length) return;
      past.push(draft);
      draft = future.pop();
    }
  };
}

function between(x, a, b) {
  return x >= Math.min(a, b) - GEOMETRY_EPSILON && x <= Math.max(a, b) + GEOMETRY_EPSILON;
}

function sideOf(point, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy);
  const dist = (dx / length) * (point.y - a.y) - (dy / length) * (point.x - a.x);
  return Math.abs(dist) <= GEOMETRY_EPSILON ? 0 : Math.sign(dist);
}

function touches(point, a, b) {
  return between(point.x, a.x, b.x) && between(point.y, a.y, b.y) && sideOf(point, a, b) === 0;
}

function overlaps(a, b, c, d) {
  const axis = Math.abs(b.x - a.x) >= Math.abs(b.y - a.y) ? 'x' : 'y';
  const start = Math.max(Math.min(a[axis], b[axis]), Math.min(c[axis], d[axis]));
  const end = Math.min(Math.max(a[axis], b[axis]), Math.max(c[axis], d[axis]));
  return end - start > GEOMETRY_EPSILON;
}

function validateGroundGeometry(roads, nodes) {
  const curves = roads.map(r => {
    const curve = createCurve(nodes.get(r.from), nodes.get(r.to), r.control);
    // 包络必须覆盖完整控制多边形：三次曲线有两个控制点，不能只取一个。
    const hull = [curve.a, ...controlPoints(r.control), curve.b];
    const bounds = Object.fromEntries(['x', 'y'].map(axis => {
      const values = hull.map(point => point[axis]);
      return [axis, [Math.min(...values), Math.max(...values)]];
    }));
    return { id: r.id, ...curve, bounds };
  });
  for (const [i, first] of curves.entries()) {
    let intersection = null;
    for (let j = i + 1; j < curves.length; j++) {
      const second = curves[j];
      if (['x', 'y'].some(axis => first.bounds[axis][1] + GEOMETRY_EPSILON < second.bounds[axis][0]
        || second.bounds[axis][1] + GEOMETRY_EPSILON < first.bounds[axis][0])) continue;
      const shared = [first.a, first.b].find(p => p === second.a || p === second.b);
      const target = { roadId: second.id };
      for (let k = 1; k < first.points.length; k++) {
        const a = first.points[k - 1], b = first.points[k];
        for (let m = 1; m < second.points.length; m++) {
          const c = second.points[m - 1], d = second.points[m];
          const separate = axis => Math.max(a[axis], b[axis]) + GEOMETRY_EPSILON < Math.min(c[axis], d[axis])
            || Math.max(c[axis], d[axis]) + GEOMETRY_EPSILON < Math.min(a[axis], b[axis]);
          if (separate('x') || separate('y')) continue;
          const s = sideOf(c, a, b), t = sideOf(d, a, b);
          const u = sideOf(a, c, d), v = sideOf(b, c, d);
          if (s === 0 && t === 0 && u === 0 && v === 0 && overlaps(a, b, c, d)) {
            fail('两条地面道路重叠，请移除重复路段。', target);
          }
          if ((s * t < 0 && u * v < 0) || (s === 0 && c !== shared && touches(c, a, b))
            || (t === 0 && d !== shared && touches(d, a, b)) || (u === 0 && a !== shared && touches(a, c, d))
            || (v === 0 && b !== shared && touches(b, c, d))) {
            intersection ??= target;
          }
        }
      }
    }
    const { id, a, b, control } = first;
    for (const n of nodes.values()) {
      if (n.express || n === a || n === b) continue;
      if (['x', 'y'].some(axis => !between(n[axis], ...first.bounds[axis]))) continue;
      let hit = touches(n, a, b);
      if (control) {
        const p = bezierPoint(a, b, control, closestCurveParameter(first, n));
        hit = Math.hypot(p.x - n.x, p.y - n.y) < 1e-5;
      }
      if (hit) fail('地面道路经过未连接的路口，请在该路口将道路分段连接。', { roadId: id, nodeId: n.id });
    }
    if (intersection) fail('两条地面道路相交，请建立共用路口后分段连接。', intersection);
  }
}

function checkStationLocation(nodeId, node, stationId) {
  if (!node || node.express) fail('地铁站必须关联存在的地面路口。', { nodeId, stationId });
}

function validateLine(line, stationIds, requireStops) {
  const target = { lineId: line.id };
  if (!validName(line.name)) fail('请输入地铁线路名称。', target);
  if (typeof line.color !== 'string' || line.color.length !== 7 || !/^#[0-9a-f]{6}$/i.test(line.color)) {
    fail('地铁线路颜色必须使用 #RRGGBB 格式。', target);
  }
  if (!Number.isInteger(line.trainCount) || line.trainCount < 1 || line.trainCount > MAX_EDIT_TRAINS) {
    fail(`每条地铁线路须配置 1–${MAX_EDIT_TRAINS} 列车。`, target);
  }
  if (!Array.isArray(line.stationIds) || (requireStops && line.stationIds.length < 2)) {
    fail('每条地铁线路至少需要两个不同的车站。', target);
  }
  const ids = line.stationIds;
  // 首尾同站即闭合环路；其余车站仍须唯一。
  const loop = ids.length > 2 && ids[0] === ids.at(-1);
  if (loop && ids.length < 4) fail('环路至少需要三个不同的车站。', target);
  const unique = loop ? ids.slice(0, -1) : ids;
  if (new Set(unique).size !== unique.length || ids.some(id => !stationIds.has(id))) {
    fail('地铁线路的停靠站不存在或重复。', target);
  }
}

function validateDemand(net) {
  const router = createRouter(net);
  const metro = createMetroPlanner(net);
  const homes = net.homeColumns.flat();
  const works = net.workColumns.flat();

  for (const home of homes) {
    for (const work of works) {
      if (home === work) continue;
      for (const [from, to] of [[home, work], [work, home]]) {
        const a = net.nodes[from].sourceId;
        const b = net.nodes[to].sourceId;
        if (!router.findRoute(from, to, 'free') && !metro.plan(from, to)) {
          fail(`通勤路口 ${a} → ${b} 没有可行的驾车、地铁或步行路线。`, { nodeId: a });
        }
      }
    }
  }
}

export function buildEditedNetwork(definition) {
  if (definition.river !== undefined && (!Array.isArray(definition.river) || definition.river.length < 2
    || definition.river.some(p => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite)))) {
    fail('河道坐标无效。');
  }
  if (definition.parkingSeconds !== undefined
    && (!Number.isFinite(definition.parkingSeconds) || definition.parkingSeconds < 0)) {
    fail('停车接驳用时无效。');
  }
  const nodes = new Map();
  const positions = new Set();
  for (const n of definition.nodes) {
    const target = { nodeId: n.id };
    if (!validId(n.id) || nodes.has(n.id)) fail('路口编号无效或重复。', target);
    if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) fail('路口坐标无效。', target);
    const point = `${n.x},${n.y}`;
    if (positions.has(point)) fail('两个路口不能重合。', target);
    positions.add(point);
    nodes.set(n.id, n);
  }

  const roadIds = new Set();
  const pairs = new Set();
  for (const r of definition.roads) {
    const target = { roadId: r.id };
    if (!validId(r.id) || roadIds.has(r.id)) fail('道路编号无效或重复。', target);
    roadIds.add(r.id);
    if (!nodes.has(r.from) || !nodes.has(r.to) || r.from === r.to) fail('道路缺少两个不同的端点。', target);
    const key = [r.from, r.to].sort((a, b) => a - b).join('>');
    if (pairs.has(key)) fail('同一对路口不能连接多条道路。', target);
    pairs.add(key);
    if (!Object.hasOwn(ROAD_SPEC, r.roadClass) || !validSpeed(r.speed, r.roadClass)) fail('道路等级或限速无效。', target);
    if (typeof r.walkable !== 'boolean') fail('道路步行属性无效。', target);
    if (r.control !== undefined) validateControl(nodes.get(r.from), nodes.get(r.to), r.control, target);
    if (isGround(r) && (nodes.get(r.from).express || nodes.get(r.to).express)) fail('地面道路不能连接高架路口。', target);
  }

  const { stations, lines, homeColumns, workColumns, destinations } = definition;
  // destinations 是可选字段：老存档/自定义路网没有它时保持兼容，存在时必须是有效列表。
  if (destinations !== undefined) {
    if (!Array.isArray(destinations)) fail('目的地定义无效。');
    const destinationNodes = new Set();
    for (const destination of destinations) {
      const target = { nodeId: destination?.nodeId };
      if (!destination || !validName(destination.name) || !DESTINATION_KINDS.includes(destination.kind)
        || !nodes.has(destination.nodeId)) {
        fail('目的地必须关联有效的路口、名称和类型。', target);
      }
      if (destinationNodes.has(destination.nodeId)) fail('同一路口不能重复定义为目的地。', target);
      destinationNodes.add(destination.nodeId);
    }
  }
  for (const columns of [homeColumns, workColumns]) {
    if (!columns.length || columns.some(column => !column.length)) fail('场景缺少居住或工作路口。');
    for (const id of columns.flat()) {
      if (!nodes.has(id)) fail('场景的居住或工作路口不存在。', { nodeId: id });
    }
  }

  const stationIds = new Set();
  const stationLocations = new Map();
  const stationNodes = new Set();
  for (const station of stations) {
    const { id, nodeId, name } = station;
    const target = { stationId: id };
    if (!validId(id) || stationIds.has(id)) fail('车站编号无效或重复。', target);
    if (!validName(name)) fail('请输入车站名称。', target);
    checkStationLocation(nodeId, nodes.get(nodeId), id);
    if (stationNodes.has(nodeId)) fail('每个路口只能关联一个地铁站。', { ...target, nodeId });
    stationIds.add(id);
    stationLocations.set(id, stationPoint(nodes.get(nodeId)));
    stationNodes.add(nodeId);
  }
  const lineIds = new Set();
  for (const line of lines) {
    const target = { lineId: line.id };
    if (!validId(line.id) || lineIds.has(line.id)) fail('地铁线路编号无效或重复。', target);
    validateLine(line, stationIds, true);
    if (line.controls !== undefined) {
      if (!line.controls || typeof line.controls !== 'object' || Array.isArray(line.controls)) {
        fail('轨道曲线定义无效。', target);
      }
      const keys = lineTrackKeys(line.stationIds);
      for (const [key, control] of Object.entries(line.controls)) {
        if (!keys.has(key)) fail('轨道曲线需要关联线路上的相邻车站。', target);
        const [a, b] = key.split(':').map(id => stationLocations.get(Number(id)));
        validateControl(a, b, control, target);
      }
    }
    lineIds.add(line.id);
  }

  validateGroundGeometry(definition.roads.filter(isGround), nodes);
  const net = createNetwork(definition);
  for (const e of net.edges) {
    if ((e.lenPx - e.inDist - e.outDist) * M_PER_PX < CAR_LENGTH + ENTRY_CLEARANCE) {
      fail('道路太短，两端停止线之间没有足够的行车空间。', { roadId: e.roadId });
    }
  }
  validateDemand(net);
  return net;
}
