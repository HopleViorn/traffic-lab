import { MARGIN, ROAD_SPEC } from '../simulation/constants.js';
import { controlKey, createCurve, cubicControls, curvePointAt, trackKey } from '../simulation/geometry.js';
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
      const groupKey = `${key}|${controlKey(control)}`;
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

export function curveHandles(a, b, control, unit, offset = 0) {
  const points = cubicControls(a, b, control);
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const nx = (a.y - b.y) / length;
  const ny = (b.x - a.x) / length;
  const spread = 18 * unit * Math.max(0, 1 - length / (96 * unit));
  return points.map((point, index) => {
    const screenOffset = offset + (index === 0 ? -spread : spread);
    return { x: point.x + nx * screenOffset, y: point.y + ny * screenOffset };
  });
}

function drawCurveHandles(ctx, a, b, control, unit, offset, active) {
  const handles = curveHandles(a, b, control, unit, offset);
  const tangents = cubicControls(a, b, control);
  for (const [index, point] of handles.entries()) {
    const tangent = tangents[index];
    ctx.setLineDash([3 * unit, 3 * unit]);
    strokeSegment(ctx, index === 0 ? a : b, tangent, 1.5 * unit, 'rgba(251,191,36,.75)');
    if (Math.hypot(tangent.x - point.x, tangent.y - point.y) > 2 * unit) {
      strokeSegment(ctx, tangent, point, unit, 'rgba(251,191,36,.55)');
    }
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(point.x, point.y, (active === index ? 10 : 8) * unit, 0, Math.PI * 2);
    ctx.fillStyle = active === index ? '#fbbf24' : '#0b1728';
    ctx.fill();
    ctx.strokeStyle = active === index ? '#f8fafc' : '#fbbf24';
    ctx.lineWidth = 2 * unit;
    ctx.stroke();
  }
}

// 草稿路径的虚线预览：钢笔草稿与拖放新建共用，只画线不画手柄（手柄由调用方另外绘制）。
function strokePathDraft(ctx, pathDraft, px) {
  const { kind, points, controls = [], roadClass, classes = [], handleIndex } = pathDraft;
  const color = pathDraft.color || (kind === 'road' ? '#7dd3fc' : '#34d399');
  for (let i = 0; i < points.length - 1; i++) {
    // 每段可能因两端层级被自动转换（地面接高架 → 匝道），宽度按实际等级画。
    const segmentClass = classes[i] ?? roadClass;
    const width = kind === 'road'
      ? Math.max(3 * px, 0.58 * (ROAD_SPEC[segmentClass]?.width ?? ROAD_SPEC.local.width))
      : 4 * px;
    const curve = roadCurvePoints(points[i], points[i + 1], controls[i]);
    strokePoints(ctx, curve, width + 3 * px, '#0b1728');
    ctx.setLineDash([7 * px, 4 * px]);
    strokePoints(ctx, curve, width, i === handleIndex ? '#fbbf24' : color);
    ctx.setLineDash([]);
  }
}

// 草稿道路的横断面宽：按实际车道数和等级车道宽计算，少车道道路不再沿用默认全宽。
function draftRoadWidth(roadClass, lanes) {
  const spec = ROAD_SPEC[roadClass] ?? ROAD_SPEC.local;
  const count = Math.max(1, Math.min(spec.lanes, Math.round(lanes ?? spec.lanes) || 1));
  return 2 * count * spec.laneWidth;
}

