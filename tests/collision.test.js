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

// 一条车道上的车（含并线车道）按 shift 换算到本路段后，前车车尾必须永远在本车车头之前
function laneViolations(sim) {
  const bad = [];
  for (const edge of sim.net.edges) {
    const group = [];
    for (const car of sim.cars) {
      if (car.cross) continue;
      if (car.edge === edge.id) group.push({ car, s: car.s });
      for (const peer of edge.peers) {
        if (car.edge === peer.edgeId) group.push({ car, s: car.s + peer.shift });
      }
    }
    if (group.length < 2) continue;
    group.sort((a, b) => b.s - a.s);
    for (let i = 1; i < group.length; i++) {
      const leader = group[i - 1];
      const follower = group[i];
      const gap = (leader.s - leader.car.length) - follower.s;
      if (gap < -1e-6) {
        bad.push({
          edge: edge.id,
          leader: leader.car.id,
          follower: follower.car.id,
          gap: +gap.toFixed(3)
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

test('同一条车道（含并线车道）上的车全程不重叠', () => {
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
            a: { id: A.id, edge: A.edge, s: +A.s.toFixed(2), cross: !!A.cross },
            b: { id: B.id, edge: B.edge, s: +B.s.toFixed(2), cross: !!B.cross }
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
    }
  }
  assert.ok(spawned.size > 10, '一天里应该不断有车生成');
});
