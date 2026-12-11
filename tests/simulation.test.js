import test from 'node:test';
import assert from 'node:assert/strict';

import {
  POPULATION, POPULATION_MIN, POPULATION_MAX, normalizePopulation,
  METRO_CAPACITY, METRO_SPEED, METRO_ACCEL, METRO_DWELL, WALK_SPEED,
  DAY_LENGTH, MAX_CAR_LEG_TIME, M_PER_PX, CAR_LENGTH,
  GREEN, ALL_RED, SIGNAL_CYCLE, IDM_S0, ROAD_SPEC, MAX_PLAYBACK_SPEED
} from '../src/simulation/constants.js';
import { createDefaultNetworkDefinition } from '../src/simulation/network.js';
import { buildEditedNetwork } from '../src/simulation/network-editor.js';
import { createRouter } from '../src/simulation/routing.js';
import { createSimulation } from '../src/simulation/simulation.js';
import { mulberry32, turnDirection } from '../src/simulation/utils.js';
import { createPathLayer } from '../src/render/paths.js';
import { carRect, rectsOverlap } from '../tools/overlap-audit.js';

const HOUR = 3600;
const ZERO_LEISURE = { completed: 0, failed: 0, walkLegs: 0, carLegs: 0, metroLegs: 0 };
const ZERO_COUNTS = {
  morningDeparted: 0, eveningDeparted: 0, morningDone: 0, eveningDone: 0,
  carLegs: 0, metroLegs: 0, walkLegs: 0
};
// 仿真 0 点对应每天 06:00：07:30 早高峰 = 5400s，16:30 晚高峰 = 37800s。
const MORNING_PEAK = 90 * 60;
const EVENING_PEAK = 10.5 * HOUR;
const EVENING_END = 13.5 * HOUR;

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

