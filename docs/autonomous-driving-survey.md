# 逐 agent 自动驾驶算法调研

> 目标：给 `traffic-lab` 这种「每个 person / 每辆车都自己算」的仿真，挑一套**能在浏览器里、每帧、给 50 个 agent 各跑一次**的驾驶策略。
> 结论先行：**端到端 / VLA 这一类不适合**；适合的是「**参数化规则 + 采样式战术规划 + 冲突点预约**」的组合，学习部分只作为可选的小网络蒸馏层。

---

## 0. 一句话结论

| 候选 | 是否适合逐 agent | 说明 |
|---|---|---|
| IDM + MOBIL + 间隙接受（参数化） | ✅ 立刻可用 | 单 agent 每次决策 O(1)，天然去中心化；本项目只差「异质参数 + 变道 + 路口博弈」 |
| Frenet / 格点采样 + 多目标代价（PDM-Closed 路线） | ✅ 最值得做 | 实测 30 候选 × 20 步 × 12 邻居 = **0.49 ms/帧**（50 车、10 Hz 决策），占 16.7 ms 预算的 3% |
| 冲突点预约 / AIM（路口） | ✅ 强烈建议 | 把现在的 `nodeBusy` 互斥锁换掉，才能出现「左转让直行」「无灯路口蠕行」 |
| 小型策略网络（MLP/GRU，蒸馏或 RL） | ⚠️ 可选 | 96→64→32→4 MLP 实测 **0.21 ms/帧**，但需要先有教师和数据；建议第二阶段再做 |
| SMART / GigaFlow 这类预训练 sim agent | ⚠️ 只能借架构 | 权重绑在真实地图/多车道上，搬不进 5×6 方格网；1M 参数版也要重训 |
| UniAD / VAD / DiffusionDrive / VLA | ❌ 不适合 | 它们解决的是「感知→规划」，本项目状态是 oracle；8M 参数模型需 ~8 GMAC/s，比 JS 实测吞吐高 20 倍以上 |

---

## 1. 先把问题对齐：本项目的「逐 agent」到底约束了什么

从 `index.html` 读出来的硬约束：

| 约束 | 代码事实 | 对算法的含义 |
|---|---|---|
| 规模 | 50 辆车 + 100 个 person + 4 列地铁 | 单 agent 预算 ~0.1–0.5 ms/帧，且要留余量给渲染 |
| 运行环境 | 单文件 HTML + Canvas，无依赖、无 WASM/WebGPU 保证 | 不能有张量运行时；只能手写 Float32Array 循环 |
| 观测 | 仿真内部真值：`edges[].cars`、`nodeBusy`、信号相位 | **不需要感知**，所有「BEV 编码器」都是多余的 |
| 地图 | 5×6 方格 + 快速路，**每方向一条车道**，路口是 `connector` 贝塞尔 | 没有车道图/高精地图语义，预训练模型无法直接迁移 |
| 纵向 | `updateCar()` 里固定参数 IDM：`A=2.2, B=3.2, T=1.0, s0=1.6` | 所有车性格一样，这是「人本」仿真最大的失真 |
| 横向 | 无变道、无超车 | MOBIL 暂时无处安放，等 README 里的「多车道」 |
| 路口 | `nodeBusy[node] = car.id` 单占用 + 信号 + 出口净空 | 通行能力被严重低估，且无法表达让行/抢行 |
| 路由 | A*，`edgeCost()` 里带 `Math.random()` | 逐 agent 随机性存在，但**不可复现**（回放/对比实验会漂） |
| 时间 | 600 s / 天，dt 由 rAF 驱动 | 决策可以降频到 5–10 Hz，控制仍 60 Hz |

**关键判断**：这不是「实车自动驾驶栈」问题，而是文献里的 **sim agent / microscopic traffic policy** 问题——输入是局部观测，输出是加速度或短轨迹，要求**去中心化、可批量、行为像人**。所以调研重点应从「端到端大模型」移到「sim agent 策略」。

---

## 2. 算力天花板：先量一下再选型

用 `tools/bench_policy.js` 在本机 Node 24 上实测（50 agent、60 fps、10 Hz 决策、纯标量 JS）：

