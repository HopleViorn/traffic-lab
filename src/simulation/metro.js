import { METRO_ACCEL, METRO_DWELL, METRO_SPEED, M_PER_PX } from './constants.js';
import { createCurve, curvePointAt, reverseControl, trackKey } from './geometry.js';
import { clamp, lerp } from './utils.js';

export const STATION_OFFSET = 40;
export const METRO_TRANSFER_TIME = 90;

function runProfile(meters) {
  const speed = Math.min(METRO_SPEED, Math.sqrt(meters * METRO_ACCEL));
  const ramp = speed / METRO_ACCEL;
  const cruise = speed ? Math.max(0, meters - speed * ramp) / speed : 0;
  return { speed, ramp, duration: 2 * ramp + cruise };
}

export const metroRunningSeconds = meters => runProfile(meters).duration;

export function metroProgress(meters, elapsed) {
  const { speed, ramp, duration } = runProfile(meters);
  const t = clamp(elapsed, 0, duration);
  if (t < ramp) return METRO_ACCEL * t ** 2 / 2;
  if (t > duration - ramp) return meters - METRO_ACCEL * (duration - t) ** 2 / 2;
  return speed * (t - ramp / 2);
}

function serviceSegments(positions, loop) {
  const last = positions.length - 1;
  const segments = [];
  const add = (from, to) => segments.push({ from, to, seconds: metroRunningSeconds(Math.abs(positions[to] - positions[from])) });
  for (let i = 0; i < last; i++) add(i, i + 1);
  if (!loop) for (let i = last; i > 0; i--) add(i, i - 1);
  return segments;
}

export function metroRideSeconds(line, from, to, train) {
  const { stationPositions: pos, uniqueStops: count, loop, stopIndices } = line;
  let current = stopIndices.get(from)[0];
  const end = stopIndices.get(to)[0];
  const dir = loop ? 1 : Math.sign(end - current);
  if (train) current = train.state === 'moving' ? train.nextStation - dir : train.nextStation;
  let first = true;
  let seconds = 0;
  for (let hops = 0; current !== end && hops < count; hops++) {
    const next = current + dir;
    const run = metroRunningSeconds(Math.abs(pos[next] - pos[current]));
    if (!first) seconds += run + METRO_DWELL;
    else if (train?.state === 'moving') seconds += Math.max(0, run - train.segmentElapsed);
    else seconds += run + (train?.dwell ?? 0);
    first = false;
    current = loop ? next % count : next;
  }
  return seconds;
}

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
    // 首尾同站即闭合环路；末位只是首站的重复副本，不额外参与编号和换乘判断。
    const loop = line.stationIds.length > 2 && line.stationIds[0] === line.stationIds.at(-1);
    const uniqueStops = loop ? line.stationIds.length - 1 : line.stationIds.length;
    const stops = line.stationIds.map(id => stationById.get(id));
    const stationPositions = [0];
    const segments = [];
    for (let i = 0; i < stops.length; i++) {
      if (!stops[i].lineIds.includes(line.id)) stops[i].lineIds.push(line.id);
      if (i > 0) {
        const a = stops[i - 1];
        const b = stops[i];
        // 控制点按无序站对存档，且统一以站 ID 小到大为方向；运行曲线按实际行进方向翻转。
        const stored = line.controls?.[trackKey(a.id, b.id)] ?? null;
        const control = a.id < b.id ? stored : reverseControl(stored);
        const curve = createCurve(a, b, control);
        segments.push({ from: a.id, to: b.id, curve, control });
        stationPositions.push(stationPositions.at(-1) + curve.length * M_PER_PX);
      }
    }
    const stopIndices = new Map();
    for (const [i, id] of line.stationIds.entries()) {
      const list = stopIndices.get(id);
      if (list) list.push(i);
      else stopIndices.set(id, [i]);
    }
    const service = serviceSegments(stationPositions, loop);
    const cycleSeconds = service.reduce((total, segment) => total + segment.seconds + METRO_DWELL, 0);
    return {
      ...line,
      stationIds: [...line.stationIds], stationPositions, segments, loop, uniqueStops,
      service, cycleSeconds, headway: cycleSeconds / line.trainCount,
      length: stationPositions.at(-1),
      // 非环线每个站唯一；环线重复的首站取末位序号，沿用旧的“取后出现者”语义。
      stopIndex: new Map(line.stationIds.map((id, i) => [id, i])),
      stopIndices
    };
  });
  const lineById = new Map(lines.map(line => [line.id, line]));

  function pointAt(lineId, pos) {
    const line = lineById.get(lineId);
    if (!line || line.stationIds.length < 2) {
      const station = line ? stationById.get(line.stationIds[0]) : null;
      return { x: station?.x ?? 0, y: station?.y ?? 0, angle: 0 };
    }
    const d = clamp(pos, 0, line.length);
    let end = 1;
    while (end < line.stationIds.length - 1 && line.stationPositions[end] < d) end++;
    const a = stationById.get(line.stationIds[end - 1]);
    const b = stationById.get(line.stationIds[end]);
    const segment = line.segments[end - 1];
    if (!segment?.control) {
      // 无控制点的直线段保持旧的米制线性插值，结果与历史完全一致。
      const span = line.stationPositions[end] - line.stationPositions[end - 1];
      const t = span > 1e-9 ? (d - line.stationPositions[end - 1]) / span : 0;
      return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t), angle: Math.atan2(b.y - a.y, b.x - a.x) };
    }
    const distancePx = (d - line.stationPositions[end - 1]) / M_PER_PX;
    const p = curvePointAt(segment.curve, distancePx);
    return { x: p.x, y: p.y, angle: p.angle };
  }

  return { stations, lines, stationById, lineById, pointAt };
}

