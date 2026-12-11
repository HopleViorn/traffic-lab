import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COLLECTOR_SPEED, CROSSWALK_W, CURB_PAD, M_PER_PX, ROAD_SPEC, isGroundRoadClass
} from '../src/simulation/constants.js';
import { createNetwork } from '../src/simulation/network.js';
import { createSimulation } from '../src/simulation/simulation.js';
import { createPathLayer } from '../src/render/paths.js';
import { draftStationExitsForStations, isGroundArm, junctionLayout } from '../src/simulation/walk.js';
import { mulberry32 } from '../src/simulation/utils.js';

const GROUND = new Set(['local', 'collector', 'arterial']);
const STAR_RADIUS = 200;

function starDefinition(count, { radius = STAR_RADIUS, halfWidths, walkable = [] } = {}) {
  const nodes = [{ id: 0, x: 0, y: 0, gx: null, gy: null, express: false, signalized: true }];
  const roads = [];
  for (let i = 0; i < count; i++) {
    const angle = Math.PI * 2 * i / count;
    nodes.push({
      id: i + 1,
      x: Math.cos(angle) * radius,
      y: Math.sin(angle) * radius,
      gx: null, gy: null, express: false, signalized: false
    });
    const roadClass = halfWidths?.[i] === 13 ? 'arterial' : 'local';
    roads.push({
      id: i, from: 0, to: i + 1, roadClass,
      speed: roadClass === 'arterial' ? 60 / 3.6 : 40 / 3.6,
      lanes: ROAD_SPEC[roadClass].lanes, walkable: walkable[i] !== false
    });
  }
  return {
    nodes, roads,
    stations: [{ id: 0, nodeId: 0, name: '中心' }],
    lines: [],
    homeColumns: [[1]], workColumns: [[Math.max(1, count)]]
  };
}

function crossDefinition({ station = true } = {}) {
  const nodes = [
    { id: 0, x: 0, y: 0, gx: null, gy: null, express: false, signalized: true },
    { id: 1, x: -200, y: 0, gx: null, gy: null, express: false, signalized: false },
    { id: 2, x: 0, y: -200, gx: null, gy: null, express: false, signalized: false },
    { id: 3, x: 200, y: 0, gx: null, gy: null, express: false, signalized: false },
    { id: 4, x: 0, y: 200, gx: null, gy: null, express: false, signalized: false }
  ];
  const roads = [[1, 0], [2, 0], [3, 0], [4, 0]].map(([a, b], id) => ({
    id, from: a, to: b, roadClass: 'local', speed: 40 / 3.6, lanes: 1, walkable: true
  }));
  return {
    nodes, roads,
    stations: station ? [{ id: 0, nodeId: 0, name: '中心' }] : [],
    lines: [],
    homeColumns: [[1]], workColumns: [[3]]
  };
}

function metroDefinition() {
  const nodes = [
    { id: 0, x: 0, y: 0, gx: null, gy: null, express: false, signalized: true },
    { id: 1, x: -300, y: 0, gx: null, gy: null, express: false, signalized: false },
    { id: 2, x: 0, y: -300, gx: null, gy: null, express: false, signalized: false },
    { id: 3, x: 300, y: 0, gx: null, gy: null, express: false, signalized: false },
    { id: 4, x: 0, y: 300, gx: null, gy: null, express: false, signalized: false },
    { id: 5, x: 600, y: 0, gx: null, gy: null, express: false, signalized: false }
  ];
  const roads = [
    [0, 1], [0, 2], [0, 3], [0, 4], [3, 5]
  ].map(([a, b], id) => ({
    id, from: a, to: b, roadClass: 'local', speed: 20 / 3.6, lanes: 1, walkable: true
  }));
  return {
    nodes, roads,
    stations: [{ id: 0, nodeId: 0, name: '中心' }, { id: 1, nodeId: 5, name: '东' }],
    lines: [{ id: 0, name: 'M1', color: '#38bdf8', stationIds: [0, 1], trainCount: 2 }],
    homeColumns: [[1]], workColumns: [[5]],
    // 这个 fixture 专门验证地铁接驳；真实步速下必须把停车接驳代价调高，
    // 才能稳定选中地铁，产品默认值不因此改变。
    parkingSeconds: 1800
  };
}