| 策略 | 每次决策计算量 | ms/帧 | 占 16.7 ms |
|---|---|---|---|
| 现状 IDM | 1 次加速度公式 | 0.022 | 0.13% |
| 采样规划（轻） | 12 候选 × 10 步 × 8 邻居 | 0.133 | 0.8% |
| 采样规划（重） | 30 候选 × 20 步 × 12 邻居 | 0.492 | 3.0% |
| 小网络策略 | 96→64→32→4 MLP | 0.210 | 1.3% |
| 8M 参数 Transformer | 16M MAC/agent/决策 | 估算 ~8 GMAC/s | **≈ 实测 JS 吞吐的 20–25 倍，跑不动** |

复现：

```bash
node tools/bench_policy.js
node tools/bench_policy_heavy.js
```

结论：**采样式规划 + 小网络都在预算内，端到端模型不在**。这条线决定了后面的选型。

---

## 3. 算法版图：四层，从便宜到贵

### 3.1 L1 规则 / 运动学微观模型（per-agent 成本 O(1)）

- **IDM**（Treiber 2000）：纵向跟驰的事实标准，参数少、可解释、稳定。缺点：均衡态车距偏大、启动/停车有滞后，且**同参数下所有车行为一致**。
- **MOBIL**（Kesting 2007）：基于加速度收益的变道模型，`p`（礼貌系数）、`Δa_th`、`b_safe` 三个参数就能调出激进/保守。2026 年的轨迹级评测指出它**难以刻画「预判型」人类变道**，但对原型足够。
- **Krauss / Wiedemann（SUMO）**：更偏工程标定，适合大路网，逐 agent 表达力不如 IDM+MOBIL。
- **间隙接受（gap acceptance）**：无灯路口/让行的经典模型，核心是临界间隙 `tc`（小车 4–7 s）与跟随时间 `tf`，**天然异质**（每个司机的 `tc` 不同），正好对应「人本」。
- **冲突点模型 / AIM 预约**（Dresner & Stone 2004；Levin & Rey 2017）：把路口看成若干冲突点，车辆按到达冲突点的时间窗预约。比「整路口互斥」通行能力高得多，且支持非冲突流向同时通行。

### 3.2 L2 采样 / 优化（per-agent 成本 O(数百次评估)）

- **Frenet 最优轨迹**（Werling 2012）：横向用 5 次多项式、纵向用 4 次多项式采样，代价 = jerk + 偏离车道 + 碰撞 + 速度保持。实现 ~150 行，天然多模态。
- **Apollo EM Planner**（Fan 2018）：DP 决策 + QP 平滑，工业级，但对单文件原型偏重。
- **PDM-Closed**（Dauner 2023）：**规则 + 采样 + IDM 提案**，长期霸榜 nuPlan 闭环，直到 2024–2025 才有学习方法稳定超过它。这条证据很重要：**「采样 + 规则代价」不是玩具，是强基线**。
- **MPC**：平滑性好，但离散决策（让/不让、变不变道）要塞进优化会很别扭；建议只作为执行层平滑。

### 3.3 L3 学习型 sim agent（去中心化、可批量）

- **SMART**（Waymo WOSAC 2024 第一）：把轨迹 token 化，自回归逐 0.5 s 预测所有 agent；论文里有 **1M 参数**的小版本。它的价值是「多 agent 联合分布」，不是单车智能。
- **SMART-R1**（2025 WOSAC 榜首）：在 SMART 上加 RL 微调，realism meta 0.786。
- **GigaFlow**（ICML 2025）：16 亿公里自博弈，**单个共享策略 + reward conditioning**——把 12 个奖励权重作为输入，一套权重就能生成从「激进」到「保守」的连续行为谱。这是**「逐 agent 异质」最优雅的工程答案**，可以只用它的思想，不用它的模型。
- **SPACER**（2025）：用集中式 token 模型做教师，蒸馏出**小 50 倍、快 10 倍**的去中心化策略。这给「先规则、后蒸馏」提供了路线图。
- **Waymax**（Waymo 2023）：JAX 批量仿真器，架构参考价值 > 代码复用价值。

### 3.4 L4 端到端 / VLA（不建议）

- UniAD（CVPR 2023 best paper）、VAD / VADv2：感知-预测-规划联合，nuScenes 上很强。
- Hydra-MDP（2024 nuPlan 冠军）：**固定轨迹词表 + 多头打分**，把「采样 + 评分」做到端到端。它的**结构**（候选 + 多目标头）可以借，权重不能借。
- DiffusionDrive（CVPR 2025 Highlight）：锚点高斯 + 截断扩散，2 步去噪，**RTX 4090 上 45 FPS**，NAVSIM 88.1 PDMS。即便这么优化，也是「一张 4090 跑一辆车」，不是「一台手机跑 50 辆」。
- OpenDriveVLA（AAAI 2026）、AutoVLA（NeurIPS 2025）：VLA 路线，参数量与延迟都超出浏览器两个数量级。

