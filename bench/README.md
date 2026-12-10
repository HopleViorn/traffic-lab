# 性能基准（bench）

只用于开发期测量，不参与 `npm run build` 的页面入口。

## 页面

`perf.html?n=1000&metro=0&seed=20251209`

- `n`：agent 数量（1–1000）。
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
| `frameBench({seconds, speed})` | 与 `main.js` 相同的 rAF 主循环，返回真实墙钟 FPS、work/sim/draw 分项 |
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

结果写入 `bench/results/*.json`，图表由 `make-charts.py` 生成。该目录不进版本库（`.gitignore` 已忽略），跑分数字只留在本机，换机器需重跑。

> 注意：本机是 PRoot 内的无头 Chromium（SwiftShader，软件光栅）。同一固定 CPU 基准在连续测试中会在 7–24ms 之间漂移（热节流），所以绝对毫秒有 2–3 倍波动；比例和热点排序在多次采样中稳定。
