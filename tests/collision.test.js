import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CAR_LENGTH, CAR_LENGTH_M, CAR_WIDTH_M, CAR_BODY_PX, CAR_BODY_W_PX,
  IDM_S0, LANE_WIDTH_M, M_PER_PX, MIN_CURVE_RADIUS_PX, POPULATION, ROAD_SPEC, SIDEWALK_WIDTH_M
} from '../src/simulation/constants.js';
import { createDefaultNetworkDefinition, createNetwork } from '../src/simulation/network.js';
import { buildEditedNetwork } from '../src/simulation/network-editor.js';
import { minimumCurveRadius } from '../src/simulation/geometry.js';
import { createSimulation } from '../src/simulation/simulation.js';
import { mulberry32 } from '../src/simulation/utils.js';
import { carRect, rectsOverlap } from '../tools/overlap-audit.js';

const ELEVATED = new Set(['expressway', 'ramp']);

// 场景现在跑一整天（24h）的时钟，按 DAY_LENGTH 逐 0.1s 跑完既慢又不代表真实车流。
// 测试把 400 人的早峰压缩到前 150 秒，用一个有界的真实时间窗覆盖生成、路口、
// 换道和排队；车身、车道、速度和跟驰参数都不为测试改动。
// 同时把晚高峰推到窗口之外，避免测试中途折返。
function makeSim(seed = 7) {
  const sim = createSimulation({ random: mulberry32(seed) });
  sim.reset();
  const start = sim.dayStart;
  sim.people.forEach((p, i) => {
    p.morningDepart = start + 2 + (i % 150);
    p.eveningBase = start + 1e9;
    p.nextDepartureTry = 0;
  });
  return sim;
}

const roadClassOf = (sim, car) =>
  sim.net.edges[car.cross ? car.cross.toEdgeId : car.edge].roadClass;

// 车辆当前占用的车道。换道过程中车身横跨两条车道，源车道和目标车道都要检查。
function occupiedLanes(car) {
  if (!car.laneChange) return [car.lane];
  return [car.laneChange.from, car.laneChange.to];
}

// 按“路段 + 车道”排队：本路段的车直接比 s，并线车道（匝道压在地面车道上）
// 的车用 peer.shift 换算到本车道的 s 再比。换道中的车在两条车道上各出现一次。
// 路口内的车走连接线，s 不在路段坐标系里，交给世界坐标检查兜底。
function laneQueues(sim) {
  const byEdge = new Map();
  for (const car of sim.cars) {
    if (car.cross) continue;
    let list = byEdge.get(car.edge);
    if (!list) byEdge.set(car.edge, (list = []));
    list.push(car);
  }

  const queues = [];
  for (const edge of sim.net.edges) {
    for (let lane = 0; lane < edge.lanes; lane++) {
      const center = edge.laneCenters[lane];
      const group = new Map();
      const add = (car, s) => {
        if (!group.has(car.id)) group.set(car.id, { car, s });
      };
      for (const car of byEdge.get(edge.id) ?? []) {
        if (occupiedLanes(car).includes(lane)) add(car, car.s);
      }
      for (const peer of center.peers) {
        for (const car of byEdge.get(peer.edgeId) ?? []) {
          if (occupiedLanes(car).includes(peer.lane)) add(car, car.s + peer.shift);
        }
      }
      queues.push({ edgeId: edge.id, lane, queue: [...group.values()] });
    }
  }
  return queues;
}

function laneViolations(sim) {
  const bad = [];
  for (const { edgeId, lane, queue } of laneQueues(sim)) {
    // 前保险杠 s 越大越靠前；s 相同时用 id 决出先后，和仿真里的跟驰顺序一致。
    queue.sort((a, b) => b.s - a.s || b.car.id - a.car.id);
    for (let i = 1; i < queue.length; i++) {
      const leader = queue[i - 1];
      const follower = queue[i];
      const gap = (leader.s - leader.car.length) - follower.s;
      if (gap < -1e-6) {
        bad.push({
          edge: edgeId,
          lane,
          leader: leader.car.id,
          follower: follower.car.id,
          gap: +gap.toFixed(3)
        });
      }
    }
  }
  return bad;
}