export function drawEditorOverlay(ctx, preview, scale) {
  const {
    nodes, roads, stations = [], lines = [], river, homes = new Set(), works = new Set(),
    roadId, nodeId, lineId, pathDraft, hover, errorRoadId, errorNodeId, errorStationId, errorLineId,
    layer = 'road', segment = null, curveEditing = false, curveChanges = [], activeHandle, movingNode,
    movingNodeOrigin, stationExits = new Map()
  } = preview;
  const px = 1 / scale;
  const metroLayer = layer === 'metro';
  const metroMode = metroLayer || pathDraft?.kind === 'line';
  const selectedStops = metroMode ? lines.find(line => line.id === lineId)?.stationIds : null;

  let previewRoads = roads;
  let previewLines = lines;
  for (const change of curveChanges) {
    if (change.kind === 'road') {
      previewRoads = previewRoads.map(r => r.id === change.id ? withRoadControl(r, change.control) : r);
    } else {
      const key = trackKey(change.from, change.to);
      previewLines = previewLines.map(l => l.id === change.lineId ? withLineControl(l, key, change.control) : l);
    }
  }

  if (movingNodeOrigin && nodes.has(nodeId)) {
    const node = nodes.get(nodeId);
    const dx = node.x - movingNodeOrigin.x;
    const dy = node.y - movingNodeOrigin.y;
    const movedControl = (control, index) => control.map((point, i) => i === index
      ? { x: point.x + dx, y: point.y + dy } : point);
    previewRoads = previewRoads.map(road => {
      const index = road.from === nodeId ? 0 : road.to === nodeId ? 1 : -1;
      return index >= 0 && Array.isArray(road.control) ? withRoadControl(road, movedControl(road.control, index)) : road;
    });
    const station = stations.find(s => s.nodeId === nodeId);
    if (station) {
      previewLines = previewLines.map(line => {
        let next = line;
        for (const [key, control] of Object.entries(line.controls ?? {})) {
          const index = key.split(':').indexOf(String(station.id));
          if (index >= 0 && Array.isArray(control)) next = withLineControl(next, key, movedControl(control, index));
        }
        return next;
      });
    }
  }

  const drawRoad = (r) => {
    const a = nodes.get(r.from);
    const b = nodes.get(r.to);
    if (!a || !b) return;
    const highlighted = r.id === roadId || r.id === errorRoadId;
    const width = Math.max(0.58 * draftRoadWidth(r.roadClass, r.lanes), 3 * px);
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
    const ids = line.stationIds;
    // 闭合环路上首站同时出现在首尾：跳过末尾重复的那一份，避免同一个站显示两个序号。
    const loop = ids.length > 2 && ids[0] === ids.at(-1);
    ids.forEach((id, i) => {
      if (loop && i === ids.length - 1) return;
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

  if (pathDraft) strokePathDraft(ctx, pathDraft, px);
  // 鼠标悬停的半透明预测：下一步会新增的路段 / 路口 / 车站。
  if (hover) {
    const color = hover.valid
      ? (hover.mode === 'metro' ? (hover.color || '#34d399') : '#7dd3fc')
      : '#f87171';
    for (const segment of hover.segments ?? []) {
      const segmentClass = segment.roadClass ?? hover.roadClass;
      const width = hover.mode === 'metro' ? 4 * px
        : Math.max(3 * px, 0.58 * (ROAD_SPEC[segmentClass]?.width ?? ROAD_SPEC.local.width));
      // 联动会改到上一段：用琥珀色区分，提示这条已有路段也会跟着变。
      const stroke = segment.linked ? '#fbbf24' : color;
      ctx.save();
      ctx.globalAlpha = segment.linked ? 0.55 : 0.5;
      ctx.setLineDash([6 * px, 5 * px]);
      strokePoints(ctx, roadCurvePoints(segment.from, segment.to, segment.control ?? null), width, stroke);
      ctx.restore();
    }
    const radius = (hover.station || hover.nodeId != null ? 9 : 6) * px;
    ctx.save();
    ctx.globalAlpha = 0.9;
    ctx.beginPath();
    ctx.arc(hover.point.x, hover.point.y, radius, 0, Math.PI * 2);
    ctx.globalAlpha = 0.16;
    ctx.fillStyle = color;
    ctx.fill();
    ctx.globalAlpha = 0.9;
    ctx.setLineDash([3 * px, 3 * px]);
    ctx.lineWidth = 1.5 * px;
    ctx.strokeStyle = color;
    ctx.stroke();
    ctx.restore();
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

  if (movingNode && nodes.has(nodeId)) drawHandle(nodes.get(nodeId), '#fbbf24', 15);
  if (pathDraft) {
    const { points, controls, handleIndex } = pathDraft;
    const color = pathDraft.color || (pathDraft.kind === 'road' ? '#7dd3fc' : '#34d399');
    points.forEach((point, index) => drawHandle(point, index === points.length - 1 ? '#fbbf24' : color, 8));
    if (points[handleIndex] && points[handleIndex + 1]) {
      drawCurveHandles(ctx, points[handleIndex], points[handleIndex + 1], controls[handleIndex], px, 0, pathDraft.activeHandle);
    }
  }
  if (curveEditing && segment) {
    const info = segmentGeometry(segment, { nodes, roads: previewRoads, stations, lines: previewLines }, px);
    if (info) drawCurveHandles(ctx, info.a, info.b, info.control, px, info.offset, activeHandle);
  }
  ctx.restore();
}
