import { TIME_SCALE } from './simulation/constants.js';
import { createSimulation } from './simulation/simulation.js';
import { createScene } from './render/scene.js';
import { createInspector } from './ui/inspector.js';
import { createHud } from './ui/hud.js';
import { installControls } from './ui/controls.js';
import { installDebugApi } from './debug.js';

const canvas = document.getElementById('canvas');
const errorBox = document.getElementById('error');

window.addEventListener('error', (e) => {
  errorBox.style.display = 'block';
  errorBox.textContent = 'JS 错误: ' + (e.message || e.error);
});

const sim = createSimulation();
const scene = createScene(canvas, sim);
const inspector = createInspector(sim, scene);
const hud = createHud(sim, inspector);

const controls = installControls({ sim, scene, hud });
installDebugApi({ sim, scene, hud });

sim.onSelectionChange = () => {
  // 跟随模式下换人，镜头跟着换
  if (scene.isFollowing()) scene.setFollow(sim.selectedPerson);
  inspector.update();
};
sim.onDayChange = () => hud.update(true);
sim.onReset = () => {
  scene.resize();
  hud.update(true);
};

document.getElementById('personDetail').open = window.innerWidth >= 820;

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
  scene.draw();
  hud.update();
  controls.sync();

  requestAnimationFrame(frame);
}

requestAnimationFrame(frame);