// 河流是东西向折线：用「河道 + 地图上边界」围成北岸多边形，射线法判断节点在北岸/南岸。
function riverNorth({ nodes, river }) {
  const minX = Math.min(...nodes.map(n => n.x)) - 100;
  const maxX = Math.max(...nodes.map(n => n.x)) + 100;
  const topY = Math.min(...nodes.map(n => n.y)) - 100;
  const polygon = [...river, [maxX, topY], [minX, topY]];
  return (id) => {
    const { x, y } = nodes[id];
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const [xi, yi] = polygon[i];
      const [xj, yj] = polygon[j];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
}

function makeSim(seed = 1, definition, population = POPULATION) {
  const network = definition && buildEditedNetwork(definition);
  const sim = createSimulation({ network, random: mulberry32(seed), population });
  sim.reset();
  return sim;
}

// 旧的无信号路口 fixture：在实例创建前把运行时节点降为无信号，
// 用于单独检验路口冲突预约，不受“三臂及以上自动设灯”规则影响。
function makeUnsignalizedSim(seed = 1, definition) {
  const network = definition && buildEditedNetwork(definition);
  for (const node of network?.nodes ?? []) {
    if (!node.express) node.signalized = false;
  }
  const sim = createSimulation({ network, random: mulberry32(seed), population: POPULATION });
  sim.reset();
  return sim;
}

// 把仿真直接放到某一天内的指定时刻，并把信号相位推进到同一时刻；
// 避免为了等一个真实时间窗而空跑几万秒的 0.1s 帧。
// leisure=false 时清空非通勤计划，用同一张地图单独考核通勤者。
function placeAt(sim, time, { leisure = true } = {}) {
  const snapshot = JSON.parse(JSON.stringify(sim.createSnapshot()));
  snapshot.simTime = time;
  if (!leisure) {
    snapshot.outings = {
      people: [], pending: [], active: [], nextId: -1,
      totals: { completed: 0, failed: 0, walkLegs: 0, carLegs: 0, metroLegs: 0 }
    };
  }
  for (const [i, node] of sim.net.nodes.entries()) {
    if (node.signalized) snapshot.signals[i] = signalAt((node.signalOffset ?? 0) + time - snapshot.dayStart);
  }
  return createSimulation({ network: sim.net, snapshot });
}

function makeSimAt(time, seed = 1, definition, options) {
  return time ? placeAt(makeSim(seed, definition), time, options) : makeSim(seed, definition);
}

// 在无在途车辆时直接跳到下一时间窗；有车时保持连续，避免把车辆时间线扯断。
function jumpTo(sim, time) {
  assert.equal(sim.cars.length, 0, '跳转前不应有在途车辆');
  return placeAt(sim, time);
}

function runUntil(sim, predicate, seconds) {
  const deadline = sim.time + seconds;
  while (!predicate() && sim.time < deadline) sim.step(0.1);
  return predicate();
}

function isolateDepartures(sim, count) {
  for (const [index, person] of sim.people.entries()) {
    person.morningDepart = index < count ? sim.time : DAY_LENGTH + 1;
    person.eveningBase = EVENING_PEAK;
  }
  return sim.people.slice(0, count);
}

function makeCorridor({ metro = true } = {}) {
  return {
    nodes: [{ id: 0, x: 0, y: 0 }, { id: 1, x: 500, y: 0 }],
    roads: [{ id: 0, from: 0, to: 1, roadClass: 'local', speed: 100 / 3.6, walkable: true }],
    stations: metro ? [{ id: 0, nodeId: 0, name: '西站' }, { id: 1, nodeId: 1, name: '东站' }] : [],
    lines: metro ? [{ id: 0, stationIds: [0, 1], trainCount: 4, name: '东西线', color: '#38bdf8' }] : [],
    homeColumns: [[0]], workColumns: [[1]]
  };
}

// 确定性快照场景：一段带路口的支路 + 一条地铁。站厅接驳步行较长，
// 因此同一帧能同时出现：驾车过路口、步行去车站、站台排队、列车载客。
function makeTransitFixture() {
  return {
    nodes: [
      { id: 0, x: 0, y: 0 }, { id: 1, x: 400, y: 0 }, { id: 2, x: 800, y: 0 },
      { id: 3, x: 400, y: 400 }, { id: 4, x: 800, y: 150 }
    ],
    roads: [
      { id: 0, from: 0, to: 1, roadClass: 'local', speed: 40 / 3.6, walkable: true },
      { id: 1, from: 1, to: 3, roadClass: 'local', speed: 40 / 3.6, walkable: true },
      { id: 2, from: 2, to: 4, roadClass: 'local', speed: 40 / 3.6, walkable: true }
    ],
    stations: [{ id: 0, nodeId: 0, name: '西站' }, { id: 1, nodeId: 2, name: '东站' }],
    lines: [{ id: 0, stationIds: [0, 1], trainCount: 4, name: '东西线', color: '#38bdf8' }],
    homeColumns: [[0], [1], [3]], workColumns: [[2], [3]]
  };
}

function makeBypassCorridor() {
  return {
    nodes: [{ id: 0, x: 0, y: 0 }, { id: 1, x: 1200, y: 0 }, { id: 2, x: 1000, y: 600 }],
    roads: [
      { id: 0, from: 0, to: 2, roadClass: 'local', speed: 100 / 3.6, walkable: true },
      { id: 1, from: 2, to: 1, roadClass: 'local', speed: 100 / 3.6, walkable: true }
    ],
    stations: [{ id: 0, nodeId: 0, name: '西站' }, { id: 1, nodeId: 1, name: '东站' }],
    lines: [{ id: 0, stationIds: [0, 1], trainCount: 4, name: '东西线', color: '#38bdf8' }],
    homeColumns: [[0]], workColumns: [[1]]
  };
}

// 非通勤专用小场景：只有一条可步行、不可驾车的折线，目的地就是步行终点。
function makeLeisureWalkFixture() {
  const angle = 22 * Math.PI / 180;
  return {
    nodes: [
      { id: 0, x: 0, y: 0 },
      { id: 1, x: 220 - 220 * Math.cos(angle), y: 220 * Math.sin(angle) },
      { id: 2, x: 220, y: 0 }
    ],
    roads: [
      { id: 0, from: 0, to: 2, roadClass: 'local', speed: 40 / 3.6, walkable: true },
      { id: 1, from: 2, to: 1, roadClass: 'local', speed: 40 / 3.6, walkable: true }
    ],
    stations: [], lines: [],
    homeColumns: [[0]], workColumns: [[1]],
    destinations: [
      { nodeId: 0, name: '家', kind: 'market' },
      { nodeId: 1, name: '口袋公园', kind: 'park' }
    ]
  };
}

// 一条直路：自由流驾车明显快于步行，用来考核非通勤驾车往返。
function makeLeisureCarFixture() {
  return {
    nodes: [{ id: 0, x: 0, y: 0 }, { id: 1, x: 1200, y: 0 }],
    roads: [{ id: 0, from: 0, to: 1, roadClass: 'local', speed: 100 / 3.6, walkable: true }],
    stations: [], lines: [],
    homeColumns: [[0]], workColumns: [[1]],
    destinations: [
      { nodeId: 0, name: '家', kind: 'market' },
      { nodeId: 1, name: '河畔公园', kind: 'park' }
    ]
  };
}

// 道路慢、停车接驳贵，地铁成为唯一合理方式；车站就在出发地和目的地。
function makeLeisureMetroFixture() {
  return {
    nodes: [{ id: 0, x: 0, y: 0 }, { id: 1, x: 800, y: 0 }],
    roads: [{ id: 0, from: 0, to: 1, roadClass: 'local', speed: 15 / 3.6, walkable: true }],
    stations: [{ id: 0, nodeId: 0, name: '西站' }, { id: 1, nodeId: 1, name: '东站' }],
    lines: [{ id: 0, stationIds: [0, 1], trainCount: 4, name: '东西线', color: '#38bdf8' }],
    homeColumns: [[0]], workColumns: [[1]],
    destinations: [
      { nodeId: 0, name: '家', kind: 'market' },
      { nodeId: 1, name: '剧院', kind: 'leisure' }
    ],
    parkingSeconds: 600
  };
}

// 若干段首尾相接的直行支路：用来验证跨路段（经过路口连接线）的真实驾驶与跟驰。
function makeStraightCorridor(segments = 2) {
  const nodes = Array.from({ length: segments + 1 }, (_, i) => ({ id: i, x: i * 400, y: 0 }));
  const roads = Array.from({ length: segments }, (_, i) => ({
    id: i, from: i, to: i + 1, roadClass: 'local', speed: 40 / 3.6, walkable: true
  }));
  return {
    nodes, roads, stations: [], lines: [],
    homeColumns: [[0]], workColumns: [[segments]]
  };
}

test('常量按真实世界尺度：24 小时一天、4.5m 车长、20m/s 地铁、35s 绿灯', () => {
  assert.equal(DAY_LENGTH, 24 * 60 * 60);
  assert.equal(CAR_LENGTH, 4.5);
  assert.equal(WALK_SPEED, 1.4);
  assert.equal(METRO_SPEED, 20);
  assert.equal(METRO_ACCEL, 1);
  assert.equal(METRO_DWELL, 25);
  assert.equal(GREEN, 35);
  assert.equal(ALL_RED, 3);
  assert.equal(SIGNAL_CYCLE, 76);
  assert.equal(MAX_CAR_LEG_TIME, 30 * 60);
});

test('默认初始化 400 人，早高峰 07:30 起、晚高峰 16:30 起，出发前不分配方式', () => {
  const sim = makeSim();
  assert.equal(sim.people.length, 400);
  assert.equal(sim.people.length, POPULATION);
  assert.equal(sim.population, POPULATION);
  assert.equal(sim.trains.length, 12, '默认两条线各 6 列');
  assert.equal(sim.trains.length, sim.net.metro.lines.reduce((total, line) => total + line.trainCount, 0));
  assert.ok(sim.net.metro.lines.every(line => line.trainCount === 6));
  assert.equal(sim.leisurePeople.length, Math.ceil(POPULATION * 0.45), '默认生成独立的非通勤人群');
  assert.ok(sim.leisurePeople.every(p => p.id < 0 && p.state === 'home' && p.outing));
  assert.ok(sim.people.every((p, i) => p.id === i + 1 && p.mode === null && p.morningDepart < p.eveningBase));
  // 早高峰从 06:00 后 5400s（07:30）开始，按人口顺序铺开 5400s，再加最多 120s 抖动。
  assert.ok(sim.people.every(p => p.morningOffset >= 5400 && p.morningOffset <= 5400 + 5400 + 120),
    '早晨出发应落在 07:30–09:02');
  assert.ok(sim.people.every(p => p.eveningOffset >= 37800 && p.eveningOffset <= 37800 + 9000 + 180),
    '傍晚出发应落在 16:30–19:03');
  assert.ok(Math.max(...sim.people.map(p => p.morningOffset)) > 5400 + 3600, '出发应真实铺开到整个早高峰');
  assert.ok(Math.max(...sim.people.map(p => p.eveningOffset)) > 37800 + 5400, '出发应真实铺开到整个晚高峰');
  assert.ok(sim.net.homeColumns.every(group => sim.people.some(p => group.includes(p.home))));
  assert.ok(sim.net.workColumns.every(group => sim.people.some(p => group.includes(p.work))));
  const north = riverNorth({ nodes: sim.net.nodes, river: sim.net.river });
  assert.ok(sim.people.some(p => north(p.home) === north(p.work)), '应有同岸通勤');
  assert.ok(sim.people.some(p => north(p.home) !== north(p.work)), '应有两岸跨河通勤');
});

test('人数是实例配置：按选项生成对应人数，与路网解耦，默认仍是 400', () => {
  const definition = createDefaultNetworkDefinition();
  const network = buildEditedNetwork(JSON.parse(JSON.stringify(definition)));
  for (const count of [1, 25, 1000, POPULATION_MAX]) {
    const sim = createSimulation({ network, random: mulberry32(1), population: count });
    sim.reset();
    assert.equal(sim.population, count);
    assert.equal(sim.people.length, count);
    assert.ok(sim.people.every((p, i) => p.id === i + 1 && p.mode === null), `人数 ${count} 时 id 应连续且未分配方式`);
    assert.ok(sim.people.every(p => network.nodes[p.home] && network.nodes[p.work]), '居住/就业仍取自路网锚点');
  }
  const fallback = createSimulation({ network, random: mulberry32(1) });
  fallback.reset();
  assert.equal(fallback.population, POPULATION);
  assert.equal(fallback.people.length, POPULATION);
});

test('非通勤计划可复现、有明确目的地与开放时间，不占用通勤人口', () => {
  const sim = makeSim(9);
  const plansOf = source => source.leisurePeople.map(p => ({ id: p.id, ...p.outing }));
  assert.deepEqual(plansOf(sim), plansOf(makeSim(9)));
  assert.notDeepEqual(plansOf(sim), plansOf(makeSim(10)));
  // 非通勤者是独立的负 id 人群，不挤占或改写 400 名通勤者。
  assert.equal(sim.people.length, POPULATION);
  assert.equal(sim.leisurePeople.length, Math.ceil(POPULATION * 0.45));
  assert.deepEqual(sim.leisurePeople.map(p => p.id), Array.from({ length: sim.leisurePeople.length }, (_, i) => -(i + 1)));
  assert.ok(new Set(sim.leisurePeople.map(p => p.outing.destination)).size >= 8, '应有足够多的真实目的地');
  assert.ok(new Set(sim.leisurePeople.map(p => p.outing.kind)).size === 4, '四类目的地都应被使用');
  const departures = sim.leisurePeople.map(p => p.outing.departAt);
  assert.ok(departures.every(t => t >= 3 * HOUR && t <= 14 * HOUR), '非通勤出发应落在 09:00–20:00');
  assert.ok(Math.min(...departures) < 5 * HOUR && Math.max(...departures) > 9 * HOUR, '出发应铺开整个白天');

  for (const p of sim.leisurePeople) {
    const outing = p.outing;
    assert.equal(p.state, 'home');
    assert.equal(p.mode, null);
    assert.equal(p.home, outing.origin);
    assert.equal(p.work, outing.destination);
    assert.equal(p.morningDepart, outing.departAt);
    assert.ok(Number.isInteger(outing.origin) && Number.isInteger(outing.destination));
    assert.notEqual(outing.origin, outing.destination);
    assert.ok(outing.name.trim().length > 0);
    assert.ok(['market', 'school', 'park', 'leisure'].includes(outing.kind));
    assert.ok(outing.dwell >= 5 * 60 && outing.dwell <= 90 * 60);
    // 去程与回程都必须真的可达，而不是只写一个坐标。
    for (const [from, to] of [[outing.origin, outing.destination], [outing.destination, outing.origin]]) {
      assert.ok(sim.net.walk.pathBetweenNodes(from, to)
        || sim.router.findRoute(from, to, 'free')
        || sim.metroPlanner.plan(from, to), `P${p.id} 的 ${from}→${to} 不可达`);
    }
  }

  const snapshot = sim.createSnapshot();
  assert.deepEqual(snapshot.outings.pending, sim.leisurePeople.map(p => p.id));
  assert.deepEqual(snapshot.outings.active, []);
  assert.equal(snapshot.outings.people.length, sim.leisurePeople.length);
  assert.equal(snapshot.outings.nextId, -sim.leisurePeople.length - 1);
  assert.deepEqual(snapshot.outings.totals, ZERO_LEISURE);
  assert.ok(snapshot.people.every(p => p.outing === undefined), '通勤者不能带 outing 字段');
  assert.deepEqual(sim.leisureStats, { active: 0, visiting: 0, ...ZERO_LEISURE });
  assert.deepEqual(sim.leisureWalkers, []);
  assert.deepEqual(sim.counts, ZERO_COUNTS);
});

test('非通勤三种方式都真实往返，按方式独立计数且不影响通勤统计', () => {
  const cases = [
    ['walk', makeLeisureWalkFixture(), 'walkLegs'],
    ['car', makeLeisureCarFixture(), 'carLegs'],
    ['metro', makeLeisureMetroFixture(), 'metroLegs']
  ];
  for (const [label, definition, legKey] of cases) {
    const base = makeSim(1, definition, 1);
    const plan = base.leisurePeople[0];
    assert.ok(plan, `${label} 场景应生成一次非通勤出行`);
    const sim = placeAt(base, plan.outing.departAt);
    // 通勤者改到次日，单独观察这次非通勤往返。
    sim.people.forEach(p => { p.morningDepart = DAY_LENGTH + 1; p.eveningBase = EVENING_PEAK; });
    const person = sim.findPerson(plan.id);
    assert.equal(person.state, 'home');
    assert.deepEqual(sim.leisureStats, { active: 0, visiting: 0, ...ZERO_LEISURE });

    sim.step(0.1);
    assert.equal(person.leg, 'morning');
    assert.equal(person.mode, label);
    assert.equal(sim.leisureStats.active, 1, `${label} 上路后应计为 active`);
    assert.equal(sim.leisureStats.visiting, 0);
    let sawCar = false;
    let sawWalk = false;
    let sawQueue = false;
    let sawTrain = false;
    const arrivalBy = sim.time + MAX_CAR_LEG_TIME + 5 * 60;
    while (person.state !== 'at_work' && sim.time < arrivalBy) {
      sim.step(0.1);
      if (person.state === 'walking_to_dest' || person.state === 'walking_to_station') {
        assert.ok(sim.leisureWalkers.includes(person), `${label} 步行期间应出现在 leisureWalkers`);
        assert.ok(person.walk?.total > 0, `${label} 步行应有真实距离`);
        sawWalk = true;
      }
      if (person.state === 'driving') {
        assert.ok(sim.cars.some(car => car.personId === person.id), `${label} 应有真实车辆并记录到人`);
        sawCar = true;
      }
      if (person.state === 'waiting') {
        assert.ok(sim.stationQueues.some(queue => queue.includes(person)), `${label} 应在站台排队`);
        sawQueue = true;
      }
      if (person.state === 'on_train') {
        assert.ok(sim.trains.some(train => train.load.includes(person.id)), `${label} 应真的在列车载客名单里`);
        sawTrain = true;
      }
      assert.deepEqual(sim.counts, ZERO_COUNTS, '非通勤行程不能计入通勤统计');
    }
    assert.equal(person.state, 'at_work', `${label} 应到达目的地`);
    assert.equal(person.morningArrived, person.arrivedTime);
    assert.equal(person.returnAt, person.morningArrived + plan.outing.dwell, '停留时长应来自计划');
    assert.deepEqual(sim.leisureStats, { active: 0, visiting: 1, ...ZERO_LEISURE, [legKey]: 1 });

    const dwellHalf = person.morningArrived + plan.outing.dwell / 2;
    while (sim.time < dwellHalf) sim.step(0.1);
    assert.equal(person.state, 'at_work', `${label} 停留期间应停在目的地`);
    assert.equal(sim.leisureWalkers.includes(person), false);

    const returnBy = person.returnAt + MAX_CAR_LEG_TIME + 5 * 60;
    while (person.state !== 'done' && sim.time < returnBy) sim.step(0.1);
    assert.equal(person.state, 'done', `${label} 应完成返程`);
    assert.equal(person.leg, 'evening');
    assert.equal(person.eveningArrived, person.arrivedTime);
    const stats = sim.leisureStats;
    assert.equal(stats.completed, 1);
    assert.equal(stats.failed, 0);
    assert.equal(stats[legKey], 2, `${label} 去程与回程应各计一趟`);
    for (const other of ['walkLegs', 'carLegs', 'metroLegs']) {
      if (other !== legKey) assert.equal(stats[other], 0, `${other} 不应混计`);
    }
    assert.deepEqual(sim.counts, ZERO_COUNTS, '非通勤往返不能改写通勤 counts');
    assert.ok(Math.hypot(person.x - sim.net.nodes[person.home].x, person.y - sim.net.nodes[person.home].y) < 0.01,
      `${label} 返程应回到家`);
    assert.equal(sawWalk, label !== 'car', `${label} 的步行阶段`);
    assert.equal(sawCar, label === 'car', `${label} 的驾车阶段`);
    assert.equal(sawQueue, label === 'metro', `${label} 的站台排队阶段`);
    assert.equal(sawTrain, label === 'metro', `${label} 的乘车阶段`);
  }
});

test('非通勤存档精确续跑，无 outings 重生计划，损坏数据被拒绝', () => {
  const base = makeSim(2, makeLeisureWalkFixture(), 5);
  const first = base.leisurePeople[0];
  const sim = placeAt(base, first.outing.departAt + 30);
  sim.people.forEach(p => { p.morningDepart = DAY_LENGTH + 1; });
  sim.step(0.1);
  assert.ok(sim.leisureWalkers.length > 0, '读档点应有一次正在进行的散步');
  const snapshot = JSON.parse(JSON.stringify(sim.createSnapshot()));
  assert.equal(snapshot.outings.pending.length + snapshot.outings.active.length + snapshot.outings.people.filter(
    p => ['failed', 'done'].includes(p.state)).length, snapshot.outings.people.length);

  const restored = createSimulation({ network: sim.net, snapshot });
  assert.deepEqual(restored.createSnapshot(), snapshot);
  assert.deepEqual(restored.leisureStats, sim.leisureStats);
  assert.deepEqual(restored.leisureWalkers, sim.leisureWalkers);
  for (let i = 0; i < 300; i++) {
    sim.step(0.1);
    restored.step(0.1);
    if (i % 50 === 0) assert.deepEqual(restored.createSnapshot(), sim.createSnapshot());
  }
  assert.deepEqual(restored.createSnapshot(), sim.createSnapshot());

  const badTarget = structuredClone(snapshot);
  badTarget.outings.people[0].outing.destination = badTarget.outings.people[0].outing.origin;
  assert.throws(() => createSimulation({ network: sim.net, snapshot: badTarget }), /仿真状态无效/);

  const badId = structuredClone(snapshot);
  badId.outings.nextId = 1;
  assert.throws(() => createSimulation({ network: sim.net, snapshot: badId }), /仿真状态无效/);

  const badPending = structuredClone(snapshot);
  badPending.outings.pending = [...badPending.outings.pending].reverse();
  assert.throws(() => createSimulation({ network: sim.net, snapshot: badPending }), /仿真状态无效/);

  const badActive = structuredClone(snapshot);
  badActive.outings.active.push(-999);
  assert.throws(() => createSimulation({ network: sim.net, snapshot: badActive }), /仿真状态无效/);

  delete snapshot.outings;
  const legacy = createSimulation({ network: sim.net, snapshot });
  assert.equal(legacy.time, snapshot.simTime);
  assert.deepEqual(legacy.counts, snapshot.counts);
  const replanned = legacy.createSnapshot().outings;
  assert.equal(replanned.people.length, Math.ceil(5 * 0.45), '缺少 outings 时按当天人数重新生成计划');
  assert.ok(replanned.people.every(p => p.id < 0 && p.state === 'home' && p.outing));
  assert.deepEqual(replanned.active, []);
  assert.equal(replanned.pending.length, replanned.people.length);
  assert.deepEqual(replanned.totals, ZERO_LEISURE);
});

test('人数超出 1–20000 或不是整数时被拒绝', () => {
  assert.equal(POPULATION_MIN, 1);
  assert.equal(POPULATION_MAX, 20000);
  for (const bad of [0, -1, POPULATION_MAX + 1, 2.5, NaN, Infinity, null, '400x', '']) {
    assert.throws(() => createSimulation({ population: bad }), /人口数量无效/, `不应接受 ${JSON.stringify(bad)}`);
  }
  assert.equal(normalizePopulation('25'), 25, '数字字符串按整数解析');
  assert.equal(normalizePopulation(POPULATION_MIN - 1), null);
  assert.equal(normalizePopulation(POPULATION_MAX + 1), null);
  assert.equal(normalizePopulation(POPULATION), POPULATION);
});

test('应用新人数会重启到第 1 天，普通重置与换天保留当前人数', () => {
  const sim = createSimulation({ random: mulberry32(3), population: 30 });
  sim.reset();
  // 只把出发提前到 06:00:01，验证“已有在途/已出发状态会被重启清掉”。
  sim.people.forEach(p => { p.morningDepart = 1; });
  for (let i = 0; i < 200; i++) sim.step(0.1);
  assert.ok(sim.time > 0 && sim.cars.length + sim.counts.morningDeparted > 0);
  const network = sim.net;

  sim.setPopulation(12);
  assert.equal(sim.population, 12);
  assert.equal(sim.people.length, 12);
  assert.equal(sim.dayIndex, 1);
  assert.equal(sim.time, 0);
  assert.equal(sim.cars.length, 0);
  assert.equal(sim.counts.morningDeparted, 0);
  assert.equal(sim.net, network, '人数变化不应替换路网');
  assert.ok(sim.people.every((p, i) => p.id === i + 1 && p.state === 'home' && p.mode === null));
  assert.throws(() => sim.setPopulation(0), /人口数量无效/);
  assert.equal(sim.population, 12, '非法人数不能改动当前配置');

  for (let i = 0; i < 50; i++) sim.step(0.1);
  sim.reset();
  assert.equal(sim.population, 12);
  assert.equal(sim.people.length, 12);

  // 直接放到一天末尾，避免空跑 86400s；06:00 翻日后人数必须保留。
  sim.people.forEach(p => { p.morningDepart = DAY_LENGTH + 1; p.eveningBase = EVENING_PEAK; });
  const nextDay = jumpTo(sim, DAY_LENGTH - 1);
  for (let i = 0; i < 20 && nextDay.dayIndex === 1; i++) nextDay.step(0.1);
  assert.equal(nextDay.dayIndex, 2);
  assert.equal(nextDay.population, 12);
  assert.equal(nextDay.people.length, 12);
  assert.ok(nextDay.people.every(p => p.state === 'home' && p.mode === null));
});

test('同一通勤者早晨见到道路拥堵改乘地铁，傍晚道路畅通再驾车', () => {
  const sim = makeSimAt(MORNING_PEAK, 1, makeBypassCorridor());
  const [driver, commuter] = isolateDepartures(sim, 2);
  commuter.eveningBase = EVENING_PEAK;
  const { home, work } = commuter;
  const layer = createPathLayer(sim);
  const metro = sim.metroPlanner.plan(home, work);
  const free = sim.router.findRoute(home, work, 'congestion');
  const loadedRouter = createRouter(sim.net, mulberry32(1), id => id === free.edges[0].id ? [{ v: 2 }] : []);
  const loaded = loadedRouter.findRoute(home, work, 'congestion');
  assert.deepEqual(loaded.nodes, free.nodes);
  assert.equal(loaded.freeFlow, free.freeFlow);
  assert.ok(free.seconds < metro.seconds, '自由流驾车应快于地铁');
  assert.ok(metro.seconds < loaded.seconds, '拥堵后地铁应快于驾车');
  assert.deepEqual(layer.build(commuter), []);

  sim.step(0.1);
  assert.equal(driver.mode, 'car');
  assert.equal(commuter.leg, 'morning');
  assert.equal(commuter.mode, 'metro');
  assert.ok(layer.build(commuter).some(leg => leg.kind === 'metro'));
  assert.ok(runUntil(sim, () => commuter.state === 'at_work', 20 * 60), '地铁通勤应在 20 分钟内到岗');
  assert.equal(commuter.mode, 'metro');
  assert.deepEqual(layer.build(commuter), []);
  assert.ok(runUntil(sim, () => sim.cars.length === 0, 10 * 60), '驾车同事也应先到达');

  // 16:30 晚高峰直接接着走：把同一个人放回公司，等待返程时刻。
  const evening = jumpTo(sim, commuter.returnAt - 0.05);
  const back = evening.findPerson(commuter.id);
  const eveningLayer = createPathLayer(evening);
  assert.equal(back.state, 'at_work');
  assert.ok(runUntil(evening, () => back.state === 'driving', 60), '入口腾空后应开始返程');
  assert.equal(back.leg, 'evening');
  assert.equal(back.mode, 'car');
  assert.deepEqual(eveningLayer.build(back).map(leg => leg.kind), ['drive']);
  const deadline = back.departTime + MAX_CAR_LEG_TIME + 1;
  while (back.state !== 'done' && evening.time < deadline) evening.step(0.1);
  assert.equal(back.state, 'done');
  assert.equal(back.mode, 'car');
});

test('直接步行方案更短时，出发仍比较驾车与地铁并选更快的方式', () => {
  const definition = makeCorridor();
  definition.nodes[1].x = 80;
  definition.roads[0].speed = 10 / 3.6;
  definition.lines[0].trainCount = 1;   // 发车间隔长，直接步行才最短
  const sim = makeSimAt(MORNING_PEAK, 1, definition);
  const [commuter] = isolateDepartures(sim, 1);
  const { home, work } = commuter;
  const direct = sim.metroPlanner.plan(home, work);
  const rail = sim.metroPlanner.plan(home, work, { requireRide: true });
  const car = sim.router.findRoute(home, work, 'congestion');
  assert.deepEqual(direct.rides, [], '默认方案应是直接步行');
  assert.equal(rail.rides.length, 1);
  assert.ok(direct.seconds < rail.seconds, '直接步行应短于等车乘地铁');
  assert.ok(car.seconds < direct.seconds, '短距离驾车仍快于步行');

  sim.step(0.1);
  assert.equal(commuter.mode, 'car');
  assert.equal(commuter.state, 'driving');
});

test('无地铁时优先驾车，入口占用导致等待时不提前冻结交通方式', () => {
  const sim = makeSimAt(MORNING_PEAK, 1, makeCorridor({ metro: false }));
  const [driver, waiting] = isolateDepartures(sim, 2);
  const layer = createPathLayer(sim);
  assert.deepEqual(sim.metroPlanner.plan(waiting.home, waiting.work).rides, []);

  sim.step(0.1);
  assert.equal(driver.state, 'driving');
  assert.equal(waiting.state, 'home');
  assert.equal(waiting.mode, null);
  assert.equal(waiting.departTime, null);
  assert.equal(sim.counts.morningDeparted, 1);
  assert.deepEqual(layer.build(waiting), []);

  assert.ok(runUntil(sim, () => waiting.state === 'driving', 60), '入口腾空后应很快出发');
  assert.equal(waiting.mode, 'car');
  assert.equal(sim.counts.morningDeparted, 2);
  assert.deepEqual(layer.build(waiting).map(leg => leg.kind), ['drive']);
});

test('不能驾车和乘地铁时直接步行，往返单独计入步行趟数', () => {
  const definition = makeCorridor({ metro: false });
  const angle = 22 * Math.PI / 180;
  definition.nodes[1] = { id: 1, x: 220 - 220 * Math.cos(angle), y: 220 * Math.sin(angle) };
  definition.nodes.push({ id: 2, x: 220, y: 0 });
  definition.roads[0].to = 2;
  definition.roads.push({ ...definition.roads[0], id: 1, from: 2, to: 1 });
  // 两段路形成禁止驾车转向的锐角，但人行道相通。
  const sim = makeSimAt(MORNING_PEAK, 1, definition);
  const [walker] = isolateDepartures(sim, 1);
  walker.eveningBase = MORNING_PEAK + 5;
  assert.equal(sim.router.findRoute(walker.home, walker.work, 'free'), null);
  assert.equal(sim.router.findRoute(walker.work, walker.home, 'free'), null);
  assert.deepEqual(sim.metroPlanner.plan(walker.home, walker.work).rides, []);

  sim.step(0.1);
  assert.equal(walker.state, 'walking_to_dest');
  assert.equal(walker.mode, 'walk');
  assert.deepEqual(createPathLayer(sim).build(walker).map(leg => leg.kind), ['walk']);
  assert.ok(runUntil(sim, () => walker.state === 'done', 15 * 60), '往返步行应在一刻钟内走完');
  assert.equal(walker.mode, 'walk');
  assert.equal(sim.counts.walkLegs, 2);
  assert.equal(sim.counts.carLegs, 0);
  assert.equal(sim.counts.metroLegs, 0);
});

test('单一走廊：车辆真的开到终点停止线，记入 arrived 而不是超时', () => {
  const sim = makeSimAt(MORNING_PEAK, 1, makeCorridor({ metro: false }));
  const [driver] = isolateDepartures(sim, 1);
  const firstEdge = sim.net.edgeMap.get(sim.net.key(driver.home, driver.work));
  assert.ok(firstEdge, '家和公司之间应有直接路段');

  let maxS = 0;
  let sawCar = false;
  const arrived = () => driver.state === 'at_work' || driver.state === 'done';
  while (!arrived() && sim.time < MORNING_PEAK + 10 * 60) {
    sim.step(0.1);
    const car = sim.cars.find(c => c.personId === driver.id);
    if (!car) continue;
    sawCar = true;
    maxS = Math.max(maxS, car.s);
  }

  assert.ok(sawCar, '司机应该真的生成过一辆车');
  assert.ok(arrived(), `司机应在 10 分钟内完成早晨行程，实际状态 ${driver.state}`);
  assert.equal(driver.mode, 'car');
  assert.ok(Number.isFinite(driver.arrivedTime) && driver.arrivedTime > driver.departTime,
    '到达时间必须真实记录');
  assert.ok(maxS >= firstEdge.length - 1,
    `车头应开到终点停止线附近，最远只到 ${maxS.toFixed(2)} / ${firstEdge.length.toFixed(2)}`);

  const stats = sim.drivingStats;
  assert.equal(stats.arrived, 1);
  assert.equal(stats.timedOut, 0);
  assert.equal(stats.stuckOnRoad, 0);
  assert.equal(stats.stuckInJunction, 0);
  assert.equal(sim.counts.carLegs, 1);
});

test('跨路段跟驰：两辆车依次通过连接线，全程不重叠并真实到达', () => {
  const sim = makeSimAt(MORNING_PEAK, 1, makeStraightCorridor(2));
  const drivers = isolateDepartures(sim, 2);
  const deadline = MORNING_PEAK + 10 * 60;
  const finished = (p) => p.state === 'at_work' || p.state === 'done';
  let sawCross = false;
  let sawTwoEdges = false;

  while (sim.time < deadline && drivers.some(p => !finished(p))) {
    sim.step(0.1);
    const cars = sim.cars;
    if (cars.some(c => c.cross)) sawCross = true;
    const busyEdges = new Set(cars.filter(c => !c.cross).map(c => c.edge));
    if (busyEdges.size >= 2) sawTwoEdges = true;

    for (let a = 0; a < cars.length; a++) {
      const ra = carRect(sim.net, cars[a]);
      for (let b = a + 1; b < cars.length; b++) {
        assert.equal(rectsOverlap(ra, carRect(sim.net, cars[b])), false,
          `t=${sim.time.toFixed(1)} 车 ${cars[a].id}/${cars[b].id} 车身重叠`);
      }
    }
  }

  assert.ok(drivers.every(finished), '两辆车都应完成早晨行程');
  assert.ok(sawCross, '应至少有一辆车走过路口连接线');
  assert.ok(sawTwoEdges, '前车进入下一路段时后车还在上一路段，才能验证跨段跟驰');

  const stats = sim.drivingStats;
  assert.equal(stats.arrived, 2);
  assert.equal(stats.timedOut, 0);
  assert.equal(stats.stuckOnRoad, 0);
  assert.equal(stats.stuckInJunction, 0);
});

test('六至七公里默认路网：三座桥、四匝道、十六站，跨河与换乘都真实连通', () => {
  const definition = createDefaultNetworkDefinition();
  const { nodes, roads, stations, lines, river } = definition;
  const net = buildEditedNetwork(JSON.parse(JSON.stringify(definition)));
  const sim = createSimulation({ network: net });
  assert.ok(roads.length >= 150 && roads.length <= 180, '街区加密后仍保持简化小城，不退回大面积格化');
  assert.deepEqual(net.river, river);
  assert.equal(net.parkingSeconds, definition.parkingSeconds);
  assert.throws(() => buildEditedNetwork({ ...definition, river: [[0, 0], [null, 10]] }), /河道坐标无效/);
  assert.throws(() => buildEditedNetwork({ ...definition, parkingSeconds: -1 }), /停车接驳用时无效/);

  const northSide = riverNorth({ nodes, river });
  const bridges = roads.filter(r => r.walkable && northSide(r.from) !== northSide(r.to));
  assert.equal(bridges.length, 3, '地面跨河桥应恰好三座');
  const bridgeByName = Object.fromEntries(bridges.map(r => [r.name, r]));
  assert.equal(bridgeByName['西桥'].roadClass, 'collector');
  assert.equal(bridgeByName['西桥'].lanes, 1);
  assert.equal(bridgeByName['主通勤桥'].roadClass, 'collector');
  assert.equal(bridgeByName['主通勤桥'].lanes, 1);
  assert.equal(bridgeByName['东桥'].roadClass, 'arterial');
  assert.equal(bridgeByName['东桥'].lanes, 2);
  assert.ok(bridges.every(r => nodes[r.from].signalized && nodes[r.to].signalized), '桥头应有信号控制');

  // 去掉主通勤桥后，两岸仍能经西桥或东桥连通。
  const mainBridge = bridgeByName['主通勤桥'];
  const neighbors = new Map(nodes.map(n => [n.id, []]));
  for (const r of roads.filter(r => r.walkable && r.id !== mainBridge.id)) {
    neighbors.get(r.from).push(r.to);
    neighbors.get(r.to).push(r.from);
  }
  const reachable = new Set([mainBridge.from]);
  for (const id of reachable) for (const next of neighbors.get(id)) reachable.add(next);
  assert.ok(reachable.has(mainBridge.to), '拆掉主桥后仍应有过河替代路径');

  const axisAligned = ({ from, to }) => nodes[from].x === nodes[to].x || nodes[from].y === nodes[to].y;
  assert.ok(roads.filter(r => r.roadClass === 'arterial').some(r => !axisAligned(r)), '滨河/放射路应有真实曲线');
  assert.ok(roads.filter(axisAligned).length >= roads.length * 0.5);
  const surfaceDegree = nodes.map(n => roads.filter(r => r.walkable && (r.from === n.id || r.to === n.id)).length);
  assert.ok(surfaceDegree.some(n => n === 3), '应保留丁字路口的支路网络');
  assert.ok(surfaceDegree.some(n => n >= 4), '老城/商务区应有四臂路口');

  const ring = roads.filter(r => r.roadClass === 'expressway');
  const ringNodes = new Set(ring.flatMap(r => [r.from, r.to]));
  assert.equal(ring.length, 8);
  assert.equal(ringNodes.size, 8);
  assert.equal(ring.filter(r => northSide(r.from) !== northSide(r.to)).length, 2, '外环在南北两侧各跨河一次');
  assert.ok([...ringNodes].every(id => nodes[id].express && !nodes[id].signalized
    && ring.filter(r => r.from === id || r.to === id).length === 2));
  const seen = new Set([ring[0].from]);
  for (const id of seen) for (const r of ring) {
    if (r.from === id) seen.add(r.to);
    if (r.to === id) seen.add(r.from);
  }
  assert.equal(seen.size, ringNodes.size, '高架主线构成一条连通的闭环');
  const ramps = roads.filter(r => r.roadClass === 'ramp');
  assert.equal(ramps.length, 4);
  for (const { from, to } of ramps) {
    assert.ok(ringNodes.has(from) && !nodes[to].express);
    assert.ok(roads.some(r => r.roadClass === 'arterial' && (r.from === to || r.to === to)));
  }

  assert.equal(stations.length, 16);
  assert.equal(lines.length, 2);
  assert.ok(lines.every(line => line.stationIds.length === 9 && line.trainCount === 6));
  const [line0, line1] = net.metro.lines;
  const shared = line0.stationIds.filter(id => line1.stationIds.includes(id));
  assert.equal(shared.length, 2, '两条线应有两个换乘站');
  const from = line0.stationIds.find(id => !line1.stationIds.includes(id));
  const to = line1.stationIds.find(id => !line0.stationIds.includes(id));
  const transfer = sim.metroPlanner.plan(net.metro.stations[from].nodeId, net.metro.stations[to].nodeId, { requireRide: true });
  assert.deepEqual(new Set(transfer.rides.map(r => r.lineId)), new Set([0, 1]));
  assert.equal(transfer.rides[0].to, transfer.rides[1].from);
  assert.ok(shared.includes(transfer.rides[0].to), '应在共享站换乘');

  // 最大节点间直线距离必须是真实小城尺度（6–7km），而不是旧 2.5km 地图或整城网格。
  let span = 0;
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      span = Math.max(span, Math.hypot(nodes[i].x - nodes[j].x, nodes[i].y - nodes[j].y) * M_PER_PX);
    }
  }
  assert.ok(span >= 6000 && span <= 7000, `城市最大节点距应在 6–7km，实际 ${(span / 1000).toFixed(3)}km`);

  for (const e of sim.net.edges) {
    assert.ok(e.length > 0, `edge ${e.id} 长度必须为正`);
    assert.ok(e.inDist > 0 && e.outDist > 0, `edge ${e.id} 停止线位置必须为正`);
    if (e.roadClass === 'expressway' || e.roadClass === 'ramp') {
      assert.equal(e.walkable, false, '快速路和匝道禁止步行');
    } else {
      assert.equal(e.walkable, true, '主干路和支路应允许步行');
    }
  }
});

