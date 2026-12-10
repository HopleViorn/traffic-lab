import { MARGIN, ROAD_SPEC } from '../simulation/constants.js';
import { createCurve, curvePointAt, trackKey } from '../simulation/geometry.js';
import { STATION_OFFSET } from '../simulation/metro.js';

// 草稿全图范围：路口加上已提交的道路/轨道曲线采样点，避免曲线被全图裁切。
// extra 只传已提交的几何，拖动预览期间范围不随指针变化。
export function draftBounds(nodes, extra = []) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - MARGIN);
    minY = Math.min(minY, n.y - MARGIN);
    maxX = Math.max(maxX, n.x + MARGIN);
    maxY = Math.max(maxY, n.y + MARGIN);
  }
  for (const p of extra) {
    minX = Math.min(minX, p.x - MARGIN);
    minY = Math.min(minY, p.y - MARGIN);
    maxX = Math.max(maxX, p.x + MARGIN);
    maxY = Math.max(maxY, p.y + MARGIN);
  }
  if (minX === Infinity) return { minX: -MARGIN, minY: -MARGIN, maxX: MARGIN, maxY: MARGIN };
  return { minX, minY, maxX, maxY };
}

export function editorStationPoint(node) {
  return { x: node.x, y: node.y + STATION_OFFSET };
}