**为什么不能直接用**：① 输入是多相机图像，本项目是 oracle 状态；② 输出是真实世界坐标系下的 waypoint，与 5×6 方格 + 自绘 connector 不兼容；③ 单次前向 ~10 ms（4090），50 agent × 10 Hz 需要 5 s 的 GPU 时间/仿真秒；④ 没有本项目的训练数据。

---

## 4. 推荐架构：三层 per-agent 策略

```
            ┌─────────────────────────────────────────┐
 战略层 S0  │ A* 路由（已有） + 每人的时间价值 / 拥堵容忍 │  1 Hz
            └──────────────────┬──────────────────────┘
            ┌──────────────────▼──────────────────────┐
 性格层 S1  │ θ_i = {v0系数, T, a, b, tc, 礼貌p, 守规} │  生成时一次
            └──────────────────┬──────────────────────┘
            ┌──────────────────▼──────────────────────┐
 战术层 S2  │ Frenet 候选轨迹 + 多目标代价 + argmin      │  5–10 Hz
            │ 输出 (v_target, 横向偏移, 是否让行)        │
            └──────────────────┬──────────────────────┘
            ┌──────────────────▼──────────────────────┐
 执行层 S3  │ IDM 跟驰 + 弧长积分（已有） + 安全 shield  │  60 Hz
            └─────────────────────────────────────────┘
```

### 4.1 S1 性格层：把「同一个人」变成「这一类人」

GigaFlow 的 reward conditioning 在工程上可以降维成「**参数条件化**」：每个 agent 生成时抽一个 θ，之后所有决策都带着它。

建议分布（可先用均匀/截断正态，后续用实测标定）：

| 参数 | 含义 | 范围 | 现状 |
|---|---|---|---|
| `v0Factor` | 期望速度系数 | 0.85–1.15 | 无（全部 1.0） |
| `T` | 期望时距 | 0.9–1.8 s | 固定 1.0 |
| `aMax` | 最大加速度 | 1.4–3.0 m/s² | 固定 2.2 |
| `bComf` | 舒适减速度 | 1.8–3.4 m/s² | 固定 3.2 |
| `tc` | 临界间隙 | 3.0–6.5 s | 无 |
| `politeness` | 让行意愿 | 0–1 | 无 |
| `compliance` | 停车标志/黄灯守规 | 0.85–1.0 | 固定全守规 |
| `laneBias` | 车道偏好 | -1/0/+1 | 无（单车道） |

成本极低（每车一个对象），但视觉与统计上立刻出现「有人起步快、有人磨蹭、有人抢行」。

### 4.2 S2 战术层：Frenet 采样 + 多目标代价

在 `updateCar()` 里，把「直接算 IDM 加速度」换成「先选一条候选，再让 IDM 去执行」。

```js
// 每 0.1 s 对每辆车跑一次；候选在 Frenet 里生成
for (const lat of [-1.6, 0, +1.6]) {           // 横向目标（米）
  for (const vT of [0.55, 0.8, 1.0, 1.15].map(k => k * v0)) {
    const traj = frenetSample(car, lat, vT, HORIZON); // 2.5 s, 10 点
    let cost = 0;
    cost += wProgress * (vT - avgV(traj));
    cost += wSafety   * minTTC(traj, neighbors);      // 只查 8–12 个邻居
    cost += wLane     * |lat - laneCenter|;
    cost += wComfort  * jerk(traj);
    cost += wRule     * redLightOrStopLine(traj);
    cost += wYield    * conflictReservation(traj);     // 见 4.4
    best = min(best, cost);
  }
}
```

要点：

- **邻域查询是局部的**：同 edge 的前后车 + 路口相邻 edge 的车，最多 10–15 辆，不需要全场广播。
- **代价权重就是性格**：`wSafety` 高 = 保守，`wProgress` 高 = 激进，`wLane` 高 = 不爱变道（GigaFlow 的 `center-bias` 同源）。
- **输出不是轨迹，而是目标**：把最优候选折算成 `vTarget` 与 `lateralTarget`，仍由 IDM + 弧长积分执行，保证与现有 `s` 单调、connector 连续的特性完全兼容。
- **采样频率 10 Hz、执行 60 Hz**：实测 0.49 ms/帧（重配置），还有 30 倍余量。