// lane / laneChange / cross 三个字段的自洽性：车道号必须落在路段车道数内，
// 换道时 car.lane 仍是源车道，过路口时连接线的 fromLane/toLane 与实际占用一致。
function laneStateProblems(sim) {
  const bad = [];
  const validLane = (edge, lane) =>
    !!edge && Number.isInteger(lane) && lane >= 0 && lane < edge.lanes;

  for (const car of sim.cars) {
    const edge = sim.net.edges[car.edge];
    if (!validLane(edge, car.lane)) {
      bad.push({ id: car.id, why: 'lane', lane: car.lane, edge: car.edge });
    }

    if (car.laneChange) {
      const lc = car.laneChange;
      if (car.lane !== lc.from || lc.from === lc.to
        || !validLane(edge, lc.from) || !validLane(edge, lc.to)
        || !(lc.progress >= 0 && lc.progress <= 1)) {
        bad.push({
          id: car.id, why: 'laneChange', lane: car.lane,
          from: lc.from, to: lc.to, progress: lc.progress
        });
      }
      if (car.cross) bad.push({ id: car.id, why: 'laneChangeInJunction' });
    }

    if (car.cross) {
      const c = car.cross;
      const from = sim.net.edges[c.fromEdgeId];
      const to = sim.net.edges[c.toEdgeId];
      if (!validLane(from, c.fromLane) || !validLane(to, c.toLane)
        || !c.conn || c.conn.fromLane !== c.fromLane || c.conn.toLane !== c.toLane
        || car.lane !== c.fromLane) {
        bad.push({
          id: car.id, why: 'cross', lane: car.lane,
          fromEdgeId: c.fromEdgeId, toEdgeId: c.toEdgeId,
          fromLane: c.fromLane, toLane: c.toLane,
          connFrom: c.conn?.fromLane, connTo: c.conn?.toLane
        });
      }
    }
  }
  return bad;
}

test('车身按真实尺寸定义：4.5m×1.8m，世界像素由 M_PER_PX 派生', () => {
  assert.equal(CAR_LENGTH, 4.5);
  assert.equal(CAR_LENGTH_M, 4.5);
  assert.equal(CAR_WIDTH_M, 1.8);
  assert.ok(Math.abs(CAR_BODY_PX - 4.5 / M_PER_PX) < 1e-12);
  assert.ok(Math.abs(CAR_BODY_W_PX - 1.8 / M_PER_PX) < 1e-12);
  assert.ok(CAR_LENGTH > IDM_S0, '车身必须明显长于静止净距');
});

test('同一条车道（含并线车道与换道双占用）上的车全程不重叠', () => {
  for (const seed of [7, 2024]) {
    const sim = makeSim(seed);
    // 有界的早峰窗口：压缩出发时间后，前 6 分钟覆盖生成、合流、路口和换道。
    for (let i = 0; i < 3600; i++) {
      sim.step(0.1);
      const bad = laneViolations(sim);
      assert.deepEqual(bad, [], `seed ${seed} t=${sim.time.toFixed(1)} 出现同车道重叠`);
    }
    assert.ok(sim.counts.morningDeparted >= POPULATION * 0.9,
      `seed ${seed} 压缩早峰应让绝大多数人出发，实际 ${sim.counts.morningDeparted}`);
    assert.ok(sim.counts.morningDone > 0, `seed ${seed} 窗口内应有人到达`);
  }
});