function groundArms(net, nodeId) {
  return (net.outgoing.get(nodeId) || []).filter(e => GROUND.has(e.roadClass));
}

function nodeClearance(net) {
  const limits = new Map();
  for (const node of net.nodes) {
    if (node.express) continue;
    const arms = groundArms(net, node.id);
    if (!arms.length) continue;
    limits.set(node.id, Math.min(...arms.map(e => e.halfWidth)) + CURB_PAD);
  }
  return limits;
}

function sampleSegment(a, b, steps = 24) {
  const out = [];
  for (let i = 0; i <= steps; i++) {
    out.push({ x: a.x + (b.x - a.x) * i / steps, y: a.y + (b.y - a.y) * i / steps });
  }
  return out;
}

function assertClearOfCenters(net, points, message) {
  const limits = nodeClearance(net);
  for (const node of net.nodes) {
    const limit = limits.get(node.id);
    if (limit == null) continue;
    for (const p of points) {
      const d = Math.hypot(p.x - node.x, p.y - node.y);
      assert.ok(d >= limit - 0.5, `${message}：点 (${p.x.toFixed(1)},${p.y.toFixed(1)}) 进入路口 ${node.id} 中心区`);
    }
  }
}

// 正交路口按最小半宽、斜向圆形铺装按最大半宽检查整条步行边。
function assertClearOfPavement(net) {
  for (const node of net.nodes) {
    if (node.express) continue;
    const arms = groundArms(net, node.id);
    if (!arms.length) continue;
    const oblique = arms.some(e => e.ux !== 0 && e.uy !== 0);
    const half = oblique
      ? Math.max(...arms.map(e => e.halfWidth))
      : Math.min(...arms.map(e => e.halfWidth));
    const limit = half + CURB_PAD;
    for (const arc of net.walk.arcs) {
      const a = net.walk.nodes[arc.from];
      const b = net.walk.nodes[arc.to];
      for (const pt of sampleSegment(a, b, 12)) {
        const d = Math.hypot(pt.x - node.x, pt.y - node.y);
        assert.ok(d >= limit - 0.5,
          `步行边 ${arc.id}(${arc.kind}) 进入路口 ${node.id} 铺装区`);
      }
    }
  }
}

// 与 walk.js 同口径的线段-车行带相交检查，用来独立验证结果。
function segmentHitsArm(a, b, node, arm, length) {
  const local = (p) => {
    const dx = p.x - node.x;
    const dy = p.y - node.y;
    return { along: dx * arm.ux + dy * arm.uy, side: dx * -arm.uy + dy * arm.ux };
  };
  const p = local(a);
  const q = local(b);
  const limit = arm.halfWidth + CURB_PAD - 0.05;
  let t0 = 0;
  let t1 = 1;
  for (const [origin, delta, min, max] of [
    [p.along, q.along - p.along, 0, length],
    [p.side, q.side - p.side, -limit, limit]
  ]) {
    if (Math.abs(delta) < 1e-9) {
      if (origin < min || origin > max) return false;
      continue;
    }
    let u0 = (min - origin) / delta;
    let u1 = (max - origin) / delta;
    if (u0 > u1) [u0, u1] = [u1, u0];
    t0 = Math.max(t0, u0);
    t1 = Math.min(t1, u1);
    if (t0 > t1) return false;
  }
  return t1 - t0 > 1e-6;
}