// 地面接驳按“走到具体出口”的完整步行成本择口；站厅与轨道锚点只用于轨道几何。
export function createMetroPlanner(net) {
  const { stations, lines, stationById } = net.metro;
  const walk = net.walk;
  const platforms = new Map(stations.map(s => [s.id, []]));
  for (const line of lines) {
    if (line.trainCount <= 0) continue;
    // 列车在完整运行周期内均匀排布；随机到站的期望候车时间是半个发车间隔。
    const wait = line.headway / 2;
    if (line.loop) {
      // 环线单向循环：只为 i → (i+1) mod uniqueStops 建链路，闭合段用站距的末段。
      const u = line.uniqueStops;
      const route = line.stationIds.slice(0, u).map(id => ({ id, lineId: line.id, wait, links: [] }));
      for (let i = 0; i < u; i++) {
        platforms.get(route[i].id).push(route[i]);
        const j = (i + 1) % u;
        const distance = j > i
          ? line.stationPositions[j] - line.stationPositions[i]
          : line.stationPositions[u] - line.stationPositions[i];
        route[i].links.push({ to: route[j], distance, cost: metroRunningSeconds(distance) + METRO_DWELL });
      }
      continue;
    }
    const route = line.stationIds.map(id => ({ id, lineId: line.id, wait, links: [] }));
    for (const [i, stop] of route.entries()) {
      platforms.get(stop.id).push(stop);
      for (const j of [i - 1, i + 1]) {
        if (!route[j]) continue;
        const distance = Math.abs(line.stationPositions[j] - line.stationPositions[i]);
        stop.links.push({ to: route[j], distance, cost: metroRunningSeconds(distance) + METRO_DWELL });
      }
    }
  }
  for (const stops of platforms.values()) {
    for (const a of stops) {
      for (const b of stops) {
        if (a !== b) a.links.push({ to: b, cost: METRO_TRANSFER_TIME + b.wait - METRO_DWELL });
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

  function computeRailPlan(from, to) {
    if (from === to) return null;
    let best = Infinity;
    let final = null;
    const costs = new Map();
    const open = [];
    const access = new Map();
    const egress = new Map();

    for (const station of stations) {
      const stops = platforms.get(station.id);
      if (!stops.length) continue;
      const entry = bestExit(station, 'access', from, to);
      const leave = bestExit(station, 'egress', from, to);
      if (leave) egress.set(station.id, leave);
      if (!entry) continue;
      access.set(station.id, entry);
      for (const stop of stops) {
        const cost = entry.path.seconds + stop.wait;
        costs.set(stop, cost);
        open.push({ stop, cost });
      }
    }

    while (open.length) {
      open.sort((a, b) => b.cost - a.cost);
      const entry = open.pop();
      const { stop, cost } = entry;
      if (cost !== costs.get(stop)) continue;
      if (cost >= best + METRO_DWELL) break;
      for (const link of stop.links) {
        if (link.to === entry.previous?.stop) continue;
        const next = cost + link.cost;
        const arrival = { stop: link.to, cost: next, previous: entry, distance: link.distance };
        // 即使直接走到这个站台更快，乘车抵达仍是有效的地铁方案。
        if (link.distance !== undefined) {
          const total = next - METRO_DWELL + (egress.get(link.to.id)?.path.seconds ?? Infinity);
          if (total < best) {
            best = total;
            final = arrival;
          }
        }
        if (next >= (costs.get(link.to) ?? Infinity)) continue;
        costs.set(link.to, next);
        open.push(arrival);
      }
    }
    if (!final) return null;

    const hops = [];
    for (let end = final; end.previous; end = end.previous) {
      const { stop, distance, previous } = end;
      if (distance !== undefined) hops.push({ lineId: stop.lineId, from: previous.stop.id, to: stop.id, distance });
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
      rides, seconds: best
    };
  }

  return {
    plan(from, to, { requireRide = false } = {}) {
      const key = net.key(from, to);
      if (!plans.has(key)) plans.set(key, computeRailPlan(from, to));
      const rail = plans.get(key);
      if (requireRide) return rail;
      const direct = walk.pathBetweenNodes(from, to);
      if (rail && (!direct || rail.seconds < direct.seconds)) return rail;
      if (!direct) return null;
      return {
        direct: true,
        accessFrom: from, accessTo: to,
        accessExit: null, accessPath: direct.points,
        accessMeters: direct.meters, accessSeconds: direct.seconds,
        egressFrom: null, egressTo: null,
        egressExit: null, egressPath: [], egressMeters: 0, egressSeconds: 0,
        rides: [], seconds: direct.seconds
      };
    }
  };
}
