// agent / 车辆在世界坐标里的位置。scene、paths、controls 共用，避免三处各算一遍。

export function homeAnchor(n) {
  return { x: n.x - n.bx - 11, y: n.y - n.by - 11 };
}

export function workAnchor(n) {
  return { x: n.x + n.bx + 11, y: n.y + n.by + 11 };
}

export function personAnchor(p, nodes) {
  return p.state === 'at_work' ? workAnchor(nodes[p.work]) : homeAnchor(nodes[p.home]);
}

// 在家 / 在公司时，人散落在锚点周围的小圈上（画和点选都用它）
export function idleSpot(p, nodes) {
  const a = personAnchor(p, nodes);
  const angle = (p.id * 2.399) % (Math.PI * 2);
  const radius = 8 + (p.id % 3) * 2.5;
  return { x: a.x + Math.cos(angle) * radius, y: a.y + Math.sin(angle) * radius };
}

// 车身中心点：s 是前保险杠位置，所以往后退半个车长取点。
// 在路口内时沿连接线取点，出路口后由 toEdge 的 s=0 接上，位置天然连续。
export function carPoint(net, car) {
  const edges = net.edges;
  const half = car.length / 2;
  if (car.cross) {
    const c = car.cross;
    const bodyD = c.d - half;
    if (bodyD < 0) {
      // 车身中心还在进入段上
      const from = edges[c.fromEdgeId];
      return net.lanePointAt(from, from.length + bodyD);
    }
    if (bodyD > c.conn.len) {
      // 车身中心已经越过出口停止线
      return net.lanePointAt(edges[c.toEdgeId], bodyD - c.conn.len);
    }
    return net.connPoint(c.conn, bodyD);
  }
  return net.lanePointAt(edges[car.edge], car.s - half);
}

export function trainX(net, train) {
  const { nodes, stationNodes, lineLength } = net;
  const x0 = nodes[stationNodes[0]].x;
  const x1 = nodes[stationNodes[stationNodes.length - 1]].x;
  return x0 + (train.pos / lineLength) * (x1 - x0);
}

export function personPoint(sim, p) {
  const net = sim.net;
  if (p.state === 'driving' && p.carId) {
    const car = sim.cars.find(c => c.id === p.carId);
    if (car) return carPoint(net, car);
  }
  if (p.state === 'on_train' && p.trainId) {
    const train = sim.trains.find(t => t.id === p.trainId);
    if (train) return { x: trainX(net, train), y: net.lineY };
  }
  if (p.state === 'waiting') return net.stationPoint(p.originStation);
  if (p.state === 'at_work' || p.state === 'home' || p.state === 'done') {
    return personAnchor(p, net.nodes);
  }
  return { x: p.x, y: p.y };
}