test('换道过程中同时占用源车道和目标车道，且车道字段始终自洽', () => {
  const sim = makeSim(2024);
  let sawChange = 0;
  // 抓到一次完整的换道过程就够验证双占用了，不必再跑一整天。
  while (sim.time < 300 && sawChange < 5) {
    sim.step(0.1);
    assert.deepEqual(laneStateProblems(sim), [], `t=${sim.time.toFixed(1)} 车道状态异常`);

    const queues = laneQueues(sim);
    for (const car of sim.cars) {
      if (!car.laneChange) continue;
      const { from, to } = car.laneChange;
      sawChange++;
      assert.equal(car.lane, from, `车 ${car.id} 换道时 car.lane 必须仍是源车道`);
      for (const lane of [from, to]) {
        const queued = queues.some(q => q.edgeId === car.edge && q.lane === lane
          && q.queue.some(entry => entry.car.id === car.id));
        assert.ok(queued, `车 ${car.id} 换道中必须同时排进车道 ${from} 和 ${to} 的队列`);
      }
    }
  }
  assert.ok(sawChange >= 5, 'seed 2024 的早高峰应出现换道，才能验证双占用');
});

test('车身在世界坐标里只会与高架上的车重叠（桥面压在地面道路上方）', () => {
  const sim = makeSim(3);
  const offenders = [];
  // 每 0.5s 做一次世界坐标 SAT 检查：车身 4.5m，0.5s 内不会穿过一次持续性重叠。
  for (let i = 0; i < 3000 && offenders.length === 0; i++) {
    sim.step(0.1);
    if (i % 5 !== 0) continue;
    const cars = sim.cars.filter(c => !ELEVATED.has(roadClassOf(sim, c)));
    const rectangles = cars.map(c => carRect(sim.net, c));
    for (let a = 0; a < cars.length && offenders.length === 0; a++) {
      const ra = rectangles[a];
      for (let b = a + 1; b < cars.length; b++) {
        const rb = rectangles[b];
        if (Math.hypot(ra.x - rb.x, ra.y - rb.y) > ra.hl + rb.hl + 1) continue;
        if (!rectsOverlap(ra, rb)) continue;
        const A = cars[a], B = cars[b];
        offenders.push({
          t: +sim.time.toFixed(1),
          a: { id: A.id, edge: A.edge, lane: A.lane, s: +A.s.toFixed(2), cross: !!A.cross },
          b: { id: B.id, edge: B.edge, lane: B.lane, s: +B.s.toFixed(2), cross: !!B.cross }
        });
        break;
      }
    }
  }
  assert.deepEqual(offenders, [], '地面道路之间出现了车身重叠');
});

test('车辆完全在路段内生成，不会凭空出现在路口里', () => {
  const sim = makeSim(11);
  const spawned = new Set();
  for (let i = 0; i < 3000; i++) {
    sim.step(0.1);
    for (const car of sim.cars) {
      if (spawned.has(car.id)) continue;
      spawned.add(car.id);
      assert.ok(car.s >= car.length - 1e-6, `车 ${car.id} 生成时车尾越过了停止线`);
      assert.equal(car.cross, null, `车 ${car.id} 不能生成在路口里`);
      assert.equal(car.laneChange, null, `车 ${car.id} 不能生成在换道过程中`);
      const edge = sim.net.edges[car.edge];
      assert.ok(Number.isInteger(car.lane) && car.lane >= 0 && car.lane < edge.lanes,
        `车 ${car.id} 生成车道 ${car.lane} 超出路段 ${edge.id} 的 ${edge.lanes} 条车道`);
    }
  }
  assert.ok(spawned.size > 10, '压缩早峰窗口里应不断有车生成');
});

// ---------- 空间不变量 ----------

