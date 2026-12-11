# 性能基准（bench）

只用于开发期测量，不参与 `npm run build` 的页面入口。

## 页面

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

## 驱动脚本

`/tmp/bench/run-phase.mjs`（Playwright，未加入项目依赖）：

```bash
node /tmp/bench/run-phase.mjs day      # 全天曲线
node /tmp/bench/run-phase.mjs frames   # 帧率 + CPU 采样
node /tmp/bench/run-phase.mjs split    # 静态地图 / 车辆 / 行人拆分
node /tmp/bench/run-phase.mjs baseline # 400/1000 人有地铁对照
```

结果写入 `bench/results/*.json`，该目录不进版本库（`.gitignore` 已忽略），换机器需重跑。`runDay` 默认按 0.1 仿真秒步长跑完整 24 小时；可缩短 `until` 限制采样时长。测高倍率前必须先制造真实高峰车流，例如：

```js
// 用 /bench/perf.html?n=20000&seed=7 测试人数上限。
await bench.peakFrameBench({ speed: 480, seconds: 6 });  // 从 08:15 开始
// 或：bench.runDay({ until: 4 * 3600 }) 找到 peak.t；重新 init() 后再用该时刻测帧率。
```

返回里的 `simRate` 是实际推进倍率，`achievedPct` 是相对目标档位的达成率；低于 90% 且 `throttledPct` 高，说明该设备在 0.1 秒固定步长下跑不满这一档，而不是仿真时钟变慢。`make-charts.py` 是旧压缩时钟跑分的历史绘图脚本，不适用于本版数据。

> 注意：本机是 PRoot 内的无头 Chromium（SwiftShader，软件光栅）。同一固定 CPU 基准在连续测试中会在 7–24ms 之间漂移（热节流），所以绝对毫秒有 2–3 倍波动；比例和热点排序在多次采样中稳定。
