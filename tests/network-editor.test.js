import test from 'node:test';
import assert from 'node:assert/strict';

import { createDefaultNetworkDefinition } from '../src/simulation/network.js';
import { buildEditedNetwork, createNetworkEditor, resolveRoadClass } from '../src/simulation/network-editor.js';
import { bezierPoint, createCurve, cubicControls, curvePointAt, minimumCurveRadius, reverseCurve, trackKey } from '../src/simulation/geometry.js';
import { metroTrackGeometry } from '../src/render/editor-overlay.js';
import { linkedCurveChanges, smoothPathControls, withDraftHandle } from '../src/ui/editor-controls.js';
import {
  ARTERIAL_SPEED, COLLECTOR_SPEED, EXPRESS_SPEED, LOCAL_SPEED, MAX_SPEED, M_PER_PX, RAMP_SPEED, ROAD_DEFAULT_SPEEDS,
  ROAD_SPEC
} from '../src/simulation/constants.js';
import { createSimulation } from '../src/simulation/simulation.js';
import { mulberry32 } from '../src/simulation/utils.js';

function makeEditor() {
  return createNetworkEditor(createDefaultNetworkDefinition());
}

function nodeById(editor, id) {
  return editor.draft.nodes.find(n => n.id === id);
}

function stationNodeIds(editor, lineId) {
  const line = editor.draft.lines.find(l => l.id === lineId);
  return line.stationIds.map(id => editor.draft.stations.find(s => s.id === id).nodeId);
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
  // 用同一排连续路口做重叠检查：新街区已在北环 280/420/560 处分段，
  // 三座路口共线且首尾相连，直接连 a→c 会与 a→b、b→c 重叠。
  const [a, b, c] = [280, 420, 560].map(x => overlapping.draft.nodes.find(n => n.x === x && n.y === 300));
  assert.ok(a && b && c, '北环应保留西苑入口处的连续路口');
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
  // 默认场景北环大道上的两个路口（y = 300）：删除中间节点后北环断开，
  // 但两岸仍可经滨河路与桥梁绕行，用来验证按稳定编号重建。
  const removed = editor.draft.nodes.find(n => n.x === 1200 && n.y === 300);
  const retained = editor.draft.nodes.find(n => n.x === 840 && n.y === 300);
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
  // 场景是 24h 时钟，默认早峰不在测试前 40 秒内。只压缩实例 a 的出发时间，
  // 用来验证两个实例不共享车辆/信号；b 保持未启动作为对照，产品逻辑不变。
  a.people.forEach((p, i) => {
    p.morningDepart = a.dayStart + 0.5 + (i % 20);
    p.nextDepartureTry = 0;
  });
  for (let i = 0; i < 400; i++) a.step(0.1);
  assert.ok(a.cars.length > 0);
  assert.equal(b.time, 0);
  assert.equal(b.cars.length, 0);
  assert.ok(network.nodes.some(n => a.signalPhase(n.id) !== b.signalPhase(n.id)));
  assert.ok(network.edges.every(e => !Object.hasOwn(e, 'cars')));
  assert.ok(network.nodes.every(n => !Object.hasOwn(n, 'phase')));
});

test('快速路上限放开到 120 km/h，各等级默认限速统一由常量提供', () => {
  assert.equal(Math.round(MAX_SPEED * 3.6), 120);
  assert.deepEqual(ROAD_DEFAULT_SPEEDS, {
    local: LOCAL_SPEED, collector: COLLECTOR_SPEED, arterial: ARTERIAL_SPEED,
    expressway: EXPRESS_SPEED, ramp: RAMP_SPEED
  });
  assert.equal(Math.round(ROAD_DEFAULT_SPEEDS.expressway * 3.6), 100);

  const editor = makeEditor();
  const express = editor.draft.roads.find(r => r.roadClass === 'expressway');
  editor.updateRoad(express.id, { speed: 120 / 3.6 });
  assert.equal(editor.draft.roads.find(r => r.id === express.id).speed, 120 / 3.6);
  assert.doesNotThrow(() => buildEditedNetwork(editor.draft));
  const snapshot = structuredClone(editor.draft);
  assert.throws(() => editor.updateRoad(express.id, { speed: 121 / 3.6 }), /限速/);
  assert.deepEqual(editor.draft, snapshot);
});

test('改道路等级时未显式给限速就采用该等级的默认值', () => {
  const editor = makeEditor();
  const road = editor.draft.roads.find(r => r.roadClass === 'local');

  editor.updateRoad(road.id, { roadClass: 'arterial' });
  assert.equal(editor.draft.roads.find(r => r.id === road.id).speed, ARTERIAL_SPEED);
  editor.updateRoad(road.id, { roadClass: 'collector' });
  assert.equal(editor.draft.roads.find(r => r.id === road.id).speed, COLLECTOR_SPEED);
  editor.updateRoad(road.id, { roadClass: 'expressway' });
  assert.equal(editor.draft.roads.find(r => r.id === road.id).speed, EXPRESS_SPEED);

  editor.updateRoad(road.id, { speed: 120 / 3.6 });
  assert.equal(editor.draft.roads.find(r => r.id === road.id).speed, 120 / 3.6);
  assert.throws(() => editor.updateRoad(road.id, { roadClass: 'local', speed: 120 / 3.6 }), /10–100/);
  editor.updateRoad(road.id, { roadClass: 'local', speed: 90 / 3.6 });
  assert.equal(editor.draft.roads.find(r => r.id === road.id).speed, 90 / 3.6);
});

