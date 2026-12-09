import test from 'node:test';
import assert from 'node:assert/strict';

import { METRO_CAPACITY, M_PER_PX } from '../src/simulation/constants.js';
import { METRO_TRANSFER_TIME, STATION_OFFSET } from '../src/simulation/metro.js';
import { buildEditedNetwork, createNetworkEditor } from '../src/simulation/network-editor.js';
import { createSimulation } from '../src/simulation/simulation.js';
import { mulberry32 } from '../src/simulation/utils.js';
import { createPathLayer } from '../src/render/paths.js';
import { metroTrackGeometry } from '../src/render/editor-overlay.js';

function corridor() {
  return {
    nodes: [{ id: 20, x: 100, y: 100 }, { id: 25, x: 500, y: 100 }, { id: 30, x: 900, y: 290 }],
    roads: [
      { id: 31, from: 20, to: 25, roadClass: 'local', speed: 40 / 3.6, lanes: 1, walkable: true },
      { id: 32, from: 25, to: 30, roadClass: 'local', speed: 40 / 3.6, lanes: 1, walkable: true }
    ],
    stations: [{ id: 10, nodeId: 20, name: '西站' }, { id: 99, nodeId: 25, name: '换乘站' }, { id: 7, nodeId: 30, name: '东站' }],
    lines: [
      { id: 8, stationIds: [10, 99], trainCount: 4, name: '西线', color: '#38bdf8' },
      { id: 3, stationIds: [99, 7], trainCount: 4, name: '东线', color: '#c084fc' }
    ],
    homeColumns: [[20]], workColumns: [[30]]
  };
}

function simulate(definition) {
  const sim = createSimulation({ network: buildEditedNetwork(definition), random: mulberry32(2) });
  sim.reset();
  return sim;
}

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

test('换乘者在共享车站等待正确线路并完成往返，列车不超载', () => {
  const sim = simulate(corridor());
  const rider = sim.people.find(p => p.mode === 'metro');
  const boardings = [];
  let firstTransferAt;
  let secondBoardingAt;
  for (let i = 0; i < 5990; i++) {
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

test('没有地铁时走可步行道路，既不能步行又不能换乘时拒绝应用', () => {
  const doc = corridor();
  doc.lines = [];
  const sim = simulate(doc);
  const [home] = sim.net.homeColumns.flat();
  const [work] = sim.net.workColumns.flat();
  assert.deepEqual(sim.metroPlanner.plan(home, work).rides, []);
  assert.equal(sim.trains.length, 0);
  const person = sim.people.find(p => p.mode === 'metro');
  for (let i = 0; i < 1000; i++) sim.step(0.1);
  assert.equal(person.state, 'walking_to_dest');
  assert.equal(person.trainId, null);

  doc.roads = doc.roads.map(r => ({ ...r, walkable: false }));
  assert.throws(() => buildEditedNetwork(doc), /步行|接驳|地铁/);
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
  const rider = sim.people.find(p => p.mode === 'metro');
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
