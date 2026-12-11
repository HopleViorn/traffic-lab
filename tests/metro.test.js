import test from 'node:test';
import assert from 'node:assert/strict';

import { DAY_LENGTH, METRO_CAPACITY, METRO_DWELL, M_PER_PX, WALK_SPEED } from '../src/simulation/constants.js';
import { clockAt, clockText } from '../src/ui/format.js';
import { metroProgress, metroRunningSeconds, METRO_TRANSFER_TIME, STATION_OFFSET } from '../src/simulation/metro.js';
import { buildEditedNetwork, createNetworkEditor } from '../src/simulation/network-editor.js';
import { createSimulation } from '../src/simulation/simulation.js';
import { createPlaybackClock, mulberry32 } from '../src/simulation/utils.js';
import { createPathLayer } from '../src/render/paths.js';
import { metroTrackGeometry } from '../src/render/editor-overlay.js';

function corridor() {
  return {
    nodes: [{ id: 20, x: 100, y: 100 }, { id: 25, x: 500, y: 100 }, { id: 30, x: 900, y: 290 }],
    roads: [
      { id: 31, from: 20, to: 25, roadClass: 'local', speed: 25 / 3.6, lanes: 1, walkable: true },
      { id: 32, from: 25, to: 30, roadClass: 'local', speed: 25 / 3.6, lanes: 1, walkable: true }
    ],
    stations: [{ id: 10, nodeId: 20, name: '西站' }, { id: 99, nodeId: 25, name: '换乘站' }, { id: 7, nodeId: 30, name: '东站' }],
    lines: [
      { id: 8, stationIds: [10, 99], trainCount: 4, name: '西线', color: '#38bdf8' },
      { id: 3, stationIds: [99, 7], trainCount: 4, name: '东线', color: '#c084fc' }
    ],
    homeColumns: [[20]], workColumns: [[30]], parkingSeconds: 400
  };
}

function simulate(definition) {
  const sim = createSimulation({ network: buildEditedNetwork(definition), random: mulberry32(2) });
  sim.reset();
  return sim;
}

function scheduleTestRoundTrip(rider) {
  rider.morningDepart = 0.1;
  rider.eveningBase = 400;
}

test('播放倍率、墙钟帧率和界面时钟共用仿真秒', () => {
  const elapsed = (frames, dt, speed) => {
    const playback = createPlaybackClock();
    let steps = 0;
    for (let i = 0; i < frames; i++) playback.advance(dt, speed, step => {
      assert.equal(step, 0.1);
      steps++;
    });
    return steps * 0.1;
  };
  assert.equal(elapsed(30 * 120, 1 / 30, 1), 120);
  assert.equal(elapsed(60 * 120, 1 / 60, 1), 120);
  assert.equal(clockText(elapsed(30 * 45, 1 / 30, 120), 0), '07:30');
  assert.equal(clockAt(DAY_LENGTH, 0), '06:00');
  assert.equal(clockAt(DAY_LENGTH - 60, DAY_LENGTH), '05:59');
});

test('加速、巡航、制动与列车到站时刻共用米制模型', () => {
  assert.equal(metroRunningSeconds(100), 20);
  assert.equal(metroProgress(100, 10), 50);
  assert.equal(metroRunningSeconds(600), 50);
  assert.equal(metroProgress(600, 5), 12.5);
  assert.equal(metroProgress(600, 45), 587.5);
  const sim = simulate(corridor());
  const [train] = sim.trains;
  const line = sim.net.metro.lineById.get(train.lineId);
  const run = metroRunningSeconds(line.length);
  assert.equal(line.headway, 2 * (run + METRO_DWELL) / line.trainCount);
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-7, `${a} != ${b}`);
  sim.step(5);
  close(train.pos, 12.5);
  sim.step(run - 5);
  assert.equal(train.state, 'dwelling');
  close(train.pos, line.length);
  assert.equal(train.dwell, METRO_DWELL);
  sim.step(METRO_DWELL + 5);
  assert.equal(train.dir, -1);
  close(train.pos, line.length - 12.5);
});

