import { M_PER_PX, WALK_SPEED, METRO_SPEED } from '../simulation/constants.js';
import { METRO_TRANSFER_TIME } from '../simulation/metro.js';
import { carPoint } from './agents.js';

// 驾车沿车道和路口连接线，地铁沿步行接驳、各线路折线和换乘站。
// 折线一律按“当前位置 → 目的地”的方向给出，方便做导航式的流动虚线。
export function createPathLayer(sim) {
  const net = sim.net;
  const { nodes, edges, edgeMap, metro } = net;
  const key = net.key;

  const walkCache = new Map();   // "from>to" → 偏移后的人行道折线
  const planCache = new Map();   // person.id → { sig, leg } 出发前的计划路线

  const pointOf = (i) => ({ x: nodes[i].x, y: nodes[i].y });

  function plannedWalk(from, to) {
    const k = from + '>' + to;
    let pts = walkCache.get(k);
    if (!pts) {
      const path = sim.router.findWalkPath(from, to, { requireRoads: true });
      pts = path ? sim.router.offsetWalkPath(path) : [];
      walkCache.set(k, pts);
    }
    return pts;
  }

  // 去重：连续两个点重合会让虚线相位看起来一顿
  function push(pts, p) {
    const last = pts[pts.length - 1];
    if (last && Math.abs(last.x - p.x) < 0.01 && Math.abs(last.y - p.y) < 0.01) return;
    pts.push(p);
  }

  function pushWalkRemaining(pts, walk, x, y) {
    push(pts, { x, y });
    let d = walk.dist / M_PER_PX;
    for (let i = 0; i < walk.segs.length; i++) {
      const seg = walk.segs[i] / M_PER_PX;
      if (d >= seg) { d -= seg; continue; }
      for (let j = i + 1; j < walk.pts.length; j++) push(pts, walk.pts[j]);
      return;
    }
  }

  function pushLaneFrom(pts, edge, sMeters) {
    const p = net.lanePointAt(edge, Math.max(0, sMeters));
    push(pts, { x: p.x, y: p.y });
    push(pts, { x: edge.ex, y: edge.ey });
  }

  function pushConnector(pts, conn, fromMeters = 0) {
    const first = conn.pts[0];
    const last = conn.pts[conn.pts.length - 1];
    const chord = Math.hypot(last.x - first.x, last.y - first.y);

    // 直行连接线几乎就是一条直线，两端足够
    if (Math.abs(conn.totalPx - chord) < 0.6) {
      if (fromMeters <= 0) push(pts, first);
      push(pts, last);
      return;
    }

    const d = fromMeters / M_PER_PX;
    let started = fromMeters <= 0;
    if (started) push(pts, first);
    for (let i = 1; i < conn.pts.length; i++) {
      if (!started) {
        if (conn.cum[i] <= d) continue;
        const seg = conn.cum[i] - conn.cum[i - 1];
        const t = seg > 1e-9 ? (d - conn.cum[i - 1]) / seg : 0;
        const a = conn.pts[i - 1];
        const b = conn.pts[i];
        push(pts, { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
        started = true;
      }
      push(pts, conn.pts[i]);
    }
  }

  function driveLeg(car) {
    const pts = [];
    const body = carPoint(net, car);
    push(pts, { x: body.x, y: body.y });

    let edge = edges[car.edge];
    let route = car.route;
    let meters = 0;
    let seconds = 0;

    if (car.cross) {
      const c = car.cross;
      const bodyD = c.d - car.length / 2;
      if (bodyD < 0) {
        push(pts, { x: edge.ex, y: edge.ey });
        pushConnector(pts, c.conn, 0);
        meters += c.conn.len;
        seconds += c.conn.len / Math.max(1, c.conn.vCap);
      } else {
        pushConnector(pts, c.conn, bodyD);
        const rest = Math.max(0, c.conn.len - bodyD);
        meters += rest;
        seconds += rest / Math.max(1, c.conn.vCap);
      }
      const s0 = Math.max(0, bodyD - c.conn.len);
      edge = edges[c.toEdgeId];
      route = route.slice(1);
      pushLaneFrom(pts, edge, s0);
      const remain = Math.max(0, edge.length - s0);
      meters += remain;
      seconds += remain / edge.speed;
    } else {
      const s0 = Math.max(0, car.s - car.length / 2);
      pushLaneFrom(pts, edge, s0);
      const remain = Math.max(0, edge.length - s0);
      meters += remain;
      seconds += remain / edge.speed;
    }

    // route[0] 始终等于当前路段的终点，所以下一段就是 route[0] → route[1]
    let guard = 0;
    while (route.length >= 2 && edge.to !== car.destination && guard++ < 64) {
      const next = edgeMap.get(key(route[0], route[1]));
      if (!next) break;
      const conn = net.getConnector(edge.id, next.id);
      pushConnector(pts, conn, 0);
      meters += conn.len;
      seconds += conn.len / Math.max(1, conn.vCap);
      push(pts, { x: next.ax, y: next.ay });
      push(pts, { x: next.ex, y: next.ey });
      meters += next.length;
      seconds += next.length / next.speed;
      edge = next;
      route = route.slice(1);
    }

    return { kind: 'drive', pts, meters, seconds };
  }

  function plannedDrive(from, to) {
    const r = sim.router.findRoute(from, to, 'congestion');
    if (!r || !r.edges.length) return null;

    const pts = [];
    let meters = 0;
    let seconds = 0;
    let edge = r.edges[0];

    push(pts, pointOf(from));
    push(pts, { x: edge.ax, y: edge.ay });
    push(pts, { x: edge.ex, y: edge.ey });
    meters += edge.length;
    seconds += edge.length / edge.speed;

    for (let i = 1; i < r.edges.length; i++) {
      const next = r.edges[i];
      const conn = net.getConnector(edge.id, next.id);
      pushConnector(pts, conn, 0);
      meters += conn.len;
      seconds += conn.len / Math.max(1, conn.vCap);
      push(pts, { x: next.ax, y: next.ay });
      push(pts, { x: next.ex, y: next.ey });
      meters += next.length;
      seconds += next.length / next.speed;
      edge = next;
    }

    return { kind: 'drive', pts, meters, seconds };
  }

  function walkLeg(pts) {
    let px = 0;
    for (let i = 1; i < pts.length; i++) {
      px += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    }
    const meters = px * M_PER_PX;
    return { kind: 'walk', pts, meters, seconds: meters / WALK_SPEED };
  }

  function stationPoint(id) {
    const { x, y } = metro.stationById.get(id);
    return { x, y };
  }

  function metroLeg(ride, train, transferAt, transferSeconds) {
    const { lineId, from, to } = ride;
    const line = metro.lineById.get(lineId);
    const fromIndex = line.stopIndex.get(from);
    const toIndex = line.stopIndex.get(to);
    const positions = line.stationPositions;
    const dir = Math.sign(toIndex - fromIndex);
    const start = train ? train.pos : positions[fromIndex];
    const end = positions[toIndex];
    const pts = [];
    if (train) {
      const { x, y } = metro.pointAt(lineId, start);
      push(pts, { x, y });
    } else {
      push(pts, stationPoint(from));
    }
    for (let i = fromIndex + dir; dir * (toIndex - i) > 0; i += dir) {
      if (dir * (positions[i] - start) > 0) push(pts, stationPoint(line.stationIds[i]));
    }
    push(pts, stationPoint(to));
    const meters = Math.max(0, dir * (end - start));
    const seconds = meters / METRO_SPEED + transferSeconds;
    return { kind: 'metro', lineId, from, to, transferAt, color: line.color, pts, meters, seconds };
  }

  // 计划路线（人还没出门）每 5 秒仿真时间重算一次，跟上实时拥堵
  function planFor(p, make) {
    const sig = `${p.state}|${sim.dayIndex}|${Math.floor(sim.time / 5)}`;
    let entry = planCache.get(p.id);
    if (!entry || entry.sig !== sig) {
      entry = { sig, leg: make() };
      planCache.set(p.id, entry);
    }
    return entry.leg;
  }

  function isActive(p) {
    return p.state === 'driving'
      || p.state === 'walking_to_station'
      || p.state === 'walking_to_dest'
      || p.state === 'waiting'
      || p.state === 'on_train';
  }

  function build(p) {
    const legs = [];
    const idle = p.state === 'home' || p.state === 'at_work';
    const from = p.state === 'home' ? p.home : p.state === 'at_work' ? p.work : p.origin;
    const to = p.state === 'home' ? p.work : p.state === 'at_work' ? p.home : p.destination;
    if (from == null || to == null || p.state === 'done') return legs;

    if (p.mode === 'car') {
      if (p.state === 'driving') {
        const car = sim.cars.find(c => c.id === p.carId);
        if (car) legs.push(driveLeg(car));
      } else if (idle) {
        const leg = planFor(p, () => plannedDrive(from, to));
        if (leg) legs.push(leg);
      }
      return legs;
    }

    const plan = idle ? sim.metroPlanner.plan(from, to) : p.metroPlan;
    if (!plan) return legs;

    if (p.state === 'walking_to_dest' || !plan.rides.length) {
      if (idle) {
        legs.push(walkLeg(plannedWalk(plan.accessFrom, plan.accessTo)));
      } else if (p.walk) {
        const pts = [];
        pushWalkRemaining(pts, p.walk, p.x, p.y);
        legs.push(walkLeg(pts));
      }
      return legs;
    }

    const rides = plan.rides;
    if (p.state === 'walking_to_station' && p.walk) {
      const pts = [];
      pushWalkRemaining(pts, p.walk, p.x, p.y);
      legs.push(walkLeg(pts));
    } else if (idle) {
      const pts = [...plannedWalk(plan.accessFrom, plan.accessTo)];
      push(pts, stationPoint(rides[0].from));
      legs.push(walkLeg(pts));
    }

    const nextRide = idle ? 0 : p.metroRideIndex;
    const train = p.state === 'on_train' && sim.trains.find(t => t.id === p.trainId);
    for (let i = nextRide; i < rides.length; i++) {
      const ride = rides[i];
      const transferAt = i > 0 && (i > nextRide || p.state === 'waiting') ? ride.from : null;
      const transferSeconds = transferAt == null ? 0 : (i === nextRide
        ? Math.max(0, p.metroReadyAt - sim.time) : METRO_TRANSFER_TIME);
      legs.push(metroLeg(ride, i === nextRide ? train : null, transferAt, transferSeconds));
    }

    const pts = [stationPoint(rides.at(-1).to)];
    for (const pt of plannedWalk(plan.egressFrom, plan.egressTo)) push(pts, pt);
    legs.push(walkLeg(pts));

    return legs;
  }

  function summarize(legs) {
    let meters = 0;
    let seconds = 0;
    let transfers = 0;
    for (const l of legs) {
      meters += l.meters;
      seconds += l.seconds;
      if (l.transferAt != null) transfers++;
    }
    return { meters, seconds, transfers };
  }

  return { build, summarize, isActive };
}
