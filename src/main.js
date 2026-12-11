import { normalizePopulation } from './simulation/constants.js';
import { createDefaultNetworkDefinition, createNetwork } from './simulation/network.js';
import { buildEditedNetwork } from './simulation/network-editor.js';
import { createSimulationSession } from './simulation/session.js';
import { clockText } from './ui/format.js';
import { createScene } from './render/scene.js';
import { createInspector } from './ui/inspector.js';
import { createHud } from './ui/hud.js';
import { installControls, installSheets } from './ui/controls.js';
import { installEditorControls } from './ui/editor-controls.js';
import { installNavigationControls } from './ui/navigation-controls.js';
import { installDebugApi } from './debug.js';

// 信号化会改变路口几何；旧版在途车辆坐标不能直接用于新版路口。
const SAVE_DB = 'traffic-lab:signal-city';
const SAVE_STORE = 'saves';
const LEGACY_SAVE_KEYS = ['traffic-lab:save:city', 'traffic-lab:save:real-scale', 'traffic-lab:save'];
const SAVE_VERSION = 5;
const query = new URLSearchParams(window.location.search);
const backend = query.get('backend') === 'local' || location.protocol === 'file:' || document.querySelector('meta[name="traffic-lab-standalone"]')
  ? 'local' : 'worker';
const initialPopulation = normalizePopulation(query.get('population')) ?? undefined;
const seedInput = query.get('seed');
const seed = seedInput !== null && /^\d+$/.test(seedInput) && Number(seedInput) <= 0xffffffff ? Number(seedInput) : undefined;
const playback = { status: () => sim.status() };

const canvas = document.getElementById('canvas');
const errorBox = document.getElementById('error');

function showError(error) {
  errorBox.style.display = 'block';
  errorBox.textContent = 'JS 错误: ' + (error?.message || error);
}
window.addEventListener('error', e => showError(e.error || e.message));
window.addEventListener('unhandledrejection', e => showError(e.reason));

let definition = createDefaultNetworkDefinition();
let sim;

function createSession(nextDefinition, net, options = {}) {
  return createSimulationSession({ definition: nextDefinition, net, backend, onError: showError, ...options });
}

// 先读档再建渲染与 UI：命中就用存档的路网 + 进度做实例，上下游模块直接拿到续档后的状态；
// 没存档或存档不可用时保持默认场景，失败原因留给存档面板显示。
let bootStatus = '';
let bootError = '';
if (!query.has('fresh')) {
  try {
    const data = await readSave();
    if (data) {
      sim = await createSimulationFromSave(data);
      definition = data.definition;
      bootStatus = `已自动读档 · 第 ${sim.dayIndex} 天 ${clockText(sim.time, sim.dayStart)}`;
    }
  } catch (err) {
    bootError = `自动读档失败：${err?.message || '存档不可用'}；已从第 1 天开始。`;
    console.warn('[traffic-lab] ' + bootError);
  }
}
if (!sim) sim = await createSession(definition, createNetwork(definition), { population: initialPopulation, seed });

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
    controls.syncSimulation();
  };
  // 换实例（应用路网 / 读档）后按新实例的选中状态同步一次
  syncInspectorSheet();
}

function replaceSimulation(nextDefinition, next) {
  sim.dispose();
  definition = nextDefinition;
  sim = next;
  scene.setSimulation(next);
  navigation.resetSelection();
  bindSimulation();
}