function strokePoints(ctx, points, width, color) {
  if (points.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
  ctx.lineWidth = width;
  ctx.strokeStyle = color;
  ctx.stroke();
}

function strokeSegment(ctx, a, b, width, color) {
  strokePoints(ctx, [a, b], width, color);
}

export function drawRiver(ctx, river = []) {
  if (river.length < 2) return;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(...river[0]);
  for (let i = 1; i < river.length; i++) ctx.lineTo(...river[i]);
  ctx.lineJoin = 'round';
  ctx.lineWidth = 152;
  ctx.strokeStyle = '#18364a';
  ctx.stroke();
  ctx.lineWidth = 136;
  ctx.strokeStyle = '#102c44';
  ctx.stroke();
  ctx.restore();
}

const EDITOR_ROAD_COLORS = {
  local: '#35526d', collector: '#405e7c', arterial: '#4b7794', expressway: '#626fa2', ramp: '#514f7a'
};

// 道路中线采样：直线就是两个端点，曲线用几何模块给出的折线，绘制与命中共用。
export function roadCurvePoints(a, b, control) {
  return createCurve(a, b, control ?? null).points;
}

// 编辑器预览和点选命中共用同一套轨道位置：几何完全相同的共享区段按线路顺序向两侧偏移。
// 带控制点的区段沿曲线法线偏移，points 是偏移后的采样折线，origin 是未偏移的站间端点。
export function metroTrackGeometry(nodes, stations, lines, unit = 0) {
  const byId = nodes instanceof Map ? nodes : new Map(nodes.map(n => [n.id, n]));
  const points = new Map();
  for (const station of stations) {
    const node = byId.get(station.nodeId);
    if (node) points.set(station.id, editorStationPoint(node));
  }
  const groups = new Map();
  for (const line of lines) {
    line.stationIds.forEach((id, i) => {
      if (i === 0) return;
      const from = line.stationIds[i - 1];
      const [u, v] = from < id ? [from, id] : [id, from];
      if (!points.has(u) || !points.has(v)) return;
      const key = trackKey(u, v);
      const control = line.controls?.[key] ?? null;
      // 同站对但控制点不同的轨道不是同一条几何，不能一起偏移；与运行态分组一致。
      const groupKey = `${key}|${control ? `${control.x},${control.y}` : ''}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = { key, a: points.get(u), b: points.get(v), entries: [] };
        groups.set(groupKey, group);
      }
      if (!group.entries.some(entry => entry.line === line)) group.entries.push({ line, from, to: id });
    });
  }
  const segments = [];
  for (const { key, a, b, entries } of groups.values()) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const distance = Math.hypot(dx, dy);
    if (!distance) continue;
    entries.forEach(({ line, from, to }, i) => {
      const offset = (i - (entries.length - 1) / 2) * 4 * unit;
      const control = line.controls?.[key] ?? null;
      const curve = createCurve(a, b, control);
      let pa, pb, polyline;
      if (control) {
        polyline = curve.points.map((_, index) => {
          const p = curvePointAt(curve, curve.lengths[index], offset);
          return { x: p.x, y: p.y };
        });
        pa = polyline[0];
        pb = polyline.at(-1);
      } else {
        // 直线保持原有的端点算法，共享偏移的数值与既有测试完全一致。
        const ox = -dy / distance * offset, oy = dx / distance * offset;
        pa = { x: a.x + ox, y: a.y + oy };
        pb = { x: b.x + ox, y: b.y + oy };
        polyline = [pa, pb];
      }
      segments.push({
        line, key, from, to, control, curve, offset,
        origin: { a, b },
        a: pa, b: pb, points: polyline
      });
    });
  }
  return { points, segments };
}

// 选中区段的曲线信息：道路没有偏移，轨道沿用共享区段的偏移量。
export function segmentGeometry(segment, { nodes, roads = [], stations = [], lines = [] }, unit = 0) {
  if (!segment) return null;
  const byId = nodes instanceof Map ? nodes : new Map(nodes.map(n => [n.id, n]));
  if (segment.kind === 'road') {
    const road = roads.find(r => r.id === segment.id);
    const a = road && byId.get(road.from);
    const b = road && byId.get(road.to);
    if (!a || !b) return null;
    const control = road.control ?? null;
    return { a, b, offset: 0, control, curve: createCurve(a, b, control) };
  }
  if (segment.kind !== 'track') return null;
  const { segments } = metroTrackGeometry(byId, stations, lines, unit);
  const found = segments.find(s => s.line.id === segment.lineId && s.key === segment.key);
  if (!found) return null;
  return { a: found.origin.a, b: found.origin.b, offset: found.offset, control: found.control, curve: found.curve };
}

function withRoadControl(road, control) {
  const next = { ...road };
  if (control) next.control = control;
  else delete next.control;
  return next;
}

function withLineControl(line, key, control) {
  const controls = { ...(line.controls ?? {}) };
  if (control) controls[key] = control;
  else delete controls[key];
  const next = { ...line };
  if (Object.keys(controls).length) next.controls = controls;
  else delete next.controls;
  return next;
}

export function drawEditorOverlay(ctx, preview, scale) {
  const {
    nodes, roads, stations = [], lines = [], river, homes = new Set(), works = new Set(),
    roadId, nodeId, lineId, roadStart, drawing, errorRoadId, errorNodeId, errorStationId, errorLineId, tool,
    layer = 'road', segment = null, curveDrag = null, stationExits = new Map()
  } = preview;
  const px = 1 / scale;
  const metroLayer = layer === 'metro';
  const metroMode = metroLayer || tool === 'line';
  const selectedStops = metroMode ? lines.find(line => line.id === lineId)?.stationIds : null;

  // 拖动手柄时用预览控制点重算曲线，不改草稿。
  const previewRoads = curveDrag && segment?.kind === 'road'
    ? roads.map(r => r.id === segment.id ? withRoadControl(r, curveDrag.control) : r)
    : roads;
  const previewLines = curveDrag && segment?.kind === 'track'
    ? lines.map(l => l.id === segment.lineId ? withLineControl(l, segment.key, curveDrag.control) : l)
    : lines;

  const drawRoad = (r) => {
    const a = nodes.get(r.from);
    const b = nodes.get(r.to);
    if (!a || !b) return;
    const highlighted = r.id === roadId || r.id === errorRoadId;
    const width = Math.max((ROAD_SPEC[r.roadClass]?.width || 18) * 0.58, 3 * px);
    const points = roadCurvePoints(a, b, r.control);
    strokePoints(ctx, points, width + (highlighted ? 4 : 2) * px,
      r.id === errorRoadId ? '#f87171' : highlighted ? '#fbbf24' : '#132337');
    strokePoints(ctx, points, width, EDITOR_ROAD_COLORS[r.roadClass]);
    ctx.setLineDash(r.walkable ? [4 * px, 4 * px] : []);
    strokePoints(ctx, points, px, r.walkable ? '#81a3b8' : '#a9a2c2');
    ctx.setLineDash([]);
  };

  drawRiver(ctx, river);
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // 切到地铁图层时道路退成暗化底图，轨道和车站保持原样。
  ctx.globalAlpha = metroLayer ? 0.38 : 1;
  for (const road of previewRoads) if (road.id !== roadId && road.id !== errorRoadId) drawRoad(road);
  for (const road of previewRoads) if (road.id === roadId || road.id === errorRoadId) drawRoad(road);
  ctx.globalAlpha = 1;

  const { points: trackPoints, segments } = metroTrackGeometry(nodes, stations, previewLines, px);
  // 编辑器同样只画“站厅锚点 → 实际街角出口”的地下连线。
  ctx.setLineDash([1.2 * px, 3 * px]);
  for (const station of stations) {
    const p = trackPoints.get(station.id);
    if (!p) continue;
    for (const exit of stationExits.get(station.id) || []) {
      strokeSegment(ctx, exit, p, px, 'rgba(89,121,143,.45)');
    }
  }
  ctx.setLineDash([]);
  const memberships = new Map();
  for (const line of previewLines) {
    line.stationIds.forEach((id, i) => {
      if (!memberships.has(id)) memberships.set(id, []);
      memberships.get(id).push({ line, number: i + 1 });
    });
  }
  for (const track of segments) {
    const { line, points } = track;
    const active = line.id === lineId;
    const invalid = line.id === errorLineId;
    const picked = segment?.kind === 'track' && segment.lineId === line.id && segment.key === track.key;
    if (picked) strokePoints(ctx, points, 10 * px, 'rgba(251,191,36,.35)');
    strokePoints(ctx, points, (active || invalid || picked ? 6 : 4) * px,
      invalid ? '#f87171' : active || picked ? '#e2e8f0' : '#102338');
    strokePoints(ctx, points, (active || picked ? 3.5 : 2.5) * px, line.color);
  }

  if (drawing) {
    const { kind, from, point, roadClass, snapped } = drawing;
    const color = kind === 'road' ? '#7dd3fc' : drawing.color;
    const width = kind === 'road' ? Math.max(3 * px, 0.58 * ROAD_SPEC[roadClass].width) : 4 * px;
    ctx.globalAlpha = snapped ? 0.9 : 0.65;
    ctx.setLineDash([6 * px, 5 * px]);
    strokeSegment(ctx, from, point, width, color);
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  ctx.globalAlpha = metroLayer ? 0.7 : 1;
  for (const n of nodes.values()) {
    const active = n.id === nodeId || n.id === errorNodeId;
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
  ctx.globalAlpha = 1;

  const drawHandle = (point, color, radius = 8) => {
    ctx.beginPath();
    ctx.arc(point.x, point.y, radius * px, 0, Math.PI * 2);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5 * px;
    ctx.stroke();
  };
  if (roadStart) drawHandle(roadStart, '#fbbf24');
  if (drawing) {
    const color = drawing.color ?? '#7dd3fc';
    drawHandle(drawing.from, color);
    drawHandle(drawing.point, drawing.snapped ? '#f8fafc' : color, drawing.snapped ? 10 : 5);
  }

  for (const station of stations) {
    const p = trackPoints.get(station.id);
    if (!p) continue;
    const served = memberships.get(station.id) || [];
    const order = served.find(x => x.line.id === lineId)?.number;
    const terminal = station.id === selectedStops?.[0] || station.id === selectedStops?.at(-1);
    if (terminal) drawHandle(p, '#fbbf24', 12);
    const r = (order != null ? 8 : metroMode ? 6 : 4.5) * px;
    ctx.strokeStyle = station.id === errorStationId ? '#f87171'
      : order != null ? '#fbbf24' : served.length > 1 ? '#f1f5f9' : served[0]?.line.color ?? '#94a3b8';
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

    // 街角出口与运行图一致；草稿移动/改路后重新发布预览即可刷新。
    const exits = stationExits.get(station.id) || [];
    for (const exit of exits) {
      ctx.beginPath();
      ctx.arc(exit.x, exit.y, 2.2 * px, 0, Math.PI * 2);
      ctx.fillStyle = '#0b1728';
      ctx.fill();
      ctx.strokeStyle = served[0]?.line.color ?? '#94a3b8';
      ctx.lineWidth = 1.2 * px;
      ctx.stroke();
    }
  }

  // 曲率手柄：画在选中区段轨迹的中点，拖动时显示实际曲线和控制点辅助线。
  if (segment) {
    const info = segmentGeometry(segment, {
      nodes, roads: previewRoads, stations, lines: previewLines
    }, px);
    if (info) {
      const mid = curvePointAt(info.curve, info.curve.length / 2, info.offset);
      if (info.control) {
        ctx.setLineDash([3 * px, 3 * px]);
        strokeSegment(ctx, info.a, info.control, px, 'rgba(251,191,36,.6)');
        strokeSegment(ctx, info.control, info.b, px, 'rgba(251,191,36,.6)');
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.rect(info.control.x - 3 * px, info.control.y - 3 * px, 6 * px, 6 * px);
        ctx.fillStyle = '#0b1728';
        ctx.fill();
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 1.5 * px;
        ctx.stroke();
      }
      const dragging = !!curveDrag;
      ctx.beginPath();
      ctx.arc(mid.x, mid.y, (dragging ? 9 : 7.5) * px, 0, Math.PI * 2);
      ctx.fillStyle = dragging ? '#fbbf24' : 'rgba(11,23,40,.92)';
      ctx.fill();
      ctx.strokeStyle = dragging ? '#f8fafc' : '#fbbf24';
      ctx.lineWidth = 2 * px;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(mid.x, mid.y, 2 * px, 0, Math.PI * 2);
      ctx.fillStyle = dragging ? '#0b1728' : '#fbbf24';
      ctx.fill();
    }
  }
  ctx.restore();
}
