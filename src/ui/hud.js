import { POPULATION, METRO_CAPACITY } from '../simulation/constants.js';
import { clockText } from './format.js';

export function createHud(sim, inspector) {
  const $ = (id) => document.getElementById(id);
  let lastHud = 0;
  let trainRoster = null;
  let trainLoads = [];

  function updateTrains() {
    const roster = sim.trains.map(t => t.id).join(',');
    if (roster !== trainRoster) {
      trainRoster = roster;
      const section = $('trainSection');
      const strip = $('trainStrip');
      section.querySelectorAll('.train-row').forEach(row => row.remove());
      strip.replaceChildren();
      const lineCounts = new Map();
      trainLoads = sim.trains.map((train, i) => {
        const line = sim.net.metro.lineById.get(train.lineId);
        const count = (lineCounts.get(line.id) || 0) + 1;
        lineCounts.set(line.id, count);
        function add(parent, rowClass, id) {
          const row = document.createElement(rowClass === 'train-row' ? 'div' : 'span');
          row.className = rowClass;
          const label = document.createElement('span');
          label.textContent = `${line.name}-${count}`;
          label.style.color = line.color;
          const value = document.createElement('b');
          value.id = id + (i + 1);
          row.append(label, value);
          parent.append(row);
          return value;
        }
        return [add(section, 'train-row', 'train'), add(strip, 'train-chip', 'strip')];
      });
      if (!trainLoads.length) {
        for (const [parent, rowClass] of [[section, 'train-row'], [strip, 'train-chip']]) {
          const row = document.createElement('span');
          row.className = rowClass;
          row.textContent = '无地铁列车';
          parent.append(row);
        }
      }
    }
    sim.trains.forEach((train, i) => {
      const text = `${train.load.length}/${METRO_CAPACITY}`;
      for (const el of trainLoads[i]) if (el.textContent !== text) el.textContent = text;
    });
  }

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

    updateTrains();

    inspector.update();
  }

  return { update };
}
