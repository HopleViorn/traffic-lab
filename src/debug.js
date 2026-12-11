import { SIM_STEP_SECONDS } from './simulation/constants.js';
import { clockText, daylightAmount, eachLeisure, leisureValues } from './ui/format.js';

// 保留原有调试接口的字段和方法名，方便 README 和脚本继续用。
export function installDebugApi({ sim, scene, hud, isEditing }) {
  const $ = (id) => document.getElementById(id);

  const findAny = (id) => sim.findPerson?.(id)
    || sim.people?.[id - 1]
    || leisureValues(sim.leisurePeople).find(p => p.id === id)
    || null;

  // 核心的 leisureStats 可能只累计到达腿；调试接口把当前在途/停留补全。
  function leisureStats() {
    const base = sim.leisureStats || {};
    if (Number.isFinite(base.active) && Number.isFinite(base.visiting)) return base;
    let active = 0, visiting = 0, completed = 0, failed = 0;
    eachLeisure(sim.leisurePeople, (p) => {
      if (p.state === 'failed') failed++;
      else if (p.state === 'done') completed++;
      else if (p.state === 'at_work') visiting++;
      else if (p.state !== 'home') active++;
    });
    return {
      ...base,
      active: base.active ?? active,
      visiting: base.visiting ?? visiting,
      completed: base.completed ?? completed,
      failed: base.failed ?? failed
    };
  }

  // 驾驶统计：旧仿真没有 drivingStats 时用 carLegs 兜底，字段始终齐全。
  function drivingStats() {
    const s = sim.drivingStats;
    if (s) {
      return {
        arrived: s.arrived ?? 0,
        timedOut: s.timedOut ?? 0,
        stuckOnRoad: s.stuckOnRoad ?? 0,
        stuckInJunction: s.stuckInJunction ?? 0,
        laneChanges: s.laneChanges ?? 0
      };
    }
    return {
      arrived: sim.counts.carLegs ?? 0,
      timedOut: 0,
      stuckOnRoad: 0,
      stuckInJunction: 0,
      laneChanges: 0
    };
  }

  window.__PERSON_LAB__ = {
    getSummary: () => ({ simTime: sim.time, cars: sim.cars.length, population: sim.population, paused: sim.paused }),
    getPlaybackStatus: () => sim.status(),
    setPlayback: options => !isEditing() && sim.setPlayback(options),
    fastForward: (seconds) => !isEditing() && sim.tick(seconds, SIM_STEP_SECONDS),
    getState: () => {
      const view = scene.getView();
      const size = scene.getSize();
      const counts = sim.counts;
      const stats = drivingStats();
      return {
        simTime: sim.time,
        dayIndex: sim.dayIndex,
        speedMultiplier: sim.speed,
        layout: {
          view: { scale: view.scale, ox: view.ox, oy: view.oy },
          W: size.W,
          H: size.H,
          controlsTop: $('controls').getBoundingClientRect().top
        },
        clock: clockText(sim.time, sim.dayStart),
        daylight: daylightAmount(sim.time, sim.dayStart),
        morningDeparted: counts.morningDeparted,
        eveningDeparted: counts.eveningDeparted,
        morningDone: counts.morningDone,
        eveningDone: counts.eveningDone,
        carLegs: counts.carLegs ?? stats.arrived + stats.timedOut + stats.stuckOnRoad + stats.stuckInJunction,
        metroLegs: counts.metroLegs,
        walkLegs: counts.walkLegs,
        leisureWalkers: (sim.leisureWalkers || []).map(walker => ({
          id: walker.id,
          x: walker.x,
          y: walker.y,
          origin: walker.origin,
          destination: walker.destination,
          returning: walker.returning ?? walker.leg === 'evening',
          state: walker.state,
          leg: walker.leg,
          outing: walker.outing ? { ...walker.outing } : null
        })),
        leisureStats: leisureStats(),
        leisurePeople: leisureValues(sim.leisurePeople).map(p => ({
          id: p.id,
          state: p.state,
          leg: p.leg,
          mode: p.mode,
          origin: p.origin,
          destination: p.destination,
          outing: p.outing ? { ...p.outing } : null
        })),
        destinations: (sim.net.destinations || []).map(d => ({ ...d })),
        drivingStats: stats,
        cars: sim.cars.length,
        trains: sim.trains.map(t => ({
          id: t.id, pos: t.pos, load: t.load.length, state: t.state, lineId: t.lineId, dir: t.dir,
          nextStationId: sim.net.metro.lineById.get(t.lineId).stationIds[t.nextStation]
        })),
        queues: sim.stationQueues.map(q => q.length),
        stations: sim.net.metro.stations.map(({ id, nodeId, name, x, y, lineIds, exits }) => ({
          id, nodeId, name, x, y, lineIds: [...lineIds],
          exits: exits.map(({ id: exitId, label, x: ex, y: ey }) => ({ id: exitId, label, x: ex, y: ey }))
        })),
        lines: sim.net.metro.lines.map(({ id, name, color, stationIds, trainCount, length }) => ({
          id, name, color, stationIds: [...stationIds], trainCount, length
        })),
        people: sim.people.map(p => ({
          id: p.id,
          mode: p.mode,
          home: p.home,
          work: p.work,
          state: p.state,
          phase: p.phase,
          leg: p.leg,
          morningDepart: p.morningDepart,
          eveningBase: p.eveningBase,
          returnAt: p.returnAt,
          walk: p.walk ? { segs: p.walk.segs.length, total: p.walk.total, dist: p.walk.dist } : null
        }))
      };
    },
    planDrive: (origin, destination) => {
      const plan = sim.planDrive(origin, destination);
      return plan && { nodes: plan.nodes, edgeIds: plan.edges.map(e => e.id), seconds: plan.seconds };
    },
    selectPerson: (id) => {
      const p = findAny(id);
      if (!isEditing()) void sim.selectPerson(p);
      return p?.id ?? null;
    },
    getCars: () => sim.cars.map(c => {
      const p = scene.carPos(c);
      const edge = sim.net.edges[c.edge];
      const cross = c.cross;
      return {
        id: c.id,
        personId: c.personId,
        edge: c.edge,
        roadClass: edge.roadClass,
        edgeLength: edge.length,
        s: c.s,
        v: c.v,
        lane: c.lane ?? 0,
        lanes: edge.lanes ?? 1,
        laneChange: c.laneChange
          ? { from: c.laneChange.from, to: c.laneChange.to, progress: c.laneChange.progress }
          : null,
        nextEdge: c.nextEdgeId,
        nextLane: c.nextLane ?? null,
        crossing: !!cross,
        crossingNode: cross ? cross.nodeId : null,
        crossingFromLane: cross ? cross.fromLane ?? null : null,
        crossingToLane: cross ? cross.toLane ?? null : null,
        x: p.x,
        y: p.y,
        angle: p.angle
      };
    }),
    getPerson: async (id) => {
      const p = await sim.personDetail(id);
      if (!p) return null;
      return {
        id: p.id,
        state: p.state,
        leg: p.leg,
        mode: p.mode,
        x: p.x,
        y: p.y,
        origin: p.origin,
        destination: p.destination,
        outing: p.outing ? { ...p.outing } : null,
        originStation: p.originStation,
        destStation: p.destStation,
        trainId: p.trainId,
        metroRideIndex: p.metroRideIndex,
        metroPlan: p.metroPlan ? { ...p.metroPlan, rides: p.metroPlan.rides.map(ride => ({ ...ride })) } : null,
        walk: p.walk ? {
          pts: p.walk.pts,
          segs: p.walk.segs,
          total: p.walk.total,
          dist: p.walk.dist
        } : null
      };
    },
    // 某个 agent 的剩余行程折线（驾车车道 / 步行人行道 / 地铁线）
    getPath: async (id) => {
      const p = await sim.personDetail(id);
      if (!p) return null;
      const legs = scene.buildPath(p);
      return {
        id: p.id,
        state: p.state,
        legs: legs.map(({ kind, meters, seconds, pts, lineId, from, to, transferAt }) => ({
          kind, meters, seconds, pts,
          ...(kind === 'metro' ? { lineId, from, to, transferAt } : {})
        }))
      };
    },
    tick: async (seconds = 5, step = SIM_STEP_SECONDS) => {
      if (isEditing()) return sim.time;
      const time = await sim.tick(seconds, step);
      scene.resize();
      scene.draw();
      hud.update(true);
      return time;
    },
    zoomTo: (x, y, scale = 1.6) => scene.zoomTo(x, y, scale),
    fitView: () => {
      scene.fit(false);
      return { ...scene.getView() };
    },
    getViewInfo: () => ({
      ...scene.getView(),
      fitScale: scene.getFitScale(),
      userView: scene.isUserView(),
      following: !!scene.getFollow(),
      pathMode: scene.getPathMode()
    }),
    getGeometry: () => sim.net.nodes.map(n => ({
      id: n.id, sourceId: n.sourceId, gx: n.gx, gy: n.gy, x: n.x, y: n.y,
      bx: n.bx, by: n.by, signalized: n.signalized, oblique: !!n.oblique,
      arms: Object.fromEntries(Object.entries(n.arms || {}).map(([k, e]) => [k, e.halfWidth])),
      ...(n.oblique ? { radius: n.radius, approaches: sim.net.outgoing.get(n.id).map(e => e.id) } : {})
    })),
    getConnectors: () => sim.connectors(),
    getEdges: () => sim.net.edges.map(e => ({
      id: e.id, roadId: e.roadId, from: e.from, to: e.to, roadClass: e.roadClass,
      speed: e.speed,
      length: e.length, inDist: e.inDist, outDist: e.outDist,
      lanes: e.lanes ?? 1,
      laneOffsets: (e.laneCenters || []).map(c => c.offset),
      ax: e.ax, ay: e.ay, ex: e.ex, ey: e.ey
    })),
    // 逐帧跟踪车辆位移，专门用来抓“路口瞬移”
    checkContinuity: async (seconds = 60, step = 0.05) => {
      if (isEditing()) return null;
      const result = await sim.checkContinuity(seconds, step);
      scene.draw();
      hud.update(true);
      return result;
    },
    screenOfPerson: (id) => scene.screenOfPerson(id)
  };
}
