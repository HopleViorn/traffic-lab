import { POPULATION } from '../simulation/constants.js';
import { clockText, eachLeisure } from './format.js';

export function createHud(sim, inspector) {
  const $ = (id) => document.getElementById(id);
  let lastHud = 0;
  let drivingRow = null;
  let leisureRows = null;

  function setText(el, value) {
    if (!el) return;
    const text = String(value);
    if (el.textContent !== text) el.textContent = text;
  }

  function addKvRow(after, labelText, ids, separator = ' · ') {
    const row = document.createElement('div');
    row.className = 'kv';
    const label = document.createElement('span');
    label.textContent = labelText;
    const value = document.createElement('b');
    ids.forEach((id, i) => {
      if (i) value.append(separator);
      const item = document.createElement('span');
      item.id = id;
      item.textContent = '0';
      value.append(item);
    });
    row.append(label, value);
    after.after(row);
    return row;
  }

  // 非通勤统计复用 index.html 里的 statLeisureWalkers 行，再补两行分项。
  // 只建固定的几个节点，不按 agent 数量生成 DOM。
  function ensureLeisureRows() {
    const active = $('statLeisureWalkers');
    const anchor = active?.closest('.kv');
    if (!anchor) return null;
    const anchorLabel = anchor.querySelector('span');
    if (anchorLabel && anchorLabel.textContent !== '非通勤在途') anchorLabel.textContent = '非通勤在途';

    if (!leisureRows) {
      let stageRow = $('statLeisureVisiting')?.closest('.kv');
      if (!stageRow) stageRow = addKvRow(anchor, '停留 / 完成 / 未成行', ['statLeisureVisiting', 'statLeisureCompleted', 'statLeisureFailed']);
      let modeRow = $('statLeisureWalk')?.closest('.kv');
      if (!modeRow) modeRow = addKvRow(stageRow, '步行 / 驾车 / 地铁', ['statLeisureWalk', 'statLeisureCar', 'statLeisureMetro']);
      leisureRows = {
        active,
        visiting: $('statLeisureVisiting'),
        completed: $('statLeisureCompleted'),
        failed: $('statLeisureFailed'),
        walk: $('statLeisureWalk'),
        car: $('statLeisureCar'),
        metro: $('statLeisureMetro')
      };
    }
    return leisureRows;
  }

  // 核心提供 sim.leisureStats；旧实例只有 leisureWalkers 时退回最小统计，
  // 避免 HUD 因字段未就绪而整块消失。
  function countLeisure() {
    let active = 0, visiting = 0, completed = 0, failed = 0;
    let walkLegs = 0, carLegs = 0, metroLegs = 0;
    eachLeisure(sim.leisurePeople, (p) => {
      if (p.state === 'failed') { failed++; return; }
      if (p.state === 'done') { completed++; return; }
      if (p.state === 'at_work') { visiting++; return; }
      if (p.state === 'home') return;
      active++;
      if (p.state === 'driving' || p.mode === 'car') carLegs++;
      else if (p.state === 'on_train' || p.state === 'waiting' || p.mode === 'metro') metroLegs++;
      else walkLegs++;
    });
    return { active, visiting, completed, failed, walkLegs, carLegs, metroLegs };
  }

  function leisureStats() {
    const stats = sim.leisureStats;
    if (stats && Number.isFinite(stats.active) && Number.isFinite(stats.visiting)) return stats;
    if (sim.leisurePeople) {
      const live = countLeisure();
      return {
        ...live,
        completed: stats?.completed ?? live.completed,
        failed: stats?.failed ?? live.failed,
        walkLegs: stats?.walkLegs ?? live.walkLegs,
        carLegs: stats?.carLegs ?? live.carLegs,
        metroLegs: stats?.metroLegs ?? live.metroLegs
      };
    }
    const walkers = sim.leisureWalkers?.length ?? 0;
    return { active: walkers, visiting: 0, completed: 0, failed: 0, walkLegs: walkers, carLegs: 0, metroLegs: 0 };
  }

  function updateLeisureStats() {
    const rows = ensureLeisureRows();
    if (!rows) return;
    const s = leisureStats();
    setText(rows.active, s.active ?? 0);
    setText(rows.visiting, s.visiting ?? 0);
    setText(rows.completed, s.completed ?? 0);
    setText(rows.failed, s.failed ?? 0);
    setText(rows.walk, s.walkLegs ?? 0);
    setText(rows.car, s.carLegs ?? 0);
    setText(rows.metro, s.metroLegs ?? 0);
    const title = `在途 ${s.active ?? 0} · 访问停留 ${s.visiting ?? 0} · 已完成 ${s.completed ?? 0}`
      + (s.failed ? ` · 未成行 ${s.failed}` : '');
    const activeRow = rows.active.closest('.kv');
    if (activeRow && activeRow.title !== title) activeRow.title = title;
    const modeRow = rows.walk?.closest('.kv');
    const modeTitle = '按已到达的出行腿累计：步行 / 驾车 / 地铁';
    if (modeRow && modeRow.title !== modeTitle) modeRow.title = modeTitle;
  }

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
    $('dayLabel').textContent = `第 ${sim.dayIndex} 天`;

    updateDrivingStats();
    updateLeisureStats();

    inspector.update();
  }

  return { update };
}
