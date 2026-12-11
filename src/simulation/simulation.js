import {
  POPULATION, POPULATION_MIN, POPULATION_MAX, normalizePopulation,
  DAY_LENGTH, CAR_LENGTH, MAX_CAR_LEG_TIME,
  GREEN, ALL_RED, SIGNAL_CYCLE, IDM_A, IDM_B, IDM_T, IDM_S0,
  MAX_PLAYBACK_SPEED, METRO_CAPACITY, METRO_DWELL, WALK_SPEED,
  M_PER_PX, MAX_SPEED, LANE_CHANGE_SECONDS
} from './constants.js';
import { clamp, lerp, mulberry32, turnDirection, requiredTurnLane, exitLaneFor } from './utils.js';
import { createNetwork } from './network.js';
import { createRouter } from './routing.js';
import { createNavigation } from './navigation.js';
import { createLeisureOutings, createLeisurePerson, createPeople, createTrains, outingLimit, validOuting } from './scenario.js';
import { createMetroPlanner, metroProgress, metroRunningSeconds, METRO_TRANSFER_TIME } from './metro.js';

function signalAt(offset) {
  let timer = ((offset % SIGNAL_CYCLE) + SIGNAL_CYCLE) % SIGNAL_CYCLE;
  let phase = 0;
  for (const duration of [GREEN, ALL_RED, GREEN, ALL_RED]) {
    if (timer < duration) break;
    timer -= duration;
    phase++;
  }
  return { phase, timer };
}

// 车身之间绝对不能低于的净距（米）。IDM 稳态会停在 IDM_S0，这里只是硬兜底，
// 保证任何情况下（合流、路口、跨帧）两辆车的车身都不会插进对方。
const MIN_GAP = 0.6;
// 合流进一条车道时至少要留出的净距：不能一进路口就贴着前车车尾。
const JOIN_GAP = IDM_S0;
const ARRIVAL_BUFFER = 0.2;
// 排队的车头离停止线留出余量，避免贴到相邻车道转弯时外摆的车尾。
const STOP_LINE_BUFFER = 2.5;
const LANE_CHANGE_COOLDOWN = 4;
const MAX_CUT_IN_BRAKE = 2.5;
const MOBIL_POLITENESS = 0.25;
const MOBIL_MIN_GAIN = 0.35;

function idmAcceleration(v, v0, gap, leadV) {
  const desiredGap = IDM_S0 + Math.max(0, v * IDM_T + v * (v - leadV) / (2 * Math.sqrt(IDM_A * IDM_B)));
  return IDM_A * (1 - (v / Math.max(0.2, v0)) ** 4 - (desiredGap / Math.max(0.4, gap)) ** 2);
}

function newDrivingStats() {
  return { arrived: 0, timedOut: 0, stuckOnRoad: 0, stuckInJunction: 0, laneChanges: 0 };
}

// 仿真核心：不读 DOM、不碰 canvas，可单独在 Node 里跑。
// population 是由常量限制的实例级整数，与路网解耦：
// 路网只提供居住/就业锚点，人数不写回 definition，也不从路网推导。
// 传入 snapshot 时以存档里记录的人数为准（没有该字段的旧存档按 400 兼容）。
export function createSimulation({
  network: net = createNetwork(),
  random = mulberry32(Math.random() * 0x100000000),
  snapshot = null,
  population: populationOption = POPULATION
} = {}) {
  const initialPopulation = normalizePopulation(populationOption);
  if (initialPopulation === null) {
    throw new Error(`人口数量无效：需为 ${POPULATION_MIN}–${POPULATION_MAX} 的整数。`);
  }
  const { nodes, edges, edgeMap, metro } = net;
  const key = net.key;
  const carsByEdge = edges.map(() => []);
  const carsOnEdge = (id) => carsByEdge[id];
  const router = createRouter(net, random, carsOnEdge);
  const navigation = createNavigation(net);
  const metroPlanner = createMetroPlanner(net);
  const signals = nodes.map(n => signalAt(n.signalOffset ?? 0));

  let people = [];
  let leisurePeople = new Map();
  let leisurePending = [];
  let nextOuting = 0;
  let nextOutingId = -1;
  const leisureActive = new Set();
  const visitRoutes = new Map();
  const newLeisureStats = () => ({ completed: 0, failed: 0, walkLegs: 0, carLegs: 0, metroLegs: 0 });
  let leisureTotals = newLeisureStats();
  let cars = [];
  const personForId = id => id < 0 ? leisurePeople.get(id) : people[id - 1];
  let population = initialPopulation;
  const junctionReservations = nodes.map(() => new Map());
  // 过路口占用按目标出口车道建局部索引：laneNeighbours 不再每帧全量扫描 cars。
  // 桶内按 cars 数组顺序（carOrder）插入，保留同距并列时“先遍历到者优先”的旧语义。
  const crossingCarsByTarget = new Map();
  const carOrder = new WeakMap();
  let nextCarOrder = 0;
  const crossTargetKey = (edgeId, lane) => `${edgeId}:${lane}`;
  // 出口车道可能命中的跨路口车桶：自身 + 并线 peers。与旧 find 一致，首个匹配的 shift 生效。
  const crossSourcesByLane = edges.map(edge => edge.laneCenters.map((laneDef, lane) => {
    const shifts = new Map([[crossTargetKey(edge.id, lane), 0]]);
    for (const peer of laneDef.peers) {
      const k = crossTargetKey(peer.edgeId, peer.lane);
      if (!shifts.has(k)) shifts.set(k, peer.shift);
    }
    return [...shifts.entries()];
  }));
  // 出生选道只问“有没有跨路口车会进入这条车道”，与 laneOf 一样含 peers 和 startPeers。
  const crossBlockingByLane = edges.map(edge => edge.laneCenters.map((laneDef, lane) => {
    const keys = new Set([crossTargetKey(edge.id, lane)]);
    for (const peer of laneDef.peers) keys.add(crossTargetKey(peer.edgeId, peer.lane));
    for (const peer of laneDef.startPeers) keys.add(crossTargetKey(peer.edgeId, peer.lane));
    return [...keys];
  }));
  let trains = [];
  let stationQueues = metro.stations.map(() => []);
  let selectedPerson = null;

  let simTime = 0;
  let paused = false;
  let speedMultiplier = 1;
  let dayIndex = 1;
  let dayStart = 0;
  let morningDeparted = 0;
  let eveningDeparted = 0;
  let morningDone = 0;
  let eveningDone = 0;
  let carLegs = 0;
  let drivingStats = newDrivingStats();
  let metroLegs = 0;
  let walkLegs = 0;
  let nextCarId = 1;

  let onSelectionChange = null;
  let onDayChange = null;
  let onReset = null;

  function setupLeisureDay() {
    const leisureRandom = mulberry32((random.getState?.() ?? 0) ^ Math.imul(dayIndex, 0x9e3779b9));
    for (const [id, p] of leisurePeople) {
      if (leisureActive.has(p)) continue;
      if (selectedPerson === p) selectPerson(null);
      leisurePeople.delete(id);
    }
    const canVisit = (from, to) => {
      const routeKey = key(from, to);
      if (!visitRoutes.has(routeKey)) {
        const route = net.walk.pathBetweenNodes(from, to) || router.findRoute(from, to, 'free') || metroPlanner.plan(from, to);
        visitRoutes.set(routeKey, Boolean(route));
      }
      return visitRoutes.get(routeKey);
    };
    leisurePending = createLeisureOutings(net, leisureRandom, dayStart, population, canVisit).map(outing => {
      const person = createLeisurePerson(net, outing, dayStart, dayIndex, nextOutingId--);
      leisurePeople.set(person.id, person);
      return person;
    });
    nextOuting = 0;
    leisureTotals = newLeisureStats();
  }

  function initPeople() {
    people = createPeople(net, random, dayStart, population);
    leisurePeople.clear();
    leisureActive.clear();
    nextOutingId = -1;
    setupLeisureDay();
  }

  function initTrains() {
    trains = createTrains(net);
    stationQueues = metro.stations.map(() => []);
  }

  function resetSignals() {
    for (const n of nodes) {
      signals[n.id] = signalAt(n.signalOffset ?? 0);
    }
  }

// ---------- 信号 ----------
function updateSignals(dt) {
  for (const n of nodes) {
    if (!n.signalized) continue;
    const signal = signals[n.id];
    signal.timer += dt % SIGNAL_CYCLE;
    let duration = signal.phase % 2 === 0 ? GREEN : ALL_RED;
    while (signal.timer + 1e-9 >= duration) {
      signal.timer = Math.max(0, signal.timer - duration);
      signal.phase = (signal.phase + 1) % 4;
      duration = signal.phase % 2 === 0 ? GREEN : ALL_RED;
    }
  }
}

function isGreen(nodeIndex, axis) {
  return !nodes[nodeIndex].signalized || signals[nodeIndex].phase === (axis === 'h' ? 2 : 0);
}

  function reset() {
    cars = [];
    crossingCarsByTarget.clear();
    nextCarOrder = 0;
    selectedPerson = null;
    simTime = 0;
    paused = false;
    dayIndex = 1;
    dayStart = 0;
    morningDeparted = 0;
    eveningDeparted = 0;
    morningDone = 0;
    eveningDone = 0;
    carLegs = 0;
    drivingStats = newDrivingStats();
    navigation.reset(simTime);
    metroLegs = 0;
    walkLegs = 0;
    nextCarId = 1;
    for (const edgeCars of carsByEdge) edgeCars.length = 0;
    for (const reservations of junctionReservations) reservations.clear();
    initPeople();
    initTrains();
    resetSignals();
    if (onSelectionChange) onSelectionChange(selectedPerson);
    if (onReset) onReset();
  }

  function startNewDay() {
    dayIndex++;
    // 新一天严格从 06:00 开始；不把当天时钟“拨回”到跨日时刻。
    dayStart += DAY_LENGTH;
    morningDeparted = 0;
    eveningDeparted = 0;
    morningDone = 0;
    eveningDone = 0;
    carLegs = 0;
    drivingStats = newDrivingStats();
    metroLegs = 0;
    walkLegs = 0;
    // 在途车辆、列车、信号和选中的 agent 都保持连续，不重生也不瞬移。
    for (const p of people) {
      p.morningDepart = dayStart + p.morningOffset;
      p.eveningBase = dayStart + p.eveningOffset;
      p.nextDepartureTry = 0;
      if (p.state === 'done') {
        Object.assign(p, {
          state: 'home', phase: 'morning', leg: 'morning', mode: null,
          origin: p.home, destination: p.work,
          x: nodes[p.home].x, y: nodes[p.home].y,
          walk: null, carId: null, originStation: null, destStation: null, trainId: null,
          metroPlan: null, metroRideIndex: 0, metroReadyAt: 0,
          departTime: null, arrivedTime: null, morningArrived: null, eveningArrived: null,
          waitStart: null, waited: 0
        });
      } else if (p.state === 'at_work') {
        // 还没返程的人先回家；正在路上的行程则自然走完后再接上新一天。
        p.returnAt = simTime;
      }
    }
    setupLeisureDay();
    if (onDayChange) onDayChange();
  }

function startWalk(person, points, state) {
  // 步行路径由统一的人行道图给出：从出发路口的街角到目标（车站出口/目的地街角）。
  const pts = (points && points.length ? points : [{ x: person.x, y: person.y }])
    .map(p => ({ x: p.x, y: p.y }));
  const segs = [];
  let total = 0;

  for (let i = 0; i < pts.length - 1; i++) {
    const d = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y) * M_PER_PX;
    segs.push(d);
    total += d;
  }

  person.walk = { pts, segs, total, dist: 0 };
  person.state = state;
  person.x = pts[0].x;
  person.y = pts[0].y;
}

