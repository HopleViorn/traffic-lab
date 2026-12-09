import { DAY_LENGTH } from '../simulation/constants.js';
import { clamp } from '../simulation/utils.js';

export function timeOfDay(simTime, dayStart) {
  return ((simTime - dayStart) / DAY_LENGTH + 0.25) % 1;
}

export function daylightAmount(simTime, dayStart) {
  const sun = Math.sin((timeOfDay(simTime, dayStart) - 0.25) * Math.PI * 2);
  return clamp((sun + 0.2) / 1.15, 0, 1);
}

export function isNight(simTime, dayStart) {
  return daylightAmount(simTime, dayStart) < 0.36;
}

export function clockText(simTime, dayStart) {
  const total = Math.floor(timeOfDay(simTime, dayStart) * 24 * 60) % 1440;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

export function clockAt(absolute, dayStart) {
  const phase = ((absolute - dayStart) / DAY_LENGTH + 0.25) % 1;
  const total = Math.floor(phase * 24 * 60) % 1440;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

export function fmtDistance(m) {
  return m >= 1000 ? (m / 1000).toFixed(1) + ' km' : Math.round(m) + ' m';
}

export function stateLabel(p) {
  switch (p.state) {
    case 'home': return p.phase === 'morning' ? '在家（早高峰前）' : '在家';
    case 'at_work': return '在公司（等返程）';
    case 'walking_to_station': return '步行到站';
    case 'waiting': return p.metroRideIndex > 0 ? '换乘候车' : '站台候车';
    case 'on_train': return '地铁车上';
    case 'walking_to_dest': return '步行到目的地';
    case 'driving': return '驾车通勤';
    case 'done': return '已回家（往返完成）';
    default: return p.state;
  }
}
