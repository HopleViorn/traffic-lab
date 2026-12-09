import { CAR_LENGTH, ENTRY_CLEARANCE, LOCAL_SPEED, MAX_SPEED, M_PER_PX, ROAD_SPEC } from './constants.js';
import { createNetwork } from './network.js';
import { createRouter } from './routing.js';

export const MIN_EDIT_SPEED = 10 / 3.6;
const isGround = (road) => road.roadClass === 'local' || road.roadClass === 'arterial';
const validId = (id) => Number.isSafeInteger(id) && id >= 0;
const samePair = (road, a, b) => (road.from === a && road.to === b) || (road.from === b && road.to === a);
const validSpeed = (speed) => Number.isFinite(speed) && speed >= MIN_EDIT_SPEED && speed <= MAX_SPEED;
const isAligned = (a, b) => a.x === b.x || a.y === b.y;
const atSamePoint = (a, b) => a.x === b.x && a.y === b.y;

function fail(message, target = {}) {
  throw Object.assign(new Error(message), target);
}

export function createNetworkEditor(definition) {
  let draft = structuredClone(definition);
  const past = [];
  const future = [];
  let nextNodeId = Math.max(draft.nextNodeId ?? 0, 1 + Math.max(-1, ...draft.nodes.map(n => n.id)));
  let nextRoadId = Math.max(draft.nextRoadId ?? 0, 1 + Math.max(-1, ...draft.roads.map(r => r.id)));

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

  function checkPosition(doc, x, y, id) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) fail('请输入有效的路口坐标。');
    if (doc.nodes.some(n => n.id !== id && atSamePoint(n, { x, y }))) {
      fail('这里已有路口。', { nodeId: id });
    }
  }

  return {
    get draft() { return { ...draft, nextNodeId, nextRoadId }; },
    get canUndo() { return past.length > 0; },
    get canRedo() { return future.length > 0; },
    addNode: (x, y) => commit(doc => {
      checkPosition(doc, x, y);
      const id = nextNodeId++;
      doc.nodes.push({ id, x, y, gx: null, gy: null, express: false, locked: false });
      return id;
    }),
    moveNode: (id, x, y) => commit(doc => {
      const n = getNode(doc, id);
      if (n.locked) fail('场景锚点不能移动。', { nodeId: id });
      checkPosition(doc, x, y, id);
      if (atSamePoint(n, { x, y })) return false;
      Object.assign(n, { x, y });
    }),
    removeNode: (id) => commit(doc => {
      if (getNode(doc, id).locked) fail('场景锚点不能删除。', { nodeId: id });
      doc.nodes = doc.nodes.filter(n => n.id !== id);
      doc.roads = doc.roads.filter(r => r.from !== id && r.to !== id);
    }),
    addRoad: (from, to) => commit(doc => {
      const a = getNode(doc, from);
      const b = getNode(doc, to);
      if (a.express || b.express) fail('只能连接地面路口。');
      if (from === to) fail('请选择两个不同的路口。', { nodeId: from });
      if (!isAligned(a, b)) fail('两个路口必须在同一水平线或垂直线上。', { nodeId: to });
      if (doc.roads.some(r => samePair(r, from, to))) fail('这两个路口之间已有道路。');
      const id = nextRoadId++;
      doc.roads.push({ id, from, to, speed: LOCAL_SPEED, roadClass: 'local', lanes: 1, walkable: true, locked: false });
      return id;
    }),
    updateRoad: (id, { roadClass, speed }) => commit(doc => {
      const r = getRoad(doc, id);
      if (r.locked) fail('快速路和匝道不能修改。', { roadId: id });
      roadClass ??= r.roadClass;
      speed ??= r.speed;
      if (!isGround({ roadClass })) fail('请选择支路或主干路。', { roadId: id });
      if (!validSpeed(speed)) fail('限速必须在 10–100 km/h 之间。', { roadId: id });
      if (r.roadClass === roadClass && r.speed === speed) return false;
      Object.assign(r, { roadClass, speed, lanes: ROAD_SPEC[roadClass].lanes });
    }),
    removeRoad: (id) => commit(doc => {
      if (getRoad(doc, id).locked) fail('快速路和匝道不能删除。', { roadId: id });
      doc.roads = doc.roads.filter(r => r.id !== id);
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
  return x >= Math.min(a, b) && x <= Math.max(a, b);
}

function touches(point, a, b) {
  return (a.x === b.x && point.x === a.x && between(point.y, a.y, b.y)) ||
    (a.y === b.y && point.y === a.y && between(point.x, a.x, b.x));
}

function validateGroundGeometry(roads, nodes) {
  for (const r of roads) {
    const a = nodes.get(r.from);
    const b = nodes.get(r.to);
    if (!isAligned(a, b)) fail('地面道路必须是水平或垂直直线。', { roadId: r.id });
    for (const n of nodes.values()) {
      if (!n.express && n.id !== r.from && n.id !== r.to && touches(n, a, b)) {
        fail('道路经过未连接的路口，请在该路口把道路分成两段。', { roadId: r.id, nodeId: n.id });
      }
    }
  }
  const horizontal = roads.filter(r => nodes.get(r.from).y === nodes.get(r.to).y);
  const vertical = roads.filter(r => nodes.get(r.from).x === nodes.get(r.to).x);
  for (const h of horizontal) {
    const a = nodes.get(h.from);
    const b = nodes.get(h.to);
    for (const v of vertical) {
      if ([v.from, v.to].some(id => id === h.from || id === h.to)) continue;
      const c = nodes.get(v.from);
      const d = nodes.get(v.to);
      if (between(c.x, a.x, b.x) && between(a.y, c.y, d.y)) {
        fail('两条地面道路相交，请建立共用路口后分段连接。', { roadId: h.id });
      }
    }
  }
}

function validateDemand(net) {
  const router = createRouter(net);
  const canWalk = (from, to) => router.findWalkPath(from, to, { requireRoads: true });
  const homes = net.homeColumns.flat();
  const works = net.workColumns.flat();
  const nearest = new Map([...homes, ...works].map(id => [id, net.nearestStation(id)]));

  for (const home of homes) {
    for (const work of works) {
      for (const [from, to] of [[home, work], [work, home]]) {
        const a = net.nodes[from].sourceId;
        const b = net.nodes[to].sourceId;
        if (!router.findRoute(from, to, 'free')) fail(`通勤路口 ${a} → ${b} 没有可行的驾车路线。`, { nodeId: a });
        const fromStation = nearest.get(from);
        const toStation = nearest.get(to);
        const walkable = fromStation === toStation ? canWalk(from, to) :
          canWalk(from, net.stationNodes[fromStation]) && canWalk(net.stationNodes[toStation], to);
        if (!walkable) fail(`通勤路口 ${a} → ${b} 缺少可步行的地铁接驳路线。`, { nodeId: a });
      }
    }
  }
}

export function buildEditedNetwork(definition) {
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
    if (isGround(r) && (nodes.get(r.from).express || nodes.get(r.to).express)) fail('地面道路不能连接高架路口。', target);
  }

  const { stationIds, homeColumns, workColumns } = definition;
  for (const columns of [homeColumns, workColumns]) {
    if (!columns.length || columns.some(column => !column.length)) fail('场景缺少居住或工作路口。');
    for (const id of columns.flat()) {
      if (!nodes.has(id)) fail('场景的居住或工作路口不存在。', { nodeId: id });
    }
  }
  const stations = stationIds.map(id => nodes.get(id));
  if (stations.length !== 3 || stations.some((n, i) => !n || n.express ||
    (i > 0 && (n.y !== stations[0].y || n.x <= stations[i - 1].x)))) {
    fail('保留的三座地铁站必须按从左到右的顺序处于同一水平线。');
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