function assertNoLaneCutting(net) {
  const arms = [];
  for (const node of net.nodes) {
    if (node.express) continue;
    for (const e of groundArms(net, node.id)) {
      arms.push({ node, e, length: e.lenPx });
    }
  }
  for (const arc of net.walk.arcs) {
    const a = net.walk.nodes[arc.from];
    const b = net.walk.nodes[arc.to];
    for (const { node, e, length } of arms) {
      if (arc.kind === 'crosswalk' && e.roadId === arc.roadId) continue;
      assert.equal(segmentHitsArm(a, b, node, e, length), false,
        `步行边 ${arc.id}(${arc.kind}) 落在道路 ${e.roadId} 的车行带内`);
    }
  }
}

test('每条可步行道路有两条独立人行道，每侧都有显式双向弧', () => {
  const net = createNetwork(starDefinition(4));
  const walk = net.walk;
  const roads = net.edges.filter(e =>
    GROUND.has(e.roadClass) && e.walkable && e.id % 2 === 0);
  assert.ok(roads.length > 0);

  assert.equal(walk.roadSides.length, roads.length * 2);
  assert.equal(walk.arcs.filter(a => a.kind === 'sidewalk').length, roads.length * 4);

  for (const edge of roads) {
    const sides = walk.roadSides.filter(s => s.roadId === edge.roadId);
    assert.equal(sides.length, 2, `道路 ${edge.roadId} 应有两条人行道`);
    const a = net.nodes[edge.from];
    const left = { x: -edge.uy, y: edge.ux };
    const offsets = sides.map(side => {
      const p = walk.nodes[side.from];
      return (p.x - a.x) * left.x + (p.y - a.y) * left.y;
    }).sort((x, y) => x - y);
    assert.ok(offsets[0] < -ROAD_SPEC[edge.roadClass].width / 2);
    assert.ok(offsets[1] > ROAD_SPEC[edge.roadClass].width / 2);

    for (const side of sides) {
      const arcs = walk.arcs.filter(a => a.kind === 'sidewalk' && a.roadId === edge.roadId && a.side === side.side);
      assert.equal(arcs.length, 2, `道路 ${edge.roadId} ${side.side} 侧必须有两个方向的弧`);
      const [forward, backward] = arcs;
      assert.equal(forward.from, side.from);
      assert.equal(forward.to, side.to);
      assert.equal(backward.from, side.to);
      assert.equal(backward.to, side.from);
      assert.notEqual(forward.id, backward.id);
    }
  }
});

test('转弯、横穿和整条步行路径都不切路口中心，横穿边保持垂直', () => {
  const net = createNetwork(crossDefinition());
  const walk = net.walk;

  for (const arc of walk.arcs) {
    const a = walk.nodes[arc.from];
    const b = walk.nodes[arc.to];
    assertClearOfCenters(net, sampleSegment(a, b), `步行边 ${arc.id}(${arc.kind})`);
  }

  for (const cw of walk.crosswalks) {
    const dx = cw.b.x - cw.a.x;
    const dy = cw.b.y - cw.a.y;
    assert.ok(Math.abs(dx * cw.ux + dy * cw.uy) < 1e-6, '横穿边必须垂直于道路');
    assert.ok(Math.hypot(dx, dy) > cw.halfWidth, '横穿边必须横跨整条车行道');
    const center = net.nodes[cw.nodeId];
    const mid = { x: (cw.a.x + cw.b.x) / 2, y: (cw.a.y + cw.b.y) / 2 };
    assert.ok(Math.hypot(mid.x - center.x, mid.y - center.y) > cw.halfWidth + CURB_PAD - 0.5);
  }

  const path = walk.pathBetweenNodes(1, 2);
  assert.ok(path, '相邻路臂之间应能通过街角绕行');
  assert.ok(path.points.length >= 3);
  assertClearOfCenters(net, path.points, '转弯路径');
});

