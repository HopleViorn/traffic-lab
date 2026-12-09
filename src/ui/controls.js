import { installGestures } from './gestures.js';
import { POPULATION_MIN, POPULATION_MAX, normalizePopulation } from '../simulation/constants.js';

export function installControls({ getSimulation, scene, editor, navigation, saveGame, loadGame }) {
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
      const w = scene.screenToWorld(sx, sy);
      const radius = ev.pointerType === 'touch' ? 26 : 18;
      getSimulation().selectPerson(scene.pick(w.x, w.y, radius));
    }
  });

  // ---------- 仿真 ----------
  const pauseBtn = $('pauseBtn');
  const syncPause = () => {
    const { paused } = getSimulation();
    pauseBtn.textContent = paused ? '继续' : '暂停';
    pauseBtn.classList.toggle('primary', !paused);
    pauseBtn.setAttribute('aria-pressed', String(paused));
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

  // 按钮在移动端已移除，键盘 N 仍可换人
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

  // ---------- 存档 / 读档 ----------
  const saveBtn = $('saveGameBtn');
  const loadBtn = $('loadGameBtn');
  const saveStatus = $('saveStatus');
  const saveError = $('saveError');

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

  const followBtn = $('followBtn');
  const syncFollow = () => {
    const { selectedPerson } = getSimulation();
    followBtn.classList.toggle('active', !!selectedPerson && scene.isFollowing(selectedPerson));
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

  // ---------- 面板折叠 ----------
  const bindCollapse = (btnId, panelId) => {
    const btn = $(btnId);
    const panel = $(panelId);
    if (!btn || !panel) return;
    btn.addEventListener('click', () => {
      const collapsed = panel.classList.toggle('collapsed');
      btn.setAttribute('aria-expanded', String(!collapsed));
      btn.textContent = collapsed ? '+' : '–';
      scene.resize();
    });
  };
  bindCollapse('toggleControls', 'controls');
  bindCollapse('toggleInspector', 'inspector');

  $('closeInspector').addEventListener('click', () => {
    if (editor.isActive()) return;
    scene.setFollow(null);
    getSimulation().selectPerson(null);
  });

  // ---------- 键盘 ----------
  window.addEventListener('keydown', (ev) => {
    if (editor.onKeyDown(ev) || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const tag = ev.target && ev.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    switch (ev.key) {
      case ' ':
        if (tag === 'BUTTON') return;           // 空格落在按钮上时交给按钮自己处理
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
    syncFollow();
    syncPopulation();
    saveBtn.disabled = loadBtn.disabled = editor.isActive();
    applyPopulationBtn.disabled = populationInput.disabled = editor.isActive();
  }
  syncSimulation();

  // 每帧轻量同步：手势取消跟随时按钮要立刻灭掉
  return { sync: syncFollow, syncSimulation, autoSave };
}
