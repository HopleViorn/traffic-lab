import { POPULATION } from '../simulation/constants.js';
import { clockText } from './format.js';

export function createHud(sim, inspector) {
  const $ = (id) => document.getElementById(id);
  let lastHud = 0;

  function update(force = false) {
    const now = performance.now();
    if (!force && now - lastHud < 200) return;
    lastHud = now;

    let onboard = 0;
    for (const t of sim.trains) onboard += t.load.length;

    const counts = sim.counts;

    $('statPopulation').textContent = POPULATION;
    $('statClock').textContent = clockText(sim.time, sim.dayStart);
    $('statCars').textContent = sim.cars.length;
    $('statMetro').textContent = onboard;
    $('statDone').textContent = counts.eveningDone;
    $('statMorning').textContent = `${counts.morningDone}/${POPULATION}`;
    $('statEvening').textContent = `${counts.eveningDone}/${POPULATION}`;
    $('dayLabel').textContent = `第 ${sim.dayIndex} 天`;

    for (let i = 0; i < 4; i++) {
      const value = (sim.trains[i] ? sim.trains[i].load.length : 0) + '/10';
      const el = $('train' + (i + 1));
      if (el) el.textContent = value;
      const strip = $('strip' + (i + 1));
      if (strip) strip.textContent = value;
    }

    inspector.update();
  }

  return { update };
}