function updateWalk(person, dt) {
  const w = person.walk;
  if (!w || w.pts.length === 0) return true;

  if (w.total === 0) {
    const last = w.pts[w.pts.length - 1];
    person.x = last.x;
    person.y = last.y;
    return true;
  }

  w.dist += WALK_SPEED * dt;
  if (w.dist >= w.total) {
    const last = w.pts[w.pts.length - 1];
    person.x = last.x;
    person.y = last.y;
    return true;
  }

  let d = w.dist;
  for (let i = 0; i < w.segs.length; i++) {
    if (d <= w.segs[i]) {
      const t = w.segs[i] ? d / w.segs[i] : 0;
      person.x = lerp(w.pts[i].x, w.pts[i + 1].x, t);
      person.y = lerp(w.pts[i].y, w.pts[i + 1].y, t);
      return false;
    }
    d -= w.segs[i];
  }

  return false;
}

function depart(person, leg) {
  const origin = leg === 'morning' ? person.home : person.work;
  const destination = leg === 'morning' ? person.work : person.home;
  const samePlace = origin === destination;
  const parkingSeconds = net.parkingSeconds ?? 0;
  const liveRoute = !samePlace && parkingSeconds > 0 ? navigation.plan(origin, destination) : null;
  const carOption = samePlace ? null : liveRoute ?? router.findRoute(origin, destination, 'congestion');
  const nonDriving = samePlace ? null : metroPlanner.plan(origin, destination);
  const drive = carOption && (!nonDriving || carOption.seconds + parkingSeconds <= nonDriving.seconds);
  const plan = drive ? null : nonDriving;

  if (drive && !createCar(person, liveRoute ?? navigation.plan(origin, destination) ?? carOption, destination, leg)) {
    person.nextDepartureTry = simTime + 0.4 + random() * 0.6;
    return;
  }
  if (!samePlace && !drive && !plan) {
    if (person.outing) failOuting(person);
    else person.nextDepartureTry = Infinity;
    return;
  }

  person.leg = leg;
  person.origin = origin;
  person.destination = destination;
  person.mode = drive ? 'car' : plan?.rides.length ? 'metro' : 'walk';
  person.metroPlan = plan;
  person.metroRideIndex = 0;
  person.originStation = plan?.rides[0]?.from ?? null;
  person.destStation = plan?.rides[0]?.to ?? null;
  person.walk = null;
  person.arrivedTime = null;
  person.waitStart = null;
  person.waited = 0;
  person.metroReadyAt = 0;
  person.nextDepartureTry = 0;
  person.departTime = simTime;
  person.legDay = dayIndex;
  if (!person.outing) {
    if (leg === 'morning') morningDeparted++;
    else eveningDeparted++;
  }

  if (samePlace) {
    finishLeg(person);
  } else if (drive) {
    person.state = 'driving';
  } else {
    startWalk(person, plan.accessPath, person.mode === 'metro' ? 'walking_to_station' : 'walking_to_dest');
  }
}

function queueForTrain(person, transfer = false) {
  const ride = person.metroPlan.rides[person.metroRideIndex];
  person.originStation = ride.from;
  person.destStation = ride.to;
  person.state = 'waiting';
  person.waitStart = simTime;
  person.waited = 0;
  person.metroReadyAt = simTime + (transfer ? METRO_TRANSFER_TIME : 0);
  stationQueues[metro.stationById.get(ride.from).index].push(person);
}

function failOuting(person) {
  person.state = person.phase = 'failed';
  leisureActive.delete(person);
  leisureTotals.failed++;
}