### 4.3 S3 执行层：IDM 不动，加一层 shield

保留现有 IDM 和 `s` 弧长，是这套代码最值钱的部分（README 里连续性和过弯限速都调过）。只需：

- IDM 的 `v0/T/a/b` 改成读 `car.theta`；
- 采样器给出的 `vTarget` 作为 IDM 的 `v0` 上限；
- 增加一个**安全 shield**：若 `TTC < 1.2 s` 或 `gap < 1.0 m`，无条件覆盖为制动。规则策略偶尔会选出危险候选，shield 是最后一道保险。

### 4.4 路口：从「互斥锁」到「冲突点预约」

现在 `nodeBusy[node]` 一次只放一辆车，直行对直行也要排队。建议改成：

1. **预计算冲突点**：对同一 node 的每对 connector，求两条贝塞尔曲线的交点，记录各自弧长 `s_a, s_b`。一个四路口通常 12–24 个冲突点。
2. **进入前预约**：车辆按当前速度剖面算出到达每个冲突点的时间窗 `[t, t+clearance]`，向路口表登记；若与已有预约重叠（含 0.4 s 安全余量），则该候选轨迹代价 +∞。
3. **非冲突流向可同时通行**：东西直行 + 南北直行在冲突点表里没有交集，自然放行；左转与对向直行有冲突点，按 `tc` 和到达顺序决定谁先。
4. **支持「蠕行」**：不必等整路口空闲，慢速接近、边看边定，这比现在的硬锁自然得多。

这套东西文献上叫 AIM / conflict-point reservation，**每辆车只查一张小表**，仍然是逐 agent 的，不需要中央优化器。

### 4.5 可选：把规则蒸馏成小网络

当你有了稳定的采样策略，就可以：

1. 用采样策略跑 N 天，记录 `(局部观测 → 最优候选)`；
2. 训一个 96→64→32→4 的 MLP（或 GRU 处理历史），做 DAgger 式纠正；
3. 推理时网络出候选、规则代价做 shield。

SPACER 证明这条路能把大模型压到 **1/50 参数、10 倍速**；实测 MLP 只要 0.21 ms/帧。收益是「更像人的连续决策」和「可学习」，代价是要写一个离线训练脚本（Node/Python 均可）。

---

## 5. 代码级改造清单（按投入产出排序）

| 优先级 | 改动 | 位置 | 工作量 | 收益 |
|---|---|---|---|---|
| P0 | 每车 `theta` + IDM 参数化 | `createCar` / `updateCar` | ~30 行 | 立刻出现行为差异 |
| P0 | 种子化随机（`mulberry32(id)`） | `edgeCost` / 生成 | ~10 行 | 可复现回放 |
| P1 | 无灯路口 `tc` 间隙接受 | `updateCar` 的 stop-sign 分支 | ~50 行 | 抢行/犹豫/排队更真实 |
| P1 | 冲突点表 + 预约 | 新增 `buildConflicts()` / `reserve()` | ~150 行 | 路口通行能力、左转让直行 |
| P2 | Frenet 采样战术层 | 新增 `planTactical(car)`，替换 `canGo` 判定 | ~200 行 | 多模态、可解释、可调性格 |
| P2 | 多车道 + MOBIL | 路网/渲染/`edge.cars` 结构 | ~300 行 | 超车、右转堵直行 |
| P3 | 小网络蒸馏 | 离线脚本 + `policy.js` | ~300 行 | 学习型行为 |

建议先做 P0 + P1，一周内能看到「同一条路、不同司机」的差别；P2 是架构升级，等 P0/P1 的数据出来再决定。

---

## 6. 怎么判断「改对了」

别只看画面。建议在 `window.__PERSON_LAB__` 上加一个 `metrics()`：

- **效率**：平均通勤时间、平均停车次数、路口平均等待、通行量（veh/h）。
- **安全**：TTC < 1.5 s 的事件数、最小车距分布、路口内冲突数（应为 0）。
- **舒适**：jerk 的 95 分位、加速度分布。
- **异质**：不同 θ 分组的速度/车距分布是否有显著差异（KS 检验）；行为熵。
- **可复现**：同一 seed 两次运行，轨迹逐帧一致（当前 `Math.random()` 会破坏这一点）。

对照实验：`θ` 全相同 vs 异质、`nodeBusy` vs 冲突点预约，各跑 10 天，比较通行量与等待时间分布。