test('默认路网有真实车道中心线：各等级不超过规范车道数，默认场景主干/快速两车道、支路/次干单车道', () => {
  const sim = makeSim();
  const ofClass = (roadClass) => sim.net.edges.filter(e => e.roadClass === roadClass);
  assert.ok(ofClass('arterial').length > 0 && ofClass('arterial').every(e => e.lanes === 2));
  assert.ok(ofClass('expressway').length > 0 && ofClass('expressway').every(e => e.lanes === 2));
  assert.ok(ofClass('collector').length > 0 && ofClass('collector').every(e => e.lanes === 1));
  assert.ok(ofClass('local').length > 0 && ofClass('local').every(e => e.lanes === 1));
  // 编辑器允许任意等级减到更少车道，但不得越过该等级规范上限。
  assert.ok(sim.net.edges.every(e => e.lanes >= 1 && e.lanes <= ROAD_SPEC[e.roadClass].lanes),
    '车道数应在 1 与该等级规范值之间');
  assert.ok(sim.net.edges.some(e => e.lanes >= 2), '默认路网必须真的有可换道的路段');

  for (const edge of sim.net.edges) {
    assert.equal(edge.laneCenters.length, edge.lanes,
      `路段 ${edge.id} 的车道中心数必须等于车道数`);
    for (const lane of edge.laneCenters) {
      assert.ok(Array.isArray(lane.peers) && Array.isArray(lane.startPeers),
        `路段 ${edge.id} 的每条车道都要有 peers / startPeers`);
    }

    // 取同一桩号的路面中心线（不含 laneOff），直线与曲线都按当地切向核对。
    const mid = edge.length / 2;
    const center = sim.net.roadPointAt(edge, edge.startDistPx + mid / M_PER_PX, 0);
    const points = edge.laneCenters.map((_, lane) => sim.net.lanePointAt(edge, mid, lane));
    const nx = -Math.sin(center.angle);
    const ny = Math.cos(center.angle);

    for (const [lane, p] of points.entries()) {
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.angle),
        `路段 ${edge.id} 车道 ${lane} 的中心点无效`);
      assert.ok(Math.abs(Math.sin(p.angle - center.angle)) < 1e-9,
        `路段 ${edge.id} 车道 ${lane} 的方向必须与当地路面切向一致`);
      const lateral = Math.hypot(p.x - center.x, p.y - center.y);
      assert.ok(lateral > 0.5 && lateral < edge.halfWidth,
        `路段 ${edge.id} 车道 ${lane} 偏离路面（横向 ${lateral.toFixed(2)}px）`);
    }

    for (let i = 0; i < points.length; i++) {
      for (let j = i + 1; j < points.length; j++) {
        const dx = points[j].x - points[i].x;
        const dy = points[j].y - points[i].y;
        assert.ok(Math.abs(dx * Math.cos(center.angle) + dy * Math.sin(center.angle)) < 0.01,
          `路段 ${edge.id} 的车道中心必须对齐在同一个 s 上`);
        assert.ok(Math.abs(dx * nx + dy * ny) > 1,
          `路段 ${edge.id} 的车道 ${i}/${j} 中心必须真正分开`);
      }
    }

    // lane 参数默认值 0 不能把旧调用点全部钉在最左车道上。
    assert.deepEqual(sim.net.lanePointAt(edge, mid, 0), sim.net.lanePointAt(edge, mid));
  }
});