test('步行比驾车加停车及乘地铁更快时，通勤者选择步行', () => {
  const doc = corridor();
  doc.workColumns = [[25]];
  doc.nodes[1].x = 145;
  doc.lines[0].trainCount = 1;
  const sim = simulate(doc);
  const [rider] = sim.people;
  scheduleTestRoundTrip(rider);
  const walk = sim.net.walk.pathBetweenNodes(rider.home, rider.work);
  const rail = sim.metroPlanner.plan(rider.home, rider.work, { requireRide: true });
  assert.ok(walk.seconds < rail.seconds);
  assert.ok(walk.seconds < sim.planDrive(rider.home, rider.work).seconds + doc.parkingSeconds);
  sim.step(0.1);
  assert.equal(rider.mode, 'walk');
  assert.equal(rider.state, 'walking_to_dest');
});

test('换色同步到草稿轨道和应用后的路网，并支持撤销与重做', () => {
  const doc = corridor();
  const editor = createNetworkEditor(doc);
  editor.updateLine(8, { color: '#f97316' });
  const changed = editor.draft;
  const { segments } = metroTrackGeometry(changed.nodes, changed.stations, changed.lines);
  assert.ok(segments.some(({ line }) => line.id === 8 && line.color === '#f97316'));
  assert.equal(doc.lines[0].color, '#38bdf8');
  editor.undo();
  assert.equal(editor.draft.lines[0].color, '#38bdf8');
  editor.redo();
  const reloaded = buildEditedNetwork(JSON.parse(JSON.stringify(editor.draft)));
  assert.equal(reloaded.metro.lineById.get(8).color, '#f97316');
});

