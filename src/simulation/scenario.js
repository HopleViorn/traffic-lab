import { POPULATION, CAR_SHARE, NUM_TRAINS } from './constants.js';

function randNode(nodeId, random, gxMin, gxMax, gyMin, gyMax) {
  const gx = gxMin + Math.floor(random() * (gxMax - gxMin + 1));
  const gy = gyMin + Math.floor(random() * (gyMax - gyMin + 1));
  return nodeId(gx, gy);
}

function shuffle(arr, random) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function createPeople(net, random = Math.random, dayStart = 0) {
  const { nodes, nodeId } = net;
  const people = [];
  const modes = [];
  const carCount = Math.round(POPULATION * CAR_SHARE);
  for (let i = 0; i < POPULATION; i++) modes.push(i < carCount ? 'car' : 'metro');
  shuffle(modes, random);

  for (let i = 0; i < POPULATION; i++) {
    const home = randNode(nodeId, random, 0, 1, 1, 4);
    const work = randNode(nodeId, random, 3, 4, 1, 4);
    const morningDepart = dayStart + 6 + (i / POPULATION) * 70 + random() * 6;
    const eveningBase = dayStart + 280 + (i / POPULATION) * 60 + random() * 8;
    people.push({
      id: i + 1,
      home,
      work,
      mode: modes[i],
      phase: 'morning',
      leg: 'morning',
      origin: home,
      destination: work,
      morningDepart,
      eveningBase,
      returnAt: eveningBase,
      state: 'home',
      x: nodes[home].x,
      y: nodes[home].y,
      walk: null,
      carId: null,
      originStation: null,
      destStation: null,
      trainId: null,
      departTime: null,
      arrivedTime: null,
      morningArrived: null,
      eveningArrived: null,
      waitStart: null,
      waited: 0,
      nextCarTry: 0
    });
  }
  return people;
}

function nextStationAhead(stationPositions, pos, dir) {
  if (dir > 0) {
    for (let i = 0; i < stationPositions.length; i++) {
      if (stationPositions[i] > pos + 0.1) return i;
    }
    return stationPositions.length - 1;
  }
  for (let i = stationPositions.length - 1; i >= 0; i--) {
    if (stationPositions[i] < pos - 0.1) return i;
  }
  return 0;
}

export function createTrains(net) {
  const { stationPositions } = net;
  const trains = [];
  const starts = [0, 200, 400, 600];
  for (let i = 0; i < NUM_TRAINS; i++) {
    const pos = starts[i % starts.length];
    const dir = i < 2 ? 1 : -1;
    trains.push({
      id: i + 1,
      pos,
      dir,
      state: 'moving',
      dwell: 0,
      load: [],
      nextStation: nextStationAhead(stationPositions, pos, dir)
    });
  }
  return trains;
}
