import { POPULATION, CAR_SHARE } from './constants.js';

function randNode(columns, random) {
  const column = columns[Math.floor(random() * columns.length)];
  return column[Math.floor(random() * column.length)];
}

function shuffle(arr, random) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function createPeople(net, random = Math.random, dayStart = 0) {
  const { nodes, homeColumns, workColumns } = net;
  const people = [];
  const modes = [];
  const carCount = Math.round(POPULATION * CAR_SHARE);
  for (let i = 0; i < POPULATION; i++) modes.push(i < carCount ? 'car' : 'metro');
  shuffle(modes, random);

  for (let i = 0; i < POPULATION; i++) {
    const home = randNode(homeColumns, random);
    const work = randNode(workColumns, random);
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
      metroPlan: null,
      metroRideIndex: 0,
      metroReadyAt: 0,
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
  const trains = [];
  for (const line of net.metro.lines) {
    for (let i = 0; i < line.trainCount; i++) {
      const pos = line.length * i / line.trainCount;
      const dir = i < Math.ceil(line.trainCount / 2) ? 1 : -1;
      trains.push({
        id: trains.length + 1,
        lineId: line.id,
        pos,
        dir,
        state: 'moving',
        dwell: 0,
        load: [],
        nextStation: nextStationAhead(line.stationPositions, pos, dir)
      });
    }
  }
  return trains;
}
