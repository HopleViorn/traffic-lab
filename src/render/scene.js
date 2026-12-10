import {
  ROAD_SPEC, CROSSWALK_W, STOP_GAP, CURB_PAD, METRO_CAPACITY,
  CAR_BODY_W_PX, M_PER_PX
} from '../simulation/constants.js';
import { clamp, lerp } from '../simulation/utils.js';
import {
  timeOfDay as timeOfDayAt,
  daylightAmount as daylightAt,
  isNight as isNightAt,
  fmtDistance
} from '../ui/format.js';
import { createPathLayer } from './paths.js';
import { curvePointAt, trackKey } from '../simulation/geometry.js';
import { drawEditorOverlay, drawRiver } from './editor-overlay.js';
import { drawRoadTraffic, drawNavigationRoute } from './navigation-overlay.js';
import { carPoint, trainPoint, personPoint, personAnchor, idleSpot, homeAnchor, workAnchor } from './agents.js';

const LEG_COLOR = { drive: '#fbbf24', walk: '#7dd3fc', metro: '#38bdf8' };
const MOBILE_BREAKPOINT = 820;

// 同一对站点之间只有几何完全相同的轨道才并排错位；不同曲线各画各的。
function offsetTrackPoints(points, offset) {
  const out = [];
  for (let i = 0; i < points.length; i++) {
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(points.length - 1, i + 1)];
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    out.push({ x: points[i].x - uy * offset, y: points[i].y + ux * offset });
  }
  return out;
}

function trackSegments(metro) {
  const groups = new Map();
  for (const line of metro.lines) {
    for (const segment of line.segments ?? []) {
      const control = segment.control ?? null;
      const key = `${trackKey(segment.from, segment.to)}|${control ? `${control.x},${control.y}` : ''}`;
      let group = groups.get(key);
      if (!group) {
        // 按站点编号从小到大统一方向，反向线路复用同一条几何。
        const reverse = segment.from > segment.to;
        const points = reverse ? [...segment.curve.points].reverse() : segment.curve.points;
        group = { points, colors: [] };
        groups.set(key, group);
      }
      group.colors.push(line.color);
    }
  }
  return [...groups.values()].flatMap(({ points, colors }) => {
    const step = Math.min(5, 12 / Math.max(1, colors.length - 1));
    return colors.map((color, i) => {
      const offset = (i - (colors.length - 1) / 2) * step;
      return { points: offsetTrackPoints(points, offset), width: Math.min(4, step * 0.8), color };
    });
  });
}

// 只负责把仿真状态画到 canvas 上：不推进时间、不改仿真数据。
export function createScene(canvas, sim) {
  const ctx = canvas.getContext('2d');
  const $ = (id) => document.getElementById(id);
  let net = sim.net;
  let { nodes, edges, metro } = net;
  let metroTracks = trackSegments(metro);
  let roadLabels = corridorLabels(edges);
  let zones = zoneBounds(net);
  let pathLayer = createPathLayer(sim);
  let editorPreview = null;
  let navigationOverlay = null;
  let trafficVisible = false;   // 路况图层开关（图层面板），与导航路线互不影响

  function worldBounds() {
    if (editorPreview?.bounds) {
      const b = editorPreview.bounds;
      return { x: b.minX, y: b.minY, w: b.maxX - b.minX, h: b.maxY - b.minY };
    }
    const b = net.bounds;
    let minX = b.minX, minY = b.minY, maxX = b.maxX, maxY = b.maxY;
    // 轨道曲线可能弯出道路包络，全图适配要把它一起框进来。
    const cover = (p) => {
      if (!p) return;
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    };
    for (const line of metro.lines) {
      for (const segment of line.segments ?? []) {
        for (const p of segment.curve.points) cover(p);
      }
    }
    for (const station of metro.stations) cover(station);
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  }

  function setSimulation(next) {
    sim = next;
    net = sim.net;
    ({ nodes, edges, metro } = net);
    metroTracks = trackSegments(metro);
    roadLabels = corridorLabels(edges);
    zones = zoneBounds(net);
    pathLayer = createPathLayer(sim);
    setFollow(null);
    stopMotion();
    selectedRoute = null;
    sync();
  }

  let people = sim.people;
  let cars = sim.cars;
  let trains = sim.trains;
  let stationQueues = sim.stationQueues;
  let simTime = sim.time;
  let dayStart = sim.dayStart;
  let selectedPerson = sim.selectedPerson;

  // view 是当前帧真正画出来的变换，target 是手势/按钮想去的变换；
  // updateView 每帧把 view 往 target 平滑过去，缩放按对数插值。
  const view = { scale: 1, ox: 0, oy: 0 };
  const target = { scale: 1, ox: 0, oy: 0 };
  let W = 0, H = 0, DPR = 1;
  let fitScale = 1;
  let userView = false;          // 用户动过相机后，resize 不再强行回到全图
  let follow = null;             // 跟随某个 agent
  let fling = { vx: 0, vy: 0 };  // 拖拽松手后的惯性
  let flow = 0;                  // 导航流光相位（屏幕像素）
  let pathMode = 'selected';     // all | selected | off
  let selectedRoute = null;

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
function zoneBounds(network) {
  return [network.homeColumns, network.workColumns].map(districts => districts.map(ids => {
    const anchors = ids.map(id => network.nodes[id]);
    return {
      minX: Math.min(...anchors.map(n => n.x)), maxX: Math.max(...anchors.map(n => n.x)),
      minY: Math.min(...anchors.map(n => n.y)), maxY: Math.max(...anchors.map(n => n.y))
    };
  }));
}

function drawZones() {
  const [homes, workplaces] = zones;
  const pad = 29;
  const drawZone = ({ minX, minY, maxX, maxY }, fill, label, color) => {
    ctx.fillStyle = fill;
    roundRect(minX - pad, minY - pad, maxX - minX + pad * 2, maxY - minY + pad * 2, 12);
    ctx.fill();
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.fillStyle = color;
    ctx.fillText(label, minX - pad + 8, minY - pad - 4);
  };
  for (const home of homes) drawZone(home, 'rgba(52,211,153,.075)', '居住区', 'rgba(110,231,183,.85)');
  for (const work of workplaces) drawZone(work, 'rgba(251,191,36,.075)', '就业区', 'rgba(252,211,77,.85)');
}

function strokeSeg(x1, y1, x2, y2, width, color) {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
}

function strokePolyline(points, width, color) {
  if (!points || points.length < 2) return;
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
  ctx.stroke();
}

function reverseCurve(curve) {
  const points = [...curve.points].reverse();
  const lengths = [0];
  for (let i = 1; i < points.length; i++) {
    lengths.push(lengths[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y));
  }
  return { a: curve.b, b: curve.a, control: curve.control, points, lengths, length: lengths.at(-1) };
}

function orientedCurve(curve, start) {
  if (!curve) return null;
  const da = Math.hypot(curve.a.x - start.x, curve.a.y - start.y);
  const db = Math.hypot(curve.b.x - start.x, curve.b.y - start.y);
  return da <= db ? curve : reverseCurve(curve);
}

// 有向路段优先用运行时曲线；只有道路记录时按端点方向翻转。
function edgeCurve(edge) {
  const start = nodes[edge.from];
  if (!start) return null;
  if (edge.curve) return orientedCurve(edge.curve, start);
  const curve = net.roadCurves?.get(edge.roadId);
  return curve ? orientedCurve(curve, start) : null;
}

function edgeFrame(edge, distancePx) {
  const curve = edgeCurve(edge);
  if (!curve) {
    const a = nodes[edge.from];
    return {
      x: a.x + edge.ux * distancePx, y: a.y + edge.uy * distancePx,
      ux: edge.ux, uy: edge.uy, angle: Math.atan2(edge.uy, edge.ux)
    };
  }
  return curvePointAt(curve, distancePx);
}

function curveOffsetPoints(curve, offset, d0, d1, step = 6) {
  const from = Math.max(0, Math.min(d0, d1));
  const to = Math.min(curve.length, Math.max(d0, d1));
  const count = Math.max(1, Math.ceil((to - from) / step));
  const points = [];
  for (let i = 0; i <= count; i++) {
    const p = curvePointAt(curve, from + (to - from) * (i / count), offset);
    points.push({ x: p.x, y: p.y });
  }
  return points;
}

function strokeCurveRange(curve, offset, d0, d1, width, color) {
  strokePolyline(curveOffsetPoints(curve, offset, d0, d1), width, color);
}

// 同向相邻车道之间的分隔线相对道路中线的偏移（像素）：取两条车道中心的中点。
// 直接读 laneCenters，标线永远和仿真真正用的车道对齐；单车道路段没有分隔线。
function laneDividerOffsets(edge) {
  const centers = edge.laneCenters;
  if (!centers || centers.length < 2) return [];
  const offsets = centers.map(c => c.offset).filter(Number.isFinite).sort((a, b) => a - b);
  const mids = [];
  for (let i = 0; i + 1 < offsets.length; i++) mids.push((offsets[i] + offsets[i + 1]) / 2);
  return mids;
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
    const curve = edgeCurve(e);

    // 路缘 + 路面：画到路口中心，交叉口铺装由 drawIntersections 统一盖住
    if (curve) {
      strokePolyline(curve.points, width + 4, spec.casing);
      strokePolyline(curve.points, width, spec.fill);
    } else {
      strokeSeg(a.x, a.y, b.x, b.y, width + 4, spec.casing);
      strokeSeg(a.x, a.y, b.x, b.y, width, spec.fill);
    }

    // 中线只画在两个停止线之间，不穿过路口
    const ux = e.ux, uy = e.uy;
    const x0 = a.x + ux * e.inDist, y0 = a.y + uy * e.inDist;
    const x1 = b.x - ux * e.outDist, y1 = b.y - uy * e.outDist;
    const rx = -uy, ry = ux;
    const d0 = e.inDist;
    const d1 = curve ? Math.max(d0, curve.length - e.outDist) : 0;

    ctx.setLineDash(arterial ? [9, 9] : [6, 8]);
    if (curve) strokeCurveRange(curve, 0, d0, d1, 1.2, 'rgba(226,232,240,.3)');
    else strokeSeg(x0, y0, x1, y1, 1.2, 'rgba(226,232,240,.3)');
    ctx.setLineDash([]);

    // 多车道路段：每个方向在相邻车道中心的中点画一条车道分隔线
    const dividers = laneDividerOffsets(e);
    if (dividers.length) {
      ctx.setLineDash([5, 9]);
      for (const off of dividers) {
        for (const sgn of [-1, 1]) {
          if (curve) {
            strokeCurveRange(curve, off * sgn, d0, d1, 1, 'rgba(226,232,240,.14)');
          } else {
            strokeSeg(
              x0 + rx * off * sgn, y0 + ry * off * sgn,
              x1 + rx * off * sgn, y1 + ry * off * sgn,
              1, 'rgba(226,232,240,.14)'
            );
          }
        }
      }
      ctx.setLineDash([]);
    }
  }
}