test('地铁计划、导航与实际推进共用同一路段和选中的出口', () => {
  const sim = createSimulation({ network: createNetwork(metroDefinition()), random: mulberry32(2) });
  sim.reset();
  const [rider] = sim.people;
  rider.morningDepart = 0.1;
  const plan = sim.metroPlanner.plan(rider.home, rider.work, { requireRide: true });
  assert.ok(plan);
  assert.equal(plan.rides.length, 1);

  const station = sim.net.metro.stationById.get(plan.rides[0].from);
  assert.ok(station.exits.length >= 3, '十字路口车站应有多个街角出口');
  assert.ok(plan.accessExit && plan.egressExit);
  assert.ok(station.exits.includes(plan.accessExit));

  // 计划时间按走到出口的完整成本取最小，而不是从路口中心直线穿过。
  for (const exit of station.exits) {
    const candidate = sim.net.walk.pathToExit(rider.home, exit);
    assert.ok(candidate.seconds >= plan.accessSeconds - 1e-9);
  }
  assert.deepEqual(plan.accessPath.at(-1), { x: plan.accessExit.x, y: plan.accessExit.y });
  assert.deepEqual(plan.egressPath[0], { x: plan.egressExit.x, y: plan.egressExit.y });
  assert.ok(Math.hypot(plan.accessExit.x - station.x, plan.accessExit.y - station.y) > 1,
    '出口不能退化成站厅/轨道锚点');

  const layer = createPathLayer(sim);
  assert.deepEqual(layer.build(rider), []);
  sim.step(0.1);
  assert.equal(rider.state, 'walking_to_station');
  assert.equal(rider.metroPlan, plan);
  const legs = layer.build(rider);
  const walks = legs.filter(l => l.kind === 'walk');
  const metros = legs.filter(l => l.kind === 'metro');
  const destStation = sim.net.metro.stationById.get(plan.rides.at(-1).to);
  assert.equal(walks.length, 2);
  // 步行段在街角出口之后补上站厅连接，和地铁段端点是同一点；地铁段本身不被并入步行。
  assert.deepEqual(walks[0].pts.at(-2), { x: plan.accessExit.x, y: plan.accessExit.y });
  assert.deepEqual(walks[0].pts.at(-1), { x: station.x, y: station.y });
  assert.deepEqual(walks[1].pts[0], { x: destStation.x, y: destStation.y });
  assert.deepEqual(legs[0].pts.at(-1), metros[0].pts[0], '进站步行终点应接上地铁起点');
  assert.deepEqual(metros.at(-1).pts.at(-1), legs.at(-1).pts[0], '地铁终点应接上出站步行起点');
  assert.ok(Math.hypot(walks[0].pts.at(-1).x - walks[1].pts[0].x,
    walks[0].pts.at(-1).y - walks[1].pts[0].y) > 1, '两段步行不应被误连在一起');

  let queued = false;
  let egressStart = null;
  // 真实步速 1.4m/s 下 300m 接驳就要 200s+，再等车、乘车和出站步行：
  // 有界窗口取 1200s（单人物料，不按整天时钟跑）。
  for (let i = 0; i < 12000; i++) {
    sim.step(0.1);
    if (!queued && rider.state === 'waiting') {
      assert.ok(Math.hypot(rider.x - plan.accessExit.x, rider.y - plan.accessExit.y) < 1e-6);
      assert.ok(Math.hypot(rider.walk.pts.at(-1).x - plan.accessExit.x,
        rider.walk.pts.at(-1).y - plan.accessExit.y) < 1e-6);
      queued = true;
    }
    if (egressStart == null && rider.state === 'walking_to_dest' && rider.leg === 'morning') {
      egressStart = { x: rider.x, y: rider.y };
      assert.ok(Math.hypot(rider.walk.pts[0].x - plan.egressExit.x,
        rider.walk.pts[0].y - plan.egressExit.y) < 1e-6);
      assert.deepEqual(layer.build(rider)[0].pts.slice(0, 2), [
        { x: destStation.x, y: destStation.y }, egressStart
      ]);
      sim.step(0.1);
      if (rider.state === 'walking_to_dest') {
        assert.deepEqual(layer.build(rider)[0].pts[0], { x: rider.x, y: rider.y });
      }
    }
    if (rider.state === 'done') break;
  }
  assert.ok(queued, '行人应走到选中的出口后进站');
  assert.ok(egressStart, '下车后应从选中的出口开始地面步行');
});

