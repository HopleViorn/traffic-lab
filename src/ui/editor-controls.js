import { ROAD_DEFAULT_SPEEDS, ROAD_SPEC, isGroundRoadClass } from '../simulation/constants.js';
import { bezierPoint, closestCurveParameter, createCurve, cubicControls, trackKey } from '../simulation/geometry.js';
import {
  buildEditedNetwork, createNetworkEditor, resolveRoadClass, roadSpeedLimit
} from '../simulation/network-editor.js';
import { draftStationExitsForStations } from '../simulation/walk.js';
import {
  curveHandles, draftBounds, editorStationPoint, metroTrackGeometry, roadCurvePoints, segmentGeometry
} from '../render/editor-overlay.js';

// ---------- 纯函数：路径顺接与端点联动（可单独测试） ----------

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mix = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const unit = (x, y) => {
  const length = Math.hypot(x, y);
  return length > 1e-9 ? { x: x / length, y: y / length } : null;
};
const samePoint = (a, b, eps = 1e-6) => !!a && !!b && Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps;
const clonePair = control => [{ x: control[0].x, y: control[0].y }, { x: control[1].x, y: control[1].y }];
const sameControlValue = (a, b) => {
  if (a == null || b == null) return a == null && b == null;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  return Array.isArray(a)
    ? a.length === b.length && a.every((point, i) => samePoint(point, b[i], 1e-6))
    : samePoint(a, b, 1e-6);
};

// 手柄长度保持在弦长的合理区间内，避免提交时弯得太急或自交。
const clampHandle = (length, chord) => {
  const base = chord > 1e-9 ? chord : 1;
  const value = Number.isFinite(length) && length > 1e-9 ? length : base / 3;
  return Math.min(Math.max(value, base * 0.05), base * 1.5);
};

export function defaultControl(a, b) {
  return [mix(a, b, 1 / 3), mix(a, b, 2 / 3)];
}

// 两个控制点都落在弦上时曲线就是直线，提交时按 null 处理。
export function isStraightControl(a, b, control, eps = 0.5) {
  if (!control) return true;
  const length = dist(a, b);
  if (length < 1e-9) return false;
  const ux = (b.x - a.x) / length;
  const uy = (b.y - a.y) / length;
  let previous = 0;
  for (const point of Array.isArray(control) ? control : [control]) {
    const dx = point.x - a.x;
    const dy = point.y - a.y;
    const along = dx * ux + dy * uy;
    const across = Math.abs(dx * uy - dy * ux);
    if (across > eps || along < previous || along > length) return false;
    previous = along;
  }
  return true;
}

/**
 * 连续绘制的自动顺接：中间锚点两侧的手柄共线。
 * 上一段末端手柄被手动摆过时沿用它的切线方向，否则取前后方向的角平分；
 * 手柄长度保留，只旋转方向。
 */
export function smoothPathControls(points, controls = []) {
  const out = [];
  for (let i = 0; i < points.length - 1; i++) {
    const control = controls[i];
    out.push(Array.isArray(control) ? clonePair(control) : defaultControl(points[i], points[i + 1]));
  }
  for (let j = 1; j < points.length - 1; j++) {
    const prev = points[j - 1];
    const at = points[j];
    const next = points[j + 1];
    const incoming = unit(at.x - prev.x, at.y - prev.y);
    const outgoing = unit(next.x - at.x, next.y - at.y);
    if (!incoming || !outgoing) continue;
    const before = out[j - 1];
    const after = out[j];
    const explicit = !samePoint(before[1], mix(prev, at, 2 / 3), 0.5);
    const fromHandle = unit(at.x - before[1].x, at.y - before[1].y);
    const average = unit(incoming.x + outgoing.x, incoming.y + outgoing.y);
    // 接近 180° 回头时角平分退化成零向量：改用驶入方向的一侧法线，
    // 仍画出一条紧凑的 U 形曲线，而不是把相邻两段退回直线。
    const dot = incoming.x * outgoing.x + incoming.y * outgoing.y;
    const cross = incoming.x * outgoing.y - incoming.y * outgoing.x;
    const fallback = cross >= 0
      ? { x: -incoming.y, y: incoming.x }
      : { x: incoming.y, y: -incoming.x };
    const dir = (explicit && fromHandle) || (dot < -0.98 ? fallback : average) || fallback;
    const lenBefore = clampHandle(dist(before[1], at), dist(prev, at));
    const lenAfter = clampHandle(dist(after[0], at), dist(at, next));
    before[1] = { x: at.x - dir.x * lenBefore, y: at.y - dir.y * lenBefore };
    after[0] = { x: at.x + dir.x * lenAfter, y: at.y + dir.y * lenAfter };
  }
  return out.map((pair, i) => (isStraightControl(points[i], points[i + 1], pair) ? null : pair));
}

/**
 * 拖动草稿某一段的手柄：手柄落在中间锚点上时，相邻段同一锚点的手柄保持共线。
 */
export function withDraftHandle(points, controls, segIndex, handleIndex, point) {
  const out = [];
  for (let i = 0; i < points.length - 1; i++) {
    const control = controls[i];
    out.push(Array.isArray(control) ? clonePair(control) : defaultControl(points[i], points[i + 1]));
  }
  if (!out[segIndex]) return controls;
  out[segIndex][handleIndex] = { x: point.x, y: point.y };
  const junction = handleIndex === 0
    ? (segIndex > 0 ? segIndex : -1)
    : (segIndex < points.length - 2 ? segIndex + 1 : -1);
  if (junction >= 0) {
    const at = points[junction];
    const dir = unit(point.x - at.x, point.y - at.y);
    // 联动把手柄摆到锚点另一侧；若邻段在该锚点的走向与这个方向相反，
    // 联动手柄会把邻段扭成尖点，这时保持邻段原样。
    const neighborSeg = handleIndex === 0 ? segIndex - 1 : segIndex + 1;
    const travel = handleIndex === 0 ? dir : (dir && { x: -dir.x, y: -dir.y });
    const neighborDir = handleIndex === 0
      ? unit(at.x - points[neighborSeg].x, at.y - points[neighborSeg].y)
      : unit(points[neighborSeg + 1].x - at.x, points[neighborSeg + 1].y - at.y);
    if (dir && travel && neighborDir && travel.x * neighborDir.x + travel.y * neighborDir.y > -0.2) {
      const neighborHandle = handleIndex === 0 ? 1 : 0;
      const chord = dist(points[neighborSeg], points[neighborSeg + 1]);
      const length = clampHandle(dist(out[neighborSeg][neighborHandle], at), chord);
      out[neighborSeg][neighborHandle] = { x: at.x - dir.x * length, y: at.y - dir.y * length };
    }
  }
  return out.map((pair, i) => (isStraightControl(points[i], points[i + 1], pair) ? null : pair));
}

const changeOf = (target, control) => (target.kind === 'road'
  ? { kind: 'road', id: target.id, control }
  : {
    kind: 'track', lineId: target.lineId,
    from: Math.min(target.from, target.to), to: Math.max(target.from, target.to), control
  });

const stationPointOf = (context, stationId) => {
  const station = context.stations.find(s => s.id === stationId);
  const node = station && context.nodes.find(n => n.id === station.nodeId);
  return node ? editorStationPoint(node) : null;
};

// 目标区段两端的规范坐标：道路按 from→to，轨道按站 ID 小→大。
function targetEnds(target, context) {
  if (target.kind === 'road') {
    const road = context.roads.find(r => r.id === target.id);
    if (!road) return null;
    const a = context.nodes.find(n => n.id === road.from);
    const b = context.nodes.find(n => n.id === road.to);
    return a && b ? { a, b } : null;
  }
  if (target.kind !== 'track') return null;
  const a = stationPointOf(context, Math.min(target.from, target.to));
  const b = stationPointOf(context, Math.max(target.from, target.to));
  return a && b ? { a, b } : null;
}

/**
 * 共有端点上的邻段：道路只在“该路口只有两条道路”时联动（分叉口不动），
 * 轨道只在同一条线路的相邻区段之间联动（端点站没有邻段）。
 */
export function neighborAt(target, context, endIndex) {
  if (target.kind === 'road') {
    const road = context.roads.find(r => r.id === target.id);
    if (!road) return null;
    const nodeId = endIndex === 0 ? road.from : road.to;
    const others = context.roads.filter(r => r.id !== road.id && (r.from === nodeId || r.to === nodeId));
    if (others.length !== 1) return null;
    const other = others[0];
    const a = context.nodes.find(n => n.id === other.from);
    const b = context.nodes.find(n => n.id === other.to);
    if (!a || !b) return null;
    return {
      target: { kind: 'road', id: other.id }, a, b, control: other.control ?? null,
      index: other.from === nodeId ? 0 : 1
    };
  }
  if (target.kind !== 'track') return null;
  const line = context.lines.find(l => l.id === target.lineId);
  if (!line) return null;
  const lo = Math.min(target.from, target.to);
  const hi = Math.max(target.from, target.to);
  const stationId = endIndex === 0 ? lo : hi;
  const otherEnd = endIndex === 0 ? hi : lo;
  const ids = line.stationIds;
  // 闭合环路上首站同时出现在首尾两个下标，逐个下标取前后邻站才不会漏掉闭合段。
  const adjacent = [];
  for (let i = 0; i < ids.length; i++) {
    if (ids[i] !== stationId) continue;
    if (i > 0) adjacent.push(ids[i - 1]);
    if (i < ids.length - 1) adjacent.push(ids[i + 1]);
  }
  // 同一线路上与该站相邻、且不是当前区段另一端的区段。
  const neighbor = adjacent.find(id => id != null && id !== otherEnd);
  if (neighbor == null) return null;
  const nlo = Math.min(stationId, neighbor);
  const nhi = Math.max(stationId, neighbor);
  const a = stationPointOf(context, nlo);
  const b = stationPointOf(context, nhi);
  if (!a || !b) return null;
  const key = trackKey(nlo, nhi);
  return {
    target: { kind: 'track', lineId: line.id, from: nlo, to: nhi, key }, a, b,
    control: line.controls?.[key] ?? null, index: nlo === stationId ? 0 : 1
  };
}

