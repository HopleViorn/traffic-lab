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
  return doc.roads.filter(r => !r.locked && (r.from === id || r.to === id));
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
    lanes: 2, walkable: true, locked: false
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

test('场景锚点、快速路和非法单项操作均不会写入历史', () => {
  const editor = makeEditor();
  const station = editor.draft.stationIds[0];
  const express = editor.draft.roads.find(r => r.locked);
  const local = editor.draft.roads.find(r => !r.locked);
  assert.throws(() => editor.moveNode(station, 0, 0), /不能移动/);
  assert.throws(() => editor.removeNode(station), /不能删除/);
  assert.throws(() => editor.removeRoad(express.id), /不能删除/);
  assert.throws(() => editor.updateRoad(local.id, { speed: 5 / 3.6 }), /限速/);
  assert.throws(() => editor.addRoad(local.to, local.from), /已有道路/);
  editor.updateRoad(local.id, { speed: local.speed });
  assert.equal(editor.canUndo, false);
});

test('应用时拒绝过短、倾斜、重叠和无共用路口的地面道路', () => {
  const short = makeEditor();
  short.addRoad(0, short.addNode(78, 69));
  assert.throws(() => buildEditedNetwork(short.draft), /道路太短/);

  const diagonal = makeEditor();
  const endpoint = diagonal.addNode(78, -80);
  diagonal.addRoad(0, endpoint);
  diagonal.moveNode(endpoint, 80, -80);
  assert.throws(() => buildEditedNetwork(diagonal.draft), /水平或垂直/);

  const overlapping = makeEditor();
  overlapping.addRoad(0, 2);
  assert.throws(() => buildEditedNetwork(overlapping.draft), /未连接的路口/);

  const crossing = makeEditor();
  crossing.addRoad(crossing.addNode(-110, -50), crossing.addNode(0, -50));
  crossing.addRoad(crossing.addNode(-55, -105), crossing.addNode(-55, 10));
  assert.throws(() => buildEditedNetwork(crossing.draft), /共用路口/);
});

test('校验通勤和地铁接驳，失败不改变旧仿真，撤销后可应用', () => {
  const editor = makeEditor();
  const network = buildEditedNetwork(editor.draft);
  const sim = createSimulation({ network, random: mulberry32(8) });
  sim.reset();
  sim.step(5);
  const anchor = editor.draft.homeColumns[1][0];
  for (const road of withoutAccess(editor.draft, anchor)) editor.removeRoad(road.id);
  assert.throws(() => buildEditedNetwork(editor.draft), /没有可行的驾车路线/);
  assert.equal(sim.time, 5);
  assert.equal(sim.net, network);
  while (editor.canUndo) editor.undo();
  assert.equal(buildEditedNetwork(editor.draft).edges.length, network.edges.length);

  const noWalk = structuredClone(editor.draft);
  for (const road of withoutAccess(noWalk, anchor)) road.walkable = false;
  assert.throws(() => buildEditedNetwork(noWalk), /缺少可步行的地铁接驳路线/);
});

test('删除节点并应用后按稳定编号重建，多个仿真实例不共享车辆和信号', () => {
  const editor = makeEditor();
  editor.removeNode(0);
  const node = editor.addNode(206, -30);
  const road = editor.addRoad(1, node);
  const network = buildEditedNetwork(editor.draft);
  assert.equal(network.nodes.some(n => n.sourceId === 0), false);
  assert.equal(network.nodes[network.nodeId(1, 0)].sourceId, 1);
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
