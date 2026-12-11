import { M_PER_PX } from '../simulation/constants.js';

const TRAFFIC_COLORS = ['#34d399', '#facc15', '#fb7185'];
const ROUTE_COLOR = '#38bdf8';

// 没有曲线的路段继续用两端点连线；有曲线时沿中心线采样，路况条和导航线才贴着弯道。
function edgeHasCurve(net, edge) {
  return Boolean(edge.curve || net.roadCurves?.has(edge.roadId));
}

// roadPointAt 的距离从路口中心量起：只取两个停止线之间的路面部分。
function edgeCurveRange(edge) {
  const start = edge.inDist ?? 0;
  const end = edge.lenPx != null ? edge.lenPx - (edge.outDist ?? 0) : start + edge.length / M_PER_PX;
  return [start, Math.max(start, end)];
}

export function trafficLevel(edge, delay) {
  const ratio = delay / (edge.length / (edge.curveVCap ?? edge.speed));
  return ratio >= 0.75 ? 2 : ratio >= 0.25 ? 1 : 0;
}

// 没有采样（或快照里缺这条路段）时返回 null，由调用方决定用中性色或跳过，
// 不能把“无数据”当成畅通的绿色。
export function trafficLevelFor(edge, traffic) {
  const delay = traffic?.delays?.[edge.id];
  return Number.isFinite(delay) ? trafficLevel(edge, delay) : null;
}

/**
 * 路况条沿本方向车行道的右侧边缘走，而不是压在道路中线上。
 * 物理车行道变窄后，条带宽度不能再固定为屏幕 3px：
 * 外侧车道中心到路缘只剩半个车道宽，条带必须收进这条带里，
 * 因此宽度取 min(请求宽度, 0.8×带宽)，中心放在路缘内退半个条宽处。
 */
function stripMetrics(edge, width) {
  const lanes = edge.laneCenters;
  const lane = lanes?.[0];
  if (!lane) return null;
  const outer = lanes.at(-1) ?? lane;
  const band = Math.max(0, (edge.halfWidth ?? Math.abs(outer.offset ?? 0)) - (outer.offset ?? 0));
  const stripWidth = Math.min(width, Math.max(0.15, band * 0.8));
  const inset = Math.max(0, (edge.halfWidth ?? 0) - stripWidth / 2);
  return { inset, width: stripWidth, lane };
}

export function trafficStrip(edge, width) {
  const metrics = stripMetrics(edge, width);
  if (!metrics) return null;
  const { inset, width: actualWidth, lane } = metrics;
  const shift = inset - (lane.offset ?? 0);
  return {
    x0: lane.ax - edge.uy * shift,
    y0: lane.ay + edge.ux * shift,
    x1: lane.ex - edge.uy * shift,
    y1: lane.ey + edge.ux * shift,
    width: actualWidth
  };
}

