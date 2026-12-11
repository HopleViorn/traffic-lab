import { TIME_SCALE } from './simulation/constants.js';
import { createDefaultNetworkDefinition, createNetwork } from './simulation/network.js';
import { buildEditedNetwork } from './simulation/network-editor.js';
import { createSimulation } from './simulation/simulation.js';
import { clockText } from './ui/format.js';
import { createScene } from './render/scene.js';
import { createInspector } from './ui/inspector.js';
import { createHud } from './ui/hud.js';
import { installControls, installSheets } from './ui/controls.js';
import { installEditorControls } from './ui/editor-controls.js';
import { installNavigationControls } from './ui/navigation-controls.js';
import { installDebugApi } from './debug.js';

const SAVE_KEY = 'traffic-lab:save';
const SAVE_VERSION = 2;
// 默认启动即续读上次存档；网址带 ?fresh 时从默认场景开始（例：/?fresh）。
const SKIP_AUTO_LOAD = new URLSearchParams(window.location.search).has('fresh');

const canvas = document.getElementById('canvas');
const errorBox = document.getElementById('error');

window.addEventListener('error', (e) => {
  errorBox.style.display = 'block';
  errorBox.textContent = 'JS 错误: ' + (e.message || e.error);
});

let definition = createDefaultNetworkDefinition();
let sim = createSimulation({ network: createNetwork(definition) });

// 先读档再建渲染与 UI：命中就用存档的路网 + 进度做实例，上下游模块直接拿到续档后的状态；
// 没存档或存档不可用时保持默认场景，失败原因留给存档面板显示。
let bootStatus = '';
let bootError = '';
let restored = false;
if (!SKIP_AUTO_LOAD) {
  try {
    const data = readSave();
    if (data) {
      const next = createSimulationFromSave(data);
      definition = data.definition;
      sim = next;
      restored = true;
      bootStatus = `已自动读档 · 第 ${sim.dayIndex} 天 ${clockText(sim.time, sim.dayStart)}`;
    }
  } catch (err) {
    bootError = `自动读档失败：${err?.message || '存档不可用'}；已从第 1 天开始。`;
    console.warn('[traffic-lab] ' + bootError);
  }
}

const scene = createScene(canvas, sim);
// 悬浮面板先装好：导航与控制台都要读它的开合状态
const sheets = installSheets({ scene, isEditing: () => editor.isActive() });
const navigation = installNavigationControls({
  canvas,
  scene,
  getSimulation: () => sim,
  isNavPanelOpen: () => sheets.isNavPanelOpen(),
  openNavPanel: () => sheets.open('controls', 'nav', { focus: true }),
  closePanel: () => sheets.close('controls')
});
// 面板开合会改变导航悬浮条的形态（摘要条 / 点选提示）；面板打开时点选必须让位
sheets.onChange(() => {
  if (sheets.isOpen('controls') || sheets.isOpen('inspector')) navigation.cancelPicking();
  navigation.refresh();
});
let hud;
let editState = null;

// 个体观察面板完全由选中状态驱动：换人、被 Esc / 别的面板收起后重选，都会重新展开。
function syncInspectorSheet() {
  if (sim.selectedPerson) sheets.open('inspector');
  else sheets.close('inspector');
}

function bindSimulation() {
  const inspector = createInspector(sim, scene);
  hud = createHud(sim, inspector);
  sim.onSelectionChange = () => {
    if (scene.isFollowing()) scene.setFollow(sim.selectedPerson);
    inspector.update();
    syncInspectorSheet();
  };
  sim.onDayChange = () => hud.update(true);
  sim.onReset = () => {
    navigation.resetSelection();
    scene.resize();
    hud.update(true);
    syncInspectorSheet();
  };
  // 换实例（应用路网 / 读档）后按新实例的选中状态同步一次
  syncInspectorSheet();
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

// 取出存档并做基本校验；没有存档返回 null，其余情况抛出简短原因（由调用方加前缀）。
function readSave() {
  let raw;
  try {
    raw = window.localStorage.getItem(SAVE_KEY);
  } catch {
    throw new Error('浏览器存储不可用');
  }
  if (raw === null) return null;

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('存档已损坏');
  }
  if (data?.version !== SAVE_VERSION) throw new Error('存档版本不兼容');
  if (!data.snapshot || !data.definition) throw new Error('缺少存档数据');
  return data;
}

function createSimulationFromSave(data) {
  return createSimulation({ network: buildEditedNetwork(data.definition), snapshot: data.snapshot });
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
  let data;
  try {
    data = readSave();
  } catch (err) {
    throw new Error(`读档失败：${err?.message || '存档不可用'}。`);
  }
  if (data === null) throw new Error('暂无存档，请先存档。');

  let next;
  try {
    next = createSimulationFromSave(data);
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
    sheets.closeAll();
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
const controls = installControls({
  getSimulation: () => sim, scene, editor, navigation, sheets, saveGame, loadGame, bootStatus, bootError
});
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
// 续档时不能 reset：存档里的时刻、在途车辆、暂停与速度设置都要原样保留。
if (restored) hud.update(true);
else sim.reset();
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