function finishLeg(person) {
  if (person.outing) {
    person.arrivedTime = simTime;
    const { x, y } = nodes[person.destination];
    Object.assign(person, { x, y });
    leisureTotals[`${person.mode}Legs`]++;
    if (person.leg === 'morning') {
      person.phase = person.state = 'at_work';
      person.morningArrived = simTime;
      person.returnAt = simTime + person.outing.dwell;
    } else {
      person.phase = person.state = 'done';
      person.eveningArrived = simTime;
      leisureActive.delete(person);
      leisureTotals.completed++;
    }
    return;
  }
  const sameDay = person.legDay === dayIndex;
  const mode = person.mode;
  person.arrivedTime = simTime;
  if (person.leg === 'morning') {
    person.phase = 'at_work';
    person.state = 'at_work';
    person.morningArrived = simTime;
    person.returnAt = Math.max(person.eveningBase, simTime + 10);
    if (sameDay) morningDone++;
  } else if (sameDay) {
    person.phase = 'done';
    person.state = 'done';
    person.eveningArrived = simTime;
    eveningDone++;
  } else {
    // 旧日的晚高峰行程在新一天才到站：回到家，按当天剩余时间接上新一轮通勤。
    Object.assign(person, {
      state: 'home', phase: 'morning', leg: 'morning', mode: null,
      origin: person.home, destination: person.work,
      x: nodes[person.home].x, y: nodes[person.home].y,
      walk: null, carId: null, originStation: null, destStation: null, trainId: null,
      metroPlan: null, metroRideIndex: 0, metroReadyAt: 0,
      departTime: null, morningArrived: null, eveningArrived: simTime,
      waitStart: null, waited: 0,
      morningDepart: Math.max(dayStart + person.morningOffset, simTime + 2)
    });
    person.nextDepartureTry = 0;
  }
  // 行程完成计数仍按实际完成计入当天；morning/evening 的“完成往返”只统计当天出发的行程。
  if (mode === 'car') carLegs++;
  else if (mode === 'metro') metroLegs++;
  else walkLegs++;
}

function updatePerson(p, dt) {
  if (p.state === 'home' && simTime >= p.morningDepart && simTime >= p.nextDepartureTry) {
    depart(p, 'morning');
  }
  if (p.state === 'at_work' && simTime >= p.returnAt && simTime >= p.nextDepartureTry) {
    depart(p, 'evening');
  }
  if (p.state === 'walking_to_station' || p.state === 'walking_to_dest') {
    if (updateWalk(p, dt)) {
      if (p.state === 'walking_to_station') queueForTrain(p);
      else finishLeg(p);
    }
  }
  if (p.state === 'waiting') p.waited += dt;
}

function updatePeople(dt) {
  for (const p of people) updatePerson(p, dt);
  while (nextOuting < leisurePending.length && leisurePending[nextOuting].morningDepart <= simTime) {
    leisureActive.add(leisurePending[nextOuting++]);
  }
  for (const p of leisureActive) updatePerson(p, dt);
}

function createCar(person, route, destination, leg) {
  const firstEdge = route.edges[0];

  const required = requiredTurnLane(firstEdge, route.edges[1], nodes[firstEdge.to]);
  const candidates = required === null ? firstEdge.laneCenters.map((_, i) => i).reverse() : [required];
  const lane = candidates
    .find(i => !laneReserved(firstEdge, i)
      && !laneBlocked(firstEdge, i, CAR_LENGTH + JOIN_GAP));
  if (lane === undefined) return false;

  const car = {
    id: nextCarId++,
    personId: person.id,
    edge: firstEdge.id,
    lane,
    laneChange: null,
    nextLaneChangeAt: 0,
    nextLane: null,
    // 车头落在 stop line 之后一个车长的位置：整台车都在路段上，不会插进路口
    s: CAR_LENGTH,
    v: Math.min(6, firstEdge.speed),
    route: route.nodes.slice(1),   // route[0] = 当前路段的终点
    destination,
    leg,
    spawnTime: simTime,
    edgeEnteredAt: simTime,
    edgeEntryS: CAR_LENGTH,
    planTime: simTime + 1 + (person.id % 8) * 0.35,
    stuckTime: 0,
    length: CAR_LENGTH,
    color: '#fbbf24',
    cross: null,
    nextEdgeId: null,
    nextConn: null
  };

  carsOnEdge(firstEdge.id).push(car);
  cars.push(car);
  carOrder.set(car, nextCarOrder++);
  person.carId = car.id;
  return true;
}

function occupiesLane(car, lane) {
  return car.lane === lane || car.laneChange?.to === lane;
}

function laneEach(edge, lane, visit, includeStartPeers = false) {
  const { peers, startPeers } = edge.laneCenters[lane];
  for (const o of carsOnEdge(edge.id)) {
    if (occupiesLane(o, lane)) visit(o, o.s);
  }
  for (const p of includeStartPeers ? [...peers, ...startPeers] : peers) {
    for (const o of carsOnEdge(p.edgeId)) {
      if (occupiesLane(o, p.lane)) visit(o, o.s + p.shift);
    }
  }
}

function laneReserved(edge, lane) {
  for (const key of crossBlockingByLane[edge.id][lane]) {
    if (crossingCarsByTarget.has(key)) return true;
  }
  return false;
}

function registerCrossingCar(car) {
  const key = crossTargetKey(car.cross.toEdgeId, car.cross.toLane);
  let list = crossingCarsByTarget.get(key);
  if (!list) {
    list = [];
    crossingCarsByTarget.set(key, list);
  }
  // carOrder 与 cars 数组顺序一致；按序插入，查询时无需再排序。
  const order = carOrder.get(car) ?? 0;
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((carOrder.get(list[mid]) ?? 0) <= order) lo = mid + 1;
    else hi = mid;
  }
  list.splice(lo, 0, car);
}

function unregisterCrossingCar(car) {
  const key = crossTargetKey(car.cross.toEdgeId, car.cross.toLane);
  const list = crossingCarsByTarget.get(key);
  if (!list) return;
  const i = list.indexOf(car);
  if (i >= 0) list.splice(i, 1);
  if (list.length === 0) crossingCarsByTarget.delete(key);
}

function laneNeighbours(edge, lane, car) {
  const lead = { rear: Infinity, v: 0 };
  let follower = null;
  const visit = (o, s) => {
    if (o === car) return;
    if (s > car.s || (s === car.s && o.id > car.id)) {
      const rear = s - o.length;
      if (rear < lead.rear) { lead.rear = rear; lead.v = o.v; }
    } else if (!follower || s > follower.s) {
      follower = { car: o, s };
    }
  };
  laneEach(edge, lane, visit);
  // 出口一旦被路口车辆预留，合流车道上的后车就应提前给它留出车身空间。
  // 只遍历目标出口车道（及其并线 peers）的跨路口车，顺序仍按 cars 数组。
  const sources = crossSourcesByLane[edge.id][lane];
  if (sources.length === 1) {
    const [key, shift] = sources[0];
    const list = crossingCarsByTarget.get(key);
    if (list) {
      for (const o of list) {
        const { cross } = o;
        visit(o, Math.max(0, cross.d - cross.conn.len) + shift);
      }
    }
  } else {
    let picked = null;
    for (const [key, shift] of sources) {
      const list = crossingCarsByTarget.get(key);
      if (!list) continue;
      for (const o of list) (picked ??= []).push({ o, shift, order: carOrder.get(o) ?? 0 });
    }
    if (picked) {
      picked.sort((a, b) => a.order - b.order);
      for (const { o, shift } of picked) {
        const { cross } = o;
        visit(o, Math.max(0, cross.d - cross.conn.len) + shift);
      }
    }
  }
  return { lead, follower };
}

// 换算到出口车道坐标；排除入口停止线后方的远处并线车辆。
function exitLeader(edge, lane, car, floor = -car.length / 2) {
  const lead = { rear: Infinity, v: 0 };
  laneEach(edge, lane, (o, s) => {
    if (o === car || s < floor) return;
    const rear = s - o.length;
    if (rear < lead.rear) { lead.rear = rear; lead.v = o.v; }
  }, true);
  return lead;
}

function openExit(edge, lane, car) {
  const lead = exitLeader(edge, lane, car, -CAR_LENGTH - JOIN_GAP);
  // 移动车辆留跟驰净距；下游已停住时必须容得下一整辆车。
  return lead.rear >= (lead.v > 0.25 ? JOIN_GAP : car.length + JOIN_GAP) ? lead : null;
}

