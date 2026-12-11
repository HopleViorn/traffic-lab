import { createNavigation } from './navigation.js';

const STATES = ['home', 'at_work', 'done', 'driving', 'walking_to_station', 'walking_to_dest', 'waiting', 'on_train', 'failed'];
const MODES = [null, 'car', 'metro', 'walk'];
const PHASES = ['morning', 'at_work', 'done', 'failed'];
const LEG_SHIFT = 6;
const PHASE_SHIFT = 7;
const PERSON_STRIDE = 9;
const WALKING = new Set(['walking_to_station', 'walking_to_dest']);

function personBase({ id, home, work, eveningBase, outing }) {
  return { id, home, work, eveningBase, outing: outing ? Object.freeze({ ...outing }) : undefined };
}

export function copyPerson(person) {
  return person ? structuredClone(person) : null;
}

function copyCar(car) {
  const { id, personId, edge, s, v, lane, length, color, destination, route, laneChange, cross, nextEdgeId, nextLane } = car;
  const { conn, ...crossState } = cross ?? {};
  return { id, personId, edge, s, v, lane, length, color, destination, route: route.slice(),
    laneChange: laneChange && { ...laneChange }, cross: cross && crossState, nextEdgeId, nextLane };
}

export function createSnapshotPublisher(sim) {
  let previousPeople, previousDay, previousTraffic;
  return function publish({ full = false, allPaths = false } = {}) {
    const { people, dayIndex, selectedPerson, roadTraffic } = sim;
    const leisure = sim.leisurePeople;
    const starts = full || previousPeople !== people || previousDay !== dayIndex;
    const size = people.length + leisure.length;
    const motion = new Float64Array(size * PERSON_STRIDE);
    const tags = new Uint16Array(size);
    const details = [];
    let i = 0;
    const append = p => {
      const k = i * PERSON_STRIDE;
      motion[k] = p.x;
      motion[k + 1] = p.y;
      motion[k + 2] = p.carId ?? 0;
      motion[k + 3] = p.trainId ?? 0;
      motion[k + 4] = p.returnAt;
      motion[k + 5] = p.walk?.dist ?? -1;
      motion[k + 6] = p.walk?.total ?? 0;
      motion[k + 7] = p.walk?.segs.length ?? 0;
      motion[k + 8] = p.morningDepart;
      tags[i++] = STATES.indexOf(p.state) | MODES.indexOf(p.mode) << 4
        | Number(p.leg === 'evening') << LEG_SHIFT | Math.max(0, PHASES.indexOf(p.phase)) << PHASE_SHIFT;
      if (p === selectedPerson || (allPaths && p.id > 0 && (WALKING.has(p.state) || p.state === 'on_train' || p.state === 'waiting'))) {
        details.push(copyPerson(p));
      }
    };
    people.forEach(append);
    leisure.forEach(append);
    const frame = {
      time: sim.time, dayStart: sim.dayStart, dayIndex, population: sim.population,
      selectedId: selectedPerson?.id ?? null, counts: sim.counts, drivingStats: sim.drivingStats,
      leisureStats: sim.leisureStats, motion, tags, details,
      cars: sim.cars.map(copyCar),
      trains: sim.trains.map(train => ({ ...train, load: train.load.slice() })),
      queues: sim.stationQueues.map(queue => ({ length: queue.length, firstId: queue[0]?.id ?? null,
        lines: queue.slice(0, 10).map(p => p.metroPlan?.rides[p.metroRideIndex]?.lineId ?? null) })),
      activeLeisureIds: Array.from(sim.activeLeisurePeople, p => p.id),
      signals: Uint8Array.from(sim.net.nodes, n => sim.signalPhase(n.id))
    };
    if (starts) {
      frame.peopleBase = people.map(personBase);
      frame.leisureBase = leisure.map(personBase);
      previousPeople = people;
      previousDay = dayIndex;
    }
    if (full || roadTraffic !== previousTraffic) {
      frame.roadTraffic = { time: roadTraffic.time, delays: roadTraffic.delays.slice() };
      previousTraffic = roadTraffic;
    }
    return frame;
  };
}

