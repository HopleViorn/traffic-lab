import { GREEN, ALL_RED, STOP_SIGN_WAIT } from './constants.js';
import { createRouter } from './routing.js';
import { turnDirection } from './utils.js';

const RED = GREEN + 2 * ALL_RED;
const SIGNAL_WAIT = RED * RED / (4 * (GREEN + ALL_RED));
const SAMPLE_HALF_LIFE = 30;
const MIN_REROUTE_GAIN = 3;
const MIN_REROUTE_FRACTION = 0.12;

export function createNavigation(net) {
  const { edges, nodes, edgeMap, key } = net;
  const router = createRouter(net);
  let recent = edges.map(() => null);
  let traffic = makeTraffic(0);
  let displayedTraffic;
  let displayedSnapshot;

  function roadTraffic() {
    if (displayedSnapshot !== traffic) {
      const delays = traffic.delays.map((delay, id) => Math.max(delay, traffic.queues[id]));
      displayedTraffic = Object.freeze({ time: traffic.time, delays: Object.freeze(delays) });
      displayedSnapshot = traffic;
    }
    return displayedTraffic;
  }

  function makeTraffic(time, queues = []) {
    return { time, delays: edges.map(e => recentDelay(e, time)), queues: edges.map((_, id) => queues[id] ?? 0) };
  }

  function weight(sample, time) {
    return 2 ** (-Math.max(0, time - sample.time) / SAMPLE_HALF_LIFE);
  }

  function recentDelay(edge, time) {
    const sample = recent[edge.id];
    if (!sample) return 0;
    const w = weight(sample, time);
    return sample.delay * w * Math.min(1, sample.count / 3);
  }

  function freeTime(edge, s = 0) {
    return Math.max(0, edge.length - s) / edge.speed;
  }

  function stopWait(edge, next) {
    const node = nodes[edge.to];
    if (node.stopSign) return STOP_SIGN_WAIT;
    return node.signalized && (!next || turnDirection(edge, next) !== 'right') ? SIGNAL_WAIT : 0;
  }

  function recordTraversal(edgeId, elapsed, startS, time, endsAtJunction, next = null) {
    const edge = edges[edgeId];
    // 出生和换边时可能已在车道内，只接受覆盖大部分车道的正常穿越。
    if (startS > edge.length * 0.35 || elapsed <= 0) return;
    const delay = Math.max(0, elapsed - freeTime(edge, startS) - (endsAtJunction ? stopWait(edge, next) : 0));
    const sample = recent[edgeId];
    const w = sample ? weight(sample, time) : 0;
    recent[edgeId] = {
      delay: sample ? sample.delay * 0.65 * w + delay * (1 - 0.65 * w) : delay,
      count: Math.min(6, 1 + (sample ? sample.count * w : 0)),
      time
    };
  }

  function publish(time, observations) {
    const queues = [];
    for (const { edgeId, count, oldestWait } of observations) {
      if (!count) continue;
      // 单辆车正常等灯不视为拥堵；长时间不动能在尚无完赛样本时触发绕路。
      const normalWait = nodes[edges[edgeId].to].signalized ? RED : stopWait(edges[edgeId]);
      queues[edgeId] = Math.min(120, 3 * Math.max(0, count - 1) + Math.max(0, oldestWait - normalWait));
    }
    traffic = makeTraffic(time, queues);
  }

  function travelTime(edge, snapshot, s = 0) {
    return freeTime(edge, s) + Math.max(snapshot.delays[edge.id], snapshot.queues[edge.id]);
  }

  // conn 是车辆实际要走的那条连线（按车道取）；规划阶段没有车道信息时才退回默认连线。
  function connectorTime(from, to, progress = 0, tail = 0, conn = null) {
    const link = conn ?? net.getConnector(from.id, to.id);
    return Math.max(0, link.len + tail - progress) / Math.max(1, Math.min(link.vCap, to.speed));
  }

  function transitionTime(from, to) {
    return stopWait(from, to) + connectorTime(from, to);
  }

  function costs(snapshot) {
    return (edge, incoming) => travelTime(edge, snapshot) + (incoming ? transitionTime(incoming, edge) : 0);
  }

  function plan(origin, destination, snapshot = traffic) {
    if (!Number.isInteger(origin) || !Number.isInteger(destination) || !nodes[origin] || !nodes[destination]) return null;
    if (origin === destination) return { nodes: [origin], edges: [], freeFlow: 0, seconds: 0 };
    return router.findRoute(origin, destination, costs(snapshot));
  }

  function estimateRoute(origin, route, snapshot = traffic) {
    let previous = null;
    let seconds = 0;
    const cost = costs(snapshot);
    for (const to of route) {
      const edge = edgeMap.get(key(origin, to));
      if (!edge) return null;
      seconds += cost(edge, previous);
      previous = edge;
      origin = to;
    }
    return seconds;
  }

  function estimateSuffix(edge, route, snapshot) {
    if (route[0] !== edge.to) return null;
    let seconds = 0;
    const cost = costs(snapshot);
    for (let i = 1; i < route.length; i++) {
      const next = edgeMap.get(key(edge.to, route[i]));
      if (!next) return null;
      seconds += cost(next, edge);
      edge = next;
    }
    return seconds;
  }

  function estimateRemaining({ edgeId, s, route, destination, crossing }, snapshot = traffic) {
    let edge = edges[edgeId];
    let seconds = 0;
    if (crossing) {
      const next = edges[crossing.toEdgeId];
      const conn = crossing.conn ?? net.getConnector(edge.id, next.id, crossing.fromLane, crossing.toLane);
      // 主线在车尾越过连接线终点时才换边，换边那一刻车头已经在出口车道上 s = 车长 处；
      // 用这条真实连线与同样的尾部长度，过口前后估时是连续的。
      const tail = crossing.length;
      seconds += connectorTime(edge, next, crossing.progress, tail, conn);
      s = Math.max(tail, crossing.progress - conn.len);
      edge = next;
      route = route.slice(1);
    }
    if (route.at(-1) !== destination) return null;
    const suffix = estimateSuffix(edge, route, snapshot);
    return suffix === null ? null : seconds + travelTime(edge, snapshot, s) + suffix;
  }

  function suggestReroute({ edgeId, route, destination, allowFirstTurn }, snapshot = traffic) {
    const edge = edges[edgeId];
    const cost = costs(snapshot);
    if (allowFirstTurn) {
      return router.findRouteFromEdge(edge, destination, (next, incoming) =>
        incoming === edge && !allowFirstTurn(next) ? Infinity : cost(next, incoming));
    }
    const candidate = router.findRouteFromEdge(edge, destination, cost);
    if (!candidate) return null;
    const current = route.at(-1) === destination ? estimateSuffix(edge, route, snapshot) : null;
    if (current !== null && current - candidate.seconds < Math.max(MIN_REROUTE_GAIN, current * MIN_REROUTE_FRACTION)) return null;
    return candidate;
  }

  function reset(time) {
    recent = edges.map(() => null);
    traffic = makeTraffic(time);
  }

  function createSnapshot() {
    return { recent, traffic };
  }

  function restoreSnapshot(data, time) {
    const numeric = n => Number.isFinite(n) && n >= 0;
    const validArray = (values, predicate) => Array.isArray(values) && values.length === edges.length
      && Array.from(values).every(predicate);
    if (!data || !validArray(data.recent, s => s === null || (s && numeric(s.delay) && numeric(s.count)
      && s.count > 0 && s.count <= 6 && numeric(s.time) && s.time <= time))
      || !numeric(data.traffic?.time) || data.traffic.time > time
      || !validArray(data.traffic.delays, numeric) || !validArray(data.traffic.queues, n => numeric(n) && n <= 120)) {
      throw new Error('存档中的导航状态无效。');
    }
    recent = data.recent;
    traffic = data.traffic;
  }

  return {
    plan, estimateRoute, estimateRemaining, suggestReroute, recordTraversal, publish, reset,
    createSnapshot, restoreSnapshot, roadTraffic, get time() { return traffic.time; }
  };
}