test('路口连接线按车道生成：两端落在源/目标车道中心线上', () => {
  const sim = makeSim();
  let pair = null;
  for (const from of sim.net.edges) {
    if (from.lanes < 2) continue;
    for (const to of sim.net.outgoing.get(from.to) ?? []) {
      if (to.lanes >= 2 && from.ux * to.ux + from.uy * to.uy > 0.999) {
        pair = { from, to };
        break;
      }
    }
    if (pair) break;
  }
  assert.ok(pair, '默认路网应存在两车道直行衔接');
  const { from, to } = pair;

  const endpoints = new Map();
  for (let fl = 0; fl < from.lanes; fl++) {
    for (let tl = 0; tl < to.lanes; tl++) {
      const conn = sim.net.getConnector(from.id, to.id, fl, tl);
      assert.equal(conn.fromLane, fl, '连接线必须记录源车道');
      assert.equal(conn.toLane, tl, '连接线必须记录目标车道');
      assert.ok(conn.len > 0);

      const start = sim.net.lanePointAt(from, from.length, fl);
      const end = sim.net.lanePointAt(to, 0, tl);
      assert.ok(Math.hypot(conn.pts[0].x - start.x, conn.pts[0].y - start.y) < 0.05,
        `连接线起点必须落在源路段车道 ${fl} 的中心线上`);
      const last = conn.pts[conn.pts.length - 1];
      assert.ok(Math.hypot(last.x - end.x, last.y - end.y) < 0.05,
        `连接线终点必须落在目标路段车道 ${tl} 的中心线上`);
      endpoints.set(`${fl}>${tl}`, last);
    }
  }
  for (let tl = 1; tl < to.lanes; tl++) {
    const a = endpoints.get(`0>${tl - 1}`);
    const b = endpoints.get(`0>${tl}`);
    assert.ok(Math.hypot(a.x - b.x, a.y - b.y) > 1,
      '不同目标车道必须接到不同的位置，不能共用一条连接线');
  }

  const defaults = sim.net.getConnector(from.id, to.id);
  assert.equal(defaults.fromLane, 0);
  assert.equal(defaults.toLane, 0);
});

