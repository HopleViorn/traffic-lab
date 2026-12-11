import { installGestures } from './gestures.js';
import { POPULATION_MIN, POPULATION_MAX, normalizePopulation } from '../simulation/constants.js';

export function installControls({
  getSimulation, scene, editor, navigation, sheets, saveGame, loadGame,
  bootStatus = '', bootError = ''
}) {
  const canvas = document.getElementById('canvas');
  const $ = (id) => document.getElementById(id);

  // ---------- 画布：拖拽平移 / 滚轮与双指缩放 / 点选 ----------
  installGestures({
    canvas,
    scene,
    onDragStart: editor.onDragStart,
    allowDoubleTap: () => !editor.isActive() && !navigation.isPicking(),
    onTap: (sx, sy, ev) => {
      if (editor.isActive()) {
        editor.onTap(sx, sy, ev);
        return;
      }
      if (navigation.handleMapTap(sx, sy, ev)) return;
      // 先按当前画面取目标，再收起面板：closeAll 会触发 scene.resize()，
      // 相机可能已经挪动，顺序反了会点错人。
      const w = scene.screenToWorld(sx, sy);
      const radius = ev.pointerType === 'touch' ? 26 : 18;
      const person = scene.pick(w.x, w.y, radius);
      // 点地图等于“回到地图”：收起浮在上面的面板
      sheets?.closeAll();
      getSimulation().selectPerson(person);
    }
  });

  // ---------- 仿真 ----------
  const pauseBtn = $('pauseBtn');
  const pauseLabel = pauseBtn.querySelector('.dock-label');
  const syncPause = () => {
    const { paused } = getSimulation();
    // 图标按钮：文字只给读屏和 dock 小字，图标本身靠 class 切换
    pauseBtn.classList.toggle('is-paused', paused);
    pauseBtn.setAttribute('aria-pressed', String(paused));
    pauseBtn.setAttribute('aria-label', paused ? '继续仿真' : '暂停仿真');
    if (pauseLabel) pauseLabel.textContent = paused ? '继续' : '暂停';
  };

  pauseBtn.addEventListener('click', () => {
    if (editor.isActive()) return;
    const sim = getSimulation();
    sim.paused = !sim.paused;
    syncPause();
  });

  $('resetBtn').addEventListener('click', () => {
    if (editor.isActive()) return;
    getSimulation().reset();
    syncPause();
  });

  const nextPerson = (sim) => {
    const people = sim.people;
    if (!people.length) return null;
    const active = people.filter(p => p.state !== 'home' && p.state !== 'done');
    const pool = active.length ? active : people;
    const current = sim.selectedPerson ? pool.indexOf(sim.selectedPerson) : -1;
    return current >= 0
      ? pool[(current + 1) % pool.length]
      : pool[Math.floor(Math.random() * pool.length)];
  };

  const lookNextPerson = () => {
    if (editor.isActive()) return;
    const sim = getSimulation();
    const next = nextPerson(sim);
    if (!next) return;
    sim.selectPerson(next);
    // 已经在放大看局部时，把镜头带过去；全图视图下不打扰
    if (scene.isUserView()) {
      const pos = scene.personPosition(next);
      scene.centerOn(pos.x, pos.y, true);
    }
  };

  // 右侧工具条上的“看一个人”；键盘 N 等价
  $('lookBtn')?.addEventListener('click', lookNextPerson);

  // ---------- 分段控件 ----------
  const bindSegmented = (id, attr, apply) => {
    const root = $(id);
    if (!root) return () => {};
    const sync = (value) => {
      for (const b of root.querySelectorAll('.seg-btn')) {
        b.classList.toggle('active', b.dataset[attr] === String(value));
      }
    };
    root.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.seg-btn');
      if (!btn) return;
      apply(btn.dataset[attr]);
    });
    return sync;
  };

  const syncSpeed = bindSegmented('speedSeg', 'speed', (v) => {
    if (editor.isActive()) return;
    const sim = getSimulation();
    sim.speed = Number(v);
    syncSpeed(sim.speed);
  });

  // ---------- Agent 数量 ----------
  // 人数是仿真实例配置：输入框只改草稿，点“应用”才重启仿真并生效。
  const populationInput = $('populationInput');
  const applyPopulationBtn = $('applyPopulationBtn');
  const populationStatus = $('populationStatus');
  const populationError = $('populationError');

  const syncPopulation = () => {
    const { population } = getSimulation();
    // 用户正在输入时不覆盖草稿
    if (document.activeElement !== populationInput) populationInput.value = String(population);
  };

  const applyPopulation = () => {
    if (editor.isActive()) return;
    populationStatus.textContent = '';
    populationError.textContent = '';
    const sim = getSimulation();
    const next = normalizePopulation(populationInput.value);
    if (next === null) {
      populationError.textContent = `请输入 ${POPULATION_MIN}–${POPULATION_MAX} 的整数。`;
      return;
    }
    if (next === sim.population) {
      populationStatus.textContent = `当前已是 ${next} 人，无需重启。`;
      return;
    }
    try {
      sim.setPopulation(next);
    } catch (err) {
      populationError.textContent = err?.message || '应用人数失败';
      return;
    }
    populationInput.value = String(sim.population);
    populationStatus.textContent = `已应用 ${sim.population} 人 · 仿真已重启到第 1 天`;
    syncPause();
  };

  applyPopulationBtn.addEventListener('click', applyPopulation);
  populationInput.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    applyPopulation();
  });

  const PATH_MODES = ['all', 'selected', 'off'];
  const syncPath = bindSegmented('pathSeg', 'path', (mode) => {
    if (editor.isActive()) return;
    scene.setPathMode(mode);
    syncPath(mode);
  });

  // ---------- 路况图层 ----------
  // 只控制道路本身的着色；导航推荐路线按路况分段配色，不受这里开关影响。
  const trafficToggle = $('trafficToggle');
  const trafficInfo = $('trafficInfo');
  const syncTraffic = () => {
    if (!trafficToggle) return;
    const on = scene.getTrafficVisible();
    trafficToggle.setAttribute('aria-pressed', String(on));
    trafficToggle.classList.toggle('primary', on);
    trafficToggle.disabled = editor.isActive();
    if (trafficInfo) trafficInfo.hidden = !on;
    document.body.classList.toggle('traffic-on', on);
  };
  trafficToggle?.addEventListener('click', () => {
    if (editor.isActive()) return;
    scene.setTrafficVisible(!scene.getTrafficVisible());
    syncTraffic();
  });

  // ---------- 存档 / 读档 ----------
  const saveBtn = $('saveGameBtn');
  const loadBtn = $('loadGameBtn');
  const saveStatus = $('saveStatus');
  const saveError = $('saveError');
  // 启动时自动读档的结果（成功的续档时刻 / 失败原因）；点存档或读档后由下面的函数覆盖。
  if (bootStatus) saveStatus.textContent = bootStatus;
  if (bootError) saveError.textContent = bootError;

  const runSaveAction = (action, label, prefix = '') => {
    if (editor.isActive()) return;
    saveStatus.textContent = '';
    saveError.textContent = '';
    try {
      saveStatus.textContent = prefix + action();
    } catch (err) {
      saveError.textContent = prefix + (err?.message || `${label}失败`);
    }
    syncSimulation();
  };
  const autoSave = () => runSaveAction(saveGame, '自动存档', '路网已应用；');

  saveBtn.addEventListener('click', () => runSaveAction(saveGame, '存档'));
  loadBtn.addEventListener('click', () => runSaveAction(() => {
    const message = loadGame();
    populationStatus.textContent = '';
    populationError.textContent = '';
    return message;
  }, '读档'));

  // ---------- 视图按钮 ----------
  $('zoomIn').addEventListener('click', () => scene.zoomBy(1.3));
  $('zoomOut').addEventListener('click', () => scene.zoomBy(1 / 1.3));
  $('zoomFit').addEventListener('click', () => scene.fit(true));

  // ---------- 全屏 ----------
  // 原生全屏被浏览器（WebView、iPhone Safari）拒绝时退化为隐藏浮层的沉浸模式，
  // 右侧工具条保留，全屏按钮本身仍可退出。
  const fullscreenBtn = $('fullscreenBtn');
  const fullscreenRoot = document.documentElement;
  const fullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
  const requestFullscreen = fullscreenRoot.requestFullscreen || fullscreenRoot.webkitRequestFullscreen;
  const exitFullscreen = document.exitFullscreen || document.webkitExitFullscreen;
  let immersive = false;

  const syncFullscreen = () => {
    if (!fullscreenBtn) return;
    const on = immersive || !!fullscreenElement();
    fullscreenBtn.classList.toggle('active', on);
    fullscreenBtn.setAttribute('aria-pressed', String(on));
    fullscreenBtn.setAttribute('aria-label', on ? '退出全屏' : '全屏');
    fullscreenBtn.title = on ? '退出全屏' : '全屏';
    const use = fullscreenBtn.querySelector('use');
    if (use) use.setAttribute('href', on ? '#i-fullscreen-exit' : '#i-fullscreen');
  };

  const setImmersive = (on) => {
    immersive = !!on;
    document.body.classList.toggle('immersive', immersive);
    if (immersive) sheets?.closeAll?.();
    syncFullscreen();
    scene.resize?.();
  };

  if (fullscreenBtn) {
    fullscreenBtn.addEventListener('click', async () => {
      if (immersive) {
        setImmersive(false);
        return;
      }
      if (fullscreenElement()) {
        try {
          await exitFullscreen?.call(document);
        } catch {
          // 交给浏览器自身的 Esc 退出
        }
        syncFullscreen();
        scene.resize?.();
        return;
      }
      if (requestFullscreen) {
        try {
          await requestFullscreen.call(fullscreenRoot, { navigationUI: 'hide' });
          syncFullscreen();
          scene.resize?.();
          return;
        } catch {
          // 权限策略或 WebView 不允许时走沉浸模式
        }
      }
      setImmersive(true);
    });
    document.addEventListener('fullscreenchange', () => {
      syncFullscreen();
      scene.resize?.();
    });
    document.addEventListener('webkitfullscreenchange', () => {
      syncFullscreen();
      scene.resize?.();
    });
    syncFullscreen();
  }

  const followBtn = $('followBtn');
  const syncFollow = () => {
    const { selectedPerson } = getSimulation();
    const on = !!selectedPerson && scene.isFollowing(selectedPerson);
    followBtn.classList.toggle('active', on);
    followBtn.setAttribute('aria-pressed', String(on));
  };
  followBtn.addEventListener('click', () => {
    if (editor.isActive()) return;
    const sim = getSimulation();
    if (!sim.selectedPerson) {
      const next = nextPerson(sim);
      if (!next) return;
      sim.selectPerson(next);
    }
    scene.setFollow(scene.isFollowing(sim.selectedPerson) ? null : sim.selectedPerson);
    syncFollow();
  });

  // ---------- 面板 ----------
  // 折叠 / 展开由 sheets 统一管理（dock、关闭按钮、Esc）；这里只处理“关掉观察面板要取消选中”。
  $('closeInspector').addEventListener('click', () => {
    if (editor.isActive()) return;
    scene.setFollow(null);
    getSimulation().selectPerson(null);
  });

  // ---------- 键盘 ----------
  window.addEventListener('keydown', (ev) => {
    // 沉浸模式优先用 Esc 退出；面板 Esc 处理已经在别处 preventDefault 也不影响
    if (immersive && ev.key === 'Escape') {
      const tag = ev.target?.tagName;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        setImmersive(false);
        return;
      }
    }
    // 标签页方向键、Esc 等已被面板处理过的不再当成地图快捷键
    if (ev.defaultPrevented) return;
    if (editor.onKeyDown(ev) || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const tag = ev.target && ev.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (ev.target?.isContentEditable) return;

    switch (ev.key) {
      case ' ':
        // 空格落在按钮 / 折叠标题上时交给原生激活
        if (tag === 'BUTTON' || tag === 'SUMMARY' || tag === 'A') return;
        ev.preventDefault();
        pauseBtn.click();
        break;
      case '+': case '=':
        scene.zoomBy(1.25);
        break;
      case '-': case '_':
        scene.zoomBy(1 / 1.25);
        break;
      case '0':
        scene.fit(true);
        break;
      case 'ArrowLeft': scene.panBy(90, 0, true); break;
      case 'ArrowRight': scene.panBy(-90, 0, true); break;
      case 'ArrowUp': scene.panBy(0, 90, true); break;
      case 'ArrowDown': scene.panBy(0, -90, true); break;
      case 'f': case 'F':
        followBtn.click();
        break;
      case 'n': case 'N':
        lookNextPerson();
        break;
      case 'p': case 'P': {
        if (editor.isActive()) return;
        const next = PATH_MODES[(PATH_MODES.indexOf(scene.getPathMode()) + 1) % PATH_MODES.length];
        scene.setPathMode(next);
        syncPath(next);
        break;
      }
      default:
        return;
    }
  });

  window.addEventListener('resize', () => scene.resize());
  window.addEventListener('orientationchange', () => scene.resize());

  function syncSimulation() {
    syncPause();
    syncSpeed(getSimulation().speed);
    syncPath(scene.getPathMode());
    syncTraffic();
    syncFollow();
    syncPopulation();
    saveBtn.disabled = loadBtn.disabled = editor.isActive();
    applyPopulationBtn.disabled = populationInput.disabled = editor.isActive();
  }
  syncSimulation();

  // 每帧轻量同步：手势取消跟随时按钮要立刻灭掉
  return { sync: syncFollow, syncSimulation, autoSave };
}

