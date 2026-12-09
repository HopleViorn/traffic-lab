import { METRO_CAPACITY } from '../simulation/constants.js';
import { clockAt, stateLabel, fmtDistance } from './format.js';

export function createInspector(sim, scene) {
  const $ = (id) => document.getElementById(id);
  const nodeLabel = (n) => n.gx == null || n.gy == null ? `#${n.sourceId}` : `(${n.gx},${n.gy})`;
  let hadSelection = false;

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
  const home = nodes[p.home];
  const work = nodes[p.work];
  const idle = p.state === 'home' || p.state === 'at_work';
  const from = p.state === 'home' ? p.home : p.work;
  const to = p.state === 'home' ? p.work : p.home;
  const plan = p.mode === 'car' ? null : idle ? sim.metroPlanner.plan(from, to) : p.metroPlan;
  const walkingOnly = plan?.rides.length === 0;
  const ride = plan?.rides[p.metroRideIndex];
  const lineName = id => metro.lineById.get(id)?.name || `线路 #${id}`;
  const stationName = id => metro.stationById.get(id)?.name || `站点 #${id}`;
  const walkProgress = () => p.walk?.total > 0 ? Math.round(p.walk.dist / p.walk.total * 100) : 100;

  $('personTitle').textContent = 'P' + p.id;
  $('personBadge').textContent = p.mode === 'car' ? '驾车 · 1人/车'
    : walkingOnly ? '全程步行' : `地铁 · ${METRO_CAPACITY}人/列`;
  $('personOD').textContent = `${nodeLabel(home)} → ${nodeLabel(work)}`;
  $('personMode').textContent = p.mode === 'car' ? '驾车（占用 1 辆车）'
    : walkingOnly ? '沿道路步行' : '地铁（占用 1 个座位）';

  let timeText;
  if (p.state === 'home') {
    timeText = `计划 ${clockAt(p.morningDepart, sim.dayStart)} 出门`;
  } else if (p.state === 'at_work') {
    timeText = `返程 ${clockAt(p.returnAt, sim.dayStart)}`;
  } else if (p.state === 'done') {
    timeText = `早 ${(p.morningArrived - p.morningDepart).toFixed(0)}s · 晚 ${(p.eveningArrived - p.departTime).toFixed(0)}s`;
  } else {
    timeText = `已用 ${(sim.time - p.departTime).toFixed(0)} s`;
  }

  $('personState').textContent = `${stateLabel(p)} · ${timeText}`;

  const route = scene.getSelectedRoute();
  const transfers = route?.transfers ? ` · 换乘 ${route.transfers} 次` : '';
  $('personRoute').textContent = route && route.meters > 1
    ? `${idle ? '计划 ' : '剩余 '}${fmtDistance(route.meters)} · 约 ${Math.round(route.seconds)} s${transfers}`
    : '—';

  let detail = '—';

  if (p.state === 'home') {
    detail = `早高峰 ${clockAt(p.morningDepart, sim.dayStart)} 出门；晚高峰预计 ${clockAt(p.eveningBase, sim.dayStart)} 返程。`;
  } else if (p.state === 'at_work') {
    detail = `早上 ${clockAt(p.morningArrived, sim.dayStart)} 到公司；晚高峰 ${clockAt(p.returnAt, sim.dayStart)} 出发回家。`;
  } else if (p.state === 'driving') {
    const car = sim.cars.find(c => c.id === p.carId);
    if (car) {
      const edge = sim.net.edges[car.edge];
      detail = `${p.leg === 'morning' ? '早高峰' : '晚高峰'} · 车辆 #${car.id} · 当前 ${nodeLabel(nodes[edge.from])} → ${nodeLabel(nodes[edge.to])} · ${(car.v * 3.6).toFixed(0)} km/h · 剩余 ${Math.max(0, car.route.length - 1)} 段`;
    } else {
      detail = '车辆正在进入/离开路网…';
    }
  } else if (p.state === 'walking_to_station') {
    detail = `沿道路步行到 ${stationName(p.originStation)}，进度 ${walkProgress()}%。`;
  } else if (p.state === 'waiting') {
    const index = metro.stationById.get(p.originStation)?.index;
    const queued = sim.stationQueues[index]?.length ?? 0;
    const readyIn = Math.ceil(p.metroReadyAt - sim.time);
    const waited = `${Math.floor(p.waited)} s`;
    const status = p.metroRideIndex > 0
      ? (readyIn > 0 ? `换乘中，约 ${readyIn} s 后可上车` : `换乘候车 ${waited}`)
      : `候车 ${waited}`;
    detail = `在 ${stationName(p.originStation)} ${status} · 站内候车 ${queued} 人 · 搭乘 ${lineName(ride?.lineId)} 到 ${stationName(p.destStation)}。`;
  } else if (p.state === 'on_train') {
    const train = sim.trains.find(t => t.id === p.trainId);
    detail = train
      ? `${lineName(train.lineId)} · 列车 #${train.id} · 载客 ${train.load.length}/${METRO_CAPACITY} · ${stationName(p.originStation)} → ${stationName(p.destStation)}。`
      : '列车信息更新中…';
  } else if (p.state === 'walking_to_dest') {
    const station = plan?.rides?.at(-1)?.to;
    const exit = station == null ? '' : `已从 ${stationName(station)} 出站，`;
    detail = `${exit}沿道路步行到${p.leg === 'morning' ? '公司' : '家'}，进度 ${walkProgress()}%。`;
  } else if (p.state === 'done') {
    const morning = p.morningArrived - p.morningDepart;
    const evening = p.eveningArrived - p.departTime;
    detail = `早高峰 ${morning.toFixed(0)} s · 晚高峰 ${evening.toFixed(0)} s。`;
  }

  if (plan?.rides?.length && p.state !== 'done' && p.state !== 'walking_to_dest') {
    const remaining = plan.rides.slice(idle ? 0 : p.metroRideIndex);
    const itinerary = remaining.map(r => `${lineName(r.lineId)}：${stationName(r.from)} → ${stationName(r.to)}`);
    if (idle || itinerary.length > 1) detail += ` ${itinerary.join('；换乘 ')}。`;
  }
  $('personDetailText').textContent = detail;

  if (changed) {
    scene.resize();
    scene.draw();
  }
}

  return { update };
}