test('斜接双车道路口跨车道直行不会向进口方向折返', () => {
  const doc = makeStraightCorridor();
  doc.nodes[2].y = 36;
  doc.roads.forEach(road => Object.assign(road, { roadClass: 'arterial', lanes: 2 }));
  const { net } = makeSim(1, doc);
  const from = net.edgeMap.get(net.key(0, 1));
  const to = net.edgeMap.get(net.key(1, 2));
  const conn = net.getConnector(from.id, to.id, 1, 0);
  const [start, next] = conn.pts;
  assert.ok(Math.abs((next.x - start.x) * from.uy - (next.y - start.y) * from.ux) < 1e-8);
  for (let i = 1; i < conn.pts.length; i++) {
    const [a, b] = [conn.pts[i - 1], conn.pts[i]];
    assert.ok((b.x - a.x) * from.ux + (b.y - a.y) * from.uy > 0);
  }
});

test('固定种子下车辆真的会换道，并且两车道路段两条车道都被使用', () => {
  const sim = makeSimAt(MORNING_PEAK, 2024);
  // 把整条早高峰压到同一刻出发，让 300s 窗口内真的形成车队；原地图实尺不变。
  sim.people.forEach(p => { p.morningDepart = MORNING_PEAK; p.eveningBase = EVENING_PEAK; });
  const lanesUsed = new Map();
  const changing = new Map();
  let starts = 0;
  let sawChanging = false;

  while (sim.time < MORNING_PEAK + 300) {
    sim.step(0.1);
    for (const car of sim.cars) {
      if (car.cross) continue;
      const edge = sim.net.edges[car.edge];
      assert.ok(Number.isInteger(car.lane) && car.lane >= 0 && car.lane < edge.lanes,
        `车 ${car.id} 的车道 ${car.lane} 超出路段 ${edge.id} 的 ${edge.lanes} 条车道`);

      if (edge.lanes > 1) {
        let used = lanesUsed.get(edge.id);
        if (!used) lanesUsed.set(edge.id, (used = new Set()));
        used.add(car.lane);
      }

      if (car.laneChange) {
        sawChanging = true;
        assert.equal(car.lane, car.laneChange.from, '换道过程中 car.lane 仍是源车道');
        assert.ok(car.laneChange.progress >= 0 && car.laneChange.progress <= 1);
        if (!changing.has(car.id)) starts++;
        changing.set(car.id, car.laneChange.to);
      } else if (changing.has(car.id)) {
        const target = changing.get(car.id);
        assert.equal(car.lane, target, `车 ${car.id} 换道完成后应留在目标车道 ${target}`);
        changing.delete(car.id);
      }
    }
  }

  assert.ok(starts > 0, '固定种子 2024 的早高峰应出现真实换道');
  assert.ok(sawChanging);
  assert.ok(sim.drivingStats.laneChanges > 0);
  const bothLanes = [...lanesUsed.entries()].filter(([, used]) => used.size >= 2);
  assert.ok(bothLanes.length > 0, '至少一条两车道路段的两条车道都被真实使用');
});

test('步行路径只经过可步行路段，且从街角接入而不经过路口中心', () => {
  const sim = makeSim();
  const walk = sim.net.walk;

  for (const p of sim.people) {
    // 新地图的居住/就业锚点可能在同一个路口：同点通勤不需要步行路径。
    if (p.home === p.work) continue;
    const path = walk.pathBetweenNodes(p.home, p.work);
    assert.ok(path, `P${p.id} 缺少步行路径`);
    assert.ok(path.points.length >= 2);
    for (const arcId of path.arcIds) {
      const arc = walk.arcs[arcId];
      assert.ok(arc, `步行路径缺少弧 ${arcId}`);
      if (arc.kind === 'sidewalk') {
        const edge = sim.net.edges.find(e => e.roadId === arc.roadId);
        assert.ok(edge, `人行道弧 ${arcId} 不对应真实道路`);
        assert.equal(edge.walkable, true, '人行道只能建在可步行道路上');
        assert.notEqual(edge.roadClass, 'expressway');
        assert.notEqual(edge.roadClass, 'ramp');
      }
    }
    for (const pt of path.points) {
      for (const node of sim.net.nodes) {
        if (node.express) continue;
        assert.ok(Math.hypot(pt.x - node.x, pt.y - node.y) > 4,
          `步行路径不能插入路口 ${node.id} 的中心点`);
      }
    }
  }
});

test('同一种子产生完全相同的仿真结果', () => {
  const digest = (sim) => JSON.stringify({
    time: sim.time,
    counts: sim.counts,
    drivingStats: sim.drivingStats,
    cars: sim.cars.map(c => [
      c.id, c.edge, c.lane,
      c.laneChange
        ? [c.laneChange.from, c.laneChange.to, Math.round(c.laneChange.progress * 1e6)]
        : null,
      Math.round(c.s * 1e6),
      Math.round(c.v * 1e6),
      c.cross
        ? [c.cross.fromEdgeId, c.cross.toEdgeId, c.cross.fromLane, c.cross.toLane,
          Math.round(c.cross.d * 1e6), Math.round(c.cross.conn.len * 1e6)]
        : null
    ]),
    people: sim.people.map(p => [p.id, p.state, p.mode, Math.round(p.x * 1e6), Math.round(p.y * 1e6)]),
    trains: sim.trains.map(t => [t.id, Math.round(t.pos * 1e6), t.load.length, Math.round(t.segmentElapsed * 1e6)])
  });

  const a = makeSimAt(MORNING_PEAK, 2024);
  const b = makeSimAt(MORNING_PEAK, 2024);
  for (const sim of [a, b]) {
    sim.people.forEach(p => { p.morningDepart = MORNING_PEAK; p.eveningBase = EVENING_PEAK; });
  }
  for (let i = 0; i < 3000; i++) {
    a.step(0.1);
    b.step(0.1);
  }
  assert.equal(digest(a), digest(b));
  assert.ok(a.drivingStats.laneChanges > 0, '可复现性样本里应真的发生过换道');
});

test('存读档保留编辑路网、在途状态、站台队列顺序和随机流，可精确续跑并跨日', () => {
  const definition = makeTransitFixture();
  definition.stations[0].name = '改建站';
  const base = createSimulation({
    network: buildEditedNetwork(structuredClone(definition)), random: mulberry32(2024), population: 30
  });
  base.reset();
  // 确定性排班：少量汽车在 400s 后依次经过路口，地铁乘客错峰到站，
  // 两名步行较长的乘客在同一时段走向车站。
  for (const [i, p] of base.people.entries()) {
    p.eveningBase = EVENING_PEAK;
    p.morningOffset = 400;
    if (i < 20) {
      p.home = 0; p.work = 2; p.morningDepart = 400 + i * 5;
    } else if (i < 22) {
      p.home = 1; p.work = 2; p.morningDepart = 400;
    } else {
      p.home = 0; p.work = 3; p.morningDepart = 400 + (i - 22) * 4;
    }
  }
  const sim = placeAt(base, 390);
  const sampleDeadline = 390 + 15 * 60;
  while (sim.time < sampleDeadline) {
    sim.step(0.1);
    if (sim.cars.some(c => c.cross) && sim.stationQueues.some(q => q.length > 1)
      && sim.trains.some(t => t.load.length) && sim.people.some(p => p.state === 'walking_to_station')) break;
  }
  assert.ok(sim.time < sampleDeadline, '快照应同时覆盖驾车过路口、步行、等车和乘车');
  sim.speed = 3;
  sim.paused = true;
  sim.selectPerson(sim.stationQueues.find(q => q.length > 1)[0]);
  const archive = JSON.parse(JSON.stringify({ definition, snapshot: sim.createSnapshot() }));
  const restored = createSimulation({ network: buildEditedNetwork(archive.definition), snapshot: archive.snapshot });
  assert.equal(restored.net.metro.stations[0].name, '改建站');
  assert.deepEqual(restored.createSnapshot(), archive.snapshot);
  assert.ok(archive.snapshot.trains.every(t => Number.isFinite(t.segmentElapsed)), '列车快照应记录当前区间已运行时长');
  assert.equal(restored.selectedPerson, restored.findPerson(sim.selectedPerson.id));
  for (const queue of restored.stationQueues) {
    for (const person of queue) assert.equal(person, restored.findPerson(person.id));
  }
  for (const car of restored.cars.filter(c => c.cross)) {
    const { fromEdgeId, toEdgeId, fromLane, toLane, nodeId, conn } = car.cross;
    assert.equal(conn, restored.net.getConnector(fromEdgeId, toEdgeId, fromLane, toLane));
    assert.ok(restored.nodeBusy[nodeId] !== null);
  }
  assert.notEqual(restored.selectedPerson, archive.snapshot.people[restored.selectedPerson.id - 1]);
  sim.paused = restored.paused = false;

  // 先验证同一时间窗内逐步完全一致。
  for (let i = 0; i < 6000; i++) {
    sim.step(0.1);
    restored.step(0.1);
    if (i % 250 === 0) assert.deepEqual(restored.createSnapshot(), sim.createSnapshot());
  }
  assert.deepEqual(restored.createSnapshot(), sim.createSnapshot());

  // 等早高峰车流清空后再跳到 06:00 前一天末尾，逐帧比对跨日行为。
  const quiet = () => sim.cars.length === 0
    && sim.people.every(p => !['driving', 'waiting', 'on_train', 'walking_to_station'].includes(p.state));
  const quietBy = MORNING_PEAK + 30 * 60;
  while (!quiet() && sim.time < quietBy) {
    sim.step(0.1);
    restored.step(0.1);
  }
  assert.ok(quiet(), '早高峰结束后不应仍有在途车辆或乘客');
  assert.deepEqual(restored.createSnapshot(), sim.createSnapshot());

  const nextA = jumpTo(sim, DAY_LENGTH - 2);
  const nextB = jumpTo(restored, DAY_LENGTH - 2);
  for (let i = 0; i < 60; i++) {
    nextA.step(0.1);
    nextB.step(0.1);
    assert.deepEqual(nextB.createSnapshot(), nextA.createSnapshot());
  }
  assert.ok(nextA.dayIndex > archive.snapshot.dayIndex);
  assert.deepEqual(nextB.createSnapshot(), nextA.createSnapshot());
});

