import { DAY_LENGTH, M_PER_PX, POPULATION, WALK_SPEED } from './constants.js';
import { lerp } from './utils.js';

const OUTING_WINDOWS = [[85, 205, 0.22], [205, 355, 0.62], [390, 610, 1]];
const OUTING_MAX_METERS = 1400;
const OUTING_MIN_WALK_FACTOR = 0.75;
const OUTING_MAX_WALK_FACTOR = 1.05;

export const outingLimit = population => Math.ceil(population * 0.45);

export function buildLeisureOuting(net, plan, dayStart) {
  if (!plan) return null;
  const { origin, destination, departAt, dwell, pace } = plan;
  if (!Number.isInteger(origin) || !Number.isInteger(destination) || origin === destination
    || !net.nodes[origin] || !net.nodes[destination] || !Number.isFinite(departAt)
    || departAt < dayStart || !Number.isFinite(dwell) || dwell < 12 || dwell > 75
    || !Number.isFinite(pace) || pace < OUTING_MIN_WALK_FACTOR || pace > OUTING_MAX_WALK_FACTOR) return null;
  const path = net.walk.pathBetweenNodes(origin, destination);
  if (!path || path.points.length < 2 || path.meters <= 0 || path.meters > OUTING_MAX_METERS) return null;
  const cumulative = [0];
  for (let i = 1; i < path.points.length; i++) {
    const a = path.points[i - 1];
    const b = path.points[i];
    cumulative.push(cumulative[i - 1] + Math.hypot(b.x - a.x, b.y - a.y) * M_PER_PX);
  }
  const meters = cumulative.at(-1);
  const speed = WALK_SPEED * pace;
  const duration = meters / speed;
  const reachAt = departAt + duration;
  const returnAt = reachAt + dwell;
  const endAt = returnAt + duration;
  if (endAt > dayStart + DAY_LENGTH) return null;
  return { plan: { origin, destination, departAt, dwell, pace }, points: path.points, cumulative,
    meters, speed, reachAt, returnAt, endAt };
}

export function createLeisureOutings(net, random, dayStart, population) {
  const { homeColumns, workColumns, metro, walk } = net;
  const available = ids => [...new Set(ids)].filter(id => walk.nodePorts.get(id)?.length);
  const anchors = available([...homeColumns.flat(), ...workColumns.flat(), ...metro.stations.map(s => s.nodeId)]);
  const all = available(walk.nodePorts.keys());
  if (all.length < 2) return [];
  const pick = pool => pool[Math.floor(random() * pool.length)];
  const outings = [];
  const count = outingLimit(population);
  for (let i = 0; i < count; i++) {
    const [start, end] = OUTING_WINDOWS.find(([, , threshold]) => (i + 0.5) / count < threshold);
    const departAt = dayStart + lerp(start, end, (random() + random()) / 2);
    const dwell = 12 + random() * 63;
    const pace = lerp(OUTING_MIN_WALK_FACTOR, OUTING_MAX_WALK_FACTOR, random());
    const origin = pick(anchors.length && random() < 0.8 ? anchors : all);
    // 多数人就近办事；少量较远行程保留跨街区流动。
    const tries = random() < 0.75 ? 5 : 1;
    let best = null;
    for (let j = 0; j < tries || (!best && j < 12); j++) {
      const destination = pick(anchors.length && random() < 0.65 ? anchors : all);
      const candidate = buildLeisureOuting(net, { origin, destination, departAt, dwell, pace }, dayStart);
      if (candidate && (!best || candidate.meters < best.meters)) best = candidate;
    }
    if (best) outings.push(best);
  }
  return outings.sort((a, b) => a.plan.departAt - b.plan.departAt);
}

export function activeLeisureWalkers(outings, time) {
  const walkers = [];
  for (const [i, outing] of outings.entries()) {
    const { plan, points, cumulative, speed, meters, reachAt, returnAt, endAt } = outing;
    if (plan.departAt > time) break;
    if (time >= endAt || (time >= reachAt && time < returnAt)) continue;
    const returning = time >= returnAt;
    const d = returning ? meters - (time - returnAt) * speed : (time - plan.departAt) * speed;
    let j = 1;
    while (j < cumulative.length - 1 && cumulative[j] < d) j++;
    const length = cumulative[j] - cumulative[j - 1];
    const t = length ? (d - cumulative[j - 1]) / length : 0;
    const a = points[j - 1];
    const b = points[j];
    walkers.push({ id: i + 1, origin: plan.origin, destination: plan.destination, returning,
      x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) });
  }
  return walkers;
}

function randNode(columns, random) {
  const column = columns[Math.floor(random() * columns.length)];
  return column[Math.floor(random() * column.length)];
}

export function createPeople(net, random = Math.random, dayStart = 0, population = POPULATION) {
  const { nodes, homeColumns, workColumns } = net;
  const people = [];
  const distance = (a, b) => Math.hypot(nodes[a].x - nodes[b].x, nodes[a].y - nodes[b].y);
  const peakOffset = (fraction, width) => width * (fraction < 0.5
    ? Math.sqrt(fraction / 2)
    : 1 - Math.sqrt((1 - fraction) / 2));

  for (let i = 0; i < population; i++) {
    const home = randNode(homeColumns, random);
    let work = randNode(workColumns, random);
    // 就业选择偏向附近的中心，但保留跨区通勤以及较远的目的地。
    if (workColumns.length > 1 && random() < 0.7) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const nearby = randNode(workColumns, random);
        if (distance(home, nearby) < distance(home, work)) work = nearby;
      }
    }
    const morningOffset = 6 + peakOffset(i / population, 172) + random() * 6;
    const eveningOffset = 420 + peakOffset(random(), 128) + random() * 8;
    const morningDepart = dayStart + morningOffset;
    const eveningBase = dayStart + eveningOffset;
    people.push({
      id: i + 1,
      home,
      work,
      mode: null,
      phase: 'morning',
      leg: 'morning',
      origin: home,
      destination: work,
      morningDepart,
      eveningBase,
      morningOffset,
      eveningOffset,
      legDay: 1,
      returnAt: eveningBase,
      state: 'home',
      x: nodes[home].x,
      y: nodes[home].y,
      walk: null,
      carId: null,
      originStation: null,
      destStation: null,
      trainId: null,
      metroPlan: null,
      metroRideIndex: 0,
      metroReadyAt: 0,
      departTime: null,
      arrivedTime: null,
      morningArrived: null,
      eveningArrived: null,
      waitStart: null,
      waited: 0,
      nextDepartureTry: 0
    });
  }
  return people;
}

function nextStationAhead(stationPositions, pos, dir) {
  if (dir > 0) {
    for (let i = 0; i < stationPositions.length; i++) {
      if (stationPositions[i] > pos + 0.1) return i;
    }
    return stationPositions.length - 1;
  }
  for (let i = stationPositions.length - 1; i >= 0; i--) {
    if (stationPositions[i] < pos - 0.1) return i;
  }
  return 0;
}

export function createTrains(net) {
  const trains = [];
  for (const line of net.metro.lines) {
    for (let i = 0; i < line.trainCount; i++) {
      const pos = line.length * i / line.trainCount;
      // 环线只有单向循环；均布位置仍按整圈长度取点。
      const dir = line.loop ? 1 : (i < Math.ceil(line.trainCount / 2) ? 1 : -1);
      trains.push({
        id: trains.length + 1,
        lineId: line.id,
        pos,
        dir,
        state: 'moving',
        dwell: 0,
        load: [],
        nextStation: nextStationAhead(line.stationPositions, pos, dir)
      });
    }
  }
  return trains;
}
