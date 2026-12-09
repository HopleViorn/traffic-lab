import { METRO_DWELL, METRO_SPEED, M_PER_PX } from './constants.js';
import { clamp, lerp } from './utils.js';

export const STATION_OFFSET = 40;
export const METRO_TRANSFER_TIME = 6;

export function createMetroNetwork(definition, runtimeBySource, nodes, walk) {
  const stations = definition.stations.map((station, index) => {
    const nodeId = runtimeBySource.get(station.nodeId);
    const node = nodes[nodeId];
    return {
      ...station,
      index,
      nodeId,
      x: node.x,
      y: node.y + STATION_OFFSET,
      lineIds: [],
      exits: []
    };
  });
  for (const station of stations) {
    station.exits = walk ? walk.createStationExits(station.id, station.nodeId, station.name) : [];
  }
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

// 地面接驳按“走到具体出口”的完整步行成本择口；站厅与轨道锚点只用于轨道几何。
export function createMetroPlanner(net) {
  const { stations, lines, stationById } = net.metro;
  const walk = net.walk;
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

  const plans = new Map();

  function bestExit(station, direction, fromNode, toNode) {
    if (!walk || !station.exits.length) return null;
    let best = null;
    for (const exit of station.exits) {
      const path = direction === 'access'
        ? walk.pathToExit(fromNode, exit)
        : walk.pathFromExit(exit, toNode);
      if (!path) continue;
      if (!best || path.seconds < best.path.seconds - 1e-9) best = { exit, path };
    }
    return best;
  }

  function computePlan(from, to) {
    const direct = walk ? walk.pathBetweenNodes(from, to) : null;
    let best = direct ? direct.seconds : Infinity;
    let final = null;
    const costs = new Map();
    const previous = new Map();
    const open = [];
    const access = new Map();
    const egress = new Map();

    for (const station of stations) {
      const stops = platforms.get(station.id);
      if (!stops.length) continue;
      const entry = bestExit(station, 'access', from, to);
      const leave = bestExit(station, 'egress', from, to);
      if (entry) {
        access.set(station.id, {
          exit: entry.exit,
          path: entry.path,
          cost: entry.path.seconds + METRO_DWELL
        });
      }
      if (leave) {
        egress.set(station.id, {
          exit: leave.exit,
          path: leave.path,
          cost: leave.path.seconds
        });
      }
      const accessCost = access.get(station.id)?.cost;
      if (accessCost == null) continue;
      for (const stop of stops) {
        costs.set(stop, accessCost);
        open.push({ stop, cost: accessCost });
      }
    }

    while (open.length) {
      open.sort((a, b) => b.cost - a.cost);
      const { stop, cost } = open.pop();
      if (cost !== costs.get(stop)) continue;
      if (cost >= best) break;
      const exit = egress.get(stop.id);
      const total = cost + (exit ? exit.cost : Infinity);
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
        rides.push({ ...hop });
      }
    }

    if (!rides.length) {
      if (!direct) return null;
      return {
        direct: true,
        accessFrom: from, accessTo: to,
        accessExit: null, accessPath: direct.points,
        accessMeters: direct.meters, accessSeconds: direct.seconds,
        egressFrom: null, egressTo: null,
        egressExit: null, egressPath: [], egressMeters: 0, egressSeconds: 0,
        rides: []
      };
    }

    const originStation = stationById.get(rides[0].from);
    const destStation = stationById.get(rides.at(-1).to);
    const entry = access.get(originStation.id);
    const leave = egress.get(destStation.id);
    return {
      direct: false,
      accessFrom: from, accessTo: originStation.nodeId,
      accessExit: entry.exit, accessPath: entry.path.points,
      accessMeters: entry.path.meters, accessSeconds: entry.path.seconds,
      egressFrom: destStation.nodeId, egressTo: to,
      egressExit: leave.exit, egressPath: leave.path.points,
      egressMeters: leave.path.meters, egressSeconds: leave.path.seconds,
      rides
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