test('道路横断面以米定义：车道 3–3.5m，车行道与含人行道的全路幅分开', () => {
  for (const [roadClass, spec] of Object.entries(ROAD_SPEC)) {
    const laneWidthM = spec.laneWidth * M_PER_PX;
    assert.ok(Math.abs(laneWidthM - LANE_WIDTH_M[roadClass]) < 1e-9,
      `${roadClass} 车道宽应为 ${LANE_WIDTH_M[roadClass]}m`);
    assert.ok(laneWidthM >= 3 - 1e-9 && laneWidthM <= 3.5 + 1e-9,
      `${roadClass} 车道宽 ${laneWidthM.toFixed(2)}m 超出 3–3.5m`);
    assert.ok(Math.abs(spec.width - 2 * spec.lanes * spec.laneWidth) < 1e-9,
      `${roadClass} 车行道宽必须等于双向车道数×车道宽`);
    assert.ok(Math.abs(spec.sidewalk - SIDEWALK_WIDTH_M / M_PER_PX) < 1e-9);
    assert.ok(Math.abs(spec.corridor - (spec.width + 2 * spec.sidewalk)) < 1e-9,
      `${roadClass} 全路幅必须包含两侧人行铺装`);
    assert.ok(Math.abs(spec.laneOff - spec.laneWidth / 2) < 1e-9,
      `${roadClass} 最内侧车道中心应在半个车道宽处`);
  }
  // 城市道路等级越高，车行道越宽；人行道不参与等级比较。
  assert.ok(ROAD_SPEC.expressway.width > ROAD_SPEC.arterial.width
    && ROAD_SPEC.arterial.width > ROAD_SPEC.collector.width
    && ROAD_SPEC.collector.width > ROAD_SPEC.local.width);
});

test('默认路网的车道中心与物理车身都留在车行道内', () => {
  const net = createNetwork(createDefaultNetworkDefinition());
  for (const e of net.edges) {
    assert.equal(e.laneCenters.length, e.lanes);
    const laneWidth = e.laneWidth;
    for (const [i, center] of e.laneCenters.entries()) {
      assert.ok(center.offset > 0, `路段 ${e.roadId} 车道 ${i} 不能越过道路中线`);
      assert.ok(Math.abs(center.offset - laneWidth * (i + 0.5)) < 1e-9,
        `路段 ${e.roadId} 车道 ${i} 应在车道中心`);
      assert.ok(center.offset + CAR_BODY_W_PX / 2 <= e.halfWidth + 1e-9,
        `路段 ${e.roadId} 车道 ${i} 上的车身压出了车行道`);
    }
    assert.ok(e.halfWidth * 2 <= ROAD_SPEC[e.roadClass].width + 1e-9);
  }
});

function segmentsCross(a, b, c, d) {
  const side = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = side(a, b, c);
  const d2 = side(a, b, d);
  const d3 = side(c, d, a);
  const d4 = side(c, d, b);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0))
    && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

function crossesRiver(a, b, river) {
  for (let i = 1; i < river.length; i++) {
    const [ax, ay] = river[i - 1];
    const [bx, by] = river[i];
    if (segmentsCross(a, b, { x: ax, y: ay }, { x: bx, y: by })) return true;
  }
  return false;
}

// 河道 x 单调，可直接插值出该处的河心 y，用于判断节点位于北岸还是南岸。
function riverYAt(river, x) {
  for (let i = 1; i < river.length; i++) {
    const [ax, ay] = river[i - 1];
    const [bx, by] = river[i];
    if (x >= Math.min(ax, bx) && x <= Math.max(ax, bx) && ax !== bx) {
      return ay + (by - ay) * (x - ax) / (bx - ax);
    }
  }
  return river.at(-1)[1];
}