test('道路端点可用坐标原子建点，快速路与匝道按已有端点分层', () => {
  const editor = makeEditor();
  const nodesBefore = editor.draft.nodes.length;
  const localId = editor.addRoad({ x: -20, y: -60 }, { x: 60, y: -60 });
  const local = editor.draft.roads.find(r => r.id === localId);
  assert.equal(editor.draft.nodes.length, nodesBefore + 2);
  assert.deepEqual({ roadClass: local.roadClass, speed: local.speed, walkable: local.walkable },
    { roadClass: 'local', speed: LOCAL_SPEED, walkable: true });
  assert.ok([local.from, local.to].every(id => !nodeById(editor, id).express));

  const expressId = editor.addRoad({ x: -20, y: -120 }, { x: 60, y: -120 }, 'expressway');
  const expressway = editor.draft.roads.find(r => r.id === expressId);
  assert.deepEqual({ roadClass: expressway.roadClass, speed: expressway.speed, walkable: expressway.walkable },
    { roadClass: 'expressway', speed: EXPRESS_SPEED, walkable: false });
  assert.ok([expressway.from, expressway.to].every(id => nodeById(editor, id).express));

  // 两端都是新点时，匝道从地面端接到高架端。
  const blankRampId = editor.addRoad({ x: 80, y: -60 }, { x: 80, y: -180 }, 'ramp');
  const blankRamp = editor.draft.roads.find(r => r.id === blankRampId);
  assert.equal(blankRamp.speed, RAMP_SPEED);
  assert.equal(nodeById(editor, blankRamp.from).express, false);
  assert.equal(nodeById(editor, blankRamp.to).express, true);

  // 地面端点接新点时，匝道补出高架端；高架端点接新点时，补出地面端。
  const groundNode = editor.draft.nodes[0];
  const rampUpId = editor.addRoad(groundNode.id, { x: -20, y: -180 }, 'ramp');
  const rampUp = editor.draft.roads.find(r => r.id === rampUpId);
  assert.equal(rampUp.roadClass, 'ramp');
  assert.equal(nodeById(editor, rampUp.to).express, true);
  const elevated = editor.draft.nodes.find(n => n.express);
  const rampDownId = editor.addRoad(elevated.id, { x: -20, y: -240 }, 'ramp');
  const rampDown = editor.draft.roads.find(r => r.id === rampDownId);
  assert.equal(nodeById(editor, rampDown.to).express, false);

  // 未指定等级且只有一个已有端点时，按原有推断规则生成匝道。
  const inferredId = editor.addRoad(elevated.id, { x: -20, y: -300 });
  const inferred = editor.draft.roads.find(r => r.id === inferredId);
  assert.equal(inferred.roadClass, 'ramp');
  assert.equal(nodeById(editor, inferred.to).express, false);
  assert.doesNotThrow(() => buildEditedNetwork(editor.draft));

  const otherGround = editor.draft.nodes.find(n => !n.express && n.id !== groundNode.id &&
    !editor.draft.roads.some(r => (r.from === groundNode.id && r.to === n.id)
      || (r.from === n.id && r.to === groundNode.id)));
  assert.ok(otherGround);
  const snapshot = structuredClone(editor.draft);
  assert.throws(() => editor.addRoad({ x: -20, y: -420 }, { x: -20, y: -420 }), /不能重合/);
  assert.throws(() => editor.addRoad({ x: groundNode.x, y: groundNode.y }, { x: -20, y: -480 }), /已有路口/);
  assert.deepEqual(editor.draft, snapshot);
});

test('等级与两端层级不兼容时自动转换，地面接高架默认匝道', () => {
  const fixture = () => ({
    nodes: [
      { id: 0, x: 0, y: 0, gx: null, gy: null, express: false, signalized: false },
      { id: 1, x: 300, y: 0, gx: null, gy: null, express: true, signalized: false },
      { id: 2, x: 0, y: 340, gx: null, gy: null, express: true, signalized: false },
      { id: 3, x: 340, y: 340, gx: null, gy: null, express: false, signalized: false }
    ],
    roads: [], stations: [], lines: [], homeColumns: [[0]], workColumns: [[3]]
  });
  const classOf = (editor, id) => editor.draft.roads.find(r => r.id === id).roadClass;

  // 地面 ↔ 高架：无论选了什么都落成匝道。
  for (const selected of ['local', 'collector', 'arterial', 'expressway', 'ramp']) {
    const editor = createNetworkEditor(fixture());
    assert.equal(classOf(editor, editor.addRoad(0, 1, selected)), 'ramp', selected);
  }
  // 高架 ↔ 高架：快速路。
  for (const selected of ['local', 'ramp']) {
    const high = createNetworkEditor(fixture());
    assert.equal(classOf(high, high.addRoad(1, 2, selected)), 'expressway', selected);
  }
  // 地面 ↔ 地面：降为地面等级。
  const flatHigh = createNetworkEditor(fixture());
  assert.equal(classOf(flatHigh, flatHigh.addRoad(0, 3, 'expressway')), 'arterial');
  const flatRamp = createNetworkEditor(fixture());
  assert.equal(classOf(flatRamp, flatRamp.addRoad(0, 3, 'ramp')), 'local');

  // 一端已知地面、一端新建：选快速路自动改匝道，新路口成为高架。
  const stub = createNetworkEditor(fixture());
  const upId = stub.addRoad(0, { x: -180, y: 0 }, 'expressway');
  const up = stub.draft.roads.find(r => r.id === upId);
  assert.equal(up.roadClass, 'ramp');
  assert.equal(nodeById(stub, up.to).express, true);
  // 两端都是新点：保留所选等级。
  const blank = createNetworkEditor(fixture());
  assert.equal(classOf(blank, blank.addRoad({ x: -180, y: -180 }, { x: -180, y: -340 }, 'collector')), 'collector');
  // 纯函数规则本身也可直接复用。
  assert.equal(resolveRoadClass('arterial', [false, true]), 'ramp');
  assert.equal(resolveRoadClass('ramp', [false]), 'ramp');
  assert.equal(resolveRoadClass('local', [true, true]), 'expressway');
});

test('拆分道路按线段投影落点，保留原编号与方向并支持一次撤销', () => {
  const editor = makeEditor();
  const road = editor.draft.roads.find(r => r.roadClass === 'arterial');
  const original = structuredClone(road);
  const a = nodeById(editor, road.from);
  const b = nodeById(editor, road.to);
  const snapshot = structuredClone(editor.draft);

  const midX = (a.x + b.x) / 2;
  const midY = (a.y + b.y) / 2;
  const newId = editor.splitRoad(road.id, midX, midY + 11);
  const split = nodeById(editor, newId);
  assert.ok(newId > Math.max(...snapshot.nodes.map(n => n.id)));
  // 点击点不在线上，落点必须投影回原道路。
  assert.ok(Math.abs(split.x - midX) < 1e-9 && Math.abs(split.y - midY) < 1e-9);
  assert.equal(split.express, false);

  const head = editor.draft.roads.find(r => r.id === original.id);
  const tail = editor.draft.roads.find(r => r.from === newId);
  assert.equal(head.from, original.from);
  assert.equal(head.to, newId);
  assert.equal(tail.to, original.to);
  assert.equal(tail.id, snapshot.nextRoadId);
  for (const field of ['roadClass', 'speed', 'lanes', 'walkable', 'name']) {
    assert.equal(tail[field], original[field]);
    assert.equal(head[field], original[field]);
  }
  assert.equal(editor.canUndo, true);
  assert.doesNotThrow(() => buildEditedNetwork(editor.draft));

  editor.undo();
  // 编号计数器按既有约定不回退，撤销只恢复路网内容。
  const { nextNodeId, nextRoadId, nextStationId, nextLineId, ...snapshotData } = snapshot;
  const { nextNodeId: nodeCursor, nextRoadId: roadCursor, nextStationId: stationCursor,
    nextLineId: lineCursor, ...restored } = editor.draft;
  assert.deepEqual(restored, snapshotData);
  assert.ok(nodeCursor > nextNodeId && roadCursor > nextRoadId);
  assert.equal(editor.canUndo, false);

  const fresh = makeEditor();
  const edgeRoad = fresh.draft.roads[0];
  const edgeNode = nodeById(fresh, edgeRoad.from);
  const before = structuredClone(fresh.draft);
  assert.throws(() => fresh.splitRoad(edgeRoad.id, edgeNode.x, edgeNode.y), /中间/);
  assert.deepEqual(fresh.draft, before);
});

