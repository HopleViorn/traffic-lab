import {
  POPULATION, DAY_LENGTH, ENTRY_CLEARANCE, CAR_LENGTH, MAX_CAR_LEG_TIME,
  GREEN, ALL_RED, STOP_SIGN_WAIT, IDM_A, IDM_B, IDM_T, IDM_S0,
  METRO_CAPACITY, METRO_SPEED, METRO_DWELL, WALK_SPEED,
  M_PER_PX, MAX_SPEED
} from './constants.js';
import { clamp, lerp, mulberry32 } from './utils.js';
import { createNetwork } from './network.js';
import { createRouter } from './routing.js';
import { createNavigation } from './navigation.js';
import { createPeople, createTrains } from './scenario.js';
import { createMetroPlanner, METRO_TRANSFER_TIME } from './metro.js';

// 车身之间绝对不能低于的净距（米）。IDM 稳态会停在 IDM_S0，这里只是硬兜底，
// 保证任何情况下（合流、路口、跨帧）两辆车的车身都不会插进对方。
const MIN_GAP = 0.6;
// 合流进一条车道时至少要留出的净距：不能一进路口就贴着前车车尾。
const JOIN_GAP = IDM_S0;

// 仿真核心：不读 DOM、不碰 canvas，可单独在 Node 里跑。
export function createSimulation({
  network: net = createNetwork(),
  random = mulberry32(Math.random() * 0x100000000),
  snapshot = null
} = {}) {
  const { nodes, edges, edgeMap, metro } = net;
  const key = net.key;
  const carsByEdge = edges.map(() => []);
  const carsOnEdge = (id) => carsByEdge[id];
  const router = createRouter(net, random, carsOnEdge);
  const navigation = createNavigation(net);
  const metroPlanner = createMetroPlanner(net);
  const signals = nodes.map(n => ({ phase: 0, timer: n.signalOffset ?? 0 }));

  let people = [];
  let cars = [];
  let nodeBusy = new Array(nodes.length).fill(null);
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
  let carArrivals = 0;
  let carTimeouts = 0;
  let metroLegs = 0;
  let walkLegs = 0;
  let nextCarId = 1;

  let onSelectionChange = null;
  let onDayChange = null;
  let onReset = null;

  function initPeople() {
    people = createPeople(net, random, dayStart);
  }

  function initTrains() {
    trains = createTrains(net);
    stationQueues = metro.stations.map(() => []);
  }

  function resetSignals() {
    for (const n of nodes) {
      signals[n.id].phase = 0;
      signals[n.id].timer = n.signalOffset ?? 0;
    }
  }

// ---------- 信号 ----------
function updateSignals(dt) {
  for (const n of nodes) {
    if (!n.signalized) continue;
    const signal = signals[n.id];
    signal.timer += dt;
    const dur = signal.phase % 2 === 0 ? GREEN : ALL_RED;
    if (signal.timer >= dur) {
      signal.timer = 0;
      signal.phase = (signal.phase + 1) % 4;
    }
  }
}

function isGreen(nodeIndex, axis) {
  return !nodes[nodeIndex].signalized || signals[nodeIndex].phase === (axis === 'h' ? 2 : 0);
}

  function reset() {
    cars = [];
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
    carArrivals = 0;
    carTimeouts = 0;
    navigation.reset(simTime);
    metroLegs = 0;
    walkLegs = 0;
    nextCarId = 1;
    for (const edgeCars of carsByEdge) edgeCars.length = 0;
    nodeBusy = new Array(nodes.length).fill(null);
    initPeople();
    initTrains();
    resetSignals();
    if (onSelectionChange) onSelectionChange(selectedPerson);
    if (onReset) onReset();
  }

  function startNewDay() {
    dayIndex++;
    dayStart = simTime;
    cars = [];
    for (const edgeCars of carsByEdge) edgeCars.length = 0;
    nodeBusy = new Array(nodes.length).fill(null);
    selectedPerson = null;
    morningDeparted = 0;
    eveningDeparted = 0;
    morningDone = 0;
    eveningDone = 0;
    carLegs = 0;
    carArrivals = 0;
    carTimeouts = 0;
    navigation.reset(simTime);
    metroLegs = 0;
    walkLegs = 0;
    nextCarId = 1;
    initPeople();
    initTrains();
    resetSignals();
    if (onSelectionChange) onSelectionChange(selectedPerson);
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
  const carOption = samePlace ? null : router.findRoute(origin, destination, 'congestion');
  const rail = samePlace ? null : metroPlanner.plan(origin, destination, { requireRide: true });
  const drive = carOption && (!rail || carOption.seconds <= rail.seconds);
  const plan = drive || samePlace ? null : rail ?? metroPlanner.plan(origin, destination);

  if (drive && !createCar(person, navigation.plan(origin, destination) ?? carOption, destination, leg)) {
    person.nextDepartureTry = simTime + 0.4 + random() * 0.6;
    return;
  }
  if (!samePlace && !drive && !plan) {
    person.nextDepartureTry = Infinity;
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
  if (leg === 'morning') morningDeparted++;
  else eveningDeparted++;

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

function finishLeg(person) {
  if (person.leg === 'morning') {
    person.phase = 'at_work';
    person.state = 'at_work';
    person.morningArrived = simTime;
    person.returnAt = Math.max(person.eveningBase, simTime + 10);
    morningDone++;
  } else {
    person.phase = 'done';
    person.state = 'done';
    person.eveningArrived = simTime;
    eveningDone++;
  }

  person.arrivedTime = simTime;
  if (person.mode === 'car') carLegs++;
  else if (person.mode === 'metro') metroLegs++;
  else walkLegs++;
}

function updatePeople(dt) {
  for (const p of people) {
    if (p.state === 'home' && simTime >= p.morningDepart && simTime >= p.nextDepartureTry) {
      depart(p, 'morning');
    }

    if (p.state === 'at_work' && simTime >= p.returnAt && simTime >= p.nextDepartureTry) {
      depart(p, 'evening');
    }

    if (p.state === 'walking_to_station' || p.state === 'walking_to_dest') {
      const done = updateWalk(p, dt);
      if (done) {
        if (p.state === 'walking_to_station') {
          queueForTrain(p);
        } else {
          finishLeg(p);
        }
      }
    }

    if (p.state === 'waiting') {
      p.waited += dt;
    }
  }
}

function createCar(person, route, destination, leg) {
  const firstEdge = route.edges[0];

  // 起点排满时先不生成，等下一帧再试。
  // 另外：路口里正有车要拐进这条车道（含并线车道）时也不能凭空出现，
  // 否则会直接压到过路车上。
  if (cars.some(c => c.cross && laneOf(c.cross.toEdgeId, firstEdge))) return false;
  if (laneBlocked(firstEdge, CAR_LENGTH + JOIN_GAP)) return false;

  const car = {
    id: nextCarId++,
    personId: person.id,
    edge: firstEdge.id,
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
    nextConn: null,
    yieldNode: null,
    yieldTimer: 0
  };

  carsOnEdge(firstEdge.id).push(car);
  cars.push(car);
  person.carId = car.id;
  return true;
}

// 同车道前车：返回“最靠后的前车车尾”和它的速度。
// 两车 s 恰好相等时用 id 决出先后，否则双方都会把对方当成自己身后而不减速。
// edge.peers 里的路段与本路段是同一条车道（例如匝道末端压在地面车道上），
// 它们的车要按 shift 换算到本路段的 s 一起比较。
function laneEach(edge, visit) {
  for (const o of carsOnEdge(edge.id)) visit(o, o.s);
  for (const p of edge.peers) {
    for (const o of carsOnEdge(p.edgeId)) visit(o, o.s + p.shift);
  }
}

// otherId 是否用着 edge 这条车道（本身、并线车道，或从同一停止线分岔出去的路段）
function laneOf(otherId, edge) {
  if (otherId === edge.id) return true;
  return edge.peers.some(p => p.edgeId === otherId)
    || edge.startPeers.some(p => p.edgeId === otherId);
}

function leadOf(edge, car) {
  let rear = Infinity;
  let v = 0;
  laneEach(edge, (o, s) => {
    if (o === car) return;
    const ahead = s > car.s || (s === car.s && o.id > car.id);
    if (!ahead) return;
    const r = s - o.length;
    if (r < rear) { rear = r; v = o.v; }
  });
  return { rear, v };
}

// 本车道（含并线车道）上，本车车头最多能停到哪：最近的前车车尾再退一个合流净距。
// 车头已经在本车车身范围之后的（整台车都在后面）不算障碍，免得远处的车把路口堵死。
function joinRoom(edge, car) {
  let room = Infinity;
  const floor = -car.length / 2;
  laneEach(edge, (o, s) => {
    if (o === car || s < floor) return;
    const r = s - o.length - JOIN_GAP;
    if (r < room) room = r;
  });
  return room;
}

// 车道上 stop line 之后 clearance 米内是否已经有车。除了并线车道（合流），
// 还要看从同一个停止线分岔出去的另一条路段：出路口那几十米抢的是同一个位置。
function laneBlocked(edge, clearance) {
  let blocked = false;
  const visit = (o, s) => {
    if (s > 0 && s - o.length < clearance) blocked = true;
  };
  laneEach(edge, visit);
  for (const p of edge.startPeers) {
    for (const o of carsOnEdge(p.edgeId)) visit(o, o.s + p.shift);
  }
  return blocked;
}

function updateCar(car, dt) {
  if (car.cross) { updateCross(car, dt); return; }

  if (simTime - car.spawnTime > MAX_CAR_LEG_TIME || car.stuckTime > 120) { arriveCar(car, false); return; }

  const edge = edges[car.edge];
  const toStop = edge.length - car.s;
  const isFinalEdge = edge.to === car.destination;

  // 只在可改变转向时评估；用稳定的车号错开查询，并为真正的改道保留冷却时间。
  if (toStop < 70 && !isFinalEdge && simTime >= car.planTime) {
    const next = navigation.suggestReroute({ edgeId: car.edge, route: car.route, destination: car.destination });
    if (next) car.route = next.nodes;
    car.planTime = simTime + (next ? 8 : 3) + (car.id % 8) * 0.35;
  }

  let nextEdge = null;
  if (!isFinalEdge && car.route.length >= 2) {
    nextEdge = edgeMap.get(key(edge.to, car.route[1])) || null;
  }
  car.nextEdgeId = nextEdge ? nextEdge.id : null;
  car.nextConn = nextEdge ? net.getConnector(edge.id, nextEdge.id) : null;

  // 停车标志路口（支路-支路）：提前把停止线当成必停点，停稳后再计时 1.2s
  let stopSignHold = false;
  if (!isFinalEdge && !nodes[edge.to].signalized && !nodes[edge.to].express) {
    if (car.yieldNode !== edge.to && edge.length - car.s < 45) {
      car.yieldNode = edge.to;
      car.yieldTimer = STOP_SIGN_WAIT;
    }
    if (car.yieldNode === edge.to && car.yieldTimer > 0) {
      // 车停稳在停止线附近才开始计时（IDM 稳态会停在 1.6m 左右，不能按精确距离判断）
      if (car.v < 0.6 && edge.length - car.s < 6) {
        car.yieldTimer = Math.max(0, car.yieldTimer - dt);
      }
      stopSignHold = true;
    }
  }

  // 绿灯 + 路口空闲 + 出口有净空，三者同时满足才进路口
  let canGo = true;
  if (!isFinalEdge) {
    canGo = !!nextEdge
      && !stopSignHold
      && isGreen(edge.to, edge.axis)
      && nodeBusy[edge.to] === null
      && !laneBlocked(nextEdge, ENTRY_CLEARANCE);
  }

  // 同车道前车：前保险杠到前车车尾（并线车道一起算）
  const lead = leadOf(edge, car);
  let gap = lead.rear - car.s;
  let leadV = lead.v;
  // 硬兜底：位置上限永远不超过前车车尾 - MIN_GAP，任何一帧都不可能压上去
  let sLimit = lead.rear - MIN_GAP;

  if (isFinalEdge || !canGo) {
    // 普通路口在停止线前保留 IDM 静止间距；目的地则应能驶到计程终点。
    const dStop = edge.length - car.s + (isFinalEdge ? IDM_S0 : 0);
    if (dStop <= gap) { gap = dStop; leadV = 0; }
    sLimit = Math.min(sLimit, edge.length - 0.2);
  }

  // 期望速度：路段限速，接近转弯时按“过弯限速 + 舒适制动”提前减速
  let v0 = edge.speed;
  if (car.nextConn && !isFinalEdge) {
    const d = Math.max(0, edge.length - car.s);
    const cap = Math.sqrt(car.nextConn.vCap * car.nextConn.vCap + 2 * 2.4 * d);
    if (cap < v0) v0 = cap;
  }

  const gapE = Math.max(0.4, gap);
  const sStar = IDM_S0 + Math.max(
    0,
    car.v * IDM_T + car.v * (car.v - leadV) / (2 * Math.sqrt(IDM_A * IDM_B))
  );
  let acc = IDM_A * (1 - Math.pow(car.v / Math.max(0.2, v0), 4) - Math.pow(sStar / gapE, 2));
  acc = clamp(acc, -7, IDM_A);

  car.v = clamp(car.v + acc * dt, 0, Math.min(edge.speed * 1.05, MAX_SPEED));
  let sNew = car.s + car.v * dt;
  if (sNew > sLimit) {
    sNew = Math.max(car.s, sLimit);
    car.v = Math.min(car.v, Math.max(0, leadV));
  }
  car.s = sNew;

  if (car.v < 0.25) car.stuckTime += dt;
  else car.stuckTime = 0;

  if (isFinalEdge) {
    if (car.s >= edge.length - 0.3) arriveCar(car);
    return;
  }

  if (canGo && car.s >= edge.length - 0.2) startCross(car, edge, nextEdge);
}

function recordCarEdge(car, endsAtJunction) {
  if (car.edgeEnteredAt === null) return;
  navigation.recordTraversal(car.edge, simTime - car.edgeEnteredAt, car.edgeEntryS, simTime, endsAtJunction);
}

function startCross(car, edge, nextEdge) {
  recordCarEdge(car, true);
  const conn = car.nextConn || net.getConnector(edge.id, nextEdge.id);
  nodeBusy[edge.to] = car.id;
  car.cross = {
    conn,
    d: Math.max(0, car.s - edge.length),   // 接上进入路口时多走的那一点，位置不跳
    fromEdgeId: edge.id,
    toEdgeId: nextEdge.id,
    nodeId: edge.to,
    sBase: edge.length
  };
  car.stuckTime = 0;
}

function updateCross(car, dt) {
  const c = car.cross;
  const conn = c.conn;
  const toEdge = edges[c.toEdgeId];

  // 出口车道能停到哪里（toEdge 的 s 坐标，前保险杠上限）：
  // 前车车尾再退一个合流净距，所以一进路口就不会贴上前车
  const exitRoom = Math.max(0, joinRoom(toEdge, car));

  let v0 = Math.min(conn.vCap, toEdge.speed);
  const remain = conn.len - c.d;
  if (remain < 6 && exitRoom < 0.5) v0 = 0;

  const acc = clamp((v0 - car.v) * 3.5, -6, 3);
  car.v = Math.max(0, car.v + acc * dt);

  const maxD = conn.len + exitRoom;
  let d = c.d + car.v * dt;
  if (d > maxD) {
    d = Math.max(c.d, maxD);
    car.v = 0;
  }
  c.d = d;
  car.s = c.sBase + d;
  car.stuckTime = car.v < 0.25 ? car.stuckTime + dt : 0;

  // 出口被别处的车堵死时兜底，避免长期占着路口
  if (car.stuckTime > 30) { arriveCar(car, false); return; }

  // 等车身中心（而不是前保险杠）越过连接线终点再接上出口车道，位置和朝向都连续。
  // d 已被 exitRoom 夹住，所以接上去的 s 一定落在前车车尾之后。
  if (c.d >= conn.len + car.length / 2 - 1e-6) finishCross(car);
}

function finishCross(car) {
  const c = car.cross;
  const toEdge = edges[c.toEdgeId];
  const fromCars = carsOnEdge(c.fromEdgeId);

  const i = fromCars.indexOf(car);
  if (i >= 0) fromCars.splice(i, 1);

  // d 已经被出口净距夹住，这里只需再兜一次底，保证 s 不越过前车车尾
  const leftover = Math.max(0, c.d - c.conn.len);
  const room = joinRoom(toEdge, car);
  car.s = Math.max(0, Math.min(leftover, room));
  car.edge = toEdge.id;
  car.cross = null;
  car.yieldNode = null;
  car.yieldTimer = 0;
  car.v = Math.min(car.v, toEdge.speed);
  carsOnEdge(toEdge.id).push(car);
  if (car.route.length > 1) car.route.shift();
  car.edgeEnteredAt = simTime;
  car.edgeEntryS = car.s;
  car.stuckTime = 0;

  if (nodeBusy[c.nodeId] === car.id) nodeBusy[c.nodeId] = null;
}

function arriveCar(car, reached = true) {
  if (reached) {
    carArrivals++;
    recordCarEdge(car, false);
  } else {
    carTimeouts++;
  }
  if (car.cross) {
    if (nodeBusy[car.cross.nodeId] === car.id) nodeBusy[car.cross.nodeId] = null;
    car.cross = null;
  }
  const edgeCars = carsOnEdge(car.edge);
  const i = edgeCars.indexOf(car);
  if (i >= 0) edgeCars.splice(i, 1);
  const j = cars.indexOf(car);
  if (j >= 0) cars.splice(j, 1);

  const person = people[car.personId - 1];
  if (person) {
    person.carId = null;
    finishLeg(person);
  }
}

function departureDirection(train, line) {
  if (train.nextStation === 0) return 1;
  if (train.nextStation === line.stationIds.length - 1) return -1;
  return train.dir;
}

function updateTrains(dt) {
  for (const t of trains) {
    const line = metro.lineById.get(t.lineId);
    if (t.state === 'dwelling') {
      boardTrain(t, line);
      t.dwell -= dt;
      if (t.dwell <= 0) {
        t.dir = departureDirection(t, line);
        t.nextStation += t.dir;
        t.state = 'moving';
      }
      continue;
    }

    const target = line.stationPositions[t.nextStation];
    t.pos += t.dir * METRO_SPEED * dt;
    if ((t.dir > 0 && t.pos >= target) || (t.dir < 0 && t.pos <= target)) {
      t.pos = target;
      t.state = 'dwelling';
      t.dwell = METRO_DWELL;
      alightTrain(t, line.stationIds[t.nextStation]);
      boardTrain(t, line);
    }
  }
}

function alightTrain(train, stationId) {
  const remain = [];
  for (const pid of train.load) {
    const p = people[pid - 1];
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

function boardTrain(train, line) {
  const stop = train.nextStation;
  const station = metro.stationById.get(line.stationIds[stop]);
  const queue = stationQueues[station.index];
  const dir = departureDirection(train, line);
  let i = 0;
  while (i < queue.length && train.load.length < METRO_CAPACITY) {
    const p = queue[i];
    const ride = p.metroPlan.rides[p.metroRideIndex];
    if (ride.lineId === line.id && (line.stopIndex.get(ride.to) - stop) * dir > 0 && p.metroReadyAt <= simTime) {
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
    crossing: car.cross && { toEdgeId: car.cross.toEdgeId, progress: car.cross.d, length: car.length }
  });
}

// ---------- 主循环 ----------
function update(dt) {
  simTime += dt;

  let dayGuard = 0;
  while (simTime >= dayStart + DAY_LENGTH && dayGuard++ < 5) {
    // 如果晚高峰还有人在路上，给最多 120 秒“加班”时间再翻日
    if (eveningDone < POPULATION && simTime < dayStart + DAY_LENGTH + 120) break;
    startNewDay();
  }

  updateSignals(dt);
  updatePeople(dt);
  updateTrains(dt);

  // 从前往后更新（过路口的车最先），后车用到的前车位置是本帧最新的
  for (const edgeCars of carsByEdge) {
    if (edgeCars.length > 1) edgeCars.sort((a, b) => b.s - a.s);
  }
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
    if (people.length !== POPULATION) throw new Error('仿真尚未初始化。');
    return structuredClone({
      simTime, dayStart, dayIndex, paused, speedMultiplier, nextCarId,
      counts: { morningDeparted, eveningDeparted, morningDone, eveningDone, carLegs, metroLegs, walkLegs },
      drivingOutcomes: { carArrivals, carTimeouts },
      navigation: navigation.createSnapshot(),
      randomState: random.getState(), selectedPersonId: selectedPerson?.id ?? null,
      signals, trains,
      people: people.map(({ metroPlan, nextDepartureTry, ...p }) => ({
        ...p, nextDepartureTry: nextDepartureTry === Infinity ? null : nextDepartureTry
      })),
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
    const validPersonId = id => uint(id, 1, POPULATION);
    const counts = ['morningDeparted', 'eveningDeparted', 'morningDone', 'eveningDone', 'carLegs', 'metroLegs', 'walkLegs'];

    requireState(data && finite(data.simTime, data.dayStart) && data.simTime >= data.dayStart && data.dayStart >= 0
      && uint(data.dayIndex, 1) && uint(data.nextCarId, 1) && typeof data.paused === 'boolean'
      && Number.isFinite(data.speedMultiplier) && data.speedMultiplier > 0 && data.speedMultiplier <= 3
      && counts.every(k => uint(data.counts?.[k], 0, 2 * POPULATION))
      && uint(data.randomState, 0, 0xffffffff) && typeof random.setState === 'function'
      && (data.selectedPersonId === null || validPersonId(data.selectedPersonId))
      && Array.isArray(data.signals) && data.signals.length === nodes.length
      && Array.from(data.signals).every(s => uint(s?.phase, 0, 3) && finite(s.timer)));

    requireState(Array.isArray(data.people) && data.people.length === POPULATION);
    const personStates = ['home', 'at_work', 'done', 'driving', 'walking_to_station', 'walking_to_dest', 'waiting', 'on_train'];
    for (const [i, p] of data.people.entries()) {
      requireState(p?.id === i + 1 && personStates.includes(p.state) && [null, 'car', 'metro', 'walk'].includes(p.mode)
        && [p.home, p.work, p.origin, p.destination].every(id => validIndex(id, nodes))
        && finite(p.x, p.y, p.morningDepart, p.eveningBase, p.returnAt, p.metroReadyAt, p.waited)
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
    }
    const personById = id => validPersonId(id) ? data.people[id - 1] : null;

    const carById = new Map();
    for (const car of data.cars) {
      const owner = personById(car.personId);
      requireState(uint(car.id, 1, data.nextCarId - 1) && !carById.has(car.id)
        && owner?.state === 'driving' && owner.carId === car.id && validIndex(car.edge, edges)
        && validIndex(car.destination, nodes) && car.route.every(id => validIndex(id, nodes))
        && (car.nextEdgeId === null || validIndex(car.nextEdgeId, edges))
        && finite(car.s, car.v, car.spawnTime, car.planTime, car.stuckTime, car.length, car.yieldTimer) && car.length > 0);
      if (car.edgeEnteredAt === undefined && data.navigation === undefined) {
        car.edgeEnteredAt = null;
        car.edgeEntryS = 0;
        car.planTime = data.simTime + (car.id % 8) * 0.35;
      }
      requireState(finite(car.edgeEntryS) && car.edgeEntryS >= 0 && (car.edgeEnteredAt === null
        || (finite(car.edgeEnteredAt) && car.edgeEnteredAt >= data.dayStart && car.edgeEnteredAt <= data.simTime)));
      carById.set(car.id, car);
      car.nextConn = null;
      if (car.cross !== null) {
        const { fromEdgeId, toEdgeId, nodeId, d, sBase } = car.cross;
        requireState(fromEdgeId === car.edge && validIndex(toEdgeId, edges)
          && nodeId === edges[fromEdgeId].to && nodeId === edges[toEdgeId].from
          && nodeBusy[nodeId] === null && finite(d, sBase));
        car.cross.conn = net.getConnector(fromEdgeId, toEdgeId);
        nodeBusy[nodeId] = car.id;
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
        && finite(train.pos, train.dwell) && validIndex(train.nextStation, line.stationIds)
        && Array.isArray(train.load) && train.load.length <= METRO_CAPACITY);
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
    for (const p of data.people) {
      requireState((p.state === 'driving' ? carById.get(p.carId)?.personId === p.id : p.carId === null)
        && (p.state === 'on_train' ? passengers.has(p.id) : p.trainId === null)
        && (p.state !== 'waiting' || waiting.has(p.id)));
    }

    ({ simTime, dayStart, dayIndex, paused, speedMultiplier, nextCarId, people, cars, trains } = data);
    ({ morningDeparted, eveningDeparted, morningDone, eveningDone, carLegs, metroLegs, walkLegs } = data.counts);
    if (data.drivingOutcomes !== undefined) {
      const outcomes = data.drivingOutcomes;
      requireState(uint(outcomes?.carArrivals) && uint(outcomes?.carTimeouts)
        && outcomes.carArrivals + outcomes.carTimeouts <= carLegs);
      ({ carArrivals, carTimeouts } = outcomes);
    }
    if (data.navigation !== undefined) navigation.restoreSnapshot(data.navigation, simTime);
    else publishNavigationTraffic();
    for (const [i, signal] of data.signals.entries()) Object.assign(signals[i], signal);
    selectedPerson = personById(data.selectedPersonId);
    random.setState(data.randomState);
  }

  if (snapshot !== null) restoreSnapshot(structuredClone(snapshot));

  return {
    net,
    router,
    planDrive: navigation.plan,
    get roadTraffic() { return navigation.roadTraffic(); },
    estimateDriveRemaining,
    get drivingOutcomes() { return { carArrivals, carTimeouts }; },
    metroPlanner,
    reset,
    createSnapshot,
    step: update,
    signalPhase: (id) => signals[id].phase,
    selectPerson,
    findPerson: (id) => people.find(p => p.id === id) || null,
    get people() { return people; },
    get cars() { return cars; },
    get trains() { return trains; },
    get stationQueues() { return stationQueues; },
    get nodeBusy() { return nodeBusy; },
    get time() { return simTime; },
    get dayStart() { return dayStart; },
    get dayIndex() { return dayIndex; },
    get paused() { return paused; },
    set paused(v) { paused = !!v; },
    get speed() { return speedMultiplier; },
    set speed(v) { speedMultiplier = v; },
    get selectedPerson() { return selectedPerson; },
    get counts() {
      return { morningDeparted, eveningDeparted, morningDone, eveningDone, carLegs, metroLegs, walkLegs };
    },
    set onSelectionChange(fn) { onSelectionChange = fn; },
    set onDayChange(fn) { onDayChange = fn; },
    set onReset(fn) { onReset = fn; }
  };
}