test('单臂、两臂、T、十字与斜向五/六臂的街角出口数量，快速路不参与步行', () => {
  const expected = [0, 1, 2, 3, 4, 5, 6];
  for (const count of expected) {
    const def = count === 0
      ? {
        nodes: [{ id: 0, x: 0, y: 0, gx: null, gy: null, express: false, signalized: false }],
        roads: [], stations: [{ id: 0, nodeId: 0, name: '孤立' }], lines: [],
        homeColumns: [[0]], workColumns: [[0]]
      }
      : starDefinition(count);
    const net = createNetwork(def);
    const exits = net.metro.stations[0].exits;
    assert.equal(exits.length, expected[count], `${count} 臂路口的街角出口数量`);
    assert.ok(exits.every(e => Number.isFinite(e.x) && Number.isFinite(e.y)));
    if (exits.length > 1) {
      const keys = new Set(exits.map(e => `${e.x.toFixed(4)},${e.y.toFixed(4)}`));
      assert.equal(keys.size, exits.length, '不同出口不能重合在同一点');
    }
  }

  const defaultNet = createNetwork();
  assert.ok(defaultNet.metro.stations.every(s => s.exits.length >= 2), '默认各站应保留多个街角出口');
  const groundRoadIds = new Set(defaultNet.edges
    .filter(e => GROUND.has(e.roadClass)).map(e => e.roadId));
  for (const arc of defaultNet.walk.arcs) {
    if (arc.roadId == null) continue;
    assert.ok(groundRoadIds.has(arc.roadId), '人行道图不能包含快速路/匝道');
  }
  for (const node of defaultNet.nodes) {
    if (!node.express) continue;
    assert.equal(defaultNet.walk.junctions.has(node.id), false, '高架互通不参与地面步行');
  }
});

test('不可步行地面路臂仍参与街角几何，但不产生纵向人行道', () => {
  const def = starDefinition(4, { walkable: [true, true, true, false] });
  const net = createNetwork(def);
  const walk = net.walk;
  const disabled = def.roads.find(r => r.walkable === false);
  assert.equal(walk.roadSides.filter(s => s.roadId === disabled.id).length, 0);
  assert.equal(walk.arcs.filter(a => a.kind === 'sidewalk' && a.roadId === disabled.id).length, 0);
  // 街角环仍在：非步行路臂两侧的角落可绕行，但不会走进该路臂的远端。
  assert.equal(walk.crosswalks.filter(c => c.roadId === disabled.id).length, 1);
  assert.equal(net.metro.stations[0].exits.length, 4);
  assertNoLaneCutting(net);
});

