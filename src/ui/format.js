import { DAY_LENGTH } from '../simulation/constants.js';
import { clamp } from '../simulation/utils.js';

const localSeconds = (time, dayStart) => ((time - dayStart + DAY_LENGTH / 4) % DAY_LENGTH + DAY_LENGTH) % DAY_LENGTH;

export function timeOfDay(simTime, dayStart) {
  return localSeconds(simTime, dayStart) / DAY_LENGTH;
}

export function daylightAmount(simTime, dayStart) {
  const sun = Math.sin((timeOfDay(simTime, dayStart) - 0.25) * Math.PI * 2);
  return clamp((sun + 0.2) / 1.15, 0, 1);
}

export function isNight(simTime, dayStart) {
  return daylightAmount(simTime, dayStart) < 0.36;
}

export function clockText(simTime, dayStart) {
  const total = Math.floor((localSeconds(simTime, dayStart) + 1e-6) / 60) % 1440;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

export function clockAt(absolute, dayStart) {
  return clockText(absolute, dayStart);
}

export function fmtDistance(m) {
  return m >= 1000 ? (m / 1000).toFixed(1) + ' km' : Math.round(m) + ' m';
}

// 非通勤外出的四类目的地。kind 来自 net.destinations / person.outing，
// 中文标签统一在这里维护，HUD、个体观察和地图标注共用。
const OUTING_KINDS = {
  market: { label: '市场', short: '市', color: '#fbbf24' },
  school: { label: '学校', short: '学', color: '#a78bfa' },
  park: { label: '公园', short: '公', color: '#34d399' },
  leisure: { label: '休闲', short: '休', color: '#f472b6' }
};

export function outingKind(kind) {
  return OUTING_KINDS[kind] || { label: kind || '外出', short: '外', color: '#7dd3fc' };
}

// 目的地的展示名：name 是具体地点，kind 是类别（市场/学校/公园/休闲）。
// name 里已经带类别时不再重复。
export function outingPlace(outing) {
  const kind = outingKind(outing?.kind);
  const name = String(outing?.name || '').trim();
  if (!name) return kind.label;
  return name.includes(kind.label) ? name : `${name}（${kind.label}）`;
}

export function isLeisure(p) {
  return !!(p && p.outing);
}

// sim.leisurePeople 可能是数组，也可能是按负 id 索引的 Map；UI 两种都读，
// 并且不复制整张表（上万人时每帧复制会很浪费）。
export function eachLeisure(list, fn) {
  if (!list) return;
  if (typeof list.values === 'function' && !Array.isArray(list)) {
    for (const p of list.values()) fn(p);
  } else {
    for (const p of list) fn(p);
  }
}

export function leisureValues(list) {
  if (!list) return [];
  if (typeof list.values === 'function' && !Array.isArray(list)) return [...list.values()];
  return Array.from(list);
}

// 非通勤行程的“去程 / 停留 / 返程”阶段；通勤仍用早晚高峰。
export function outingStage(p) {
  if (!isLeisure(p)) return null;
  switch (p.state) {
    case 'home': return p.phase === 'morning' ? '待出发' : '在家';
    case 'at_work': return '停留';
    case 'done': return '已回家';
    case 'failed': return '未成行';
    default: return p.leg === 'evening' ? '返程' : '去程';
  }
}

export function tripLegLabel(p) {
  return p?.leg === 'evening' ? '返程' : '去程';
}

export function fmtDuration(seconds) {
  if (!Number.isFinite(seconds)) return '—';
  if (seconds >= 90) return `${Math.round(seconds / 60)} 分`;
  return `${Math.round(seconds)} s`;
}

// 个体编号：通勤沿用 P1；非通勤使用唯一负整数，展示成 N12，避免和通勤撞号。
export function personTag(p) {
  return p && p.outing && p.id < 0 ? `N${-p.id}` : `P${p?.id ?? '—'}`;
}

export function stateLabel(p) {
  const leisure = isLeisure(p);
  const leg = tripLegLabel(p);
  switch (p.state) {
    case 'home':
      if (leisure) return p.phase === 'morning' ? '待出发（去程）' : '在家';
      return p.phase === 'morning' ? '在家（早高峰前）' : '在家';
    case 'at_work':
      return leisure ? `在${outingPlace(p.outing)}停留` : '在公司（等返程）';
    case 'walking_to_station':
      return leisure ? `${leg} · 步行到站` : '步行到站';
    case 'waiting':
      if (!leisure) return p.metroRideIndex > 0 ? '换乘候车' : '站台候车';
      return `${leg} · ${p.metroRideIndex > 0 ? '换乘候车' : '站台候车'}`;
    case 'on_train':
      return leisure ? `${leg} · 地铁车上` : '地铁车上';
    case 'walking_to_dest':
      if (!leisure) return '步行到目的地';
      return p.leg === 'evening' ? '返程 · 步行回家' : `去程 · 步行到${outingPlace(p.outing)}`;
    case 'driving':
      return leisure ? `${leg} · 驾车` : '驾车通勤';
    case 'done':
      return leisure ? '已回家（外出结束）' : '已回家（往返完成）';
    case 'failed':
      return leisure ? '未成行（无有效到达）' : '行程失败';
    default:
      return p.state;
  }
}