test('地铁手势连接复用车站，只允许从线路两端向外延伸', () => {
  const editor = makeEditor();
  const free = () => {
    const used = new Set(editor.draft.stations.map(s => s.nodeId));
    return editor.draft.nodes.filter(n => !n.express && !used.has(n.id));
  };
  const candidates = free();
  assert.ok(candidates.length >= 7);
  const [a, b, c, d, e, f, g] = candidates;
  const stationsBefore = editor.draft.stations.length;

  const lineId = editor.connectMetro(a.id, b.id);
  assert.equal(editor.draft.stations.length, stationsBefore + 2);
  assert.deepEqual(stationNodeIds(editor, lineId), [a.id, b.id]);
  const line = () => editor.draft.lines.find(l => l.id === lineId);
  assert.match(line().color, /^#[0-9a-f]{6}$/i);
  assert.equal(line().trainCount, 2);

  assert.equal(editor.connectMetro(b.id, c.id, lineId), lineId);
  assert.deepEqual(stationNodeIds(editor, lineId), [a.id, b.id, c.id]);
  assert.equal(editor.connectMetro(a.id, d.id, lineId), lineId);
  assert.deepEqual(stationNodeIds(editor, lineId), [d.id, a.id, b.id, c.id]);
  assert.equal(editor.draft.stations.length, stationsBefore + 4);
  const bStation = editor.draft.stations.find(s => s.nodeId === b.id).id;

  // 新线路复用 b 的既有车站，不重复建站。
  const otherLineId = editor.connectMetro(b.id, e.id);
  assert.deepEqual(stationNodeIds(editor, otherLineId), [b.id, e.id]);
  assert.equal(editor.draft.lines.find(l => l.id === otherLineId).stationIds[0], bStation);

  // 旧版先建空线路再连站仍然可用。
  const emptyLineId = editor.addLine();
  editor.connectMetro(f.id, a.id, emptyLineId);
  assert.deepEqual(stationNodeIds(editor, emptyLineId), [f.id, a.id]);

  const snapshot = structuredClone(editor.draft);
  assert.throws(() => editor.connectMetro(c.id, b.id, lineId), /已经停靠/);
  // b 不是端点，且 g 原本没有车站：失败后不能留下新站或消耗编号。
  assert.throws(() => editor.connectMetro(b.id, g.id, lineId), /端点/);
  assert.equal(editor.draft.stations.some(s => s.nodeId === g.id), false);
  assert.throws(() => editor.connectMetro(a.id, a.id), /不同的路口/);
  const elevated = editor.draft.nodes.find(n => n.express);
  assert.throws(() => editor.connectMetro(elevated.id, b.id), /地面路口/);
  assert.throws(() => editor.connectMetro(a.id, b.id, 999999), /找不到这条地铁线路/);
  assert.deepEqual(editor.draft, snapshot);
});

function curveFixture() {
  return {
    nodes: [{ id: 0, x: 0, y: 0 }, { id: 1, x: 300, y: 0 }, { id: 2, x: 600, y: 0 }],
    roads: [
      { id: 0, from: 0, to: 1, roadClass: 'local', speed: LOCAL_SPEED, walkable: true, lanes: 1 },
      { id: 1, from: 1, to: 2, roadClass: 'local', speed: LOCAL_SPEED, walkable: true, lanes: 1 }
    ],
    stations: [0, 1, 2].map(id => ({ id, nodeId: id, name: `S${id}` })),
    lines: [{ id: 0, name: 'M1', color: '#38bdf8', stationIds: [0, 1, 2], trainCount: 2 }],
    homeColumns: [[0]], workColumns: [[2]]
  };
}

const assertNear = (actual, expected, tolerance = 1e-5) => assert.ok(Math.abs(actual - expected) < tolerance,
  `预期 ${actual} 接近 ${expected}`);

test('曲线道路插点沿原轨迹拆分，保留方向、属性和撤销记录', () => {
  const editor = createNetworkEditor(curveFixture());
  const control = { x: 150, y: 160 };
  editor.updateRoad(0, { control });
  const [a, b] = editor.draft.nodes;
  const { x, y } = bezierPoint(a, b, control, 0.5);
  const nodeId = editor.splitRoad(0, x, y + 5);
  const n = nodeById(editor, nodeId);
  assertNear(n.x, x);
  assertNear(n.y, y);
  const head = editor.draft.roads.find(r => r.id === 0);
  const tail = editor.draft.roads.find(r => r.from === nodeId);
  assert.equal(head.to, nodeId);
  assert.equal(tail.to, b.id);
  assert.equal(tail.walkable, true);
  for (const [p, q] of [[bezierPoint(a, n, head.control, 0.5), bezierPoint(a, b, control, 0.25)],
    [bezierPoint(n, b, tail.control, 0.5), bezierPoint(a, b, control, 0.75)]]) {
    assertNear(p.x, q.x);
    assertNear(p.y, q.y);
  }
  assert.doesNotThrow(() => buildEditedNetwork(editor.draft));
  editor.undo();
  assert.deepEqual(editor.draft.roads[0].control, control);
  editor.updateRoad(0, { control: null });
  assert.equal(editor.draft.roads[0].control, undefined);
  assert.throws(() => editor.updateRoad(0, { control: a }), /曲线弯得太急/);
});

test('校验地面曲线相交、穿过独立路口和无效控制点', () => {
  const definition = curveFixture();
  definition.roads[0].control = { x: 150, y: 160 };
  definition.nodes.push({ id: 3, x: 150, y: 80 });
  assert.throws(() => buildEditedNetwork(definition), /经过未连接的路口/);
  Object.assign(definition.nodes[3], { y: 45 });
  definition.nodes.push({ id: 4, x: 150, y: 160 });
  definition.roads.push({ ...definition.roads[1], id: 2, from: 3, to: 4 });
  assert.throws(() => buildEditedNetwork(definition), /两条地面道路相交/);
  definition.roads[0].control.x = Infinity;
  assert.throws(() => buildEditedNetwork(definition), /控制点坐标无效/);
});

test('曲线道路的双向车道、连接线和人行道沿弧线运行', () => {
  const fixture = curveFixture();
  const net0 = buildEditedNetwork(fixture);
  const control = { x: 150, y: 160 };
  fixture.roads[0].control = control;
  const net = buildEditedNetwork(fixture);
  const [forward, reverse] = net.edges.filter(e => e.roadId === 0);
  assert.ok(forward.lenPx > net0.edges.find(e => e.roadId === 0).lenPx);
  assertNear(forward.lenPx, reverse.lenPx);
  const center = net.roadPointAt(forward, forward.lenPx / 2);
  assertNear(center.y, 80);
  assert.ok(net.lanePointAt(forward, forward.length / 2).y > 65);
  assert.ok(net.lanePointAt(reverse, reverse.length / 2).y > 65);
  assert.ok(net.lanePointAt(forward, 0).angle > 0.4);
  assert.ok(net.lanePointAt(forward, forward.length).angle < -0.4);
  const next = net.edges.find(e => e.roadId === 1 && e.from === forward.to);
  const conn = net.getConnector(forward.id, next.id);
  const end = net.lanePointAt(forward, forward.length);
  const start = net.connPoint(conn, 0);
  assertNear(start.x, end.x);
  assertNear(start.y, end.y);
  assertNear(start.angle, end.angle, 0.08);
  const walking = net.walk.pathBetweenNodes(forward.from, forward.to);
  assert.ok(walking.points.some(p => p.y > 65));
});

test('地铁轨道曲率按相邻站保存，列车弧长和朝向随曲线改变', () => {
  const editor = createNetworkEditor(curveFixture());
  const control = { x: 150, y: 200 };
  const key = trackKey(0, 1);
  assert.throws(() => editor.updateTrackCurve(0, 0, 2, control), /相邻车站/);
  assert.equal(editor.canUndo, false);
  editor.updateTrackCurve(0, 1, 0, control);
  assert.deepEqual(editor.draft.lines[0].controls, { [key]: control });
  const doc = JSON.parse(JSON.stringify(editor.draft));
  const net = buildEditedNetwork(doc);
  const line = net.metro.lineById.get(0);
  assert.ok(line.stationPositions[1] > 300 * M_PER_PX);
  const middle = net.metro.pointAt(0, line.stationPositions[1] / 2);
  assertNear(middle.x, 150);
  assertNear(middle.y, 120);
  assert.ok(net.metro.pointAt(0, 0).angle > 0.4);
  assert.ok(net.metro.pointAt(0, line.stationPositions[1]).angle < -0.4);
  assertNear(line.stationPositions[1], createCurve({ x: 0, y: 40 }, { x: 300, y: 40 }, control).length * M_PER_PX);
  const sim = createSimulation({ network: net });
  sim.reset();
  sim.step(0.05);
  const snapshot = JSON.parse(JSON.stringify(sim.createSnapshot()));
  const restored = createSimulation({ network: buildEditedNetwork(doc), snapshot });
  assert.deepEqual(restored.createSnapshot(), snapshot);
  editor.undo();
  assert.equal(editor.draft.lines[0].controls, undefined);
  editor.redo();
  editor.updateLine(0, { stationIds: [2, 1, 0] });
  assert.deepEqual(editor.draft.lines[0].controls, { [key]: control });
  editor.removeStation(1);
  assert.equal(editor.draft.lines[0].controls, undefined);
  doc.lines[0].controls['0:2'] = control;
  assert.throws(() => buildEditedNetwork(doc), /相邻车站/);
});

const cubic = [{ x: 90, y: 120 }, { x: 210, y: 20 }];

function assertPointNear(actual, expected, tolerance) {
  assertNear(actual.x, expected.x, tolerance);
  assertNear(actual.y, expected.y, tolerance);
}

test('二次曲线提升后形状不变，三次曲线反向保留弧长及相反切线', () => {
  const [a, b] = curveFixture().nodes;
  const legacy = { x: 120, y: 100 };
  const elevated = cubicControls(a, b, legacy);
  for (const t of [0, 0.1, 0.33, 0.67, 0.9, 1]) {
    assertPointNear(bezierPoint(a, b, elevated, t), bezierPoint(a, b, legacy, t));
  }
  const curve = createCurve(a, b, cubic);
  const reverse = reverseCurve(curve);
  assert.deepEqual(reverse.control, [...cubic].reverse());
  assert.equal(reverse.length, curve.length);
  for (const fraction of [0, 0.12, 0.5, 0.7, 1]) {
    const p = curvePointAt(curve, curve.length * fraction);
    const q = curvePointAt(reverse, curve.length * (1 - fraction));
    assertPointNear(p, q);
    assertNear(p.ux, -q.ux);
    assertNear(p.uy, -q.uy);
  }
});

test('非对称三次道路拆分保持形状，双向车道和步行使用同一曲线', () => {
  const editor = createNetworkEditor(curveFixture());
  editor.updateRoad(0, { control: cubic });
  const [a, b] = editor.draft.nodes;
  const t = 0.37;
  const split = bezierPoint(a, b, cubic, t);
  const nodeId = editor.splitRoad(0, split.x, split.y);
  const n = nodeById(editor, nodeId);
  assertPointNear(n, split);
  const head = editor.draft.roads.find(r => r.id === 0);
  const tail = editor.draft.roads.find(r => r.from === nodeId);
  for (const u of [0.1, 0.5, 0.9]) {
    assertPointNear(bezierPoint(a, n, head.control, u), bezierPoint(a, b, cubic, t * u));
    assertPointNear(bezierPoint(n, b, tail.control, u), bezierPoint(a, b, cubic, t + (1 - t) * u));
  }
  assert.doesNotThrow(() => buildEditedNetwork(editor.draft));
  editor.undo();
  const net = buildEditedNetwork(editor.draft);
  const [forward, reverse] = net.edges.filter(e => e.roadId === 0);
  assert.equal(forward.lenPx, reverse.lenPx);
  assertPointNear(net.roadPointAt(forward, forward.lenPx * 0.23), net.roadPointAt(reverse, reverse.lenPx * 0.77));
  assert.ok(net.walk.pathBetweenNodes(forward.from, forward.to).points.some(p => p.y > 30));
});

test('多段画路与切线联动分别原子提交，失败不写草稿或历史', () => {
  const editor = createNetworkEditor(curveFixture());
  const original = structuredClone(editor.draft);
  const a = { x: 900, y: 0 }, b = { x: 1200, y: 0 };
  assert.throws(() => editor.addRoadPath([2, a, a], 'local', [null, null]));
  assert.deepEqual(editor.draft, original);
  assert.equal(editor.canUndo, false);
  const roads = editor.addRoadPath([2, a, b], 'local', [null, null]);
  assert.equal(roads.length, 2);
  assert.equal(editor.draft.roads.find(r => r.id === roads[0]).to, editor.draft.roads.find(r => r.id === roads[1]).from);
  editor.undo();
  assert.deepEqual(editor.draft.roads, original.roads);
  assert.deepEqual(editor.draft.nodes, original.nodes);
  editor.redo();
  const changes = [
    { kind: 'road', id: roads[0], control: [{ x: 700, y: 0 }, { x: 800, y: -45 }] },
    { kind: 'road', id: roads[1], control: [{ x: 1000, y: 45 }, { x: 1100, y: 0 }] }
  ];
  const straight = structuredClone(editor.draft);
  assert.throws(() => editor.updateCurves([changes[0], { ...changes[1], control: [{ x: NaN, y: 0 }] }]));
  assert.deepEqual(editor.draft, straight);
  editor.updateCurves(changes);
  const net = buildEditedNetwork(editor.draft);
  const first = net.roadCurves.get(roads[0]);
  const second = net.roadCurves.get(roads[1]);
  const incoming = curvePointAt(first, first.length);
  const outgoing = curvePointAt(second, 0);
  assertNear(incoming.angle, outgoing.angle);
  editor.undo();
  assert.deepEqual(editor.draft, straight);
});

test('地铁路径允许从首站向外连续延伸，倒序运行与编辑预览使用同一轨道', () => {
  const fixture = curveFixture();
  fixture.nodes.push({ id: 3, x: -300, y: 0 }, { id: 4, x: -600, y: 0 });
  const editor = createNetworkEditor(fixture);
  const before = structuredClone(editor.draft);
  const from = [{ x: -80, y: 140 }, { x: -210, y: 55 }];
  const next = [{ x: -390, y: 25 }, { x: -510, y: 40 }];
  assert.throws(() => editor.connectMetroPath([0, 3, 2], 0, [from, next]));
  assert.deepEqual(editor.draft, before);
  assert.equal(editor.canUndo, false);
  assert.equal(editor.connectMetroPath([0, 3, 4], 0, [from, next]), 0);
  assert.deepEqual(stationNodeIds(editor, 0), [4, 3, 0, 1, 2]);
  const doc = JSON.parse(JSON.stringify(editor.draft));
  assert.deepEqual(doc.lines[0].controls['0:3'], from);
  const net = buildEditedNetwork(doc);
  const segment = net.metro.lineById.get(0).segments.find(s => s.from === 3 && s.to === 0);
  assert.deepEqual(segment.control, [...from].reverse());
  const track = metroTrackGeometry(doc.nodes, doc.stations, doc.lines).segments.find(s => s.key === '0:3');
  assertPointNear(curvePointAt(segment.curve, segment.curve.length * 0.7), curvePointAt(track.curve, track.curve.length * 0.3));
  editor.undo();
  assert.deepEqual(editor.draft.lines, before.lines);
  assert.deepEqual(editor.draft.stations, before.stations);
});

test('移动路口只平移该端的三次道路和轨道手柄', () => {
  const fixture = curveFixture();
  fixture.roads[0].control = cubic;
  fixture.roads[1].control = { x: 450, y: 80 };
  fixture.lines[0].controls = { '0:1': cubic.map(p => ({ x: p.x, y: p.y + 40 })) };
  const editor = createNetworkEditor(fixture);
  editor.moveNode(1, 320, 12);
  const draft = editor.draft;
  assert.deepEqual(draft.roads[0].control, [cubic[0], { x: cubic[1].x + 20, y: cubic[1].y + 12 }]);
  assert.deepEqual(draft.roads[1].control, fixture.roads[1].control);
  assert.deepEqual(draft.lines[0].controls['0:1'], [fixture.lines[0].controls['0:1'][0],
    { x: cubic[1].x + 20, y: cubic[1].y + 52 }]);
  editor.undo();
  assert.deepEqual(editor.draft.lines, fixture.lines);
  assert.deepEqual(editor.draft.roads, fixture.roads);
});

test('三次曲线拒绝共线反折和非有限手柄', () => {
  const editor = createNetworkEditor(curveFixture());
  assert.throws(() => editor.updateRoad(0, { control: [{ x: 203, y: 0 }, { x: -401, y: 0 }] }), /曲线/);
  assert.throws(() => editor.updateTrackCurve(0, 0, 1, [{ x: 100, y: 60 }, { x: 250, y: Infinity }]), /曲线/);
  assert.equal(editor.canUndo, false);
});

const endpointAngles = (a, b, c, controls) => {
  const left = createCurve(a, b, controls[0]);
  const right = createCurve(b, c, controls[1]);
  return [curvePointAt(left, left.length).angle, curvePointAt(right, 0).angle];
};

test('连续绘制自动顺接；草稿拖动共享端点手柄会更新两段且不改原预览', () => {
  const points = [{ x: 0, y: 0 }, { x: 300, y: 0 }, { x: 550, y: 140 }];
  const controls = smoothPathControls(points);
  assert.ok(controls.every(Array.isArray));
  assertNear(...endpointAngles(...points, controls));
  const before = structuredClone(controls);
  const adjusted = withDraftHandle(points, controls, 1, 0, { x: 390, y: 57 });
  assert.deepEqual(controls, before);
  assertNear(...endpointAngles(...points, adjusted));
  assert.notDeepEqual(adjusted, controls);
});

test('已建轨道只联动同线路相邻区段，分叉道路不联动', () => {
  const fixture = curveFixture();
  fixture.lines.push({ id: 1, name: 'M2', color: '#fbbf24', stationIds: [2, 1, 0], trainCount: 2 });
  const track = { kind: 'track', lineId: 1, from: 0, to: 1 };
  const trackControl = cubic.map(p => ({ x: p.x, y: p.y + 40 }));
  const changes = linkedCurveChanges(track, trackControl, fixture, { index: 1 });
  assert.equal(changes.length, 2);
  assert.deepEqual({ ...changes[1], control: null }, { kind: 'track', lineId: 1, from: 1, to: 2, control: null });
  assertNear(...endpointAngles(...fixture.nodes.map(n => ({ x: n.x, y: n.y + 40 })), changes.map(c => c.control)));
  assert.equal(linkedCurveChanges(track, cubic, fixture, { index: 0 }).length, 1);
  const road = { kind: 'road', id: 0 };
  assert.equal(linkedCurveChanges(road, cubic, fixture, { index: 1 }).length, 2);
  fixture.nodes.push({ id: 3, x: 300, y: 300 });
  fixture.roads.push({ ...fixture.roads[1], id: 2, to: 3 });
  assert.equal(linkedCurveChanges(road, cubic, fixture, { index: 1 }).length, 1);
});

test('常规弯道和匝道弯可以应用，急弯改为运行期限速', () => {
  const editor = createNetworkEditor(curveFixture());
  const a = nodeById(editor, 0);
  const b = nodeById(editor, 1);
  // 匝道常见的“先沿路再汇入”弯：最小半径远小于旧阈值（道路宽度 18px）。
  const merge = [{ x: 45, y: 90 }, { x: 270, y: 0 }];
  assert.ok(minimumCurveRadius(a, b, merge) < 18);
  assert.doesNotThrow(() => editor.updateRoad(0, { control: merge }));
  // 手柄远超弦长但无自交的扫掠弯也能应用（旧 8 倍弦长限制会拒绝）。
  const sweep = [{ x: 60, y: 700 }, { x: 240, y: 700 }];
  assert.doesNotThrow(() => editor.updateRoad(0, { control: sweep }));

  editor.updateRoad(0, { control: merge });
  const net = buildEditedNetwork(editor.draft);
  const curved = net.edges.find(e => e.roadId === 0);
  const straight = net.edges.find(e => e.roadId === 1);
  assert.ok(curved.curveVCap > 0 && curved.curveVCap < curved.speed);
  assert.equal(straight.curveVCap, undefined);
});

function loopFixture() {
  return {
    nodes: [{ id: 0, x: 0, y: 0 }, { id: 1, x: 300, y: 0 }, { id: 2, x: 150, y: 260 }],
    roads: [], stations: [], lines: [],
    homeColumns: [[0]], workColumns: [[2]]
  };
}

test('道路支持首尾闭合的环路，坐标首尾重合会复用路口', () => {
  const editor = createNetworkEditor(loopFixture());
  const ids = editor.addRoadPath([0, 1, 2, 0], 'local', [null, null, null]);
  assert.equal(ids.length, 3);
  assert.deepEqual(editor.draft.roads.map(r => [r.from, r.to]), [[0, 1], [1, 2], [2, 0]]);
  assert.doesNotThrow(() => buildEditedNetwork(editor.draft));

  // 用坐标画环：首尾坐标与既有路口重合时吸到该路口，不会多建节点。
  const points = createNetworkEditor(loopFixture());
  points.addRoadPath([{ x: 0, y: 0 }, { x: 300, y: 0 }, { x: 150, y: 260 }, { x: 0, y: 0 }], 'local', [null, null, null]);
  assert.equal(points.draft.nodes.length, 3);
  assert.equal(points.draft.roads.length, 3);
  assert.equal(points.draft.roads.at(-1).to, points.draft.roads[0].from);
  assert.doesNotThrow(() => buildEditedNetwork(points.draft));
});

test('道路环路仍拒绝中间重复路口和对角重叠', () => {
  const editor = createNetworkEditor(loopFixture());
  assert.throws(() => editor.addRoadPath([0, 1, 2, 1, 0], 'local', [null, null, null, null]), /不同的路口/);
  const before = structuredClone(editor.draft);
  assert.throws(() => editor.addRoadPath([0, 1, 2, 0], 'local', [null]), /控制点数量/);
  assert.deepEqual(editor.draft, before);
  assert.equal(editor.canUndo, false);
});

test('地铁线路支持首尾同站的闭合环路，且不能再延长', () => {
  const fixture = loopFixture();
  const editor = createNetworkEditor(fixture);
  editor.addRoadPath([0, 1, 2, 0], 'local', [null, null, null]);
  const lineId = editor.connectMetroPath([0, 1, 2, 0], null, [null, null, null]);
  const line = editor.draft.lines.find(l => l.id === lineId);
  assert.equal(line.stationIds.length, 4);
  assert.equal(line.stationIds[0], line.stationIds.at(-1));
  assert.doesNotThrow(() => buildEditedNetwork(editor.draft));

  const net = buildEditedNetwork(editor.draft);
  const runtime = net.metro.lineById.get(lineId);
  assert.equal(runtime.stationPositions.length, 4);
  assert.ok(runtime.length > 0);

  const stationIds = line.stationIds;
  assert.throws(() => editor.connectMetroPath([0, 1], lineId, [null]), /环路不能/);
  assert.throws(() => editor.updateLine(lineId, { stationIds: [stationIds[0], stationIds[1], stationIds[0]] }), /环路至少需要三个/);
  assert.throws(() => editor.connectMetroPath([0, 1, 0], null, [null, null]), /环路至少需要三个/);
});

function junctionFixture() {
  return {
    nodes: [{ id: 0, x: 0, y: 0 }, { id: 1, x: 300, y: 0 }, { id: 2, x: 0, y: 300 }],
    roads: [
      { id: 0, from: 0, to: 1, roadClass: 'local', speed: LOCAL_SPEED, walkable: true, lanes: 1 },
      { id: 1, from: 0, to: 2, roadClass: 'local', speed: LOCAL_SPEED, walkable: true, lanes: 1 }
    ],
    stations: [], lines: [], homeColumns: [[1]], workColumns: [[2]]
  };
}

test('端点吸附到已有道路时原子分段插入路口并连接', () => {
  const editor = createNetworkEditor(junctionFixture());
  const nodesBefore = editor.draft.nodes.length;
  const roadsBefore = editor.draft.roads.length;
  const [id] = editor.addRoadPath([1, { roadId: 1, x: 6, y: 150 }], 'local', [null]);
  const split = editor.draft.nodes.find(n => Math.abs(n.x) < 1e-6 && Math.abs(n.y - 150) < 1e-6);
  assert.ok(split, '应在道路上插入新路口');
  assert.equal(editor.draft.nodes.length, nodesBefore + 1);
  assert.equal(editor.draft.roads.length, roadsBefore + 2);
  const added = editor.draft.roads.find(r => r.id === id);
  assert.equal(added.from, 1);
  assert.equal(added.to, split.id);
  assert.doesNotThrow(() => buildEditedNetwork(editor.draft));
  // 拆分与新路是同一次提交，撤销一次全部回退。
  editor.undo();
  assert.equal(editor.draft.nodes.length, nodesBefore);
  assert.equal(editor.draft.roads.length, roadsBefore);
});

test('连续绘制大角度拐弯仍生成曲线，不再回退为直线', () => {
  const sharp = [{ x: 0, y: 0 }, { x: 300, y: 0 }, { x: 250, y: 90 }];
  const controls = smoothPathControls(sharp);
  assert.ok(controls.every(Array.isArray), '大角度拐弯两段都应是曲线');
  assertNear(...endpointAngles(...sharp, controls));
  // 180° 掉头同样给出 U 形曲线，而不是两段直线。
  const uturn = smoothPathControls([{ x: 0, y: 0 }, { x: 300, y: 0 }, { x: 0, y: 0 }]);
  assert.ok(uturn.every(Array.isArray));
  assert.notDeepEqual(uturn[0], uturn[1]);
});

function rhoFixture() {
  return {
    nodes: [
      { id: 0, x: 0, y: 0 }, { id: 1, x: 300, y: 0 },
      { id: 2, x: 300, y: 300 }, { id: 3, x: 0, y: 300 }
    ],
    roads: [], stations: [], lines: [], homeColumns: [[0]], workColumns: [[2]]
  };
}

test('点回中间路口形成ρ形折返，保留引线且可正常应用', () => {
  const editor = createNetworkEditor(rhoFixture());
  // A→B→C→D 后再回到 B：引线 A→B 保留，B→C→D→B 成环。
  const ids = editor.addRoadPath([0, 1, 2, 3, 1], 'local', [null, null, null, null]);
  assert.equal(ids.length, 4);
  assert.deepEqual(editor.draft.roads.map(r => [r.from, r.to]), [[0, 1], [1, 2], [2, 3], [3, 1]]);
  assert.equal(editor.draft.roads.filter(r => r.from === 1 || r.to === 1).length, 3);
  assert.doesNotThrow(() => buildEditedNetwork(editor.draft));

  // 环部分不足三段时拒绝，且不写入草稿。
  const short = createNetworkEditor(rhoFixture());
  const before = structuredClone(short.draft);
  assert.throws(() => short.addRoadPath([0, 1, 2, 1], 'local', [null, null, null]), /环路至少需要三个路口/);
  assert.deepEqual(short.draft, before);
  assert.equal(short.canUndo, false);
});

test('ρ形可用坐标回折到中间锚点并复用同一个路口', () => {
  const editor = createNetworkEditor(rhoFixture());
  editor.addRoadPath([
    { x: 40, y: 40 }, { x: 340, y: 40 }, { x: 340, y: 340 }, { x: 40, y: 340 }, { x: 340, y: 40 }
  ], 'local', [null, null, null, null]);
  assert.equal(editor.draft.nodes.length, 8);
  const roads = editor.draft.roads;
  assert.equal(roads.length, 4);
  assert.equal(roads.at(-1).to, roads[0].to);
  assert.equal(roads.at(-1).from, roads[2].to);
});

test('少车道道路按实际车道数收窄车行道与全路幅，不把车道撑宽', () => {
  const definition = {
    nodes: [{ id: 0, x: 0, y: 0 }, { id: 1, x: 300, y: 0 }],
    roads: [{
      id: 0, from: 0, to: 1, roadClass: 'arterial', speed: ARTERIAL_SPEED,
      lanes: 1, walkable: true
    }],
    stations: [], lines: [],
    homeColumns: [[0]], workColumns: [[1]]
  };
  const net = buildEditedNetwork(definition);
  const edge = net.edges.find(e => e.roadId === 0 && e.from === 0);
  const spec = ROAD_SPEC.arterial;
  assert.equal(edge.lanes, 1);
  // 1 条/方向的主干路只有 2×3.25m，不能仍按默认 4 车道画 13m。
  assert.ok(Math.abs(edge.width - 2 * spec.laneWidth) < 1e-9);
  assert.ok(Math.abs(edge.corridor - (edge.width + 2 * spec.sidewalk)) < 1e-9);
  assert.ok(edge.width < spec.width, '少车道道路的车行道必须比等级默认宽度窄');
  assert.equal(edge.laneCenters.length, 1);
  assert.ok(Math.abs(edge.laneCenters[0].offset - spec.laneWidth / 2) < 1e-9);
  assert.ok(Math.abs(edge.halfWidth - edge.width / 2) < 1e-9);
});

test('目的地随编辑保留、删除节点时清理，自定义路网可没有 destinations', () => {
  const editor = makeEditor();
  const destinations = editor.draft.destinations;
  assert.ok(destinations.length >= 6 && destinations.length <= 10);
  const target = destinations[0];
  const node = nodeById(editor, target.nodeId);

  editor.moveNode(node.id, node.x + 10, node.y + 10);
  assert.deepEqual(editor.draft.destinations, destinations, '移动路口不应改变目的地定义');
  assert.equal(editor.draft.destinations[0].nodeId, target.nodeId);

  editor.removeNode(target.nodeId);
  assert.equal(editor.draft.destinations.some(d => d.nodeId === target.nodeId), false);
  assert.equal(editor.draft.destinations.length, destinations.length - 1);

  const net = buildEditedNetwork(createDefaultNetworkDefinition());
  assert.equal(net.destinations.length, 9);
  for (const destination of net.destinations) {
    assert.ok(Number.isInteger(destination.nodeId) && net.nodes[destination.nodeId]);
    assert.ok(['market', 'school', 'park', 'leisure'].includes(destination.kind));
  }

  // 自定义路网（无 destinations）保持兼容。
  const custom = curveFixture();
  assert.equal(buildEditedNetwork(custom).destinations.length, 0);
  assert.equal(createNetworkEditor({ ...custom, destinations: 'bad' }).draft.destinations, undefined);

  const invalidKind = createDefaultNetworkDefinition();
  invalidKind.destinations[0].kind = 'shop';
  assert.throws(() => buildEditedNetwork(invalidKind), /目的地/);

  const duplicate = createDefaultNetworkDefinition();
  duplicate.destinations.push({ ...duplicate.destinations[0] });
  assert.throws(() => buildEditedNetwork(duplicate), /目的地/);

  const missingNode = createDefaultNetworkDefinition();
  missingNode.destinations[0].nodeId = 999999;
  assert.throws(() => buildEditedNetwork(missingNode), /目的地/);
});

// 密铺前的默认小城恰好 70 个路口；新街巷只追加编号，0–69 必须保持不变。
const BASE_NODE_COUNT = 70;

test('三臂以上地面路口自动设灯，编辑器勾选状态随之归一', () => {
  const editor = makeEditor();
  const groundDegree = id => editor.draft.roads.filter(road =>
    road.roadClass !== 'expressway' && road.roadClass !== 'ramp'
    && (road.from === id || road.to === id)).length;

  for (const node of editor.draft.nodes) {
    if (node.express) {
      assert.equal(node.signalized, false, '高架节点不设信号');
      continue;
    }
    assert.equal(node.signalized, groundDegree(node.id) >= 3,
      `地面路口 ${node.id} 应按臂数自动决定信号`);
  }

  // 界面明示关闭三臂路口的灯也会被归一回开灯，且不产生无效历史。
  const tee = editor.draft.nodes.find(n => !n.express && groundDegree(n.id) === 3);
  assert.ok(tee, '默认路网应保留三臂丁字口');
  const before = structuredClone(editor.draft.nodes.find(n => n.id === tee.id));
  editor.updateNode(tee.id, { signalized: false });
  assert.equal(editor.draft.nodes.find(n => n.id === tee.id).signalized, true, '三臂路口不能关闭信号');
  assert.deepEqual(editor.draft.nodes.find(n => n.id === tee.id), before, '归一后不留下无效改动');
  assert.equal(editor.canUndo, false);

  // 一/两臂地面路口仍可显式设灯；高架节点仍然无灯。
  const arm2 = editor.draft.nodes.find(n => !n.express && groundDegree(n.id) === 2);
  assert.ok(arm2, '默认路网应保留两臂路口');
  editor.updateNode(arm2.id, { signalized: true });
  assert.equal(editor.draft.nodes.find(n => n.id === arm2.id).signalized, true);
  assert.doesNotThrow(() => buildEditedNetwork(editor.draft));
});

test('加密街巷连通无断头路、尺度合理，既有外廓与车站保持不变', () => {
  const definition = createDefaultNetworkDefinition();
  assert.doesNotThrow(() => buildEditedNetwork(structuredClone(definition)), '加密路网必须通过几何与需求校验');

  const ground = road => road.roadClass !== 'expressway' && road.roadClass !== 'ramp';
  const added = definition.nodes.filter(node => node.id >= BASE_NODE_COUNT);
  assert.ok(added.length >= 24, `至少新增 24 个街巷路口，实际 ${added.length}`);
  assert.ok(definition.roads.length >= 150, `地面路网应加密到 150 条以上，实际 ${definition.roads.length}`);

  const degree = new Map(definition.nodes.map(node => [node.id, 0]));
  const adjacency = new Map(definition.nodes.map(node => [node.id, []]));
  for (const road of definition.roads.filter(ground)) {
    degree.set(road.from, degree.get(road.from) + 1);
    degree.set(road.to, degree.get(road.to) + 1);
    adjacency.get(road.from).push(road.to);
    adjacency.get(road.to).push(road.from);
  }

  // 新街巷不能是断头路：每个新路口至少接两条地面道路。
  for (const node of added) {
    assert.equal(node.express, false, `新街巷路口 ${node.id} 不能落在高架层`);
    assert.ok(degree.get(node.id) >= 2, `新街巷路口 ${node.id} 只有 ${degree.get(node.id)} 条道路，不能形成断头路`);
  }

  // 全城地面路口保持一张连通图，新街巷都能走到老城中心。
  const base = definition.nodes[0].id;
  const seen = new Set([base]);
  for (const id of seen) for (const next of adjacency.get(id)) seen.add(next);
  assert.ok(definition.nodes.filter(node => !node.express).every(node => seen.has(node.id)),
    '所有地面路口应保持连通');

  // 街坊尺度：新增路段 120–800m，既不是装饰性碎路，也不是未细分的大街坊。
  const byId = new Map(definition.nodes.map(node => [node.id, node]));
  const addedRoads = definition.roads.filter(road => ground(road) && (road.from >= BASE_NODE_COUNT || road.to >= BASE_NODE_COUNT));
  assert.ok(addedRoads.length >= 40, `至少新增 40 条街巷路段，实际 ${addedRoads.length}`);
  for (const road of addedRoads) {
    const a = byId.get(road.from);
    const b = byId.get(road.to);
    const meters = Math.hypot(b.x - a.x, b.y - a.y) * M_PER_PX;
    assert.ok(meters >= 120 && meters <= 800, `${road.name} 路段 ${meters.toFixed(0)}m 超出 120–800m`);
  }

  // 外廓与既有锚点不被密铺改变：仍有 6–7km 跨度、16 站、9 个目的地和三座桥位。
  let span = 0;
  for (let i = 0; i < definition.nodes.length; i++) {
    for (let j = i + 1; j < definition.nodes.length; j++) {
      span = Math.max(span, Math.hypot(definition.nodes[i].x - definition.nodes[j].x,
        definition.nodes[i].y - definition.nodes[j].y) * M_PER_PX);
    }
  }
  assert.ok(span >= 6000 && span <= 7000, `城市最大节点距应保持 6–7km，实际 ${(span / 1000).toFixed(3)}km`);
  assert.equal(definition.stations.length, 16);
  assert.equal(definition.destinations.length, 9);
  for (const point of [[1240, 1285], [1240, 1535], [620, 1360], [2400, 1365], [1600, 1235], [1240, 1120]]) {
    const node = definition.nodes.find(n => n.x === point[0] && n.y === point[1]);
    assert.ok(node && node.id < BASE_NODE_COUNT, `桥头与车站路口 ${point.join(',')} 必须保持原编号`);
  }
});