test('默认城市从头布局：最远道路节点 6–7km，三座可通行跨河桥', () => {
  const definition = createDefaultNetworkDefinition();
  const net = createNetwork(definition);
  let farthest = 0;
  for (let i = 0; i < definition.nodes.length; i++) {
    for (let j = i + 1; j < definition.nodes.length; j++) {
      const a = definition.nodes[i];
      const b = definition.nodes[j];
      farthest = Math.max(farthest, Math.hypot(a.x - b.x, a.y - b.y) * M_PER_PX);
    }
  }
  assert.ok(farthest >= 6000 && farthest <= 7000,
    `最远两个道路节点 ${farthest.toFixed(0)}m 不在 6–7km`);

  const byId = new Map(definition.nodes.map(n => [n.id, n]));
  const bridges = definition.roads.filter(r =>
    r.walkable && crossesRiver(byId.get(r.from), byId.get(r.to), definition.river));
  assert.equal(bridges.length, 3, '必须有三座真实地面跨河道路');

  const main = bridges.filter(r => r.lanes === 1);
  assert.ok(main.length >= 2, '主通勤桥与西桥都应是单车道');
  const commuter = bridges.find(r => r.name === '主通勤桥');
  assert.ok(commuter && commuter.lanes === 1, '主通勤桥必须单车道');
  for (const id of [commuter.from, commuter.to]) {
    assert.equal(byId.get(id).signalized, true, '主通勤桥两端必须设信号');
  }
  assert.ok(bridges.filter(r => r.lanes > 1).length >= 1, '必须有双车道替代桥');

  // 去掉主桥后仍能开车过河：其余两座桥提供可通行替代路线。
  const blocked = new Set([commuter.id]);
  const adjacency = new Map(net.nodes.map(n => [n.id, []]));
  for (const edge of net.edges) {
    if (blocked.has(edge.roadId)) continue;
    adjacency.get(edge.from).push(edge.to);
  }
  const start = net.nodes.find(n => n.sourceId === commuter.from).id;
  const goal = net.nodes.find(n => n.sourceId === commuter.to).id;
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length) {
    for (const next of adjacency.get(queue.shift())) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  assert.ok(seen.has(goal), '主通勤桥封闭时必须仍有替代过河路线');
});

test('默认路网取消停牌：三臂以上地面路口全部自动设灯，高架无信号', () => {
  const net = createNetwork(createDefaultNetworkDefinition());
  for (const node of net.nodes) {
    assert.equal(Object.hasOwn(node, 'stopSign'), false, '路网不应再输出停牌字段');
    if (node.express) {
      assert.equal(node.signalized, false, `高架路口 ${node.id} 不应有信号`);
    } else {
      assert.equal(node.signalized, node.degree >= 3,
        `地面路口 ${node.id}（${node.degree} 臂）应按臂数自动设灯`);
    }
  }
  assert.ok(net.nodes.some(n => !n.express && n.degree >= 3 && n.signalized),
    '默认路网必须存在自动设灯的多臂路口');
  assert.ok(net.nodes.some(n => !n.express && n.degree === 2 && !n.signalized),
    '两臂路口不设信号');
  // 桥头信号仍保持显式开灯，不被自动规则覆盖。
  for (const name of ['主通勤桥', '西桥', '东桥']) {
    const bridge = net.edges.find(e => e.name === name);
    assert.ok(bridge, `缺少 ${name}`);
    assert.equal(net.nodes[bridge.from].signalized, true);
    assert.equal(net.nodes[bridge.to].signalized, true);
  }
});

test('目的地显式定义分布在两岸，并解析为运行时节点', () => {
  const definition = createDefaultNetworkDefinition();
  const net = createNetwork(definition);
  assert.ok(definition.destinations.length >= 6 && definition.destinations.length <= 10,
    `目的地数量 ${definition.destinations.length} 不在 6–10`);
  assert.equal(net.destinations.length, definition.destinations.length);
  const kinds = new Set(net.destinations.map(d => d.kind));
  assert.deepEqual([...kinds].sort(), ['leisure', 'market', 'park', 'school']);

  const byId = new Map(definition.nodes.map(n => [n.id, n]));
  let north = 0;
  let south = 0;
  for (const [i, destination] of net.destinations.entries()) {
    assert.ok(Number.isInteger(destination.nodeId) && net.nodes[destination.nodeId]);
    assert.equal(destination.nodeId, net.nodes[destination.nodeId].id);
    assert.equal(destination.name, definition.destinations[i].name);
    assert.ok(destination.name.trim().length > 0);
    const source = byId.get(definition.destinations[i].nodeId);
    if (source.y < riverYAt(definition.river, source.x)) north++; else south++;
  }
  assert.ok(north > 0 && south > 0, '目的地必须同时分布在两岸');
});

