import test from 'node:test';
import assert from 'node:assert/strict';

import { createDefaultNetworkDefinition } from '../src/simulation/network.js';
import { buildEditedNetwork, createNetworkEditor } from '../src/simulation/network-editor.js';
import { createSimulation } from '../src/simulation/simulation.js';
import { mulberry32 } from '../src/simulation/utils.js';

function makeEditor() {
  return createNetworkEditor(createDefaultNetworkDefinition());
}

function withoutAccess(doc, id) {
  return doc.roads.filter(r => r.roadClass !== 'expressway' && r.roadClass !== 'ramp' && (r.from === id || r.to === id));
}

test('草稿增删改、撤销与重做不改动已应用定义，编号不会被复用', () => {
  const definition = createDefaultNetworkDefinition();
  const original = structuredClone(definition);
  const editor = createNetworkEditor(definition);
  const node = editor.addNode(78, -30);
  const road = editor.addRoad(0, node);
  editor.moveNode(node, 78, -60);
  editor.updateRoad(road, { roadClass: 'arterial', speed: 50 / 3.6 });
  assert.deepEqual(definition, original);
  assert.deepEqual(editor.draft.roads.at(-1), {
    id: road, from: 0, to: node, roadClass: 'arterial', speed: 50 / 3.6,
    lanes: 2, walkable: true
  });

  editor.removeNode(node);
  assert.equal(editor.draft.nodes.some(n => n.id === node), false);
  assert.equal(editor.draft.roads.some(r => r.id === road), false);
  editor.undo();
  assert.equal(editor.draft.nodes.at(-1).y, -60);
  assert.equal(editor.draft.roads.at(-1).id, road);
  editor.redo();
  assert.equal(editor.draft.nodes.some(n => n.id === node), false);
  const replacement = editor.addNode(78, -30);
  assert.ok(replacement > node);
  assert.equal(editor.canRedo, false);
  editor.undo();
  const reopened = createNetworkEditor(editor.draft);
  assert.ok(reopened.addNode(78, -30) > replacement);
});

test('既有场景锚点和快速路可以修改，非法操作和无变更不写入历史', () => {
  const editor = makeEditor();
  const station = editor.draft.stations[0];
  const express = editor.draft.roads.find(r => r.roadClass === 'expressway');
  const local = editor.draft.roads.find(r => r.roadClass === 'local');
  assert.throws(() => editor.updateRoad(local.id, { speed: 5 / 3.6 }), /限速/);
  assert.throws(() => editor.addRoad(local.to, local.from), /已有道路/);
  editor.updateRoad(local.id, { speed: local.speed });
  assert.equal(editor.canUndo, false);

  const anchor = editor.draft.nodes.find(n => n.id === station.nodeId);
  editor.moveNode(anchor.id, anchor.x - 10, anchor.y);
  assert.equal(buildEditedNetwork(editor.draft).metro.stationById.get(station.id).x, anchor.x - 10);
  editor.updateRoad(express.id, { speed: 80 / 3.6, walkable: true });
  assert.equal(editor.draft.roads.find(r => r.id === express.id).walkable, true);
  editor.removeRoad(express.id);
  editor.removeNode(station.nodeId);
  assert.equal(editor.draft.roads.some(r => r.id === express.id), false);
  assert.equal(editor.draft.homeColumns.flat().includes(station.nodeId), false);
  assert.equal(editor.draft.stations.some(s => s.id === station.id), false);
  assert.equal(editor.draft.lines[0].stationIds.includes(station.id), false);
  editor.undo();
  assert.equal(editor.draft.lines[0].stationIds[0], station.id);
});

test('支持斜向道路，应用时拒绝过短、重叠和无共用路口的地面道路', () => {
  const short = makeEditor();
  const anchor = short.draft.nodes[0];
  short.addRoad(anchor.id, short.addNode(anchor.x - 9, anchor.y - 9));
  assert.throws(() => buildEditedNetwork(short.draft), /道路太短/);

  const diagonal = makeEditor();
  const endpoint = diagonal.addNode(10, -80);
  const id = diagonal.addRoad(0, endpoint);
  const net = buildEditedNetwork(diagonal.draft);
  const edge = net.edges.find(e => e.roadId === id);
  assert.ok(net.nodes[edge.from].oblique && net.nodes[edge.to].oblique);
  assert.ok(edge.ux !== 0 && edge.uy !== 0 && edge.inDist > 0 && edge.outDist > 0);
  const last = net.lanePointAt(edge, edge.length);
  assert.ok(Math.hypot(last.x - edge.ex, last.y - edge.ey) < 1e-7);

  const overlapping = makeEditor();
  const [a, b, c] = [0, 1, 2].map(i => overlapping.draft.nodes[i]);
  assert.equal(a.y, b.y);
  assert.equal(b.y, c.y);
  overlapping.addRoad(a.id, c.id);
  assert.throws(() => buildEditedNetwork(overlapping.draft), /重叠/);

  const crossing = makeEditor();
  crossing.addRoad(crossing.addNode(-110, -90), crossing.addNode(0, -10));
  const bridge = crossing.addRoad(crossing.addNode(-110, -10), crossing.addNode(0, -90));
  assert.throws(() => buildEditedNetwork(crossing.draft), /共用路口/);
  crossing.updateRoad(bridge, { roadClass: 'expressway', walkable: false });
  assert.doesNotThrow(() => buildEditedNetwork(crossing.draft));

  const touching = makeEditor();
  touching.addRoad(touching.addNode(-100, -100), touching.addNode(0, 0));
  touching.addNode(-50, -50);
  assert.throws(() => buildEditedNetwork(touching.draft), /未连接的路口/);
});

