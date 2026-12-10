import json
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
import matplotlib.font_manager as fm

fm.fontManager.addfont('/root/.fonts/NotoSansCJKsc-Regular.otf')
plt.rcParams['font.family'] = 'Noto Sans CJK SC'
plt.rcParams['axes.unicode_minus'] = False
plt.rcParams['figure.dpi'] = 160
plt.rcParams['savefig.facecolor'] = '#0b1220'
plt.rcParams['axes.facecolor'] = '#0f172a'
plt.rcParams['text.color'] = '#e2e8f0'
plt.rcParams['axes.labelcolor'] = '#cbd5e1'
plt.rcParams['xtick.color'] = '#94a3b8'
plt.rcParams['ytick.color'] = '#94a3b8'
plt.rcParams['axes.edgecolor'] = '#334155'
plt.rcParams['grid.color'] = '#1e293b'

RES = '/workspace/traffic-lab/bench/results'
day = json.load(open(f'{RES}/day.json'))

def clock(t):
    minutes = int((t / 1020 * 24 * 60 + 6 * 60)) % 1440
    return f'{minutes // 60:02d}:{minutes % 60:02d}'

t = [r['t'] for r in day['rows']]
mean = [r['stepP50'] for r in day['rows']]
p95 = [r['stepP95'] for r in day['rows']]
cars = [r['cars'] for r in day['rows']]

fig, ax = plt.subplots(figsize=(7.6, 3.6))
ax.grid(True, axis='y', lw=0.6)
ax.plot(t, mean, color='#38bdf8', lw=2, label='仿真 step P50')
ax.fill_between(t, mean, p95, color='#38bdf8', alpha=0.18, lw=0, label='到 P95')
ax.axhline(16.7, color='#f87171', ls='--', lw=1.2)
ax.text(8, 17.4, '60fps 单帧预算 16.7ms', color='#f87171', fontsize=8)
ax.set_xlabel('仿真时钟（06:00 → 次日 06:00，1020 仿真秒）')
ax.set_ylabel('每步耗时 (ms)')
ax.set_xlim(0, 1020)
ax.set_ylim(0, 30)
ax2 = ax.twinx()
ax2.plot(t, cars, color='#fbbf24', lw=1.4, alpha=0.9, label='在途车辆')
ax2.set_ylabel('在途车辆', color='#fbbf24')
ax2.tick_params(axis='y', colors='#fbbf24')
ax2.set_ylim(0, 800)
ticks = [0, 120, 240, 360, 480, 600, 720, 840, 960, 1020]
ax.set_xticks(ticks)
ax.set_xticklabels([clock(x) for x in ticks], fontsize=8)
ax.annotate(f'峰值 {day["peak"]["cars"]} 辆 / {clock(day["peak"]["t"])}',
            xy=(day['peak']['t'], 16.0), xytext=(590, 22.5),
            color='#fbbf24', fontsize=8,
            arrowprops=dict(arrowstyle='->', color='#fbbf24', lw=0.8))
ax.annotate('18:00 P50 23.5ms', xy=(510, 23.5), xytext=(270, 27),
            color='#f87171', fontsize=8,
            arrowprops=dict(arrowstyle='->', color='#f87171', lw=0.8))
ax.legend(loc='upper left', fontsize=8, frameon=False)
ax.set_title('1000 agent · 去掉地铁：全天仿真步耗时（dt=1/60×2.2s，1280×800）', fontsize=10, color='#f1f5f9')
fig.tight_layout()
fig.savefig(f'{RES}/perf-day.png')
print('saved perf-day.png')

# ---- 帧预算 + 热点 ----
configs = [
    ('400 人\n有地铁', 0.10, 3.8),
    ('1000 人\n有地铁', 0.7, 3.1),
    ('1000 人\n无地铁\n11:39', 5.2, 7.2),
    ('1000 人\n无地铁\n20:07', 6.2, 4.9),
]
fig, (ax, axp) = plt.subplots(1, 2, figsize=(9.4, 3.7), gridspec_kw={'width_ratios': [1, 1.3]})
x = range(len(configs))
sim = [c[1] for c in configs]
draw = [c[2] for c in configs]
ax.bar(x, sim, color='#38bdf8', width=0.58, label='sim.step')
ax.bar(x, draw, bottom=sim, color='#fbbf24', width=0.58, label='scene.draw')
for i, (s, d) in enumerate(zip(sim, draw)):
    ax.text(i, s + d + 0.4, f'{s + d:.1f}', ha='center', color='#e2e8f0', fontsize=8)
ax.axhline(16.7, color='#f87171', ls='--', lw=1)
ax.text(3.45, 17.3, '16.7ms', color='#f87171', fontsize=7, ha='right')
ax.set_xticks(list(x))
ax.set_xticklabels([c[0] for c in configs], fontsize=7.5)
ax.set_ylabel('每帧 CPU 时间 (ms)')
ax.set_ylim(0, 20)
ax.grid(True, axis='y', lw=0.6)
ax.legend(fontsize=8, frameon=False, loc='upper left')
ax.set_title('60fps 单帧预算（1 子步 + 1 次绘制，冷机）', fontsize=9.5)

frames = json.load(open(f'{RES}/frames.json'))
step_top = [(r['fn'].split(' @ ')[0], r['pct']) for r in frames['stepProfile']['top']]
step_top = [(n, p) for n, p in step_top if n not in ('(program)', '(garbage collector)', '(anonymous)')][:7]
names = [n for n, _ in step_top][::-1]
vals = [p for _, p in step_top][::-1]
axp.barh(names, vals, color='#38bdf8', height=0.6)
for i, v in enumerate(vals):
    axp.text(v + 0.8, i, f'{v:.1f}%', va='center', fontsize=7.5, color='#cbd5e1')
axp.set_xlim(0, 60)
axp.set_xlabel('占 5s 采样 CPU 的比例')
axp.grid(True, axis='x', lw=0.6)
axp.set_title('仿真热点（20:07，638 辆车）', fontsize=9.5)
fig.tight_layout()
fig.savefig(f'{RES}/perf-budget.png')
print('saved perf-budget.png')