---

## 7. 明确不建议做的事

1. **在浏览器里跑 UniAD/VLA**：算力差 20 倍以上，且没有感知输入的必要。
2. **直接加载 SMART / GigaFlow 权重**：地图与车道结构不匹配，输出不可用；只能借「共享策略 + 条件化」的架构。
3. **从零做 multi-agent RL**：GigaFlow 用了 16 亿公里、10 天训练；个人项目性价比极低。要 RL，也应在「采样策略」之上做微调，而不是从随机策略开始。
4. **纯 MOBIL 变道**：轨迹级评测显示它难以预判；变道要配一个短时预测（1–2 s）才有人的味道。
5. **全局集中式优化**（把所有车丢进一个 MILP）：效果可能好，但违背「逐 agent」的设定，也没法扩展。

---

## 8. 追加：DiffusionDrive 适合当基准/教师吗？

### 8.1 它到底是什么

| 项 | 事实 |
|---|---|
| 输入 | 3 路前视相机拼成 1024×256 + 栅格化 BEV LiDAR；TransFuser 感知 + ResNet-34 骨干 |
| 输出 | 4 s / 8 个 waypoint（2 Hz），单 ego |
| 结构 | 20 个 K-means 轨迹锚点 + 截断扩散（50/1000）+ 2 步去噪 + 2 层级联解码器 + 置信度选 top-1 |
| 成绩 | NAVSIM v1 **88.1 PDMS**，RTX 4090 **45 FPS** |
| 训练 | 8×4090、100 epoch、batch 512、navtrain 从头训 |
| 评测性质 | **non-reactive**：其他交通参与者按日志回放，不响应自车 |

### 8.2 当「对齐基准」：不合适

- **输入域不匹配**：它吃图像/BEV，你的状态是图上的 `s/v/edge`。要对齐就得先把方格网渲染成 BEV 再喂进去，域差比收益大。
- **地图域不匹配**：车道宽度、路口几何、限速全是真实道路先验，输出 waypoint 在你的坐标系里没有意义。
- **交互性缺失**：non-reactive 评测意味着它从没学过「别人会对我的动作做出反应」。而你要的是 50 个互相反应的 agent。
- **复现成本**：8×4090 + 450 GB NAVSIM，这与「单文件原型」不在一个量级。
- **一个反直觉的事实**：同榜单上**规则方法 PDM-Closed 是 89.1 PDMS，比 DiffusionDrive 还高 1.0 分**（人类 94.8）。

结论：它适合当「ego 规划器」的参考实现，不适合当本项目的对齐基准。

### 8.3 当「蒸馏教师」：更不合适

蒸馏的第一要求是**教师能在学生的状态分布上给出标签**。DiffusionDrive 做不到：

1. 它没见过你的方格网、你的 8 m 车身、你的 40 km/h 支路；
2. 它的输出是绝对坐标轨迹，不是「加速度 / 让行决策」，无法直接监督你的 IDM 执行层；
3. 它自身是非反应式的，蒸馏进 50 个交互 agent 会把「不会应对他车反应」这个缺陷一起继承。

算力上也不是完全没救（80M 参数、全批处理、GPU 上是能跑 50 agent @10 Hz 的），但真正的瓶颈是**每 tick 给 50 个 agent 各渲染一张 BEV/相机图**，多线程解决不了这个问题。

### 8.4 真正值得抄的两件事

1. **锚点候选**：20 个聚类轨迹作为候选生成器（VADv2 用了 8192 个，DiffusionDrive 证明 20 个就够）。这直接对应第 4.2 节的 Frenet 候选，只是锚点从数据里学出来而不是手写。
2. **「锚点 + 少量残差步」的精化**：截断扩散的工程本质就是 `traj = anchor + MLP(features, t)` 走 2 步。把 ResNet/BEV 换成 64 维局部特征 MLP，就是 **DiffusionDrive-lite**：

```
20 anchors × 2 refinement steps × MLP(64→64) + score head ≈ 5 万参数
每 agent 每次决策 ~0.3 MMAC，50 agent @10 Hz 完全在预算内
```

这个学生模型可以由你自己的采样规划器当教师来蒸馏，既保留了多模态，又不需要图像。

### 8.5 如果一定要选一个学习型基准