function corridorLabels(edges) {
  const longest = new Map();
  for (const edge of edges) {
    if (!edge.name || edge.from > edge.to) continue;
    if (edge.lenPx > (longest.get(edge.name)?.lenPx ?? 0)) longest.set(edge.name, edge);
  }
  return [...longest.values()];
}

function drawCorridorLabels() {
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const edge of roadLabels) {
    const a = nodes[edge.from], b = nodes[edge.to];
    const curve = edgeCurve(edge);
    const mid = curve ? curvePointAt(curve, curve.length / 2) : null;
    const angle = mid ? mid.angle : Math.atan2(b.y - a.y, b.x - a.x);
    ctx.save();
    ctx.translate(mid ? mid.x : (a.x + b.x) / 2, mid ? mid.y : (a.y + b.y) / 2);
    // 曲线标签沿切向排，翻到与屏幕同向的阅读方向。
    const readable = angle > Math.PI / 2 ? angle - Math.PI : angle < -Math.PI / 2 ? angle + Math.PI : angle;
    ctx.rotate(readable);
    ctx.font = `600 ${edge.roadClass === 'expressway' ? 15 : 12}px system-ui, sans-serif`;
    ctx.fillStyle = edge.roadClass === 'expressway' ? '#dbeafe' : '#b6cbdc';
    ctx.strokeStyle = '#162338';
    ctx.lineWidth = 3;
    ctx.strokeText(edge.name, 0, 0);
    ctx.fillText(edge.name, 0, 0);
    ctx.restore();
  }
  ctx.restore();
}

