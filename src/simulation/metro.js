import { METRO_DWELL, METRO_SPEED, M_PER_PX, WALK_SPEED } from './constants.js';
import { clamp, lerp } from './utils.js';

export const STATION_OFFSET = 40;
export const METRO_TRANSFER_TIME = 6;

export function createMetroNetwork(definition, runtimeBySource, nodes) {
  const stations = definition.stations.map((station, index) => {
    const nodeId = runtimeBySource.get(station.nodeId);
    return { ...station, index, nodeId, x: nodes[nodeId].x, y: nodes[nodeId].y + STATION_OFFSET, lineIds: [] };
  });
  const stationById = new Map(stations.map(s => [s.id, s]));
  const lines = definition.lines.map(line => {
    const stops = line.stationIds.map(id => stationById.get(id));
    const stationPositions = [0];
    for (let i = 0; i < stops.length; i++) {
      stops[i].lineIds.push(line.id);
      if (i > 0) {
        const a = stops[i - 1];
        const b = stops[i];
        stationPositions.push(stationPositions.at(-1) + Math.hypot(b.x - a.x, b.y - a.y) * M_PER_PX);
      }
    }
    return {
      ...line,
      stationIds: [...line.stationIds], stationPositions,
      length: stationPositions.at(-1),
      stopIndex: new Map(line.stationIds.map((id, i) => [id, i]))
    };
  });
  const lineById = new Map(lines.map(line => [line.id, line]));

  function pointAt(lineId, pos) {
    const line = lineById.get(lineId);
    const d = clamp(pos, 0, line.length);
    let end = 1;
    while (end < line.stationIds.length - 1 && line.stationPositions[end] < d) end++;
    const a = stationById.get(line.stationIds[end - 1]);
    const b = stationById.get(line.stationIds[end]);
    const t = (d - line.stationPositions[end - 1]) / (line.stationPositions[end] - line.stationPositions[end - 1]);
    return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t), angle: Math.atan2(b.y - a.y, b.x - a.x) };
  }

  return { stations, lines, stationById, lineById, pointAt };
}

export function createMetroPlanner(net, router) {
  const { stations, lines, stationById } = net.metro;
  const platforms = new Map(stations.map(s => [s.id, []]));
  for (const line of lines) {
    const route = line.stationIds.map((id, index) => ({ id, lineId: line.id, index, links: [] }));
    for (const [i, stop] of route.entries()) {
      platforms.get(stop.id).push(stop);
      for (const j of [i - 1, i + 1]) {
        if (!route[j]) continue;
        const distance = Math.abs(line.stationPositions[j] - line.stationPositions[i]);
        stop.links.push({ to: route[j], distance, cost: distance / METRO_SPEED + METRO_DWELL });
      }
    }
  }
  for (const stops of platforms.values()) {
    for (const a of stops) {
      for (const b of stops) {
        if (a !== b) a.links.push({ to: b, cost: METRO_TRANSFER_TIME + METRO_DWELL });
      }
    }
  }

  const walks = new Map();
  const plans = new Map();
  function walkTime(from, to, { entry, exit } = {}) {
    const key = net.key(from, to);
    if (!walks.has(key)) {
      const path = router.findWalkPath(from, to, { requireRoads: true });
      const points = path ? router.offsetWalkPath(path) : [];
      const pixels = points.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x - points[i].x, p.y - points[i].y), 0);
      walks.set(key, { points, pixels });
    }
    const { points, pixels } = walks.get(key);
    if (!points.length) return Infinity;
    const endpointDistance = (a, b) => a ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
    const total = pixels + endpointDistance(entry, points[0]) + endpointDistance(exit, points.at(-1));
    return total * M_PER_PX / WALK_SPEED;
  }

  function computePlan(from, to) {
    const direct = walkTime(from, to);
    let best = direct;
    let final = null;
    const costs = new Map();
    const previous = new Map();
    const open = [];
    const egress = new Map();
    for (const station of stations) {
      const stops = platforms.get(station.id);
      if (!stops.length) continue;
      const access = walkTime(from, station.nodeId, { exit: station }) + METRO_DWELL;
      egress.set(station.id, walkTime(station.nodeId, to, { entry: station }));
      if (!Number.isFinite(access)) continue;
      for (const stop of stops) {
        costs.set(stop, access);
        open.push({ stop, cost: access });
      }
    }
    while (open.length) {
      open.sort((a, b) => b.cost - a.cost);
      const { stop, cost } = open.pop();
      if (cost !== costs.get(stop)) continue;
      if (cost >= best) break;
      const total = cost + egress.get(stop.id);
      if (previous.has(stop) && total < best) {
        best = total;
        final = stop;
      }
      for (const link of stop.links) {
        const next = cost + link.cost;
        if (next >= (costs.get(link.to) ?? Infinity)) continue;
        costs.set(link.to, next);
        previous.set(link.to, { stop, distance: link.distance });
        open.push({ stop: link.to, cost: next });
      }
    }

    const hops = [];
    for (let end = final; end && previous.has(end);) {
      const { stop, distance } = previous.get(end);
      if (distance !== undefined) hops.push({ lineId: end.lineId, from: stop.id, to: end.id, distance });
      end = stop;
    }
    const rides = [];
    for (const hop of hops.reverse()) {
      const last = rides.at(-1);
      if (last?.lineId === hop.lineId) {
        last.to = hop.to;
        last.distance += hop.distance;
      } else {
        rides.push(hop);
      }
    }
    if (!rides.length) {
      return Number.isFinite(direct) ? { accessFrom: from, accessTo: to, egressFrom: null, egressTo: null, rides } : null;
    }
    return {
      accessFrom: from, accessTo: stationById.get(rides[0].from).nodeId,
      egressFrom: stationById.get(rides.at(-1).to).nodeId, egressTo: to, rides
    };
  }

  return {
    plan(from, to) {
      const key = net.key(from, to);
      if (!plans.has(key)) plans.set(key, computePlan(from, to));
      return plans.get(key);
    }
  };
}
