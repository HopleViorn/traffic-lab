// 纯内核性能基准（Node CLI）：只跑仿真，不建 canvas / 不碰 DOM。
//
// 目的：在改内核前后用同一份场景、同一个种子、同一段固定高峰窗口，得到可比较的
// 吞吐与确定性摘要。默认先推进到 08:15（相对 06:00 的 8,100 仿真秒）早高峰，
// 再在 10 分钟的高峰窗口里计时；不做全天回放，也不拿空车样本冒充峰值。
//
// 用法：
//   node bench/node-perf.mjs --n 400
//   node bench/node-perf.mjs --n 400,2000,20000 --label before
//   node bench/node-perf.mjs --n 20000 --rev HEAD --label before   # 冻结 git HEAD 的 src
//   node bench/node-perf.mjs --n 400 --warmup 8100 --measure 600 --repeat 3
//
// 说明：
// - `--rev <git-ref>` 用 `git archive` 把该版本的 src/ 解到临时目录再导入，
//   因此等工作区被改动后仍能重跑“原版”，不受未提交修改影响。
// - 每个 n 默认在独立子进程里跑，避免 20000 人的堆影响后续小样本。
// - 结果写入 bench/results/（已 gitignore），同时把摘要打印到 stdout。

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const RESULTS_DIR = join(HERE, 'results');

// ---------------- 参数 ----------------
const HELP = `纯内核性能基准：固定种群 + 固定种子跑到 08:15，再在高峰窗口计时。

用法：
  node bench/node-perf.mjs --n 400
  node bench/node-perf.mjs --n 400,2000,20000 --label before
  node bench/node-perf.mjs --n 20000 --rev HEAD --label before-head
  node bench/node-perf.mjs --n 400 --repeat 3 --label noisy

参数：
  --n <列表>        人口，逗号分隔（1–20000；默认 400）；多个 n 各起独立子进程
  --warmup <秒>     预热到的仿真秒（默认 8100，即 06:00 起 08:15）
  --measure <秒>    计时窗口仿真秒（默认 600；建议 900 覆盖 08:15–08:30）
  --dt <秒>         固定步长（默认 0.1）
  --seed <整数>     随机种子（默认 20251209）
  --metro <0|1>     是否启用地铁（默认 1）
  --rev <git-ref>   用 git archive 冻结该版本 src 后测试（如 HEAD）
  --label <名字>    结果文件名后缀（默认取 HEAD 短哈希）
  --repeat <次数>   同一配置重复，报告每次结果
  --digest-every <秒>  确定性摘要间隔（默认 600）
  --sample-every <步>  车辆状态采样步长（默认 10）
  --max-wall <秒>   预热墙钟上限，超时中止
  --json <路径|->   指定结果文件，- 表示只输出 JSON
  --quiet           不打印逐项摘要
  -h, --help        显示本帮助

摘要：digests.end / digests.sequence 逐位可比；吞吐随 JIT 与热节流波动。
`;

