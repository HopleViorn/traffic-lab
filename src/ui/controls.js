import { installGestures } from './gestures.js';

export function installControls({ sim, scene, hud }) {
  const canvas = document.getElementById('canvas');
  const $ = (id) => document.getElementById(id);

  // ---------- 画布：拖拽平移 / 滚轮与双指缩放 / 点选 ----------
  installGestures({
    canvas,
    scene,
    onTap: (sx, sy, ev) => {
      const w = scene.screenToWorld(sx, sy);
      const radius = ev.pointerType === 'touch' ? 26 : 18;
      sim.selectPerson(scene.pick(w.x, w.y, radius));
    }
  });

  // ---------- 仿真 ----------
  const pauseBtn = $('pauseBtn');
  const syncPause = () => {
    pauseBtn.textContent = sim.paused ? '继续' : '暂停';
    pauseBtn.classList.toggle('primary', !sim.paused);
    pauseBtn.setAttribute('aria-pressed', String(sim.paused));
  };

  pauseBtn.addEventListener('click', () => {
    sim.paused = !sim.paused;
    syncPause();
  });

  $('resetBtn').addEventListener('click', () => {
    sim.reset();
    syncPause();
    hud.update(true);
  });

  const nextPerson = () => {
    const people = sim.people;
    if (!people.length) return null;
    const active = people.filter(p => p.state !== 'home' && p.state !== 'done');
    const pool = active.length ? active : people;
    const current = sim.selectedPerson ? pool.indexOf(sim.selectedPerson) : -1;
    return current >= 0
      ? pool[(current + 1) % pool.length]
      : pool[Math.floor(Math.random() * pool.length)];
  };

  $('lookBtn').addEventListener('click', () => {
    const next = nextPerson();
    if (!next) return;
    sim.selectPerson(next);
    // 已经在放大看局部时，把镜头带过去；全图视图下不打扰
    if (scene.isUserView()) {
      const pos = scene.personPosition(next);
      scene.centerOn(pos.x, pos.y, true);
    }
  });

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
    sim.speed = Number(v);
    syncSpeed(sim.speed);
  });

  const PATH_MODES = ['all', 'selected', 'off'];
  const syncPath = bindSegmented('pathSeg', 'path', (mode) => {
    scene.setPathMode(mode);
    syncPath(mode);
  });

  // ---------- 视图按钮 ----------
  $('zoomIn').addEventListener('click', () => scene.zoomBy(1.3));
  $('zoomOut').addEventListener('click', () => scene.zoomBy(1 / 1.3));
  $('zoomFit').addEventListener('click', () => scene.fit(true));

  const followBtn = $('followBtn');
  const syncFollow = () => {
    followBtn.classList.toggle('active', !!sim.selectedPerson && scene.isFollowing(sim.selectedPerson));
  };
  followBtn.addEventListener('click', () => {
    if (!sim.selectedPerson) {
      const next = nextPerson();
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
    scene.setFollow(null);
    sim.selectPerson(null);
  });

  // ---------- 键盘 ----------
  window.addEventListener('keydown', (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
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
        $('lookBtn').click();
        break;
      case 'p': case 'P': {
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

  syncPause();
  syncSpeed(sim.speed);
  syncPath(scene.getPathMode());

  // 每帧轻量同步：手势取消跟随时按钮要立刻灭掉
  return { sync: syncFollow };
}