/**
 * 生成 updateCurves 形状的变更：当前段 + （可选）被拖动手柄那一端的邻段，
 * 邻段手柄与当前段手柄在共有端点处共线、长度保持不变。
 */
export function linkedCurveChanges(target, control, context, { link = true, index = null } = {}) {
  const changes = [changeOf(target, control)];
  if (!link || !Array.isArray(control) || (index !== 0 && index !== 1)) return changes;
  const ends = targetEnds(target, context);
  if (!ends) return changes;
  const anchor = index === 0 ? ends.a : ends.b;
  const dir = unit(control[index].x - anchor.x, control[index].y - anchor.y);
  if (!dir) return changes;
  const neighbor = neighborAt(target, context, index);
  if (!neighbor) return changes;
  const pair = cubicControls(neighbor.a, neighbor.b, neighbor.control);
  const length = clampHandle(dist(pair[neighbor.index], anchor), dist(neighbor.a, neighbor.b));
  pair[neighbor.index] = { x: anchor.x - dir.x * length, y: anchor.y - dir.y * length };
  changes.push(changeOf(neighbor.target, pair));
  return changes;
}

// ---------- 编辑器 ----------

const ROAD_LABELS = {
  local: '支路', collector: '次干路', arterial: '主干路', expressway: '快速路', ramp: '匝道'
};
const PREVIEW_COLORS = ['#34d399', '#fb7185', '#fbbf24', '#60a5fa', '#fb923c', '#c084fc', '#22d3ee', '#f472b6'];
const kmh = speed => Number((speed * 3.6).toFixed(9));
const nodeRadius = ev => ev.pointerType === 'touch' ? 16 : 10;
const snapRadius = ev => ev.shiftKey ? 0 : ev.pointerType === 'touch' ? 9 : 6;
const handleRadius = ev => ev.pointerType === 'touch' ? 22 : 14;
const pickRadius = ev => ev.pointerType === 'touch' ? 13 : 9;

function segmentDistance(x, y, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / lengthSquared)) : 0;
  return Math.hypot(x - a.x - t * dx, y - a.y - t * dy);
}

function polylineDistance(x, y, points) {
  let best = Infinity;
  for (let i = 1; i < points.length; i++) {
    best = Math.min(best, segmentDistance(x, y, points[i - 1], points[i]));
  }
  return best;
}

// 草稿里的连接道路数；三臂及以上地面路口按规则强制设信号灯，编辑面板不能关闭。
function draftNodeDegree(draft, id) {
  let degree = 0;
  for (const road of draft.roads) {
    if (road.from === id) degree++;
    if (road.to === id) degree++;
  }
  return degree;
}

