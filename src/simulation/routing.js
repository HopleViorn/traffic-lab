import { M_PER_PX, MAX_SPEED, GREEN, ALL_RED } from './constants.js';
import { turnAngle, turnDirection } from './utils.js';

const SIGNAL_RED = GREEN + 2 * ALL_RED;
const EXPECTED_SIGNAL_WAIT = (SIGNAL_RED / (2 * (GREEN + ALL_RED))) * (SIGNAL_RED / 2);

// 相同 f 按入队顺序出队，与原先的稳定排序一致，避免改变等价路线及随机消耗顺序。
const comesBefore = (a, b) => a.f < b.f || (a.f === b.f && a.order < b.order);

function pushOpen(heap, item) {
  let i = heap.length;
  heap.push(item);
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (!comesBefore(item, heap[parent])) break;
    heap[i] = heap[parent];
    i = parent;
  }
  heap[i] = item;
}

function popOpen(heap) {
  const result = heap[0];
  const last = heap.pop();
  if (heap.length === 0) return result;
  let i = 0;
  for (let child = 1; child < heap.length; child = 2 * i + 1) {
    if (child + 1 < heap.length && comesBefore(heap[child + 1], heap[child])) child++;
    if (!comesBefore(heap[child], last)) break;
    heap[i] = heap[child];
    i = child;
  }
  heap[i] = last;
  return result;
}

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
  if (!cars.length) return edge.curveVCap ?? edge.speed;
  let sum = 0;
  for (const c of cars) sum += c.v;
  return sum / cars.length;
}

function turnPenalty(a, b) {
  const diff = Math.abs(turnAngle(a, b));
  if (diff < 0.35) return 0;
  if (diff < 1.2) return 0.6;
  if (diff < 2.4) return 1.8;
  return 10;
}

function edgeCost(edge, mode, incoming) {
  // 自由流按道路限速估时；弯道更慢，避免高估弯道路段的可达时间。
  const free = edge.length / (edge.curveVCap ?? edge.speed);
  let cost = free;
  if (mode === 'congestion') {
    const avg = averageSpeed(edge);
    const cong = Math.max(0, 1 - avg / (edge.curveVCap ?? edge.speed));
    cost = free * (1 + 2.5 * cong * cong) + 0.02 + random() * 0.02;
  }
  if (incoming) {
    cost += turnPenalty(incoming, edge);
    if (mode === 'congestion') {
      const node = nodes[edge.from];
      if (node.signalized && turnDirection(incoming, edge) !== 'right') cost += EXPECTED_SIGNAL_WAIT;
      const conn = net.getConnector(incoming.id, edge.id);
      cost += conn.len / Math.max(1, conn.vCap);
    }
  }
  return cost;
}

function aStar(startEdges, dest, cost, startEdgeIsCurrent, lowerBound) {
  const open = [];
  let order = 0;
  const g = new Map();
  const came = new Map();

  for (const e of startEdges) {
    const c = startEdgeIsCurrent ? 0 : cost(e, null);
    g.set(e.id, c);
    pushOpen(open, { id: e.id, f: c + lowerBound(e.to, dest), order: order++ });
  }

  const closed = new Set();

  while (open.length) {
    const cur = popOpen(open);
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
      if (turnDirection(e, nxt) === 'uturn') continue;
      const tentative = g.get(cur.id) + cost(nxt, e);
      if (tentative < (g.get(nxt.id) ?? Infinity)) {
        g.set(nxt.id, tentative);
        came.set(nxt.id, cur.id);
        pushOpen(open, { id: nxt.id, f: tentative + lowerBound(nxt.to, dest), order: order++ });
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