function laneBlocked(edge, lane, clearance) {
  let blocked = false;
  laneEach(edge, lane, (o, s) => {
    if (s > -CAR_LENGTH - JOIN_GAP && s - o.length < clearance) blocked = true;
  }, true);
  return blocked;
}

function considerLaneChange(edge, car, required) {
  const remaining = edge.length - car.s;
  if (edge.lanes < 2 || car.laneChange || remaining < STOP_LINE_BUFFER - 1e-6) return;
  const strategic = required !== null && (required !== car.lane || remaining < 110);
  if (strategic && required === car.lane) return;
  if (!strategic && (simTime < car.nextLaneChangeAt || car.s < car.length * 2
    || remaining < Math.max(30, car.v * LANE_CHANGE_SECONDS + car.length))) return;

  const origin = laneNeighbours(edge, car.lane, car);
  const laneSpeed = edge.curveVCap ?? edge.speed;
  const egoAcc = lead => idmAcceleration(car.v, laneSpeed, lead.rear - car.s, lead.v);
  const followerAcc = (follower, rear, v) => idmAcceleration(follower.car.v, laneSpeed, rear - follower.s, v);
  const rear = car.s - car.length;
  let bestLane = null;
  let bestGain = MOBIL_MIN_GAIN;
  for (const lane of [car.lane - 1, car.lane + 1]) {
    if (!edge.laneCenters[lane] || (strategic && Math.abs(lane - required) >= Math.abs(car.lane - required))) continue;
    const target = laneNeighbours(edge, lane, car);
    if (target.lead.rear - car.s < JOIN_GAP + Math.max(0, car.v - target.lead.v) * 0.8) continue;
    let impact = 0;
    if (target.follower) {
      const { follower } = target;
      if (rear - follower.s < JOIN_GAP + Math.max(0, follower.car.v - car.v) * LANE_CHANGE_SECONDS) continue;
      const after = followerAcc(follower, rear, car.v);
      if (after < -MAX_CUT_IN_BRAKE) continue;
      impact += after - followerAcc(follower, target.lead.rear, target.lead.v);
    }
    if (origin.follower) {
      const { follower } = origin;
      impact += followerAcc(follower, origin.lead.rear, origin.lead.v) - followerAcc(follower, rear, car.v);
    }
    const gain = egoAcc(target.lead) - egoAcc(origin.lead) + MOBIL_POLITENESS * impact;
    if (strategic || gain > bestGain) {
      bestGain = gain;
      bestLane = lane;
    }
  }
  if (bestLane !== null) car.laneChange = { from: car.lane, to: bestLane, progress: 0 };
}

function updateCar(car, dt) {
  if (car.cross) { updateCross(car, dt); return; }

  if (car.stuckTime > 180) { arriveCar(car, 'stuckOnRoad'); return; }
  if (simTime - car.spawnTime > MAX_CAR_LEG_TIME) { arriveCar(car, 'timedOut'); return; }

  const edge = edges[car.edge];
  const node = nodes[edge.to];
  const toStop = edge.length - car.s;
  const isFinalEdge = edge.to === car.destination;
  let nextEdge = nextEdgeFor(car, edge);
  let required = requiredTurnLane(edge, nextEdge, node);

  // 靠近路口才考虑改道；太晚的改道不能要求车辆横切另一条车道。
  if (toStop < 70 && !isFinalEdge && simTime >= car.planTime) {
    const committedLane = car.laneChange?.to ?? car.lane;
    const canUseLane = lane => lane === null || lane === committedLane;
    const missedLane = toStop < 12 && car.stuckTime > 3 && !canUseLane(required);
    const next = navigation.suggestReroute({
      edgeId: car.edge, route: car.route, destination: car.destination,
      allowFirstTurn: missedLane ? out => canUseLane(requiredTurnLane(edge, out, node)) : undefined
    });
    const candidate = next?.edges[1];
    const candidateLane = requiredTurnLane(edge, candidate, node);
    const accept = candidate && (canUseLane(candidateLane)
      || toStop >= Math.max(30, car.v * LANE_CHANGE_SECONDS + car.length));
    if (accept) {
      car.route = next.nodes;
      nextEdge = candidate;
      required = candidateLane;
    }
    car.planTime = simTime + (accept ? 8 : 3) + (car.id % 8) * 0.35;
  }

  considerLaneChange(edge, car, required);
  if (car.laneChange) {
    const change = car.laneChange;
    change.progress = Math.min(1, change.progress + dt / LANE_CHANGE_SECONDS);
    if (change.progress >= 1) {
      car.lane = change.to;
      car.laneChange = null;
      car.nextLaneChangeAt = simTime + LANE_CHANGE_COOLDOWN;
      if (car.personId > 0) drivingStats.laneChanges++;
    }
  }

  const legalLane = required === null || car.lane === required;
  car.nextEdgeId = nextEdge ? nextEdge.id : null;
  car.nextLane = nextEdge ? exitLaneFor(edge, nextEdge, car.lane, node) : null;
  car.nextConn = nextEdge ? net.getConnector(edge.id, nextEdge.id, required ?? car.lane, car.nextLane) : null;

  // 停车标志已全部由信号灯取代，进口只按信号相位放行。
  const conn = car.nextConn;
  const rightTurn = node.signalized && nextEdge && turnDirection(edge, nextEdge) === 'right';
  const green = isGreen(edge.to, edge.endAxis ?? edge.axis);
  const mayEnter = !!nextEdge && legalLane && !car.laneChange
    && (green || rightTurn);
  const exit = mayEnter ? openExit(nextEdge, car.nextLane, car) : null;
  const canGo = isFinalEdge || (mayEnter && exit !== null
    && canReserveCross(edge.to, conn)
    && (green || toStop > 25 || hasRightTurnGap(car, edge, conn)));

  const { lead } = laneNeighbours(edge, car.lane, car);
  let sLimit = lead.rear - MIN_GAP;
  // 弯道路段按曲率限速；直线路段没有 curveVCap，仍用道路限速。
  let v0 = edge.curveVCap ?? edge.speed;
  if (car.nextConn) {
    const cap = Math.sqrt(car.nextConn.vCap ** 2 + 2 * 2.4 * Math.max(0, toStop));
    v0 = Math.min(v0, cap);
  }
  let acc = idmAcceleration(car.v, v0, lead.rear - car.s, lead.v);

  if (car.laneChange) {
    const { lead: target } = laneNeighbours(edge, car.laneChange.to, car);
    acc = Math.min(acc, idmAcceleration(car.v, v0, target.rear - car.s, target.v));
    sLimit = Math.min(sLimit, target.rear - MIN_GAP);
  }
  if (canGo && conn) {
    const ahead = connectorLeader(conn, edge.to, exit);
    const rear = edge.length + ahead.rear;
    acc = Math.min(acc, idmAcceleration(car.v, v0, rear - car.s, ahead.v));
    sLimit = Math.min(sLimit, rear - JOIN_GAP, edge.length + ahead.limit);
  }
  if (isFinalEdge || !canGo) {
    sLimit = Math.min(sLimit, edge.length - (isFinalEdge ? ARRIVAL_BUFFER : STOP_LINE_BUFFER));
    if (isFinalEdge) {
      // 到达判定在停止线前 0.3m；不能把终点当 IDM 前车，否则会停在 IDM_S0 外。
      const arrivalSpeed = Math.sqrt(2 * IDM_B * Math.max(0, toStop - ARRIVAL_BUFFER));
      acc = Math.min(acc, (Math.max(1, arrivalSpeed) - car.v) * 3.5);
    } else {
      const stopGap = toStop - (edge.lanes > 1 ? STOP_LINE_BUFFER : 0);
      acc = Math.min(acc, idmAcceleration(car.v, v0, stopGap, 0));
    }
  }

  car.v = clamp(car.v + clamp(acc, -7, IDM_A) * dt, 0, Math.min(edge.curveVCap ?? edge.speed, MAX_SPEED));
  const traverse = Math.min(car.v * dt, Math.max(0, sLimit - car.s));
  car.s += traverse;
  if (traverse < car.v * dt) car.v = traverse / dt;

  if (car.v < 0.25) car.stuckTime += dt;
  else car.stuckTime = 0;

  if (isFinalEdge) {
    if (car.s >= edge.length - 0.3) arriveCar(car);
    return;
  }

  if (canGo && car.s >= edge.length) startCross(car, edge, nextEdge);
}

