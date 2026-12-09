import {
  CAR_LENGTH, ENTRY_CLEARANCE, EXPRESS_SPEED, LOCAL_SPEED, MAX_SPEED, M_PER_PX, RAMP_SPEED, ROAD_SPEC,
  isGroundRoadClass
} from './constants.js';
import { createMetroPlanner } from './metro.js';
import { createNetwork } from './network.js';
import { createRouter } from './routing.js';

export const MIN_EDIT_SPEED = 10 / 3.6;
export const MAX_EDIT_TRAINS = 12;
const GEOMETRY_EPSILON = 1e-7;
const isGround = ({ roadClass }) => isGroundRoadClass(roadClass);
const validId = (id) => Number.isSafeInteger(id) && id >= 0;
const samePair = (road, a, b) => (road.from === a && road.to === b) || (road.from === b && road.to === a);
const validSpeed = (speed) => Number.isFinite(speed) && speed >= MIN_EDIT_SPEED && speed <= MAX_SPEED;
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

export function createNetworkEditor(definition) {
  let draft = structuredClone(definition);
  const past = [];
  const future = [];
  const nextId = (field, items) => items.reduce((id, item) => Math.max(id, item.id + 1), draft[field] ?? 0);
  let nextNodeId = nextId('nextNodeId', draft.nodes);
  let nextRoadId = nextId('nextRoadId', draft.roads);
  let nextStationId = nextId('nextStationId', draft.stations);
  let nextLineId = nextId('nextLineId', draft.lines);

  function commit(update) {
    const next = structuredClone(draft);
    const result = update(next);
    if (result === false) return;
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
    for (const line of doc.lines) line.stationIds = line.stationIds.filter(id => !ids.has(id));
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
      doc.nodes = doc.nodes.filter(n => n.id !== id);
      doc.roads = doc.roads.filter(r => r.from !== id && r.to !== id);
      removeStations(doc, new Set(doc.stations.filter(s => s.nodeId === id).map(s => s.id)));
    }),
    addRoad: (from, to) => commit(doc => {
      const a = getNode(doc, from);
      const b = getNode(doc, to);
      if (from === to) fail('请选择两个不同的路口。', { nodeId: from });
      if (doc.roads.some(r => samePair(r, from, to))) fail('这两个路口之间已有道路。');
      const id = nextRoadId++;
      const [roadClass, speed] = a.express && b.express ? ['expressway', EXPRESS_SPEED] :
        a.express || b.express ? ['ramp', RAMP_SPEED] : ['local', LOCAL_SPEED];
      doc.roads.push({ id, from, to, speed, roadClass, lanes: ROAD_SPEC[roadClass].lanes, walkable: roadClass === 'local' });
      return id;
    }),
    updateRoad: (id, patch) => commit(doc => {
      const r = getRoad(doc, id);
      const { roadClass = r.roadClass, speed = r.speed, walkable = r.walkable } = patch;
      if (!Object.hasOwn(ROAD_SPEC, roadClass)) fail('请选择有效的道路等级。', { roadId: id });
      if (!validSpeed(speed)) fail('限速必须在 10–100 km/h 之间。', { roadId: id });
      if (typeof walkable !== 'boolean') fail('道路步行属性无效。', { roadId: id });
      if (r.roadClass === roadClass && r.speed === speed && r.walkable === walkable) return false;
      Object.assign(r, { roadClass, speed, walkable, lanes: ROAD_SPEC[roadClass].lanes });
    }),
    removeRoad: (id) => commit(doc => {
      getRoad(doc, id);
      doc.roads = doc.roads.filter(r => r.id !== id);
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
    }),
    removeLine: (id) => commit(doc => {
      if (!doc.lines.some(l => l.id === id)) fail('找不到这条地铁线路。', { lineId: id });
      doc.lines = doc.lines.filter(l => l.id !== id);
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
  const segments = roads.map(r => ({ id: r.id, a: nodes.get(r.from), b: nodes.get(r.to) }));
  for (const [i, { id, a, b }] of segments.entries()) {
    for (let j = i + 1; j < segments.length; j++) {
      const { id: otherId, a: c, b: d } = segments[j];
      const s = sideOf(c, a, b), t = sideOf(d, a, b);
      const u = sideOf(a, c, d), v = sideOf(b, c, d);
      if (s === 0 && t === 0 && u === 0 && v === 0 && overlaps(a, b, c, d)) {
        fail('两条地面道路重叠，请移除重复路段。', { roadId: otherId });
      }
      if (s * t < 0 && u * v < 0) {
        fail('两条地面道路相交，请建立共用路口后分段连接。', { roadId: otherId });
      }
    }
    for (const n of nodes.values()) {
      if (!n.express && n.id !== a.id && n.id !== b.id && touches(n, a, b)) {
        fail('地面道路经过未连接的路口，请在该路口将道路分段连接。', { roadId: id, nodeId: n.id });
      }
    }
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
  if (new Set(line.stationIds).size !== line.stationIds.length || line.stationIds.some(id => !stationIds.has(id))) {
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
    if (!Object.hasOwn(ROAD_SPEC, r.roadClass) || !validSpeed(r.speed)) fail('道路等级或限速无效。', target);
    if (typeof r.walkable !== 'boolean') fail('道路步行属性无效。', target);
    if (isGround(r) && (nodes.get(r.from).express || nodes.get(r.to).express)) fail('地面道路不能连接高架路口。', target);
  }

  const { stations, lines, homeColumns, workColumns } = definition;
  for (const columns of [homeColumns, workColumns]) {
    if (!columns.length || columns.some(column => !column.length)) fail('场景缺少居住或工作路口。');
    for (const id of columns.flat()) {
      if (!nodes.has(id)) fail('场景的居住或工作路口不存在。', { nodeId: id });
    }
  }

  const stationIds = new Set();
  const stationNodes = new Set();
  for (const station of stations) {
    const { id, nodeId, name } = station;
    const target = { stationId: id };
    if (!validId(id) || stationIds.has(id)) fail('车站编号无效或重复。', target);
    if (!validName(name)) fail('请输入车站名称。', target);
    checkStationLocation(nodeId, nodes.get(nodeId), id);
    if (stationNodes.has(nodeId)) fail('每个路口只能关联一个地铁站。', { ...target, nodeId });
    stationIds.add(id);
    stationNodes.add(nodeId);
  }
  const lineIds = new Set();
  for (const line of lines) {
    if (!validId(line.id) || lineIds.has(line.id)) fail('地铁线路编号无效或重复。', { lineId: line.id });
    validateLine(line, stationIds, true);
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
