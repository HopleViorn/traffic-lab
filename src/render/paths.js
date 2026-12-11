import { M_PER_PX, WALK_SPEED } from '../simulation/constants.js';
import { metroRideSeconds, METRO_TRANSFER_TIME } from '../simulation/metro.js';
import { exitLaneFor } from '../simulation/utils.js';
import { carPoint } from './agents.js';

// 驾车沿车道和路口连接线，地铁沿步行接驳、各线路折线和换乘站。
// 折线一律按“当前位置 → 目的地”的方向给出，方便做导航式的流动虚线。
export function createPathLayer(sim) {
  const net = sim.net;
  const { edges, edgeMap, metro } = net;
  const key = net.key;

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

  // 路段上从 sMeters 到停止线：两端都落在指定车道的中心线上，
  // 导航线才会跟着车真正走的那条车道，而不是永远贴内侧。
  // 有曲率的路段沿车道采样，折线才会贴着弯道；直线段仍只取两端。
  function edgeHasCurve(edge) {
    return Boolean(edge.curve || net.roadCurves?.has(edge.roadId));
  }

  function pushLaneFrom(pts, edge, sMeters, lane = 0) {
    const start = Math.max(0, sMeters);
    if (!edgeHasCurve(edge)) {
      const p = net.lanePointAt(edge, start, lane);
      push(pts, { x: p.x, y: p.y });
      const end = net.lanePointAt(edge, edge.length, lane);
      push(pts, { x: end.x, y: end.y });
      return;
    }
    const spanPx = Math.max(0, (edge.length - start) / M_PER_PX);
    const count = Math.max(1, Math.ceil(spanPx / 6));
    for (let i = 0; i <= count; i++) {
      const s = start + (edge.length - start) * (i / count);
      const p = net.lanePointAt(edge, s, lane);
      push(pts, { x: p.x, y: p.y });
    }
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

  // 车道号夹到路段实际车道数内：老路段只有一条车道时永远落在 lane 0。
  function clampLane(edge, lane) {
    const count = Math.max(1, edge.lanes || 1);
    return Math.max(0, Math.min(count - 1, lane | 0));
  }

  function driveLeg(car) {
    const pts = [];
    const body = carPoint(net, car);
    push(pts, { x: body.x, y: body.y });

    let edge = edges[car.edge];
    let route = car.route;
    // 换道中的车剩下那段路走的是目标车道，导航线跟着它走
    let lane = clampLane(edge, car.laneChange ? car.laneChange.to : (car.lane ?? 0));
    let meters = 0;

    if (car.cross) {
      const c = car.cross;
      const bodyD = c.d - car.length / 2;
      if (bodyD < 0) {
        // 车身中心还在进入段上：先沿进入车道走到停止线，再走整条连接线
        const stop = net.lanePointAt(edge, edge.length, c.fromLane ?? lane);
        push(pts, { x: stop.x, y: stop.y });
        pushConnector(pts, c.conn, 0);
        meters += c.conn.len;
      } else {
        pushConnector(pts, c.conn, bodyD);
        const rest = Math.max(0, c.conn.len - bodyD);
        meters += rest;
      }
      const s0 = Math.max(0, bodyD - c.conn.len);
      edge = edges[c.toEdgeId];
      lane = clampLane(edge, c.toLane ?? 0);
      route = route.slice(1);
      pushLaneFrom(pts, edge, s0, lane);
      const remain = Math.max(0, edge.length - s0);
      meters += remain;
    } else {
      const s0 = Math.max(0, car.s - car.length / 2);
      pushLaneFrom(pts, edge, s0, lane);
      const remain = Math.max(0, edge.length - s0);
      meters += remain;
    }

    // route[0] 始终等于当前路段的终点，所以下一段就是 route[0] → route[1]
    let guard = 0;
    let first = true;
    while (route.length >= 2 && edge.to !== car.destination && guard++ < 64) {
      const next = edgeMap.get(key(route[0], route[1]));
      if (!next) break;
      // 第一跳优先用仿真已经选好的出口车道 / 连接线；换道中时 nextConn 还按源车道算，
      // 换道完成后才会重算，所以这里按目标车道自己取一条。
      const planned = first && !car.cross && !car.laneChange
        && car.nextEdgeId === next.id && Number.isInteger(car.nextLane);
      const nextLane = planned ? clampLane(next, car.nextLane) : exitLaneFor(edge, next, lane, net.nodes[edge.to]);
      const conn = planned && car.nextConn
        && car.nextConn.fromId === edge.id && car.nextConn.toId === next.id
        ? car.nextConn
        : net.getConnector(edge.id, next.id, lane, nextLane);
      pushConnector(pts, conn, 0);
      meters += conn.len;
      pushLaneFrom(pts, next, 0, nextLane);
      meters += next.length;
      edge = next;
      lane = nextLane;
      route = route.slice(1);
      first = false;
    }

    const seconds = sim.estimateDriveRemaining(car);
    return { kind: 'drive', pts, meters, seconds };
  }

  function walkLeg(pts, displayPts = pts) {
    let px = 0;
    for (let i = 1; i < pts.length; i++) {
      px += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    }
    const meters = px * M_PER_PX;
    return { kind: 'walk', pts: displayPts, meters, seconds: meters / WALK_SPEED };
  }

  function stationPoint(id) {
    const { x, y } = metro.stationById.get(id);
    return { x, y };
  }

  // 仿真从街角进出站；导航在已选出入口补上到站厅的连接，不改变地面步行进度。
  function connectStation(pts, stationId, exit, entering) {
    const endpoint = entering ? pts.at(-1) : pts[0];
    if (stationId == null || !exit || !endpoint || Math.hypot(endpoint.x - exit.x, endpoint.y - exit.y) >= 0.01) return;
    const anchor = stationPoint(stationId);
    if (entering) push(pts, anchor);
    else if (Math.hypot(anchor.x - endpoint.x, anchor.y - endpoint.y) >= 0.01) pts.unshift(anchor);
  }

  // 环线单方向循环：从第一个出现的 from 站出发，沿环形前方依次经过各站（含闭合段）到 to。
  function metroLoopLeg(line, ride, train, transferAt, transferSeconds) {
    const { lineId, from, to } = ride;
    const u = line.uniqueStops;
    const positions = line.stationPositions;
    const fromIndex = ((line.stopIndices?.get(from)?.[0] ?? line.stopIndex.get(from) ?? 0) % u + u) % u;
    const toIndex = ((line.stopIndex.get(to) ?? 0) % u + u) % u;
    // to 取 from 之后的首次出现；同站兜底整圈，避免画成零长度。
    const advance = ((toIndex - fromIndex + u) % u) || u;
    const endIndex = fromIndex + advance;
    const start = positions[fromIndex];
    const startPos = train && train.pos < start ? train.pos + line.length : train?.pos ?? start;
    const endPos = positions[toIndex] + (endIndex >= u ? line.length : 0);
    const pts = [];
    const pushAt = pos => {
      const { x, y } = metro.pointAt(lineId, pos % line.length);
      push(pts, { x, y });
    };
    if (train) pushAt(startPos);
    else push(pts, stationPoint(from));

    let previous = startPos;
    for (let occ = fromIndex + 1; occ <= endIndex; occ++) {
      const stop = positions[occ % u] + (occ >= u ? line.length : 0);
      if (stop <= startPos + 1e-9) continue;   // 列车已越过的站不再回头补画
      const segment = line.segments[(occ - 1) % u];
      const count = segment?.control ? Math.max(1, Math.ceil((stop - previous) / (6 * M_PER_PX))) : 1;
      for (let j = 1; j < count; j++) pushAt(previous + (stop - previous) * (j / count));
      push(pts, stationPoint(line.stationIds[occ % u]));
      previous = stop;
    }

    const meters = Math.max(0, endPos - startPos);
    const seconds = metroRideSeconds(line, from, to, train) + transferSeconds;
    return { kind: 'metro', lineId, from, to, transferAt, color: line.color, pts, meters, seconds };
  }

  function metroLeg(ride, train, transferAt, transferSeconds) {
    const { lineId, from, to } = ride;
    const line = metro.lineById.get(lineId);
    if (line.loop) return metroLoopLeg(line, ride, train, transferAt, transferSeconds);
    const fromIndex = line.stopIndex.get(from);
    const toIndex = line.stopIndex.get(to);
    const positions = line.stationPositions;
    const dir = Math.sign(toIndex - fromIndex);
    const start = train ? train.pos : positions[fromIndex];
    const end = positions[toIndex];
    const pts = [];
    // 有控制点的线路沿轨道采样，导航折线不会把弯道拉成弦。
    const curved = Boolean(line.segments?.some(segment => segment.control));
    if (curved) {
      const pushAt = pos => {
        const { x, y } = metro.pointAt(lineId, pos);
        push(pts, { x, y });
      };
      pushAt(start);
      let previous = start;
      for (let i = fromIndex + dir; dir * (toIndex - i) >= 0; i += dir) {
        const stop = positions[i];
        if (dir * (stop - start) <= 0) continue;
        const segment = line.segments[Math.min(i, i - dir)];
        const count = segment?.control ? Math.max(1, Math.ceil(Math.abs(stop - previous) / (6 * M_PER_PX))) : 1;
        for (let j = 1; j < count; j++) pushAt(previous + (stop - previous) * (j / count));
        push(pts, stationPoint(line.stationIds[i]));
        previous = stop;
      }
    } else {
      if (train) {
        const { x, y } = metro.pointAt(lineId, start);
        push(pts, { x, y });
      } else {
        push(pts, stationPoint(from));
      }
      for (let i = fromIndex + dir; dir * (toIndex - i) > 0; i += dir) {
        if (dir * (positions[i] - start) > 0) push(pts, stationPoint(line.stationIds[i]));
      }
    }
    push(pts, stationPoint(to));
    const meters = Math.max(0, dir * (end - start));
    const seconds = metroRideSeconds(line, from, to, train) + transferSeconds;
    return { kind: 'metro', lineId, from, to, transferAt, color: line.color, pts, meters, seconds };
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
    if (!isActive(p)) return legs;

    if (p.state === 'driving') {
      const car = sim.cars.find(c => c.id === p.carId);
      if (car) legs.push(driveLeg(car));
      return legs;
    }

    const plan = p.metroPlan;
    if (!plan) return legs;

    const rides = plan.rides;
    const finalStation = rides.at(-1)?.to;
    if (p.state === 'walking_to_dest') {
      if (p.walk) {
        const pts = [];
        pushWalkRemaining(pts, p.walk, p.x, p.y);
        const display = [...pts];
        if (p.walk.dist === 0) connectStation(display, finalStation, plan.egressExit, false);
        legs.push(walkLeg(pts, display));
      }
      return legs;
    }

    const nextRide = p.metroRideIndex;
    if (p.state === 'walking_to_station' && p.walk) {
      const pts = [];
      pushWalkRemaining(pts, p.walk, p.x, p.y);
      const display = [...pts];
      connectStation(display, rides[nextRide]?.from, plan.accessExit, true);
      legs.push(walkLeg(pts, display));
    }

    const train = p.state === 'on_train' && sim.trains.find(t => t.id === p.trainId);
    for (let i = nextRide; i < rides.length; i++) {
      const ride = rides[i];
      const transferAt = i > 0 && (i > nextRide || p.state === 'waiting') ? ride.from : null;
      const transferSeconds = transferAt == null ? 0 : (i === nextRide
        ? Math.max(0, p.metroReadyAt - sim.time) : METRO_TRANSFER_TIME);
      const riding = i === nextRide ? train : null;
      const wait = riding ? 0 : (metro.lineById.get(ride.lineId)?.headway ?? 0) / 2;
      legs.push(metroLeg(ride, riding, transferAt, transferSeconds + wait));
    }

    if (plan.egressPath?.length) {
      const display = [...plan.egressPath];
      connectStation(display, finalStation, plan.egressExit, false);
      legs.push(walkLeg(plan.egressPath, display));
    }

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
