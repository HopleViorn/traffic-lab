# 性能基准（bench）

只用于开发期测量，不参与 `npm run build` 的页面入口。

## 纯内核 CLI（优先用这个做前后对比）

`bench/node-perf.mjs` 直接 import `src/simulation/*`，不建 canvas、不碰 DOM，因此测到的
是纯仿真内核。默认场景固定为：第 1 天 06:00 + 8,100 仿真秒（08:15 早高峰）、固定步长
0.1 秒、seed 20251209、含地铁；先预热 81,000 步，再在 900 仿真秒的高峰窗口里计时。
不是全天回放，也不拿空车样本当峰值（会打印高峰起点的车辆数）。

```bash
# 单个规模，结果写入 bench/results/node-<n>-<label>.json
node bench/node-perf.mjs --n 400 --label before

# 400 / 2000 / 20000 各起独立子进程，隔离堆与 JIT
node bench/node-perf.mjs --n 400,2000,20000 --label before

# 工作区 src 已被改动后，仍测原始版本（git archive 到临时目录再导入）
node bench/node-perf.mjs --n 400,2000,20000 --rev HEAD --label before-head

# 重复 3 次，取最好的一次吞吐；摘要必须每次都一致
node bench/node-perf.mjs --n 400 --repeat 3 --label noisy
```

关键参数：`--warmup`（预热到的仿真秒，默认 8100）、`--measure`（计时窗口仿真秒，
默认 600；建议 900 以覆盖 08:15–08:30 的真实峰值）、`--dt`、`--seed`、`--metro 0`、
`--digest-every`（摘要间隔）、`--sample-every`（车辆状态采样步长）、`--max-wall`。

### 确定性摘要

每次存档点会对「时间、累计计数、全部人状态、全部车（按 id 排序）的 edge/s/v/lane/跨路口、
列车与载客、站台队列、休闲人口、路网与地铁规模」做双通道 32 位 FNV-1a 摘要。
同一份代码 + 同一场景 + 同一种子，摘要逐位相同；吞吐会随 JIT / 热节流波动，所以
**比性能看时间，比行为看摘要**：

```bash
# 改内核前后各跑一次，然后比较两份 JSON 的 digests.end 与 digests.sequence
node bench/node-perf.mjs --n 400 --rev HEAD --label before
node bench/node-perf.mjs --n 400 --label after
```

摘要变了说明行为变了，必须解释；摘要相同而吞吐提升，才是纯性能优化。

### 本机实测基线（2026-12-11，32 核，Node 26.14；原版 = git HEAD 299888a，终版 = 阶段2 工作区）

固定人口 + 固定种子（seed=20251209），预热 8,100 仿真秒，计时窗口 900 仿真秒。

```bash
# 原版（不受工作区后续修改影响）
node bench/node-perf.mjs --n 400,2000,20000 --rev HEAD --label before-head --measure 900
# 终版（索引 + 稳定堆；对应 bench/results/node-*-after-final.json）
node bench/node-perf.mjs --n 400,2000,20000 --label after-final --measure 900
```

| n | 高峰车 | 原版 p50 / p95 (ms) | 终版 p50 / p95 (ms) | 原版吞吐 | 终版吞吐 | 终版 480× 达成 |
| --- | --- | --- | --- | --- | --- | --- |
| 400 | 20 | 0.049 / 0.218 | 0.053 / 0.185 | 1281 | 1305 | 272% |
| 2000 | 91 | 0.315 / 0.851 | 0.230 / 0.567 | 252 | 348 | 73% |
| 20000 | 1270 | 40.599 / 48.915 | 6.584 / 8.011 | 2.5 | 15.0 | 3% |

- 终版 20000 人预热 65 秒、900 秒计时窗口 60 秒（原版分别是 238 秒 / 366 秒）；全天估算从 9.8 小时降到 1.6 小时。
- 2000→20000 人口 ×10，终版单步 p50 ×28.6（0.230→6.58ms），仍超线性，但比原版 ×129 明显收窄。
- 三档窗口末状态 `digests.end` 与原版逐位相同：400 `1035d86d390a2e0d`、2000 `9cb4a68e3c55f272`、20000 `080d772aea0ec748`；
  说明优化没有改变到达 9000 秒时的状态。更细的逐检查点 `digests.sequence` 也保存在 JSON 里，可逐项比对。
- 400 的单步 p99 0.48ms、max 1.5ms，属于 GC 尖峰；p50 更能代表稳态。摘要重复两次完全一致。

## 浏览器帧率 / 实际倍率

`bench/browser-perf.py` 用已安装的 Python Playwright + 无头 Chromium（`/root/.cache/ms-playwright`），
脚本内置静态服务，不新增项目依赖。harness 与原版页面直接读源码；当前完整页面先 `vite build`
再用 `--root dist` 静态托管，二者都不需要常驻 dev server。

