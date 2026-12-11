import test from 'node:test';
import assert from 'node:assert/strict';

import { ALL_RED, GREEN } from '../src/simulation/constants.js';
import { buildEditedNetwork } from '../src/simulation/network-editor.js';
import { createNavigation } from '../src/simulation/navigation.js';
import { createRouter } from '../src/simulation/routing.js';
import { createSimulation } from '../src/simulation/simulation.js';
import { mulberry32 } from '../src/simulation/utils.js';
import { trafficLevel, trafficLevelFor, trafficStrip, routeTrafficChunks } from '../src/render/navigation-overlay.js';

const SPEED = 40 / 3.6;

function close(actual, expected, epsilon = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} 与 ${expected} 相差过大`);
}

// 0 → 1 → 2 为较短北线，0 → 3 → 2 为较长南线；额外节点 9 与任何道路不连通。
function twoRoutes(extraNodes = []) {
  return {
    nodes: [
      { id: 0, x: 0, y: 100 },
      { id: 1, x: 200, y: 20 },
      { id: 2, x: 400, y: 100 },
      { id: 3, x: 200, y: 220 },
      ...extraNodes
    ],
    roads: [
      { id: 0, from: 0, to: 1, roadClass: 'local', speed: SPEED, walkable: true },
      { id: 1, from: 1, to: 2, roadClass: 'local', speed: SPEED, walkable: true },
      { id: 2, from: 0, to: 3, roadClass: 'local', speed: SPEED, walkable: true },
      { id: 3, from: 3, to: 2, roadClass: 'local', speed: SPEED, walkable: true }
    ],
    stations: [],
    lines: [],
    homeColumns: [[0]],
    workColumns: [[2]]
  };
}

// 1 → 3 → 2 与 1 → 4 → 2 两条支线只相差几个百分点的行程时间。
function fork() {
  return {
    nodes: [
      { id: 0, x: 0, y: 100 },
      { id: 1, x: 200, y: 100 },
      { id: 2, x: 600, y: 100 },
      { id: 3, x: 400, y: 20 },
      { id: 4, x: 400, y: 200 }
    ],
    roads: [
      { id: 0, from: 0, to: 1, roadClass: 'local', speed: SPEED, walkable: true },
      { id: 1, from: 1, to: 3, roadClass: 'local', speed: SPEED, walkable: true },
      { id: 2, from: 3, to: 2, roadClass: 'local', speed: SPEED, walkable: true },
      { id: 3, from: 1, to: 4, roadClass: 'local', speed: SPEED, walkable: true },
      { id: 4, from: 4, to: 2, roadClass: 'local', speed: SPEED, walkable: true }
    ],
    stations: [],
    lines: [],
    homeColumns: [[0]],
    workColumns: [[2]]
  };
}

const edgeOf = (net, from, to) => net.edgeMap.get(net.key(from, to));

test('驾车寻路的同优先级候选保留入队顺序', () => {
  const net = buildEditedNetwork(twoRoutes());
  const router = createRouter(net);
  const starts = net.outgoing.get(0);
  const first = starts[0].to;
  const second = starts[1].to;
  assert.deepEqual(router.findRoute(0, 2, () => 1).nodes, [0, first, 2]);
  starts.reverse();
  assert.deepEqual(router.findRoute(0, 2, () => 1).nodes, [0, second, 2]);
});

// 分叉测试只关心选路，不需要三臂路口的信号等待；实例创建前关闭运行时信号。
function unsignalizedNet(definition) {
  const net = buildEditedNetwork(definition);
  for (const node of net.nodes) {
    if (!node.express) node.signalized = false;
  }
  return net;
}

test('驾车估时只为受信号控制的路口计入基础等待，右转不等待', () => {
  const nodes = [
    { id: 0, x: 0, y: -200 }, { id: 1, x: 0, y: 0, signalized: false },
    { id: 2, x: 0, y: 200 }, { id: 3, x: -200, y: 0 }
  ];
  const makeNet = (degree, signalized = false) => {
    const net = buildEditedNetwork({
      nodes: nodes.map(n => n.id === 1 ? { ...n, signalized } : n),
      roads: [0, 2, 3].slice(0, degree).map((to, id) => ({
        id, from: 1, to, roadClass: 'local', speed: SPEED, walkable: true
      })),
      stations: [], lines: [], homeColumns: [[0]], workColumns: [[2]]
    });
    // 运行期开关是唯一真源：旧地图即使带着停牌规则，也按实例创建前的节点状态计算。
    net.nodes[1].signalized = signalized;
    return net;
  };
  function waitingTime(net, to) {
    const from = edgeOf(net, 0, 1);
    const out = edgeOf(net, 1, to);
    const conn = net.getConnector(from.id, out.id);
    return createNavigation(net).estimateRoute(0, [1, to]) - from.length / from.speed
      - out.length / out.speed - conn.len / Math.min(conn.vCap, out.speed);
  }
  close(waitingTime(makeNet(2), 2), 0);
  const threeArmSignal = makeNet(3, true);
  assert.equal(threeArmSignal.nodes[1].degree, 3);
  close(waitingTime(threeArmSignal, 2), (GREEN + 2 * ALL_RED) ** 2 / (4 * (GREEN + ALL_RED)));
  close(waitingTime(threeArmSignal, 3), 0, 1e-9);
  close(waitingTime(makeNet(3, false), 2), 0, 1e-9);
});

test('拥堵图层按相对自由流的延迟分级', () => {
  const edge = { length: 100, speed: 10 };
  assert.equal(trafficLevel(edge, 0), 0);
  assert.equal(trafficLevel(edge, 2.49), 0);
  assert.equal(trafficLevel(edge, 2.5), 1);
  assert.equal(trafficLevel(edge, 7.49), 1);
  assert.equal(trafficLevel(edge, 7.5), 2);
});

test('没有实时采样时路况分级返回空值，不能误判成绿色畅通', () => {
  const edge = { id: 3, length: 100, speed: 10 };
  assert.equal(trafficLevelFor(edge, null), null);
  assert.equal(trafficLevelFor(edge, { delays: [] }), null);
  assert.equal(trafficLevelFor(edge, { delays: [0, 0, 0, 1.5] }), 0);
});

test('路况条贴着本方向车行道右缘，不会压在道路中心', () => {
  const net = buildEditedNetwork(twoRoutes());
  const edge = edgeOf(net, 0, 1);
  // 请求 3px 屏幕宽；物理车行道只有 2×3m 支路，条带必须收进外侧车道到路缘的带内。
  const requested = 3;
  const strip = trafficStrip(edge, requested);
  const lane = edge.laneCenters[0];
  assert.ok(strip.width <= edge.laneWidth / 2 + 1e-9, '条带不能宽于外侧车道的半宽');
  // 内车道中心回退车道偏移得到道路中线，再量条带中线的横向偏移。
  const center = { x: lane.ax + edge.uy * lane.offset, y: lane.ay - edge.ux * lane.offset };
  const lateral = (strip.x0 - center.x) * -edge.uy + (strip.y0 - center.y) * edge.ux;
  close(lateral, edge.halfWidth - strip.width / 2);
  assert.ok(lateral > lane.offset, '条带必须在外侧车道之外');
  assert.ok(lateral + strip.width / 2 <= edge.halfWidth + 1e-9, '条带不能越出路缘');
  const stripLength = Math.hypot(strip.x1 - strip.x0, strip.y1 - strip.y0);
  const laneLength = Math.hypot(lane.ex - lane.ax, lane.ey - lane.ay);
  close(stripLength, laneLength);

  // 双向：反向路段也贴自己的右缘，且在各自行驶方向的外侧。
  const reverse = edgeOf(net, 1, 0);
  const back = trafficStrip(reverse, requested);
  const backLane = reverse.laneCenters[0];
  const backCenter = {
    x: backLane.ax + reverse.uy * backLane.offset,
    y: backLane.ay - reverse.ux * backLane.offset
  };
  const backLateral = (back.x0 - backCenter.x) * -reverse.uy + (back.y0 - backCenter.y) * reverse.ux;
  close(backLateral, reverse.halfWidth - back.width / 2);
  assert.ok(backLateral > backLane.offset, '反向条带也必须在外侧车道之外');
});

test('手动导航路线按路段和同一实时路况快照分段染色，无数据保持中性', () => {
  const net = buildEditedNetwork(twoRoutes());
  const nav = createNavigation(net);
  const route = nav.plan(0, 2);
  assert.equal(route.edges.length, 2);
  const [first, second] = route.edges;
  const delays = new Array(net.edges.length).fill(0);
  delays[first.id] = first.length / first.speed * 0.5;
  delays[second.id] = second.length / second.speed;
  const chunks = routeTrafficChunks(net, route, { delays });
  assert.deepEqual(chunks.map(chunk => chunk.level), [1, 2]);
  assert.deepEqual(chunks[0].points.at(-1), chunks[1].points[0], '相邻染色段必须共点');
  assert.deepEqual(routeTrafficChunks(net, route, null).map(chunk => chunk.level), [null, null]);
});

test('双路线自由流走较短路线，排队后改走备选，排队消失后恢复', () => {
  const net = buildEditedNetwork(twoRoutes());
  const nav = createNavigation(net);
  const free = nav.plan(0, 2);
  assert.deepEqual(free.nodes, [0, 1, 2]);
  assert.deepEqual(free.edges.map(e => e.id), [edgeOf(net, 0, 1).id, edgeOf(net, 1, 2).id]);

  // 最优路径的估时与逐段估算一致。
  close(free.seconds, nav.estimateRoute(0, [1, 2]));
  close(nav.estimateRemaining({
    edgeId: edgeOf(net, 0, 1).id, s: 0, route: free.nodes.slice(1), destination: 2
  }), free.seconds);

  nav.publish(10, [{ edgeId: edgeOf(net, 0, 1).id, count: 20, oldestWait: 10 }]);
  const congested = nav.plan(0, 2);
  const traffic = nav.roadTraffic();
  assert.equal(traffic.time, 10);
  const north = edgeOf(net, 0, 1);
  assert.ok(traffic.delays[north.id] > 0);
  assert.equal(traffic.delays[edgeOf(net, 1, 0).id], 0);
  close(traffic.delays[north.id], nav.estimateRoute(0, [1, 2]) - free.seconds);
  assert.strictEqual(traffic, nav.roadTraffic());
  assert.throws(() => { traffic.delays[north.id] = 0; }, TypeError);
  assert.deepEqual(congested.nodes, [0, 3, 2]);
  close(congested.seconds, nav.estimateRoute(0, [3, 2]));
  assert.ok(nav.estimateRoute(0, [1, 2]) > congested.seconds, '北线排队后应慢于备选路线');

  // 没有新的观测时发布一次空快照，排队与绕路建议一起消失。
  nav.publish(20, []);
  assert.deepEqual(nav.plan(0, 2).nodes, [0, 1, 2]);
});

test('实测样本按数量折算，并在半衰期后逐步衰减', () => {
  const net = buildEditedNetwork(twoRoutes());
  const nav = createNavigation(net);
  const base = nav.estimateRoute(0, [1, 2]);
  const edge = edgeOf(net, 0, 1);
  const freeTime = edge.length / edge.speed;
  const measuredDelay = 20;
  const elapsed = freeTime + measuredDelay;

  nav.recordTraversal(edge.id, elapsed, 0, 100, false);
  nav.publish(100, []);
  const sparse = nav.estimateRoute(0, [1, 2]) - base;
  assert.ok(sparse > 0, '单次实测应产生延迟估计');
  assert.ok(sparse < measuredDelay / 2, '样本稀少时不应直接采信全部延迟');

  nav.recordTraversal(edge.id, elapsed, 0, 100, false);
  nav.recordTraversal(edge.id, elapsed, 0, 100, false);
  nav.publish(100, []);
  const full = nav.estimateRoute(0, [1, 2]) - base;
  close(full, measuredDelay, 1e-6);
  close(sparse, full / 3, 1e-6);
  assert.ok(nav.plan(0, 2).nodes[1] === 3, '实测拥堵后应绕开被测路段');

  // 半衰期 30 秒：30 秒后剩一半，60 秒后剩四分之一。
  nav.publish(130, []);
  close(nav.estimateRoute(0, [1, 2]) - base, full / 2, 1e-6);
  nav.publish(160, []);
  close(nav.estimateRoute(0, [1, 2]) - base, full / 4, 1e-6);
  assert.deepEqual(nav.plan(0, 2).nodes, [0, 1, 2], '延迟衰减后应恢复较短路线');
});

test('单方向实测与排队不影响反向估时和反向选路', () => {
  const net = buildEditedNetwork(twoRoutes());
  const nav = createNavigation(net);
  const forwardBase = nav.estimateRoute(0, [1, 2]);
  const reverseBase = nav.estimateRoute(2, [1, 0]);
  const edge = edgeOf(net, 0, 1);
  const elapsed = edge.length / edge.speed + 20;

  for (let i = 0; i < 3; i++) nav.recordTraversal(edge.id, elapsed, 0, 50, false);
  nav.publish(50, []);

  assert.ok(nav.estimateRoute(0, [1, 2]) > forwardBase + 19, '北向应计入实测延迟');
  assert.equal(nav.estimateRoute(2, [1, 0]), reverseBase, '反向使用另一组有向路段');
  assert.deepEqual(nav.plan(0, 2).nodes, [0, 3, 2]);
  assert.deepEqual(nav.plan(2, 0).nodes, [2, 1, 0], '反向仍应选择较短的北线');
});

test('不可达、缺少路段或编号无效时导航返回空而不是伪路线', () => {
  const net = buildEditedNetwork(twoRoutes([{ id: 9, x: 800, y: 500 }]));
  const nav = createNavigation(net);
  const north = edgeOf(net, 0, 1);

  assert.equal(nav.plan(0, 9), null);
  assert.equal(nav.plan(9, 0), null);
  assert.equal(nav.plan(0, 999), null);
  assert.equal(nav.plan(0, '2'), null);
  assert.equal(nav.plan(0, 'length'), null);
  assert.deepEqual(nav.plan(0, 0), { nodes: [0], edges: [], freeFlow: 0, seconds: 0 });
  assert.equal(nav.estimateRoute(0, [9]), null);
  assert.equal(nav.estimateRemaining({ edgeId: north.id, s: 0, route: [9], destination: 9 }), null);
  assert.equal(nav.suggestReroute({ edgeId: north.id, route: [1, 9], destination: 9 }), null);
});

test('最优路线收益不足阈值时不建议换路，拥堵拉大收益后才换路', () => {
  const net = unsignalizedNet(fork());
  const nav = createNavigation(net);
  const om = edgeOf(net, 0, 1);
  const mp = edgeOf(net, 1, 3);

  assert.deepEqual(nav.plan(0, 2).nodes, [0, 1, 3, 2]);
  const shorter = nav.estimateRoute(1, [3, 2]);
  const slightlyLonger = nav.estimateRoute(1, [4, 2]);
  assert.ok(slightlyLonger > shorter, '备选支线确实更长');
  assert.ok(slightlyLonger - shorter < slightlyLonger * 0.12, '两条支线的收益不足 12%');

  // 当前在较长支线（1 → 4 → 2），收益不足 12%，不应换路。
  assert.equal(nav.suggestReroute({ edgeId: om.id, route: [1, 4, 2], destination: 2 }), null);
  // 已经在最优支线时同样不返回建议。
  assert.equal(nav.suggestReroute({ edgeId: om.id, route: [1, 3, 2], destination: 2 }), null);

  nav.publish(10, [{ edgeId: mp.id, count: 25, oldestWait: 5 }]);
  assert.ok(nav.estimateRoute(1, [3, 2]) > nav.estimateRoute(1, [4, 2]) + 30, '排队应显著拉大短支线代价');
  const suggestion = nav.suggestReroute({ edgeId: om.id, route: [1, 3, 2], destination: 2 });
  assert.ok(suggestion, '短支线排队后应给出换路建议');
  assert.deepEqual(suggestion.nodes, [1, 4, 2]);
  assert.equal(nav.suggestReroute({ edgeId: om.id, route: [1, 4, 2], destination: 2 }), null);
});

test('车辆临近分叉时实际采用拥堵绕行，途中估时包含当前路线和过口进度', () => {
  const net = unsignalizedNet(fork());
  const sim = createSimulation({ network: net, random: mulberry32(1) });
  sim.reset();
  for (const p of sim.people) {
    p.morningDepart = p.id === 1 ? 0.1 : 590;
    p.eveningBase = 590;
  }
  sim.step(0.1);
  const snapshot = sim.createSnapshot();
  const near = edgeOf(net, 0, 1);
  const blocked = edgeOf(net, 1, 3);
  assert.deepEqual(snapshot.cars[0].route, [1, 3, 2]);
  snapshot.cars[0].s = near.length - 35;
  snapshot.cars[0].planTime = 0;
  snapshot.navigation.traffic.queues[blocked.id] = 60;

  const loaded = createSimulation({ network: net, snapshot });
  assert.deepEqual(loaded.planDrive(0, 2).nodes, [0, 1, 4, 2]);
  const car = loaded.cars[0];
  const before = loaded.estimateDriveRemaining(car);
  loaded.step(0.1);
  assert.deepEqual(car.route, [1, 4, 2]);
  assert.ok(loaded.estimateDriveRemaining(car) < before - 20);
  const nextPlanTime = car.planTime;
  assert.ok(nextPlanTime >= loaded.time + 8);

  while (!car.cross && loaded.time < 30) loaded.step(0.1);
  assert.equal(car.cross?.toEdgeId, edgeOf(net, 1, 4).id);
  const crossingPlanTime = car.planTime;
  const crossingETA = loaded.estimateDriveRemaining(car);
  assert.ok(Number.isFinite(crossingETA) && crossingETA > 0);
  while (car.cross && loaded.time < 40) loaded.step(0.1);
  assert.equal(car.edge, edgeOf(net, 1, 4).id);
  assert.equal(car.planTime, crossingPlanTime, '换边不得清除改道冷却时间');
  assert.ok(loaded.estimateDriveRemaining(car) < crossingETA);
});

test('导航沿曲线车道采样，连接停止线之间的实际车道', () => {
  const definition = twoRoutes();
  definition.roads[0].control = { x: 110, y: -130 };
  const net = buildEditedNetwork(definition);
  const edge = edgeOf(net, 0, 1);
  const [chunk] = routeTrafficChunks(net, { nodes: [edge.from, edge.to], edges: [edge] });
  assert.ok(chunk.points.length > 4);
  assert.ok(chunk.points.some(point => point.y < 0));
  for (const [p, s] of [[chunk.points[1], 0], [chunk.points.at(-2), edge.length]]) {
    const expected = net.lanePointAt(edge, s);
    close(p.x, expected.x);
    close(p.y, expected.y);
  }
});