test('连续新增线路自动避开现有颜色，包括大写颜色和预设用尽的情况', () => {
  const doc = corridor();
  doc.lines[0].color = '#34D399';
  const editor = createNetworkEditor(doc);
  for (let i = 0; i < 30; i++) editor.addLine();
  const colors = editor.draft.lines.map(line => line.color.toLowerCase());
  assert.equal(new Set(colors).size, colors.length);
  assert.ok(colors.every(color => /^#[0-9a-f]{6}$/.test(color)));
  const newest = colors.at(-1);
  editor.undo();
  assert.equal(editor.draft.lines.length, colors.length - 1);
  editor.redo();
  assert.equal(editor.draft.lines.at(-1).color, newest);
});

test('多条线路按轨道累计距离插值，换乘方案在两个方向经过同一共享站', () => {
  const sim = simulate(corridor());
  const { metro } = sim.net;
  const [home] = sim.net.homeColumns.flat();
  const [work] = sim.net.workColumns.flat();
  const rideIds = (plan) => plan.rides.map(({ lineId, from, to }) => [lineId, from, to]);
  assert.deepEqual(metro.stationById.get(99).lineIds, [8, 3]);
  assert.deepEqual(rideIds(sim.metroPlanner.plan(home, work)), [[8, 10, 99], [3, 99, 7]]);
  assert.deepEqual(rideIds(sim.metroPlanner.plan(work, home)), [[3, 7, 99], [8, 99, 10]]);
  const east = metro.lineById.get(3);
  assert.equal(east.length, Math.hypot(400, 190) * M_PER_PX);
  assert.deepEqual(metro.pointAt(3, east.length / 2), { x: 700, y: 235, angle: Math.atan2(190, 400) });
  assert.equal(sim.trains.length, 8);
});

test('地铁总估时包含接驳、乘车、换乘及每条线路的候车时间', () => {
  const planFor = (doc) => {
    const sim = simulate(doc);
    const [home] = sim.net.homeColumns.flat();
    const [work] = sim.net.workColumns.flat();
    return sim.metroPlanner.plan(home, work);
  };
  const doc = corridor();
  const plan = planFor(doc);
  assert.deepEqual(plan.rides.map(r => r.lineId), [8, 3]);
  const stationWalk = plan.accessSeconds + plan.egressSeconds;
  assert.deepEqual(plan.accessPath.at(-1), { x: plan.accessExit.x, y: plan.accessExit.y });
  assert.deepEqual(plan.egressPath[0], { x: plan.egressExit.x, y: plan.egressExit.y });
  const riding = plan.rides.map(ride => metroRunningSeconds(ride.distance));
  const waiting = riding.map((seconds, index) => (seconds + METRO_DWELL) / doc.lines[index].trainCount);
  const expected = stationWalk + riding[0] + riding[1] + waiting[0] + waiting[1] + METRO_TRANSFER_TIME;
  assert.ok(Math.abs(plan.seconds - expected) < 1e-8);

  for (const line of doc.lines) {
    line.trainCount = 2;
    const lessFrequent = planFor(doc);
    assert.deepEqual(lessFrequent.rides, plan.rides);
    assert.ok(lessFrequent.seconds > plan.seconds, `线路 ${line.id} 减少列车应增加候车时间`);
    line.trainCount = 4;
  }
});

test('同一列车的中途停站计入乘车估时', () => {
  const doc = corridor();
  doc.nodes[1].y = 195; // 让中间站落在直达线路上，乘车距离不变。
  doc.lines = [{ ...doc.lines[0], stationIds: [10, 7] }];
  const planFor = () => simulate(doc).metroPlanner.plan(0, 2);
  const express = planFor();
  doc.lines[0].stationIds = [10, 99, 7];
  const stopping = planFor();
  assert.equal(stopping.rides.length, 1);
  assert.ok(Math.abs(stopping.rides[0].distance - express.rides[0].distance) < 1e-8);
  assert.ok(stopping.seconds >= express.seconds + METRO_DWELL - 1e-8);
});

test('换乘者在共享车站等待正确线路并完成往返，列车不超载', () => {
  const sim = simulate(corridor());
  const [rider] = sim.people;
  scheduleTestRoundTrip(rider);
  const boardings = [];
  let firstTransferAt;
  let secondBoardingAt;
  for (let i = 0; i < 1200 / 0.1 && rider.state !== 'done'; i++) {
    sim.step(0.1);
    if (rider.state === 'waiting' && rider.originStation === 99 && rider.leg === 'morning') {
      firstTransferAt ??= rider.waitStart;
      assert.ok(sim.stationQueues[sim.net.metro.stationById.get(99).index].includes(rider));
    }
    if (rider.state === 'on_train') {
      const train = sim.trains.find(t => t.id === rider.trainId);
      const line = sim.net.metro.lineById.get(train.lineId);
      const ride = rider.metroPlan.rides[rider.metroRideIndex];
      assert.equal(line.id, ride.lineId);
      const trip = `${rider.leg}:${line.id}`;
      if (boardings.at(-1) !== trip) boardings.push(trip);
      if (rider.leg === 'morning' && line.id === 3) secondBoardingAt ??= sim.time;
    }
    assert.ok(sim.trains.every(t => t.load.length <= METRO_CAPACITY));
  }
  assert.ok(secondBoardingAt >= firstTransferAt + METRO_TRANSFER_TIME);
  assert.deepEqual(boardings, ['morning:8', 'morning:3', 'evening:3', 'evening:8']);
  assert.equal(rider.state, 'done');
});

test('地铁规划器默认仍返回直接步行估时，但步行不可达时返回空计划', () => {
  const doc = corridor();
  doc.lines = [];
  const sim = simulate(doc);
  const [home] = sim.net.homeColumns.flat();
  const [work] = sim.net.workColumns.flat();
  const plan = sim.metroPlanner.plan(home, work);
  assert.deepEqual(plan.rides, []);
  const { points } = sim.net.walk.pathBetweenNodes(home, work);
  assert.deepEqual(plan.accessPath, points);
  const meters = points.slice(1).reduce((sum, point, i) => (
    sum + Math.hypot(point.x - points[i].x, point.y - points[i].y) * M_PER_PX
  ), 0);
  assert.ok(Math.abs(plan.seconds - meters / WALK_SPEED) < 1e-8);
  assert.equal(sim.trains.length, 0);

  doc.roads = doc.roads.map(r => ({ ...r, walkable: false }));
  assert.equal(simulate(doc).metroPlanner.plan(home, work), null);
});

test('轨道几何相交但没有共享站时不会生成换乘', () => {
  const doc = corridor();
  doc.nodes.push({ id: 40, x: 300, y: -100 }, { id: 50, x: 300, y: 300 });
  doc.stations.push({ id: 54, nodeId: 40, name: '北站' }, { id: 58, nodeId: 50, name: '南站' });
  doc.lines[1].stationIds = [54, 58];
  const sim = simulate(doc);
  const [home] = sim.net.homeColumns.flat();
  const [work] = sim.net.workColumns.flat();
  assert.ok(sim.net.metro.stations.every(s => s.lineIds.length <= 1));
  assert.ok(sim.metroPlanner.plan(home, work).rides.every(r => r.lineId === 8));
});

test('调整有序车站、列车与锚点可撤销，导航保留两次乘车段', () => {
  const editor = createNetworkEditor(corridor());
  const station = editor.draft.stations[0];
  editor.updateStation(station.id, { name: '新西站' });
  editor.updateLine(8, { stationIds: [99, 10], trainCount: 3 });
  editor.updateNode(25, { home: true, signalized: true });
  assert.ok(editor.draft.homeColumns.flat().includes(25));
  editor.undo();
  const sim = simulate(editor.draft);
  assert.equal(sim.net.metro.stationById.get(10).name, '新西站');
  assert.deepEqual(sim.net.metro.lineById.get(8).stationIds, [99, 10]);
  assert.equal(sim.trains.length, 7);
  const layer = createPathLayer(sim);
  const [rider] = sim.people;
  assert.deepEqual(layer.build(rider), []);
  scheduleTestRoundTrip(rider);
  while (rider.state === 'home' && sim.time < 20) sim.step(0.1);
  assert.equal(rider.mode, 'metro');
  const paths = layer.build(rider).filter(leg => leg.kind === 'metro');
  assert.equal(paths.length, 2);
  assert.ok(paths.every(leg => leg.pts.length >= 2 && leg.meters > 0));
});

test('编辑器轨道几何复用：共享区段按线路偏移，反向与缺失站点不影响位置', () => {
  const nodes = [
    { id: 1, x: 0, y: 0 },
    { id: 2, x: 100, y: 0 },
    { id: 3, x: 200, y: 0 }
  ];
  const stations = [
    { id: 10, nodeId: 1 },
    { id: 20, nodeId: 2 },
    { id: 30, nodeId: 3 }
  ];
  const west = { id: 0, stationIds: [10, 20] };
  const east = { id: 1, stationIds: [20, 10] };
  const through = { id: 2, stationIds: [10, 20, 30] };
  const { points, segments } = metroTrackGeometry(nodes, stations, [west, east, through], 1);

  assert.equal(points.get(10).y, STATION_OFFSET);
  assert.equal(segments.filter(s => s.line === through).length, 2);
  const shared = segments
    .filter(s => Math.min(s.a.x, s.b.x) === 0 && Math.max(s.a.x, s.b.x) === 100)
    .map(s => s.a.y)
    .sort((a, b) => a - b);
  assert.deepEqual(shared, [STATION_OFFSET - 4, STATION_OFFSET, STATION_OFFSET + 4]);
  const solo = segments.find(s => s.line === through && Math.min(s.a.x, s.b.x) === 100);
  assert.equal(solo.a.y, STATION_OFFSET);

  const missing = metroTrackGeometry(nodes, stations, [{ id: 3, stationIds: [10, 999] }], 1);
  assert.equal(missing.segments.length, 0);
  assert.equal(metroTrackGeometry(nodes, stations, [{ id: 4, stationIds: [] }], 1).segments.length, 0);
});

test('地铁导航按站序绘制曲线，不从终点折返到中途站', () => {
  const doc = corridor();
  doc.lines = [{ ...doc.lines[0], stationIds: [10, 99, 7], controls: { '10:99': { x: 300, y: 20 } } }];
  const sim = simulate(doc);
  const layer = createPathLayer(sim);
  for (const [from, to] of [[10, 7], [7, 10]]) {
    const passenger = { state: 'waiting', metroRideIndex: 0, metroPlan: { rides: [{ lineId: 8, from, to }] } };
    const [leg] = layer.build(passenger);
    assert.ok(leg.pts.some(p => p.y < 110));
    assert.equal(leg.pts.filter(p => p.x === 500).length, 1);
    const direction = from === 10 ? 1 : -1;
    assert.ok(leg.pts.every((p, i) => i === 0 || (p.x - leg.pts[i - 1].x) * direction >= 0));
  }
});

test('同站对的直线和不同曲线不会误判为共享轨道', () => {
  const nodes = [{ id: 1, x: 0, y: 0 }, { id: 2, x: 100, y: 0 }];
  const stations = [{ id: 10, nodeId: 1 }, { id: 20, nodeId: 2 }];
  const lines = [
    { id: 0, stationIds: [10, 20] },
    { id: 1, stationIds: [10, 20], controls: { '10:20': { x: 50, y: 120 } } },
    { id: 2, stationIds: [20, 10], controls: { '10:20': { x: 50, y: 120 } } },
    { id: 3, stationIds: [20, 10], controls: { '10:20': { x: 50, y: -40 } } },
    { id: 4, stationIds: [10, 20], controls: { '10:20': [{ x: 30, y: 10 }, { x: 65, y: 75 }] } },
    { id: 5, stationIds: [20, 10], controls: { '10:20': [{ x: 30, y: 10 }, { x: 65, y: 75 }] } },
    { id: 6, stationIds: [10, 20], controls: { '10:20': [{ x: 30, y: 10 }, { x: 65, y: 78 }] } }
  ];
  const { segments } = metroTrackGeometry(nodes, stations, lines, 1);
  assert.equal(segments.length, 7);
  const [straight, north, reverse, south, cubic, cubicReverse, different] = lines.map(line => segments.find(s => s.line.id === line.id));
  assert.equal(cubic.offset, -2);
  assert.equal(cubicReverse.offset, 2);
  assert.equal(different.offset, 0);
  assert.equal(straight.a.y, STATION_OFFSET);
  assert.equal(south.a.y, STATION_OFFSET);
  assert.ok(Math.abs(north.a.y - STATION_OFFSET) > 0.5);
  assert.ok(Math.abs(reverse.a.y - STATION_OFFSET) > 0.5);
  assert.ok((north.a.y - STATION_OFFSET) * (reverse.a.y - STATION_OFFSET) < 0);
});

// 三角形闭合环路：A(10) → B(11) → C(12) → 闭合段 → A(10)，只跑这一个方向。
function triangleLoop({ controls } = {}) {
  return {
    nodes: [{ id: 0, x: 100, y: 100 }, { id: 1, x: 700, y: 100 }, { id: 2, x: 400, y: 500 }],
    roads: [
      { id: 0, from: 0, to: 1, roadClass: 'local', speed: 25 / 3.6, lanes: 1, walkable: true },
      { id: 1, from: 1, to: 2, roadClass: 'local', speed: 25 / 3.6, lanes: 1, walkable: true },
      { id: 2, from: 2, to: 0, roadClass: 'local', speed: 25 / 3.6, lanes: 1, walkable: true }
    ],
    stations: [{ id: 10, nodeId: 0, name: 'A 站' }, { id: 11, nodeId: 1, name: 'B 站' }, { id: 12, nodeId: 2, name: 'C 站' }],
    lines: [{ id: 0, stationIds: [10, 11, 12, 10], trainCount: 3, name: '环线', color: '#38bdf8', controls }],
    // 从 B 上班、回 A：沿运行方向要绕经 C 和闭合段，反方向没有链路可走。
    homeColumns: [[1]], workColumns: [[0]], parkingSeconds: 300
  };
}

function simulateLoop(options) {
  const sim = createSimulation({
    network: buildEditedNetwork(triangleLoop(options)),
    random: mulberry32(3),
    population: 1
  });
  sim.reset();
  return sim;
}

const samePoint = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) < 1e-6;

test('闭合环路按单向循环，列车始终 dir=1 并在闭合段后绕回始发站', () => {
  const sim = simulateLoop();
  const line = sim.net.metro.lineById.get(0);
  assert.equal(line.loop, true);
  assert.equal(line.uniqueStops, 3);
  assert.equal(line.stationPositions.length, 4);
  assert.equal(line.segments.length, 3);
  assert.deepEqual([line.segments.at(-1).from, line.segments.at(-1).to], [12, 10]);
  assert.deepEqual(line.stopIndices.get(10), [0, 3]);
  assert.ok(line.stationPositions.every((pos, i) => i === 0 || pos > line.stationPositions[i - 1]));
  assert.ok(sim.trains.every(train => train.dir === 1));

  let wrapped = false;
  for (let step = 0; step < 2500 && !wrapped; step++) {
    sim.step(0.1);
    for (const train of sim.trains) {
      assert.equal(train.dir, 1);
      assert.ok(train.pos >= 0 && train.pos <= line.length + 1e-9, `pos ${train.pos} 越界`);
      assert.ok(train.nextStation >= 0 && train.nextStation < line.stationIds.length);
      if (train.nextStation === 0 && train.state === 'dwelling') wrapped = true;
    }
  }
  assert.ok(wrapped, '列车应在跑完闭合段后把 nextStation 绕回 0');
});

test('环线乘客沿单向更远的环形路径上车，并在目的站下车', () => {
  const sim = simulateLoop();
  const line = sim.net.metro.lineById.get(0);
  const longWay = line.stationPositions[3] - line.stationPositions[1];
  const shortWay = line.stationPositions[1] - line.stationPositions[0];

  // 规划器只给单向链路：B→A 必须绕经 C 与闭合段，A→B 才是短边。
  const back = sim.metroPlanner.plan(1, 0, { requireRide: true });
  assert.deepEqual(back.rides.map(({ lineId, from, to }) => [lineId, from, to]), [[0, 11, 10]]);
  assert.ok(Math.abs(back.rides[0].distance - longWay) < 1e-6);
  const forth = sim.metroPlanner.plan(0, 1, { requireRide: true });
  assert.deepEqual(forth.rides.map(({ lineId, from, to }) => [lineId, from, to]), [[0, 10, 11]]);
  assert.ok(Math.abs(forth.rides[0].distance - shortWay) < 1e-6);

  const [rider] = sim.people;
  assert.equal(rider.home, 1);
  assert.equal(rider.work, 0);
  scheduleTestRoundTrip(rider);
  rider.morningDepart = 10; // 第一班车刚开走，确保覆盖真实候车过程。
  let sawWait = false;
  let sawOnTrain = false;
  let checkedPath = false;
  let morningRide = null;
  let eveningRide = null;
  for (let step = 0; step < 9000 && rider.state !== 'done'; step++) {
    sim.step(0.1);
    if (rider.state === 'waiting' && rider.leg === 'morning' && !checkedPath) {
      sawWait = true;
      // 等车时的导航线也要沿运行方向绕过 C 和闭合段，终点落在 A 站坐标。
      const [leg] = createPathLayer(sim).build(rider).filter(item => item.kind === 'metro');
      assert.ok(leg);
      assert.ok(Math.abs(leg.meters - longWay) < 1e-6);
      assert.ok(samePoint(leg.pts.at(-1), sim.net.metro.stationById.get(10)));
      checkedPath = true;
    }
    if (rider.state === 'on_train') {
      sawOnTrain = true;
      const train = sim.trains.find(t => t.id === rider.trainId);
      assert.equal(sim.net.metro.lineById.get(train.lineId).loop, true);
      const ride = rider.metroPlan.rides[rider.metroRideIndex];
      if (rider.leg === 'morning') morningRide ??= { from: ride.from, to: ride.to };
      else eveningRide ??= { from: ride.from, to: ride.to };
    }
  }
  assert.ok(sawWait && sawOnTrain, '乘客应在 B 站等车并登上环线列车');
  assert.ok(rider.morningArrived !== null, '乘客应在 A 站下车并走完早高峰');
  assert.equal(rider.mode, 'metro');
  // 早高峰 B→A 绕行整圈；晚高峰从绕回索引 0 的 A 站上车，一站到 B。
  assert.deepEqual(morningRide, { from: 11, to: 10 });
  assert.deepEqual(eveningRide, { from: 10, to: 11 });
  assert.ok(rider.eveningArrived !== null, '晚高峰应在 B 站下车');
  assert.equal(rider.state, 'done');
});

test('环线导航折线跨越闭合段仍逐站前进，且与站坐标重合', () => {
  const sim = simulateLoop({ controls: { '10:12': { x: 250, y: 380 } } });
  const line = sim.net.metro.lineById.get(0);
  const stationA = sim.net.metro.stationById.get(10);
  const stationB = sim.net.metro.stationById.get(11);
  const stationC = sim.net.metro.stationById.get(12);
  const layer = createPathLayer(sim);

  const waiting = { state: 'waiting', metroRideIndex: 0, metroPlan: { rides: [{ lineId: 0, from: 11, to: 10 }] } };
  const [leg] = layer.build(waiting);
  assert.ok(Math.abs(leg.meters - (line.stationPositions[3] - line.stationPositions[1])) < 1e-6);
  assert.ok(leg.pts.length > 3, '弯曲的闭合段应逐点采样');
  assert.ok(samePoint(leg.pts[0], stationB), '折线从 B 站坐标出发');
  const bAt = leg.pts.findIndex(p => samePoint(p, stationB));
  const cAt = leg.pts.findIndex(p => samePoint(p, stationC));
  assert.equal(bAt, 0, '离开 B 后不应再折返');
  assert.ok(cAt > 0 && cAt < leg.pts.length - 1, '折线应先经过 C');
  assert.ok(samePoint(leg.pts.at(-1), stationA), '折线终点落在 A 站坐标');

  // 已在闭合段上行驶的列车：只剩到 A 的距离，不能回到 B 重新画。
  const train = sim.trains[0];
  train.pos = line.length - 100;
  const riding = { state: 'on_train', trainId: train.id, metroRideIndex: 0, metroPlan: { rides: [{ lineId: 0, from: 11, to: 10 }] } };
  const [rest] = layer.build(riding);
  assert.ok(Math.abs(rest.meters - 100) < 1e-6);
  assert.ok(!samePoint(rest.pts[0], stationB));
  assert.ok(samePoint(rest.pts.at(-1), stationA));

  Object.assign(train, { pos: 0, nextStation: 0, state: 'dwelling', dwell: 10 });
  const around = { ...riding, metroPlan: { rides: [{ lineId: 0, from: 12, to: 11 }] } };
  const [afterWrap] = layer.build(around);
  assert.ok(Math.abs(afterWrap.meters - line.stationPositions[1]) < 1e-6);
  assert.ok(Math.abs(afterWrap.seconds - 10 - metroRunningSeconds(line.stationPositions[1])) < 1e-6);
  assert.ok(samePoint(afterWrap.pts[0], stationA));
  assert.ok(samePoint(afterWrap.pts.at(-1), stationB));
});

test('环线快照读档后可精确恢复并继续运行', () => {
  const sim = simulateLoop();
  for (let i = 0; i < 400; i++) sim.step(0.1);
  const snapshot = JSON.parse(JSON.stringify(sim.createSnapshot()));
  const line = sim.net.metro.lineById.get(0);
  assert.ok(snapshot.trains.every(t => t.dir === 1 && t.pos >= 0 && t.pos <= line.length + 1e-9));

  const restored = createSimulation({ network: sim.net, random: mulberry32(3), snapshot });
  assert.deepEqual(restored.createSnapshot(), snapshot);
  for (let i = 0; i < 200; i++) {
    sim.step(0.1);
    restored.step(0.1);
  }
  assert.deepEqual(restored.createSnapshot(), sim.createSnapshot());
});