test('存档保留不再重试的通勤者，并拒绝无效引用', () => {
  const sim = makeSim();
  sim.people[0].nextDepartureTry = Infinity;
  const snapshot = JSON.parse(JSON.stringify(sim.createSnapshot()));
  assert.equal(snapshot.people[0].nextDepartureTry, null);
  const restored = createSimulation({ snapshot });
  assert.equal(restored.people[0].nextDepartureTry, Infinity);
  assert.throws(() => createSimulation({ snapshot: { ...snapshot, selectedPersonId: POPULATION + 1 } }), /仿真状态无效/);
  assert.throws(() => createSimulation({ snapshot: { ...snapshot, stationQueues: [[1], [], []] } }), /仿真状态无效/);
  assert.deepEqual(sim.createSnapshot(), snapshot);
});

test('速度倍率支持到 480×，存档拒绝超范围倍率', () => {
  assert.equal(MAX_PLAYBACK_SPEED, 480);
  const sim = makeSim(7);
  sim.step(0.1);
  const base = JSON.parse(JSON.stringify(sim.createSnapshot()));
  for (const speed of [1, 2, 3, 5, 60, 240, 480]) {
    const snapshot = { ...base, speedMultiplier: speed };
    assert.equal(createSimulation({ snapshot }).speed, speed);
  }
  assert.throws(() => createSimulation({ snapshot: { ...base, speedMultiplier: 481 } }), /仿真状态无效/);
  assert.throws(() => createSimulation({ snapshot: { ...base, speedMultiplier: 0 } }), /仿真状态无效/);
});

test('存档保存并恢复人数；既有 400 人旧存档无人数字段时仍可读入', () => {
  const sim = createSimulation({ random: mulberry32(5), population: 60 });
  sim.reset();
  while (sim.time < 120) sim.step(0.1);
  const snapshot = JSON.parse(JSON.stringify(sim.createSnapshot()));
  assert.equal(snapshot.population, 60);
  const restored = createSimulation({ snapshot });
  assert.equal(restored.population, 60);
  assert.equal(restored.people.length, 60);
  assert.deepEqual(restored.createSnapshot(), snapshot);
  // 人数不同的存档不能被静默接受：人数以存档为准，人数与 people 长度必须一致。
  assert.throws(() => createSimulation({ snapshot: { ...snapshot, population: 61 } }), /仿真状态无效/);
  assert.throws(() => createSimulation({ snapshot: { ...snapshot, population: 0 } }), /仿真状态无效/);
  assert.throws(() => createSimulation({ snapshot: { ...snapshot, population: 1001 } }), /仿真状态无效/);

  const legacySource = makeSim(2024);
  while (legacySource.time < 60) legacySource.step(0.1);
  const legacy = JSON.parse(JSON.stringify(legacySource.createSnapshot()));
  delete legacy.population;
  const legacyRestored = createSimulation({ snapshot: legacy });
  assert.equal(legacyRestored.population, POPULATION);
  assert.equal(legacyRestored.people.length, POPULATION);
  assert.equal(legacyRestored.createSnapshot().population, POPULATION);
});

test('驾车 ETA 随在途进度更新，真实到达产生样本，超时不产生样本', () => {
  const definition = makeCorridor({ metro: false });
  const sim = makeSimAt(MORNING_PEAK, 1, definition);
  const [driver, timedOut] = isolateDepartures(sim, 2);
  timedOut.morningDepart = MORNING_PEAK + 100;
  const expected = sim.planDrive(driver.home, driver.work);
  assert.ok(expected.seconds > 0);
  sim.step(0.1);
  const car = sim.cars[0];
  const layer = createPathLayer(sim);
  const initial = sim.estimateDriveRemaining(car);
  assert.ok(initial > 0 && initial < expected.seconds);
  assert.equal(layer.build(driver)[0].seconds, initial);
  for (let i = 0; i < 20; i++) sim.step(0.1);
  assert.ok(sim.estimateDriveRemaining(car) < initial);
  while (driver.state === 'driving' && sim.time < MORNING_PEAK + 10 * 60) sim.step(0.1);
  assert.equal(driver.state, 'at_work');
  assert.equal(sim.drivingStats.arrived, 1);
  assert.equal(sim.drivingStats.timedOut, 0);
  const beforeTimeout = sim.createSnapshot().navigation.recent;
  assert.ok(beforeTimeout[expected.edges[0].id]?.delay > 0);

  timedOut.morningDepart = sim.time;
  sim.step(0.1);
  assert.equal(timedOut.state, 'driving');
  sim.cars[0].spawnTime = sim.time - MAX_CAR_LEG_TIME;
  sim.step(0.1);
  assert.equal(sim.drivingStats.arrived, 1);
  assert.equal(sim.drivingStats.timedOut, 1);
  assert.deepEqual(sim.createSnapshot().navigation.recent, beforeTimeout);
  assert.equal(sim.counts.carLegs, 2);
});

test('旧存档无导航历史时从空样本继续，拒绝无效的导航历史', () => {
  const sim = makeSimAt(MORNING_PEAK, 2024);
  sim.people.forEach(p => { p.morningDepart = MORNING_PEAK; p.eveningBase = EVENING_PEAK; });
  runUntil(sim, () => sim.cars.some(c => c.cross), 10 * 60);
  assert.ok(sim.cars.some(c => c.cross));
  const snapshot = sim.createSnapshot();
  const invalid = structuredClone(snapshot);
  invalid.navigation.traffic.queues[0] = -1;
  assert.throws(() => createSimulation({ snapshot: invalid }), /导航状态无效/);

  delete snapshot.navigation;
  for (const car of snapshot.cars) {
    delete car.edgeEnteredAt;
    delete car.edgeEntryS;
  }
  const restored = createSimulation({ snapshot });
  assert.ok(restored.createSnapshot().navigation.recent.every(s => s === null));
  assert.ok(restored.cars.every(c => Number.isFinite(restored.estimateDriveRemaining(c))));
  const before = { ...sim.drivingStats };
  restored.step(0.1);
  // 旧存档缺导航采样时按兼容口径重新排程，首帧的换道计数不保证与主线逐位一致；
  // 但到达/超时/卡死这些行程结果必须保持不变。
  for (const key of ['arrived', 'timedOut', 'stuckOnRoad', 'stuckInJunction']) {
    assert.equal(restored.drivingStats[key], before[key], `旧档续跑不能改写 ${key}`);
  }
});

test('存读档恢复换道、同一路口的并行预约和驾驶统计，并拒绝冲突预约', () => {
  const sim = makeSimAt(MORNING_PEAK, 2024);
  sim.people.forEach(p => { p.morningDepart = MORNING_PEAK; p.eveningBase = EVENING_PEAK; });
  let parallelCars;
  const deadline = MORNING_PEAK + 20 * 60;
  while (sim.time < deadline) {
    sim.step(0.1);
    const crossing = sim.cars.filter(c => c.cross);
    const first = crossing.find((c, i) => crossing.slice(i + 1).some(other => other.cross.nodeId === c.cross.nodeId));
    if (first && sim.cars.some(c => c.laneChange) && sim.drivingStats.arrived > 0) {
      parallelCars = crossing.filter(c => c.cross.nodeId === first.cross.nodeId);
      break;
    }
  }
  assert.ok(parallelCars?.length > 1);
  const snapshot = JSON.parse(JSON.stringify(sim.createSnapshot()));
  const restored = createSimulation({ snapshot });
  assert.deepEqual(restored.createSnapshot(), snapshot);
  assert.deepEqual(restored.cars.map(c => carRect(restored.net, c)), sim.cars.map(c => carRect(sim.net, c)));
  for (let i = 0; i < 300; i++) {
    restored.step(0.1);
    sim.step(0.1);
  }
  assert.deepEqual(restored.createSnapshot(), sim.createSnapshot());

  const invalid = structuredClone(snapshot);
  const [first, second] = parallelCars.map(c => invalid.cars.find(saved => saved.id === c.id));
  invalid.carsByEdge[second.edge] = invalid.carsByEdge[second.edge].filter(id => id !== second.id);
  invalid.carsByEdge[first.edge].push(second.id);
  Object.assign(second, { edge: first.edge, lane: first.lane, nextLane: first.nextLane, nextEdgeId: first.nextEdgeId,
    cross: { ...first.cross } });
  assert.throws(() => createSimulation({ snapshot: invalid }), /仿真状态无效/);
});

test('运行早高峰与晚高峰：地铁不超载，所有人完成往返，位置有效', () => {
  // 单独考核通勤：从快照中剔除非通勤计划，避免午间 outings 被 jumpTo 堆到 16:30。
  const sim = makeSimAt(MORNING_PEAK, 7, undefined, { leisure: false });
  let usedRing = false;
  const modesUsed = new Set();
  const watch = (s) => {
    for (const t of s.trains) {
      assert.ok(t.load.length <= METRO_CAPACITY, `列车 ${t.id} 载客 ${t.load.length} 超过容量`);
    }
    for (const p of s.people) {
      if (p.mode && ['driving', 'walking_to_station', 'walking_to_dest', 'waiting', 'on_train'].includes(p.state)) {
        modesUsed.add(p.mode);
      }
    }
    usedRing ||= s.cars.some(c => s.net.edges[c.edge].roadClass === 'expressway');
  };

  // 把每个人压到 07:30 出发，只跑真实早高峰的时间窗，不空跑 06:00–07:30。
  sim.people.forEach(p => { p.morningDepart = MORNING_PEAK; p.eveningBase = EVENING_PEAK; });
  const morningDeadline = MORNING_PEAK + 30 * 60;
  while (sim.time < morningDeadline && sim.counts.morningDone < POPULATION) {
    sim.step(0.1);
    watch(sim);
  }
  assert.equal(sim.counts.morningDone, POPULATION, '早高峰应让所有人到岗');

  const evening = jumpTo(sim, EVENING_PEAK);
  const eveningDeadline = EVENING_PEAK + 45 * 60;
  while (evening.time < eveningDeadline && evening.counts.eveningDone < POPULATION) {
    evening.step(0.1);
    watch(evening);
  }

  assert.ok(usedRing, '外环应被实际驶入，而不只是画在地图上');
  assert.equal(evening.dayIndex, 1);
  assert.equal(evening.counts.morningDone, POPULATION);
  assert.equal(evening.counts.eveningDone, POPULATION);
  const { carLegs, metroLegs, walkLegs } = evening.counts;
  assert.equal(carLegs + metroLegs + walkLegs, 2 * POPULATION);
  assert.ok(carLegs > 0 && metroLegs > 0, '默认场景应同时有驾车和地铁通勤');
  assert.ok(modesUsed.size >= 2, `默认场景应至少使用两种交通方式，实际 ${[...modesUsed].join(',')}`);

  // 驾车趟数不能再靠“超时也算到达”凑出来：到达 / 超时 / 卡死必须能对上账。
  const stats = evening.drivingStats;
  assert.ok(stats.arrived / carLegs >= 0.98, '至少 98% 的驾驶行程应到达实际终点');
  assert.equal(
    stats.arrived + stats.timedOut + stats.stuckOnRoad + stats.stuckInJunction,
    carLegs,
    `到达 ${stats.arrived} + 超时 ${stats.timedOut} + 路上卡死 ${stats.stuckOnRoad}`
    + ` + 路口卡死 ${stats.stuckInJunction} 应等于驾车趟数 ${carLegs}`
  );

  for (const p of evening.people) {
    assert.equal(p.state, 'done');
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), `P${p.id} 坐标无效`);
  }
  assert.equal(evening.cars.length, 0, '一天结束后路上不应还有车');
});