test('两条地铁线直连两岸居住与就业，站距 0.4–1.4km、间隔 2–4 分钟', () => {
  const net = createNetwork(createDefaultNetworkDefinition());
  assert.equal(net.metro.stations.length, 16);
  assert.equal(net.metro.lines.length, 2);
  const anchors = new Set([...net.homeColumns.flat(), ...net.workColumns.flat()]);
  assert.ok(net.metro.stations.filter(s => anchors.has(s.nodeId)).length >= 8,
    '多数车站应落在居住或就业锚点上');
  for (const line of net.metro.lines) {
    const gaps = line.stationPositions.slice(1)
      .map((position, i) => position - line.stationPositions[i]);
    for (const gap of gaps) {
      assert.ok(gap >= 400 && gap <= 1400,
        `${line.name} 站距 ${gap.toFixed(0)}m 超出可达范围`);
    }
    assert.ok(line.headway >= 120 && line.headway <= 240,
      `${line.name} 发车间隔 ${(line.headway / 60).toFixed(2)} 分钟不在 2–4 分钟`);
    assert.ok(line.trainCount >= 4, '2–4 分钟间隔需要足够的列车');
  }
});

test('弯曲滨河路与放射路使用曲线控制，半径不低于车辆可操纵下限', () => {
  const definition = createDefaultNetworkDefinition();
  const byId = new Map(definition.nodes.map(n => [n.id, n]));
  const curved = definition.roads.filter(r => r.control);
  assert.ok(curved.length >= 12, `默认路网只有 ${curved.length} 条曲线道路`);
  for (const road of curved) {
    const radius = minimumCurveRadius(byId.get(road.from), byId.get(road.to), road.control);
    assert.ok(radius >= MIN_CURVE_RADIUS_PX,
      `${road.name} 曲线半径 ${radius.toFixed(2)}px 小于可操纵下限`);
  }
  // 弯曲路网仍必须通过编辑器的相交、穿路口和最小半径校验。
  assert.doesNotThrow(() => buildEditedNetwork(definition));
});

test('固定种子早峰在主通勤桥形成真实排队，桥头信号按全局周期放行', () => {
  const sim = makeSim(7);
  const approachNames = new Set(['主通勤桥', '中央大街', '主桥引道', '北岸滨河路', '南岸滨河路']);
  let maxOnBridge = 0;
  let maxNearBridge = 0;
  for (let i = 0; i < 3600; i++) {
    sim.step(0.1);
    if (i % 10 !== 0) continue;
    const stopped = car => !car.cross && car.v < 1.5;
    maxOnBridge = Math.max(maxOnBridge,
      sim.cars.filter(car => stopped(car) && sim.net.edges[car.edge].name === '主通勤桥').length);
    maxNearBridge = Math.max(maxNearBridge,
      sim.cars.filter(car => stopped(car) && approachNames.has(sim.net.edges[car.edge].name)).length);
  }
  assert.ok(maxOnBridge >= 2, `主通勤桥应出现跨桥排队，实际最多 ${maxOnBridge} 辆`);
  assert.ok(maxNearBridge >= 8, `桥头与引道应形成排队，实际最多 ${maxNearBridge} 辆`);

  const bridgeEdges = sim.net.edges.filter(e => e.name === '主通勤桥');
  assert.ok(bridgeEdges.every(e => e.lanes === 1));
  for (const edge of bridgeEdges) {
    assert.equal(sim.net.nodes[edge.to].signalized, true);
  }
});
