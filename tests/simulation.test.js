import test from 'node:test';
import assert from 'node:assert/strict';

import { POPULATION, METRO_CAPACITY, DAY_LENGTH, MAX_CAR_LEG_TIME } from '../src/simulation/constants.js';
import { createDefaultNetworkDefinition } from '../src/simulation/network.js';
import { buildEditedNetwork } from '../src/simulation/network-editor.js';
import { createRouter } from '../src/simulation/routing.js';
import { createSimulation } from '../src/simulation/simulation.js';
import { mulberry32 } from '../src/simulation/utils.js';
import { createPathLayer } from '../src/render/paths.js';

function makeSim(seed = 1, definition) {
  const network = definition && buildEditedNetwork(definition);
  const sim = createSimulation({ network, random: mulberry32(seed) });
  sim.reset();
  return sim;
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

function isolateDepartures(sim, count) {
  for (const [index, person] of sim.people.entries()) {
    person.morningDepart = index < count ? 0.1 : Infinity;
    person.eveningBase = Infinity;
  }
  return sim.people.slice(0, count);
}

test('人口固定 100 人，出发前不分配交通方式', () => {
  const sim = makeSim();
  assert.equal(sim.people.length, POPULATION);
  assert.ok(sim.people.every(p => p.mode === null));
  assert.equal(sim.trains.length, 4);
});

test('同一通勤者早晨见到道路拥堵改乘地铁，傍晚道路畅通再驾车', () => {
  const sim = makeSim(1, makeCorridor());
  const [driver, commuter] = isolateDepartures(sim, 2);
  commuter.eveningBase = 150;
  const { home, work } = commuter;
  const layer = createPathLayer(sim);
  const metro = sim.metroPlanner.plan(home, work);
  const free = sim.router.findRoute(home, work, 'congestion');
  const loadedRouter = createRouter(sim.net, mulberry32(1), id => id === free.edges[0].id ? [{ v: 6 }] : []);
  const loaded = loadedRouter.findRoute(home, work, 'congestion');
  assert.deepEqual(loaded.nodes, free.nodes);
  assert.equal(loaded.freeFlow, free.freeFlow);
  assert.ok(free.seconds < metro.seconds && metro.seconds < loaded.seconds);
  assert.deepEqual(layer.build(commuter), []);

  sim.step(0.1);
  assert.equal(driver.mode, 'car');
  assert.equal(commuter.leg, 'morning');
  assert.equal(commuter.mode, 'metro');
  assert.ok(layer.build(commuter).some(leg => leg.kind === 'metro'));
  while (commuter.state !== 'at_work' && sim.time < 149) {
    assert.equal(commuter.mode, 'metro');
    sim.step(0.1);
  }
  assert.equal(commuter.state, 'at_work');
  assert.equal(commuter.mode, 'metro');
  assert.deepEqual(layer.build(commuter), []);

  while (commuter.state === 'at_work' && sim.time < 151) sim.step(0.1);
  assert.equal(commuter.state, 'driving');
  assert.equal(commuter.leg, 'evening');
  assert.equal(commuter.mode, 'car');
  assert.deepEqual(layer.build(commuter).map(leg => leg.kind), ['drive']);
  const deadline = commuter.departTime + MAX_CAR_LEG_TIME + 1;
  while (commuter.state !== 'done' && sim.time < deadline) sim.step(0.1);
  assert.equal(commuter.state, 'done');
  assert.equal(commuter.mode, 'car');
});

test('默认规划给出更短的直接步行时，仍在可用的驾车与地铁间比较', () => {
  const definition = makeCorridor();
  definition.nodes[1].x = 100;
  definition.roads[0].speed = 10 / 3.6;
  const sim = makeSim(1, definition);
  const [commuter] = isolateDepartures(sim, 1);
  const { home, work } = commuter;
  const direct = sim.metroPlanner.plan(home, work);
  const rail = sim.metroPlanner.plan(home, work, { requireRide: true });
  const car = sim.router.findRoute(home, work, 'congestion');
  assert.deepEqual(direct.rides, []);
  assert.equal(rail.rides.length, 1);
  assert.ok(direct.seconds < rail.seconds && rail.seconds < car.seconds);

  sim.step(0.1);
  assert.equal(commuter.mode, 'metro');
  assert.equal(commuter.state, 'walking_to_station');
});

test('无地铁时优先驾车，入口占用导致等待时不提前冻结交通方式', () => {
  const sim = makeSim(1, makeCorridor({ metro: false }));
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

  while (waiting.state === 'home' && sim.time < 20) sim.step(0.1);
  assert.equal(waiting.state, 'driving');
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
  const sim = makeSim(1, definition);
  const [walker] = isolateDepartures(sim, 1);
  walker.eveningBase = 100;
  assert.equal(sim.router.findRoute(walker.home, walker.work, 'free'), null);
  assert.equal(sim.router.findRoute(walker.work, walker.home, 'free'), null);
  assert.deepEqual(sim.metroPlanner.plan(walker.home, walker.work).rides, []);

  sim.step(0.1);
  assert.equal(walker.state, 'walking_to_dest');
  assert.equal(walker.mode, 'walk');
  assert.deepEqual(createPathLayer(sim).build(walker).map(leg => leg.kind), ['walk']);
  while (walker.state !== 'done' && sim.time < 200) sim.step(0.1);
  assert.equal(walker.state, 'done');
  assert.equal(walker.mode, 'walk');
  assert.equal(sim.counts.walkLegs, 2);
  assert.equal(sim.counts.carLegs, 0);
  assert.equal(sim.counts.metroLegs, 0);
});

test('路网几何：5×6 方格 + 3 个快速路互通', () => {
  const sim = makeSim();
  assert.equal(sim.net.nodes.length, 5 * 6 + 3);
  assert.equal(sim.net.stationNodes.length, 3);
  assert.ok(sim.net.edges.length > 0);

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

test('步行路径只经过可步行路段，且从街角接入而不经过路口中心', () => {
  const sim = makeSim();
  const walk = sim.net.walk;

  for (const p of sim.people) {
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
    people: sim.people.map(p => [p.id, p.state, p.mode, Math.round(p.x * 1e6), Math.round(p.y * 1e6)]),
    trains: sim.trains.map(t => [t.id, Math.round(t.pos * 1e6), t.load.length])
  });

  const a = makeSim(2024);
  const b = makeSim(2024);
  for (let i = 0; i < 3000; i++) {
    a.step(0.1);
    b.step(0.1);
  }
  assert.equal(digest(a), digest(b));
});

test('存读档保留编辑路网、在途状态、站台队列顺序和随机流，可精确续跑至次日', () => {
  const definition = createDefaultNetworkDefinition();
  definition.stations[0].name = '改建站';
  const sim = makeSim(2024, definition);
  while (sim.time < 180) {
    sim.step(0.1);
    if (sim.cars.some(c => c.cross) && sim.stationQueues.some(q => q.length > 1)
      && sim.trains.some(t => t.load.length) && sim.people.some(p => p.state === 'walking_to_station')) break;
  }
  assert.ok(sim.time < 180, '快照应同时覆盖驾车过路口、步行、等车和乘车');
  sim.speed = 3;
  sim.paused = true;
  sim.selectPerson(sim.stationQueues.find(q => q.length > 1)[0]);
  const archive = JSON.parse(JSON.stringify({ definition, snapshot: sim.createSnapshot() }));
  const restored = createSimulation({ network: buildEditedNetwork(archive.definition), snapshot: archive.snapshot });
  assert.equal(restored.net.metro.stations[0].name, '改建站');
  assert.deepEqual(restored.createSnapshot(), archive.snapshot);
  assert.equal(restored.selectedPerson, restored.findPerson(sim.selectedPerson.id));
  for (const queue of restored.stationQueues) {
    for (const person of queue) assert.equal(person, restored.findPerson(person.id));
  }
  for (const car of restored.cars.filter(c => c.cross)) {
    const { fromEdgeId, toEdgeId, nodeId, conn } = car.cross;
    assert.equal(conn, restored.net.getConnector(fromEdgeId, toEdgeId));
    assert.equal(restored.nodeBusy[nodeId], car.id);
  }
  assert.notEqual(restored.selectedPerson, archive.snapshot.people[restored.selectedPerson.id - 1]);
  sim.paused = restored.paused = false;
  for (let i = 0; i < 7500; i++) {
    sim.step(0.1);
    restored.step(0.1);
    if (i % 250 === 0) assert.deepEqual(restored.createSnapshot(), sim.createSnapshot());
  }
  assert.ok(restored.dayIndex > archive.snapshot.dayIndex);
  assert.deepEqual(restored.createSnapshot(), sim.createSnapshot());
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

test('驾车 ETA 随在途进度更新，真实到达产生样本，超时不产生样本', () => {
  const definition = makeCorridor({ metro: false });
  const sim = makeSim(1, definition);
  const [driver, timedOut] = isolateDepartures(sim, 2);
  timedOut.morningDepart = 100;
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
  while (driver.state === 'driving' && sim.time < 60) sim.step(0.1);
  assert.equal(driver.state, 'at_work');
  assert.deepEqual(sim.drivingOutcomes, { carArrivals: 1, carTimeouts: 0 });
  const beforeTimeout = sim.createSnapshot().navigation.recent;
  assert.ok(beforeTimeout[expected.edges[0].id]?.delay > 0);

  timedOut.morningDepart = sim.time;
  sim.step(0.1);
  assert.equal(timedOut.state, 'driving');
  sim.cars[0].stuckTime = 121;
  sim.step(0.1);
  assert.deepEqual(sim.drivingOutcomes, { carArrivals: 1, carTimeouts: 1 });
  assert.deepEqual(sim.createSnapshot().navigation.recent, beforeTimeout);
  assert.equal(sim.counts.carLegs, 2);
});

test('旧存档无导航历史时从空样本继续，拒绝无效的导航历史', () => {
  const sim = makeSim(2024);
  while (!sim.cars.some(c => c.cross) && sim.time < 180) sim.step(0.1);
  assert.ok(sim.cars.some(c => c.cross));
  const snapshot = sim.createSnapshot();
  const invalid = structuredClone(snapshot);
  invalid.navigation.traffic.queues[0] = -1;
  assert.throws(() => createSimulation({ snapshot: invalid }), /导航状态无效/);

  delete snapshot.navigation;
  delete snapshot.drivingOutcomes;
  for (const car of snapshot.cars) {
    delete car.edgeEnteredAt;
    delete car.edgeEntryS;
  }
  const restored = createSimulation({ snapshot });
  assert.ok(restored.createSnapshot().navigation.recent.every(s => s === null));
  assert.ok(restored.cars.every(c => Number.isFinite(restored.estimateDriveRemaining(c))));
  restored.step(0.1);
  assert.deepEqual(restored.drivingOutcomes, { carArrivals: 0, carTimeouts: 0 });
});

test('运行一天：地铁不超载，所有人完成往返，位置有效', () => {
  const sim = makeSim(7);
  const steps = Math.floor((DAY_LENGTH - 1) / 0.1);

  for (let i = 0; i < steps; i++) {
    sim.step(0.1);
    for (const t of sim.trains) {
      assert.ok(t.load.length <= METRO_CAPACITY, `列车 ${t.id} 载客 ${t.load.length} 超过容量`);
    }
  }

  assert.equal(sim.dayIndex, 1);
  assert.equal(sim.counts.morningDone, POPULATION);
  assert.equal(sim.counts.eveningDone, POPULATION);
  const { carLegs, metroLegs, walkLegs } = sim.counts;
  assert.equal(carLegs + metroLegs + walkLegs, 2 * POPULATION);
  assert.ok(carLegs > 0 && metroLegs > 0);
  assert.equal(walkLegs, 0, '默认路网有驾车或地铁可用，无需步行兜底');

  for (const p of sim.people) {
    assert.equal(p.state, 'done');
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), `P${p.id} 坐标无效`);
  }
  assert.equal(sim.cars.length, 0, '一天结束后路上不应还有车');
});

test('跨日：600 秒后进入第 2 天并重置人口状态', () => {
  const sim = makeSim(3);
  for (let i = 0; i < 6001; i++) sim.step(0.1);

  assert.equal(sim.dayIndex, 2);
  assert.equal(sim.counts.morningDone, 0);
  assert.equal(sim.counts.eveningDone, 0);
  assert.equal(sim.people.every(p => p.state === 'home' && p.mode === null), true);
});