test('22° 窄角保留有限街角，极窄/重叠车道侧明确隔断', () => {
  const angleNodes = [{ id: 0, x: 0, y: 0, gx: null, gy: null, express: false, signalized: true }];
  const angleRoads = [0, 22].map((deg, i) => {
    const a = deg * Math.PI / 180;
    angleNodes.push({
      id: i + 1, x: Math.cos(a) * 220, y: Math.sin(a) * 220,
      gx: null, gy: null, express: false, signalized: false
    });
    return {
      id: i, from: 0, to: i + 1, roadClass: 'arterial',
      speed: 60 / 3.6, lanes: 2, walkable: true
    };
  });
  const narrow = createNetwork({
    nodes: angleNodes, roads: angleRoads,
    stations: [{ id: 0, nodeId: 0, name: '窄角' }], lines: [],
    homeColumns: [[1]], workColumns: [[2]]
  });
  const narrowLayout = narrow.walk.junctions.get(0);
  assert.equal(narrow.metro.stations[0].exits.length, 2);
  assert.ok(narrow.metro.stations[0].exits.every(e => Number.isFinite(e.x) && Number.isFinite(e.y)));
  assert.ok(narrowLayout.arms.every(a => Number.isFinite(a.stubDist)));
  assert.ok(narrow.walk.pathBetweenNodes(1, 2), '22° 窄角两侧仍应可绕行');
  assertNoLaneCutting(narrow);

  const angles = [0, 6, 100, 180, 255];
  const nodes = [{ id: 0, x: 0, y: 0, gx: null, gy: null, express: false, signalized: true }];
  const roads = angles.map((deg, i) => {
    const a = deg * Math.PI / 180;
    nodes.push({ id: i + 1, x: Math.cos(a) * 180, y: Math.sin(a) * 180, gx: null, gy: null, express: false, signalized: false });
    return {
      id: i, from: 0, to: i + 1, roadClass: i % 2 ? 'arterial' : 'local',
      speed: 40 / 3.6, lanes: 1, walkable: true
    };
  });
  const extreme = createNetwork({
    nodes, roads, stations: [{ id: 0, nodeId: 0, name: '窄角' }], lines: [],
    homeColumns: [[1]], workColumns: [[2]]
  });
  assert.ok(extreme.metro.stations[0].exits.length < angles.length);
  assertNoLaneCutting(extreme);
  assert.ok(extreme.walk.crosswalks.some(c => c.roadId === 1) === false,
    '落入相邻车道的横穿边应被隔断');
});

test('斜向路口出口在圆形铺装外，草稿出口与运行图一致', () => {
  const angles = [0, 55, 200];
  const nodes = [{ id: 0, x: 0, y: 0, gx: null, gy: null, express: false, signalized: true }];
  const roads = angles.map((deg, i) => {
    const a = deg * Math.PI / 180;
    nodes.push({
      id: i + 1, x: Math.cos(a) * 180, y: Math.sin(a) * 180,
      gx: null, gy: null, express: false, signalized: false
    });
    const roadClass = i === 1 ? 'arterial' : 'local';
    return {
      id: i, from: 0, to: i + 1, roadClass,
      speed: roadClass === 'arterial' ? 60 / 3.6 : 40 / 3.6,
      lanes: ROAD_SPEC[roadClass].lanes, walkable: true
    };
  });
  const def = {
    nodes, roads,
    stations: [{ id: 0, nodeId: 0, name: '斜向' }],
    lines: [],
    homeColumns: [[1]], workColumns: [[2]]
  };
  const net = createNetwork(def);
  const exits = net.metro.stations[0].exits;
  assert.equal(exits.length, 3, '普通斜向路口不应丢出口');
  for (const exit of exits) {
    assert.ok(Number.isFinite(exit.x) && Number.isFinite(exit.y));
    // 出口必须落在斜向路口的圆形铺装（按最宽路臂实际半宽 + 路缘）之外，
    // 不再使用旧固定 15px 容差。
    const pavingRadius = ROAD_SPEC.arterial.width / 2 + CURB_PAD;
    assert.ok(Math.hypot(exit.x, exit.y) >= pavingRadius - 0.5, '出口必须在圆形铺装外');
  }
  assertClearOfPavement(net);
  assertNoLaneCutting(net);

  const draft = draftStationExitsForStations(nodes, roads, def.stations).get(0);
  const key = (e) => `${e.x.toFixed(4)},${e.y.toFixed(4)}`;
  assert.deepEqual(draft.map(key).sort(), exits.map(key).sort(),
    '编辑器草稿出口必须与应用后的运行图一致');
});