export function drawRoadTraffic(ctx, net, traffic, scale, elevated) {
  if (!traffic) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.globalAlpha = 0.84;
  const width = Math.min(6, Math.max(1.5, 3 / scale));
  for (const edge of net.edges) {
    if ((edge.roadClass === 'expressway' || edge.roadClass === 'ramp') !== elevated) continue;
    const level = trafficLevelFor(edge, traffic);
    if (level == null) continue;
    const metrics = stripMetrics(edge, width);
    if (!metrics) continue;
    ctx.strokeStyle = TRAFFIC_COLORS[level];
    ctx.lineWidth = metrics.width;
    ctx.beginPath();
    if (edgeHasCurve(net, edge) && typeof net.roadPointAt === 'function') {
      const [from, to] = edgeCurveRange(edge);
      const points = curveSamples(net, edge, metrics.inset, from, to);
      if (points.length < 2) continue;
      ctx.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
    } else {
      const strip = trafficStrip(edge, width);
      if (!strip) continue;
      ctx.moveTo(strip.x0, strip.y0);
      ctx.lineTo(strip.x1, strip.y1);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function curveSamples(net, edge, offset, fromPx, toPx) {
  const points = [];
  const from = Math.max(0, fromPx);
  const to = Math.max(from, toPx);
  const count = Math.max(1, Math.ceil((to - from) / 6));
  for (let i = 0; i <= count; i++) {
    pushPoint(points, net.roadPointAt(edge, from + (to - from) * (i / count), offset));
  }
  return points;
}

function pushPoint(points, point) {
  const last = points[points.length - 1];
  if (last && Math.abs(last.x - point.x) < 0.01 && Math.abs(last.y - point.y) < 0.01) return;
  points.push({ x: point.x, y: point.y });
}

/**
 * 手动导航路线按路段切块：每块包含进入该路段的连接线和路段本身，
 * 颜色使用与路况图层相同的最新快照。无数据时 level 为 null，保持中性路线色。
 */
export function routeTrafficChunks(net, route, traffic) {
  const edges = route?.edges ?? [];
  if (!edges.length) return [];
  const chunks = [];
  for (const [index, edge] of edges.entries()) {
    const points = [];
    if (index === 0) {
      const start = net.nodes[route.nodes?.[0]];
      if (start) pushPoint(points, start);
    } else {
      const conn = net.getConnector(edges[index - 1].id, edge.id);
      for (const p of conn?.pts ?? []) pushPoint(points, p);
    }
    if (edgeHasCurve(net, edge) && typeof net.roadPointAt === 'function') {
      const lane = edge.laneCenters?.[0]?.offset ?? 0;
      const [from, to] = edgeCurveRange(edge);
      for (const p of curveSamples(net, edge, lane, from, to)) pushPoint(points, p);
    } else {
      pushPoint(points, { x: edge.ax, y: edge.ay });
      pushPoint(points, { x: edge.ex, y: edge.ey });
    }
    if (index === edges.length - 1) {
      const end = net.nodes[route.nodes?.at(-1)];
      if (end) pushPoint(points, end);
    }
    chunks.push({ level: trafficLevelFor(edge, traffic), points });
  }
  return chunks;
}

export function drawNavigationRoute(ctx, net, overlay, scale) {
  if (!overlay) return;
  const { route, origin, destination, picking, traffic } = overlay;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (route?.edges.length) {
    const chunks = routeTrafficChunks(net, route, traffic);
    const full = [];
    for (const chunk of chunks) {
      for (const p of chunk.points) pushPoint(full, p);
    }

    // 先铺一层深色外描边，分段颜色接缝处才不会露出路面。
    ctx.beginPath();
    ctx.moveTo(full[0].x, full[0].y);
    for (let i = 1; i < full.length; i++) ctx.lineTo(full[i].x, full[i].y);
    ctx.lineWidth = 8 / scale;
    ctx.strokeStyle = '#082338';
    ctx.stroke();

    ctx.lineWidth = 4 / scale;
    for (const chunk of chunks) {
      if (chunk.points.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(chunk.points[0].x, chunk.points[0].y);
      for (let i = 1; i < chunk.points.length; i++) ctx.lineTo(chunk.points[i].x, chunk.points[i].y);
      ctx.strokeStyle = chunk.level == null ? ROUTE_COLOR : TRAFFIC_COLORS[chunk.level];
      ctx.stroke();
    }
  }

  if (picking) {
    ctx.beginPath();
    for (const node of net.nodes) {
      if (!net.outgoing.get(node.id)?.length || node.id === origin || node.id === destination) continue;
      ctx.moveTo(node.x + 3.5 / scale, node.y);
      ctx.arc(node.x, node.y, 3.5 / scale, 0, Math.PI * 2);
    }
    ctx.lineWidth = 1.5 / scale;
    ctx.fillStyle = '#f8fafc';
    ctx.strokeStyle = '#0f172a';
    ctx.stroke();
    ctx.fill();
  }

  const marker = (id, label, fill) => {
    const node = net.nodes[id];
    if (!node) return;
    ctx.beginPath();
    ctx.arc(node.x, node.y, 10 / scale, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = 2 / scale;
    ctx.strokeStyle = '#f8fafc';
    ctx.stroke();
    ctx.fillStyle = '#082338';
    ctx.font = `bold ${11 / scale}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, node.x, node.y);
  };
  if (origin !== null && origin === destination) marker(origin, '同', ROUTE_COLOR);
  else {
    marker(origin, '起', '#6ee7b7');
    marker(destination, '终', ROUTE_COLOR);
  }
  ctx.restore();
}
