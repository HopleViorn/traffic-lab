import { POPULATION } from './constants.js';

function randNode(columns, random) {
  const column = columns[Math.floor(random() * columns.length)];
  return column[Math.floor(random() * column.length)];
}

export function createPeople(net, random = Math.random, dayStart = 0) {
  const { nodes, homeColumns, workColumns } = net;
  const people = [];
  const distance = (a, b) => Math.hypot(nodes[a].x - nodes[b].x, nodes[a].y - nodes[b].y);
  const peakOffset = (fraction, width) => width * (fraction < 0.5
    ? Math.sqrt(fraction / 2)
    : 1 - Math.sqrt((1 - fraction) / 2));

  for (let i = 0; i < POPULATION; i++) {
    const home = randNode(homeColumns, random);
    let work = randNode(workColumns, random);
    // 就业选择偏向附近的中心，但保留跨区通勤以及较远的目的地。
    if (workColumns.length > 1 && random() < 0.7) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const nearby = randNode(workColumns, random);
        if (distance(home, nearby) < distance(home, work)) work = nearby;
      }
    }
    const morningDepart = dayStart + 6 + peakOffset(i / POPULATION, 172) + random() * 6;
    const eveningBase = dayStart + 420 + peakOffset(random(), 128) + random() * 8;
    people.push({
      id: i + 1,
      home,
      work,
      mode: null,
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
      nextDepartureTry: 0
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