test('极窄夹角、相邻并行车道旁，草稿和运行图出口仍一致', () => {
  const angles = [0, 6, 100, 180, 255];
  const nodes = [{ id: 0, x: 0, y: 0, gx: null, gy: null, express: false, signalized: true }];
  const roads = angles.map((deg, i) => {
    const a = deg * Math.PI / 180;
    nodes.push({
      id: i + 1, x: Math.cos(a) * 180, y: Math.sin(a) * 180,
      gx: null, gy: null, express: false, signalized: false
    });
    const roadClass = i % 2 ? 'arterial' : 'local';
    return {
      id: i, from: 0, to: i + 1, roadClass,
      speed: roadClass === 'arterial' ? 60 / 3.6 : 40 / 3.6,
      lanes: ROAD_SPEC[roadClass].lanes, walkable: true
    };
  });
  const def = {
    nodes, roads,
    stations: [{ id: 0, nodeId: 0, name: '极窄' }],
    lines: [], homeColumns: [[1]], workColumns: [[2]]
  };
  const net = createNetwork(def);
  const draft = draftStationExitsForStations(nodes, roads, def.stations).get(0);
  const exits = net.metro.stations[0].exits;
  const key = (e) => `${e.x.toFixed(4)},${e.y.toFixed(4)}`;
  assert.deepEqual(draft.map(key).sort(), exits.map(key).sort());
  assert.ok(exits.length >= 2 && exits.length < angles.length);
  assertNoLaneCutting(net);
  assertClearOfPavement(net);
});

test('死胡同从端头外侧 U 形绕行，唯一出口不在路口中心', () => {
  const def = starDefinition(1, { radius: 200 });
  const net = createNetwork(def);
  const walk = net.walk;
  assert.equal(net.metro.stations[0].exits.length, 1);
  const exit = net.metro.stations[0].exits[0];
  assert.ok(Number.isFinite(exit.x) && Number.isFinite(exit.y));
  const path = walk.pathBetweenNodes(1, 0);
  assert.ok(path, '单路臂两端应能通过端头绕行');
  assertClearOfCenters(net, path.points, '死胡同路径');
});

test('孤立轨道车站保留为零街角出口，不产生地面接驳', () => {
  const nodes = [
    { id: 0, x: 0, y: 0, gx: null, gy: null, express: false, signalized: false },
    { id: 1, x: 300, y: 0, gx: null, gy: null, express: false, signalized: false },
    { id: 2, x: 0, y: 300, gx: null, gy: null, express: false, signalized: false }
  ];
  const roads = [
    { id: 0, from: 0, to: 1, roadClass: 'local', speed: 40 / 3.6, lanes: 1, walkable: true }
  ];
  const net = createNetwork({
    nodes, roads,
    stations: [{ id: 0, nodeId: 2, name: '孤立站' }],
    lines: [],
    homeColumns: [[0]], workColumns: [[1]]
  });
  const station = net.metro.stationById.get(0);
  assert.equal(station.exits.length, 0);
  assert.equal(net.walk.junctions.get(2).arms.length, 0);
  const sim = createSimulation({ network: net, random: mulberry32(5) });
  sim.reset();
  const plan = sim.metroPlanner.plan(0, 1);
  assert.ok(plan, '孤立站不应让其他通勤路线失效');
  assert.deepEqual(plan.rides, []);
});

