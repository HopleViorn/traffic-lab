import { MARGIN, ROAD_SPEC } from '../simulation/constants.js';
import { STATION_OFFSET } from '../simulation/metro.js';

export function draftBounds(nodes) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - MARGIN);
    minY = Math.min(minY, n.y - MARGIN);
    maxX = Math.max(maxX, n.x + MARGIN);
    maxY = Math.max(maxY, n.y + MARGIN);
  }
  if (minX === Infinity) return { minX: -MARGIN, minY: -MARGIN, maxX: MARGIN, maxY: MARGIN };
  return { minX, minY, maxX, maxY };
}

export function editorStationPoint(node) {
  return { x: node.x, y: node.y + STATION_OFFSET };
}

function strokeSegment(ctx, a, b, width, color) {
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.lineWidth = width;
  ctx.strokeStyle = color;
  ctx.stroke();
}

const EDITOR_ROAD_COLORS = { local: '#35526d', arterial: '#4b7794', expressway: '#626fa2', ramp: '#514f7a' };

export function drawEditorOverlay(ctx, preview, scale) {
  const {
    nodes, roads, stations = [], lines = [], homes = new Set(), works = new Set(),
    roadId, nodeId, stationId, lineId, linkFrom, errorRoadId, errorNodeId, errorStationId, errorLineId, tool
  } = preview;
  const px = 1 / scale;
  const metroMode = tool === 'station' || tool === 'line';
  const drawRoad = (r) => {
    const a = nodes.get(r.from);
    const b = nodes.get(r.to);
    if (!a || !b) return;
    const highlighted = r.id === roadId || r.id === errorRoadId;
    const width = Math.max((ROAD_SPEC[r.roadClass]?.width || 18) * 0.58, 3 * px);
    strokeSegment(ctx, a, b, width + (highlighted ? 4 : 2) * px,
      r.id === errorRoadId ? '#f87171' : highlighted ? '#fbbf24' : '#132337');
    strokeSegment(ctx, a, b, width, EDITOR_ROAD_COLORS[r.roadClass]);
    ctx.setLineDash(r.walkable ? [4 * px, 4 * px] : []);
    strokeSegment(ctx, a, b, px, r.walkable ? '#81a3b8' : '#a9a2c2');
    ctx.setLineDash([]);
  };

  ctx.save();
  ctx.lineCap = 'round';
  for (const road of roads) if (road.id !== roadId && road.id !== errorRoadId) drawRoad(road);
  for (const road of roads) if (road.id === roadId || road.id === errorRoadId) drawRoad(road);

  const trackPoints = new Map();
  for (const station of stations) {
    const node = nodes.get(station.nodeId);
    if (!node) continue;
    const p = editorStationPoint(node);
    trackPoints.set(station.id, p);
    ctx.setLineDash([2 * px, 3 * px]);
    strokeSegment(ctx, node, p, px, '#59798f');
    ctx.setLineDash([]);
  }
  const memberships = new Map();
  const segments = new Map();
  for (const line of lines) {
    line.stationIds.forEach((id, i) => {
      if (!memberships.has(id)) memberships.set(id, []);
      memberships.get(id).push({ line, number: i + 1 });
      if (i === 0) return;
      const [u, v] = [line.stationIds[i - 1], id].sort((a, b) => a - b);
      const a = trackPoints.get(u);
      const b = trackPoints.get(v);
      if (!a || !b) return;
      const key = `${u}:${v}`;
      if (!segments.has(key)) segments.set(key, { a, b, lines: [] });
      segments.get(key).lines.push(line);
    });
  }
  for (const { a, b, lines: shared } of segments.values()) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const distance = Math.hypot(dx, dy);
    if (!distance) continue;
    shared.forEach((line, i) => {
      const offset = (i - (shared.length - 1) / 2) * 4 * px;
      const ox = -dy / distance * offset, oy = dx / distance * offset;
      const start = { x: a.x + ox, y: a.y + oy }, end = { x: b.x + ox, y: b.y + oy };
      const active = line.id === lineId;
      const invalid = line.id === errorLineId;
      strokeSegment(ctx, start, end, (active || invalid ? 6 : 4) * px,
        invalid ? '#f87171' : active ? '#e2e8f0' : '#102338');
      strokeSegment(ctx, start, end, (active ? 3.5 : 2.5) * px, line.color);
    });
  }

  for (const n of nodes.values()) {
    const active = n.id === nodeId || n.id === linkFrom || n.id === errorNodeId;
    const r = (active ? 7 : 4.5) * px;
    const color = n.id === errorNodeId ? '#f87171' : active ? '#fbbf24' : n.express ? '#bdabfc' : '#7dd3fc';
    ctx.strokeStyle = color;
    ctx.fillStyle = n.signalized ? '#156057' : '#0b1728';
    ctx.lineWidth = 1.5 * px;
    ctx.beginPath();
    if (n.express) ctx.rect(n.x - r, n.y - r, 2 * r, 2 * r);
    else ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    const anchor = (dx, color) => {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(n.x + dx * (r + 2 * px), n.y - r, 2 * px, 0, Math.PI * 2);
      ctx.fill();
    };
    if (homes.has(n.id)) anchor(-1, '#34d399');
    if (works.has(n.id)) anchor(1, '#fbbf24');
  }

  for (const station of stations) {
    const p = trackPoints.get(station.id);
    if (!p) continue;
    const served = memberships.get(station.id) || [];
    const order = served.find(x => x.line.id === lineId)?.number;
    const active = station.id === stationId || order != null;
    const r = (order != null ? 8 : metroMode || active ? 6 : 4.5) * px;
    ctx.strokeStyle = station.id === errorStationId ? '#f87171'
      : active ? '#fbbf24' : served.length > 1 ? '#f1f5f9' : served[0]?.line.color ?? '#94a3b8';
    ctx.fillStyle = '#0b1728';
    ctx.lineWidth = (served.length > 1 ? 3 : 2) * px;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    if (order != null) {
      ctx.fillStyle = '#f1f5f9';
      ctx.font = `600 ${9 * px}px system-ui,sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(order), p.x, p.y);
    }
    if (metroMode || station.id === errorStationId) {
      ctx.font = `500 ${11 * px}px system-ui,sans-serif`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#e2e8f0';
      ctx.strokeStyle = '#0b1728';
      ctx.lineWidth = 3 * px;
      const label = served.length > 1 ? `${station.name} ↔` : station.name;
      ctx.strokeText(label, p.x + r + 4 * px, p.y);
      ctx.fillText(label, p.x + r + 4 * px, p.y);
    }
  }
  ctx.restore();
}
