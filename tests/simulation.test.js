import test from 'node:test';
import assert from 'node:assert/strict';

import { POPULATION, METRO_CAPACITY, DAY_LENGTH } from '../src/simulation/constants.js';
import { createSimulation } from '../src/simulation/simulation.js';
import { mulberry32 } from '../src/simulation/utils.js';

function makeSim(seed = 1) {
  const sim = createSimulation({ random: mulberry32(seed) });
  sim.reset();
  return sim;
}

test('人口固定 100 人，驾车 / 地铁各 50 人', () => {
  const sim = makeSim();
  assert.equal(sim.people.length, POPULATION);
  assert.equal(sim.people.filter(p => p.mode === 'car').length, POPULATION / 2);
  assert.equal(sim.people.filter(p => p.mode === 'metro').length, POPULATION / 2);
  assert.equal(sim.trains.length, 4);
});

test('路网几何：5×6 方格 + 3 个快速路互通', () => {
  const sim = makeSim();
  assert.equal(sim.net.nodes.length, 5 * 6 + 3);
  assert.equal(sim.net.stationNodes.length, 3);
  assert.ok(sim.net.edges.length > 0);

  for (const e of sim.net.edges) {
    assert.ok(e.length > 0, `edge ${e.id} 长度必须为正`);
    assert.ok(e.inDist > 0 && e.outDist > 0, `edge ${e.id} 停止线位置必须为正`);
    if (e.roadClass === 'expressway' || e.roadClass === 'ramp') {
      assert.equal(e.walkable, false, '快速路和匝道禁止步行');
    } else {
      assert.equal(e.walkable, true, '主干路和支路应允许步行');
    }
  }
});

test('步行路径只经过可步行路段，且从街角接入而不经过路口中心', () => {
  const sim = makeSim();
  const walk = sim.net.walk;

  for (const p of sim.people) {
    const path = walk.pathBetweenNodes(p.home, p.work);
    assert.ok(path, `P${p.id} 缺少步行路径`);
    assert.ok(path.points.length >= 2);
    for (const arcId of path.arcIds) {
      const arc = walk.arcs[arcId];
      assert.ok(arc, `步行路径缺少弧 ${arcId}`);
      if (arc.kind === 'sidewalk') {
        const edge = sim.net.edges.find(e => e.roadId === arc.roadId);
        assert.ok(edge, `人行道弧 ${arcId} 不对应真实道路`);
        assert.equal(edge.walkable, true, '人行道只能建在可步行道路上');
        assert.notEqual(edge.roadClass, 'expressway');
        assert.notEqual(edge.roadClass, 'ramp');
      }
    }
    for (const pt of path.points) {
      for (const node of sim.net.nodes) {
        if (node.express) continue;
        assert.ok(Math.hypot(pt.x - node.x, pt.y - node.y) > 4,
          `步行路径不能插入路口 ${node.id} 的中心点`);
      }
    }
  }
});

test('同一种子产生完全相同的仿真结果', () => {
  const digest = (sim) => JSON.stringify({
    time: sim.time,
    counts: sim.counts,
    people: sim.people.map(p => [p.id, p.state, Math.round(p.x * 1e6), Math.round(p.y * 1e6)]),
    trains: sim.trains.map(t => [t.id, Math.round(t.pos * 1e6), t.load.length])
  });

  const a = makeSim(2024);
  const b = makeSim(2024);
  for (let i = 0; i < 3000; i++) {
    a.step(0.1);
    b.step(0.1);
  }
  assert.equal(digest(a), digest(b));
});

test('运行一天：地铁不超载，所有人完成往返，位置有效', () => {
  const sim = makeSim(7);
  const steps = Math.floor((DAY_LENGTH - 1) / 0.1);

  for (let i = 0; i < steps; i++) {
    sim.step(0.1);
    for (const t of sim.trains) {
      assert.ok(t.load.length <= METRO_CAPACITY, `列车 ${t.id} 载客 ${t.load.length} 超过容量`);
    }
  }

  assert.equal(sim.dayIndex, 1);
  assert.equal(sim.counts.morningDone, POPULATION);
  assert.equal(sim.counts.eveningDone, POPULATION);
  // 每人一天两趟（早 + 晚），所以各 100 个 leg
  assert.equal(sim.counts.carLegs, POPULATION);
  assert.equal(sim.counts.metroLegs, POPULATION);

  for (const p of sim.people) {
    assert.equal(p.state, 'done');
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), `P${p.id} 坐标无效`);
  }
  assert.equal(sim.cars.length, 0, '一天结束后路上不应还有车');
});

test('跨日：600 秒后进入第 2 天并重置人口状态', () => {
  const sim = makeSim(3);
  for (let i = 0; i < 6001; i++) sim.step(0.1);

  assert.equal(sim.dayIndex, 2);
  assert.equal(sim.counts.morningDone, 0);
  assert.equal(sim.counts.eveningDone, 0);
  assert.equal(sim.people.every(p => p.state === 'home'), true);
});
