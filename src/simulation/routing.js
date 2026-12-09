import { M_PER_PX, MAX_SPEED, GREEN, ALL_RED, STOP_SIGN_WAIT } from './constants.js';

const SIGNAL_RED = GREEN + 2 * ALL_RED;
const EXPECTED_SIGNAL_WAIT = (SIGNAL_RED / (2 * (GREEN + ALL_RED))) * (SIGNAL_RED / 2);

// 寻路只读路网；拥堵信息由当前仿真实例提供。
export function createRouter(net, random = Math.random, carsOnEdge = () => []) {
  const { nodes, edges, outgoing } = net;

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

function aStar(startEdges, dest, cost, startEdgeIsCurrent, lowerBound) {
  const open = [];
  const g = new Map();
  const came = new Map();

  for (const e of startEdges) {
    const c = startEdgeIsCurrent ? 0 : cost(e, null);
    g.set(e.id, c);
    open.push({ id: e.id, f: c + lowerBound(e.to, dest) });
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
      const tentative = g.get(cur.id) + cost(nxt, e);
      if (tentative < (g.get(nxt.id) ?? Infinity)) {
        g.set(nxt.id, tentative);
        came.set(nxt.id, cur.id);
        open.push({ id: nxt.id, f: tentative + lowerBound(nxt.to, dest) });
      }
    }
  }
  return null;
}

function search(starts, dest, mode, startEdgeIsCurrent) {
  // 实测成本基于停止线之间的路段长度，节点直线距离不一定是下界。
  const custom = typeof mode === 'function';
  const cost = custom ? mode : (edge, incoming) => edgeCost(edge, mode, incoming);
  return aStar(starts, dest, cost, startEdgeIsCurrent, custom ? () => 0 : heuristic);
}

function findRoute(origin, dest, mode) {
  if (origin === dest) return null;
  const starts = outgoing.get(origin) || [];
  const result = search(starts, dest, mode, false);
  if (!result) return null;
  const { list, seconds } = result;
  const nodesPath = [origin, ...list.map(e => e.to)];
  let freeFlow = 0;
  for (const e of list) freeFlow += e.length / e.speed;
  return { nodes: nodesPath, edges: list, freeFlow, seconds };
}

function findRouteFromEdge(startEdge, dest, mode) {
  if (startEdge.to === dest) return { nodes: [dest], edges: [], freeFlow: 0, seconds: 0 };
  const result = search([startEdge], dest, mode, true);
  if (!result) return null;
  const { list, seconds } = result;
  const nodesPath = list.map(e => e.to);
  let freeFlow = 0;
  for (let i = 1; i < list.length; i++) freeFlow += list[i].length / list[i].speed;
  return { nodes: nodesPath, edges: list, freeFlow, seconds };
}

  return { findRoute, findRouteFromEdge };
}
