import { METRO_CAPACITY, WALK_SPEED } from '../simulation/constants.js';
import {
  clockAt, stateLabel, fmtDistance, fmtDuration,
  outingPlace, outingStage, tripLegLabel, personTag
} from './format.js';

export function createInspector(sim, scene) {
  const $ = (id) => document.getElementById(id);
  const nodeLabel = (n) => !n ? '—' : n.gx == null || n.gy == null ? `#${n.sourceId}` : `(${n.gx},${n.gy})`;
  let hadSelection = false;

  // 只改行首的说明文字，不动 index.html；切换回通勤时再恢复。
  function setRowLabel(el, text) {
    const span = el?.closest('.kv')?.querySelector('span');
    if (span && span.textContent !== text) span.textContent = text;
  }

  function modeText(mode) {
    return mode === 'car' ? '驾车' : mode === 'metro' ? '地铁' : mode === 'walk' ? '步行' : null;
  }

  function legDuration(from, to) {
    return Number.isFinite(from) && Number.isFinite(to) ? `${Math.max(0, to - from).toFixed(0)} s` : '—';
  }

  function walkRoute(p) {
    const walk = p.walk;
    if (!walk || !(walk.total > 0)) return null;
    const meters = Math.max(0, walk.total - (walk.dist ?? 0));
    return { meters, seconds: meters / WALK_SPEED, transfers: 0 };
  }

function update() {
  const selectedPerson = sim.selectedPerson;
  const hasSelection = !!selectedPerson;
  const changed = hasSelection !== hadSelection;
  hadSelection = hasSelection;
  document.body.classList.toggle('has-selection', hasSelection);

  const empty = $('inspectorEmpty');
  const panel = $('personPanel');

  if (!hasSelection) {
    empty.style.display = 'block';
    panel.style.display = 'none';
    // 面板高度变了，地图的可视区域也跟着变，所以要等 DOM 更新完再重排
    if (changed) {
      scene.resize();
      scene.draw();
    }
    return;
  }

  empty.style.display = 'none';
  panel.style.display = 'block';

  const p = selectedPerson;
  const { nodes, metro } = sim.net;
  const leisure = !!p.outing;
  const home = nodes[p.outing?.origin ?? p.home];
  const work = nodes[p.outing?.destination ?? p.work];
  const idle = p.state === 'home' || p.state === 'at_work';
  const mode = idle ? null : p.mode;
  const modeWord = modeText(mode);
  const leaving = !leisure || !['home', 'at_work', 'done', 'failed'].includes(p.state);
  const plan = mode === 'metro' ? p.metroPlan : null;
  const ride = plan?.rides[p.metroRideIndex];
  const lineName = id => metro.lineById.get(id)?.name || `线路 #${id}`;
  const stationName = id => metro.stationById.get(id)?.name || `站点 #${id}`;
  const walkProgress = () => p.walk?.total > 0 ? Math.round(p.walk.dist / p.walk.total * 100) : 100;

  setRowLabel($('personOD'), leisure ? '出发 → 目的' : '居住 → 工作');
  setRowLabel($('personMode'), leisure ? '出行方式' : '通勤方式');

  $('personTitle').textContent = personTag(p);
  if (leisure) {
    $('personBadge').textContent = `非通勤 · ${outingStage(p)}${leaving && modeWord ? ` · ${modeWord}` : ''}`;
  } else {
    $('personBadge').textContent = mode === 'car' ? '驾车 · 1人/车'
      : mode === 'metro' ? `地铁 · ${METRO_CAPACITY}人/列` : mode === 'walk' ? '全程步行' : '出发时选择';
  }
  $('personOD').textContent = leisure
    ? `${nodeLabel(home)} → ${outingPlace(p.outing)}`
    : `${nodeLabel(home)} → ${nodeLabel(work)}`;

  if (leisure) {
    $('personMode').textContent = mode === 'car' ? '驾车（占用 1 辆车）'
      : mode === 'metro' ? '地铁（占用 1 个座位）'
        : mode === 'walk' ? '沿道路步行'
          : p.state === 'at_work' ? '停留中' : p.state === 'home' ? '待出发' : '—';
  } else {
    $('personMode').textContent = mode === 'car' ? '驾车（占用 1 辆车）'
      : mode === 'metro' ? '地铁（占用 1 个座位）' : mode === 'walk' ? '沿道路步行' : '出发时比较驾车与地铁';
  }

  const departAt = Number.isFinite(p.outing?.departAt) ? p.outing.departAt : p.morningDepart;
  let timeText;
  if (p.state === 'home') {
    timeText = `计划 ${clockAt(departAt, sim.dayStart)} 出发`;
  } else if (p.state === 'at_work') {
    timeText = `预计 ${clockAt(p.returnAt ?? p.eveningBase, sim.dayStart)} 返程`;
  } else if (p.state === 'done') {
    timeText = leisure
      ? `去程 ${legDuration(p.morningDepart, p.morningArrived)} · 返程 ${legDuration(p.departTime, p.eveningArrived)}`
      : `早 ${legDuration(p.morningDepart, p.morningArrived)} · 晚 ${legDuration(p.departTime, p.eveningArrived)}`;
  } else if (p.state === 'failed') {
    timeText = '未成行';
  } else {
    const started = p.departTime ?? departAt;
    timeText = Number.isFinite(started) ? `已用 ${Math.max(0, sim.time - started).toFixed(0)} s` : '—';
  }

  $('personState').textContent = `${stateLabel(p)} · ${timeText}`;

  const route = scene.getSelectedRoute() || (leisure ? walkRoute(p) : null);
  const transfers = route?.transfers ? ` · 换乘 ${route.transfers} 次` : '';
  $('personRoute').textContent = route && route.meters > 1
    ? `剩余 ${fmtDistance(route.meters)} · 约 ${Math.round(route.seconds)} s${transfers}`
    : '—';

  let detail = '—';
  const legWord = tripLegLabel(p);

  if (p.state === 'home') {
    if (leisure) {
      const dwell = Number.isFinite(p.outing.dwell) ? `，预计停留 ${fmtDuration(p.outing.dwell)}` : '';
      detail = `去程计划 ${clockAt(departAt, sim.dayStart)} 出发，前往 ${outingPlace(p.outing)}${dwell}。`;
    } else {
      detail = `早高峰 ${clockAt(p.morningDepart, sim.dayStart)} 出门；晚高峰预计 ${clockAt(p.eveningBase, sim.dayStart)} 返程。`;
    }
  } else if (p.state === 'at_work') {
    if (leisure) {
      const dwell = Number.isFinite(p.outing.dwell) ? `（计划 ${fmtDuration(p.outing.dwell)}）` : '';
      detail = `${clockAt(p.morningArrived, sim.dayStart)} 抵达；在${outingPlace(p.outing)}停留${dwell}，预计 ${clockAt(p.returnAt, sim.dayStart)} 返程。`;
    } else {
      detail = `早上 ${clockAt(p.morningArrived, sim.dayStart)} 到公司；晚高峰 ${clockAt(p.returnAt, sim.dayStart)} 出发回家。`;
    }
  } else if (p.state === 'driving') {
    const car = sim.cars.find(c => c.id === p.carId);
    if (car) {
      const edge = sim.net.edges[car.edge];
      const trip = leisure ? `${legWord} · 前往 ${outingPlace(p.outing)}` : (p.leg === 'morning' ? '早高峰' : '晚高峰');
      detail = `${trip} · 车辆 #${car.id} · 当前 ${nodeLabel(nodes[edge.from])} → ${nodeLabel(nodes[edge.to])} · ${(car.v * 3.6).toFixed(0)} km/h · 剩余 ${Math.max(0, car.route.length - 1)} 段`;
    } else {
      detail = '车辆正在进入/离开路网…';
    }
  } else if (p.state === 'walking_to_station') {
    detail = `${leisure ? `${legWord} · ` : ''}沿道路步行到 ${stationName(p.originStation)}，进度 ${walkProgress()}%。`;
  } else if (p.state === 'waiting') {
    const index = metro.stationById.get(p.originStation)?.index;
    const queued = sim.stationQueues[index]?.length ?? 0;
    const readyIn = Math.ceil(p.metroReadyAt - sim.time);
    const waited = `${Math.floor(p.waited)} s`;
    const status = p.metroRideIndex > 0
      ? (readyIn > 0 ? `换乘中，约 ${readyIn} s 后可上车` : `换乘候车 ${waited}`)
      : `候车 ${waited}`;
    detail = `${leisure ? `${legWord} · ` : ''}在 ${stationName(p.originStation)} ${status} · 站内候车 ${queued} 人 · 搭乘 ${lineName(ride?.lineId)} 到 ${stationName(p.destStation)}。`;
  } else if (p.state === 'on_train') {
    const train = sim.trains.find(t => t.id === p.trainId);
    detail = train
      ? `${leisure ? `${legWord} · ` : ''}${lineName(train.lineId)} · 列车 #${train.id} · 载客 ${train.load.length}/${METRO_CAPACITY} · ${stationName(p.originStation)} → ${stationName(p.destStation)}。`
      : '列车信息更新中…';
  } else if (p.state === 'walking_to_dest') {
    const station = plan?.rides?.at(-1)?.to;
    const exit = station == null ? '' : `已从 ${stationName(station)} 出站，`;
    const target = leisure
      ? (p.leg === 'evening' ? '家' : outingPlace(p.outing))
      : (p.leg === 'morning' ? '公司' : '家');
    detail = `${exit}${leisure ? `${legWord} · ` : ''}沿道路步行到${target}，进度 ${walkProgress()}%。`;
  } else if (p.state === 'done') {
    detail = leisure
      ? `去程 ${legDuration(p.morningDepart, p.morningArrived)} · 返程 ${legDuration(p.departTime, p.eveningArrived)}，已回到 ${nodeLabel(home)}。`
      : `早高峰 ${legDuration(p.morningDepart, p.morningArrived)} · 晚高峰 ${legDuration(p.departTime, p.eveningArrived)}。`;
  } else if (p.state === 'failed') {
    detail = leisure ? '没有形成有效到达，未计入完成，也没有返程。' : '行程失败。';
  }

  if (plan?.rides?.length && p.state !== 'done' && p.state !== 'walking_to_dest') {
    const remaining = plan.rides.slice(p.metroRideIndex);
    const itinerary = remaining.map(r => `${lineName(r.lineId)}：${stationName(r.from)} → ${stationName(r.to)}`);
    if (itinerary.length > 1) detail += ` ${itinerary.join('；换乘 ')}。`;
  }
  $('personDetailText').textContent = detail;

  if (changed) {
    scene.resize();
    scene.draw();
  }
}

  return { update };
}