export function installEditorControls({ canvas, scene, getDefinition, onEnter, onApply, onClose }) {
  const $ = id => document.getElementById(id);
  const entry = $('editNetwork');
  const panel = $('networkEditor');
  const tools = $('editorTools');
  const layers = $('editorLayers');
  const layerToggle = $('editorLayerToggle');
  const layerIcon = $('editorLayerIcon');
  const layerLabel = $('editorLayerLabel');
  const hint = $('editorHint');
  const roadDrawing = $('roadDrawing');
  const drawClass = $('drawRoadClass');
  const drawSpeed = $('drawRoadSpeed');
  const buildModeBar = $('buildMode');
  const lineStyleBar = $('lineStyle');
  const nodeForm = $('nodeProperties');
  const signalField = $('nodeSignalized');
  const signalNote = $('nodeSignalNote');
  const expressField = $('nodeExpress');
  const homeField = $('nodeHome');
  const workField = $('nodeWork');
  const roadForm = $('roadProperties');
  const classField = $('roadClass');
  const speedField = $('roadSpeed');
  const walkField = $('roadWalkable');
  const lineForm = $('lineProperties');
  const lineName = $('lineName');
  const lineColor = $('lineColor');
  const lineTrainCount = $('lineTrainCount');
  const contextBar = $('editorContext');
  const contextStatus = $('editorStatus');
  const contextActions = contextBar.querySelector('.ctx-actions');
  const propertiesPanel = $('editorProperties');
  const propertiesTitle = $('editorPropertiesTitle');
  const closeProperties = $('closeProperties');
  const toggle = $('toggleEditor');
  const undo = $('editorUndo');
  const redo = $('editorRedo');
  const apply = $('editorApply');
  const dirtyDot = $('editorDirtyDot');
  const selection = $('editorSelection');
  const errorBox = $('editorError');
  let editor = null;
  let applying = false;
  let tool = 'select';
  let layer = 'road';
  let layerMenuOpen = false;
  let selected = null;
  // 当前高亮的区段：{ kind: 'road', id } 或 { kind: 'track', lineId, key, from, to }。
  let segment = null;
  // 显式子模式：null | 'move'（可连续拖动改位置）| 'curve'（显示两个切线手柄）。
  let mode = null;
  // 钢笔草稿：{ kind, anchors:[{point,nodeId,stationId}], controls:[pair|null], roadClass, lineId, color, stashed }
  let draft = null;
  let curveLink = true;
  // 属性浮层按需打开，避免选中对象时侧栏和底栏同时被表单撑开。
  let propertiesOpen = false;
  // 建造模式只影响道路工具：chain 一笔多段，single 每次一段（配 lineStyle 曲线 / 直线）。
  let buildMode = 'chain';
  // 绘制道路等级：按钮组直接展开，不再用下拉菜单。
  let drawRoadClass = 'local';
  let lineStyle = 'curve';
  let drag = null;
  let error = null;
  let lineSnapshot = null;
  let exitCache = null;
  // 鼠标悬停预览：{ sx, sy, shiftKey }，仅用于「下一步会建什么」的半透明预测。
  let hover = null;
  let hoverFrame = 0;
  // 连续绘制时双击完成：记录上一次点击的位置与时间。
  let lastTap = null;

  function stationExits(d, nodes = d.nodes) {
    if (nodes !== d.nodes) return draftStationExitsForStations(nodes, d.roads, d.stations);
    if (exitCache?.nodes !== nodes || exitCache.roads !== d.roads || exitCache.stations !== d.stations) {
      exitCache = { nodes, roads: d.roads, stations: d.stations,
        exits: draftStationExitsForStations(nodes, d.roads, d.stations) };
    }
    return exitCache.exits;
  }

  // 全图范围只跟已提交的草稿几何走，拖动预览期间不随指针变化。
  function committedBounds(d) {
    const nodes = new Map(d.nodes.map(n => [n.id, n]));
    const extra = [];
    for (const r of d.roads) {
      if (!r.control) continue;
      const a = nodes.get(r.from), b = nodes.get(r.to);
      if (a && b) extra.push(...roadCurvePoints(a, b, r.control));
    }
    const { segments } = metroTrackGeometry(d.nodes, d.stations, d.lines, 0);
    for (const track of segments) if (track.control) extra.push(...track.points);
    return draftBounds(d.nodes, extra);
  }

  function draftPreview() {
    // 暂存的草稿不画预览，避免暂存路径仍显示可拖手柄。
    if (!draft || draft.stashed) return null;
    const points = draft.anchors.map(anchor => anchor.point);
    const dragging = drag?.kind === 'draft-handle';
    return {
      kind: draft.kind,
      points,
      controls: dragging && drag.controls ? drag.controls : draft.controls,
      classes: draft.kind === 'road'
        ? points.slice(0, -1).map((_, index) => classForSegment(draft.anchors, index, draft.roadClass))
        : undefined,
      roadClass: draft.roadClass,
      color: draft.color ?? undefined,
      handleIndex: points.length >= 2 && (draft.kind !== 'road' || lineStyle === 'curve')
        ? points.length - 2 : undefined,
      activeHandle: dragging ? drag.index : undefined
    };
  }

  // 端点已知层级：已有路口看 express，落在道路上随该道路，新建点为 null（由等级决定）。
  function anchorLayer(anchor) {
    if (!anchor) return null;
    if (anchor.nodeId != null) {
      const node = editor.draft.nodes.find(n => n.id === anchor.nodeId);
      return node ? Boolean(node.express) : null;
    }
    if (anchor.road) {
      const road = editor.draft.roads.find(r => r.id === anchor.road.roadId);
      return road ? !isGroundRoadClass(road.roadClass) : null;
    }
    return null;
  }

  // 逐段解析实际落成的等级：地面接高架自动用匝道，预览宽度和提交结果一致。
  function classForSegment(anchors, index, selected) {
    const layers = [anchorLayer(anchors[index]), anchorLayer(anchors[index + 1])]
      .filter(layer => layer !== null);
    return resolveRoadClass(selected, layers);
  }

  // 鼠标悬停预测：只描述“下一步会新增什么”，不修改草稿。
  function hoverPreview() {
    if (!hover || !editor) return null;
    // 拖放续画时同样用悬停预测；其它拖动（手柄、移动）不显示。
    if (drag && drag.kind !== 'drag-path') return null;
    if (!['node', 'road', 'line'].includes(tool)) return null;
    const d = editor.draft;
    const ev = { pointerType: 'mouse', shiftKey: hover.shiftKey };
    const active = !!draft && !draft.stashed;

    // 联动开启时，新锚点会改动上一段末端手柄；预览把这些改动也一起画出来。
    const linkedSegments = (anchors, controls, target, link) => {
      const list = [];
      if (!link || anchors.length < 2) return list;
      const next = controlsForAnchors([...anchors, target], controls, draft.startTangent, true);
      for (let i = 0; i < anchors.length - 1; i++) {
        if (!sameControlValue(next[i], controls[i])) {
          list.push({
            from: anchors[i].point, to: anchors[i + 1].point, control: next[i], linked: true,
            roadClass: classForSegment(anchors, i, draft.roadClass)
          });
        }
      }
      return list;
    };

    if (tool === 'line' || (active && draft.kind === 'line')) {
      const target = metroEndpoint(d, hover.sx, hover.sy, ev);
      const from = active ? draft.anchors.at(-1) : null;
      if (!target) {
        if (!from) return null;
        return {
          mode: 'metro', point: scene.screenToWorld(hover.sx, hover.sy),
          segments: [{ from: from.point, to: scene.screenToWorld(hover.sx, hover.sy), control: null }],
          color: draft?.color, valid: false
        };
      }
      const node = d.nodes.find(n => n.id === target.nodeId);
      if (!node) return null;
      const point = editorStationPoint(node);
      const anchors = active ? draft.anchors : [];
      const repeat = anchors.some(anchor => anchor.stationId === target.stationId);
      const closing = repeat && anchors.length >= 3 && anchors[0].stationId === target.stationId;
      const valid = !(repeat && !closing);
      const segments = valid && from
        ? linkedSegments(anchors, draft.controls, { point, nodeId: node.id }, curveLink)
        : [];
      if (valid && from) {
        const control = controlsForAnchors([...anchors, { point, nodeId: node.id }],
          draft.controls, draft.startTangent, curveLink).at(-1);
        segments.push({ from: from.point, to: point, control });
      }
      return { mode: 'metro', point, segments, color: draft?.color, valid, station: true };
    }

    const target = roadEndpoint(d, hover.sx, hover.sy, ev);
    const last = active ? draft.anchors.at(-1) : null;
    // 命中草稿自己的锚点：最后一个锚点不能重复落，靠前的锚点表示从这里闭合。
    const hitIndex = active
      ? (target.anchorIndex ?? draft.anchors.findIndex(anchor => sameAnchor(anchor, target)))
      : -1;
    const anchorHit = active && hitIndex >= 0;
    const closing = anchorHit && hitIndex < draft.anchors.length - 1
      && draft.anchors.length - hitIndex >= 3;
    const duplicate = active && !closing
      && draft.anchors.some(anchor => anchor.nodeId != null && target.nodeId != null && anchor.nodeId === target.nodeId);
    let valid = tool === 'node' ? target.nodeId == null : !duplicate;
    if (active && anchorHit) {
      // 点回已有锚点只能用于闭合环路；最后一个锚点和不足三点都是无效落点。
      valid = closing;
    }
    const baseLink = lineStyle === 'curve' && curveLink;
    // 环线联动首尾曲线；ρ 形按用户要求不联动。
    const closingRing = closing && hitIndex === 0;
    const link = closing && hitIndex > 0 ? false : baseLink;
    const segments = [];
    if (active && valid) {
      const nextAnchors = [...draft.anchors, target];
      const nextControls = controlsForAnchors(nextAnchors, draft.controls, draft.startTangent, link);
      if (closingRing && link) smoothRingJunction(nextAnchors, nextControls);
      for (let i = 0; i < draft.anchors.length - 1; i++) {
        if (!sameControlValue(nextControls[i], draft.controls[i])) {
          segments.push({
            from: draft.anchors[i].point, to: draft.anchors[i + 1].point, control: nextControls[i],
            linked: true, roadClass: classForSegment(draft.anchors, i, draft.roadClass)
          });
        }
      }
      // 悬停时就按两端层级给出会落成的等级（地面接高架 → 匝道）。
      const roadClass = classForSegment(nextAnchors, nextAnchors.length - 2, draft.roadClass);
      segments.push({ from: last.point, to: target.point, control: nextControls.at(-1), roadClass });
    }
    return {
      mode: tool === 'node' ? 'node' : 'road',
      point: target.point,
      segments,
      roadClass: active ? draft.roadClass : drawRoadClass,
      valid,
      onRoad: !!target.road,
      nodeId: target.nodeId ?? null,
      anchorIndex: target.anchorIndex ?? null
    };
  }

  function publishPreview(lines = editor.draft.lines) {
    const d = editor.draft;
    const nodes = new Map(d.nodes.map(n => [n.id, n]));
    const bounds = committedBounds(d);
    const moving = drag?.kind === 'node' && drag.point;
    if (moving) nodes.set(drag.id, { ...nodes.get(drag.id), ...drag.point });
    const hoverInfo = hoverPreview();
    canvas.dataset.hover = !hoverInfo ? ''
      : !hoverInfo.valid ? 'invalid'
        : hoverInfo.station ? 'station'
          : hoverInfo.nodeId != null ? 'connect'
            : hoverInfo.anchorIndex != null ? 'connect'
              : hoverInfo.segments?.length ? 'segment' : 'point';
    scene.setEditorPreview({
      nodes, bounds, roads: d.roads, stations: d.stations, lines, river: d.river,
      stationExits: stationExits(d, moving ? nodes : d.nodes),
      homes: new Set(d.homeColumns.flat()), works: new Set(d.workColumns.flat()), tool, layer,
      nodeId: selected?.kind === 'node' ? selected.id : null,
      roadId: selected?.kind === 'road' ? selected.id : null,
      lineId: selected?.kind === 'line' ? selected.id : null,
      segment,
      curveEditing: mode === 'curve',
      curveChanges: drag?.kind === 'curve' ? drag.changes : [],
      activeHandle: drag?.kind === 'curve' ? drag.index : undefined,
      pathDraft: draftPreview(),
      hover: hoverInfo,
      movingNode: mode === 'move',
      movingNodeOrigin: moving ? drag.origin : undefined,
      errorNodeId: error?.nodeId,
      errorRoadId: error?.roadId,
      errorStationId: error?.stationId,
      errorLineId: error?.lineId
    });
  }

  function segmentLabel(target, d) {
    if (!target) return '';
    const info = segmentGeometry(target, d, 0);
    const state = info?.control ? '曲线' : '直线';
    if (target.kind === 'road') return `道路 #${target.id} · ${state}`;
    const name = id => d.stations.find(s => s.id === id)?.name ?? `#${id}`;
    return `区段 ${name(Math.min(target.from, target.to))} → ${name(Math.max(target.from, target.to))} · ${state}`;
  }

  function selectedLine() {
    return selected?.kind === 'line' ? editor.draft.lines.find(line => line.id === selected.id) : null;
  }

  function hintText() {
    if (draft && !draft.stashed) {
      const count = draft.anchors.length;
      if (draft.kind === 'road') {
        if (count < 2) return '点击地图设置下一个点';
        if (buildMode === 'single') return lineStyle === 'curve' ? '再点一个位置完成，并继续调曲线' : '再点一个位置完成本段';
        return `已落 ${count} 点 · 双击完成`;
      }
      const extend = draft.lineId != null;
      if (count < 2) return extend ? '选择要接上的下一站' : '选择线路的第一站';
      return `${extend ? '延长' : '新建'} · 已选 ${count} 站 · 双击完成`;
    }
    if (draft) return '草稿已暂存';
    if (mode === 'move') return '拖动路口调整位置';
    if (mode === 'curve') return '拖动手柄调整曲线';
    if (tool === 'node') return '点击空白添加路口 · 点击道路分段';
    if (tool === 'road') return '点击地图设置起点';
    if (tool === 'line') return '选择路口或车站作为起点';
    return '';
  }

  function contextActionsFor() {
    const actions = [];
    if (draft && !draft.stashed) {
      // 单段道路落完第二点会自动提交，不再显示容易误解的「完成」。
      if (!(draft.kind === 'road' && buildMode === 'single')) actions.push('draft-finish');
      if (draft.anchors.length) actions.push('draft-undo');
      // 曲线草稿可直接切换联动：开启时新段会带动上一段，预览用琥珀色标出。
      if (draft.kind === 'road' && lineStyle === 'curve') actions.push('curve-link');
      actions.push('draft-discard');
      return actions;
    }
    if (draft) return ['draft-resume', 'draft-discard'];
    if (mode === 'move') return ['mode-done'];
    if (mode === 'curve') return ['curve-done', 'curve-reset', 'curve-link'];
    // 处于绘制工具时，对象操作让位给绘制选项；撤销/重做仍保留在操作组里。
    if (tool !== 'select') return ['undo', 'redo'];
    if (!selected) return ['undo', 'redo'];
    if (selected.kind === 'node') {
      actions.push('move', 'properties', 'undo', 'redo', 'delete');
    } else if (selected.kind === 'road') {
      actions.push('curve', 'properties', 'undo', 'redo', 'delete');
    } else {
      const line = selectedLine();
      if (line && line.stationIds.length) actions.push('extend-head', 'extend-tail');
      if (segment?.kind === 'track' && segment.lineId === selected.id) actions.push('curve');
      actions.push('properties', 'undo', 'redo', 'delete');
    }
    return actions;
  }

  function render() {
    if (!editor) return;
    const d = editor.draft;
    const { nodes, roads, homeColumns, workColumns, lines } = d;
    const byKind = { node: nodes, road: roads, line: lines };
    const item = selected && byKind[selected.kind]?.find(candidate => candidate.id === selected.id);
    if (!item) { selected = null; segment = null; propertiesOpen = false; }
    // 撤销/重做或删改之后，选中的区段可能已经不存在。
    if (segment && !segmentGeometry(segment, d, 0)) segment = null;
    if (mode === 'curve' && !segment) mode = null;
    if (mode === 'move' && selected?.kind !== 'node') mode = null;
    if (mode) propertiesOpen = false;

    for (const btn of tools.querySelectorAll('[data-tool]')) {
      const active = btn.dataset.tool === tool;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    for (const btn of layers.querySelectorAll('[data-layer]')) {
      const active = btn.dataset.layer === layer;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    layers.hidden = !layerMenuOpen;
    layerToggle.setAttribute('aria-expanded', String(layerMenuOpen));
    layerIcon.setAttribute('href', layer === 'metro' ? '#i-train' : '#i-road');
    layerLabel.textContent = '图层';
    const layerName = layer === 'metro' ? '地铁' : '道路';
    layerToggle.title = `图层：${layerName}`;
    layerToggle.setAttribute('aria-label', `图层，当前${layerName}`);
    canvas.dataset.tool = tool;
    canvas.dataset.layer = layer;
    canvas.dataset.mode = mode || '';
    roadDrawing.hidden = !(tool === 'road' && !draft?.stashed);
    drawSpeed.textContent = `默认限速 ${kmh(ROAD_DEFAULT_SPEEDS[drawRoadClass])} km/h`;
    for (const btn of drawClass.querySelectorAll('[data-class]')) {
      const active = btn.dataset.class === drawRoadClass;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    for (const btn of buildModeBar.querySelectorAll('[data-build]')) {
      const active = btn.dataset.build === buildMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    // 线型独立于建造模式：连续和单段都能选曲线或直线。
    for (const btn of lineStyleBar.querySelectorAll('[data-style]')) {
      const active = btn.dataset.style === lineStyle;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    hint.textContent = hintText();
    errorBox.textContent = error?.message || '';
    contextStatus.hidden = !hint.textContent && !errorBox.textContent;

    let summary = '';
    let title = '属性';
    if (item && selected.kind === 'node') {
      title = `路口 #${item.id}`;
      summary = `(${Number(item.x.toFixed(1))}, ${Number(item.y.toFixed(1))})`;
    } else if (item && selected.kind === 'road') {
      title = `道路 #${item.id}`;
      summary = `${item.from} ↔ ${item.to} · ${ROAD_LABELS[item.roadClass]}`;
    } else if (item && selected.kind === 'line') {
      title = item.name;
      summary = `${item.stationIds.length} 站 · ${item.trainCount} 列车`;
      if (item.stationIds.length < 2) summary += ' · 至少需要 2 站';
      if (segment?.kind === 'track' && segment.lineId === item.id) summary += ` · ${segmentLabel(segment, d)}`;
    }
    selection.hidden = !summary;
    selection.textContent = summary;
    propertiesTitle.textContent = title;

    const showProperties = propertiesOpen && !!selected && !(draft && !draft.stashed) && !mode;
    propertiesPanel.hidden = !showProperties;
    nodeForm.hidden = !(showProperties && selected.kind === 'node');
    roadForm.hidden = !(showProperties && selected.kind === 'road');
    lineForm.hidden = !(showProperties && selected.kind === 'line');
    if (!nodeForm.hidden) {
      const forcedSignal = !item.express && draftNodeDegree(d, item.id) >= 3;
      const signalNoteText = item.express ? '高架路口不设信号灯'
        : forcedSignal ? '三臂及以上路口自动设信号，不能关闭' : '';
      signalField.checked = item.express ? false : forcedSignal || !!item.signalized;
      signalField.disabled = item.express || forcedSignal;
      signalField.title = signalNoteText;
      if (signalNote) {
        signalNote.textContent = signalNoteText;
        signalNote.hidden = !signalNoteText;
      }
      expressField.checked = !!item.express;
      homeField.checked = homeColumns.flat().includes(item.id);
      workField.checked = workColumns.flat().includes(item.id);
    }
    if (!roadForm.hidden) {
      for (const btn of classField.querySelectorAll('[data-class]')) {
        const active = btn.dataset.class === item.roadClass;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
      speedField.max = String(kmh(roadSpeedLimit(item.roadClass)));
      speedField.value = String(kmh(item.speed));
      walkField.checked = !!item.walkable;
    }
    if (lineForm.hidden) lineSnapshot = null;
    else {
      const sameLine = lineSnapshot?.id === item.id;
      if (!sameLine || lineSnapshot.name !== item.name) lineName.value = item.name;
      if (!sameLine || lineSnapshot.color !== item.color) lineColor.value = item.color;
      if (!sameLine || lineSnapshot.trainCount !== item.trainCount) lineTrainCount.value = item.trainCount;
      lineSnapshot = item;
    }

    const curveInfo = mode === 'curve' ? segmentGeometry(segment, d, 0) : null;
    const actions = contextActionsFor();
    contextBar.hidden = false;
    contextActions.hidden = !actions.length;
    for (const btn of contextBar.querySelectorAll('[data-action]')) {
      const name = btn.dataset.action;
      btn.hidden = !actions.includes(name);
      if (name === 'draft-finish') btn.disabled = (draft?.anchors.length ?? 0) < 2;
      if (name === 'curve-reset') btn.disabled = !curveInfo?.control;
      if (name === 'curve-link') btn.setAttribute('aria-pressed', String(curveLink));
      if (name === 'properties') btn.setAttribute('aria-pressed', String(propertiesOpen));
    }
    const deleteBtn = contextBar.querySelector('[data-action="delete"]');
    if (deleteBtn) {
      const target = selected?.kind === 'node' ? '路口' : selected?.kind === 'road' ? '道路' : '线路';
      deleteBtn.setAttribute('aria-label', `删除${target}`);
      deleteBtn.title = `删除${target}`;
    }
    const draftActive = !!(draft && !draft.stashed);
    undo.disabled = !editor.canUndo || draftActive;
    redo.disabled = !editor.canRedo || draftActive;
    apply.disabled = !!draft?.anchors.length;
    apply.title = apply.disabled ? '请先完成或放弃正在绘制的路径。'
      : editor.canUndo ? '应用路网（有未应用的修改）' : '应用路网';
    dirtyDot.hidden = !editor.canUndo;
    positionContextBar();
    publishPreview();
  }

  function perform(action) {
    // 局部 UI 变化（多一个锚点、选中对象）不再触发 scene.resize()：
    // 面板高度变化时重新 fit 会让地图在手机上跳动。
    drag = null;
    error = null;
    try { action(); } catch (e) { error = e; }
    render();
    if (error) revealError();
  }

  function revealError() {
    if (panel.classList.contains('collapsed')) {
      setCollapsed(false);
      scene.resize();
    }
    positionContextBar();
  }

  // 属性浮层要压在底栏上方，底栏高度会随状态行和选项变化。
  function positionContextBar() {
    const height = contextBar.hidden ? 0 : contextBar.offsetHeight;
    document.documentElement.style.setProperty('--editor-bar-h', `${height}px`);
  }

  const floatingObserver = new ResizeObserver(positionContextBar);
  floatingObserver.observe(contextBar);
  floatingObserver.observe(panel);

  function setCollapsed(collapsed) {
    panel.classList.toggle('collapsed', collapsed);
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-label', `${collapsed ? '展开' : '折叠'}路网编辑器`);
    toggle.title = `${collapsed ? '展开' : '收起'}路网编辑器`;
  }

  toggle.addEventListener('click', () => {
    layerMenuOpen = false;
    layers.hidden = true;
    setCollapsed(!panel.classList.contains('collapsed'));
    scene.resize();
  });

  function resetState() {
    tool = 'select';
    layer = 'road';
    layerMenuOpen = false;
    selected = null;
    segment = null;
    mode = null;
    draft = null;
    drag = null;
    error = null;
    curveLink = true;
    propertiesOpen = false;
    buildMode = 'chain';
    drawRoadClass = 'local';
    lineStyle = 'curve';
    lineSnapshot = null;
    exitCache = null;
    hover = null;
    if (hoverFrame) { cancelAnimationFrame(hoverFrame); hoverFrame = 0; }
  }

  function close(applied) {
    editor = null;
    resetState();
    document.body.classList.remove('is-editing');
    entry.setAttribute('aria-expanded', 'false');
    panel.hidden = true;
    contextBar.hidden = true;
    propertiesPanel.hidden = true;
    layers.hidden = true;
    positionContextBar();
    delete canvas.dataset.tool;
    delete canvas.dataset.layer;
    delete canvas.dataset.mode;
    delete canvas.dataset.hover;
    scene.setEditorPreview(null);
    onClose(applied);
    entry.focus({ preventScroll: true });
  }

  entry.addEventListener('click', () => {
    if (editor) return;
    editor = createNetworkEditor(getDefinition());
    resetState();
    onEnter();
    document.body.classList.add('is-editing');
    entry.setAttribute('aria-expanded', 'true');
    panel.hidden = false;
    contextBar.hidden = false;
    propertiesPanel.hidden = true;
    setCollapsed(false);
    render();
    positionContextBar();
    scene.fit(false);
    tools.querySelector('[data-tool="select"]').focus({ preventScroll: true });
  });

  // ---------- 工具与图层 ----------

  function nextPreviewColor() {
    const used = new Set(editor.draft.lines.map(line => line.color.toLowerCase()));
    return PREVIEW_COLORS.find(color => !used.has(color)) ?? '#34d399';
  }

  function startDraft(kind, options = {}) {
    // 开始新草稿时退出曲线编辑，避免旧手柄抢走新手势。
    mode = null;
    propertiesOpen = false;
    draft = {
      kind,
      anchors: [],
      controls: [],
      anchorHistory: [],
      roadClass: kind === 'road' ? drawRoadClass : undefined,
      lineId: options.lineId,
      color: options.color ?? nextPreviewColor(),
      startTangent: null,
      stashed: false
    };
  }

  function setTool(next) {
    mode = null;
    propertiesOpen = false;
    layerMenuOpen = false;
    // 进入绘制工具后不再保留对象操作，底栏只显示当前绘制选项。
    if (next !== 'select') { selected = null; segment = null; }
    if (draft && !draft.stashed) draft.stashed = true;
    tool = next;
    if (next === 'road' || next === 'line') {
      const kind = next;
      if (draft && draft.kind === kind && draft.lineId == null) draft.stashed = false;
      else draft = null;
    }
  }

  tools.addEventListener('click', ev => {
    const btn = ev.target.closest('[data-tool]');
    if (!editor || !btn || btn.dataset.tool === tool) return;
    perform(() => setTool(btn.dataset.tool));
  });

  // 图层只是显示 / 拾取偏好，不切换工具，也不打断草稿。
  layerToggle.addEventListener('click', () => {
    if (!editor) return;
    perform(() => { layerMenuOpen = !layerMenuOpen; });
  });

  layers.addEventListener('click', ev => {
    const btn = ev.target.closest('[data-layer]');
    if (!editor || !btn) return;
    perform(() => {
      layer = btn.dataset.layer;
      layerMenuOpen = false;
    });
  });

  // 点竖栏外的任何位置都收起图层菜单。
  document.addEventListener('pointerdown', ev => {
    if (!editor || !layerMenuOpen) return;
    if (ev.target.closest('#editorLayerToggle, #editorLayers')) return;
    layerMenuOpen = false;
    render();
  }, true);

  drawClass.addEventListener('click', ev => {
    const btn = ev.target.closest('[data-class]');
    if (!editor || !btn || btn.dataset.class === drawRoadClass) return;
    perform(() => {
      drawRoadClass = btn.dataset.class;
      if (draft?.kind === 'road') draft.roadClass = drawRoadClass;
    });
  });

  // 建造模式与线型只影响道路工具，不打断已有草稿。
  buildModeBar.addEventListener('click', ev => {
    const btn = ev.target.closest('[data-build]');
    if (!editor || !btn || btn.dataset.build === buildMode) return;
    perform(() => { buildMode = btn.dataset.build; });
  });

  lineStyleBar.addEventListener('click', ev => {
    const btn = ev.target.closest('[data-style]');
    if (!editor || !btn || btn.dataset.style === lineStyle) return;
    perform(() => { lineStyle = btn.dataset.style; });
  });

  function history(method) {
    if (!editor || !editor[method === 'undo' ? 'canUndo' : 'canRedo']) return;
    perform(() => {
      editor[method]();
      // 选中对象是否还在由 render() 校验；子模式一律退出，避免对着旧几何拖手柄。
      mode = null;
    });
  }

  const cancel = $('editorCancel');
  cancel.addEventListener('click', () => { if (editor && !applying) close(false); });
  apply.addEventListener('click', async () => {
    if (!editor || applying || draft?.anchors.length) return;
    applying = cancel.disabled = apply.disabled = true;
    panel.inert = contextBar.inert = propertiesPanel.inert = true;
    try {
      const line = !lineForm.hidden && selectedLine();
      if (line && line.color.toLowerCase() !== lineColor.value) editor.updateLine(line.id, { color: lineColor.value });
      const d = editor.draft;
      await onApply(d, buildEditedNetwork(d));
    } catch (e) {
      error = e;
      drag = null;
      render();
      scene.resize();
      revealError();
      return;
    } finally {
      applying = cancel.disabled = false;
      apply.disabled = !!draft?.anchors.length;
      panel.inert = contextBar.inert = propertiesPanel.inert = false;
    }
    close(true);
  });

  // ---------- 属性表单 ----------

  function commitNodeProperties() {
    if (!editor || nodeForm.hidden || selected?.kind !== 'node') return;
    perform(() => editor.updateNode(selected.id, {
      signalized: signalField.checked, express: expressField.checked,
      home: homeField.checked, work: workField.checked
    }));
  }

  // 路口属性全是开关：勾选即写入草稿，地图标记 / 撤销立即跟着变，
  // 不必再点「保存」；「应用路网」后仿真才按新的居住 / 工作锚点重开。
  nodeForm.addEventListener('change', ev => {
    if (ev.target instanceof HTMLInputElement && ev.target.type === 'checkbox') commitNodeProperties();
  });

  nodeForm.addEventListener('submit', ev => {
    ev.preventDefault();
    commitNodeProperties();
  });

  // 属性面板同样用展开按钮选等级；切换等级时预填该类默认限速。
  classField.addEventListener('click', ev => {
    const btn = ev.target.closest('[data-class]');
    const road = editor && !roadForm.hidden && editor.draft.roads.find(r => r.id === selected?.id);
    if (!btn || !road) return;
    // 只更新表单内的按钮和预填限速，不触发整面板重绘（否则会被草稿里的旧等级覆盖）。
    for (const item of classField.querySelectorAll('[data-class]')) {
      const active = item === btn;
      item.classList.toggle('active', active);
      item.setAttribute('aria-pressed', String(active));
    }
    speedField.max = String(kmh(roadSpeedLimit(btn.dataset.class)));
    speedField.value = String(kmh(btn.dataset.class === road.roadClass
      ? road.speed : ROAD_DEFAULT_SPEEDS[btn.dataset.class]));
  });

  roadForm.addEventListener('submit', ev => {
    ev.preventDefault();
    if (!editor || roadForm.hidden || selected?.kind !== 'road') return;
    const road = editor.draft.roads.find(r => r.id === selected.id);
    const pressed = classField.querySelector('[data-class][aria-pressed="true"]');
    perform(() => editor.updateRoad(road.id, {
      roadClass: pressed?.dataset.class ?? road.roadClass,
      speed: speedField.valueAsNumber === kmh(road.speed) ? road.speed : speedField.valueAsNumber / 3.6,
      walkable: walkField.checked
    }));
  });

  function removeSelected() {
    if (!selected) return;
    if (selected.kind === 'node') editor.removeNode(selected.id);
    else if (selected.kind === 'road') editor.removeRoad(selected.id);
    else if (selected.kind === 'line') editor.removeLine(selected.id);
    selected = null;
    segment = null;
    mode = null;
    propertiesOpen = false;
  }

  function resetCurveToStraight() {
    if (!segment) return;
    editor.updateCurves([changeOf(segment, null)]);
  }

  lineColor.addEventListener('input', () => {
    const line = editor && !lineForm.hidden && selectedLine();
    if (line) publishPreview(editor.draft.lines.map(item => item.id === line.id ? { ...item, color: lineColor.value } : item));
  });
  lineColor.addEventListener('change', () => {
    const line = editor && !lineForm.hidden && selectedLine();
    if (line && line.color.toLowerCase() !== lineColor.value) {
      perform(() => editor.updateLine(line.id, { color: lineColor.value }));
    }
  });
  lineForm.addEventListener('submit', ev => {
    ev.preventDefault();
    if (!editor || lineForm.hidden || selected?.kind !== 'line') return;
    perform(() => editor.updateLine(selected.id, {
      name: lineName.value.trim(), color: lineColor.value, trainCount: lineTrainCount.valueAsNumber
    }));
  });

  closeProperties.addEventListener('click', () => {
    if (!editor) return;
    propertiesOpen = false;
    render();
  });

  // ---------- 上下文操作条 ----------

  // 延长时新段首手柄沿用既有轨道在端点处的切线方向（只改新段，不动旧段）。
  function anchorTangent(line, stationId) {
    const ids = line.stationIds;
    const at = ids.indexOf(stationId);
    if (at < 0) return null;
    const neighbor = at === 0 ? ids[1] : ids.at(-2);
    if (neighbor == null) return null;
    const control = line.controls?.[trackKey(stationId, neighbor)];
    const d = editor.draft;
    const lo = Math.min(stationId, neighbor);
    const hi = Math.max(stationId, neighbor);
    const a = stationPointOf(d, lo);
    const b = stationPointOf(d, hi);
    if (!a || !b) return null;
    const pair = cubicControls(a, b, control);
    const anchor = stationId === lo ? a : b;
    const handle = stationId === lo ? pair[0] : pair[1];
    return unit(anchor.x - handle.x, anchor.y - handle.y);
  }

  function startExtend(atEnd) {
    const line = selectedLine();
    if (!line || !line.stationIds.length) throw new Error('请先选中一条地铁线路。');
    const stationId = atEnd ? line.stationIds.at(-1) : line.stationIds[0];
    const station = editor.draft.stations.find(s => s.id === stationId);
    const node = station && editor.draft.nodes.find(n => n.id === station.nodeId);
    if (!node) throw new Error('线路端点车站不存在。');
    startDraft('line', { lineId: line.id, color: line.color });
    draft.anchors.push({ point: editorStationPoint(node), nodeId: node.id, stationId });
    draft.startTangent = anchorTangent(line, stationId);
    mode = null;
    tool = 'line';
  }

  function addAnchor(anchor) {
    const last = draft.anchors.at(-1);
    if (last && ((last.nodeId != null && last.nodeId === anchor.nodeId)
      || samePoint(last.point, anchor.point, 0.01))) {
      throw new Error('请选择另一个位置。');
    }
    appendAnchor(anchor);
  }

  // 按当前锚点重算顺接控制点；悬停预测用同一套规则，保证预览与提交一致。
  // link=false（关闭曲率联动或选了直线）时保留已有控制点，新段按直线补位。
  function controlsForAnchors(anchors, controls, startTangent = null, link = true) {
    const points = anchors.map(item => item.point);
    const count = points.length - 1;
    const next = link
      ? smoothPathControls(points, controls)
      : Array.from({ length: count }, (_, i) => (i < controls.length ? controls[i] ?? null : null));
    // 延长线路的第一段：首手柄顺着既有轨道的切线延伸。
    if (startTangent && points.length === 2) {
      const pair = next[0] ? clonePair(next[0]) : defaultControl(points[0], points[1]);
      const chord = dist(points[0], points[1]);
      const length = clampHandle(chord / 3, chord);
      pair[0] = { x: points[0].x + startTangent.x * length, y: points[0].y + startTangent.y * length };
      next[0] = isStraightControl(points[0], points[1], pair) ? null : pair;
    }
    return next;
  }

  // 追加锚点并重算顺接控制点；闭合环路时直接复用首锚点，不做“与上一个锚点不同”的检查。
  function appendAnchor(anchor) {
    draft.anchorHistory.push(draft.controls);
    draft.anchors.push(anchor);
    draft.controls = controlsForAnchors(draft.anchors, draft.controls, draft.startTangent, draftLink());
  }

  // 画道路时“曲线 + 联动”才平滑顺接；直线模式或关掉联动都保留各段自己的形状。
  function draftLink() {
    return draft?.kind === 'road' ? lineStyle === 'curve' && curveLink : curveLink;
  }

  function popAnchor() {
    if (!draft || !draft.anchors.length) return;
    draft.anchors.pop();
    const saved = draft.anchorHistory.pop();
    draft.controls = Array.isArray(saved) ? saved.slice(0, Math.max(0, draft.anchors.length - 1)) : [];
    // 延长草稿撤回首站后就没有可画的了：回到选择，避免下一笔变成新建线路。
    if (!draft.anchors.length && draft.lineId != null) { draft = null; tool = 'select'; }
  }

  // keepTool：单段建造提交后仍留在画道路工具里继续画下一段；
  // straight：按直线提交（controls 全为 null）。
  function commitDraft({ keepTool = false, straight } = {}) {
    if (!draft) return;
    if (draft.anchors.length < 2) throw new Error('至少需要两个锚点才能提交。');
    // 线型独立于建造模式：选「直线」时整笔按直线提交，两种模式下都生效。
    const forceStraight = straight ?? (draft.kind === 'road' && lineStyle === 'straight');
    // 闭合环路会截断锚点列表，按锚点数重新对齐控制点，缺的按直线补位。
    const aligned = Array.from({ length: draft.anchors.length - 1 },
      (_, index) => draft.controls[index] ?? null);
    const controls = forceStraight
      ? aligned.map(() => null)
      : aligned.map(control => (control ? clonePair(control) : null));
    if (draft.kind === 'road') {
      // 落在道路上的锚点带上道路编号，由数据层在提交时一次性分段建点。
      const points = draft.anchors.map(anchor => (anchor.nodeId != null
        ? anchor.nodeId
        : anchor.road ? { roadId: anchor.road.roadId, x: anchor.road.x, y: anchor.road.y }
          : { x: anchor.point.x, y: anchor.point.y }));
      const ids = editor.addRoadPath(points, draft.roadClass, controls) ?? [];
      const id = ids.at(-1);
      selected = id != null ? { kind: 'road', id } : null;
      segment = id != null ? { kind: 'road', id } : null;
    } else {
      const id = editor.connectMetroPath(draft.anchors.map(anchor => anchor.nodeId), draft.lineId, controls);
      selected = { kind: 'line', id };
      segment = null;
    }
    draft = null;
    mode = null;
    // 完成一笔后清掉悬停预测与双击记录，避免刚建好的路旁边残留虚影。
    hover = null;
    lastTap = null;
    if (!keepTool) tool = 'select';
  }

  function runAction(name) {
    if (name === 'curve-link') {
      curveLink = !curveLink;
      render();
      return;
    }
    perform(() => {
      // 对象操作一律回到选择模式：先切了画路工具再点操作条也不会把工具留在绘制态。
      if (!name.startsWith('draft-') && tool !== 'select') { tool = 'select'; draft = null; }
      switch (name) {
        case 'undo':
          if (!editor.canUndo || (draft && !draft.stashed)) break;
          editor.undo();
          mode = null;
          break;
        case 'redo':
          if (!editor.canRedo || (draft && !draft.stashed)) break;
          editor.redo();
          mode = null;
          break;
        case 'move':
          if (selected?.kind !== 'node') throw new Error('请先选中一个路口。');
          propertiesOpen = false;
          mode = 'move';
          break;
        case 'delete':
          removeSelected();
          break;
        case 'curve':
          if (!segment) throw new Error('请先点选一条道路或一段轨道。');
          propertiesOpen = false;
          mode = 'curve';
          break;
        case 'curve-done':
          mode = null;
          break;
        case 'curve-reset':
          resetCurveToStraight();
          break;
        case 'extend-head':
          startExtend(false);
          break;
        case 'extend-tail':
          startExtend(true);
          break;
        case 'properties':
          if (!selected) throw new Error('请先选中一个对象。');
          propertiesOpen = !propertiesOpen;
          break;
        case 'mode-done':
          mode = null;
          break;
        case 'draft-finish':
          commitDraft();
          break;
        case 'draft-undo':
          popAnchor();
          break;
        case 'draft-resume':
          if (!draft) break;
          draft.stashed = false;
          tool = draft.kind === 'road' ? 'road' : 'line';
          break;
        case 'draft-discard':
          draft = null;
          if (tool === 'road' || tool === 'line') tool = 'select';
          break;
        default:
          break;
      }
    });
  }

  contextBar.addEventListener('click', ev => {
    const btn = ev.target.closest('[data-action]');
    if (!editor || !btn || btn.hidden || btn.disabled) return;
    runAction(btn.dataset.action);
  });

  // ---------- 命中 ----------

  function hitNode(nodes, sx, sy, radius) {
    let best = null;
    let distance = radius;
    for (const n of nodes) {
      const p = scene.worldToScreen(n.x, n.y);
      const d = Math.hypot(p.x - sx, p.y - sy);
      if (d < distance) { best = n; distance = d; }
    }
    return best;
  }

  // 道路和轨道都可能带曲率，命中一律按采样折线算距离。
  function hitRoad({ nodes, roads }, sx, sy, radius) {
    const byId = new Map(nodes.map(n => [n.id, n]));
    const scale = scene.getView().scale;
    let best = null;
    let distance = Infinity;
    for (const r of roads) {
      const a = byId.get(r.from), b = byId.get(r.to);
      if (!a || !b) continue;
      const points = roadCurvePoints(a, b, r.control).map(p => scene.worldToScreen(p.x, p.y));
      const d = polylineDistance(sx, sy, points);
      const reach = Math.max(radius, ROAD_SPEC[r.roadClass].width * 0.29 * scale);
      if (d < reach && d <= distance) { best = r; distance = d; }
    }
    return best;
  }

  function hitTrack(d, sx, sy, radius) {
    const unitPx = 1 / scene.getView().scale;
    const { segments } = metroTrackGeometry(d.nodes, d.stations, d.lines, unitPx);
    let best = null;
    let distance = radius;
    for (const track of segments) {
      const points = track.points.map(p => scene.worldToScreen(p.x, p.y));
      const dist2 = polylineDistance(sx, sy, points);
      if (dist2 < distance) { best = track; distance = dist2; }
    }
    return best;
  }

  function trackSegment(track) {
    return {
      kind: 'track', lineId: track.line.id, key: track.key,
      from: Math.min(track.from, track.to), to: Math.max(track.from, track.to)
    };
  }

  function hitHandles(handles, sx, sy, ev) {
    let best = null;
    let distance = handleRadius(ev);
    handles.forEach((point, index) => {
      const p = scene.worldToScreen(point.x, point.y);
      const d = Math.hypot(p.x - sx, p.y - sy);
      if (d <= distance) { distance = d; best = index; }
    });
    return best;
  }

  function hitCurveHandle(sx, sy, ev) {
    if (mode !== 'curve' || !segment) return null;
    const unitPx = 1 / scene.getView().scale;
    const info = segmentGeometry(segment, editor.draft, unitPx);
    if (!info) return null;
    const index = hitHandles(curveHandles(info.a, info.b, info.control, unitPx, info.offset), sx, sy, ev);
    return index == null ? null : { info, index };
  }

  function hitDraftHandle(sx, sy, ev) {
    if (!draft || draft.stashed) return null;
    // 直线模式没有可见手柄，不能让它拦住拖动。
    if (draft.kind === 'road' && lineStyle !== 'curve') return null;
    const points = draft.anchors.map(anchor => anchor.point);
    const segIndex = points.length - 2;
    if (segIndex < 0) return null;
    const unitPx = 1 / scene.getView().scale;
    const handles = curveHandles(points[segIndex], points[segIndex + 1], draft.controls[segIndex] ?? null, unitPx, 0);
    const index = hitHandles(handles, sx, sy, ev);
    return index == null ? null : { segIndex, index };
  }

  function metroEndpoint(d, sx, sy, ev) {
    const byNode = new Map(d.stations.map(s => [s.nodeId, s]));
    const exits = stationExits(d);
    const candidates = d.nodes.filter(n => !n.express).flatMap(node => {
      const station = byNode.get(node.id);
      const point = editorStationPoint(node);
      const endpoint = { nodeId: node.id, stationId: station?.id, point };
      const targets = station ? [node, point, ...(exits.get(station.id) ?? [])] : [node];
      return targets.map(p => ({ ...p, ...endpoint }));
    });
    return hitNode(candidates, sx, sy, nodeRadius(ev));
  }

  function snap(x, y, radius, excludeId) {
    const point = scene.screenToWorld(x, y);
    if (!radius) return point;
    let dx = radius, dy = radius;
    for (const n of editor.draft.nodes) {
      if (n.id === excludeId) continue;
      const p = scene.worldToScreen(n.x, n.y);
      const px = Math.abs(p.x - x), py = Math.abs(p.y - y);
      if (px < dx) { point.x = n.x; dx = px; }
      if (py < dy) { point.y = n.y; dy = py; }
    }
    // 草稿锚点同样是吸附目标，便于在同一笔里对齐或闭合。
    for (const anchor of draft && !draft.stashed ? draft.anchors : []) {
      const p = scene.worldToScreen(anchor.point.x, anchor.point.y);
      const px = Math.abs(p.x - x), py = Math.abs(p.y - y);
      if (px < dx) { point.x = anchor.point.x; dx = px; }
      if (py < dy) { point.y = anchor.point.y; dy = py; }
    }
    return point;
  }

  // 草稿自己的锚点也要能被选中/吸附：返回锚点序号，便于闭合与预览。
  function draftAnchorAt(sx, sy, radius) {
    if (!draft || draft.stashed) return null;
    let best = null;
    let distance = radius;
    draft.anchors.forEach((anchor, index) => {
      const p = scene.worldToScreen(anchor.point.x, anchor.point.y);
      const d = Math.hypot(p.x - sx, p.y - sy);
      if (d <= distance) { best = { ...anchor, anchorIndex: index }; distance = d; }
    });
    return best;
  }

  // 道路草稿的落点：优先命中已有路口和草稿自己的锚点；否则吸附到附近道路
  // （提交时投影分段建点）；都不满足时按网格吸附放一个新路口。
  function roadEndpoint(d, sx, sy, ev) {
    const hit = hitNode(d.nodes, sx, sy, nodeRadius(ev));
    if (hit) return { point: { x: hit.x, y: hit.y }, nodeId: hit.id };
    const anchor = draftAnchorAt(sx, sy, nodeRadius(ev));
    if (anchor) {
      return {
        point: { x: anchor.point.x, y: anchor.point.y },
        nodeId: anchor.nodeId ?? null,
        road: anchor.road ?? null,
        anchorIndex: anchor.anchorIndex
      };
    }
    const road = hitRoad(d, sx, sy, pickRadius(ev));
    if (road) {
      const a = d.nodes.find(n => n.id === road.from);
      const b = d.nodes.find(n => n.id === road.to);
      if (a && b) {
        const control = road.control ?? null;
        const curve = createCurve(a, b, control);
        const t = closestCurveParameter(curve, scene.screenToWorld(sx, sy));
        const p = bezierPoint(a, b, control, t);
        return { point: { x: p.x, y: p.y }, nodeId: null, road: { roadId: road.id, x: p.x, y: p.y } };
      }
    }
    const p = snap(sx, sy, snapRadius(ev));
    return { point: { x: p.x, y: p.y }, nodeId: null };
  }

  // ---------- 点选 ----------

  function selectTap(sx, sy, ev) {
    const d = editor.draft;
    const node = hitNode(d.nodes, sx, sy, nodeRadius(ev));
    const road = node ? null : hitRoad(d, sx, sy, pickRadius(ev));
    const track = node ? null : hitTrack(d, sx, sy, pickRadius(ev));
    mode = null;
    // 地铁图层里轨道优先，道路图层里道路优先。
    if (track && (!road || layer === 'metro')) {
      selected = { kind: 'line', id: track.line.id };
      segment = trackSegment(track);
    } else if (node) {
      selected = { kind: 'node', id: node.id };
      segment = null;
    } else if (road) {
      selected = { kind: 'road', id: road.id };
      segment = { kind: 'road', id: road.id };
    } else if (track) {
      selected = { kind: 'line', id: track.line.id };
      segment = trackSegment(track);
    } else {
      const stationId = layer === 'metro' ? metroEndpoint(d, sx, sy, ev)?.stationId : null;
      const line = stationId == null ? null
        : [selectedLine(), ...d.lines].find(l => l?.stationIds.includes(stationId));
      selected = line ? { kind: 'line', id: line.id } : null;
      segment = null;
    }
  }

  function nodeToolTap(sx, sy, ev) {
    const d = editor.draft;
    const node = hitNode(d.nodes, sx, sy, nodeRadius(ev));
    if (node) throw Object.assign(new Error('此处已有路口，请点击空白处或道路中间。'), { nodeId: node.id });
    const road = hitRoad(d, sx, sy, pickRadius(ev));
    const id = road
      ? (() => { const p = scene.screenToWorld(sx, sy); return editor.splitRoad(road.id, p.x, p.y); })()
      : (() => { const p = snap(sx, sy, snapRadius(ev)); return editor.addNode(p.x, p.y); })();
    // 一次性：加完（或分段完）就回到选择。
    selected = { kind: 'node', id };
    segment = null;
    mode = null;
    tool = 'select';
  }

  // 落点与首锚点等价：同一路口、同一坐标，或落在同一条道路的同一投影点。
  function sameAnchor(a, b) {
    if (!a || !b) return false;
    if (a.nodeId != null && b.nodeId != null) return a.nodeId === b.nodeId;
    if (a.road && b.road) return a.road.roadId === b.road.roadId && samePoint(a.point, b.point, 0.01);
    return samePoint(a.point, b.point, 0.01);
  }

  function drawTap(sx, sy, ev) {
    const d = editor.draft;
    if (!draft || draft.stashed) startDraft(tool === 'road' ? 'road' : 'line');
    if (hitDraftHandle(sx, sy, ev)) return;
    if (draft.kind === 'road') {
      const anchor = roadEndpoint(d, sx, sy, ev);
      // 闭合环路：点回草稿里的任意一个已有锚点（首点或中间点）都从那里闭合，
      // 中间的锚点会成为新环路起点，之前的引线被丢弃。
      const hitIndex = anchor.anchorIndex
        ?? draft.anchors.findIndex(item => sameAnchor(item, anchor));
      const closingAt = hitIndex >= 0 && hitIndex < draft.anchors.length - 1 ? hitIndex : -1;
      if (closingAt >= 0) {
        if (draft.anchors.length - closingAt < 3) throw new Error('环路至少需要三个路口。');
        closeDraft(closingAt);
        return;
      }
      // 单段建造：草稿最多两个锚点，满了就先提交这一段，再从新落点开下一段。
      if (buildMode === 'single' && draft.anchors.length >= 2) {
        commitDraft({ keepTool: true, straight: lineStyle === 'straight' });
        startDraft('road');
        addAnchor(anchor);
        finishSingle();
        return;
      }
      addAnchor(anchor);
      finishSingle();
      return;
    }
    const hit = metroEndpoint(d, sx, sy, ev);
    if (!hit) throw new Error('地铁站只能建在既有地面路口上，请先添加路口。');
    const line = draft.lineId != null ? d.lines.find(l => l.id === draft.lineId) : null;
    if (line && draft.anchors.length && line.stationIds.includes(hit.stationId)) {
      throw Object.assign(new Error('这条线路已经停靠该车站。'), { lineId: line.id, stationId: hit.stationId });
    }
    // 点回线路草稿里已有的站（首站或中间站）同样可以闭合成环。
    const closingAt = draft.anchors.findIndex((item, index) =>
      index < draft.anchors.length - 1 && item.stationId != null && item.stationId === hit.stationId);
    if (closingAt >= 0) {
      if (draft.anchors.length - closingAt < 3) throw new Error('环路至少需要三个车站。');
      closeDraft(closingAt, { truncate: true });
      return;
    }
    addAnchor({ point: editorStationPoint(d.nodes.find(n => n.id === hit.nodeId)), nodeId: hit.nodeId, stationId: hit.stationId });
  }

  // 环线首尾是同一个锚点：把闭合段末端与首段起点的切线对齐（只在环线联动时用）。
  function smoothRingJunction(anchors, controls) {
    const count = anchors.length;
    if (count < 4) return;
    const at = anchors[0].point;
    const prev = anchors[count - 2].point;
    const next = anchors[1].point;
    const incoming = unit(at.x - prev.x, at.y - prev.y);
    const outgoing = unit(next.x - at.x, next.y - at.y);
    if (!incoming || !outgoing) return;
    const before = Array.isArray(controls[count - 2]) ? clonePair(controls[count - 2]) : defaultControl(prev, at);
    const after = Array.isArray(controls[0]) ? clonePair(controls[0]) : defaultControl(at, next);
    const dot = incoming.x * outgoing.x + incoming.y * outgoing.y;
    const cross = incoming.x * outgoing.y - incoming.y * outgoing.x;
    const fallback = cross >= 0
      ? { x: -incoming.y, y: incoming.x }
      : { x: incoming.y, y: -incoming.x };
    const dir = (dot < -0.98 ? fallback : unit(incoming.x + outgoing.x, incoming.y + outgoing.y)) || fallback;
    const lengthBefore = clampHandle(dist(before[1], at), dist(prev, at));
    const lengthAfter = clampHandle(dist(after[0], at), dist(at, next));
    before[1] = { x: at.x - dir.x * lengthBefore, y: at.y - dir.y * lengthBefore };
    after[0] = { x: at.x + dir.x * lengthAfter, y: at.y + dir.y * lengthAfter };
    controls[count - 2] = isStraightControl(prev, at, before) ? null : before;
    controls[0] = isStraightControl(at, next, after) ? null : after;
  }

  // 单段建造：第二点落下即完成本段；曲线模式完成后直接进入这条路的曲线编辑。
  function finishSingle() {
    if (buildMode !== 'single' || !draft || draft.anchors.length < 2) return false;
    commitDraft({ keepTool: true });
    if (lineStyle === 'curve' && selected?.kind === 'road') mode = 'curve';
    return true;
  }

  /**
   * 闭合草稿：
   * - 点回首点＝普通环线，保留全部路径并联动首尾曲线；
   * - 点回中间锚点＝ρ 形（引线保留，环从该点折返），按用户要求不做联动；
   * - truncate 仅用于地铁：中间站也截断成环，避免出现带引线的折返线路。
   */
  function closeDraft(index, { truncate = false } = {}) {
    const closing = draft.anchors[index];
    const ring = index === 0 || truncate;
    if (truncate) {
      const keep = draft.anchors.slice(index);
      const keptControls = draft.controls.slice(index);
      draft.anchors = [...keep, { ...keep[0], point: { ...keep[0].point } }];
      draft.startTangent = index === 0 ? draft.startTangent : null;
      draft.anchorHistory = [];
      draft.controls = controlsForAnchors(draft.anchors, keptControls, draft.startTangent, draftLink());
    } else {
      draft.anchors.push({ ...closing, point: { x: closing.point.x, y: closing.point.y } });
      draft.anchorHistory = [];
      draft.controls = controlsForAnchors(draft.anchors, draft.controls, draft.startTangent,
        ring ? draftLink() : false);
    }
    // 环线首尾闭合处的曲率联动；ρ 形不做任何联动。
    if (ring && draftLink()) smoothRingJunction(draft.anchors, draft.controls);
    // 闭合即完成：立即提交，避免草稿预览继续留在画面上。
    commitDraft({ keepTool: false });
  }

  // 双击选中对象后直接进入编辑：路口进入移动模式，道路 / 轨道进入曲线模式。
  function openEditMode() {
    if (!selected) return;
    if (selected.kind === 'node') { mode = 'move'; return; }
    if (selected.kind === 'road' && segment?.kind === 'road') { mode = 'curve'; return; }
    if (selected.kind === 'line' && segment?.kind === 'track' && segment.lineId === selected.id) {
      mode = 'curve';
    }
  }

  function onTap(sx, sy, ev) {
    if (!editor || applying) return;
    // 同一处快速点两次：绘制中＝完成整笔；选择工具里＝进入该对象的编辑模式。
    const now = Date.now();
    const double = !!lastTap && now - lastTap.time < 380
      && Math.hypot(sx - lastTap.x, sy - lastTap.y) < 10;
    const drawing = !!draft && !draft.stashed;
    lastTap = { x: sx, y: sy, time: now };
    if (double && drawing && draft.anchors.length >= 2) {
      perform(commitDraft);
      return;
    }
    if (double && !drawing && (tool === 'select' || tool === 'properties')) {
      perform(() => {
        selectTap(sx, sy, ev);
        openEditMode();
      });
      return;
    }
    perform(() => {
      if (draft && !draft.stashed) { drawTap(sx, sy, ev); return; }
      if (mode === 'move') return;
      if (mode === 'curve' && hitCurveHandle(sx, sy, ev)) return;
      if (tool === 'node') { nodeToolTap(sx, sy, ev); return; }
      if (tool === 'road' || tool === 'line') { drawTap(sx, sy, ev); return; }
      selectTap(sx, sy, ev);
    });
  }

  // ---------- 拖动（只有显式子模式和手柄才接管，默认一律平移） ----------

  function dragPreview(token, update, finish) {
    drag = token;
    return {
      active: () => drag === token,
      move(x, y, ev) {
        if (drag !== token) return;
        update(x, y, ev);
        publishPreview();
      },
      end(x, y, ev) {
        if (drag !== token) return;
        perform(() => finish(x, y, ev));
      },
      cancel() {
        if (drag !== token) return;
        const hadPreview = !!token.point || token.kind === 'curve' || token.kind === 'draft-handle'
          || token.kind === 'drag-path';
        drag = null;
        if (hadPreview) publishPreview();
      }
    };
  }

  // 从已有路口（或草稿末端）按下并拖动：起手就把起点落成草稿锚点，
  // 拖动过程与悬停预测共用同一套逻辑；松手时直接走 drawTap，
  // 因此吸附、闭合环线 / ρ 形、单段完成等单击特性全部一致。
  function dragPathDrag(from, sx, sy, ev) {
    const existing = !!draft && !draft.stashed;
    if (!existing) {
      startDraft('road');
      addAnchor(from);
    }
    const created = !existing;
    const token = { kind: 'drag-path', created };
    const controller = dragPreview(token, (x, y, event = ev) => {
      // 拖到哪里就预测到哪里：与鼠标悬停完全同一套预览。
      hover = { sx: x, sy: y, shiftKey: event.shiftKey };
    }, (x, y, event = ev) => {
      hover = null;
      drawTap(x, y, event);
    });
    return {
      ...controller,
      cancel() {
        controller.cancel();
        // 本次拖动临时建的草稿直接丢弃；续画只取消预览，不动已有锚点。
        if (created) draft = null;
        hover = null;
        if (editor) publishPreview();
      }
    };
  }

  function nodeMoveDrag(node, sx, sy, ev) {
    const origin = { x: node.x, y: node.y };
    const offset = scene.worldToScreen(node.x, node.y);
    const pointAt = (x, y, event) => snap(x + offset.x - sx, y + offset.y - sy, snapRadius(event), node.id);
    const token = { kind: 'node', id: node.id, origin };
    return dragPreview(token, (x, y, event = ev) => {
      token.point = pointAt(x, y, event);
    }, (x, y, event = ev) => {
      const p = pointAt(x, y, event);
      selected = { kind: 'node', id: node.id };
      segment = null;
      if (p.x !== node.x || p.y !== node.y) editor.moveNode(node.id, p.x, p.y);
      // 保留移动模式：可以继续按住同一个路口反复调整，点「完成移动」或 Esc 再退出。
    });
  }

  function curveHandleDrag(hit, sx, sy) {
    const target = segment;
    const { info, index } = hit;
    const base = cubicControls(info.a, info.b, info.control);
    const start = scene.screenToWorld(sx, sy);
    const token = { kind: 'curve', index, changes: [] };
    const changesAt = (x, y) => {
      const p = scene.screenToWorld(x, y);
      const pair = [{ x: base[0].x, y: base[0].y }, { x: base[1].x, y: base[1].y }];
      // 手柄可能带视觉偏移：按指针位移叠加到控制点上，按下瞬间不跳变。
      pair[index] = { x: base[index].x + p.x - start.x, y: base[index].y + p.y - start.y };
      const control = info.control == null && isStraightControl(info.a, info.b, pair) ? null : pair;
      return linkedCurveChanges(target, control, editor.draft, { link: curveLink, index });
    };
    return dragPreview(token, (x, y) => {
      token.changes = changesAt(x, y);
    }, (x, y) => {
      // 以松手坐标为准提交一次，拖动过程只做预览。
      editor.updateCurves(changesAt(x, y));
    });
  }

  function draftHandleDrag(hit, sx, sy) {
    const points = draft.anchors.map(anchor => anchor.point);
    const { segIndex, index } = hit;
    const base = cubicControls(points[segIndex], points[segIndex + 1], draft.controls[segIndex] ?? null);
    const start = scene.screenToWorld(sx, sy);
    const token = { kind: 'draft-handle', index, segIndex, controls: draft.controls };
    const at = (x, y) => {
      const p = scene.screenToWorld(x, y);
      const moved = { x: base[index].x + p.x - start.x, y: base[index].y + p.y - start.y };
      return withDraftHandle(points, draft.controls, segIndex, index, moved);
    };
    // 拖动过程只改预览（token.controls），Esc / 双指取消时草稿本身不变。
    return dragPreview(token, (x, y) => {
      token.controls = at(x, y);
    }, (x, y) => {
      if (!draft) return;
      draft.controls = at(x, y);
    });
  }

  // 鼠标悬停：仅预测，不写草稿；拖动过程中不显示。
  canvas.addEventListener('pointermove', ev => {
    if (!editor || drag || ev.pointerType !== 'mouse') return;
    if (!['node', 'road', 'line'].includes(tool)) return;
    const rect = canvas.getBoundingClientRect();
    hover = { sx: ev.clientX - rect.left, sy: ev.clientY - rect.top, shiftKey: ev.shiftKey };
    if (hoverFrame) return;
    hoverFrame = requestAnimationFrame(() => {
      hoverFrame = 0;
      if (!editor || drag) return;
      publishPreview();
    });
  });
  canvas.addEventListener('pointerleave', () => {
    hover = null;
    if (hoverFrame) { cancelAnimationFrame(hoverFrame); hoverFrame = 0; }
    if (editor && !drag) publishPreview();
  });

  function onDragStart(sx, sy, ev) {
    if (!editor || applying) return null;
    if (draft && !draft.stashed) {
      const hit = hitDraftHandle(sx, sy, ev);
      if (hit) return draftHandleDrag(hit, sx, sy);
      // 只有从草稿末端继续拖出新一段才接管手势，其它位置照常平移。
      if (tool === 'road' && !ev.altKey) {
        const last = draft.anchors.at(-1);
        const p = last && scene.worldToScreen(last.point.x, last.point.y);
        if (p && Math.hypot(p.x - sx, p.y - sy) <= nodeRadius(ev) + 4) {
          return dragPathDrag({
            point: { x: last.point.x, y: last.point.y }, nodeId: last.nodeId ?? null, road: last.road ?? null
          }, sx, sy, ev);
        }
      }
      return null;
    }
    if (tool === 'road' && !ev.altKey) {
      // 没有草稿时，只有从已有路口拖出才续画道路；空白处拖动仍是平移。
      const node = hitNode(editor.draft.nodes, sx, sy, nodeRadius(ev));
      if (node) {
        return dragPathDrag({ point: { x: node.x, y: node.y }, nodeId: node.id }, sx, sy, ev);
      }
    }
    if (mode === 'move' && selected?.kind === 'node') {
      // 只有按在选中路口上才接管指针，其余位置仍然是平移。
      const node = editor.draft.nodes.find(n => n.id === selected.id);
      if (!node) return null;
      const p = scene.worldToScreen(node.x, node.y);
      if (Math.hypot(p.x - sx, p.y - sy) > nodeRadius(ev) + 6) return null;
      return nodeMoveDrag(node, sx, sy, ev);
    }
    if (mode === 'curve') {
      const hit = hitCurveHandle(sx, sy, ev);
      return hit ? curveHandleDrag(hit, sx, sy) : null;
    }
    return null;
  }

  // ---------- 键盘 ----------

  function onKeyDown(ev) {
    if (!editor) return false;
    if (applying) return true;
    const inField = ['INPUT', 'TEXTAREA', 'SELECT'].includes(ev.target?.tagName);
    if (ev.key === 'Escape') {
      ev.preventDefault();
      // 先取消拖动，再取消子模式 / 暂存整笔，最后才关闭编辑器。
      if (drag) { drag = null; render(); return true; }
      if (layerMenuOpen) { perform(() => { layerMenuOpen = false; }); return true; }
      if (mode) { perform(() => { mode = null; }); return true; }
      if (draft && !draft.stashed) { perform(() => { draft.stashed = true; tool = 'select'; }); return true; }
      if (draft) { perform(() => { draft = null; }); return true; }
      if (propertiesOpen) { perform(() => { propertiesOpen = false; }); return true; }
      if (tool !== 'select') { perform(() => { tool = 'select'; }); return true; }
      if (selected) { perform(() => { selected = null; segment = null; }); return true; }
      close(false);
      return true;
    }
    if (inField) return false;
    if (ev.key === 'Enter' && ev.target?.tagName !== 'BUTTON' && draft && !draft.stashed) {
      ev.preventDefault();
      perform(commitDraft);
      return true;
    }
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
      const key = ev.key.toLowerCase();
      if (key === 'z' || key === 'y') {
        ev.preventDefault();
        if (draft && !draft.stashed) {
          if (key === 'z' && !ev.shiftKey) perform(popAnchor);
          return true;
        }
        history(key === 'y' || ev.shiftKey ? 'redo' : 'undo');
        return true;
      }
    }
    return false;
  }

  return { isActive: () => !!editor, onTap, onDragStart, onKeyDown };
}
