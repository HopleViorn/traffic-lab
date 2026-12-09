import {
  COLS, ROWS, SPACING, MARGIN, GRID_COUNT, ROAD_SPEC,
  CROSSWALK_W, STOP_GAP, CURB_PAD, PLAZA_R, EXPRESS_NODES
} from '../simulation/constants.js';
import { clamp, lerp } from '../simulation/utils.js';
import {
  timeOfDay as timeOfDayAt,
  daylightAmount as daylightAt,
  isNight as isNightAt
} from '../ui/format.js';

// 只负责把仿真状态画到 canvas 上：不推进时间、不改仿真数据。
export function createScene(canvas, sim) {
  const ctx = canvas.getContext('2d');
  const $ = (id) => document.getElementById(id);
  const net = sim.net;
  const { nodes, edges, stationNodes, lineLength, lineY } = net;
  const nodeId = net.nodeId;

  let people = sim.people;
  let cars = sim.cars;
  let trains = sim.trains;
  let stationQueues = sim.stationQueues;
  let simTime = sim.time;
  let dayStart = sim.dayStart;
  let selectedPerson = sim.selectedPerson;

  let view = { scale: 1, ox: 0, oy: 0 };
  let W = 0, H = 0, DPR = 1;

  function sync() {
    people = sim.people;
    cars = sim.cars;
    trains = sim.trains;
    stationQueues = sim.stationQueues;
    simTime = sim.time;
    dayStart = sim.dayStart;
    selectedPerson = sim.selectedPerson;
  }

  function timeOfDay() { return timeOfDayAt(simTime, dayStart); }
  function daylightAmount() { return daylightAt(simTime, dayStart); }
  function isNight() { return isNightAt(simTime, dayStart); }

// ---------- 绘制工具 ----------
function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// 车身中心点：s 是前保险杠位置，所以往后退半个车长取点。
// 在路口内时沿连接线取点，出路口后由 toEdge 的 s=0 接上，位置天然连续。
function carPos(car) {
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

function personPosition(person) {
  if (person.state === 'driving' && person.carId) {
    const car = cars.find(c => c.id === person.carId);
    if (car) return carPos(car);
  }
  if (person.state === 'on_train') {
    const train = trains.find(t => t.id === person.trainId);
    if (train) {
      const x0 = nodes[stationNodes[0]].x;
      const x1 = nodes[stationNodes[stationNodes.length - 1]].x;
      return { x: x0 + (train.pos / lineLength) * (x1 - x0), y: lineY };
    }
  }
  if (person.state === 'waiting') {
    return net.stationPoint(person.originStation);
  }
  if (person.state === 'at_work') return personAnchor(person);
  if (person.state === 'home' || person.state === 'done') return personAnchor(person);
  return { x: person.x, y: person.y };
}


const stars = Array.from({ length: 70 }, () => ({
  x: Math.random(),
  y: Math.random() * 0.55,
  r: 0.6 + Math.random() * 1.4,
  p: Math.random() * Math.PI * 2
}));

function drawSky() {
  const day = daylightAmount();
  const night = 1 - day;
  const sun = Math.sin((timeOfDay() - 0.25) * Math.PI * 2);
  const twilight = clamp(1 - Math.abs(sun) / 0.3, 0, 1);

  const top = [
    Math.round(lerp(3, 10, day)),
    Math.round(lerp(7, 26, day)),
    Math.round(lerp(18, 47, day))
  ];
  const bottom = [
    Math.round(lerp(2, 8, day)),
    Math.round(lerp(4, 17, day)),
    Math.round(lerp(10, 31, day))
  ];

  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, `rgb(${top[0]},${top[1]},${top[2]})`);
  g.addColorStop(1, `rgb(${bottom[0]},${bottom[1]},${bottom[2]})`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  if (night > 0.15) {
    ctx.fillStyle = `rgba(226,232,240,${0.65 * night})`;
    for (const s of stars) {
      const tw = 0.6 + 0.4 * Math.sin(simTime * 0.8 + s.p);
      ctx.globalAlpha = 0.25 + 0.55 * night * tw;
      ctx.beginPath();
      ctx.arc(s.x * W, s.y * H, s.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  if (twilight > 0.02) {
    const tg = ctx.createLinearGradient(0, H * 0.38, 0, H);
    tg.addColorStop(0, 'rgba(251,146,60,0)');
    tg.addColorStop(1, `rgba(251,146,60,${0.14 * twilight})`);
    ctx.fillStyle = tg;
    ctx.fillRect(0, H * 0.38, W, H * 0.62);
  }

  const cx = W * 0.82;
  const cy = H * 0.17;

  if (day > 0.2) {
    ctx.save();
    ctx.shadowColor = 'rgba(251,191,36,.9)';
    ctx.shadowBlur = 28;
    ctx.fillStyle = `rgba(251,191,36,${0.9 * day})`;
    ctx.beginPath();
    ctx.arc(cx, cy, 12, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  if (night > 0.35) {
    ctx.save();
    ctx.shadowColor = 'rgba(226,232,240,.7)';
    ctx.shadowBlur = 18;
    ctx.fillStyle = `rgba(226,232,240,${0.8 * night})`;
    ctx.beginPath();
    ctx.arc(cx, cy, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

// 夜间路口照明：用一张预渲染的光晕贴图，避免每帧建径向渐变
const glowSprite = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const rg = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  rg.addColorStop(0, 'rgba(251,191,36,1)');
  rg.addColorStop(1, 'rgba(251,191,36,0)');
  g.fillStyle = rg;
  g.fillRect(0, 0, 64, 64);
  return c;
})();

function drawStreetlights() {
  if (!isNight()) return;
  const night = 1 - daylightAmount();
  ctx.globalAlpha = 0.2 * night;
  for (const n of nodes) {
    if (n.express) continue;
    const r = Math.max(n.bx, n.by) + 9;
    ctx.drawImage(glowSprite, n.x - r, n.y - r, r * 2, r * 2);
  }
  ctx.globalAlpha = 1;
}

// ---------- 绘制 ----------
function drawZones() {
  const left0 = nodes[nodeId(0, 1)];
  const left1 = nodes[nodeId(1, 4)];
  const right0 = nodes[nodeId(3, 1)];
  const right1 = nodes[nodeId(4, 4)];

  const pad = SPACING * 0.55;

  ctx.fillStyle = 'rgba(52,211,153,.055)';
  ctx.fillRect(left0.x - pad, left0.y - pad, left1.x - left0.x + pad * 2, left1.y - left0.y + pad * 2);
  ctx.fillStyle = 'rgba(251,191,36,.055)';
  ctx.fillRect(right0.x - pad, right0.y - pad, right1.x - right0.x + pad * 2, right1.y - right0.y + pad * 2);

  ctx.font = '600 11px ui-monospace, monospace';
  ctx.fillStyle = 'rgba(52,211,153,.75)';
  ctx.fillText('居住区', left0.x - 18, left0.y - pad - 8);
  ctx.fillStyle = 'rgba(251,191,36,.8)';
  ctx.fillText('工作区', right1.x - 36, right0.y - pad - 8);
}

function strokeSeg(x1, y1, x2, y2, width, color) {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
}

function drawRoads() {
  ctx.lineCap = 'butt';
  for (const e of edges) {
    if (e.roadClass === 'expressway' || e.roadClass === 'ramp') continue;
    if (e.from > e.to) continue;

    const a = nodes[e.from];
    const b = nodes[e.to];
    const spec = e.spec;
    const width = spec.width;
    const arterial = e.roadClass === 'arterial';

    // 路缘 + 路面：画到路口中心，交叉口铺装由 drawIntersections 统一盖住
    strokeSeg(a.x, a.y, b.x, b.y, width + 4, spec.casing);
    strokeSeg(a.x, a.y, b.x, b.y, width, spec.fill);

    // 中线只画在两个停止线之间，不穿过路口
    const ux = e.ux, uy = e.uy;
    const x0 = a.x + ux * e.inDist, y0 = a.y + uy * e.inDist;
    const x1 = b.x - ux * e.outDist, y1 = b.y - uy * e.outDist;
    const rx = -uy, ry = ux;

    ctx.setLineDash(arterial ? [9, 9] : [6, 8]);
    strokeSeg(x0, y0, x1, y1, 1.2, 'rgba(226,232,240,.3)');
    ctx.setLineDash([]);

    // 主干路：每个方向两条车道，画内侧车道线
    if (arterial) {
      const off = width * 0.25;
      ctx.setLineDash([5, 9]);
      for (const sgn of [-1, 1]) {
        strokeSeg(
          x0 + rx * off * sgn, y0 + ry * off * sgn,
          x1 + rx * off * sgn, y1 + ry * off * sgn,
          1, 'rgba(226,232,240,.14)'
        );
      }
      ctx.setLineDash([]);
    }
  }
}

function drawExpressway() {
  ctx.lineCap = 'round';

  for (const e of edges) {
    if (e.roadClass !== 'expressway' && e.roadClass !== 'ramp') continue;
    if (e.from > e.to) continue;

    const a = nodes[e.from];
    const b = nodes[e.to];
    const express = e.roadClass === 'expressway';
    const width = express ? 34 : 16;
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    const nx = -Math.sin(ang);
    const ny = Math.cos(ang);

    // 高架投影
    ctx.strokeStyle = 'rgba(0,0,0,.32)';
    ctx.lineWidth = width + 8;
    ctx.beginPath();
    ctx.moveTo(a.x + 4, a.y + 4);
    ctx.lineTo(b.x + 4, b.y + 4);
    ctx.stroke();

    // 桥面
    ctx.strokeStyle = '#151d2a';
    ctx.lineWidth = width + 4;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();

    ctx.strokeStyle = express ? '#465a74' : '#34475e';
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();

    // 护栏
    ctx.strokeStyle = express ? 'rgba(186,230,253,.55)' : 'rgba(148,163,184,.4)';
    ctx.lineWidth = 1.4;
    for (const sgn of [-1, 1]) {
      const off = sgn * (width / 2 - 2);
      ctx.beginPath();
      ctx.moveTo(a.x + nx * off, a.y + ny * off);
      ctx.lineTo(b.x + nx * off, b.y + ny * off);
      ctx.stroke();
    }

    // 车道线
    if (express) {
      ctx.strokeStyle = 'rgba(226,232,240,.5)';
      ctx.lineWidth = 1;
      ctx.setLineDash([10, 10]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // 高架桥墩
  for (const e of edges) {
    if (e.roadClass !== 'expressway' || e.from > e.to) continue;
    const a = nodes[e.from];
    const b = nodes[e.to];
    for (const t of [0.33, 0.66]) {
      const x = a.x + (b.x - a.x) * t;
      const y = a.y + (b.y - a.y) * t;
      ctx.fillStyle = '#0e1624';
      ctx.fillRect(x - 2, y + 19, 4, 11);
      ctx.fillStyle = 'rgba(148,163,184,.18)';
      ctx.fillRect(x - 2, y + 19, 1, 11);
    }
  }

  // 互通节点
  for (let i = 0; i < EXPRESS_NODES.length; i++) {
    const n = nodes[GRID_COUNT + i];
    ctx.fillStyle = '#111a28';
    ctx.strokeStyle = '#5b708c';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(n.x, n.y, 16, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  // 快速路标识
  const top = nodes[GRID_COUNT + 1];
  ctx.fillStyle = 'rgba(226,232,240,.72)';
  ctx.font = '7px ui-monospace, monospace';
  ctx.fillText('EXPWY', top.x - 16, top.y + 2);
  ctx.fillStyle = 'rgba(226,232,240,.55)';
  ctx.font = '7px system-ui, sans-serif';
  ctx.fillText('快速路', top.x - 10, top.y + 12);
}

function drawMetroLine() {
  const a = nodes[stationNodes[0]];
  const b = nodes[stationNodes[stationNodes.length - 1]];

  ctx.strokeStyle = 'rgba(56,189,248,.22)';
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.moveTo(a.x, lineY);
  ctx.lineTo(b.x, lineY);
  ctx.stroke();

  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(a.x, lineY);
  ctx.lineTo(b.x, lineY);
  ctx.stroke();

  for (let i = 0; i < stationNodes.length; i++) {
    const n = nodes[stationNodes[i]];
    ctx.fillStyle = '#0b1220';
    ctx.strokeStyle = '#7dd3fc';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(n.x, lineY, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#7dd3fc';
    ctx.font = '8px ui-monospace, monospace';
    ctx.fillText('S' + i, n.x - 5, lineY + 16);
  }
}

// 路口铺装：横/纵两条路带的真实交集 + 四角转弯半径。
// 铺装比路面多盖 CURB_PAD（路缘线宽），这样路面描边不会在路口里切出一个黑框。
function drawIntersections() {
  for (const n of nodes) {
    if (n.express) {
      // 快速路互通：环形铺装
      ctx.beginPath();
      ctx.arc(n.x, n.y, PLAZA_R, 0, Math.PI * 2);
      ctx.fillStyle = ROAD_SPEC.expressway.fill;
      ctx.fill();
      ctx.strokeStyle = 'rgba(186,230,253,.35)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(n.x, n.y, PLAZA_R - 4, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(226,232,240,.12)';
      ctx.stroke();
      continue;
    }

    const arms = n.arms;
    if (!arms.E && !arms.W && !arms.N && !arms.S) continue;

    const fill = n.fill || ROAD_SPEC.local.fill;
    const bx = n.bx + CURB_PAD;
    const by = n.by + CURB_PAD;

    // 用四个路口矩形求并集：丁字路口 / 转角路口不会多铺一块
    const path = new Path2D();
    if (arms.E) path.rect(n.x, n.y - arms.E.halfWidth - CURB_PAD, bx, (arms.E.halfWidth + CURB_PAD) * 2);
    if (arms.W) path.rect(n.x - bx, n.y - arms.W.halfWidth - CURB_PAD, bx, (arms.W.halfWidth + CURB_PAD) * 2);
    if (arms.S) path.rect(n.x - arms.S.halfWidth - CURB_PAD, n.y, (arms.S.halfWidth + CURB_PAD) * 2, by);
    if (arms.N) path.rect(n.x - arms.N.halfWidth - CURB_PAD, n.y - by, (arms.N.halfWidth + CURB_PAD) * 2, by);

    // 四角：以角落里侧为圆心补一块 1/4 圆，缘石就是这段弧
    const cornerArcs = [];
    const corner = (aH, aV, sx, sy) => {
      if (!aH || !aV) return;
      const cx = n.x + sx * (aV.halfWidth + CURB_PAD);
      const cy = n.y + sy * (aH.halfWidth + CURB_PAD);
      const r = Math.min(4.2, Math.min(aH.halfWidth, aV.halfWidth) * 0.5);
      const ox = cx + sx * r;
      const oy = cy + sy * r;
      const a0 = Math.atan2(0, -sx);
      const a1 = Math.atan2(-sy, 0);
      let d = a1 - a0;
      while (d <= -Math.PI) d += Math.PI * 2;
      while (d > Math.PI) d -= Math.PI * 2;
      path.moveTo(cx, cy);
      path.lineTo(cx, cy + sy * r);
      path.arc(ox, oy, r, a0, a1, d < 0);
      path.closePath();
      cornerArcs.push({ ox, oy, r, a0, a1, ccw: d < 0 });
    };

    corner(arms.E, arms.N, 1, -1);
    corner(arms.E, arms.S, 1, 1);
    corner(arms.W, arms.S, -1, 1);
    corner(arms.W, arms.N, -1, -1);

    ctx.fillStyle = fill;
    ctx.fill(path);

    // 缘石：颜色跟路面描边一致，读起来就是“路缘拐了个弯”
    ctx.strokeStyle = '#1b2433';
    ctx.lineWidth = 1.8;
    for (const a of cornerArcs) {
      ctx.beginPath();
      ctx.arc(a.ox, a.oy, a.r, a.a0, a.a1, a.ccw);
      ctx.stroke();
    }
  }
}

function drawCrosswalks() {
  for (const n of nodes) {
    if (n.express || !n.signalized) continue;
    for (const dir of ['N', 'E', 'S', 'W']) {
      const e = n.arms[dir];
      if (!e) continue;
      const hw = e.halfWidth;
      const ux = e.ux, uy = e.uy;
      const rx = -uy, ry = ux;
      const dStop = e.inDist;
      const dNear = dStop - STOP_GAP;
      const dFar = dNear - CROSSWALK_W;
      const cx = n.x + ux * (dNear + dFar) / 2;
      const cy = n.y + uy * (dNear + dFar) / 2;

      // 斑马线底
      ctx.strokeStyle = 'rgba(226,232,240,.07)';
      ctx.lineWidth = CROSSWALK_W;
      ctx.beginPath();
      ctx.moveTo(n.x + ux * dNear, n.y + uy * dNear);
      ctx.lineTo(n.x + ux * dFar, n.y + uy * dFar);
      ctx.stroke();

      // 条纹
      const stripes = Math.max(3, Math.floor((hw * 2) / 3.1));
      const step = (hw * 2 - 1.2) / stripes;
      ctx.strokeStyle = 'rgba(226,232,240,.34)';
      ctx.lineWidth = 1.2;
      for (let i = 0; i <= stripes; i++) {
        const o = -hw + 0.6 + i * step;
        ctx.beginPath();
        ctx.moveTo(cx + rx * o - ux * CROSSWALK_W / 2, cy + ry * o - uy * CROSSWALK_W / 2);
        ctx.lineTo(cx + rx * o + ux * CROSSWALK_W / 2, cy + ry * o + uy * CROSSWALK_W / 2);
        ctx.stroke();
      }
    }
  }
}

// 停止线：只画在进口方向那一半路幅上
function drawStopLines() {
  for (const n of nodes) {
    if (n.express) continue;
    for (const dir of ['N', 'E', 'S', 'W']) {
      const e = n.arms[dir];
      if (!e) continue;
      const hw = e.halfWidth;
      const ux = e.ux, uy = e.uy;
      const rx = uy, ry = -ux;          // 驶向路口的车辆（-d）的右侧
      const x = n.x + ux * e.inDist;
      const y = n.y + uy * e.inDist;
      ctx.strokeStyle = n.signalized ? 'rgba(226,232,240,.46)' : 'rgba(226,232,240,.26)';
      ctx.lineWidth = n.signalized ? 1.5 : 1.1;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + rx * hw, y + ry * hw);
      ctx.stroke();
    }
  }
}

function drawSignals() {
  for (const n of nodes) {
    if (n.express) continue;

    if (!n.signalized) {
      // 停车标志：放在路口外角
      const x = n.x + n.bx + 2.6;
      const y = n.y - n.by - 2.6;
      ctx.fillStyle = 'rgba(15,23,42,.9)';
      ctx.strokeStyle = 'rgba(248,113,113,.85)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.rect(x - 2.5, y - 2.5, 5, 5);
      ctx.fill();
      ctx.stroke();
      continue;
    }

    const ns = n.phase === 0;
    const ew = n.phase === 2;
    const lamp = (x, y, green) => {
      ctx.fillStyle = '#0b1220';
      ctx.beginPath();
      ctx.arc(x, y, 3.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 7;
      ctx.shadowColor = green ? 'rgba(52,211,153,.85)' : 'rgba(248,113,113,.6)';
      ctx.fillStyle = green ? '#34d399' : '#f87171';
      ctx.beginPath();
      ctx.arc(x, y, 2.1, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
    };
    // 一组管南北，一组管东西，放在对角的路缘外
    lamp(n.x + n.bx + 3.4, n.y - n.by - 3.4, ew);
    lamp(n.x - n.bx - 3.4, n.y + n.by + 3.4, ns);
  }
}

// 居住/工作标记放在路口铺装外，避免压在斑马线和车道上
function homeAnchor(n) {
  return { x: n.x - n.bx - 11, y: n.y - n.by - 11 };
}

function workAnchor(n) {
  return { x: n.x + n.bx + 11, y: n.y + n.by + 11 };
}

function personAnchor(p) {
  return p.state === 'at_work' ? workAnchor(nodes[p.work]) : homeAnchor(nodes[p.home]);
}

function drawHomeWorkMarkers() {
  const homes = new Map();
  const works = new Map();

  for (const p of people) {
    homes.set(p.home, (homes.get(p.home) || 0) + 1);
    works.set(p.work, (works.get(p.work) || 0) + 1);
  }

  ctx.font = '8px ui-monospace, monospace';
  for (const [id, count] of homes) {
    const n = nodes[id];
    const a = homeAnchor(n);
    ctx.fillStyle = 'rgba(52,211,153,.14)';
    ctx.strokeStyle = 'rgba(52,211,153,.5)';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.arc(a.x, a.y, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#34d399';
    ctx.textAlign = 'center';
    ctx.fillText(count, a.x, a.y + 3);
    ctx.textAlign = 'left';
  }

  for (const [id, count] of works) {
    const n = nodes[id];
    const a = workAnchor(n);
    ctx.fillStyle = 'rgba(251,191,36,.14)';
    ctx.strokeStyle = 'rgba(251,191,36,.5)';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.arc(a.x, a.y, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#fbbf24';
    ctx.textAlign = 'center';
    ctx.fillText(count, a.x, a.y + 3);
    ctx.textAlign = 'left';
  }
}

function drawPeople() {
  for (const p of people) {
    if (p.state === 'driving' || p.state === 'on_train' || p.state === 'waiting') {
      continue;
    }

    let x = p.x;
    let y = p.y;

    if (p.state === 'home' || p.state === 'done' || p.state === 'at_work') {
      const a = personAnchor(p);
      const angle = (p.id * 2.399) % (Math.PI * 2);
      const radius = 8 + (p.id % 3) * 2.5;
      x = a.x + Math.cos(angle) * radius;
      y = a.y + Math.sin(angle) * radius;
    }

    ctx.fillStyle = p.mode === 'car' ? '#fbbf24' : '#38bdf8';
    ctx.beginPath();
    ctx.arc(x, y, p.state === 'walking_to_station' || p.state === 'walking_to_dest' ? 2.8 : 2.2, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawStationQueues() {
  for (let i = 0; i < stationQueues.length; i++) {
    const q = stationQueues[i];
    if (!q.length) continue;
    const n = nodes[stationNodes[i]];

    ctx.fillStyle = '#7dd3fc';
    ctx.font = '8px ui-monospace, monospace';
    ctx.fillText('候车 ' + q.length, n.x + 12, lineY + 16);

    const shown = Math.min(q.length, 10);
    for (let j = 0; j < shown; j++) {
      ctx.fillStyle = '#38bdf8';
      ctx.beginPath();
      ctx.arc(n.x + 12 + j * 3.2, lineY + 23, 1.3, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function drawTrains() {
  const a = nodes[stationNodes[0]];
  const b = nodes[stationNodes[stationNodes.length - 1]];

  for (const t of trains) {
    const x = a.x + (t.pos / lineLength) * (b.x - a.x);

    ctx.fillStyle = t.state === 'dwelling' ? '#bae6fd' : '#7dd3fc';
    ctx.strokeStyle = '#0ea5e9';
    ctx.lineWidth = 1.5;
    roundRect(x - 10, lineY - 4, 20, 8, 3);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#e0f2fe';
    ctx.font = '7px ui-monospace, monospace';
    ctx.fillText(t.load.length + '/10', x - 7, lineY - 8);
  }
}

function drawCars() {
  for (const car of cars) {
    const p = carPos(car);
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(p.angle);

    if (isNight()) {
      ctx.fillStyle = 'rgba(255,236,180,.10)';
      ctx.beginPath();
      ctx.moveTo(6, 0);
      ctx.lineTo(36, -12);
      ctx.lineTo(36, 12);
      ctx.closePath();
      ctx.fill();
    }

    const selected = selectedPerson && selectedPerson.carId === car.id;
    if (selected) {
      ctx.shadowColor = '#fbbf24';
      ctx.shadowBlur = 14;
    }

    ctx.fillStyle = car.color;
    roundRect(-4.5, -2.5, 9, 5, 2);
    ctx.fill();

    ctx.strokeStyle = 'rgba(0,0,0,.35)';
    ctx.lineWidth = 0.8;
    ctx.stroke();

    ctx.fillStyle = 'rgba(255,255,255,.8)';
    ctx.fillRect(3, -1.5, 1.5, 1.2);

    ctx.restore();
  }
}

function drawSelected() {
  if (!selectedPerson) return;

  const p = selectedPerson;
  const pos = personPosition(p);

  // 当前行程的起终点
  const fromId = (p.state === 'home' || p.state === 'done') ? p.home : p.origin;
  const toId = (p.state === 'home' || p.state === 'done') ? p.work : p.destination;
  const from = nodes[fromId];
  const to = nodes[toId];

  ctx.save();
  ctx.strokeStyle = 'rgba(226,232,240,.4)';
  ctx.lineWidth = 1.2;
  ctx.setLineDash([3, 5]);
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(to.x, to.y);
  ctx.stroke();
  ctx.setLineDash([]);

  // 步行路径沿道路
  if (p.walk && (p.state === 'walking_to_station' || p.state === 'walking_to_dest')) {
    ctx.strokeStyle = 'rgba(56,189,248,.75)';
    ctx.lineWidth = 1.8;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    p.walk.pts.forEach((pt, i) => {
      if (i === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    });
    ctx.stroke();
    ctx.setLineDash([]);
  }

  ctx.strokeStyle = '#fbbf24';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(pos.x, pos.y, 11, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

function draw() {
  sync();
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.clearRect(0, 0, W, H);

  drawSky();

  ctx.save();
  ctx.translate(view.ox, view.oy);
  ctx.scale(view.scale, view.scale);

  drawZones();
  drawRoads();
  drawExpressway();
  drawIntersections();
  drawCrosswalks();
  drawStopLines();
  drawMetroLine();
  drawSignals();
  drawStreetlights();
  drawHomeWorkMarkers();
  drawPeople();
  drawStationQueues();
  drawTrains();
  drawCars();
  drawSelected();

  ctx.restore();

  const night = 1 - daylightAmount();
  if (night > 0.05) {
    ctx.fillStyle = `rgba(2,6,20,${0.14 * night})`;
    ctx.fillRect(0, 0, W, H);
  }
}

function resize() {
  DPR = Math.min(window.devicePixelRatio || 1, 2);
  W = canvas.clientWidth;
  H = canvas.clientHeight;

  canvas.width = Math.floor(W * DPR);
  canvas.height = Math.floor(H * DPR);

  const worldW = (COLS - 1) * SPACING + 2 * MARGIN;
  const worldH = (ROWS - 1) * SPACING + 2 * MARGIN;
  const mobile = W < 820;
  const top = mobile ? (document.body.classList.contains('has-selection') ? 224 : 66) : 86;
  const controlsTop = $('controls').getBoundingClientRect().top;
  const stripTop = $('trainStrip').getBoundingClientRect().top;
  const dockTop = (mobile && stripTop > 0) ? Math.min(controlsTop, stripTop) : controlsTop;
  const bottom = mobile
    ? Math.min(H * 0.42, Math.max(120, H - dockTop + 10))
    : 54;
  const side = mobile ? 8 : 18;

  const availableH = Math.max(120, H - top - bottom);
  const scale = Math.max(0.01, Math.min(
    (W - side * 2) / worldW,
    availableH / worldH
  ));

  view.scale = scale;
  view.ox = (W - worldW * scale) / 2;
  view.oy = top + (availableH - worldH * scale) / 2;
}

  function resizeIfNeeded() {
    if (canvas.clientWidth !== W || canvas.clientHeight !== H) resize();
  }

  function zoomTo(x, y, scale = 1.6) {
    view.scale = scale;
    view.ox = W / 2 - x * scale;
    view.oy = H / 2 - y * scale;
    draw();
    return { scale, ox: view.ox, oy: view.oy };
  }

  function screenOfPerson(id) {
    sync();
    const p = sim.findPerson(id);
    if (!p) return null;
    const pos = personPosition(p);
    return { x: view.ox + pos.x * view.scale, y: view.oy + pos.y * view.scale };
  }

  sync();

  return {
    resize,
    resizeIfNeeded,
    draw,
    carPos,
    personPosition,
    personAnchor,
    getView: () => view,
    getSize: () => ({ W, H, DPR }),
    zoomTo,
    screenOfPerson
  };
}
