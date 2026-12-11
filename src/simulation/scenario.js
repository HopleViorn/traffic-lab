import { DAY_LENGTH, METRO_DWELL, M_PER_PX, POPULATION } from './constants.js';
import { metroProgress } from './metro.js';
import { lerp } from './utils.js';

const HOUR = 3600;
// 各目的地开放窗口相对每日 06:00，停留用分钟。
const VISITS = {
  market: { label: '市场', window: [3, 13], dwell: [15, 45] },
  school: { label: '学校', window: [6, 11], dwell: [10, 35] },
  park: { label: '公园', window: [3, 13], dwell: [25, 90] },
  leisure: { label: '休闲', window: [4, 14], dwell: [20, 75] }
};

export const outingLimit = population => Math.ceil(population * 0.45);

export function validOuting(net, outing, dayStart) {
  return Boolean(outing && Number.isInteger(outing.origin) && Number.isInteger(outing.destination)
    && outing.origin !== outing.destination && net.nodes[outing.origin] && net.nodes[outing.destination]
    && Object.hasOwn(VISITS, outing.kind) && typeof outing.name === 'string' && outing.name.trim().length > 0
    && Number.isFinite(outing.departAt) && outing.departAt >= dayStart && outing.departAt < dayStart + DAY_LENGTH
    && Number.isFinite(outing.dwell) && outing.dwell >= 5 * 60 && outing.dwell <= 90 * 60);
}

export function createLeisureOutings(net, random, dayStart, population, canVisit) {
  const { nodes, homeColumns, workColumns, walk } = net;
  const anchors = [...new Set([...homeColumns.flat(), ...workColumns.flat()])];
  const kinds = Object.keys(VISITS);
  const labeled = net.destinations?.length ? net.destinations : [...walk.nodePorts.keys()].map((nodeId, i) => {
    const kind = kinds[i % kinds.length];
    return { nodeId, kind, name: `${VISITS[kind].label} · ${nodes[nodeId].sourceId ?? nodeId}` };
  });
  const options = new Map();
  const pick = pool => pool[Math.floor(random() * pool.length)];
  const outings = [];
  const count = outingLimit(population);
  for (let i = 0; i < count && anchors.length; i++) {
    for (let attempt = 0; attempt < 12; attempt++) {
      const origin = pick(anchors);
      if (!options.has(origin)) {
        const a = nodes[origin];
        options.set(origin, labeled.filter(({ nodeId }) => nodeId !== origin)
          .map(place => ({ ...place, meters: Math.hypot(nodes[place.nodeId].x - a.x, nodes[place.nodeId].y - a.y) * M_PER_PX }))
          .sort((l, r) => l.meters - r.meters));
      }
      const list = options.get(origin);
      if (!list.length) continue;
      const nearby = list.filter(p => p.meters <= 900);
      const place = pick(nearby.length && random() < 0.6 ? nearby : list);
      if (!canVisit(origin, place.nodeId) || !canVisit(place.nodeId, origin)) continue;
      const use = VISITS[place.kind];
      const [start, end] = use.window;
      const departAt = dayStart + HOUR * lerp(start, end, (random() + random()) / 2);
      const dwell = 60 * lerp(...use.dwell, random());
      outings.push({ origin, destination: place.nodeId, name: place.name, kind: place.kind, departAt, dwell });
      break;
    }
  }
  return outings.sort((a, b) => a.departAt - b.departAt);
}

export function createLeisurePerson(net, outing, dayStart, dayIndex, id) {
  return makePerson(net, id, outing.origin, outing.destination, dayStart, outing.departAt - dayStart, 0, dayIndex, outing);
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
    const morningOffset = 1.5 * HOUR + peakOffset(i / population, 1.5 * HOUR) + random() * 120;
    const eveningOffset = 10.5 * HOUR + peakOffset(random(), 2.5 * HOUR) + random() * 180;
    people.push(makePerson(net, i + 1, home, work, dayStart, morningOffset, eveningOffset, 1));
  }
  return people;
}

function makePerson(net, id, home, work, dayStart, morningOffset, eveningOffset, legDay, outing) {
  const { x, y } = net.nodes[home];
  return {
    id, home, work, x, y, ...(outing && { outing }),
    mode: null, phase: 'morning', leg: 'morning', origin: home, destination: work,
    morningDepart: dayStart + morningOffset, eveningBase: dayStart + eveningOffset,
    morningOffset, eveningOffset, legDay, returnAt: dayStart + eveningOffset, state: 'home',
    walk: null, carId: null, originStation: null, destStation: null, trainId: null,
    metroPlan: null, metroRideIndex: 0, metroReadyAt: 0,
    departTime: null, arrivedTime: null, morningArrived: null, eveningArrived: null,
    waitStart: null, waited: 0, nextDepartureTry: 0
  };
}

export function createTrains(net) {
  const trains = [];
  for (const line of net.metro.lines) {
    for (let i = 0; i < line.trainCount; i++) {
      // 按运行时间（不是按轨道距离）均分完整周期，发车间隔才不会扎堆。
      let elapsed = line.headway * i;
      for (const { from, to, seconds } of line.service) {
        const span = seconds + METRO_DWELL;
        if (elapsed >= span) {
          elapsed -= span;
          continue;
        }
        const start = line.stationPositions[from];
        const end = line.stationPositions[to];
        const dir = Math.sign(to - from);
        const moving = elapsed < seconds;
        const wrapped = line.loop && to === line.uniqueStops;
        trains.push({
          id: trains.length + 1,
          lineId: line.id,
          pos: moving ? start + dir * metroProgress(Math.abs(end - start), elapsed) : wrapped ? 0 : end,
          dir,
          state: moving ? 'moving' : 'dwelling',
          dwell: moving ? 0 : span - elapsed,
          segmentElapsed: moving ? elapsed : 0,
          load: [],
          nextStation: !moving && wrapped ? 0 : to
        });
        break;
      }
    }
  }
  return trains;
}
