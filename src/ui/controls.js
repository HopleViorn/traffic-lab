export function installControls({ sim, scene, hud }) {
  const canvas = document.getElementById('canvas');
  const $ = (id) => document.getElementById(id);

  canvas.addEventListener('pointerdown', (ev) => {
    const view = scene.getView();
    const rect = canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;
    const wx = (sx - view.ox) / view.scale;
    const wy = (sy - view.oy) / view.scale;

    let best = null;
    let bestD = 18;

    for (const car of sim.cars) {
      const pos = scene.carPos(car);
      const d = Math.hypot(pos.x - wx, pos.y - wy);
      if (d < bestD) {
        bestD = d;
        best = sim.people[car.personId - 1];
      }
    }

    for (const p of sim.people) {
      if (p.state === 'driving' || p.state === 'on_train' || p.state === 'waiting') continue;
      let x = p.x;
      let y = p.y;
      if (p.state === 'home' || p.state === 'done' || p.state === 'at_work') {
        const a = scene.personAnchor(p);
        const angle = (p.id * 2.399) % (Math.PI * 2);
        const radius = 8 + (p.id % 3) * 2.5;
        x = a.x + Math.cos(angle) * radius;
        y = a.y + Math.sin(angle) * radius;
      }
      const d = Math.hypot(x - wx, y - wy);
      if (d < bestD) {
        bestD = d;
        best = p;
      }
    }

    sim.selectPerson(best);
  });

  $('pauseBtn').addEventListener('click', () => {
    sim.paused = !sim.paused;
    $('pauseBtn').textContent = sim.paused ? '继续' : '暂停';
    $('pauseBtn').classList.toggle('primary', !sim.paused);
  });

  $('resetBtn').addEventListener('click', () => {
    sim.reset();
    $('pauseBtn').textContent = '暂停';
    $('pauseBtn').classList.add('primary');
    hud.update(true);
  });

  $('lookBtn').addEventListener('click', () => {
    const people = sim.people;
    if (!people.length) return;
    const active = people.filter(p => p.state !== 'home' && p.state !== 'done');
    const pool = active.length ? active : people;
    const current = sim.selectedPerson ? pool.indexOf(sim.selectedPerson) : -1;
    const next = current >= 0
      ? pool[(current + 1) % pool.length]
      : pool[Math.floor(Math.random() * pool.length)];
    sim.selectPerson(next);
  });

  $('speedBtn').addEventListener('click', () => {
    sim.speed = sim.speed === 1 ? 2 : sim.speed === 2 ? 3 : 1;
    $('speedBtn').textContent = sim.speed + '×';
    $('speedBtn').classList.toggle('primary', sim.speed > 1);
    $('speedBtn').title = `当前 ${sim.speed}×，点击切换 1× / 2× / 3×`;
  });

  $('closeInspector').addEventListener('click', () => {
    sim.selectPerson(null);
  });

  window.addEventListener('resize', scene.resize);
}