test('跨日：一日结束后进入第 2 天并重置人口状态', () => {
  const base = makeSim(3);
  // 当天出行已经走完：把次日班次推到无穷，先只验证 06:00 翻日重置。
  base.people.forEach(p => { p.morningDepart = DAY_LENGTH + 1; p.eveningBase = EVENING_PEAK; });
  const sim = jumpTo(base, DAY_LENGTH - 2);
  for (let i = 0; i < 40 && sim.dayIndex === 1; i++) sim.step(0.1);

  assert.equal(sim.dayIndex, 2);
  assert.equal(sim.dayStart, DAY_LENGTH, '第 2 天必须严格从 06:00 开始');
  assert.ok(sim.time >= DAY_LENGTH);
  assert.equal(sim.counts.morningDone, 0);
  assert.equal(sim.counts.eveningDone, 0);
  assert.equal(sim.people.every(p => p.state === 'home' && p.mode === null), true);
});

test('跨日无缝：在途旧行程跨过 06:00 继续走完，再自然接上新一天', () => {
  const network = buildEditedNetwork(makeCorridor({ metro: false }));
  const base = createSimulation({ network, random: mulberry32(1), population: 1 });
  base.reset();
  const sim = placeAt(base, MORNING_PEAK);
  const [p] = sim.people;
  p.morningDepart = MORNING_PEAK;
  assert.ok(runUntil(sim, () => p.state === 'at_work', 10 * 60));
  p.returnAt = DAY_LENGTH - 8;
  p.eveningBase = DAY_LENGTH - 8;
  p.morningOffset = 10;   // 次日 06:00:10 再上班，避免跨日后空等整个早高峰
  const night = jumpTo(sim, DAY_LENGTH - 10);
  const person = night.people[0];
  assert.ok(runUntil(night, () => person.state === 'driving', 10));
  const car = night.cars[0];
  assert.ok(car && !car.cross);

  while (night.time < DAY_LENGTH + 0.05) night.step(0.1);
  assert.equal(night.dayIndex, 2);
  assert.equal(night.dayStart, DAY_LENGTH);
  assert.deepEqual(night.counts, {
    morningDeparted: 0, eveningDeparted: 0, morningDone: 0, eveningDone: 0,
    carLegs: 0, metroLegs: 0, walkLegs: 0
  });
  assert.ok(night.cars.includes(car), '翻日不能清空在途车辆');
  assert.ok(car.s > 0, '车辆位置不能重置');

  // 跨日存档也要能在这个中间态精确续跑。
  const snapshot = JSON.parse(JSON.stringify(night.createSnapshot()));
  const restored = createSimulation({ network, snapshot });
  assert.deepEqual(restored.createSnapshot(), snapshot);
  const restoredCar = restored.cars[0];
  const restoredPerson = restored.people[0];
  const before = restoredCar.s;
  restored.step(0.1);
  assert.ok(restored.cars.includes(restoredCar));
  assert.ok(restoredCar.s >= before);

  assert.ok(runUntil(restored, () => restoredPerson.morningDepart >= DAY_LENGTH, 10 * 60),
    '旧日晚高峰行程应在 06:00 后不久到站');
  assert.ok(runUntil(restored, () => restoredPerson.state === 'at_work', 10 * 60));
  assert.equal(restored.counts.morningDone, 1);
});

// 四臂十字小场景：中心 0，北 1、南 2、西 3、东 4，各臂等长。
// 默认不设信号灯，路口只保留停牌时间，让冲突与并行使用同一套规则。
function makeCrossroads(signalized = false) {
  const reach = 120;
  const nodes = [
    { id: 0, x: 0, y: 0, signalized },
    { id: 1, x: 0, y: -reach },
    { id: 2, x: 0, y: reach },
    { id: 3, x: -reach, y: 0 },
    { id: 4, x: reach, y: 0 }
  ];
  return {
    nodes,
    roads: nodes.slice(1).map((node, id) => ({
      id, from: 0, to: node.id, roadClass: 'arterial', speed: 40 / 3.6, walkable: true, lanes: 2
    })),
    stations: [], lines: [],
    homeColumns: [[1, 2, 3, 4]], workColumns: [[1, 2, 3, 4]]
  };
}

// 三臂丁字路口：中心 0，北 1、南 2、东 3；用于检验三臂信号相位和右转让行。
function makeTee(signalized = true) {
  const reach = 120;
  const nodes = [
    { id: 0, x: 0, y: 0, signalized },
    { id: 1, x: 0, y: -reach },
    { id: 2, x: 0, y: reach },
    { id: 3, x: reach, y: 0 }
  ];
  return {
    nodes,
    roads: [1, 2, 3].map((to, id) => ({
      id, from: 0, to, roadClass: 'arterial', speed: 40 / 3.6, walkable: true, lanes: 2
    })),
    stations: [], lines: [],
    homeColumns: [[1, 2, 3]], workColumns: [[1, 2, 3]]
  };
}

function crossConnector(net, from, to, fromLane = 0, toLane = 0) {
  const fromEdge = net.edgeMap.get(net.key(from, 0));
  const toEdge = net.edgeMap.get(net.key(0, to));
  assert.ok(fromEdge && toEdge, `缺少 ${from} -> 0 -> ${to} 的路段`);
  return net.getConnector(fromEdge.id, toEdge.id, fromLane, toLane);
}

function stageCrossing(sim, movements) {
  const drivers = isolateDepartures(sim, movements.length);
  drivers.forEach((person, i) => {
    person.home = movements[i][0];
    person.work = movements[i][1];
    person.morningDepart = 0.1;
  });
  return drivers;
}

// 逐帧驾驶直到全部到达：同时检查车身不重叠，并统计同一路口同帧有几辆车。
function runCrossing(sim, people) {
  const limit = 100;
  const done = (p) => p.state === 'at_work' || p.state === 'done';
  let sameJunctionFrames = 0;
  const entered = new Map();      // car.id → 进入时刻（主线车队分析）
  const entries = new Map();      // personId → 进口/出口车道与信号相位

  while (sim.time < limit && people.some(p => !done(p))) {
    sim.step(0.1);
    const cars = sim.cars;
    const byNode = new Map();
    for (const car of cars) {
      if (!car.cross) continue;
      const { nodeId, fromEdgeId, toEdgeId, fromLane, toLane } = car.cross;
      if (!entered.has(car.id)) {
        const from = sim.net.edges[fromEdgeId];
        const to = sim.net.edges[toEdgeId];
        const phase = sim.signalPhase(nodeId);
        const turn = turnDirection(from, to);
        entered.set(car.id, sim.time);
        entries.set(car.personId, { phase, fromLane, toLane, time: sim.time });
        if (sim.net.nodes[nodeId].signalized && turn !== 'right') {
          assert.equal(phase, from.axis === 'h' ? 2 : 0, '直行和左转必须遵守信号');
        }
      }
      const list = byNode.get(car.cross.nodeId) ?? [];
      list.push(car);
      byNode.set(car.cross.nodeId, list);
    }
    for (const list of byNode.values()) {
      if (list.length > 1) sameJunctionFrames++;
      for (let a = 0; a < list.length; a++) {
        for (let b = a + 1; b < list.length; b++) {
          const first = list[a].cross;
          const second = list[b].cross;
          if (first.conn === second.conn) {
            const frontD = Math.max(first.d, second.d);
            const backD = Math.min(first.d, second.d);
            assert.ok(backD <= frontD - CAR_LENGTH - IDM_S0 + 1e-6
              && backD <= sim.net.connectorFollowingLimit(first.conn, frontD) + 1e-6,
            '同一连接线上的车辆必须留出跟驰净距');
          } else {
            assert.ok(first.d > sim.net.connectorClearance(first.conn, second.conn)
              || second.d > sim.net.connectorClearance(second.conn, first.conn),
              '两辆车不能同时保留尚未驶过的冲突区域');
          }
        }
      }
    }
    for (let a = 0; a < cars.length; a++) {
      for (let b = a + 1; b < cars.length; b++) {
        assert.equal(rectsOverlap(carRect(sim.net, cars[a]), carRect(sim.net, cars[b])), false,
          `t=${sim.time.toFixed(1)} 车 ${cars[a].id}/${cars[b].id} 车身重叠`);
      }
    }
  }

  assert.ok(people.every(done),
    `车辆应在 ${limit}s 内全部到达，实际 ${people.map(p => p.state).join(',')}`);
  const stats = sim.drivingStats;
  assert.equal(stats.arrived, people.length, '两辆车都必须真实到达，不能靠超时凑数');
  assert.equal(stats.timedOut, 0);
  assert.equal(stats.stuckOnRoad, 0);
  assert.equal(stats.stuckInJunction, 0);
  assert.equal(entered.size, people.length);
  assert.ok(sim.nodeBusy.every(id => id === null), '车辆离开后必须释放预约');
  return { sameJunctionFrames, entered, entries };
}

for (const lanes of [1, 2]) {
  test(`绿灯放行：${lanes} 条车道各有六辆排队车，均能在一次绿灯内连续进入路口`, () => {
    const definition = makeCrossroads(true);
    definition.nodes[3].x = -300;
    for (const road of definition.roads) road.lanes = lanes;
    const sim = makeSim(1, definition);
    const people = stageCrossing(sim, Array.from({ length: lanes * 6 }, () => [3, 4]));
    const approach = sim.net.edgeMap.get(sim.net.key(3, 0));
    while (sim.cars.length < people.length && sim.time < GREEN) sim.step(0.1);
    assert.equal(sim.cars.length, people.length);
    // 把已生成的车排成静止队列，排除生成速度和上游路长对放行时距的影响。
    const queues = Array.from({ length: lanes }, () => []);
    for (const [i, car] of sim.cars.entries()) {
      assert.equal(car.edge, approach.id);
      car.lane = i % lanes;
      car.laneChange = null;
      car.nextLaneChangeAt = Infinity;
      car.s = approach.length - 4.1 - queues[car.lane].length * (CAR_LENGTH + IDM_S0);
      car.v = 0;
      queues[car.lane].push(car.id);
    }
    while (sim.signalPhase(0) !== 2 && sim.time < GREEN + ALL_RED + 1) {
      sim.step(0.1);
      assert.ok(sim.cars.every(car => !car.cross && car.s < approach.length), '红灯和全红必须截停整个车队');
    }
    assert.equal(sim.signalPhase(0), 2);
    const greenAt = sim.time;
    const { entered, sameJunctionFrames } = runCrossing(sim, people);
    assert.ok(sameJunctionFrames > 0, '后车不应等前车完全驶离连接线才进入');
    for (const queue of queues) {
      const entries = [...entered].filter(([id]) => queue.includes(id));
      assert.deepEqual(entries.map(([id]) => id), queue, '同一车道必须按队列顺序放行');
      const offsets = entries.map(([, t]) => t - greenAt);
      assert.ok(offsets.at(-1) < GREEN, `每车道六辆车应在第一轮绿灯内进入：${offsets.map(t => t.toFixed(1))}`);
      for (let i = 1; i < offsets.length; i++) {
        assert.ok(offsets[i] - offsets[i - 1] < 4,
          `第 ${i + 1} 辆车的放行时距过长：${offsets.map(t => t.toFixed(1))}`);
      }
    }
  });
}

