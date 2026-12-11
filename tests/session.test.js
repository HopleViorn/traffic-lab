import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker as NodeWorker } from 'node:worker_threads';
import { createDefaultNetworkDefinition, createNetwork } from '../src/simulation/network.js';
import { createSimulationSession } from '../src/simulation/session.js';
import { createSimulation } from '../src/simulation/simulation.js';
import { mulberry32 } from '../src/simulation/utils.js';
import { carPoint } from '../src/render/agents.js';

class TestWorker {
  constructor(entry) {
    this.worker = new NodeWorker(`
      const { parentPort, workerData } = require('node:worker_threads');
      globalThis.self = { postMessage: (...args) => parentPort.postMessage(...args) };
      import(workerData).then(() => {
        parentPort.on('message', data => self.onmessage({ data }));
      }).catch(err => { throw err; });
    `, { eval: true, workerData: entry.href });
  }
  addEventListener(event, fn) {
    this.worker.on(event, value => fn(event === 'message' ? { data: value } : {
      message: value?.message, preventDefault() {}
    }));
  }
  postMessage(data) { this.worker.postMessage(data); }
  terminate() { void this.worker.terminate(); }
}

const definition = createDefaultNetworkDefinition();
const seed = 7;
const population = 120;
const create = (backend, options) => createSimulationSession({
  net: createNetwork(definition), definition, backend, seed, population, ...options
});

function stepDirect(sim, seconds) {
  for (let i = 0; i < seconds * 10; i++) sim.step(0.1);
}

test('主线程和 Worker 的固定步长、跨日、存档续跑与原内核一致', async t => {
  const originalWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: TestWorker });
  t.after(() => {
    if (originalWorker) Object.defineProperty(globalThis, 'Worker', originalWorker);
    else delete globalThis.Worker;
  });
  const core = createSimulation({ network: createNetwork(definition), random: mulberry32(seed), population });
  core.reset();
  const initial = core.createSnapshot();
  initial.simTime = 5500;
  const local = await create('local', { snapshot: initial });
  const worker = await create('worker', { snapshot: initial });
  t.after(() => { local.dispose(); worker.dispose(); });
  assert.equal(worker.backend, 'worker');

  const restoredCore = createSimulation({ network: createNetwork(definition), snapshot: initial });
  await Promise.all([local.tick(800), worker.tick(800)]);
  stepDirect(restoredCore, 800);
  assert.ok(worker.cars.length > 0, '验证窗口必须实际有车');
  assert.deepEqual(await local.createSnapshot(), restoredCore.createSnapshot());
  assert.deepEqual(await worker.createSnapshot(), restoredCore.createSnapshot());
  for (const car of worker.cars) {
    const reference = restoredCore.cars.find(c => c.id === car.id);
    assert.deepEqual(carPoint(worker.net, car), carPoint(restoredCore.net, reference));
    assert.equal(worker.estimateDriveRemaining(car), restoredCore.estimateDriveRemaining(reference));
  }

  await worker.selectPerson(worker.people[0]);
  await worker.setPlayback({ paused: true, speed: 480 });
  const saved = await worker.createSnapshot();
  // 用无在途行程的快照跨日，避免跳时使在途状态人为超时。
  const next = { ...initial, simTime: 86399.9, paused: saved.paused, speedMultiplier: saved.speedMultiplier,
    selectedPersonId: saved.selectedPersonId };
  const fromWorker = await create('worker', { snapshot: next });
  const fromLocal = await create('local', { snapshot: next });
  t.after(() => { fromWorker.dispose(); fromLocal.dispose(); });
  assert.equal(fromWorker.selectedPerson.id, 1);
  assert.equal(fromWorker.paused, true);
  assert.equal(fromWorker.speed, 480);
  fromWorker.advance(5);
  assert.equal((await fromWorker.createSnapshot()).simTime, next.simTime);
  await Promise.all([fromWorker.tick(1), fromLocal.tick(1)]);
  assert.equal(fromWorker.dayIndex, 2);
  assert.equal(fromWorker.selectedPerson.id, 1);
  assert.deepEqual(await fromWorker.createSnapshot(), await fromLocal.createSnapshot());
});

test('渲染快照与权威状态隔离，人口重置和按需查详情不复用旧帧', async t => {
  const sim = await create('local');
  t.after(() => sim.dispose());
  const before = await sim.createSnapshot();
  sim.people[0].x = -99999;
  sim.trains[0].load.push(1);
  const detail = await sim.personDetail(1);
  detail.walk = { total: 100 };
  assert.deepEqual(await sim.createSnapshot(), before);
  await sim.selectPerson(sim.people[0]);
  assert.equal(sim.selectedPerson.x, before.people[0].x);
  const previous = sim.people;
  await sim.setPopulation(20);
  assert.notEqual(sim.people, previous);
  assert.equal(sim.population, 20);
  assert.equal(sim.people.length, 20);
  assert.equal(sim.selectedPerson, null);
  assert.equal(sim.time, 0);
  await assert.rejects(sim.tick(1, 0), /参数无效/);
});
