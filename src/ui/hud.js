import { POPULATION } from '../simulation/constants.js';
import { clockText } from './format.js';

export function createHud(sim, inspector) {
  const $ = (id) => document.getElementById(id);
  let lastHud = 0;
  let drivingRow = null;

  // 驾驶统计行：index.html 里没有对应节点，这里按需补一行 .kv，
  // 复用控制台里“早 / 晚高峰”那一行的样式；找不到挂载点就安静跳过。
  // 按 id 复用：重新绑定仿真（编辑路网后）不会再插第二行。
  function ensureDrivingRow() {
    const existing = $('statDriving');
    if (existing) {
      drivingRow = existing;
      return drivingRow;
    }
    const anchor = $('statEvening')?.closest('.kv');
    const body = anchor?.parentElement;
    if (!anchor || !body) return null;
    const row = document.createElement('div');
    row.className = 'kv';
    const label = document.createElement('span');
    label.textContent = '驾车到达 / 兜底';
    const value = document.createElement('b');
    value.id = 'statDriving';
    row.append(label, value);
    anchor.after(row);
    drivingRow = value;
    return drivingRow;
  }

  function updateDrivingStats() {
    const el = ensureDrivingRow();
    if (!el) return;
    const s = sim.drivingStats;
    if (!s) {
      // 旧仿真没有分项统计，只显示总趟数
      const text = `到达 ${sim.counts.carLegs ?? 0}`;
      if (el.textContent !== text) el.textContent = text;
      return;
    }
    const fallback = (s.timedOut ?? 0) + (s.stuckOnRoad ?? 0) + (s.stuckInJunction ?? 0);
    const text = `到达 ${s.arrived ?? 0} · 兜底 ${fallback} · 换道 ${s.laneChanges ?? 0}`;
    if (el.textContent !== text) el.textContent = text;
    const title = `超时 ${s.timedOut ?? 0} · 路上卡死 ${s.stuckOnRoad ?? 0} · 路口卡死 ${s.stuckInJunction ?? 0}`;
    if (el.title !== title) el.title = title;
  }

  function update(force = false) {
    const now = performance.now();
    if (!force && now - lastHud < 200) return;
    lastHud = now;

    let onboard = 0;
    for (const t of sim.trains) onboard += t.load.length;

    const counts = sim.counts;
    // 人数是仿真实例配置；旧仿真没有该字段时回落到默认 400。
    const population = sim.population ?? POPULATION;

    $('statPopulation').textContent = population;
    $('statClock').textContent = clockText(sim.time, sim.dayStart);
    $('statCars').textContent = sim.cars.length;
    $('statMetro').textContent = onboard;
    $('statDone').textContent = counts.eveningDone;
    $('statMorning').textContent = `${counts.morningDone}/${population}`;
    $('statEvening').textContent = `${counts.eveningDone}/${population}`;
    $('statLeisureWalkers').textContent = sim.leisureWalkers.length;
    $('dayLabel').textContent = `第 ${sim.dayIndex} 天`;

    updateDrivingStats();

    inspector.update();
  }

  return { update };
}
