// 导航 overlay 的 DOM 状态与点选控制：只管开关、起终点选择和读数，
// 道路着色与推荐线由 scene.setNavigationOverlay 负责绘制。
import { clockAt, clockText, fmtDistance } from './format.js';

const PICK_RADIUS_PX = 28;      // 触屏也够用的吸附半径（屏幕像素）
const EMPTY = '—';

const fmtDuration = (seconds) => {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} 秒`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
};

export function installNavigationControls({
  canvas,
  scene,
  getSimulation,
  // 面板开合由 sheets 负责：导航只关心“面板开着时收起摘要条 / 开始点选时让出地图”
  isNavPanelOpen = () => false,
  openNavPanel = () => {},
  closePanel = () => {}
}) {
  const $ = (id) => document.getElementById(id);
  const toggle = $('navToggle');
  const panel = $('navPanel');
  const pickOriginBtn = $('navPickOrigin');
  const pickDestinationBtn = $('navPickDestination');
  const originSelect = $('navOriginSelect');
  const destinationSelect = $('navDestinationSelect');
  const swapBtn = $('navSwap');
  const clearBtn = $('navClear');
  const cancelPickBtn = $('navCancelPick');
  const helpEl = $('navHelp');
  const navFieldEl = $('navField');
  const summaryRouteEl = $('navSummaryRoute');
  const summaryTripEl = $('navSummaryTrip');
  const expandBtn = $('navExpand');
  const closeNavBtn = $('navClose');
  const quickOriginBtn = $('navQuickOrigin');
  const quickDestBtn = $('navQuickDest');
  const statusEl = $('navStatus');
  const pickHintEl = $('navPickHint');
  const candidateEl = $('navCandidate');
  const clockEl = $('navClock');
  const etaEl = $('navEta');
  const tripEl = $('navTrip');
  const delayEl = $('navDelay');

  let enabled = false;          // 用户开关，默认关
  let editing = false;          // 与路网编辑器互斥
  let picking = null;           // 'origin' | 'destination' | null
  let origin = null;            // 运行时节点 id
  let destination = null;
  let route = null;             // sim.planDrive 的原值
  let planKey = null;           // 上次寻路依据：{ origin, destination, stamp }
  let overlay;                 // 上一次交给 scene 的模型；undefined 表示还没推过
  let simRef = getSimulation();
  let hover = null;             // 指针下的候选路口 id
  let notice = null;            // 一次性提示（例如点空了）
  let lastHeight = 0;

  // ---------- 读数 ----------
  function setText(el, text) {
    if (!el || el.textContent === text) return false;
    el.textContent = text;
    return true;
  }

  // 只有连着道路的路口才能当起终点
  function roadNodes(sim) {
    const { nodes, outgoing } = sim.net;
    return nodes.filter(n => (outgoing.get(n.id)?.length || 0) > 0);
  }

  function nearestRoadNode(sim, sx, sy, radius = PICK_RADIUS_PX) {
    let best = null;
    let bestD = radius;
    for (const n of roadNodes(sim)) {
      const p = scene.worldToScreen(n.x, n.y);
      const d = Math.hypot(p.x - sx, p.y - sy);
      if (d < bestD) { best = n; bestD = d; }
    }
    return best;
  }

  function fillSelect(select, nodes) {
    if (!select) return;
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = '（未选择）';
    const options = [blank];
    for (const n of nodes) {
      const option = document.createElement('option');
      option.value = String(n.id);
      option.textContent = `路口 #${n.id}`;
      options.push(option);
    }
    select.replaceChildren(...options);
  }

  function rebuildOptions() {
    const nodes = roadNodes(getSimulation());
    fillSelect(originSelect, nodes);
    fillSelect(destinationSelect, nodes);
  }

  // ---------- 寻路 ----------
  // 优先用发布快照的对象身份判断“拥堵变了”，避免每帧重复寻路；
  // 拿不到快照时退回按仿真秒判断。
  function refreshRoute(force = false) {
    if (origin == null || destination == null) {
      route = null;
      planKey = null;
      return;
    }
    const sim = getSimulation();
    const stamp = sim.roadTraffic ?? Math.floor(sim.time);
    if (!force && planKey && planKey.origin === origin && planKey.destination === destination
      && planKey.stamp === stamp) return;
    planKey = { origin, destination, stamp };
    route = sim.planDrive(origin, destination) ?? null;
  }

  function sameOverlay(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.traffic === b.traffic && a.route === b.route && a.origin === b.origin
      && a.destination === b.destination && a.picking === b.picking;
  }

  function pushOverlay() {
    const model = enabled && !editing
      ? { traffic: getSimulation().roadTraffic ?? null, route, origin, destination, picking }
      : null;
    if (sameOverlay(model, overlay)) return;
    overlay = model;
    scene.setNavigationOverlay?.(model);
  }

  // ---------- DOM 同步 ----------
  // 状态文案只在离散事件里变化，不随每帧的路线微调改动，避免刷屏 aria-live。
  function statusText() {
    if (notice) return notice;
    if (picking === 'origin') return '点地图上的道路设起点，会自动吸附到最近路口。';
    if (picking === 'destination') return '点地图上的道路设终点，会自动吸附到最近路口。';
    if (origin == null && destination == null) return '点「起点」或「终点」后在地图上选，也可以展开用下拉框。';
    if (origin == null) return `已设终点 #${destination}，还差起点。`;
    if (destination == null) return `已设起点 #${origin}，还差终点。`;
    if (origin === destination) return '起点和终点是同一个路口，无需规划。';
    if (!route) return '这两个路口之间没有可行驶的路线。';
    return '已按当前拥堵规划推荐路线。';
  }

  function candidateText() {
    if (!picking || hover == null) return '';
    return `候选：路口 #${hover}`;
  }

  function syncStatus() {
    const a = setText(statusEl, statusText());
    const b = setText(candidateEl, candidateText());
    // 点选时面板已让出地图，提示改由悬浮条承担
    const c = setText(pickHintEl, picking ? statusText() : '');
    return a || b || c;
  }

  function syncControls() {
    if (toggle) {
      toggle.setAttribute('aria-pressed', String(enabled));
      toggle.classList.toggle('primary', enabled);
      toggle.disabled = editing;
    }
    if (panel) panel.hidden = !enabled || editing;   // 编辑中暂隐藏，enabled 与已选点保留
    document.body.classList.toggle('nav-on', enabled && !editing);
    // 点选起终点时收起面板、把地图让出来；悬浮条换成“提示 + 取消”。
    document.body.classList.toggle('nav-picking', enabled && !editing && !!picking);
    if (cancelPickBtn) cancelPickBtn.hidden = !picking;
    if (pickOriginBtn) {
      pickOriginBtn.setAttribute('aria-pressed', String(picking === 'origin'));
      pickOriginBtn.disabled = editing;
    }
    if (pickDestinationBtn) {
      pickDestinationBtn.setAttribute('aria-pressed', String(picking === 'destination'));
      pickDestinationBtn.disabled = editing;
    }
    for (const el of [originSelect, destinationSelect]) {
      if (el) el.disabled = !!editing;
    }
    if (originSelect) originSelect.value = origin == null ? '' : String(origin);
    if (destinationSelect) destinationSelect.value = destination == null ? '' : String(destination);
    if (swapBtn) swapBtn.disabled = editing || origin == null || destination == null;
    if (clearBtn) clearBtn.disabled = editing || (origin == null && destination == null);
  }

  function syncReadout(sim) {
    let dirty = setText(clockEl, clockText(sim.time, sim.dayStart));
    let eta = EMPTY;
    let trip = EMPTY;
    let delay = EMPTY;
    const edges = Array.isArray(route?.edges) ? route.edges : [];
    if (edges.length) {
      const meters = edges.reduce((sum, e) => sum + e.length, 0);
      eta = clockAt(sim.time + route.seconds, sim.dayStart);
      trip = `${fmtDuration(route.seconds)} · ${fmtDistance(meters)}`;
      // 拥堵附加只算路段上发布的延迟；route.seconds 还含信号等待和连接线时间。
      const delays = sim.roadTraffic?.delays;
      if (Array.isArray(delays)) {
        const extra = edges.reduce((sum, e) => sum + (delays[e.id] || 0), 0);
        delay = extra >= 1 ? `+${fmtDuration(extra)}` : '无';
      }
    }
    if (setText(etaEl, eta)) dirty = true;
    if (setText(tripEl, trip)) dirty = true;
    if (setText(delayEl, delay)) dirty = true;
    return dirty;
  }

  // 面板高度变了要通知 scene 重新适配，移动端底部堆叠才不会压住地图；
  // 关闭、编辑中、折叠成摘要都算高度变化。
  function noteHeight() {
    const el = navFieldEl || panel;
    if (!el) return;
    const height = el.offsetHeight;
    if (height === lastHeight) return;
    lastHeight = height;
    scene.resize?.();
  }

  function clearPoints() {
    origin = null;
    destination = null;
    picking = null;
    route = null;
    planKey = null;
    hover = null;
    notice = null;
  }

  function adoptInstance() {
    simRef = getSimulation();
    clearPoints();
    rebuildOptions();
    render(true);
  }

  // 悬浮摘要条：图层开着但面板收起时，仍能一眼看到“起→终、行程、到达”
  function syncSummary() {
    const live = enabled && !editing;
    const panelOpen = isNavPanelOpen();
    if (navFieldEl) {
      navFieldEl.classList.toggle('is-open', live);
      navFieldEl.classList.toggle('has-route', !!route);
      // 面板开着或正在点选时不需要摘要条
      navFieldEl.classList.toggle('is-compact', live && !panelOpen && !picking);
    }
    if (expandBtn) {
      setText(expandBtn, panelOpen ? '收起' : '调整');
      expandBtn.setAttribute('aria-expanded', String(panelOpen));
    }
    if (!summaryRouteEl) return;
    if (quickOriginBtn) quickOriginBtn.hidden = origin != null;
    if (quickDestBtn) quickDestBtn.hidden = destination != null;
    const from = origin == null ? '?' : `#${origin}`;
    const to = destination == null ? '?' : `#${destination}`;
    const routeText = origin == null && destination == null ? '选起终点' : `${from} → ${to}`;
    setText(summaryRouteEl, routeText);
    if (summaryTripEl) {
      setText(summaryTripEl, route ? `${tripEl.textContent} · ${etaEl.textContent} 到达` : statusText());
    }
  }

  // 离散操作后的完整同步
  function render(force = false) {
    syncControls();
    refreshRoute(force);
    pushOverlay();
    syncStatus();
    syncReadout(getSimulation());
    syncSummary();
    noteHeight();
  }

  // ---------- 交互 ----------
  toggle?.addEventListener('click', () => {
    enabled = !enabled;
    picking = null;
    hover = null;
    notice = null;
    render(true);
  });

  quickOriginBtn?.addEventListener('click', () => setPicking('origin'));
  quickDestBtn?.addEventListener('click', () => setPicking('destination'));

  // 摘要条上的“调整 / 收起”：在悬浮条与完整面板之间切换
  expandBtn?.addEventListener('click', () => {
    if (isNavPanelOpen()) closePanel();
    else openNavPanel();
  });

  // 摘要条上的 ×：直接关掉导航图层，不用先展开
  closeNavBtn?.addEventListener('click', () => {
    enabled = false;
    picking = null;
    hover = null;
    notice = null;
    render(true);
  });

  const setPicking = (kind) => {
    if (!enabled || editing) return;
    picking = picking === kind ? null : kind;
    hover = null;
    notice = null;
    // 开始点选就收起面板，把地图让给点选
    if (picking) closePanel();
    render();
  };
  pickOriginBtn?.addEventListener('click', () => setPicking('origin'));
  pickDestinationBtn?.addEventListener('click', () => setPicking('destination'));
  cancelPickBtn?.addEventListener('click', () => {
    picking = null;
    hover = null;
    notice = null;
    render();
  });

  const readSelect = (select) => (select && select.value !== '' ? Number(select.value) : null);
  originSelect?.addEventListener('change', () => {
    origin = readSelect(originSelect);
    if (picking === 'origin') picking = null;
    notice = null;
    render(true);
  });
  destinationSelect?.addEventListener('change', () => {
    destination = readSelect(destinationSelect);
    if (picking === 'destination') picking = null;
    notice = null;
    render(true);
  });

  swapBtn?.addEventListener('click', () => {
    if (origin == null || destination == null) return;
    [origin, destination] = [destination, origin];
    notice = null;
    render(true);
  });

  clearBtn?.addEventListener('click', () => {
    clearPoints();
    render(true);
  });

  // 候选指示只写普通文本，不进 aria-live
  canvas?.addEventListener('pointermove', (ev) => {
    if (ev.pointerType === 'touch' || !enabled || editing || !picking) return;
    const rect = canvas.getBoundingClientRect();
    const node = nearestRoadNode(getSimulation(), ev.clientX - rect.left, ev.clientY - rect.top);
    const id = node ? node.id : null;
    if (id === hover) return;
    hover = id;
    syncStatus();
  }, { passive: true });

  canvas?.addEventListener('pointerleave', () => {
    if (hover == null) return;
    hover = null;
    syncStatus();
  });

  window.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || !picking) return;
    const tag = ev.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    picking = null;
    hover = null;
    notice = null;
    render();
  });

  // ---------- 对外接口 ----------
  function update() {
    const sim = getSimulation();
    if (sim !== simRef) adoptInstance();
    refreshRoute();
    pushOverlay();
    if (!enabled) return;
    const statusChanged = syncStatus();
    const readoutChanged = syncReadout(sim);
    syncSummary();
    if (statusChanged || readoutChanged) noteHeight();
  }

  // sx/sy 为屏幕 Canvas 坐标；ev 可选（主代理传入指针事件）。
  // 返回 true 表示这次点选被导航消耗，调用方不要再做选人等处理。
  function handleMapTap(sx, sy, ev) {
    if (!enabled || editing || !picking) return false;
    const radius = ev?.pointerType === 'touch' ? PICK_RADIUS_PX + 6 : PICK_RADIUS_PX;
    const node = nearestRoadNode(getSimulation(), sx, sy, radius);
    if (!node) {
      notice = '附近没有道路路口，请点在道路上。';
      render();
      return true;
    }
    notice = null;
    hover = null;
    if (picking === 'origin') {
      origin = node.id;
      picking = destination == null ? 'destination' : null;
    } else {
      destination = node.id;
      picking = null;
    }
    // 两端都定好后不再需要点选提示
    render(true);
    return true;
  }

  function setEditing(on) {
    editing = !!on;
    if (editing) {
      picking = null;
      hover = null;
      notice = null;
    }
    render();
  }

  function resetSelection() {
    simRef = getSimulation();
    clearPoints();
    rebuildOptions();
    render(true);
  }

  // 手机上「颜色说明」默认折叠，桌面直接展开（桌面用 CSS 隐藏 summary）
  if (helpEl) helpEl.open = !(window.matchMedia?.('(max-width: 820px)').matches ?? false);

  rebuildOptions();
  render(true);

  return {
    update,
    handleMapTap,
    setEditing,
    resetSelection,
    // 面板开合等外部变化后重画一次摘要条与读数
    refresh: () => render(true),
    // 面板被打开时点选必须让位（取消按钮在悬浮条上，不能被面板盖住）
    cancelPicking: () => {
      if (!picking) return;
      picking = null;
      hover = null;
      notice = null;
      render();
    },
    isPicking: () => enabled && !editing && !!picking
  };
}
