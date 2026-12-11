import { M_PER_PX, SIM_STEP_SECONDS } from './constants.js';
import { createNetwork } from './network.js';
import { createSimulation } from './simulation.js';
import { createPlaybackClock, mulberry32 } from './utils.js';
import { copyPerson, createSnapshotPublisher } from './view-snapshot.js';
import { carPoint } from './geometry.js';

function continuity(sim, seconds, step) {
  const prev = new Map();
  let worst = { over: 0, d: 0, allowed: 0, carId: null, at: 0 };
  let worstAngle = { dTheta: 0, rate: 0, carId: null, at: 0 };
  for (let t = 0; t < seconds; t += step) {
    sim.step(step);
    for (const car of sim.cars) {
      const p = carPoint(sim.net, car);
      const q = prev.get(car.id);
      if (q) {
        const d = Math.hypot(p.x - q.x, p.y - q.y);
        const allowed = car.v * step / M_PER_PX + 0.75;
        if (d - allowed > worst.over) worst = { over: d - allowed, d, allowed, carId: car.id, at: sim.time };
        const dTheta = Math.atan2(Math.sin(p.angle - q.angle), Math.cos(p.angle - q.angle));
        const rate = Math.abs(dTheta) / step;
        if (rate > worstAngle.rate) worstAngle = { dTheta, rate, carId: car.id, at: sim.time };
      }
      prev.set(car.id, p);
    }
  }
  return { worst, worstAngle, seconds, simTime: sim.time };
}

export function createSessionRuntime() {
  let sim, publish;
  let allPaths = false;
  const playback = createPlaybackClock();
  const project = full => publish({ full, allPaths });

  return function dispatch({ type, args = {} }) {
    let frame, value;
    switch (type) {
      case 'initialize': {
        const { definition, population, snapshot, seed, speed, paused } = args;
        const next = createSimulation({ network: createNetwork(definition), population, snapshot,
          ...(seed !== undefined && { random: mulberry32(seed) }) });
        if (snapshot == null) next.reset();
        if (speed !== undefined) next.speed = speed;
        if (paused !== undefined) next.paused = paused;
        sim = next;
        playback.reset();
        publish = createSnapshotPublisher(sim);
        frame = project(true);
        break;
      }
      case 'advance': {
        if (!sim.paused) {
          const steps = playback.advance(Math.min(0.1, args.elapsed), sim.speed, sim.step, args.elapsed);
          if (steps) frame = project(false);
        }
        break;
      }
      case 'resetClock': playback.reset(); break;
      case 'playback':
        if (args.speed !== undefined) sim.speed = args.speed;
        if (args.paused !== undefined) {
          sim.paused = args.paused;
          playback.reset();
        }
        break;
      case 'reset':
      case 'population':
        if (type === 'reset') sim.reset();
        else value = sim.setPopulation(args.population);
        playback.reset();
        frame = project(true);
        break;
      case 'select':
        sim.selectPerson(sim.findPerson(args.id));
        frame = project(false);
        break;
      case 'allPaths':
        allPaths = Boolean(args.enabled);
        frame = project(false);
        break;
      case 'save': value = sim.createSnapshot(); break;
      case 'person': value = copyPerson(sim.findPerson(args.id)); break;
      case 'connectors':
        value = Array.from(sim.net.connectors.values(), c => ({ from: c.fromId, to: c.toId,
          fromLane: c.fromLane ?? 0, toLane: c.toLane ?? 0, len: c.len, vCap: c.vCap,
          pts: c.pts.map(({ x, y }) => ({ x, y })) }));
        break;
      case 'tick': {
        const { seconds, step = SIM_STEP_SECONDS } = args;
        if (!Number.isFinite(seconds) || seconds < 0 || !Number.isFinite(step) || step <= 0
          || seconds / step > 1_000_000) throw new RangeError('手动推进参数无效。');
        const steps = Math.floor(seconds / step + 1e-9);
        for (let i = 0; i < steps; i++) sim.step(step);
        const tail = seconds - steps * step;
        if (tail > 1e-9) sim.step(tail);
        playback.reset();
        value = sim.time;
        frame = project(false);
        break;
      }
      case 'continuity': {
        const { seconds, step } = args;
        if (!Number.isFinite(seconds) || seconds < 0 || !Number.isFinite(step) || step <= 0
          || seconds / step > 1_000_000) throw new RangeError('连续性检查参数无效。');
        value = continuity(sim, seconds, step);
        playback.reset();
        frame = project(false);
        break;
      }
      default: throw new Error(`未知仿真命令：${type}。`);
    }
    return { frame, value, paused: sim.paused, speed: sim.speed, status: playback.status() };
  };
}