function canReserveCross(nodeId, conn) {
  for (const { cross } of junctionReservations[nodeId].values()) {
    // 同一路径用跟驰和车身净空限位，不必等整条连接线清空。
    if (cross.conn === conn) continue;
    if (cross.d <= net.connectorClearance(cross.conn, conn)) return false;
  }
  return true;
}

function connectorLeader(conn, nodeId, exit, d = -Infinity) {
  const exitRear = conn.len + exit.rear;
  const lead = { rear: exitRear, v: exit.v, limit: net.connectorFollowingLimit(conn, exitRear + CAR_LENGTH) };
  for (const car of junctionReservations[nodeId].values()) {
    const { cross } = car;
    if (cross.conn !== conn || cross.d <= d) continue;
    const rear = cross.d - car.length;
    if (rear < lead.rear) { lead.rear = rear; lead.v = car.v; }
    lead.limit = Math.min(lead.limit, net.connectorFollowingLimit(conn, cross.d));
  }
  return lead;
}

function nextEdgeFor(car, edge) {
  return car.route.length >= 2 && edge.to !== car.destination
    ? edgeMap.get(key(edge.to, car.route[1])) ?? null : null;
}

function hasRightTurnGap(car, edge, conn) {
  const node = nodes[edge.to];
  const signal = signals[node.id];
  const priorityAxis = signal.phase === 0 || signal.phase === 3 ? 'v' : 'h';
  const untilGreen = signal.phase % 2 === 0 ? 0 : ALL_RED - signal.timer;
  const clearTime = (conn.len + car.length) / conn.vCap + 2;
  // 全红时也要给即将放行的方向让行；在途车辆仍由路口预约保护。
  for (const approach of net.incomingEdges.get(node.id)) {
    if ((approach.endAxis ?? approach.axis) !== priorityAxis || approach.id === edge.id) continue;
    for (const other of carsOnEdge(approach.id)) {
      if (other.cross) continue;
      const distance = approach.length - other.s;
      const reach = Math.min(approach.speed * clearTime, other.v * clearTime + IDM_A * clearTime ** 2 / 2);
      if (distance > reach || untilGreen >= clearTime) continue;
      const next = nextEdgeFor(other, approach);
      if (!next) continue;
      const lane = requiredTurnLane(approach, next, node) ?? other.laneChange?.to ?? other.lane;
      const exit = exitLaneFor(approach, next, lane, node);
      if (net.connectorsConflict(conn, net.getConnector(approach.id, next.id, lane, exit))) return false;
    }
  }
  return true;
}

function recordCarEdge(car, next = null) {
  if (car.edgeEnteredAt === null) return;
  navigation.recordTraversal(car.edge, simTime - car.edgeEnteredAt, car.edgeEntryS, simTime, next !== null, next);
}

function startCross(car, edge, nextEdge) {
  recordCarEdge(car, nextEdge);
  car.cross = {
    conn: car.nextConn,
    d: Math.max(0, car.s - edge.length),
    fromEdgeId: edge.id,
    fromLane: car.lane,
    toEdgeId: nextEdge.id,
    toLane: car.nextLane,
    nodeId: edge.to,
    sBase: edge.length
  };
  junctionReservations[edge.to].set(car.id, car);
  registerCrossingCar(car);
  car.stuckTime = 0;
}

function updateCross(car, dt) {
  const c = car.cross;
  const conn = c.conn;
  const toEdge = edges[c.toEdgeId];

  const exit = exitLeader(toEdge, c.toLane, car, Math.max(-car.length / 2, c.d - conn.len));
  const lead = connectorLeader(conn, c.nodeId, exit, c.d);
  const v0 = Math.min(conn.vCap, toEdge.speed);
  const followingAcc = idmAcceleration(car.v, v0, lead.rear - c.d, lead.v);
  const acc = conn.straight ? followingAcc
    : (v0 - car.v) * 3.5 + followingAcc - idmAcceleration(car.v, v0, Infinity, 0);
  car.v = Math.max(0, car.v + clamp(acc, -7, 3) * dt);

  const limit = Math.min(lead.rear - JOIN_GAP, lead.limit);
  const traverse = Math.min(car.v * dt, Math.max(0, limit - c.d));
  c.d += traverse;
  if (traverse < car.v * dt) car.v = traverse / dt;
  car.s = c.sBase + c.d;
  car.stuckTime = car.v < 0.25 ? car.stuckTime + dt : 0;

  // 出口被别处的车堵死时兜底，避免长期占着路口
  if (car.stuckTime > 30) { arriveCar(car, 'stuckInJunction'); return; }

  // 车尾越过连接线终点后才释放预约；此前车身中心已沿出口车道渲染。
  if (c.d >= conn.len + car.length - 1e-6) finishCross(car);
}

function finishCross(car) {
  const c = car.cross;
  const toEdge = edges[c.toEdgeId];
  const fromCars = carsOnEdge(c.fromEdgeId);

  const i = fromCars.indexOf(car);
  if (i >= 0) fromCars.splice(i, 1);

  car.s = c.d - c.conn.len;
  car.edge = toEdge.id;
  car.lane = c.toLane;
  unregisterCrossingCar(car);
  car.cross = null;
  car.nextEdgeId = null;
  car.nextLane = null;
  car.nextConn = null;
  car.v = Math.min(car.v, toEdge.speed);
  carsOnEdge(toEdge.id).push(car);
  if (car.route.length > 1) car.route.shift();
  car.edgeEnteredAt = simTime;
  car.edgeEntryS = car.s;
  car.stuckTime = 0;

  junctionReservations[c.nodeId].delete(car.id);
}

function arriveCar(car, reason = 'arrived') {
  if (car.personId > 0) drivingStats[reason]++;
  if (reason === 'arrived') recordCarEdge(car);
  if (car.cross) {
    unregisterCrossingCar(car);
    junctionReservations[car.cross.nodeId].delete(car.id);
    car.cross = null;
  }
  const edgeCars = carsOnEdge(car.edge);
  const i = edgeCars.indexOf(car);
  if (i >= 0) edgeCars.splice(i, 1);
  const j = cars.indexOf(car);
  if (j >= 0) cars.splice(j, 1);

  const person = personForId(car.personId);
  if (person) {
    person.carId = null;
    if (person.outing && reason !== 'arrived') failOuting(person);
    else finishLeg(person);
  }
}

function departureDirection(train, line) {
  // 环线只有单向循环，不会在端点折返。
  if (line.loop) return 1;
  if (train.nextStation === 0) return 1;
  if (train.nextStation === line.stationIds.length - 1) return -1;
  return train.dir;
}

