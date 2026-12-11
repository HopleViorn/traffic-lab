import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlaybackClock } from '../src/simulation/utils.js';
import {
  POPULATION, POPULATION_MIN, POPULATION_MAX, POPULATION_PRESETS, normalizePopulation
} from '../src/simulation/constants.js';

// 回放时钟的可注入墙钟：step 回调自己推进毫秒，模拟设备算力。
function fakeClock(stepCostMs = 0) {
  let now = 0;
  return {
    now: () => now,
    step: () => { now += stepCostMs; }
  };
}

test('人口实验上限与预设来自常量，默认仍是 400', () => {
  assert.equal(POPULATION, 400);
  assert.equal(POPULATION_MAX, 20000);
  assert.deepEqual(POPULATION_PRESETS, [400, 2000, 5000, 10000, 20000]);
  assert.equal(normalizePopulation('20000'), POPULATION_MAX);
  assert.equal(normalizePopulation(POPULATION_MAX + 1), null);
  assert.ok(POPULATION_PRESETS.every(n => normalizePopulation(n) === n));
  assert.ok(POPULATION_PRESETS.every(n => n >= POPULATION_MIN && n <= POPULATION_MAX));
});

test('回放只跑固定 0.1 秒步长，1× 按墙钟推进', () => {
  const clock = createPlaybackClock({ now: () => 0 });
  let steps = 0;
  let running = 0;
  for (let i = 0; i < 60; i++) {
    running += clock.advance(1 / 60, 1, dt => {
      assert.equal(dt, 0.1);
      steps++;
    }) * 0.1;
  }
  assert.equal(Math.round(running * 10) / 10, 1);
  assert.equal(steps, 10);
});

test('480× 单帧最多跑满预算，实际倍率如实低于目标而非拉长仿真步长', () => {
  const fake = fakeClock(0.25); // 每步 0.25ms
  const clock = createPlaybackClock({ budgetMs: 1, now: fake.now });
  let steps = 0;
  let simSeconds = 0;
  for (let i = 0; i < 30; i++) {
    simSeconds += clock.advance(1 / 60, 480, dt => {
      assert.equal(dt, 0.1);
      fake.step();
      steps++;
    }) * 0.1;
  }
  const status = clock.status();
  assert.equal(status.stepsLastFrame, 4, '1ms 预算 / 每步 0.25ms 只能跑 4 步');
  assert.equal(status.limited, true);
  assert.ok(status.backlogSeconds <= 0.5 + 1e-9, '积压不超过上限');
  assert.ok(status.actualSpeed > 0 && status.actualSpeed < 480, '实际倍率必须低于目标');
  assert.ok(Math.abs(status.actualSpeed - simSeconds / 0.5) < 1e-9, '实测倍率 = 仿真秒 / 墙钟秒');
  assert.ok(steps < 30 * 48);
});

test('单帧步数有硬上限，时间戳异常也不会一帧跑数百步', () => {
  const clock = createPlaybackClock({ now: () => 0, maxStepsPerFrame: 120 });
  let steps = 0;
  clock.advance(0.1, 480, () => { steps++; });
  assert.equal(steps, 120);
  const status = clock.status();
  assert.equal(status.limited, true);
  assert.equal(status.backlogSeconds, 0.5);
});

test('实测倍率按真实墙钟计，长卡顿不会被 0.1 秒推进上限伪装成高倍率', () => {
  const clock = createPlaybackClock({ now: () => 0 });
  let steps = 0;
  clock.advance(0.1, 480, () => { steps++; }, 1.0); // 真实卡了 1 秒，只允许推进 0.1 秒输入
  assert.equal(steps, 120);
  assert.equal(clock.status().actualSpeed, 12, '12 仿真秒 / 1 墙钟秒');
});

test('降速立即丢弃旧积压，暂停/重置清空实测值', () => {
  const clock = createPlaybackClock({ now: () => 0 });
  clock.advance(0.1, 480, () => {});
  assert.equal(clock.status().backlogSeconds, 0.5);

  let steps = 0;
  clock.advance(0.05, 1, () => { steps++; });
  assert.equal(steps, 0, '0.05 秒在 1× 下不足一步，且不从 480× 的积压里补跑');
  assert.ok(clock.status().backlogSeconds < 0.1);
  assert.equal(clock.status().actualSpeed, null, '换挡后旧倍率不应继续显示');

  clock.reset();
  assert.deepEqual(clock.status(), {
    targetSpeed: null, actualSpeed: null, limited: false, stepsLastFrame: 0, backlogSeconds: 0
  });
});
