import test from 'node:test';
import assert from 'node:assert/strict';

import { CAR_LENGTH, CAR_BODY_PX, DAY_LENGTH, IDM_S0, M_PER_PX } from '../src/simulation/constants.js';
import { createSimulation } from '../src/simulation/simulation.js';
import { mulberry32 } from '../src/simulation/utils.js';
import { carRect, rectsOverlap } from '../tools/overlap-audit.js';

const ELEVATED = new Set(['expressway', 'ramp']);

function makeSim(seed = 7) {
  const sim = createSimulation({ random: mulberry32(seed) });
  sim.reset();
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

test('车身长度与画面同源：9px 车身比跟驰静止净距长', () => {
  assert.equal(CAR_LENGTH, CAR_BODY_PX * M_PER_PX);
  assert.ok(CAR_LENGTH > IDM_S0, '车身必须明显长于静止净距');
});

test('同一条车道（含并线车道与换道双占用）上的车全程不重叠', () => {
  for (const seed of [7, 2024]) {
    const sim = makeSim(seed);
    for (let i = 0; i < Math.floor((DAY_LENGTH - 1) / 0.1); i++) {
      sim.step(0.1);
      const bad = laneViolations(sim);
      assert.deepEqual(bad, [], `seed ${seed} t=${sim.time.toFixed(1)} 出现同车道重叠`);
    }
    assert.equal(sim.counts.eveningDone, 100);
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
  for (let i = 0; i < Math.floor((DAY_LENGTH - 1) / 0.1) && offenders.length === 0; i++) {
    sim.step(0.1);
    const cars = sim.cars;
    for (let a = 0; a < cars.length && offenders.length === 0; a++) {
      const A = cars[a];
      const ra = carRect(sim.net, A);
      for (let b = a + 1; b < cars.length; b++) {
        const B = cars[b];
        const rb = carRect(sim.net, B);
        if (Math.hypot(ra.x - rb.x, ra.y - rb.y) > ra.hl + rb.hl + 1) continue;
        if (!rectsOverlap(ra, rb)) continue;
        const elevated = [A, B].some(c => ELEVATED.has(roadClassOf(sim, c)));
        if (!elevated) {
          offenders.push({
            t: +sim.time.toFixed(1),
            a: { id: A.id, edge: A.edge, lane: A.lane, s: +A.s.toFixed(2), cross: !!A.cross },
            b: { id: B.id, edge: B.edge, lane: B.lane, s: +B.s.toFixed(2), cross: !!B.cross }
          });
          break;
        }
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
  assert.ok(spawned.size > 10, '一天里应该不断有车生成');
});