// 高架与匝道统一分层绘制：投影 → 桥面描边 → 路面 → 护栏/车道线 → 桥墩。
// 节点处不画圆盘：各路臂按方向角排好，相邻路臂之间用圆角过渡，节点处的半宽统一成
// 最宽那条，窄匝道汇入时宽度连续渐变；尽头没有接续时收成半圆端头。
function drawExpressway() {
  const elevated = edges.filter(e =>
    (e.roadClass === 'expressway' || e.roadClass === 'ramp') && e.from < e.to);
  if (!elevated.length) return;

  const segments = elevated.map(e => {
    const a = nodes[e.from];
    const b = nodes[e.to];
    const curve = edgeCurve(e);
    const len = curve ? curve.length : Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const ux = (b.x - a.x) / (Math.hypot(b.x - a.x, b.y - a.y) || 1);
    const uy = (b.y - a.y) / (Math.hypot(b.x - a.x, b.y - a.y) || 1);
    let startUx = ux, startUy = uy, endUx = ux, endUy = uy;
    if (curve) {
      const start = curvePointAt(curve, 0);
      const end = curvePointAt(curve, curve.length);
      startUx = start.ux; startUy = start.uy;
      endUx = end.ux; endUy = end.uy;
    }
    return { e, a, b, len, width: e.spec.width, ux, uy, startUx, startUy, endUx, endUy, curve };
  });

  // 每个节点的路臂：方向从节点指向路段内部；节点处半宽统一成最宽那条，向外渐变回各自宽度
  const byNode = new Map();
  for (const s of segments) {
    for (const [node, sign] of [[s.a, 1], [s.b, -1]]) {
      if (!byNode.has(node)) byNode.set(node, []);
      const ux = sign > 0 ? s.startUx : -s.endUx;
      const uy = sign > 0 ? s.startUy : -s.endUy;
      byNode.get(node).push({
        s, node,
        ux, uy,
        nx: -uy, ny: ux,
        angle: Math.atan2(uy, ux),
        h: s.width / 2
      });
    }
  }
  const junctions = [...byNode.values()].map(arms => {
    const lead = arms.reduce((best, arm) => (arm.h > best.h ? arm : best), arms[0]);
    const H = lead.h;
    arms.sort((p, q) => p.angle - q.angle);
    for (const arm of arms) {
      arm.H = H;
      arm.d = clamp(2.4 * H, 10, 0.45 * arm.s.len);   // 接线区长度：宽度渐变 + 圆角
      if (arm.node === arm.s.a) {
        arm.s.d0 = arm.d;
        arm.s.H0 = H;
      } else {
        arm.s.d1 = arm.d;
        arm.s.H1 = H;
      }
    }
    return { arms, H, lead, fillet: clamp(1.5 * H, 12, 30) };
  });

  const crossPoint = (p1, p2, p3, p4) => {
    const d1x = p2.x - p1.x, d1y = p2.y - p1.y;
    const d2x = p4.x - p3.x, d2y = p4.y - p3.y;
    const den = d1x * d2y - d1y * d2x;
    if (Math.abs(den) < 1e-6) return null;
    const t = ((p3.x - p1.x) * d2y - (p3.y - p1.y) * d2x) / den;
    return { x: p1.x + d1x * t, y: p1.y + d1y * t };
  };

  // 同一路径内的子路径绕向统一，重叠处按并集填充，半透明投影不会叠黑
  const addPolygon = (path, pts) => {
    const area = pts.reduce((sum, p, i) => {
      const q = pts[(i + 1) % pts.length];
      return sum + p.x * q.y - q.x * p.y;
    }, 0);
    const ordered = area < 0 ? [...pts].reverse() : pts;
    path.moveTo(ordered[0].x, ordered[0].y);
    for (let i = 1; i < ordered.length; i++) path.lineTo(ordered[i].x, ordered[i].y);
    path.closePath();
  };

  // 节点接线：相邻两条路臂之间的缝隙各填一个楔形（顶点是节点中心），边线交点处倒圆角；
  // 只有一条路臂时收成半圆端头。夹角太小的缝隙用两条边线的交点做硬拐角，
  // 圆角会把曲线压成自相交的缺口。
  // rimOut 收集缝隙外缘折线，给护栏用。
  const traceJunction = (junction, grow, dx, dy, fillPath, rimOut) => {
    const g = grow / 2;
    const node = junction.arms[0].node;
    const apex = { x: node.x + dx, y: node.y + dy };
    const arms = junction.arms.map(arm => {
      const at = (t, off) => ({
        x: arm.node.x + arm.ux * t + arm.nx * off + dx,
        y: arm.node.y + arm.uy * t + arm.ny * off + dy
      });
      return {
        angle: arm.angle,
        rootCCW: at(0, junction.H + g), rootCW: at(0, -(junction.H + g)),
        exitCCW: at(arm.d, arm.h + g), exitCW: at(arm.d, -(arm.h + g))
      };
    });

    if (arms.length === 1) {
      const a1 = Math.atan2(junction.arms[0].ny, junction.arms[0].nx);
      const r = junction.H + g;
      const arc = [];
      for (let i = 0; i <= 24; i++) {
        const a = a1 + Math.PI * i / 24;
        arc.push({ x: apex.x + Math.cos(a) * r, y: apex.y + Math.sin(a) * r });
      }
      const pts = [arms[0].exitCCW, ...arc, arms[0].exitCW];
      addPolygon(fillPath, [apex, ...pts]);
      if (rimOut) rimOut.push(pts);
      return;
    }

    for (let i = 0; i < arms.length; i++) {
      const cur = arms[i];
      const next = arms[(i + 1) % arms.length];
      let span = next.angle - cur.angle;
      if (span <= 0) span += Math.PI * 2;

      const pts = [cur.exitCCW];
      const v = crossPoint(cur.rootCCW, cur.exitCCW, next.rootCW, next.exitCW);
      if (v) {
        const d1 = Math.hypot(cur.exitCCW.x - v.x, cur.exitCCW.y - v.y);
        const d2 = Math.hypot(next.exitCW.x - v.x, next.exitCW.y - v.y);
        if (span >= 0.7) {
          const cos = d1 && d2
            ? ((cur.exitCCW.x - v.x) * (next.exitCW.x - v.x) + (cur.exitCCW.y - v.y) * (next.exitCW.y - v.y)) / (d1 * d2)
            : 1;
          const phi = Math.acos(clamp(cos, -1, 1));
          const tanHalf = Math.tan(phi / 2);
          const reach = Math.min(junction.fillet / tanHalf, 0.8 * Math.min(d1, d2));
          if (reach > 0.5) {
            const r = reach * tanHalf;
            const t1 = { x: v.x + (cur.exitCCW.x - v.x) / d1 * reach, y: v.y + (cur.exitCCW.y - v.y) / d1 * reach };
            const t2 = { x: v.x + (next.exitCW.x - v.x) / d2 * reach, y: v.y + (next.exitCW.y - v.y) / d2 * reach };
            const bx = (cur.exitCCW.x - v.x) / d1 + (next.exitCW.x - v.x) / d2;
            const by = (cur.exitCCW.y - v.y) / d1 + (next.exitCW.y - v.y) / d2;
            const bl = Math.hypot(bx, by) || 1;
            const dist = r / Math.sin(phi / 2);
            const cx = v.x + bx / bl * dist;
            const cy = v.y + by / bl * dist;
            const a1 = Math.atan2(t1.y - cy, t1.x - cx);
            let sweep = Math.atan2(t2.y - cy, t2.x - cx) - a1;
            while (sweep > Math.PI) sweep -= Math.PI * 2;
            while (sweep < -Math.PI) sweep += Math.PI * 2;
            const steps = Math.max(4, Math.ceil(Math.abs(sweep) / 0.2));
            pts.push(t1);
            for (let k = 0; k <= steps; k++) {
              const a = a1 + sweep * k / steps;
              pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
            }
            pts.push(t2);
          }
        }
      }
      pts.push(next.exitCW);
      addPolygon(fillPath, [apex, ...pts]);
      if (rimOut) rimOut.push(pts);
    }
  };

  // 整条高架（含匝道）用同一种铺装色：汇入处才不会有深浅两块的接缝，
  // 匝道靠宽度和护栏样式区分。
  const deckFill = ROAD_SPEC.expressway.fill;
  const deckCasing = ROAD_SPEC.expressway.casing;

  const addCurveDeck = (path, s, g, dx, dy) => {
    const h = s.width / 2 + g;
    const w0 = s.H0 + g;
    const w1 = s.H1 + g;
    const distances = new Set([0, s.len]);
    if (s.d0 > 0) distances.add(Math.min(s.d0, s.len));
    if (s.d1 > 0) distances.add(Math.max(0, s.len - s.d1));
    const count = Math.max(1, Math.ceil(s.len / 6));
    for (let i = 0; i <= count; i++) distances.add(s.len * (i / count));
    const ordered = [...distances].filter(d => d >= 0 && d <= s.len).sort((a, b) => a - b);
    const left = [];
    const right = [];
    for (const d of ordered) {
      const p = curvePointAt(s.curve, d);
      let w = h;
      if (d <= s.d0 && s.d0 > 0) w = lerp(w0, h, d / s.d0);
      else if (d >= s.len - s.d1 && s.d1 > 0) w = lerp(h, w1, (d - (s.len - s.d1)) / s.d1);
      left.push({ x: p.x - p.uy * w + dx, y: p.y + p.ux * w + dy });
      right.push({ x: p.x + p.uy * w + dx, y: p.y - p.ux * w + dy });
    }
    addPolygon(path, [...left, ...right.reverse()]);
  };

  const paintLayer = (color, grow, dx, dy) => {
    const g = grow / 2;
    const path = new Path2D();
    for (const s of segments) {
      if (s.curve) {
        addCurveDeck(path, s, g, dx, dy);
        continue;
      }
      const nx = -s.uy, ny = s.ux;
      const at = (t, off) => ({ x: s.a.x + s.ux * t + nx * off + dx, y: s.a.y + s.uy * t + ny * off + dy });
      const h = s.width / 2 + g;
      addPolygon(path, [
        at(0, s.H0 + g), at(s.d0, h), at(s.len - s.d1, h), at(s.len, s.H1 + g),
        at(s.len, -(s.H1 + g)), at(s.len - s.d1, -h), at(s.d0, -h), at(0, -(s.H0 + g))
      ]);
    }
    for (const j of junctions) traceJunction(j, grow, dx, dy, path, null);
    ctx.fillStyle = color;
    ctx.fill(path);
  };

  paintLayer('rgba(0,0,0,.32)', 8, 4, 4);
  paintLayer(deckCasing, 4, 0, 0);
  paintLayer(deckFill, 0, 0, 0);

  // 护栏线沿边偏移 off 后，被其他路段桥面占用的 t 区间（平行相接不算，护栏自然连续）
  const blocked = (s, off) => {
    const nx = -s.uy, ny = s.ux;
    const cuts = [];
    for (const o of segments) {
      if (o === s) continue;
      const along = s.ux * o.ux + s.uy * o.uy;
      const across = s.ux * o.uy - s.uy * o.ux;
      if (Math.abs(across) < 0.15) continue;
      const h = o.width / 2 + 1;
      // 垂直于 o 桥面的距离落在 ±h 内
      const lateral = (s.a.x - o.a.x) * o.uy - (s.a.y - o.a.y) * o.ux
        + off * (nx * o.uy - ny * o.ux);
      let start = Math.min((-h - lateral) / across, (h - lateral) / across);
      let end = Math.max((-h - lateral) / across, (h - lateral) / across);
      // 同时要落在 o 的桥面长度范围内
      const base = (s.a.x - o.a.x) * o.ux + (s.a.y - o.a.y) * o.uy
        + off * (nx * o.ux + ny * o.uy);
      if (Math.abs(along) < 1e-6) {
        if (base < -h || base > o.len + h) continue;
      } else {
        const reach0 = Math.min((-h - base) / along, (o.len + h - base) / along);
        const reach1 = Math.max((-h - base) / along, (o.len + h - base) / along);
        start = Math.max(start, reach0);
        end = Math.min(end, reach1);
      }
      if (end > start) cuts.push([start, end]);
    }
    return cuts.sort((p, q) => p[0] - q[0]);
  };

  // 护栏：路臂上只画接线区以外的部分，接线处的圆角外缘由节点轮廓承担。
  // 外缘内缩到和路臂护栏相同的 2px，两段护栏才能接上；
  // 落在别的桥面里的部分不画，否则窄夹角处会留下悬空的弧钩。
  const inDeck = (x, y) => segments.some(s => {
    if (s.curve) {
      const points = s.curve.points;
      const reach = s.width / 2 - 3;
      for (let i = 1; i < points.length; i++) {
        const u = points[i - 1];
        const v = points[i];
        const dx = v.x - u.x;
        const dy = v.y - u.y;
        const lengthSquared = dx * dx + dy * dy || 1;
        const t = clamp(((x - u.x) * dx + (y - u.y) * dy) / lengthSquared, 0, 1);
        if (Math.hypot(x - (u.x + dx * t), y - (u.y + dy * t)) < reach) return true;
      }
      return false;
    }
    const px = x - s.a.x;
    const py = y - s.a.y;
    const along = px * s.ux + py * s.uy;
    return Math.abs(px * s.uy - py * s.ux) < s.width / 2 - 3 && along > 0.5 && along < s.len - 0.5;
  });
  ctx.lineCap = 'butt';
  ctx.lineWidth = 1.4;
  for (const j of junctions) {
    const rims = [];
    traceJunction(j, -4, 0, 0, new Path2D(), rims);
    ctx.strokeStyle = j.lead.s.e.roadClass === 'expressway' ? 'rgba(186,230,253,.55)' : 'rgba(148,163,184,.4)';
    for (const pts of rims) {
      let run = [];
      const flush = () => {
        if (run.length > 1) {
          ctx.beginPath();
          ctx.moveTo(run[0].x, run[0].y);
          for (let i = 1; i < run.length; i++) ctx.lineTo(run[i].x, run[i].y);
          ctx.stroke();
        }
        run = [];
      };
      for (const p of pts) {
        if (inDeck(p.x, p.y)) flush();
        else run.push(p);
      }
      flush();
    }
  }

  for (const s of segments) {
    const { a, ux, uy, width, len } = s;
    const nx = -uy, ny = ux;
    const express = s.e.roadClass === 'expressway';

    ctx.strokeStyle = express ? 'rgba(186,230,253,.55)' : 'rgba(148,163,184,.4)';
    if (s.curve) {
      const limit = len - s.d1;
      for (const sgn of [-1, 1]) {
        strokeCurveRange(s.curve, sgn * (width / 2 - 2), s.d0, limit, 1.4,
          express ? 'rgba(186,230,253,.55)' : 'rgba(148,163,184,.4)');
      }
    } else {
      for (const sgn of [-1, 1]) {
        const off = sgn * (width / 2 - 2);
        const limit = len - s.d1;
        let from = s.d0;
        const flush = (to) => {
          if (to - from > 0.5) {
            ctx.beginPath();
            ctx.moveTo(a.x + ux * from + nx * off, a.y + uy * from + ny * off);
            ctx.lineTo(a.x + ux * to + nx * off, a.y + uy * to + ny * off);
            ctx.stroke();
          }
        };
        for (const [lo, hi] of blocked(s, off)) {
          const start = Math.max(s.d0, lo);
          const end = Math.min(limit, hi);
          if (end <= from) continue;
          flush(start);
          from = Math.max(from, end);
        }
        flush(limit);
      }
    }

    // 主线车道线贯穿整条边，在节点处与下一段自然接续
    if (express) {
      ctx.strokeStyle = 'rgba(226,232,240,.5)';
      ctx.lineWidth = 1;
      ctx.setLineDash([10, 10]);
      if (s.curve) {
        strokePolyline(curveOffsetPoints(s.curve, 0, 0, len), 1, 'rgba(226,232,240,.5)');
      } else {
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(a.x + ux * len, a.y + uy * len);
        ctx.stroke();
      }

      // 每个方向两条车道：分隔线落在两条车道中心的中点，和仿真用的车道一致
      for (const off of laneDividerOffsets(s.e)) {
        for (const sgn of [-1, 1]) {
          if (s.curve) {
            strokeCurveRange(s.curve, off * sgn, 0, len, 1, 'rgba(226,232,240,.5)');
          } else {
            ctx.beginPath();
            ctx.moveTo(a.x + nx * off * sgn, a.y + ny * off * sgn);
            ctx.lineTo(a.x + ux * len + nx * off * sgn, a.y + uy * len + ny * off * sgn);
            ctx.stroke();
          }
        }
      }
      ctx.setLineDash([]);
      ctx.lineWidth = 1.4;
    }
  }

  // 桥墩：从桥面背光一侧（与投影同向）伸出来，随道路方向旋转，避开两端接线区
  const quad = (cx, cy, ux, uy, nx, ny, u0, u1, n0, n1) => {
    ctx.beginPath();
    ctx.moveTo(cx + ux * u0 + nx * n0, cy + uy * u0 + ny * n0);
    ctx.lineTo(cx + ux * u1 + nx * n0, cy + uy * u1 + ny * n0);
    ctx.lineTo(cx + ux * u1 + nx * n1, cy + uy * u1 + ny * n1);
    ctx.lineTo(cx + ux * u0 + nx * n1, cy + uy * u0 + ny * n1);
    ctx.closePath();
    ctx.fill();
  };
  for (const s of segments) {
    if (s.e.roadClass !== 'expressway') continue;
    const { a, ux, uy, width, len } = s;
    const near = width / 2 + 2;
    const far = near + 11;
    const clear = width / 2 + 8;
    for (const t of [0.33, 0.66]) {
      const d = len * t;
      if (d < s.d0 + clear || d > len - s.d1 - clear) continue;
      let cx, cy, px = ux, py = uy;
      if (s.curve) {
        const p = curvePointAt(s.curve, d);
        cx = p.x; cy = p.y; px = p.ux; py = p.uy;
      } else {
        cx = a.x + ux * d;
        cy = a.y + uy * d;
      }
      const side = px - py >= 0 ? 1 : -1;        // 取朝向投影方向 (+1,+1) 的那一侧法线
      const nx = -py * side, ny = px * side;
      ctx.fillStyle = '#0e1624';
      quad(cx, cy, px, py, nx, ny, -2, 2, near, far);
      ctx.fillStyle = 'rgba(148,163,184,.18)';
      quad(cx, cy, px, py, nx, ny, -2, -1, near, far);
    }
  }

  const unnamed = segments.find(({ e }) => e.roadClass === 'expressway' && !e.name);
  if (unnamed && !segments.some(({ e }) => e.roadClass === 'expressway' && e.name)) {
    const { a, b } = unnamed;
    const mid = unnamed.curve
      ? curvePointAt(unnamed.curve, unnamed.curve.length / 2)
      : { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    ctx.save();
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(226,232,240,.72)';
    ctx.font = '9px system-ui, sans-serif';
    ctx.fillText('快速路', mid.x, mid.y);
    ctx.restore();
  }
}

function drawMetro() {
  const k = uiScale();
  ctx.save();
  ctx.lineCap = 'round';
  // 站厅锚点只连接真实街角出口：地下通道用低透明度虚线，和地面步行路径区分。
  ctx.setLineDash([1.2, 3.2]);
  for (const s of metro.stations) {
    for (const exit of s.exits || []) {
      strokeSeg(exit.x, exit.y, s.x, s.y, 0.7, 'rgba(148,163,184,.16)');
    }
  }
  ctx.setLineDash([]);
  ctx.globalAlpha = 0.22;
  for (const t of metroTracks) strokePolyline(t.points, t.width + 6, t.color);
  ctx.globalAlpha = 1;
  for (const t of metroTracks) strokePolyline(t.points, t.width, t.color);
  ctx.font = `${9 * k}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  for (const station of metro.stations) {
    const { x, y, lineIds } = station;
    const transfer = lineIds.length > 1;
    const color = transfer ? '#f1f5f9' : (metro.lineById.get(lineIds[0])?.color || '#94a3b8');
    ctx.fillStyle = '#0b1220';
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, transfer ? 8 : 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    if (transfer) {
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.strokeStyle = '#0b1220';
    ctx.lineWidth = 2.5;
    ctx.strokeText(station.name, x, y + 18 * k);
    ctx.fillStyle = color;
    ctx.fillText(station.name, x, y + 18 * k);

    // 街角出入口：与步行图共用坐标；站厅锚点只作为轨道几何。
    for (const exit of station.exits || []) {
      ctx.beginPath();
      ctx.arc(exit.x, exit.y, 2.4, 0, Math.PI * 2);
      ctx.fillStyle = '#0b1220';
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.4;
      ctx.stroke();
    }
  }
  ctx.restore();
}

function roadArms(n) {
  return n.oblique ? net.outgoing.get(n.id) : Object.values(n.arms);
}

// 路口铺装：横/纵两条路带的真实交集 + 四角转弯半径。
// 铺装比路面多盖 CURB_PAD（路缘线宽），这样路面描边不会在路口里切出一个黑框。
function drawIntersections() {
  for (const n of nodes) {
    // 高架互通的铺装和外缘由 drawExpressway 统一分层绘制
    if (n.express) continue;

    const fill = n.fill || ROAD_SPEC.local.fill;
    if (n.oblique) {
      // 圆形铺装覆盖任意角度的交汇，沿各路臂铺到斑马线内缘。
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.radius + CURB_PAD, 0, Math.PI * 2);
      ctx.fill();
      for (const e of roadArms(n)) {
        const apron = n.signalized ? CROSSWALK_W + STOP_GAP : 2;
        const half = e.halfWidth + CURB_PAD;
        const frame = edgeFrame(e, 0);
        ctx.save();
        ctx.translate(n.x, n.y);
        ctx.rotate(Math.atan2(frame.uy, frame.ux));
        ctx.fillRect(0, -half, Math.max(0, e.inDist - apron), 2 * half);
        ctx.restore();
      }
      continue;
    }

    const arms = n.arms;
    if (!arms.E && !arms.W && !arms.N && !arms.S) continue;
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

// 人行道：直接从步行图取两侧纵向边和街角边，保证渲染与通行几何一致。
function drawWalkways() {
  const walk = net.walk;
  if (!walk) return;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const arc of walk.arcs) {
    if (arc.kind !== 'sidewalk' && arc.kind !== 'corner') continue;
    if (arc.from > arc.to) continue;
    const a = walk.nodes[arc.from];
    const b = walk.nodes[arc.to];
    if (Math.hypot(a.x - b.x, a.y - b.y) < 0.05) continue;
    // 人行道弧若带折线点就沿折线画，曲线路段的步道才能贴着车道。
    const points = arc.points?.length >= 2 ? arc.points : [a, b];
    strokePolyline(points, 3.2, 'rgba(8,17,28,.55)');
    strokePolyline(points, 1.8, 'rgba(148,163,184,.52)');
  }
}

function drawCrosswalks() {
  const walk = net.walk;
  if (!walk) return;
  for (const cw of walk.crosswalks) {
    const { a, b, ux, uy } = cw;
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    // 过街带中心就在行人横穿边上；条纹沿道路方向排布。
    ctx.strokeStyle = cw.signalized ? 'rgba(226,232,240,.10)' : 'rgba(226,232,240,.06)';
    ctx.lineWidth = CROSSWALK_W;
    ctx.beginPath();
    ctx.moveTo(mx - ux * CROSSWALK_W / 2, my - uy * CROSSWALK_W / 2);
    ctx.lineTo(mx + ux * CROSSWALK_W / 2, my + uy * CROSSWALK_W / 2);
    ctx.stroke();

    const hw = cw.halfWidth;
    const stripes = Math.max(3, Math.floor((hw * 2) / 3.1));
    const step = (hw * 2 - 1.2) / stripes;
    ctx.strokeStyle = cw.signalized ? 'rgba(226,232,240,.34)' : 'rgba(226,232,240,.18)';
    ctx.lineWidth = 1.2;
    for (let i = 0; i <= stripes; i++) {
      const o = -hw + 0.6 + i * step;
      ctx.beginPath();
      ctx.moveTo(mx + cw.nx * o - ux * CROSSWALK_W / 2, my + cw.ny * o - uy * CROSSWALK_W / 2);
      ctx.lineTo(mx + cw.nx * o + ux * CROSSWALK_W / 2, my + cw.ny * o + uy * CROSSWALK_W / 2);
      ctx.stroke();
    }
  }
}

// 停止线：只画在进口方向那一半路幅上
function drawStopLines() {
  for (const n of nodes) {
    if (!n.signalized && !n.stopSign) continue;
    for (const e of roadArms(n)) {
      const hw = e.halfWidth;
      const frame = edgeFrame(e, e.inDist);
      const ux = frame.ux, uy = frame.uy;
      const rx = uy, ry = -ux;          // 驶向路口的车辆（-d）的右侧
      const x = frame.x;
      const y = frame.y;
      ctx.strokeStyle = n.signalized ? 'rgba(226,232,240,.46)' : 'rgba(226,232,240,.26)';
      ctx.lineWidth = n.signalized ? 1.5 : 1.1;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + rx * hw, y + ry * hw);
      ctx.stroke();
    }
  }
}

function approachSignPoint(n, e) {
  const width = e.halfWidth + 4;
  const frame = edgeFrame(e, e.inDist);
  return {
    x: frame.x + frame.uy * width,
    y: frame.y - frame.ux * width
  };
}

function drawSignals() {
  for (const n of nodes) {
    if (!n.signalized && !n.stopSign) continue;

    if (n.stopSign) {
      const stopSign = (x, y) => {
        ctx.fillStyle = 'rgba(15,23,42,.9)';
        ctx.strokeStyle = 'rgba(248,113,113,.85)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.rect(x - 2.5, y - 2.5, 5, 5);
        ctx.fill();
        ctx.stroke();
      };
      if (n.oblique) {
        for (const e of roadArms(n)) {
          const { x, y } = approachSignPoint(n, e);
          stopSign(x, y);
        }
      } else if (Object.keys(n.arms).length) {
        stopSign(n.x + n.bx + 2.6, n.y - n.by - 2.6);
      }
      continue;
    }

    const phase = sim.signalPhase(n.id);
    const ns = phase === 0;
    const ew = phase === 2;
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
    if (n.oblique) {
      for (const e of roadArms(n)) {
        const { x, y } = approachSignPoint(n, e);
        lamp(x, y, e.axis === 'h' ? ew : ns);
      }
    } else {
      // 正交路口：一组管南北，一组管东西，放在对角的路缘外
      lamp(n.x + n.bx + 3.4, n.y - n.by - 3.4, ew);
      lamp(n.x - n.bx - 3.4, n.y + n.by + 3.4, ns);
    }
  }
}

// 居住/工作标记放在路口铺装外，避免压在斑马线和车道上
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

// 地图文字等界面标记在缩小时仍需保持可读。
function uiScale() {
  return Math.max(1, 0.85 / view.scale);
}

function drawPeople() {
  for (const p of people) {
    if (p.state === 'driving' || p.state === 'on_train' || p.state === 'waiting') {
      continue;
    }

    let x = p.x;
    let y = p.y;

    if (p.state === 'home' || p.state === 'done' || p.state === 'at_work') {
      const s = idleSpot(p, nodes);
      x = s.x;
      y = s.y;
    }

    const moving = p.state === 'walking_to_station' || p.state === 'walking_to_dest';
    ctx.fillStyle = moving ? (p.mode === 'metro' ? LEG_COLOR.metro : LEG_COLOR.walk) : '#94a3b8';
    ctx.beginPath();
    ctx.arc(x, y, moving ? 2.8 : 2.2, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = '#a7f3d0';
  for (const p of sim.leisureWalkers) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, 2.4, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawStationQueues() {
  const k = uiScale();
  ctx.save();
  ctx.font = `${8 * k}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  for (let i = 0; i < stationQueues.length; i++) {
    const queue = stationQueues[i];
    if (!queue.length) continue;
    const { x, y } = metro.stations[i];
    const text = `候车 ${queue.length}`;
    ctx.fillStyle = '#dbeafe';
    ctx.strokeStyle = '#0b1220';
    ctx.lineWidth = 2.5;
    ctx.strokeText(text, x, y + 29 * k);
    ctx.fillText(text, x, y + 29 * k);
    const shown = Math.min(queue.length, 10);
    for (let j = 0; j < shown; j++) {
      const p = queue[j];
      const ride = p.metroPlan?.rides[p.metroRideIndex];
      ctx.fillStyle = metro.lineById.get(ride?.lineId)?.color || '#38bdf8';
      ctx.beginPath();
      ctx.arc(x + (j - (shown - 1) / 2) * 3.5, y + 34 * k, 1.3, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

function drawTrains() {
  for (const t of trains) {
    const { x, y, angle } = trainPoint(net, t);
    const color = metro.lineById.get(t.lineId).color;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.fillStyle = color;
    ctx.strokeStyle = t.state === 'dwelling' ? '#f8fafc' : '#08111f';
    ctx.lineWidth = 1.4;
    roundRect(-10, -4, 20, 8, 3);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(3, -2.5);
    ctx.lineTo(7.5, 0);
    ctx.lineTo(3, 2.5);
    ctx.fillStyle = '#08111f';
    ctx.fill();
    ctx.restore();

    ctx.fillStyle = '#e0f2fe';
    ctx.strokeStyle = '#0b1220';
    ctx.lineWidth = 2;
    ctx.font = '7px ui-monospace, monospace';
    const occupancy = `${t.load.length}/${METRO_CAPACITY}`;
    ctx.strokeText(occupancy, x - 7, y - 10);
    ctx.fillText(occupancy, x - 7, y - 10);
  }
}

// 高架上的车（快速路 / 匝道）：平面上会压在地面道路上方，所以单独一遍、带投影，
// 读起来是“在桥面上”，而不是和地面的车撞在一起。
function isElevatedCar(car) {
  const roadClass = car.cross
    ? edges[car.cross.toEdgeId].roadClass
    : edges[car.edge].roadClass;
  return roadClass === 'expressway' || roadClass === 'ramp';
}

function paintCar(car, elevated) {
  const p = carPoint(net, car);
  const lenPx = car.length / M_PER_PX;
  ctx.save();
  ctx.translate(p.x, p.y);
  ctx.rotate(p.angle);

  if (isNight()) {
    ctx.fillStyle = 'rgba(255,236,180,.10)';
    ctx.beginPath();
    ctx.moveTo(lenPx / 2, 0);
    ctx.lineTo(lenPx / 2 + 24, -9);
    ctx.lineTo(lenPx / 2 + 24, 9);
    ctx.closePath();
    ctx.fill();
  }

  if (elevated) {
    // 和桥面同方向的投影，把车“抬”到地面上方
    ctx.fillStyle = 'rgba(0,0,0,.34)';
    roundRect(-lenPx / 2 + 2.5, -CAR_BODY_W_PX / 2 + 2.5, lenPx, CAR_BODY_W_PX, 2);
    ctx.fill();
  }

  const selected = selectedPerson && selectedPerson.carId === car.id;
  if (selected) {
    ctx.shadowColor = '#fbbf24';
    ctx.shadowBlur = 14;
  }

  ctx.fillStyle = car.color;
  roundRect(-lenPx / 2, -CAR_BODY_W_PX / 2, lenPx, CAR_BODY_W_PX, 2);
  ctx.fill();

  ctx.strokeStyle = elevated ? 'rgba(186,230,253,.75)' : 'rgba(0,0,0,.35)';
  ctx.lineWidth = elevated ? 1 : 0.8;
  ctx.stroke();

  ctx.fillStyle = 'rgba(255,255,255,.8)';
  ctx.fillRect(lenPx / 2 - 1.5, -1.2, 1.5, 1.2);

  ctx.restore();
}

function drawCars() {
  // 车身尺寸直接取仿真里的同一组常量，画多大就算多大：
  // 不用 uiScale() 放大，否则缩小时车身会比跟驰净距还长，队列就又叠在一起了。
  for (const car of cars) {
    if (!isElevatedCar(car)) paintCar(car, false);
  }
  for (const car of cars) {
    if (isElevatedCar(car)) paintCar(car, true);
  }
}

// ---------- 路径（导航样式） ----------
function traceLeg(pts) {
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
}

// 所有在途 agent 的剩余行程：淡色细线，颜色按方式区分
function drawAllPaths() {
  if (pathMode !== 'all') return;
  const inv = 1 / view.scale;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 1.4 * inv;
  ctx.globalAlpha = 0.26;

  for (const p of people) {
    if (p === selectedPerson) continue;
    if (!pathLayer.isActive(p)) continue;
    for (const leg of pathLayer.build(p)) {
      if (leg.pts.length < 2) continue;
      traceLeg(leg.pts);
      ctx.strokeStyle = leg.color || LEG_COLOR[leg.kind];
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
}

// 选中的 agent：深色描边 + 主色 + 向前流动的白色虚线，读起来就是导航路线
function drawSelectedPath(legs) {
  const inv = 1 / view.scale;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (const leg of legs) {
    if (leg.pts.length < 2) continue;
    traceLeg(leg.pts);

    ctx.strokeStyle = 'rgba(8,17,31,.72)';
    ctx.lineWidth = 7 * inv;
    ctx.stroke();

    ctx.strokeStyle = leg.color || LEG_COLOR[leg.kind];
    ctx.lineWidth = 3.6 * inv;
    ctx.stroke();

    ctx.setLineDash([7 * inv, 14 * inv]);
    ctx.lineDashOffset = -flow * inv;
    ctx.strokeStyle = 'rgba(255,255,255,.9)';
    ctx.lineWidth = 1.7 * inv;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineDashOffset = 0;
  }

  ctx.save();
  ctx.textAlign = 'center';
  ctx.font = `600 ${10 * inv}px system-ui, sans-serif`;
  for (const leg of legs) {
    if (leg.transferAt == null) continue;
    const { x, y } = metro.stationById.get(leg.transferAt);
    ctx.fillStyle = '#fbbf24';
    ctx.strokeStyle = '#08111f';
    ctx.lineWidth = 2 * inv;
    ctx.beginPath();
    ctx.arc(x, y, 4 * inv, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.strokeText('换乘', x, y - 15 * inv);
    ctx.fillText('换乘', x, y - 15 * inv);
  }
  ctx.restore();
}

function drawSelectedRing() {
  if (!selectedPerson) return;
  const inv = 1 / view.scale;
  const pos = personPoint(sim, selectedPerson);
  const pulse = 1 + 0.12 * Math.sin(simTime * 4);

  ctx.save();
  ctx.strokeStyle = '#fbbf24';
  ctx.lineWidth = 2 * inv;
  ctx.beginPath();
  ctx.arc(pos.x, pos.y, 11 * inv * pulse, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(251,191,36,.3)';
  ctx.lineWidth = 6 * inv;
  ctx.stroke();
  ctx.restore();
}

function tripDestination(p) {
  if (p.state === 'home') return p.work;
  if (p.state === 'at_work') return p.home;
  return p.destination;
}

// 目的地大头针 + 选中 agent 的信息气泡：画在屏幕坐标里，缩放时不跟着变大变小
function drawSelectedOverlay() {
  const p = selectedPerson;
  if (!p) return;

  const dest = tripDestination(p);
  if (dest != null && pathMode !== 'off') {
    const n = nodes[dest];
    const a = dest === p.work ? workAnchor(n) : homeAnchor(n);
    const sx = view.ox + a.x * view.scale;
    const sy = view.oy + a.y * view.scale;
    const color = dest === p.work ? '#fbbf24' : '#34d399';

    ctx.save();
    ctx.translate(sx, sy);
    ctx.beginPath();
    ctx.arc(0, -20, 10, 0, Math.PI * 2);
    ctx.moveTo(-7, -15);
    ctx.lineTo(0, 0);
    ctx.lineTo(7, -15);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.strokeStyle = 'rgba(8,17,31,.9)';
    ctx.lineWidth = 2;
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#08111f';
    ctx.font = '700 10px system-ui, "Noto Sans SC", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(dest === p.work ? '司' : '家', 0, -16.5);
    ctx.restore();
  }

  const pos = personPoint(sim, p);
  const sx = view.ox + pos.x * view.scale;
  const sy = view.oy + pos.y * view.scale;

  // 窄屏上省掉通勤方式，气泡才不会被地图挤爆
  const compact = W < 480;
  const parts = ['P' + p.id];
  if (!compact) {
    const mode = p.state === 'home' || p.state === 'at_work' ? null : p.mode;
    parts.push(mode === 'car' ? '驾车' : mode === 'metro' ? '地铁' : mode === 'walk' ? '步行' : '出发时选择');
  }
  if (selectedRoute && selectedRoute.meters > 1) {
    parts.push(`剩 ${fmtDistance(selectedRoute.meters)} · 约 ${Math.round(selectedRoute.seconds)}s`);
  }

  ctx.font = `600 ${compact ? 10 : 11}px system-ui, "Noto Sans SC", sans-serif`;
  const text = parts.join('  ·  ');
  const tw = ctx.measureText(text).width;
  const bw = tw + (compact ? 14 : 18);
  const bh = compact ? 22 : 24;
  const bx = clamp(sx - bw / 2, 8, Math.max(8, W - bw - 8));
  const by = clamp(sy - 46, 8, Math.max(8, H - bh - 8));

  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,.45)';
  ctx.shadowBlur = 12;
  ctx.shadowOffsetY = 3;
  roundRect(bx, by, bw, bh, bh / 2);
  ctx.fillStyle = 'rgba(13,23,42,.92)';
  ctx.fill();
  ctx.restore();

  roundRect(bx, by, bw, bh, bh / 2);
  ctx.strokeStyle = 'rgba(251,191,36,.55)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = '#f8fafc';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, bx + (compact ? 7 : 9), by + bh / 2 + 0.5);
  ctx.textBaseline = 'alphabetic';
}

function draw() {
  sync();
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.clearRect(0, 0, W, H);

  drawSky();

  ctx.save();
  ctx.translate(view.ox, view.oy);
  ctx.scale(view.scale, view.scale);

  if (editorPreview) {
    drawEditorOverlay(ctx, editorPreview, view.scale);
    ctx.restore();
    return;
  }
  drawRiver(ctx, net.river);
  drawZones();
  drawRoads();
  const traffic = trafficVisible ? sim.roadTraffic ?? null : null;
  drawRoadTraffic(ctx, net, traffic, view.scale, false);
  drawExpressway();
  drawRoadTraffic(ctx, net, traffic, view.scale, true);
  drawIntersections();
  drawWalkways();
  drawCrosswalks();
  drawStopLines();
  drawCorridorLabels();
  drawMetro();
  drawSignals();
  drawStreetlights();
  drawHomeWorkMarkers();
  drawAllPaths();
  drawPeople();
  drawStationQueues();
  drawTrains();

  if (selectedPerson && pathMode !== 'off') {
    const legs = pathLayer.build(selectedPerson);
    selectedRoute = pathLayer.summarize(legs);
    drawSelectedPath(legs);
  } else {
    selectedRoute = null;
  }

  drawCars();
  drawSelectedRing();
  drawNavigationRoute(ctx, net, navigationOverlay, view.scale);

  ctx.restore();

  const night = 1 - daylightAmount();
  if (night > 0.05) {
    ctx.fillStyle = `rgba(2,6,20,${0.14 * night})`;
    ctx.fillRect(0, 0, W, H);
  }

  drawSelectedOverlay();
}

// ---------- 视图 ----------
function isMobileLayout() {
  return W <= MOBILE_BREAKPOINT;
}

function rectOf(id) {
  const el = $(id);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return null;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden') return null;
  return r;
}

// 面板占了多少屏幕：全图适配时把这些区域让出来
function insets() {
  let top = 10;
  let bottom = 10;
  let left = 10;
  let right = 10;

  const tb = rectOf('topbar');
  if (tb) top = Math.max(top, tb.bottom + 10);

  const mobile = isMobileLayout();
  const bottomControls = ['dock', 'navField'];
  if (mobile) bottomControls.push('inspector', 'controls', 'networkEditor');
  for (const id of bottomControls) {
    const r = rectOf(id);
    if (r) bottom = Math.max(bottom, H - r.top + 8);
  }

  if (!mobile || editorPreview) {
    const z = rectOf('zoomControls');
    if (z) right = Math.max(right, W - z.left + 8);
  }
  if (!mobile) {
    const c = rectOf(editorPreview ? 'networkEditor' : 'controls');
    if (c) left = Math.max(left, c.right + 12);
    const i = rectOf('inspector');
    if (i) right = Math.max(right, W - i.left + 12);
  }

  return { top, bottom, left, right };
}

function computeFit() {
  const ins = insets();
  const availH = Math.max(80, H - ins.top - ins.bottom);
  const fullW = Math.max(80, W - 20);
  const sideW = Math.max(80, W - ins.left - ins.right);
  const { x, y, w, h } = worldBounds();

  const noSide = Math.min(fullW / w, availH / h);
  const withSide = Math.min(sideW / w, availH / h);
  // 编辑时地图必须让开工具；普通视图仍允许地图填满较窄的桌面。
  const useSide = !!editorPreview || (!isMobileLayout() && withSide >= noSide * 0.7);
  const scale = Math.max(0.01, useSide ? withSide : noSide);
  const areaW = useSide ? sideW : fullW;
  const areaLeft = useSide ? ins.left : 10;

  return {
    scale,
    ox: areaLeft + (areaW - w * scale) / 2 - x * scale,
    oy: ins.top + (availH - h * scale) / 2 - y * scale
  };
}

function minScale() { return Math.max(0.05, fitScale * 0.55); }
function maxScale() { return Math.max(fitScale * 14, 12); }

function clampView(v) {
  if (!W || !H) return;
  v.scale = clamp(v.scale, minScale(), maxScale());
  const { x, y, w, h } = worldBounds();
  const padX = Math.min(W * 0.45, 140);
  const padY = Math.min(H * 0.45, 140);
  v.ox = clamp(v.ox, padX - (x + w) * v.scale, W - padX - x * v.scale);
  v.oy = clamp(v.oy, padY - (y + h) * v.scale, H - padY - y * v.scale);
}

function setTarget(scale, ox, oy, animate) {
  target.scale = scale;
  target.ox = ox;
  target.oy = oy;
  clampView(target);
  if (!animate) {
    view.scale = target.scale;
    view.ox = target.ox;
    view.oy = target.oy;
  }
}

function setEditorPreview(preview) {
  const switching = !!editorPreview !== !!preview;
  editorPreview = preview;
  if (switching) resize();
}

// 回到“全图刚好放下”的视图
function fit(animate = false) {
  if (!W || !H) return;
  const f = computeFit();
  fitScale = f.scale;
  userView = false;
  follow = null;
  fling.vx = 0;
  fling.vy = 0;
  setTarget(f.scale, f.ox, f.oy, animate);
}

// 以屏幕上的某个点为锚缩放：那个点对应的世界坐标保持不动
function zoomAt(sx, sy, factor, animate = true) {
  if (!W || !H) return;
  userView = true;
  fling.vx = 0;
  fling.vy = 0;
  const wx = (sx - target.ox) / target.scale;
  const wy = (sy - target.oy) / target.scale;
  const ns = clamp(target.scale * factor, minScale(), maxScale());
  target.scale = ns;
  target.ox = sx - wx * ns;
  target.oy = sy - wy * ns;
  clampView(target);
  if (!animate) {
    view.scale = target.scale;
    view.ox = target.ox;
    view.oy = target.oy;
  }
}

function zoomBy(factor, animate = true) {
  zoomAt(W / 2, H / 2, factor, animate);
}

function panBy(dx, dy, animate = false) {
  if (!W || !H) return;
  userView = true;
  follow = null;
  target.ox += dx;
  target.oy += dy;
  clampView(target);
  if (!animate) {
    view.ox = target.ox;
    view.oy = target.oy;
  }
}

function flingBy(vx, vy) {
  fling.vx = vx;
  fling.vy = vy;
}

// 保持当前缩放，把某个世界坐标移到屏幕中心
function centerOn(wx, wy, animate = true) {
  if (!W || !H) return;
  userView = true;
  stopMotion();
  setTarget(target.scale, W / 2 - wx * target.scale, H / 2 - wy * target.scale, animate);
}

function stopMotion() {
  fling.vx = 0;
  fling.vy = 0;
}

function setFollow(person) {
  follow = person || null;
  if (follow) userView = true;
}

function updateView(dt) {
  if (!W || !H || !(dt > 0)) return;

  flow = (flow + dt * 46) % 4096;

  if (follow) {
    const pos = personPoint(sim, follow);
    target.ox = W / 2 - pos.x * target.scale;
    target.oy = H / 2 - pos.y * target.scale;
    clampView(target);
  }

  if (fling.vx || fling.vy) {
    target.ox += fling.vx * dt;
    target.oy += fling.vy * dt;
    const decay = Math.exp(-dt * 4.2);
    fling.vx *= decay;
    fling.vy *= decay;
    if (Math.hypot(fling.vx, fling.vy) < 8) { fling.vx = 0; fling.vy = 0; }
    clampView(target);
  }

  // 缩放按对数插值，平移按“屏幕中心对应的世界坐标”插值，手感才不会飘
  const k = 1 - Math.exp(-dt * (follow ? 9 : 18));
  const cs = view.scale;
  const ts = target.scale;

  // 数值保护：任何一步出了非有限值或退化缩放，都直接对齐到 target
  if (!(cs > 1e-4) || !(ts > 1e-4) || !Number.isFinite(cs) || !Number.isFinite(ts)) {
    view.scale = ts;
    view.ox = target.ox;
    view.oy = target.oy;
    return;
  }

  const cx = (W / 2 - view.ox) / cs;
  const cy = (H / 2 - view.oy) / cs;
  const tx = (W / 2 - target.ox) / ts;
  const ty = (H / 2 - target.oy) / ts;

  let ns = Math.exp(Math.log(cs) + (Math.log(ts) - Math.log(cs)) * k);
  let ncx = cx + (tx - cx) * k;
  let ncy = cy + (ty - cy) * k;

  if (Math.abs(ts - ns) < ts * 0.0005 && Math.hypot(tx - cx, ty - cy) * ns < 0.3) {
    ns = ts;
    ncx = tx;
    ncy = ty;
  }

  view.scale = ns;
  view.ox = W / 2 - ncx * ns;
  view.oy = H / 2 - ncy * ns;
}

function resize() {
  DPR = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;

  const prevW = W;
  const prevH = H;
  W = w;
  H = h;

  canvas.width = Math.floor(W * DPR);
  canvas.height = Math.floor(H * DPR);

  const f = computeFit();
  fitScale = f.scale;

  if (!userView) {
    setTarget(f.scale, f.ox, f.oy, false);
  } else {
    // 用户动过相机：保持缩放和屏幕中心对应的世界坐标
    const s = target.scale;
    const { x, y, w, h } = worldBounds();
    const cx = prevW ? (prevW / 2 - view.ox) / view.scale : x + w / 2;
    const cy = prevH ? (prevH / 2 - view.oy) / view.scale : y + h / 2;
    setTarget(s, W / 2 - cx * s, H / 2 - cy * s, false);
  }
}

  function resizeIfNeeded() {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (w !== W || h !== H || dpr !== DPR) resize();
  }

  function zoomTo(x, y, scale = 1.6) {
    userView = true;
    follow = null;
    stopMotion();
    setTarget(scale, W / 2 - x * scale, H / 2 - y * scale, false);
    draw();
    return { scale: view.scale, ox: view.ox, oy: view.oy };
  }

  function screenOfPerson(id) {
    sync();
    const p = sim.findPerson(id);
    if (!p) return null;
    const pos = personPoint(sim, p);
    return { x: view.ox + pos.x * view.scale, y: view.oy + pos.y * view.scale };
  }

  function screenToWorld(sx, sy) {
    return { x: (sx - view.ox) / view.scale, y: (sy - view.oy) / view.scale };
  }

  function worldToScreen(wx, wy) {
    return { x: view.ox + wx * view.scale, y: view.oy + wy * view.scale };
  }

  // 点选：半径按屏幕像素算，缩放和触屏下手感一致
  function pick(wx, wy, radiusPx = 18) {
    let best = null;
    let bestD = radiusPx / view.scale;

    for (const car of cars) {
      const pos = carPoint(net, car);
      const d = Math.hypot(pos.x - wx, pos.y - wy);
      if (d < bestD) {
        bestD = d;
        best = sim.people[car.personId - 1] || null;
      }
    }

    for (const p of people) {
      if (p.state === 'driving' || p.state === 'on_train' || p.state === 'waiting') continue;
      const pos = (p.state === 'home' || p.state === 'done' || p.state === 'at_work')
        ? idleSpot(p, nodes)
        : p;
      const d = Math.hypot(pos.x - wx, pos.y - wy);
      if (d < bestD) {
        bestD = d;
        best = p;
      }
    }

    // 点到站台或载客列车也能查看一个乘客，空车/空站不拦截点选。
    for (const train of trains) {
      if (!train.load.length) continue;
      const { x, y } = trainPoint(net, train);
      const d = Math.hypot(x - wx, y - wy);
      if (d < bestD) {
        bestD = d;
        best = sim.findPerson(train.load[0]);
      }
    }
    for (const [i, queue] of stationQueues.entries()) {
      if (!queue.length) continue;
      const { x, y } = metro.stations[i];
      const d = Math.hypot(x - wx, y - wy);
      if (d < bestD) {
        bestD = d;
        best = queue[0];
      }
    }

    return best;
  }

  sync();

  return {
    setSimulation,
    setEditorPreview,
    setNavigationOverlay: (model) => { navigationOverlay = model; },
    resize,
    resizeIfNeeded,
    draw,
    updateView,
    carPos: (car) => carPoint(net, car),
    personPosition: (p) => personPoint(sim, p),
    personAnchor: (p) => personAnchor(p, nodes),
    getView: () => view,
    getSize: () => ({ W, H, DPR }),
    getFitScale: () => fitScale,
    isUserView: () => userView,
    zoomTo,
    zoomAt,
    zoomBy,
    panBy,
    flingBy,
    centerOn,
    stopMotion,
    fit,
    setFollow,
    isFollowing: (p) => !!follow && (!p || follow === p),
    getFollow: () => follow,
    screenOfPerson,
    screenToWorld,
    worldToScreen,
    pick,
    setPathMode: (mode) => { pathMode = mode; },
    getPathMode: () => pathMode,
    setTrafficVisible: (on) => { trafficVisible = !!on; },
    getTrafficVisible: () => trafficVisible,
    getSelectedRoute: () => selectedRoute,
    buildPath: (p) => pathLayer.build(p)
  };
}