// 悬浮面板与二级菜单：底部 dock 是一级分类，面板内的标签页是二级菜单。
// 同一时间只开一个面板；关闭的面板用 hidden 移出布局，
// 既不挡地图，也不会被 scene 的留白计算（rectOf）当成遮挡物。
export function installSheets({ scene, isEditing = () => false } = {}) {
  const $ = (id) => document.getElementById(id);
  const sheets = new Map();
  for (const el of document.querySelectorAll('.sheet')) sheets.set(el.id, el);

  const triggers = [...document.querySelectorAll('[data-sheet]')];
  const tabButtons = [...document.querySelectorAll('#controls [role="tab"]')];
  const tabPanels = new Map(tabButtons.map(btn => [btn.dataset.tab, $(btn.getAttribute('aria-controls'))]));
  const listeners = new Set();

  let openId = null;
  let activeTab = 'sim';
  let lastTrigger = null;

  const notify = () => { for (const fn of listeners) fn(); };

  function syncTriggers() {
    for (const btn of triggers) {
      const target = btn.dataset.sheet;
      const isOpen = openId === target && (!btn.dataset.tab || btn.dataset.tab === activeTab);
      btn.classList.toggle('is-active', isOpen);
      btn.setAttribute('aria-expanded', String(isOpen));
    }
    document.body.classList.toggle('sheet-open', !!openId);
  }

  function selectTab(tab, { focus = false } = {}) {
    if (!tabPanels.has(tab)) return;
    activeTab = tab;
    for (const btn of tabButtons) {
      const on = btn.dataset.tab === tab;
      btn.setAttribute('aria-selected', String(on));
      btn.tabIndex = on ? 0 : -1;
      if (on && focus) btn.focus({ preventScroll: true });
    }
    for (const [key, panel] of tabPanels) {
      if (panel) panel.hidden = key !== tab;
    }
    syncTriggers();
  }

  function open(id, tab, { focus = false, trigger = null } = {}) {
    const el = sheets.get(id);
    if (!el || isEditing()) return;
    if (openId && openId !== id) close(openId, { restoreFocus: false, silent: true });
    openId = id;
    // 自动展开（例如选中某人）没有触发按钮，关闭时也就没有焦点可还
    lastTrigger = trigger || null;
    el.hidden = false;
    if (id === 'controls' && tab) selectTab(tab);
    else syncTriggers();
    // 键盘 / 点击打开时把焦点送进面板；地图点选触发的自动展开不抢焦点。
    if (focus) (id === 'controls' && tabPanels.has(tab)
      ? tabButtons.find(btn => btn.dataset.tab === activeTab)
      : el)?.focus({ preventScroll: true });
    scene.resize?.();
    notify();
  }

  function close(id, { restoreFocus = false, silent = false } = {}) {
    const el = sheets.get(id);
    if (!el || el.hidden) return;
    el.hidden = true;
    if (openId === id) openId = null;
    syncTriggers();
    if (restoreFocus && lastTrigger && document.body.contains(lastTrigger)) {
      lastTrigger.focus({ preventScroll: true });
    }
    if (!silent) {
      scene.resize?.();
      notify();
    }
  }

  function closeAll({ except = null, restoreFocus = false } = {}) {
    for (const id of [...sheets.keys()]) {
      if (id !== except) close(id, { restoreFocus: restoreFocus && id === openId, silent: true });
    }
    scene.resize?.();
    notify();
  }

  // ---------- dock：一级分类 ----------
  for (const btn of triggers) {
    btn.addEventListener('click', () => {
      const id = btn.dataset.sheet;
      const tab = btn.dataset.tab || null;
      const already = openId === id && (!tab || tab === activeTab);
      if (already) close(id, { restoreFocus: true });
      else open(id, tab, { focus: true, trigger: btn });
    });
  }

  // ---------- 面板关闭按钮 ----------
  for (const btn of document.querySelectorAll('[data-sheet-close]')) {
    btn.addEventListener('click', () => close(btn.dataset.sheetClose, { restoreFocus: true }));
  }

  // ---------- 标签页：点击 + 方向键 ----------
  const tablist = tabButtons[0]?.parentElement;
  tablist?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[role="tab"]');
    if (!btn) return;
    selectTab(btn.dataset.tab);
    scene.resize?.();
    notify();
  });

  tablist?.addEventListener('keydown', (ev) => {
    const index = tabButtons.findIndex(btn => btn.dataset.tab === activeTab);
    if (index < 0) return;
    let next = null;
    if (ev.key === 'ArrowRight') next = (index + 1) % tabButtons.length;
    else if (ev.key === 'ArrowLeft') next = (index - 1 + tabButtons.length) % tabButtons.length;
    else if (ev.key === 'Home') next = 0;
    else if (ev.key === 'End') next = tabButtons.length - 1;
    if (next == null) return;
    ev.preventDefault();
    selectTab(tabButtons[next].dataset.tab, { focus: true });
    scene.resize?.();
    notify();
  });

  // ---------- Esc 收起面板 ----------
  window.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || !openId || isEditing()) return;
    const tag = ev.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    ev.preventDefault();
    close(openId, { restoreFocus: true });
  });

  selectTab(activeTab);

  return {
    open,
    close,
    closeAll,
    isOpen: (id) => openId === id && !sheets.get(id)?.hidden,
    isNavPanelOpen: () => openId === 'controls' && activeTab === 'nav' && !sheets.get('controls')?.hidden,
    activeTab: () => activeTab,
    selectTab,
    onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); }
  };
}