test('次干路是地面等级：单车道、限速 50，路宽介于主干路与支路之间，参与人行道几何', () => {
  assert.ok(ROAD_SPEC.collector.width > ROAD_SPEC.local.width
    && ROAD_SPEC.collector.width < ROAD_SPEC.arterial.width, '次干路路宽介于支路与主干路之间');
  assert.equal(ROAD_SPEC.collector.lanes, 1, '次干路为单车道');
  assert.equal(COLLECTOR_SPEED, 50 / 3.6, '次干路限速 50 km/h');
  assert.ok(isGroundRoadClass('collector'), '次干路属于地面等级');
  assert.equal(isGroundArm('collector'), isGroundRoadClass('collector'), '旧导出 isGroundArm 与共享判断一致');
  assert.ok(!isGroundRoadClass('expressway') && !isGroundRoadClass('ramp'), '快速路与匝道仍不是地面等级');

  const nodes = [
    { id: 0, x: 0, y: 0, gx: null, gy: null, express: false, signalized: true },
    { id: 1, x: -220, y: 0, gx: null, gy: null, express: false, signalized: false },
    { id: 2, x: 0, y: -220, gx: null, gy: null, express: false, signalized: false },
    { id: 3, x: 220, y: 0, gx: null, gy: null, express: false, signalized: false }
  ];
  const roads = [
    { id: 0, from: 1, to: 0, roadClass: 'collector', speed: COLLECTOR_SPEED, lanes: 1, walkable: true },
    { id: 1, from: 2, to: 0, roadClass: 'local', speed: 40 / 3.6, lanes: 1, walkable: true },
    { id: 2, from: 3, to: 0, roadClass: 'arterial', speed: 60 / 3.6, lanes: 2, walkable: true }
  ];
  const def = {
    nodes, roads,
    stations: [{ id: 0, nodeId: 0, name: '次干路路口' }],
    lines: [],
    homeColumns: [[1]], workColumns: [[3]]
  };
  const net = createNetwork(def);
  const half = ROAD_SPEC.collector.width / 2;

  // 次干路参与路口街角几何：三条路臂都有横穿边，宽度按各自等级取值。
  const layout = net.walk.junctions.get(0);
  assert.equal(layout.arms.length, 3);
  const collectorArm = layout.arms.find(a => a.roadId === 0);
  assert.equal(collectorArm.halfWidth, half);
  assert.equal(net.walk.crosswalks.filter(c => c.roadId === 0).length, 1);
  assert.equal(net.metro.stations[0].exits.length, 3, '次干路路臂应产生街角出口');

  // 次干路两侧各有一条独立人行道。
  const sides = net.walk.roadSides.filter(s => s.roadId === 0);
  assert.equal(sides.length, 2);
  assert.equal(net.walk.arcs.filter(a => a.kind === 'sidewalk' && a.roadId === 0).length, 4);

  // 编辑器草稿与运行图共用同一套几何。
  const draft = draftStationExitsForStations(nodes, roads, def.stations).get(0);
  const key = (e) => `${e.x.toFixed(4)},${e.y.toFixed(4)}`;
  assert.deepEqual(draft.map(key).sort(), net.metro.stations[0].exits.map(key).sort());
  assertNoLaneCutting(net);
  assertClearOfPavement(net);
});

test('街角几何函数对任意臂数给出有限坐标，编辑器可复用', () => {
  for (const count of [1, 2, 3, 4, 5, 6]) {
    const arms = Array.from({ length: count }, (_, i) => {
      const a = Math.PI * 2 * i / count;
      return {
        ux: Math.cos(a), uy: Math.sin(a), halfWidth: i % 2 ? 13 : 9,
        walkable: true, roadId: i, length: 180
      };
    });
    const layout = junctionLayout({ x: 10, y: -20 }, arms, { signalized: true });
    for (const arm of layout.arms) {
      assert.ok(Number.isFinite(arm.stubDist) && arm.stubDist > 0);
      assert.ok(Number.isFinite(arm.stubLeft.x) && Number.isFinite(arm.stubLeft.y));
      assert.ok(Number.isFinite(arm.stubRight.x) && Number.isFinite(arm.stubRight.y));
    }
    for (const corner of layout.corners) {
      assert.ok(Number.isFinite(corner.x) && Number.isFinite(corner.y));
    }
    for (const exit of layout.exits) {
      assert.ok(Number.isFinite(exit.x) && Number.isFinite(exit.y));
    }
    for (const cw of layout.crosswalks) {
      assert.ok(Number.isFinite(cw.a.x) && Number.isFinite(cw.b.x));
    }
  }
});