for (const [turn, destination, lanes, firstGreenCount] of [
  ['左转', 1, 1, 5], ['右转', 2, 1, 5], ['左转', 1, 2, 5], ['右转', 2, 2, 3]
]) {
  test(`转弯车队：${lanes} 车道路口的${turn}车连续通过`, () => {
    const definition = makeCrossroads(true);
    definition.nodes[3].x = -300;
    for (const road of definition.roads) road.lanes = lanes;
    const sim = makeSim(1, definition);
    const people = stageCrossing(sim, Array.from({ length: 5 }, () => [3, destination]));
    const approach = sim.net.edgeMap.get(sim.net.key(3, 0));
    while (sim.cars.length < people.length && sim.time < GREEN) sim.step(0.1);
    assert.equal(sim.cars.length, people.length);
    const queue = sim.cars.map((car, i) => {
      assert.equal(car.edge, approach.id);
      car.lane = turn === '左转' ? 0 : lanes - 1;
      car.laneChange = null;
      car.nextLaneChangeAt = sim.time + 100;
      car.s = approach.length - 4.1 - i * (CAR_LENGTH + IDM_S0);
      car.v = 0;
      return car.id;
    });
    // 右转不必等绿灯，从排好队起就应连续放行；左转仍须等到对应绿灯。
    let baseline = sim.time;
    if (turn !== '右转') {
      while (sim.signalPhase(0) !== 2 && sim.time < GREEN + ALL_RED + 1) {
        sim.step(0.1);
        assert.ok(sim.cars.every(car => !car.cross && car.s < approach.length));
      }
      assert.equal(sim.signalPhase(0), 2);
      baseline = sim.time;
    }
    const { entered, sameJunctionFrames } = runCrossing(sim, people);
    assert.deepEqual([...entered.keys()], queue);
    const offsets = [...entered.values()].map(t => t - baseline);
    assert.ok(sameJunctionFrames > 0, '后车不应等前车驶离整个路口');
    const firstWindow = offsets.filter(t => t < GREEN);
    assert.ok(firstWindow.length >= firstGreenCount,
      `首轮 ${GREEN}s 至少应放行 ${firstGreenCount} 辆${turn}车：${offsets.map(t => t.toFixed(1))}`);
    for (let i = 1; i < firstWindow.length; i++) {
      assert.ok(firstWindow[i] - firstWindow[i - 1] < 7, '同一轮放行不应长时间空放');
    }
  });
}

test('读档恢复同一弯道上的车队，并拒绝车距不足的存档', () => {
  const definition = makeCrossroads(true);
  for (const road of definition.roads) road.lanes = 1;
  const sim = makeSim(1, definition);
  stageCrossing(sim, [[3, 2], [3, 2]]);
  for (const person of sim.people) {
    person.morningDepart = Math.min(person.morningDepart, 200);
    person.eveningBase = 300;
  }
  while (sim.cars.filter(car => car.cross).length < 2 && sim.time < 85) sim.step(0.1);
  assert.equal(sim.cars.length, 2);
  assert.ok(sim.cars[0].cross && sim.cars[0].cross.conn === sim.cars[1].cross?.conn);
  const snapshot = sim.createSnapshot();
  const restored = createSimulation({ network: sim.net, snapshot });
  assert.deepEqual(restored.createSnapshot(), snapshot);
  for (let i = 0; i < 250; i++) {
    sim.step(0.1);
    restored.step(0.1);
  }
  assert.deepEqual(restored.createSnapshot(), sim.createSnapshot());

  const [front, back] = snapshot.cars;
  back.s = front.s;
  back.cross.d = front.cross.d;
  assert.throws(() => createSimulation({ network: sim.net, snapshot }), /仿真状态无效/);
});

test('出口回堵：绿灯仍在停止线外等候，出口腾开后恢复放行', () => {
  const definition = makeCrossroads(true);
  for (const road of definition.roads) road.lanes = 1;
  const sim = makeSim(1, definition);
  const [driver, blocker] = stageCrossing(sim, [[3, 4], [0, 4]]);
  blocker.morningDepart = GREEN + ALL_RED - 2;
  while (sim.cars.length < 2 && sim.time < GREEN + ALL_RED) sim.step(0.1);
  const waiting = sim.cars.find(car => car.personId === driver.id);
  const stopped = sim.cars.find(car => car.personId === blocker.id);
  assert.ok(waiting && stopped);
  const edge = sim.net.edges[waiting.edge];
  waiting.s = edge.length - 4.1;
  waiting.v = 0;
  // 模拟出口持续排队：前车车尾已出路口，但后方空位不到一个车长。
  for (let i = 0; i < 50; i++) {
    stopped.s = stopped.length + stopped.length * 0.8;
    stopped.v = 0;
    sim.step(0.1);
    assert.equal(waiting.cross, null);
    assert.ok(waiting.s < edge.length);
  }
  assert.equal(sim.signalPhase(0), 2);
  while (!waiting.cross && sim.time < 2 * GREEN + ALL_RED) sim.step(0.1);
  assert.ok(waiting.cross, '出口恢复后应在本轮绿灯继续放行');
});

test('四臂路口连接线：相对直行/相对右转不冲突，正交直行冲突且矩阵对称', () => {
  const sim = makeSim(1, makeCrossroads());
  const { net } = sim;
  const conn = (from, to, fromLane = 0, toLane = 0) =>
    crossConnector(net, from, to, fromLane, toLane);
  const cases = [
    ['相对方向直行', conn(1, 2), conn(2, 1), false],
    ['相对方向右转', conn(1, 3), conn(2, 4), false],
    ['正交直行', conn(1, 2), conn(3, 4), true],
    ['同向不同车道直行', conn(1, 2, 0, 0), conn(1, 2, 1, 1), false]
  ];

  for (const [name, a, b, expected] of cases) {
    assert.equal(net.connectorsConflict(a, b), expected, `${name}：冲突判定不符合车身扫掠几何`);
    assert.equal(net.connectorsConflict(b, a), expected, `${name}：冲突矩阵必须对称`);
  }
});

test('无信号四臂路口：相对直行与相对右转可以同帧进入同一路口', () => {
  for (const [name, movements] of [
    ['相对直行', [[1, 2], [2, 1]]],
    ['相对右转', [[1, 3], [2, 4]]]
  ]) {
    const sim = makeUnsignalizedSim(1, makeCrossroads());
    const people = stageCrossing(sim, movements);
    const { sameJunctionFrames } = runCrossing(sim, people);
    assert.ok(sameJunctionFrames > 0,
      `${name}：两车车身互不冲突，应能同帧进入中心路口`);
  }
});

test('信号按两个完整绿灯和两次全红的时长循环', () => {
  const sim = makeSim(1, makeCrossroads(true));
  let elapsed = 0;
  for (const [phase, duration] of [GREEN, ALL_RED, GREEN, ALL_RED].entries()) {
    assert.equal(sim.signalPhase(0), phase);
    sim.step(duration - 0.125);
    assert.equal(sim.signalPhase(0), phase);
    sim.step(0.125);
    assert.equal(sim.signalPhase(0), (phase + 1) % 4);
    elapsed += duration;
  }
  assert.equal(elapsed, SIGNAL_CYCLE);
  assert.equal(sim.signalPhase(0), 0, '完整周期后回到第一相位');
});

test('信号可从路网偏移初始化到周期内任意相位', () => {
  const sim = makeSim(1, makeCrossroads(true));
  // 45s = 35s 绿 + 3s 全红 + 7s 第二相位绿灯
  sim.net.nodes[0].signalOffset = SIGNAL_CYCLE + GREEN + ALL_RED + 7;
  sim.reset();
  assert.equal(sim.signalPhase(0), 2);
  sim.step(GREEN - 7 - 0.05);
  assert.equal(sim.signalPhase(0), 2);
  sim.step(0.1);
  assert.equal(sim.signalPhase(0), 3);
  sim.step(ALL_RED);
  assert.equal(sim.signalPhase(0), 0);
});

test('信号四臂路口：相对直行只在对应绿灯时进入，且可并行', () => {
  const sim = makeSim(1, makeCrossroads(true));
  const people = stageCrossing(sim, [[3, 4], [4, 3]]);
  assert.ok(runCrossing(sim, people).sameJunctionFrames > 0);
});

test('正交直行在先行车驶过冲突区后可交叠通行，不必等它离开整个路口', () => {
  const sim = makeUnsignalizedSim(1, makeCrossroads());
  const people = stageCrossing(sim, [[1, 2], [3, 4]]);
  assert.ok(runCrossing(sim, people).sameJunctionFrames > 0);
});

test('共用同一出口车道的转向不能提前放行', () => {
  const definition = makeCrossroads();
  // 单车道出口才能保证左转和右转落到同一条连接线，单独检验共用出口的净空。
  for (const road of definition.roads) road.lanes = 1;
  const sim = makeUnsignalizedSim(1, definition);
  const left = crossConnector(sim.net, 2, 3, 0, 0);
  const right = crossConnector(sim.net, 1, 3, 0, 0);
  assert.equal(sim.net.connectorClearance(left, right), left.len + CAR_LENGTH);
  const people = stageCrossing(sim, [[1, 3], [2, 3]]);
  assert.equal(runCrossing(sim, people).sameJunctionFrames, 0);
});

test('信号路口：右转在红灯可驶入，左转保持灯控', () => {
  const sim = makeSim(1, makeCrossroads(true));
  const [right, left] = stageCrossing(sim, [[3, 2], [4, 2]]);
  sim.step(0.1);
  for (const car of sim.cars) car.s = sim.net.edges[car.edge].length - 8;
  const { entries } = runCrossing(sim, [right, left]);
  assert.equal(entries.get(right.id).phase, 0, '东西向红灯不应拦住无冲突的右转');
  assert.equal(entries.get(left.id).phase, 2);
});

test('信号路口：红灯右转让行共用出口的绿灯直行', () => {
  const sim = makeSim(1, makeCrossroads(true));
  const [right, straight] = stageCrossing(sim, [[3, 2], [1, 2]]);
  // 右转车领先，绿灯直行车仍在接近，但已在冲突时间窗内。
  sim.step(0.1);
  for (const car of sim.cars) {
    car.s = sim.net.edges[car.edge].length - (car.personId === right.id ? 6 : 16);
  }
  const { entries, sameJunctionFrames } = runCrossing(sim, [right, straight]);
  assert.equal(entries.get(straight.id).phase, 0);
  assert.ok(entries.get(straight.id).time < entries.get(right.id).time);
  assert.equal(sameJunctionFrames, 0);
});

test('多车道路口：内侧左转、外侧右转，直行车辆保留进口车道', () => {
  for (const [destination, startLane, expected] of [[4, 1, 0], [3, 0, 1], [2, 0, 0], [2, 1, 1]]) {
    const sim = makeUnsignalizedSim(1, makeCrossroads());
    const [driver] = stageCrossing(sim, [[1, destination]]);
    sim.step(0.1);
    const car = sim.cars[0];
    car.lane = startLane;
    car.s = sim.net.edges[car.edge].length - 4.1;
    car.v = 0;
    const { entries } = runCrossing(sim, [driver]);
    assert.equal(entries.get(driver.id).fromLane, expected);
    assert.equal(entries.get(driver.id).toLane, expected);
    if (startLane !== expected) assert.ok(sim.drivingStats.laneChanges > 0);
  }
});

test('三臂信号路口：东西红灯时右转可进入，左转必须等对应绿灯', () => {
  const sim = makeSim(1, makeTee());
  assert.equal(sim.net.nodes[0].degree, 3);
  assert.equal(sim.net.nodes[0].signalized, true);
  const [right, left] = stageCrossing(sim, [[3, 1], [3, 2]]);
  sim.step(0.1);
  for (const car of sim.cars) car.s = sim.net.edges[car.edge].length - 8;
  const { entries } = runCrossing(sim, [right, left]);
  assert.equal(entries.get(right.id).phase, 0, '南北绿灯时东西向红灯不应拦住右转');
  assert.equal(entries.get(left.id).phase, 2, '左转必须等到东西向绿灯');
});

test('两臂无信号路口不设信号灯，也不会触发路口停车等待', () => {
  const definition = makeStraightCorridor();
  for (const node of definition.nodes) node.x /= 2;
  const sim = makeSim(1, definition);
  assert.equal(sim.net.nodes[1].degree, 2);
  assert.equal(sim.net.nodes[1].signalized, false);
  const [driver] = isolateDepartures(sim, 1);
  runCrossing(sim, [driver]);
});