function updateTrains(dt) {
  for (const t of trains) {
    const line = metro.lineById.get(t.lineId);
    let remaining = dt;
    while (remaining > 0) {
      if (t.state === 'dwelling') {
        boardTrain(t, line);
        if (remaining + 1e-9 < t.dwell) {
          t.dwell -= remaining;
          break;
        }
        remaining = Math.max(0, remaining - t.dwell);
        t.dir = departureDirection(t, line);
        t.nextStation += t.dir;
        t.state = 'moving';
        t.dwell = 0;
        continue;
      }

      const start = line.stationPositions[t.nextStation - t.dir];
      const target = line.stationPositions[t.nextStation];
      const meters = Math.abs(target - start);
      const duration = metroRunningSeconds(meters);
      const untilArrival = duration - t.segmentElapsed;
      if (remaining + 1e-9 < untilArrival) {
        t.segmentElapsed += remaining;
        t.pos = start + t.dir * metroProgress(meters, t.segmentElapsed);
        break;
      }
      remaining = Math.max(0, remaining - untilArrival);
      t.pos = target;
      // 环线的闭合段到首站后归零，同一站只停一次。
      if (line.loop && t.nextStation === line.uniqueStops) {
        t.nextStation = 0;
        t.pos = 0;
      }
      t.state = 'dwelling';
      t.dwell = METRO_DWELL;
      t.segmentElapsed = 0;
      alightTrain(t, line.stationIds[t.nextStation]);
      boardTrain(t, line);
    }
  }
}

function alightTrain(train, stationId) {
  const remain = [];
  for (const pid of train.load) {
    const p = personForId(pid);
    if (p.destStation !== stationId) {
      remain.push(pid);
      continue;
    }
    p.trainId = null;
    const plan = p.metroPlan;
    if (p.metroRideIndex + 1 < plan.rides.length) {
      p.metroRideIndex++;
      queueForTrain(p, true);
    } else {
      startWalk(p, plan.egressPath, 'walking_to_dest');
    }
  }
  train.load = remain;
}

// 环线单方向可达：目的地任一出现序号在运行方向前方的环内距离 > 0。
function loopAhead(line, stop, to) {
  const u = line.uniqueStops;
  const from = ((stop % u) + u) % u;
  const indices = line.stopIndices?.get(to);
  if (!indices) return false;
  return indices.some(index => {
    const target = ((index % u) + u) % u;
    return (target - from + u) % u > 0;
  });
}

function boardTrain(train, line) {
  const stop = train.nextStation;
  const station = metro.stationById.get(line.stationIds[stop]);
  const queue = stationQueues[station.index];
  const dir = departureDirection(train, line);
  let i = 0;
  while (i < queue.length && train.load.length < METRO_CAPACITY) {
    const p = queue[i];
    const ride = p.metroPlan.rides[p.metroRideIndex];
    // 环线按环形前方距离判断；非环线沿用有序站号的单向判断。
    const ahead = ride.lineId !== line.id ? false : line.loop
      ? loopAhead(line, stop, ride.to)
      : (line.stopIndex.get(ride.to) - stop) * dir > 0;
    if (ahead && p.metroReadyAt <= simTime) {
      queue.splice(i, 1);
      p.state = 'on_train';
      p.trainId = train.id;
      p.waited = simTime - p.waitStart;
      train.load.push(p.id);
    } else {
      i++;
    }
  }
}

function publishNavigationTraffic() {
  const queues = [];
  for (const car of cars) {
    if (car.v >= 2 || (!car.cross && car.stuckTime === 0 && car.s < CAR_LENGTH * 2)) continue;
    const edgeId = car.cross?.toEdgeId ?? car.edge;
    const queue = queues[edgeId] ??= { edgeId, count: 0, oldestWait: 0 };
    queue.count++;
    queue.oldestWait = Math.max(queue.oldestWait, car.stuckTime);
  }
  navigation.publish(simTime, queues.filter(Boolean));
}

function estimateDriveRemaining(car) {
  return navigation.estimateRemaining({
    edgeId: car.edge, s: car.s, route: car.route, destination: car.destination,
    crossing: car.cross && {
      toEdgeId: car.cross.toEdgeId,
      fromLane: car.cross.fromLane,
      toLane: car.cross.toLane,
      progress: car.cross.d,
      length: car.length,
      conn: car.cross.conn
    }
  });
}