export function frameTransfers(frame) {
  return frame ? [frame.motion.buffer, frame.tags.buffer, frame.signals.buffer] : [];
}

export function createSnapshotView(net) {
  const navigation = createNavigation(net);
  const noQueues = net.edges.map(() => 0);
  let roadTraffic, traffic, frame, peopleBase, leisureBase;
  let people, leisurePeople, activeLeisurePeople, leisureWalkers, leisureById, cars;

  function apply(next) {
    if (next.peopleBase) {
      peopleBase = next.peopleBase;
      leisureBase = next.leisureBase;
    }
    if (next.roadTraffic) {
      roadTraffic = next.roadTraffic;
      traffic = { ...roadTraffic, queues: noQueues };
    }
    const detail = new Map(next.details.map(p => [p.id, p]));
    const { motion, tags } = next;
    const readPerson = ({ id, home, work, eveningBase, outing }, i) => {
      const extra = detail.size && detail.get(id);
      if (extra) return extra;
      const k = i * PERSON_STRIDE;
      const flags = tags[i];
      const leg = flags & (1 << LEG_SHIFT) ? 'evening' : 'morning';
      return { id, home, work, outing, eveningBase, morningDepart: motion[k + 8],
        state: STATES[flags & 15], mode: MODES[(flags >> 4) & 3], leg, phase: PHASES[flags >> PHASE_SHIFT],
        origin: leg === 'morning' ? home : work, destination: leg === 'morning' ? work : home,
        x: motion[k], y: motion[k + 1], carId: motion[k + 2] || null,
        trainId: motion[k + 3] || null, returnAt: motion[k + 4],
        walk: motion[k + 5] < 0 ? null : {
          dist: motion[k + 5], total: motion[k + 6], segs: { length: motion[k + 7] }
        } };
    };
    people = peopleBase.map(readPerson);
    leisurePeople = leisureBase.map((base, i) => readPerson(base, people.length + i));
    leisureById = new Map(leisurePeople.map(p => [p.id, p]));
    activeLeisurePeople = next.activeLeisureIds.map(id => leisureById.get(id));
    leisureWalkers = activeLeisurePeople.filter(p => WALKING.has(p.state));
    cars = next.cars.map(car => {
      const c = car.cross;
      return c ? { ...car, cross: { ...c, conn: net.getConnector(c.fromEdgeId, c.toEdgeId, c.fromLane, c.toLane) } } : car;
    });
    frame = next;
  }

  const findPerson = id => (id < 0 ? leisureById.get(id) : people[id - 1]) ?? null;
  const view = {
    net, findPerson,
    get people() { return people; },
    get leisurePeople() { return leisurePeople; },
    get activeLeisurePeople() { return activeLeisurePeople; },
    get leisureWalkers() { return leisureWalkers; },
    get cars() { return cars; },
    get trains() { return frame.trains; },
    get stationQueues() { return frame.queues; },
    get time() { return frame.time; },
    get dayStart() { return frame.dayStart; },
    get dayIndex() { return frame.dayIndex; },
    get population() { return frame.population; },
    get counts() { return frame.counts; },
    get drivingStats() { return frame.drivingStats; },
    get leisureStats() { return frame.leisureStats; },
    get selectedId() { return frame.selectedId; },
    get roadTraffic() { return roadTraffic; },
    signalPhase: id => frame.signals[id],
    planDrive: (origin, destination) => navigation.plan(origin, destination, traffic),
    estimateDriveRemaining(car) {
      const c = car.cross;
      return navigation.estimateRemaining({ edgeId: car.edge, s: car.s, route: car.route, destination: car.destination,
        crossing: c && { ...c, progress: c.d, length: car.length } }, traffic);
    }
  };
  return { view, apply };
}
