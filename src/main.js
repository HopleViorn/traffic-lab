import { TIME_SCALE } from './simulation/constants.js';
import { createDefaultNetworkDefinition, createNetwork } from './simulation/network.js';
import { buildEditedNetwork } from './simulation/network-editor.js';
import { createSimulation } from './simulation/simulation.js';
import { clockText } from './ui/format.js';
import { createScene } from './render/scene.js';
import { createInspector } from './ui/inspector.js';
import { createHud } from './ui/hud.js';
import { installControls } from './ui/controls.js';
import { installEditorControls } from './ui/editor-controls.js';
import { installNavigationControls } from './ui/navigation-controls.js';
import { installDebugApi } from './debug.js';

const SAVE_KEY = 'traffic-lab:save';
const SAVE_VERSION = 2;

const canvas = document.getElementById('canvas');
const errorBox = document.getElementById('error');

window.addEventListener('error', (e) => {
  errorBox.style.display = 'block';
  errorBox.textContent = 'JS 错误: ' + (e.message || e.error);
});

let definition = createDefaultNetworkDefinition();
let sim = createSimulation({ network: createNetwork(definition) });
const scene = createScene(canvas, sim);
const navigation = installNavigationControls({ canvas, scene, getSimulation: () => sim });
let hud;
let editState = null;

function bindSimulation() {
  const inspector = createInspector(sim, scene);
  hud = createHud(sim, inspector);
  sim.onSelectionChange = () => {
    if (scene.isFollowing()) scene.setFollow(sim.selectedPerson);
    inspector.update();
  };
  sim.onDayChange = () => hud.update(true);
  sim.onReset = () => {
    navigation.resetSelection();
    scene.resize();
    hud.update(true);
  };
}

function replaceSimulation(nextDefinition, next) {
  sim.onSelectionChange = null;
  sim.onDayChange = null;
  sim.onReset = null;
  definition = nextDefinition;
  sim = next;
  scene.setSimulation(next);
  navigation.resetSelection();
  bindSimulation();
}

function saveGame() {
  if (editor.isActive()) throw new Error('请先关闭路网编辑器。');
  const data = JSON.stringify({ version: SAVE_VERSION, definition, snapshot: sim.createSnapshot() });
  try {
    window.localStorage.setItem(SAVE_KEY, data);
  } catch {
    throw new Error('存档失败：浏览器存储不可用或空间不足。');
  }
  return `已存档 · 第 ${sim.dayIndex} 天 ${clockText(sim.time, sim.dayStart)}`;
}

function loadGame() {
  if (editor.isActive()) throw new Error('请先关闭路网编辑器。');
  let raw;
  try {
    raw = window.localStorage.getItem(SAVE_KEY);
  } catch {
    throw new Error('读档失败：浏览器存储不可用。');
  }
  if (raw === null) throw new Error('暂无存档，请先存档。');

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('读档失败：存档已损坏。');
  }
  if (data?.version !== SAVE_VERSION) throw new Error('读档失败：存档版本不兼容。');

  let next;
  try {
    if (!data.snapshot || !data.definition) throw new Error('缺少存档数据。');
    const network = buildEditedNetwork(data.definition);
    next = createSimulation({ network, snapshot: data.snapshot });
  } catch {
    throw new Error('读档失败：路网或仿真状态无效。');
  }
  replaceSimulation(data.definition, next);
  lastFrame = performance.now();
  hud.update(true);
  scene.resize();
  scene.fit(false);
  scene.draw();
  return `已读档 · 第 ${sim.dayIndex} 天 ${clockText(sim.time, sim.dayStart)}`;
}

const editor = installEditorControls({
  canvas,
  scene,
  getDefinition: () => definition,
  onEnter() {
    navigation.setEditing(true);
    editState = { paused: sim.paused, follow: scene.getFollow() };
    sim.paused = true;
    scene.setFollow(null);
    scene.stopMotion();
    controls.syncSimulation();
  },
  onApply(draft, network) {
    // 先完整初始化新实例；构建或初始化失败时不触碰活跃实例。
    // 应用路网保留当前人数：人数是实例配置，不随路网变化。
    const next = createSimulation({ network, population: sim.population });
    next.reset();
    next.speed = sim.speed;
    next.paused = true;
    replaceSimulation(draft, next);
  },
  onClose(applied) {
    sim.paused = editState.paused;
    if (!applied) scene.setFollow(editState.follow);
    editState = null;
    navigation.setEditing(false);
    if (applied) controls.autoSave();
    // HUD 先同步选中面板的显隐，移动端全图适配才能得到最终高度。
    hud.update(true);
    scene.resize();
    if (applied) scene.fit(false);
    scene.draw();
    controls.syncSimulation();
  }
});
const controls = installControls({ getSimulation: () => sim, scene, editor, navigation, saveGame, loadGame });
// 调试 API 安装一次，按调用时的实例取状态；编辑中禁止手动推进和选人。
const debugSim = new Proxy({}, {
  get(_target, key) {
    if (key === 'step' || key === 'selectPerson') {
      return (...args) => { if (!editor.isActive()) return sim[key](...args); };
    }
    return sim[key];
  }
});
installDebugApi({ sim: debugSim, scene, hud: { update: (...args) => hud.update(...args) } });

document.getElementById('personDetail').open = window.innerWidth >= 820;

bindSimulation();
sim.reset();
scene.resize();

let lastFrame = performance.now();

function frame(now) {
  scene.resizeIfNeeded();

  // rAF 的时间戳可能早于初始化时取的 performance.now()，dt 不能为负
  const raw = Math.min(0.05, Math.max(0, (now - lastFrame) / 1000));
  lastFrame = now;

  if (!sim.paused) {
    const simDt = raw * TIME_SCALE * sim.speed;
    const steps = Math.max(1, Math.ceil(simDt / 0.1));
    for (let i = 0; i < steps; i++) sim.step(simDt / steps);
  }
  scene.updateView(raw);
  navigation.update();
  scene.draw();
  hud.update();
  controls.sync();

  requestAnimationFrame(frame);
}

requestAnimationFrame(frame);