// 人口上限的快照超过 localStorage 配额，用 IndexedDB 保存结构化数据。
async function saveTransaction(mode, operation) {
  const db = await new Promise((resolve, reject) => {
    const request = window.indexedDB.open(SAVE_DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(SAVE_STORE);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('存档数据库被其他标签页占用'));
    request.onsuccess = () => resolve(request.result);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(SAVE_STORE, mode);
      const request = operation(tx.objectStore(SAVE_STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = tx.onerror = () => reject(tx.error ?? request.error);
    });
  } finally {
    db.close();
  }
}

async function readSave() {
  let data;
  try {
    data = await saveTransaction('readonly', store => store.get('current'));
  } catch {
    throw new Error('浏览器存储不可用');
  }
  if (data === undefined) {
    let hasLegacy = false;
    try {
      hasLegacy = LEGACY_SAVE_KEYS.some(key => window.localStorage.getItem(key) !== null);
    } catch {
      // 禁用旧存储不影响使用 IndexedDB。
    }
    if (hasLegacy) throw new Error('旧版路口与新版信号控制不兼容，旧存档未读取且已保留');
    return null;
  }
  if (data?.version !== SAVE_VERSION) throw new Error('存档版本不兼容');
  if (!data.snapshot || !data.definition) throw new Error('缺少存档数据');
  return data;
}

function createSimulationFromSave(data, allPaths = false) {
  return createSession(data.definition, buildEditedNetwork(data.definition), { snapshot: data.snapshot, allPaths });
}

async function saveGame() {
  if (editor.isActive()) throw new Error('请先关闭路网编辑器。');
  const savedDefinition = definition;
  const snapshot = await sim.createSnapshot();
  const data = { version: SAVE_VERSION, definition: savedDefinition, snapshot };
  try {
    await saveTransaction('readwrite', store => store.put(data, 'current'));
  } catch {
    throw new Error('存档失败：浏览器存储不可用或空间不足。');
  }
  return `已存档 · 第 ${snapshot.dayIndex} 天 ${clockText(snapshot.simTime, snapshot.dayStart)}`;
}

async function loadGame() {
  if (editor.isActive()) throw new Error('请先关闭路网编辑器。');
  let data;
  try {
    data = await readSave();
  } catch (err) {
    throw new Error(`读档失败：${err?.message || '存档不可用'}。`);
  }
  if (data === null) throw new Error('暂无存档，请先存档。');
  if (editor.isActive()) throw new Error('请先关闭路网编辑器。');

  const current = sim;
  let next;
  try {
    next = await createSimulationFromSave(data, scene.getPathMode() === 'all');
  } catch {
    throw new Error('读档失败：路网或仿真状态无效。');
  }
  if (editor.isActive() || sim !== current) {
    next.dispose();
    throw new Error('当前场景已变更，请重新读档。');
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
  async onApply(draft, network) {
    // 先完整初始化新实例；构建或初始化失败时不触碰活跃实例。
    const next = await createSession(draft, network, { population: sim.population, speed: sim.speed,
      paused: true, allPaths: scene.getPathMode() === 'all' });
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
  getSimulation: () => sim, scene, editor, navigation, sheets, saveGame, loadGame, playback,
  bootStatus, bootError
});
const debugSim = new Proxy({}, { get: (_target, key) => sim[key] });
installDebugApi({ sim: debugSim, scene, isEditing: editor.isActive, hud: { update: (...args) => hud.update(...args) } });

document.getElementById('personDetail').open = window.innerWidth >= 820;

bindSimulation();
hud.update(true);
scene.resize();

let lastFrame = performance.now();

// 切后台 / 切回前台都清空回放积压并重设帧基准，不补跑离线时间。
document.addEventListener('visibilitychange', () => {
  const current = sim;
  void current.resetClock().catch(error => { if (sim === current) showError(error); });
  lastFrame = performance.now();
});

function frame(now) {
  scene.resizeIfNeeded();

  // rAF 的时间戳可能早于初始化时取的 performance.now()，dt 不能为负
  const elapsed = Math.max(0, (now - lastFrame) / 1000);
  lastFrame = now;

  if (!sim.paused && !document.hidden) sim.advance(elapsed);
  scene.updateView(Math.min(0.05, elapsed));
  navigation.update();
  scene.draw();
  hud.update();
  controls.sync();

  requestAnimationFrame(frame);
}

requestAnimationFrame(frame);