test('无任何通勤方式时拒绝应用且不影响旧仿真，只有驾车可达时也能应用', () => {
  const editor = makeEditor();
  const network = buildEditedNetwork(editor.draft);
  const sim = createSimulation({ network, random: mulberry32(8) });
  sim.reset();
  sim.step(5);
  const anchor = editor.draft.homeColumns[1][0];
  for (const road of withoutAccess(editor.draft, anchor)) editor.removeRoad(road.id);
  assert.throws(() => buildEditedNetwork(editor.draft), /通勤路口/);
  assert.equal(sim.time, 5);
  assert.equal(sim.net, network);
  while (editor.canUndo) editor.undo();
  assert.equal(buildEditedNetwork(editor.draft).edges.length, network.edges.length);

  const noWalk = structuredClone(editor.draft);
  noWalk.lines = [];
  for (const road of withoutAccess(noWalk, anchor)) road.walkable = false;
  assert.doesNotThrow(() => buildEditedNetwork(noWalk));
});

test('地铁站有街角接驳时可跨越不相连的道路网，无出口时拒绝应用', () => {
  const definition = {
    nodes: [
      { id: 10, x: 0, y: 0 }, { id: 20, x: 300, y: 0 },
      { id: 30, x: -100, y: 0 }, { id: 40, x: 400, y: 0 }
    ],
    roads: [[10, 30], [20, 40]].map(([from, to], id) => ({
      id, from, to, roadClass: 'local', speed: 40 / 3.6, walkable: true
    })),
    stations: [{ id: 1, nodeId: 10, name: '西站' }, { id: 2, nodeId: 20, name: '东站' }],
    lines: [{ id: 1, stationIds: [1, 2], trainCount: 4, name: '东西线', color: '#38bdf8' }],
    homeColumns: [[10]], workColumns: [[20]]
  };
  assert.throws(() => buildEditedNetwork({ ...definition, roads: [] }), /没有可行的驾车、地铁或步行路线/);
  const network = buildEditedNetwork(definition);
  const sim = createSimulation({ network, random: mulberry32(8) });
  const [home] = network.homeColumns.flat();
  const [work] = network.workColumns.flat();
  for (const [from, to] of [[home, work], [work, home]]) {
    assert.equal(sim.router.findRoute(from, to, 'free'), null);
    assert.equal(network.walk.pathBetweenNodes(from, to), null);
    const plan = sim.metroPlanner.plan(from, to);
    assert.equal(plan.rides.length, 1);
    assert.ok(plan.accessExit && plan.egressExit);
  }
});

test('删除节点并应用后按稳定编号重建，多个仿真实例不共享车辆和信号', () => {
  const editor = makeEditor();
  const removed = editor.draft.nodes.find(n => n.x === 425 && n.y === 150);
  const retained = editor.draft.nodes.find(n => n.x === 330 && n.y === 150);
  editor.removeNode(removed.id);
  const node = editor.addNode(retained.x, -30);
  const road = editor.addRoad(retained.id, node);
  const network = buildEditedNetwork(editor.draft);
  assert.equal(network.nodes.some(n => n.sourceId === removed.id), false);
  const target = network.nodes.find(n => n.sourceId === retained.id);
  assert.ok(target);
  assert.equal(network.edges.find(e => e.roadId === road).from, target.id);
  assert.equal(network.edges.filter(e => e.roadId === road).length, 2);
  assert.ok(network.bounds.minY < -30);

  const a = createSimulation({ network, random: mulberry32(10) });
  const b = createSimulation({ network, random: mulberry32(10) });
  a.reset();
  b.reset();
  for (let i = 0; i < 400; i++) a.step(0.1);
  assert.ok(a.cars.length > 0);
  assert.equal(b.time, 0);
  assert.equal(b.cars.length, 0);
  assert.ok(network.nodes.some(n => a.signalPhase(n.id) !== b.signalPhase(n.id)));
  assert.ok(network.edges.every(e => !Object.hasOwn(e, 'cars')));
  assert.ok(network.nodes.every(n => !Object.hasOwn(n, 'phase')));
});