// ---------- 主循环 ----------
function update(dt) {
  simTime += dt;

  let dayGuard = 0;
  // 到 06:00 立即翻日；还没走完的旧日行程继续在路上跑，不做 120 秒等待或清场。
  while (simTime >= dayStart + DAY_LENGTH && dayGuard++ < 5) startNewDay();

  updateSignals(dt);
  updatePeople(dt);
  updateTrains(dt);

  // 过路口的车先更新；同一路段前车先于后车更新。
  const order = [...cars].sort((a, b) => (b.cross ? 1 : 0) - (a.cross ? 1 : 0) || b.s - a.s || b.id - a.id);
  for (const car of order) updateCar(car, dt);
  if (simTime - navigation.time >= 1) publishNavigationTraffic();
}

  function selectPerson(p) {
    selectedPerson = p;
    if (onSelectionChange) onSelectionChange(p);
  }

  function createSnapshot() {
    if (!random.getState || !random.setState) throw new Error('当前随机源不支持存档。');
    if (people.length !== population) throw new Error('仿真尚未初始化。');
    const serializePerson = ({ metroPlan, nextDepartureTry, ...p }) => ({
      ...p, nextDepartureTry: nextDepartureTry === Infinity ? null : nextDepartureTry
    });
    return structuredClone({
      simTime, dayStart, dayIndex, paused, speedMultiplier, nextCarId, population,
      counts: { morningDeparted, eveningDeparted, morningDone, eveningDone, carLegs, metroLegs, walkLegs },
      drivingStats,
      navigation: navigation.createSnapshot(),
      randomState: random.getState(), selectedPersonId: selectedPerson?.id ?? null,
      signals, trains,
      outings: {
        people: [...leisurePeople.values()].map(serializePerson), pending: leisurePending.slice(nextOuting).map(p => p.id),
        active: [...leisureActive].map(p => p.id), nextId: nextOutingId, totals: leisureTotals
      },
      people: people.map(serializePerson),
      cars: cars.map(({ cross, nextConn, ...car }) => {
        if (!cross) return { ...car, cross: null };
        const { conn, ...progress } = cross;
        return { ...car, cross: progress };
      }),
      carsByEdge: carsByEdge.map(lane => lane.map(car => car.id)),
      stationQueues: stationQueues.map(queue => queue.map(p => p.id))
    });
  }

  function restoreSnapshot(data) {
    const requireState = ok => { if (!ok) throw new Error('存档中的仿真状态无效。'); };
    const finite = (...values) => values.every(Number.isFinite);
    const uint = (value, min = 0, max = Number.MAX_SAFE_INTEGER) => (
      Number.isSafeInteger(value) && value >= min && value <= max
    );
    const validIndex = (value, list) => uint(value, 0, list.length - 1);
    const validLane = (lane, edgeId) => uint(lane, 0, edges[edgeId].lanes - 1);
    // 人数随存档走；没有该字段的旧存档按默认 400 人兼容。
    const savedPopulation = data?.population === undefined ? POPULATION : normalizePopulation(data.population);
    const validPersonId = id => uint(id, 1, savedPopulation);
    const counts = ['morningDeparted', 'eveningDeparted', 'morningDone', 'eveningDone', 'carLegs', 'metroLegs', 'walkLegs'];

    requireState(data && savedPopulation !== null && finite(data.simTime, data.dayStart)
      && data.simTime >= data.dayStart && data.dayStart >= 0
      && uint(data.dayIndex, 1) && uint(data.nextCarId, 1) && typeof data.paused === 'boolean'
      && Number.isFinite(data.speedMultiplier) && data.speedMultiplier > 0 && data.speedMultiplier <= MAX_PLAYBACK_SPEED
      && counts.every(k => uint(data.counts?.[k], 0, 3 * savedPopulation))
      && uint(data.randomState, 0, 0xffffffff) && typeof random.setState === 'function'
      && Array.isArray(data.signals) && data.signals.length === nodes.length
      && Array.from(data.signals).every(s => uint(s?.phase, 0, 3) && finite(s.timer)));

    if (data.drivingStats !== undefined) {
      requireState(Object.keys(drivingStats).every(k => uint(data.drivingStats?.[k])));
      const { arrived, timedOut, stuckOnRoad, stuckInJunction } = data.drivingStats;
      requireState(arrived + timedOut + stuckOnRoad + stuckInJunction <= data.counts.carLegs);
      for (const k of Object.keys(drivingStats)) drivingStats[k] = data.drivingStats[k];
    }

    requireState(Array.isArray(data.people) && data.people.length === savedPopulation);
    const personStates = ['home', 'at_work', 'done', 'driving', 'walking_to_station', 'walking_to_dest', 'waiting', 'on_train'];
    const restorePerson = (p, isOuting = false) => {
      // 旧存档没有每日班次偏移和在途行程所属日：从绝对时刻/当前日反推。
      p.morningOffset ??= Math.max(0, Math.min(DAY_LENGTH, p.morningDepart - data.dayStart));
      p.eveningOffset ??= Math.max(0, Math.min(DAY_LENGTH, p.eveningBase - data.dayStart));
      p.legDay ??= data.dayIndex;
      requireState((personStates.includes(p.state) || (isOuting && p.state === 'failed'))
        && [null, 'car', 'metro', 'walk'].includes(p.mode)
        && [p.home, p.work, p.origin, p.destination].every(id => validIndex(id, nodes))
        && finite(p.x, p.y, p.morningDepart, p.eveningBase, p.returnAt, p.metroReadyAt, p.waited)
        && finite(p.morningOffset, p.eveningOffset) && p.morningOffset >= 0 && p.morningOffset <= DAY_LENGTH
        && p.eveningOffset >= 0 && p.eveningOffset <= DAY_LENGTH && uint(p.legDay, 1, data.dayIndex)
        && [p.departTime, p.arrivedTime, p.morningArrived, p.eveningArrived, p.waitStart, p.nextDepartureTry]
          .every(v => v === null || finite(v)));
      if (p.walk !== null) {
        const { pts, segs, total, dist } = p.walk;
        requireState(pts.length > 0 && pts.every(q => finite(q?.x, q?.y))
          && segs.length === pts.length - 1 && segs.every(Number.isFinite) && finite(total, dist));
      }
      if (p.state === 'walking_to_station' || p.state === 'walking_to_dest') requireState(p.walk !== null);
      if (['walking_to_station', 'waiting', 'on_train'].includes(p.state)) requireState(p.mode === 'metro');
      // 方式已经确定；接驳方案只依赖路网和 OD，不需要重新比较实时驾车用时。
      p.metroPlan = p.mode === 'metro' ? metroPlanner.plan(p.origin, p.destination, { requireRide: true })
        : p.mode === 'walk' && p.origin !== p.destination ? metroPlanner.plan(p.origin, p.destination) : null;
      if (p.mode === 'metro') {
        const ride = p.metroPlan?.rides[p.metroRideIndex];
        requireState(ride && ride.from === p.originStation && ride.to === p.destStation);
      }
      if (p.state === 'driving') requireState(p.mode === 'car');
      p.nextDepartureTry ??= Infinity;
    };
    for (const [i, p] of data.people.entries()) {
      requireState(p?.id === i + 1 && p.outing === undefined);
      restorePerson(p);
    }

    const outings = data.outings;
    if (outings !== undefined) {
      const limit = outingLimit(savedPopulation);
      requireState(outings && Array.isArray(outings.people) && Array.isArray(outings.pending)
        && Array.isArray(outings.active) && Number.isSafeInteger(outings.nextId) && outings.nextId < 0
        && outings.pending.length <= limit && Object.keys(leisureTotals).every(k => uint(outings.totals?.[k])));
      nextOutingId = outings.nextId;
      for (const p of outings.people) {
        requireState(Number.isSafeInteger(p?.id) && p.id < 0 && p.id > nextOutingId && !leisurePeople.has(p.id)
          && validOuting(net, p.outing, Math.floor(p.outing?.departAt / DAY_LENGTH) * DAY_LENGTH)
          && p.outing.departAt < data.dayStart + DAY_LENGTH && p.home === p.outing.origin && p.work === p.outing.destination
          && p.morningDepart === p.outing.departAt && ['morning', 'evening'].includes(p.leg));
        restorePerson(p, true);
        leisurePeople.set(p.id, p);
      }
      const scheduled = new Set();
      leisurePending = outings.pending.map(id => {
        const p = leisurePeople.get(id);
        requireState(p?.state === 'home' && !scheduled.has(id) && p.morningDepart >= data.dayStart);
        scheduled.add(id);
        return p;
      });
      requireState(leisurePending.every((p, i, list) => !i || p.morningDepart >= list[i - 1].morningDepart));
      for (const id of outings.active) {
        const p = leisurePeople.get(id);
        requireState(p && !['failed', 'done'].includes(p.state) && !scheduled.has(id));
        scheduled.add(id);
        leisureActive.add(p);
      }
      requireState([...leisurePeople.values()].every(p => scheduled.has(p.id) || ['failed', 'done'].includes(p.state)));
      leisureTotals = outings.totals;
    }
    const personById = id => validPersonId(id) ? data.people[id - 1] : leisurePeople.get(id) ?? null;
    requireState(data.selectedPersonId === null || Boolean(personById(data.selectedPersonId)));

    const legacyDrivingState = data.drivingStats === undefined;
    const carById = new Map();
    // 存档里的 cars 顺序就是续跑的遍历顺序；局部索引按该顺序重建，不假定 id 有序。
    crossingCarsByTarget.clear();
    nextCarOrder = 0;
    for (const car of data.cars) {
      carOrder.set(car, nextCarOrder++);
      const owner = personById(car.personId);
      requireState(uint(car.id, 1, data.nextCarId - 1) && !carById.has(car.id)
        && owner?.state === 'driving' && owner.carId === car.id && validIndex(car.edge, edges)
        && validIndex(car.destination, nodes) && Array.isArray(car.route) && car.route.every(id => validIndex(id, nodes))
        && (car.nextEdgeId === null || validIndex(car.nextEdgeId, edges))
        && finite(car.s, car.v, car.spawnTime, car.planTime, car.stuckTime) && car.length === CAR_LENGTH);
      if (legacyDrivingState) {
        // 旧存档的唯一车道与现在的内侧车道中心线一致。
        car.lane = 0;
        car.laneChange = null;
        car.nextLaneChangeAt = 0;
        if (car.nextEdgeId !== null && edges[car.nextEdgeId].from !== edges[car.edge].to) car.nextEdgeId = null;
        car.nextLane = car.nextEdgeId === null ? null : 0;
      }
      if (car.edgeEnteredAt === undefined) {
        // 旧主线存档没记导航采样起点：本段从读档时刻起重新计时，别把出生时间当成穿越起点。
        car.edgeEnteredAt = null;
        car.edgeEntryS = 0;
        car.planTime = data.simTime + (car.id % 8) * 0.35;
      }
      // 跨日时旧日出发的车仍在路上，进入路段的时刻允许落在前一天。
      requireState(finite(car.edgeEntryS) && car.edgeEntryS >= 0 && (car.edgeEnteredAt === null
        || (finite(car.edgeEnteredAt) && car.edgeEnteredAt >= data.dayStart - DAY_LENGTH
          && car.edgeEnteredAt <= data.simTime)));
      requireState(validLane(car.lane, car.edge) && finite(car.nextLaneChangeAt)
        && (car.nextEdgeId === null ? car.nextLane === null
          : edges[car.nextEdgeId].from === edges[car.edge].to && validLane(car.nextLane, car.nextEdgeId)));
      if (car.laneChange !== null) {
        const { from, to, progress } = car.laneChange ?? {};
        requireState(car.cross === null && from === car.lane && validLane(to, car.edge)
          && Math.abs(from - to) === 1 && finite(progress) && progress >= 0 && progress < 1);
      }
      carById.set(car.id, car);
      const from = edges[car.edge];
      const next = edges[car.nextEdgeId];
      const entryLane = car.cross ? car.lane : requiredTurnLane(from, next, nodes[from.to]) ?? car.lane;
      car.nextConn = next ? net.getConnector(from.id, next.id, entryLane, car.nextLane) : null;
      if (car.cross !== null) {
        const cross = car.cross;
        const { fromEdgeId, toEdgeId, nodeId, d, sBase } = cross;
        const fromLane = legacyDrivingState ? 0 : cross.fromLane;
        const toLane = legacyDrivingState ? 0 : cross.toLane;
        requireState(fromEdgeId === car.edge && toEdgeId === car.nextEdgeId && validIndex(toEdgeId, edges)
          && nodeId === edges[fromEdgeId].to && nodeId === edges[toEdgeId].from
          && fromLane === car.lane && toLane === car.nextLane && finite(d, sBase) && d >= 0);
        cross.fromLane = fromLane;
        cross.toLane = toLane;
        cross.conn = car.nextConn;
        requireState(d < cross.conn.len + car.length);
        // 读档不依赖车辆排列顺序：同路径检查净距，不同路径检查冲突区。
        for (const other of junctionReservations[nodeId].values()) {
          const ahead = other.cross;
          if (cross.conn === ahead.conn) {
            const frontD = Math.max(d, ahead.d);
            const backD = Math.min(d, ahead.d);
            requireState(backD <= Math.min(frontD - car.length - JOIN_GAP,
              net.connectorFollowingLimit(cross.conn, frontD)) + 1e-6);
          } else {
            requireState(d > net.connectorClearance(cross.conn, ahead.conn)
              || ahead.d > net.connectorClearance(ahead.conn, cross.conn));
          }
        }
        junctionReservations[nodeId].set(car.id, car);
        registerCrossingCar(car);
      }
    }
    const indexedCars = new Set();
    requireState(data.carsByEdge.length === edges.length);
    for (const [edgeId, ids] of data.carsByEdge.entries()) {
      for (const id of ids) {
        const car = carById.get(id);
        requireState(car?.edge === edgeId && !indexedCars.has(id));
        carsByEdge[edgeId].push(car);
        indexedCars.add(id);
      }
    }
    requireState(indexedCars.size === carById.size);

    const expectedTrains = createTrains(net);
    const passengers = new Set();
    requireState(data.trains.length === expectedTrains.length);
    for (const [i, train] of data.trains.entries()) {
      const line = metro.lineById.get(train.lineId);
      requireState(train.id === expectedTrains[i].id && train.lineId === expectedTrains[i].lineId
        && ['moving', 'dwelling'].includes(train.state) && [-1, 1].includes(train.dir)
        && finite(train.pos, train.dwell, train.segmentElapsed) && train.pos >= 0 && train.pos <= line.length
        && train.dwell >= 0 && train.dwell <= METRO_DWELL && train.segmentElapsed >= 0
        && validIndex(train.nextStation, line.stationIds)
        && Array.isArray(train.load) && train.load.length <= METRO_CAPACITY);
      if (train.state === 'moving') {
        requireState(validIndex(train.nextStation - train.dir, line.stationIds));
        const start = line.stationPositions[train.nextStation - train.dir];
        const end = line.stationPositions[train.nextStation];
        requireState(train.segmentElapsed <= metroRunningSeconds(Math.abs(end - start)) && train.dwell === 0);
      } else {
        requireState(train.segmentElapsed === 0 && train.pos === line.stationPositions[train.nextStation]
          && (!line.loop || train.nextStation < line.uniqueStops));
      }
      for (const id of train.load) {
        const p = personById(id);
        requireState(p?.state === 'on_train' && p.trainId === train.id && !passengers.has(id)
          && p.metroPlan?.rides[p.metroRideIndex]?.lineId === train.lineId);
        passengers.add(id);
      }
    }
    const waiting = new Set();
    requireState(data.stationQueues.length === metro.stations.length);
    stationQueues = data.stationQueues.map((ids, i) => ids.map(id => {
      const p = personById(id);
      requireState(p?.state === 'waiting' && p.mode === 'metro' && p.originStation === metro.stations[i].id && !waiting.has(id));
      waiting.add(id);
      return p;
    }));
    for (const p of [...data.people, ...leisurePeople.values()]) {
      requireState((p.state === 'driving' ? carById.get(p.carId)?.personId === p.id : p.carId === null)
        && (p.state === 'on_train' ? passengers.has(p.id) : p.trainId === null)
        && (p.state !== 'waiting' || waiting.has(p.id)));
    }

    ({ simTime, dayStart, dayIndex, paused, speedMultiplier, nextCarId, people, cars, trains } = data);
    population = savedPopulation;
    ({ morningDeparted, eveningDeparted, morningDone, eveningDone, carLegs, metroLegs, walkLegs } = data.counts);
    if (data.drivingStats === undefined && data.drivingOutcomes !== undefined) {
      // 导航分支旧存档只有到达/超时两个合计数。到达是真的到达，可以并入 arrived；
      // 超时那一桶混装了 timedOut/stuckOnRoad/stuckInJunction，无法细分，按主线口径不猜。
      const outcomes = data.drivingOutcomes;
      requireState(uint(outcomes?.carArrivals) && uint(outcomes?.carTimeouts)
        && outcomes.carArrivals + outcomes.carTimeouts <= carLegs);
      drivingStats.arrived = outcomes.carArrivals;
    }
    if (data.navigation !== undefined) navigation.restoreSnapshot(data.navigation, simTime);
    else publishNavigationTraffic();
    for (const [i, signal] of data.signals.entries()) Object.assign(signals[i], signal);
    selectedPerson = personById(data.selectedPersonId);
    random.setState(data.randomState);
    if (outings === undefined) setupLeisureDay();
  }

  if (snapshot !== null) restoreSnapshot(structuredClone(snapshot));

  // 显式应用新人数：校验后重启（回到第 1 天 06:00），路网与其它配置保持不变。
  function setPopulation(count) {
    const next = normalizePopulation(count);
    if (next === null) {
      throw new Error(`人口数量无效：需为 ${POPULATION_MIN}–${POPULATION_MAX} 的整数。`);
    }
    population = next;
    reset();
    return population;
  }

  return {
    net,
    router,
    planDrive: navigation.plan,
    get roadTraffic() { return navigation.roadTraffic(); },
    estimateDriveRemaining,
    metroPlanner,
    reset,
    setPopulation,
    createSnapshot,
    step: update,
    signalPhase: (id) => signals[id].phase,
    selectPerson,
    findPerson: (id) => personForId(id) ?? null,
    get people() { return people; },
    get leisurePeople() { return [...leisurePeople.values()]; },
    get activeLeisurePeople() { return leisureActive.values(); },
    get leisureWalkers() {
      return [...leisureActive].filter(p => p.state === 'walking_to_station' || p.state === 'walking_to_dest');
    },
    get leisureStats() {
      let active = 0, visiting = 0;
      for (const p of leisureActive) {
        if (p.state === 'at_work') visiting++;
        else if (p.state !== 'home') active++;
      }
      return { active, visiting, ...leisureTotals };
    },
    get cars() { return cars; },
    get trains() { return trains; },
    get stationQueues() { return stationQueues; },
    get nodeBusy() { return junctionReservations.map(r => r.keys().next().value ?? null); },
    get time() { return simTime; },
    get dayStart() { return dayStart; },
    get dayIndex() { return dayIndex; },
    get population() { return population; },
    get paused() { return paused; },
    set paused(v) { paused = !!v; },
    get speed() { return speedMultiplier; },
    set speed(v) {
      if (Number.isFinite(v) && v > 0 && v <= MAX_PLAYBACK_SPEED) speedMultiplier = v;
    },
    get selectedPerson() { return selectedPerson; },
    get drivingStats() { return { ...drivingStats }; },
    get counts() {
      return { morningDeparted, eveningDeparted, morningDone, eveningDone, carLegs, metroLegs, walkLegs };
    },
    set onSelectionChange(fn) { onSelectionChange = fn; },
    set onDayChange(fn) { onDayChange = fn; },
    set onReset(fn) { onReset = fn; }
  };
}
