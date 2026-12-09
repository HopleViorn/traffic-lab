import { M_PER_PX, MAX_SPEED, SIDEWALK_OFFSET, GREEN, ALL_RED, STOP_SIGN_WAIT } from './constants.js';

const SIGNAL_RED = GREEN + 2 * ALL_RED;
const EXPECTED_SIGNAL_WAIT = (SIGNAL_RED / (2 * (GREEN + ALL_RED))) * (SIGNAL_RED / 2);

// 寻路只读路网；拥堵信息由当前仿真实例提供。
export function createRouter(net, random = Math.random, carsOnEdge = () => []) {
  const { nodes, edges, edgeMap, outgoing } = net;
  const pointOf = net.pointOf;
  const key = net.key;

function heuristic(nodeA, dest) {
  const a = nodes[nodeA];
  const b = nodes[dest];
  return Math.hypot(a.x - b.x, a.y - b.y) * M_PER_PX / MAX_SPEED;
}

function averageSpeed(edge) {
  const cars = carsOnEdge(edge.id);
  if (!cars.length) return edge.speed;
  let sum = 0;
  for (const c of cars) sum += c.v;
  return sum / cars.length;
}

function angleOf(edge) {
  const a = nodes[edge.from];
  const b = nodes[edge.to];
  return Math.atan2(b.y - a.y, b.x - a.x);
}

function turnPenalty(a, b) {
  const da = angleOf(a);
  const db = angleOf(b);
  const diff = Math.abs(((db - da + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
  if (diff < 0.35) return 0;
  if (diff < 1.2) return 0.6;
  if (diff < 2.4) return 1.8;
  return 10;
}

function edgeCost(edge, mode, incoming) {
  const free = edge.length / edge.speed;
  let cost = free;
  if (mode === 'congestion') {
    const avg = averageSpeed(edge);
    const cong = Math.max(0, 1 - avg / edge.speed);
    cost = free * (1 + 2.5 * cong * cong) + 0.02 + random() * 0.02;
  }
  if (incoming) {
    cost += turnPenalty(incoming, edge);
    if (mode === 'congestion') {
      const node = nodes[edge.from];
      if (node.signalized) cost += EXPECTED_SIGNAL_WAIT;
      else if (!node.express) cost += STOP_SIGN_WAIT;
      const conn = net.getConnector(incoming.id, edge.id);
      cost += conn.len / Math.max(1, conn.vCap);
    }
  }
  return cost;
}

function aStar(startEdges, dest, mode, startEdgeIsCurrent) {
  const open = [];
  const g = new Map();
  const came = new Map();

  for (const e of startEdges) {
    const c = startEdgeIsCurrent ? 0 : edgeCost(e, mode, null);
    g.set(e.id, c);
    open.push({ id: e.id, f: c + heuristic(e.to, dest) });
  }

  const closed = new Set();

  while (open.length) {
    open.sort((a, b) => a.f - b.f);
    const cur = open.shift();
    if (closed.has(cur.id)) continue;
    closed.add(cur.id);

    const e = edges[cur.id];
    if (e.to === dest) {
      const list = [];
      let id = cur.id;
      while (id !== undefined) {
        list.push(edges[id]);
        id = came.get(id);
      }
      list.reverse();
      return { list, seconds: g.get(cur.id) };
    }

    for (const nxt of outgoing.get(e.to)) {
      if (nxt.to === e.from) continue;
      // 路口不允许掉头：两个路段夹角超过 150° 的方向不作为可行转向
      const da = angleOf(e);
      const db = angleOf(nxt);
      let diff = Math.abs((db - da + Math.PI * 3) % (Math.PI * 2) - Math.PI);
      if (diff > 2.62) continue;
      const tentative = g.get(cur.id) + edgeCost(nxt, mode, e);
      if (tentative < (g.get(nxt.id) ?? Infinity)) {
        g.set(nxt.id, tentative);
        came.set(nxt.id, cur.id);
        open.push({ id: nxt.id, f: tentative + heuristic(nxt.to, dest) });
      }
    }
  }
  return null;
}

function findRoute(origin, dest, mode) {
  if (origin === dest) return null;
  const starts = outgoing.get(origin) || [];
  const result = aStar(starts, dest, mode, false);
  if (!result) return null;
  const { list, seconds } = result;
  const nodesPath = [origin, ...list.map(e => e.to)];
  let freeFlow = 0;
  for (const e of list) freeFlow += e.length / e.speed;
  return { nodes: nodesPath, edges: list, freeFlow, seconds };
}

function findRouteFromEdge(startEdge, dest, mode) {
  if (startEdge.to === dest) return { nodes: [dest], edges: [], freeFlow: 0, seconds: 0 };
  const result = aStar([startEdge], dest, mode, true);
  if (!result) return null;
  const { list, seconds } = result;
  const nodesPath = list.map(e => e.to);
  let freeFlow = 0;
  for (let i = 1; i < list.length; i++) freeFlow += list[i].length / list[i].speed;
  return { nodes: nodesPath, edges: list, freeFlow, seconds };
}

// ---------- 步行（沿道路） ----------
function findWalkPath(from, to, { requireRoads = false } = {}) {
  if (from === to) return [from];
  const fallback = requireRoads ? null : [from, to];

  const dist = new Map();
  const prev = new Map();
  const open = [{ node: from, d: 0 }];
  dist.set(from, 0);

  while (open.length) {
    open.sort((a, b) => a.d - b.d);
    const cur = open.shift();
    if (cur.d > (dist.get(cur.node) ?? Infinity)) continue;
    if (cur.node === to) break;

    for (const e of outgoing.get(cur.node)) {
      if (!e.walkable) continue;
      const nd = cur.d + e.length;
      if (nd < (dist.get(e.to) ?? Infinity)) {
        dist.set(e.to, nd);
        prev.set(e.to, cur.node);
        open.push({ node: e.to, d: nd });
      }
    }
  }

  if (!dist.has(to)) return fallback;

  const path = [to];
  let n = to;
  while (n !== from) {
    n = prev.get(n);
    if (n === undefined) return fallback;
    path.push(n);
  }
  path.reverse();
  return path;
}

function offsetWalkPath(nodePath) {
  if (nodePath.length < 2) return nodePath.map(pointOf);

  const raw = nodePath.map(pointOf);
  const out = [];

  for (let i = 0; i < raw.length - 1; i++) {
    const a = raw[i];
    const b = raw[i + 1];
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    const e = edgeMap.get(key(nodePath[i], nodePath[i + 1]));
    const off = (e && e.lanes >= 2) ? 14 : SIDEWALK_OFFSET;
    const nx = -Math.sin(ang) * off;
    const ny = Math.cos(ang) * off;
    const a2 = { x: a.x + nx, y: a.y + ny };
    const b2 = { x: b.x + nx, y: b.y + ny };
    out.push(a2, b2);
  }

  const cleaned = [];
  for (const pt of out) {
    const last = cleaned[cleaned.length - 1];
    if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) > 0.05) {
      cleaned.push(pt);
    }
  }
  return cleaned;
}

  return { findRoute, findRouteFromEdge, findWalkPath, offsetWalkPath };
}