```bash
# 原版源码 + Canvas，不启 UI：t=08:15 高峰下 480× 的真实 rAF 帧率与达成率
python3 bench/browser-perf.py --mode harness --n 400,2000 --rev HEAD --label before-head

# 完整主页面：用同一份静态构建依次对照两个后端，避免 HMR 干扰
npm run build
npm run bench:browser -- --mode page --n 400,2000,20000 --backend local --root dist --seconds 6 --label final-local
npm run bench:browser -- --mode page --n 400,2000,20000 --backend worker --root dist --seconds 6 --label final-worker
```

`harness` 复用 `perf.html` 的 `peakFrameBench`（与 main.js 相同的 rAF 循环和每帧 8ms
仿真预算），每个场景采样 6–8 秒；结果含 fps、帧间隔 P50/P95、work/sim/draw 分项、
实际推进倍率、限流帧占比。`page` 用 `fastForward(8100)` 到高峰，再 `setPlayback({speed:480})`
后用 rAF 采样实际倍率。

同一份终版构建的完整页面实测（目标 480×，每组采样 6 秒）：

| 人口 | FPS：同线程 → Worker | 帧间隔 P95：同线程 → Worker | 实际倍率：同线程 → Worker |
| --- | --- | --- | --- |
| 400 | 32.6 → 38.7 | 33.4 → 33.4 ms | 372× → 401× |
| 2000 | 26.5 → 33.2 | 50.0 → 33.4 ms | 97× → 111× |
| 20000 | 12.2 → 14.4 | 100.0 → 83.4 ms | 2.40× → 2.73× |

- 数据来自无头 Chromium，两组采样在同一台机器上并行运行，可能相互争用资源。绝对值不作为发布门禁；复测时建议依次运行。
- 原版 harness（Canvas、不含 DOM UI）实测 400 人约 29 FPS / 326×，2000 人约 26 FPS / 56×。原版完整页面忽略 `population` 和 `seed`，不能与上表作等价对照。

## 旧版页面

`perf.html?n=1000&metro=0&seed=20251209`

- `n`：通勤人数（1–20,000；默认 400，大样本只用于压力测试）。
- `metro=0`：把默认路网的 `stations` / `lines` 清空，得到“初始图去掉地铁”。
- `seed`：固定随机种子，保证每次路况一致。

页面不启动 UI，只创建 `createSimulation` + `createScene`，所以测到的是仿真与 Canvas 本身的成本，不含顶栏、面板和 DOM 更新。

## 浏览器控制台 API

`window.bench`：

| 方法 | 说明 |
| --- | --- |
| `init()` | 建网、建仿真、建场景，返回初始化耗时 |
| `runDay({until, dt, bucket, drawTimes})` | 按固定 dt 推进并分桶统计 step 耗时；可在指定分钟采样 draw |
| `budgetBench({steps, dt, draw, samples})` | 固定帧预算：N 个子步 + 1 次 draw，返回 P50/P95 |
| `frameBench({seconds, speed, at})` | 与 `main.js` 相同的 rAF 主循环与每帧算力预算；返回真实墙钟 FPS、work/sim/draw 分项、实际推进倍率与限流帧占比 |
| `peakFrameBench({peakAt, speed, seconds})` | 先跑到 `peakAt`（相对 06:00 的仿真秒，默认 8,100 秒＝08:15），再测高峰实际倍率 |
| `drawBench` / `canvasOps` | 单次绘制耗时 / 一帧的 Canvas API 调用次数 |
| `snapshot()` / `restore(snap, {metro})` | 保存/恢复某一时刻，便于快速复测 |
| `cpuCalib()` | 固定 3M 次浮点循环，用来判断设备是否热节流 |

## 结果与注意

结果写入 `bench/results/*.json`（`.gitignore` 已忽略），换机器需重跑。测高倍率前必须先制造真实高峰车流，不要用 06:00 的空车样本当峰值；`perf.html` 的 `runDay` / `peakFrameBench` 用法见上表。

返回里的 `simRate` 是实际推进倍率，`achievedPct` 是相对目标档位的达成率；低于 90% 且 `throttledPct` 高，说明该设备在 0.1 秒固定步长下跑不满这一档，而不是仿真时钟变慢。`make-charts.py` 是旧压缩时钟跑分的历史绘图脚本，不适用于本版数据。

> 注意：本机是 PRoot 内的无头 Chromium（SwiftShader，软件光栅）。同一固定 CPU 基准在连续测试中会在 7–24ms 之间漂移（热节流），所以绝对毫秒有 2–3 倍波动；比例和热点排序在多次采样中稳定。