function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    process.exit(0);
  }
  const out = {
    n: [400], warmup: 8100, measure: 600, dt: 0.1, seed: 20251209, metro: true,
    rev: null, label: '', repeat: 1, digestEvery: 600, json: null, quiet: false,
    child: false, maxWall: 0, sampleEvery: 10
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${a} 缺少值`);
      return argv[++i];
    };
    switch (a) {
      case '--n': out.n = next().split(',').map(v => Number(v.trim())); break;
      case '--warmup': out.warmup = Number(next()); break;
      case '--measure': out.measure = Number(next()); break;
      case '--dt': out.dt = Number(next()); break;
      case '--seed': out.seed = Number(next()); break;
      case '--metro': out.metro = next() !== '0'; break;
      case '--rev': out.rev = next(); break;
      case '--label': out.label = next(); break;
      case '--repeat': out.repeat = Math.max(1, Number(next()) | 0); break;
      case '--digest-every': out.digestEvery = Number(next()); break;
      case '--sample-every': out.sampleEvery = Math.max(1, Number(next()) | 0); break;
      case '--json': out.json = next(); break;
      case '--stdout': out.json = '-'; break;
      case '--quiet': out.quiet = true; break;
      case '--child': out.child = true; break;
      case '--max-wall': out.maxWall = Number(next()); break;
      default: throw new Error(`未知参数：${a}`);
    }
  }
  for (const n of out.n) {
    if (!Number.isSafeInteger(n) || n < 1 || n > 20000) throw new Error(`人数无效：${n}`);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const log = (...xs) => { if (!args.quiet) console.error(...xs); };

// ---------------- 版本冻结 ----------------
// 返回 { srcDir, meta }。--rev 时把 src/ 解到临时目录；否则直接用工作区 src。
function materializeSource() {
  if (!args.rev) {
    return { srcDir: join(ROOT, 'src'), tmp: null, meta: { source: 'worktree', rev: null } };
  }
  const tmp = mkdtempSync(join(tmpdir(), 'traffic-lab-rev-'));
  let rev = args.rev;
  try { rev = execFileSync('git', ['rev-parse', args.rev], { cwd: ROOT, encoding: 'utf8' }).trim(); }
  catch { throw new Error(`无法解析 git ref：${args.rev}`); }
  const archive = execFileSync('git', ['archive', '--format=tar', rev, 'src'], { cwd: ROOT });
  const untar = spawnSync('tar', ['-x', '-C', tmp], { input: archive });
  if (untar.status !== 0) throw new Error(`解档 ${rev} 失败：${untar.stderr?.toString() || untar.status}`);
  // 临时目录没有 package.json，.js 会被当成 CommonJS；补一个只含 type 的。
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ type: 'module' }));
  return { srcDir: join(tmp, 'src'), tmp, meta: { source: 'git', rev, requested: args.rev } };
}

function gitMeta() {
  try {
    const rev = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
    return { head: rev, dirty: status.trim().length > 0 };
  } catch { return { head: null, dirty: null }; }
}

// ---------------- 确定性摘要 ----------------
// 双通道 32 位 FNV-1a，只对量化后的整数与字符做运算，跨机器/跨运行稳定。
// 用它可以比较改内核前后同一时刻的状态是否逐位一致（允许浮点量化误差之外的差异）。
function createHasher() {
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  const word = (w) => {
    const x = w | 0;
    h1 = Math.imul(h1 ^ x, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ x, 2654435761) >>> 0;
  };
  return {
    int: word,
    // 以 1/scale 为粒度量化浮点；NaN/Infinity 单独编码，避免静默混同。
    num(v, scale = 1000) {
      if (!Number.isFinite(v)) { word(0x7fffffff); word(Number.isNaN(v) ? 1 : v > 0 ? 2 : 3); return; }
      const q = Math.round(v * scale);
      if (q > 2147483647 || q < -2147483648) { word(0x7ffffffe); word((q / 2) | 0); return; }
      word(q);
    },
    str(s) {
      const v = String(s);
      word(v.length);
      for (let i = 0; i < v.length; i++) word(v.charCodeAt(i));
    },
    hex() {
      return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
    }
  };
}

const stateCode = (() => {
  const codes = new Map();
  return (s) => {
    if (!codes.has(s)) codes.set(s, codes.size + 1);
    return codes.get(s);
  };
})();

function peopleHistogram(sim) {
  const hist = Object.create(null);
  for (const p of sim.people) {
    const k = `${p.state}/${p.mode ?? '-'}`;
    hist[k] = (hist[k] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(hist).sort(([a], [b]) => a.localeCompare(b)));
}

function trafficCounters(sim) {
  let cross = 0, stopped = 0, sumV = 0, sumS = 0;
  for (const c of sim.cars) {
    if (c.cross) cross++;
    if (c.v < 0.25) stopped++;
    sumV += c.v;
    sumS += c.s;
  }
  const n = sim.cars.length;
  return {
    cars: n, cross, stopped,
    avgV: n ? sumV / n : 0,
    avgS: n ? sumS / n : 0
  };
}

// 摘要覆盖：时刻、累计计数、所有人、所有车（按 id 排序）、地铁列车、站台队列。
// 车与队列顺序可能随内部容器遍历变化，先排序再入摘要。
function digest(sim, net, withDetails = false) {
  const h = createHasher();
  h.num(sim.time, 1000);
  h.int(sim.dayIndex); h.num(sim.dayStart, 1000);
  const c = sim.counts;
  for (const k of ['morningDeparted', 'eveningDeparted', 'morningDone', 'eveningDone', 'carLegs', 'metroLegs', 'walkLegs']) h.int(c[k] | 0);

  h.int(sim.people.length);
  const personById = new Map();
  for (const p of sim.people) {
    personById.set(p.id, p);
    h.int(p.id);
    h.int(stateCode(p.state));
    h.str(p.mode ?? '');
    h.str(p.leg ?? '');
    h.str(p.phase ?? '');
    h.int(p.carId ?? -1);
    h.int(p.trainId ?? -1);
  }

  const cars = [...sim.cars].sort((a, b) => a.id - b.id);
  h.int(cars.length);
  for (const car of cars) {
    h.int(car.id);
    h.int(car.edge);
    h.num(car.s, 100);
    h.num(car.v, 1000);
    h.int(car.lane ?? 0);
    h.int(car.cross ? 1 : 0);
    h.int(car.nextEdgeId ?? -1);
  }

  const trains = [...sim.trains].sort((a, b) => a.id - b.id);
  h.int(trains.length);
  for (const t of trains) {
    h.int(t.id); h.str(t.state); h.num(t.pos, 100); h.int(t.dir);
    h.int(t.nextStation); h.int(t.load.length);
    for (const id of [...t.load].sort((a, b) => a - b)) h.int(id);
  }

  h.int(sim.stationQueues.length);
  for (let i = 0; i < sim.stationQueues.length; i++) {
    const q = sim.stationQueues[i];
    h.int(i); h.int(q.length);
    for (const id of [...q].sort((a, b) => a - b)) h.int(id);
  }

  h.int(sim.leisurePeople.length);
  for (const p of [...sim.leisurePeople].sort((a, b) => a.id - b.id)) {
    h.int(p.id); h.int(stateCode(p.state)); h.str(p.mode ?? '');
  }

  h.int(net.nodes.length); h.int(net.edges.length);
  h.int(net.metro.stations.length); h.int(net.metro.lines.length);

  return {
    t: sim.time,
    hash: h.hex(),
    counts: { ...c },
    peopleHist: withDetails ? peopleHistogram(sim) : undefined,
    traffic: withDetails ? trafficCounters(sim) : undefined,
    leisure: withDetails ? sim.leisureStats : undefined,
    queues: withDetails ? sim.stationQueues.map(q => q.length) : undefined,
    driving: withDetails ? sim.drivingStats : undefined
  };
}

// ---------------- 计时工具 ----------------
const now = () => performance.now();
const quantile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)))];
function summarize(values) {
  const a = Float64Array.from(values).sort();
  const n = a.length;
  let sum = 0;
  for (const v of a) sum += v;
  return {
    n, mean: sum / n, p50: quantile(a, 0.5), p95: quantile(a, 0.95), p99: quantile(a, 0.99), max: a[n - 1]
  };
}

function cpuCalib(iterations = 3_000_000) {
  let x = 0;
  const t0 = now();
  for (let i = 0; i < iterations; i++) x += Math.sqrt(i) * 0.5;
  return { ms: now() - t0, guard: x > 0 };
}

function rssMb() { return Math.round(process.memoryUsage().rss / 1048576); }

// ---------------- 单次运行 ----------------
async function runOnce(n, { srcDir, meta }) {
  const modules = {
    network: pathToFileURL(join(srcDir, 'simulation/network.js')).href,
    simulation: pathToFileURL(join(srcDir, 'simulation/simulation.js')).href,
    constants: pathToFileURL(join(srcDir, 'simulation/constants.js')).href,
    utils: pathToFileURL(join(srcDir, 'simulation/utils.js')).href
  };
  const { createDefaultNetworkDefinition, createNetwork } = await import(modules.network);
  const { createSimulation } = await import(modules.simulation);
  const { DAY_LENGTH, SIM_STEP_SECONDS, POPULATION } = await import(modules.constants);
  const { mulberry32 } = await import(modules.utils);

  if (n !== POPULATION) log(`  人数 ${n}（默认 ${POPULATION}）`);
  const peakT = args.warmup;
  const calibBefore = cpuCalib();
  const rssBefore = rssMb();

  const tNet0 = now();
  const def = createDefaultNetworkDefinition();
  if (!args.metro) { def.stations = []; def.lines = []; }
  const network = createNetwork(def);
  const networkMs = now() - tNet0;

  const tSim0 = now();
  const sim = createSimulation({ network, population: n, random: mulberry32(args.seed) });
  sim.reset();
  const simInitMs = now() - tSim0;

  const dt = args.dt;
  const warmupSteps = Math.round(peakT / dt);
  const measureSteps = Math.round(args.measure / dt);
  const digestEverySteps = Math.max(1, Math.round(args.digestEvery / dt));
  const checkpoints = [];
  const buckets = [];

  const warmStart = now();
  let warmStepCpu = 0;
  let peak = { cars: 0, t: 0, cross: 0 };
  const pushCheckpoint = (withDetails) => {
    const d = digest(sim, network, withDetails);
    checkpoints.push(d);
    return d;
  };

  const warmDigest = pushCheckpoint(false);
  for (let i = 0; i < warmupSteps; i++) {
    const a = now();
    sim.step(dt);
    warmStepCpu += now() - a;
    if (sim.cars.length > peak.cars) {
      let cross = 0;
      for (const c of sim.cars) if (c.cross) cross++;
      peak = { cars: sim.cars.length, t: sim.time, cross };
    }
    if ((i + 1) % digestEverySteps === 0) pushCheckpoint(false);
    if (args.maxWall && now() - warmStart > args.maxWall * 1000) {
      throw new Error(`预热超过 --max-wall ${args.maxWall}s（已到 t=${sim.time.toFixed(1)}，共 ${i + 1} 步）`);
    }
  }
  const warmMs = now() - warmStart;
  const warmEndT = sim.time;

  const atPeak = trafficCounters(sim);
  const peakDigest = pushCheckpoint(true);

  // ---- 计时窗口：每步只读 cars.length；跨路口/停车/平均速度按 sampleEvery 步采样，
  // 避免额外的 O(cars) 扫描影响纯 step 计时。 ----
  const stepMs = new Float64Array(measureSteps);
  const carSeries = new Int32Array(measureSteps);
  const measureDigests = [];
  let sampleCars = 0, sampleCross = 0, sampleStopped = 0, sampleSumV = 0, samples = 0;
  const bucketSeconds = 300;
  let bucket = { t0: sim.time, steps: 0, cpu: 0, cars: 0, cross: 0, stopped: 0, speed: 0, n: 0 };

  const measureStart = now();
  let measureCpu = 0;
  for (let i = 0; i < measureSteps; i++) {
    const a = now();
    sim.step(dt);
    const ms = now() - a;
    stepMs[i] = ms;
    measureCpu += ms;
    const nc = sim.cars.length;
    carSeries[i] = nc;
    bucket.steps++;
    bucket.cpu += ms;
    if (i % args.sampleEvery === 0) {
      let cross = 0, stopped = 0, sumV = 0;
      for (const c of sim.cars) {
        if (c.cross) cross++;
        if (c.v < 0.25) stopped++;
        sumV += c.v;
      }
      sampleCars += nc; sampleCross += cross; sampleStopped += stopped; sampleSumV += sumV; samples++;
      bucket.cars += nc; bucket.cross += cross; bucket.stopped += stopped; bucket.speed += sumV; bucket.n++;
    }
    if (bucket.steps * dt >= bucketSeconds) {
      buckets.push({
        t: bucket.t0, seconds: bucket.steps * dt,
        stepCpuMean: bucket.cpu / bucket.steps,
        cars: bucket.n ? bucket.cars / bucket.n : 0,
        cross: bucket.n ? bucket.cross / bucket.n : 0,
        stopped: bucket.n ? bucket.stopped / bucket.n : 0,
        avgV: bucket.n && bucket.cars ? bucket.speed / bucket.cars : 0
      });
      bucket = { t0: sim.time, steps: 0, cpu: 0, cars: 0, cross: 0, stopped: 0, speed: 0, n: 0 };
    }
    if ((i + 1) % digestEverySteps === 0) measureDigests.push(pushCheckpoint(false));
  }
  const measureMs = now() - measureStart;
  if (bucket.steps > 0) {
    buckets.push({
      t: bucket.t0, seconds: bucket.steps * dt,
      stepCpuMean: bucket.cpu / bucket.steps,
      cars: bucket.n ? bucket.cars / bucket.n : 0,
      cross: bucket.n ? bucket.cross / bucket.n : 0,
      stopped: bucket.n ? bucket.stopped / bucket.n : 0,
      avgV: bucket.n && bucket.cars ? bucket.speed / bucket.cars : 0
    });
  }
  const finalDigest = pushCheckpoint(true);
  const calibAfter = cpuCalib();
  const rssAfter = rssMb();

  const stepSum = summarize(stepMs);
  const carsMean = carSeries.reduce((s, v) => s + v, 0) / carSeries.length;
  let carsMax = 0;
  for (const v of carSeries) if (v > carsMax) carsMax = v;

  const simRate = args.measure / (measureMs / 1000); // 仿真秒 / 墙钟秒
  const fullDayHours = DAY_LENGTH / simRate / 3600;

  return {
    meta: {
      ...meta,
      ...gitMeta(),
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      cpu: os.cpus()[0]?.model ?? null,
      cpus: os.cpus().length,
      runAt: new Date().toISOString(),
      args: {
        n, seed: args.seed, dt, metro: args.metro, warmup: args.warmup,
        measure: args.measure, digestEvery: args.digestEvery, sampleEvery: args.sampleEvery
      }
    },
    config: {
      n, seed: args.seed, dt, metro: args.metro,
      warmupSimSeconds: args.warmup, measureSimSeconds: args.measure,
      warmupSteps, measureSteps, peakT
    },
    network: {
      nodes: network.nodes.length,
      edges: network.edges.length,
      stations: network.metro.stations.length,
      lines: network.metro.lines.length,
      trains: sim.trains.length
    },
    init: { networkMs, simulationMs: simInitMs, totalMs: networkMs + simInitMs },
    warmup: {
      steps: warmupSteps, wallMs: warmMs, stepCpuMs: warmStepCpu,
      simRate: args.warmup / (warmMs / 1000),
      endT: warmEndT,
      peak,
      atPeak,
      digest: warmDigest.hash
    },
    measure: {
      steps: measureSteps, wallMs: measureMs, stepCpuMs: measureCpu,
      pureSimMs: measureCpu,
      step: { mean: stepSum.mean, p50: stepSum.p50, p95: stepSum.p95, p99: stepSum.p99, max: stepSum.max },
      cars: { mean: carsMean, max: carsMax, end: sim.cars.length },
      crossMean: samples ? sampleCross / samples : 0,
      stoppedMean: samples ? sampleStopped / samples : 0,
      avgV: samples && sampleCars ? sampleSumV / sampleCars : 0,
      simRate,
      realtimeFactorAt480x: simRate / 480,
      fullDayEstimateHours: fullDayHours,
      perFrameBudgetPctAt480x: (stepSum.mean * (480 / 10)) / (1000 / 60) * 100,
      buckets
    },
    digests: {
      warmupStart: warmDigest.hash,
      peak: peakDigest.hash,
      end: finalDigest.hash,
      sequence: measureDigests.map(d => `${Math.round(d.t)}:${d.hash}`),
      final: finalDigest
    },
    state: {
      counts: finalDigest.counts,
      peopleHist: finalDigest.peopleHist,
      traffic: finalDigest.traffic,
      queues: finalDigest.queues,
      leisure: finalDigest.leisure,
      driving: finalDigest.driving
    },
    env: {
      rssBeforeMb: rssBefore, rssAfterMb: rssAfter,
      calibBeforeMs: calibBefore.ms, calibAfterMs: calibAfter.ms,
      calibDriftPct: 100 * (calibAfter.ms - calibBefore.ms) / calibBefore.ms
    }
  };
}

// ---------------- 输出 ----------------
function fmt(x, d = 2) { return Number.isFinite(x) ? Number(x).toFixed(d) : '—'; }

function printSummary(r) {
  const m = r.measure;
  const lines = [
    `n=${r.config.n}  seed=${r.config.seed}  metro=${r.config.metro ? 1 : 0}  dt=${r.config.dt}`,
    `网络: ${r.network.nodes} 节点 / ${r.network.edges} 边 / ${r.network.stations} 站 / ${r.network.trains} 列车`,
    `初始化: network ${fmt(r.init.networkMs, 1)}ms + sim ${fmt(r.init.simulationMs, 1)}ms = ${fmt(r.init.totalMs, 1)}ms`,
    `预热 ${r.warmup.steps} 步到 t=${fmt(r.warmup.endT)}s, 墙钟 ${fmt(r.warmup.wallMs / 1000, 2)}s, 峰值车 ${r.warmup.peak.cars} (t=${fmt(r.warmup.peak.t)}s)`,
    `高峰起点: 车 ${r.warmup.atPeak.cars}, 跨路口 ${r.warmup.atPeak.cross}, 停驶 ${r.warmup.atPeak.stopped}, 均速 ${fmt(r.warmup.atPeak.avgV)} m/s`,
    `计时窗口 ${r.measure.steps} 步 (${r.config.measureSimSeconds}s): 墙钟 ${fmt(m.wallMs / 1000, 2)}s`,
    `单步 ms: mean ${fmt(m.step.mean, 3)} / p50 ${fmt(m.step.p50, 3)} / p95 ${fmt(m.step.p95, 3)} / p99 ${fmt(m.step.p99, 3)} / max ${fmt(m.step.max, 2)}`,
    `吞吐 ${fmt(m.simRate, 1)} 仿真秒/墙钟秒  = 480× 的 ${fmt(m.realtimeFactorAt480x * 100, 0)}%`,
    `车: 均值 ${fmt(m.cars.mean, 1)} / 最大 ${m.cars.max} / 末 ${m.cars.end}；跨路口均值 ${fmt(m.crossMean, 1)}；停驶均值 ${fmt(m.stoppedMean, 1)}；均速 ${fmt(m.avgV)} m/s`,
    `全天估算 ${fmt(m.fullDayEstimateHours, 2)} 小时；480× 每帧预算 ${fmt(m.perFrameBudgetPctAt480x, 0)}%`,
    `摘要 warmup=${r.digests.warmupStart} peak=${r.digests.peak} end=${r.digests.end}`,
    `校准 ${fmt(r.env.calibBeforeMs, 1)}→${fmt(r.env.calibAfterMs, 1)}ms (${fmt(r.env.calibDriftPct, 1)}%)，RSS ${r.env.rssBeforeMb}→${r.env.rssAfterMb}MB`
  ];
  return lines.join('\n');
}

function table(rows) {
  const head = ['n', 'peakCars', 'stepP50', 'stepP95', 'simRate', '×480', 'endDigest'];
  const body = rows.map(r => [
    r.config.n, r.warmup.peak.cars, fmt(r.measure.step.p50, 3), fmt(r.measure.step.p95, 3),
    fmt(r.measure.simRate, 1), fmt(r.measure.realtimeFactorAt480x * 100, 0) + '%', r.digests.end
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map(b => String(b[i]).length)));
  const line = (cells) => cells.map((c, i) => String(c).padEnd(widths[i])).join('  ');
  return [line(head), line(widths.map(w => '-'.repeat(w))), ...body.map(line)].join('\n');
}

// ---------------- 主流程 ----------------
async function main() {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const source = materializeSource();
  const label = args.label || `${(source.meta.rev ?? gitMeta().head ?? 'worktree').slice(0, 8)}${gitMeta().dirty ? '-dirty' : ''}`;

  try {
    const runs = [];
    if (args.n.length === 1 || args.child) {
      for (const n of args.n) {
        log(`\n===== n=${n} =====`);
        let best = null;
        for (let rep = 0; rep < args.repeat; rep++) {
          if (args.repeat > 1) log(`  第 ${rep + 1}/${args.repeat} 次`);
          const r = await runOnce(n, source);
          runs.push(r);
          if (!best || r.measure.simRate > best.measure.simRate) best = r;
          if (!args.quiet && args.json !== '-') console.log(printSummary(r));
        }
      }
      const payload = runs.length === 1 ? runs[0] : { label, runs, bestByN: args.n.map(n => runs.filter(r => r.config.n === n).sort((a, b) => b.measure.simRate - a.measure.simRate)[0]) };
      const outJson = typeof payload === 'object' && payload.runs ? payload : payload;
      const path = args.json === '-' ? null : (args.json || join(RESULTS_DIR, `node-${args.n.join('_')}-${label}.json`));
      if (path) {
        writeFileSync(path, JSON.stringify(outJson, null, 2));
        log(`\n写入 ${path}`);
      }
      if (args.json === '-' || args.quiet) process.stdout.write(JSON.stringify(outJson) + '\n');
      if (runs.length > 1 && args.json !== '-') console.log('\n' + table(runs));
    } else {
      // 多个 n：逐个起子进程，隔离堆与 JIT。
      const results = [];
      for (const n of args.n) {
        log(`\n===== n=${n}（子进程）=====`);
        const childArgs = [
          fileURLToPath(import.meta.url),
          '--child', '--quiet', '--n', String(n),
          '--warmup', String(args.warmup), '--measure', String(args.measure), '--dt', String(args.dt),
          '--seed', String(args.seed), '--metro', args.metro ? '1' : '0',
          '--digest-every', String(args.digestEvery), '--sample-every', String(args.sampleEvery)
        ];
        if (args.rev) childArgs.push('--rev', args.rev);
        const res = spawnSync(process.execPath, childArgs, {
          cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
          env: { ...process.env }
        });
        if (res.status !== 0) {
          throw new Error(`n=${n} 失败（exit ${res.status}）：\n${res.stderr?.slice(-4000) || ''}`);
        }
        const parsed = JSON.parse(res.stdout.trim().split('\n').filter(Boolean).at(-1));
        results.push(parsed);
        writeFileSync(join(RESULTS_DIR, `node-${n}-${label}.json`), JSON.stringify(parsed, null, 2));
        if (args.json !== '-') console.log(printSummary(parsed) + '\n');
      }
      const payload = { label, generatedAt: new Date().toISOString(), runs: results };
      const path = args.json === '-' ? null : (args.json || join(RESULTS_DIR, `node-suite-${label}.json`));
      if (path && args.json !== '-') writeFileSync(path, JSON.stringify(payload, null, 2));
      if (args.json !== '-') console.log(table(results));
      log(`\n写入 ${path ?? 'stdout'}`);
      if (args.json === '-') process.stdout.write(JSON.stringify(payload) + '\n');
    }
  } finally {
    if (source.tmp) rmSync(source.tmp, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error('\n基准失败：' + (err?.stack || err));
  process.exit(1);
});