| 目的 | 选谁 | 理由 |
|---|---|---|
| 单 ego 规划器 sanity check | PDM-Closed（规则）+ PLUTO / DiffusionPlanner（学习） | 前者 89.1 PDMS 且无需训练；后两者有公开 checkpoint |
| 多 agent 行为真实性 | SMART 小版 / GigaFlow 的「共享策略 + 条件化」 | 它们本来就是 sim agent，反应式、可批量 |
| 蒸馏教师 | **你自己的采样规划器** | 标签免费、在你自己的状态分布上、可解释 |
| 学生架构 | 锚点 + 2 步残差 + 打分头 | DiffusionDrive 的可迁移部分 |

---

## 9. 追加：规则方法现在能做到几成？

按公开基准横向比（同一评测内的相对值，不要跨榜相加）：

| 基准 / 指标 | 规则方法 | 最强对照 | 规则 / 最强 |
|---|---|---|---|
| NAVSIM v1 PDMS | PDM-Closed **89.1** | 人类 94.8；DiffusionDrive 88.1 | **人类的 94%**；比 DiffusionDrive 高 1.0 |
| nuPlan Val14 CLS-R | PDM-Closed **93** | 接近该指标上限 | ~100% |
| nuPlan Test14-hard（反应式） | PDM-Closed **75.2**；改进版 RAD **80.5** | 专家日志回放 85.96 | **87% / 94%** |
| 教科书规划器（2026） | 最佳 **79.3** | PDM-Closed 76.1；UniAD 在 HUGSIM 上 32.0 HD-Score，最佳教科书 41.8 | 规则 ≥ 学习 |
| WOSAC 行为真实性 | 裸 IDM **0.62** | SMART 0.72；专家 0.722 | **86%** |

可以粗略记成三档：

- **功能层（安全 / 进度 / 舒适）**：规则方法 ≈ 人类的 **90–95%**，在标准场景里常常直接赢过端到端模型。
- **交互长尾（无灯路口、变道、加塞、边缘场景）**：规则方法 ≈ 最强方法的 **85–90%**；这一档差距来自「不会变道 / 不会主动博弈」，不是代价函数不够好。
- **行为真实感（像不像人）**：裸 IDM 只有专家的 **~86%**；加上异质参数、变道、间隙接受后可以到 95% 左右——这正是本项目最该补的部分。

两个必须注意的坑：

1. **别拿被动 IDM 当背景车评估自己**。把 nuPlan 的背景车从 IDM 换成 SMART 后，几乎所有规划器的分数都下降——IDM 太被动，会高估你的策略。
2. **规则方法在边缘场景会「稳住」，学习方法是「崩掉」**。2026 年的对比显示：学习方法在增强的边缘场景里性能骤降，规则方法仍保持合理的基本行为。这也是本项目应当保留规则底座的理由。

---

## 10. 参考

- Treiber, Hennecke, Helbing. *Congested traffic states in empirical observations and microscopic simulations* (IDM), PRE 2000.
- Kesting, Treiber, Helbing. *General lane-changing model MOBIL for car-following models*, TRR 2007.
- Werling et al. *Optimal trajectory generation for dynamic street scenarios in a Frenét frame*, ICRA 2012.
- Fan et al. *An open autonomous driving platform* (Apollo EM Planner), 2018.
- Dauner et al. *Parting with Misconceptions about Learning-based Vehicle Motion Planning* (PDM-Closed), CoRL 2023.
- Dresner & Stone. *A multiagent approach to autonomous intersection management*, JAIR 2008.
- Levin & Rey. *Conflict-point formulation of intersection control for autonomous vehicles*, TR-C 2017.
- Wu et al. *SMART: Scalable Multi-agent Real-time Simulation via Next-token Prediction*, NeurIPS 2024.
- *SMART-R1*, 2025（WOSAC 2025 榜首）.
- Cusumano-Towner et al. *Robust Autonomy Emerges from Self-Play* (GIGAFLOW), ICML 2025.
- *SPACER: Self-Play Anchoring with Centralized Reference Models*, 2025.
- Li et al. *Hydra-MDP: End-to-end Multimodal Planning with Multi-target Hydra-Distillation*, 2024.
- Liao et al. *DiffusionDrive: Truncated Diffusion Model for End-to-End Autonomous Driving*, CVPR 2025.
- Zhou et al. *OpenDriveVLA*, AAAI 2026；*AutoVLA*, NeurIPS 2025.
- Hu et al. *A survey of decision-making and planning methods for self-driving vehicles*, Front. Neurorobot. 2025.
