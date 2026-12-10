'use strict';
// 逐 agent 决策的算力基准：在 50 辆车、60 fps 的规模下，比较三类 per-agent 策略的实时开销。
// 1) rule:   IDM 纵向 + 固定参数（现状基线）
// 2) lattice: Frenet 候选轨迹采样 + 代价评估 + argmin（每 0.1s 决策一次）
// 3) mlp:    2 层小网络策略（每 0.1s 决策一次），128-64-32-4
// 4) big:    一个 ~8M 参数 Transformer block 的量级估算（不实跑，用 MAC 计数）

const N_AGENTS = 50;
const DT = 1 / 60;          // 仿真步长
const DECIDE_EVERY = 0.1;   // 10 Hz 决策
const FRAMES = 600;         // 10 秒
const N_NEIGHBORS = 12;

function rnd(a, b) { return a + Math.random() * (b - a); }

// ---------------- 1) IDM 基线 ----------------
function benchRule() {
  const cars = [];
  for (let i = 0; i < N_AGENTS; i++) {
    cars.push({ s: rnd(0, 400), v: rnd(5, 15), v0: rnd(10, 18), a: 2, b: 2.5, s0: 2, T: 1.2, gap: rnd(8, 40), leadV: rnd(5, 15) });
  }
  const t0 = process.hrtime.bigint();
  for (let f = 0; f < FRAMES; f++) {
    for (let i = 0; i < N_AGENTS; i++) {
      const c = cars[i];
      const sStar = c.s0 + Math.max(0, c.v * c.T + c.v * (c.v - c.leadV) / (2 * Math.sqrt(c.a * c.b)));
      const acc = c.a * (1 - Math.pow(c.v / c.v0, 4) - Math.pow(sStar / Math.max(0.4, c.gap), 2));
      c.v = Math.max(0, c.v + Math.max(-7, Math.min(c.a, acc)) * DT);
      c.s += c.v * DT;
      c.gap = Math.max(2, c.gap + (c.leadV - c.v) * DT);
    }
  }
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

// ---------------- 2) Frenet/lattice 采样 + 代价 ----------------
// 候选：3 个横向目标（保持/左/右）× 4 个速度目标 = 12 条，2.5s 视界、10 个采样点
const N_LAT = 5, N_SPD = 6, N_STEPS = 20, H = 0.25;
const CAND = N_LAT * N_SPD;

function benchLattice() {
  const cars = [];
  for (let i = 0; i < N_AGENTS; i++) {
    const nb = [];
    for (let k = 0; k < N_NEIGHBORS; k++) nb.push({ x: rnd(-30, 30), y: rnd(-30, 30), vx: rnd(-8, 8), vy: rnd(-3, 3), len: 4.5, wid: 1.9 });
    cars.push({
      x: rnd(0, 800), y: rnd(0, 800), yaw: rnd(-3.14, 3.14), v: rnd(5, 15), v0: rnd(10, 18),
      lane: rnd(-2, 2), nb, policy: new Float32Array(CAND * 3), best: new Float32Array(3),
      bestCost: Infinity
    });
  }
  // 预分配候选轨迹点，避免每帧 GC
  const px = new Float32Array(CAND * N_STEPS), py = new Float32Array(CAND * N_STEPS);
  const t0 = process.hrtime.bigint();
  for (let f = 0; f < FRAMES; f++) {
    const decide = (f % Math.round(DECIDE_EVERY / DT)) === 0;
    for (let i = 0; i < N_AGENTS; i++) {
      const c = cars[i];
      if (decide) {
        let best = Infinity, bi = 0;
        for (let lat = 0; lat < N_LAT; lat++) {
          const dLat = (lat - 1) * 1.5; // 目标横向偏移（米）
          for (let sp = 0; sp < N_SPD; sp++) {
            const ci = lat * N_SPD + sp;
            const vT = c.v0 * (0.55 + 0.2 * sp);
            let cost = 0, v = c.v, x = c.x, y = c.y, yaw = c.yaw;
            for (let k = 0; k < N_STEPS; k++) {
              const a = Math.max(-4, Math.min(2.5, (vT - v) * 1.2));
              v = Math.max(0, v + a * H);
              yaw += (dLat - (x - c.x) * 0.02) * 0.05;
              x += Math.cos(yaw) * v * H;
              y += Math.sin(yaw) * v * H;
              px[ci * N_STEPS + k] = x; py[ci * N_STEPS + k] = y;
              // 安全代价：与 8 个邻居的最近距离 + TTC
              for (let j = 0; j < N_NEIGHBORS; j++) {
                const o = c.nb[j];
                const dx = o.x - x, dy = o.y - y;
                const d2 = dx * dx + dy * dy;
                if (d2 < 400) {
                  const d = Math.sqrt(d2);
                  cost += (20 - d) * 2;
                  const rvx = o.vx - Math.cos(yaw) * v, rvy = o.vy - Math.sin(yaw) * v;
                  const ttc = -(dx * rvx + dy * rvy) / (rvx * rvx + rvy * rvy + 1e-3);
                  if (ttc > 0 && ttc < 3) cost += (3 - ttc) * 40;
                }
              }
              cost += Math.abs(dLat) * 0.8 + Math.abs(a) * 0.3 + (vT - v) * (vT - v) * 0.1;
            }
            if (cost < best) { best = cost; bi = ci; }
          }
        }
        c.best[0] = px[bi * N_STEPS + 2]; c.best[1] = py[bi * N_STEPS + 2]; c.bestCost = best;
      }
      // 执行：朝最优候选的第一个路点走
      const dx = c.best[0] - c.x, dy = c.best[1] - c.y;
      c.yaw = Math.atan2(dy, dx);
      c.v = Math.max(0, Math.min(c.v0, c.v + 1.5 * DT));
      c.x += Math.cos(c.yaw) * c.v * DT;
      c.y += Math.sin(c.yaw) * c.v * DT;
    }
  }
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

// ---------------- 3) 小 MLP 策略 ----------------
const IN = 96, H1 = 64, H2 = 32, OUT = 4;
function benchMLP() {
  const W1 = new Float32Array(IN * H1), W2 = new Float32Array(H1 * H2), W3 = new Float32Array(H2 * OUT);
  for (let i = 0; i < W1.length; i++) W1[i] = Math.random() * 0.1 - 0.05;
  for (let i = 0; i < W2.length; i++) W2[i] = Math.random() * 0.1 - 0.05;
  for (let i = 0; i < W3.length; i++) W3[i] = Math.random() * 0.1 - 0.05;
  const obs = new Float32Array(IN), h1 = new Float32Array(H1), h2 = new Float32Array(H2), out = new Float32Array(OUT);
  const cars = [];
  for (let i = 0; i < N_AGENTS; i++) {
    const o = new Float32Array(IN); for (let k = 0; k < IN; k++) o[k] = Math.random();
    cars.push({ obs: o, v: 10, x: 0, y: 0, yaw: 0, out: new Float32Array(OUT) });
  }
  const t0 = process.hrtime.bigint();
  for (let f = 0; f < FRAMES; f++) {
    const decide = (f % Math.round(DECIDE_EVERY / DT)) === 0;
    if (!decide) continue;
    for (let i = 0; i < N_AGENTS; i++) {
      const c = cars[i];
      obs.set(c.obs);
      for (let j = 0; j < H1; j++) {
        let s = 0; const base = j * IN;
        for (let k = 0; k < IN; k++) s += obs[k] * W1[base + k];
        h1[j] = s > 0 ? s : 0;
      }
      for (let j = 0; j < H2; j++) {
        let s = 0; const base = j * H1;
        for (let k = 0; k < H1; k++) s += h1[k] * W2[base + k];
        h2[j] = s > 0 ? s : 0;
      }
      for (let j = 0; j < OUT; j++) {
        let s = 0; const base = j * H2;
        for (let k = 0; k < H2; k++) s += h2[k] * W3[base + k];
        out[j] = s;
      }
      c.out.set(out);
    }
  }
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

// ---------------- 4) 大模型量级估算 ----------------
function estimateBig() {
  const params = 8e6;          // 约 8M 参数的 Transformer，对应一个 384 维、12 层的编码器
  const macsPerAgent = params * 2; // 前向约 2 MAC / 参数
  const decisionsPerSec = N_AGENTS * (1 / DECIDE_EVERY);
  return { macsPerSec: macsPerAgent * decisionsPerSec, params };
}

const rule = benchRule();
const lat = benchLattice();
const mlp = benchMLP();
const big = estimateBig();

const framesPerRun = FRAMES;
const msPerFrame = (ms) => ms / framesPerRun;
console.log(JSON.stringify({
  config: { agents: N_AGENTS, fps: 60, decisionHz: 1 / DECIDE_EVERY, seconds: FRAMES / 60 },
  rule_ms_total: +rule.toFixed(2), rule_ms_per_frame: +msPerFrame(rule).toFixed(4),
  lattice_ms_total: +lat.toFixed(2), lattice_ms_per_frame: +msPerFrame(lat).toFixed(4),
  mlp_ms_total: +mlp.toFixed(2), mlp_ms_per_frame: +msPerFrame(mlp).toFixed(4),
  lattice_pct_of_16_7ms: +(100 * msPerFrame(lat) / 16.7).toFixed(2),
  mlp_pct_of_16_7ms: +(100 * msPerFrame(mlp) / 16.7).toFixed(2),
  big: { params_m: big.params / 1e6, gmac_per_s: +(big.macsPerSec / 1e9).toFixed(1) }
}, null, 2));
