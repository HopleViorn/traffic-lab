import { ROAD_DEFAULT_SPEEDS, ROAD_SPEC } from '../simulation/constants.js';
import { createCurve, curvePointAt } from '../simulation/geometry.js';
import { buildEditedNetwork, createNetworkEditor, roadSpeedLimit } from '../simulation/network-editor.js';
import { draftStationExitsForStations } from '../simulation/walk.js';
import {
  draftBounds, editorStationPoint, metroTrackGeometry, roadCurvePoints, segmentGeometry
} from '../render/editor-overlay.js';

const HINTS = {
  select: '点选查看属性；拖动路口可移动（按住 Shift 不吸附），拖动空白处可平移地图。选中道路或轨道后，拖动轨迹中点的手柄可调整曲率。',
  node: '点击空白处添加路口，或点击道路中间将它分段。按住 Shift 可关闭坐标吸附。',
  road: '拖动或依次点击两端画路，空白处自动建路口。按住 Alt 拖动或用双指可平移地图。',
  delete: '点击要删除的路口或道路。删除路口也会移除相连道路、车站及其站序引用。',
  properties: '点击任意路口、道路或轨道，编辑其属性；拖动轨迹中点的手柄可调整曲率。',
  line: '在两个地面路口或车站之间拖动可新建线路。点击彩色轨道选中该区段并显示所属线路属性，拖动中点手柄可调整曲率；从高亮的端点拖动可延长；点击空白可取消选线。'
};

const ROAD_LABELS = {
  local: '支路', collector: '次干路', arterial: '主干路', expressway: '快速路', ramp: '匝道'
};
const kmh = speed => Number((speed * 3.6).toFixed(9));
const nodeRadius = ev => ev.pointerType === 'touch' ? 16 : 10;
const snapRadius = ev => ev.shiftKey ? 0 : ev.pointerType === 'touch' ? 9 : 6;
const handleRadius = ev => ev.pointerType === 'touch' ? 22 : 14;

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

export function installEditorControls({ canvas, scene, getDefinition, onEnter, onApply, onClose }) {
  const $ = id => document.getElementById(id);
  const entry = $('editNetwork');
  const panel = $('networkEditor');
  const tools = $('editorTools');
  const layers = $('editorLayers');
  const hint = $('editorHint');
  const roadDrawing = $('roadDrawing');
  const drawClass = $('drawRoadClass');
  const drawSpeed = $('drawRoadSpeed');
  const nodeForm = $('nodeProperties');
  const signalField = $('nodeSignalized');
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
  const curveTools = $('curveTools');
  const curveNote = $('curveNote');
  const resetCurve = $('resetCurve');
  const toggle = $('toggleEditor');
  const undo = $('editorUndo');
  const redo = $('editorRedo');
  const selection = $('editorSelection');
  const errorBox = $('editorError');
  let editor = null;
  let tool = 'select';
  let layer = 'road';
  let selected = null;
  // 当前可调曲率的区段：{ kind: 'road', id } 或 { kind: 'track', lineId, key, from, to }。
  let segment = null;
  let linkFrom = null;
  let drag = null;
  let error = null;
  let lineSnapshot = null;
  let exitCache = null;

  function stationExits(draft, nodes = draft.nodes) {
    if (nodes !== draft.nodes) return draftStationExitsForStations(nodes, draft.roads, draft.stations);
    if (exitCache?.nodes !== nodes || exitCache.roads !== draft.roads || exitCache.stations !== draft.stations) {
      exitCache = { nodes, roads: draft.roads, stations: draft.stations,
        exits: draftStationExitsForStations(nodes, draft.roads, draft.stations) };
    }
    return exitCache.exits;
  }

  // 全图范围只跟已提交的草稿几何走，拖动预览期间不随指针变化。
  function committedBounds(draft) {
    const nodes = new Map(draft.nodes.map(n => [n.id, n]));
    const extra = [];
    for (const r of draft.roads) {
      if (!r.control) continue;
      const a = nodes.get(r.from), b = nodes.get(r.to);
      if (a && b) extra.push(...roadCurvePoints(a, b, r.control));
    }
    const { segments } = metroTrackGeometry(draft.nodes, draft.stations, draft.lines, 0);
    for (const track of segments) if (track.control) extra.push(...track.points);
    return draftBounds(draft.nodes, extra);
  }

  function publishPreview(lines = editor.draft.lines) {
    const draft = editor.draft;
    const nodes = new Map(draft.nodes.map(n => [n.id, n]));
    const bounds = committedBounds(draft);
    const movingNode = drag?.kind === 'node' && drag.point;
    if (movingNode) nodes.set(drag.id, { ...nodes.get(drag.id), ...drag.point });
    const from = endpointPoint(linkFrom, nodes);
    const drawing = drag?.point && (drag.kind === 'road' || drag.kind === 'line') ? drag : null;
    scene.setEditorPreview({
      nodes, bounds, roads: draft.roads, stations: draft.stations, lines, river: draft.river,
      stationExits: stationExits(draft, movingNode ? nodes : draft.nodes),
      homes: new Set(draft.homeColumns.flat()), works: new Set(draft.workColumns.flat()), tool, layer,
      drawing, roadStart: !drawing ? from : null,
      nodeId: selected?.kind === 'node' ? selected.id : null,
      roadId: selected?.kind === 'road' ? selected.id : null,
      lineId: selected?.kind === 'line' ? selected.id : null,
      segment,
      curveDrag: drag?.kind === 'curve' ? { control: drag.control } : null,
      errorNodeId: error?.nodeId,
      errorRoadId: error?.roadId,
      errorStationId: error?.stationId,
      errorLineId: error?.lineId
    });
  }

  function segmentLabel(target, draft) {
    if (!target) return '';
    const info = segmentGeometry(target, draft, 0);
    const state = info?.control ? '曲线' : '直线';
    if (target.kind === 'road') return `道路 #${target.id} · ${state}`;
    const name = id => draft.stations.find(s => s.id === id)?.name ?? `#${id}`;
    return `区段 ${name(target.from)} → ${name(target.to)} · ${state}`;
  }

  function render() {
    if (!editor) return;
    const draft = editor.draft;
    const { nodes, roads, homeColumns, workColumns, lines } = draft;
    const byKind = { node: nodes, road: roads, line: lines };
    const kind = selected?.kind;
    const item = byKind[kind]?.find(candidate => candidate.id === selected.id);
    if (!item) selected = null;
    // 撤销/重做或删改之后，选中的区段可能已经不存在。
    if (segment && !segmentGeometry(segment, draft, 0)) segment = null;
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
    canvas.dataset.tool = tool;
    canvas.dataset.layer = layer;
    roadDrawing.hidden = tool !== 'road';
    drawSpeed.textContent = `默认限速 ${kmh(ROAD_DEFAULT_SPEEDS[drawClass.value])} km/h`;
    hint.textContent = tool === 'road' && linkFrom !== null
      ? '已定位起点。点击终点完成道路，再次点击起点或按 Esc 取消。' : HINTS[tool];

    let summary = '';
    if (item && kind === 'node') {
      summary = `路口 #${item.id} · (${Number(item.x.toFixed(1))}, ${Number(item.y.toFixed(1))})`;
    } else if (item && kind === 'road') {
      summary = `道路 #${item.id} · ${item.from} ↔ ${item.to} · ${ROAD_LABELS[item.roadClass]}`;
    } else if (item && kind === 'line') {
      summary = `${item.name} · ${item.stationIds.length} 站 · ${item.trainCount} 列车`;
      if (item.stationIds.length < 2) summary += ' · 至少需要 2 站';
      if (segment?.kind === 'track' && segment.lineId === item.id) {
        summary += ` · ${segmentLabel(segment, draft)}`;
      }
    }
    selection.hidden = !summary;
    selection.textContent = summary;
    const showProperties = tool === 'select' || tool === 'properties';
    nodeForm.hidden = !(showProperties && selected?.kind === 'node');
    roadForm.hidden = !(showProperties && selected?.kind === 'road');
    lineForm.hidden = !((tool === 'line' || layer === 'metro') && selected?.kind === 'line');
    if (!nodeForm.hidden) {
      signalField.checked = !!item.signalized;
      expressField.checked = !!item.express;
      homeField.checked = homeColumns.flat().includes(item.id);
      workField.checked = workColumns.flat().includes(item.id);
    }
    if (!roadForm.hidden) {
      classField.value = item.roadClass;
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
    curveTools.hidden = !segment;
    if (segment) {
      const info = segmentGeometry(segment, draft, 0);
      curveNote.textContent = `${segmentLabel(segment, draft)}。拖动轨迹中点的手柄调整曲率，松手后一次提交；Esc 或双指可取消。`;
      resetCurve.disabled = !info?.control;
    }
    undo.disabled = !editor.canUndo;
    redo.disabled = !editor.canRedo;
    errorBox.textContent = error?.message || '';
    publishPreview();
  }

  function perform(action) {
    const height = panel.offsetHeight;
    drag = null;
    error = null;
    try { action(); } catch (e) { error = e; }
    render();
    if (panel.offsetHeight !== height) scene.resize();
    if (error) revealError();
  }

  function revealError() {
    if (panel.classList.contains('collapsed')) {
      setCollapsed(false);
      scene.resize();
    }
    errorBox.scrollIntoView({ block: 'nearest' });
  }

  function setCollapsed(collapsed) {
    panel.classList.toggle('collapsed', collapsed);
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-label', `${collapsed ? '展开' : '折叠'}路网编辑器`);
    toggle.textContent = collapsed ? '+' : '–';
  }

  toggle.addEventListener('click', () => {
    setCollapsed(!panel.classList.contains('collapsed'));
    scene.resize();
  });

  function close(applied) {
    editor = null;
    drag = null;
    error = null;
    selected = null;
    segment = null;
    layer = 'road';
    lineSnapshot = null;
    exitCache = null;
    document.body.classList.remove('is-editing');
    entry.setAttribute('aria-expanded', 'false');
    panel.hidden = true;
    delete canvas.dataset.tool;
    delete canvas.dataset.layer;
    scene.setEditorPreview(null);
    onClose(applied);
    entry.focus({ preventScroll: true });
  }

  entry.addEventListener('click', () => {
    if (editor) return;
    editor = createNetworkEditor(getDefinition());
    tool = 'select';
    layer = 'road';
    selected = null;
    segment = null;
    linkFrom = null;
    onEnter();
    document.body.classList.add('is-editing');
    entry.setAttribute('aria-expanded', 'true');
    panel.hidden = false;
    setCollapsed(false);
    render();
    scene.fit(false);
    tools.querySelector('[data-tool="select"]').focus({ preventScroll: true });
  });

  tools.addEventListener('click', ev => {
    const btn = ev.target.closest('[data-tool]');
    if (!editor || !btn || btn.dataset.tool === tool) return;
    perform(() => {
      tool = btn.dataset.tool;
      linkFrom = null;
      segment = null;
      if (!['select', 'properties'].includes(tool)) selected = null;
      // 图层跟着工具走：画地铁进地铁图层，道路类工具回到道路图层。
      if (tool === 'line') layer = 'metro';
      else if (['node', 'road', 'delete'].includes(tool)) layer = 'road';
    });
  });

  layers.addEventListener('click', ev => {
    const btn = ev.target.closest('[data-layer]');
    if (!editor || !btn || btn.dataset.layer === layer) return;
    perform(() => {
      layer = btn.dataset.layer;
      linkFrom = null;
      if (layer === 'metro') {
        // 地铁图层直接进入画地铁：选轨、调曲率和新建都在同一个工具里。
        tool = 'line';
        if (selected?.kind !== 'line') {
          selected = null;
          segment = null;
        }
      } else {
        if (tool === 'line') tool = 'select';
        if (segment?.kind === 'track') segment = null;
      }
    });
  });

  drawClass.addEventListener('change', () => {
    if (editor && tool === 'road') perform(() => { linkFrom = null; });
  });

  function history(method) {
    if (!editor || !editor[method === 'undo' ? 'canUndo' : 'canRedo']) return;
    perform(() => {
      editor[method]();
      linkFrom = null;
    });
  }

  undo.addEventListener('click', () => history('undo'));
  redo.addEventListener('click', () => history('redo'));
  $('editorCancel').addEventListener('click', () => { if (editor) close(false); });
  $('editorApply').addEventListener('click', () => {
    if (!editor) return;
    try {
      const line = !lineForm.hidden && selectedLine();
      if (line && line.color.toLowerCase() !== lineColor.value) editor.updateLine(line.id, { color: lineColor.value });
      const draft = editor.draft;
      onApply(draft, buildEditedNetwork(draft));
    } catch (e) {
      error = e;
      drag = null;
      render();
      scene.resize();
      revealError();
      return;
    }
    close(true);
  });

  nodeForm.addEventListener('submit', ev => {
    ev.preventDefault();
    if (!editor || nodeForm.hidden || selected?.kind !== 'node') return;
    perform(() => editor.updateNode(selected.id, {
      signalized: signalField.checked, express: expressField.checked,
      home: homeField.checked, work: workField.checked
    }));
  });

  classField.addEventListener('change', () => {
    const road = editor && !roadForm.hidden && editor.draft.roads.find(r => r.id === selected?.id);
    if (!road) return;
    speedField.max = String(kmh(roadSpeedLimit(classField.value)));
    speedField.value = String(kmh(classField.value === road.roadClass ? road.speed : ROAD_DEFAULT_SPEEDS[classField.value]));
  });
  roadForm.addEventListener('submit', ev => {
    ev.preventDefault();
    if (!editor || roadForm.hidden || selected?.kind !== 'road') return;
    const road = editor.draft.roads.find(r => r.id === selected.id);
    perform(() => editor.updateRoad(road.id, {
      roadClass: classField.value,
      speed: speedField.valueAsNumber === kmh(road.speed) ? road.speed : speedField.valueAsNumber / 3.6,
      walkable: walkField.checked
    }));
  });

  $('removeNode').addEventListener('click', () => {
    if (editor && selected?.kind === 'node') perform(() => editor.removeNode(selected.id));
  });
  $('removeRoad').addEventListener('click', () => {
    if (editor && selected?.kind === 'road') perform(() => editor.removeRoad(selected.id));
  });

  function selectedLine() {
    return selected?.kind === 'line' ? editor.draft.lines.find(line => line.id === selected.id) : null;
  }

  function commitCurve(target, control) {
    if (!target) return;
    if (target.kind === 'road') editor.updateRoad(target.id, { control });
    else editor.updateTrackCurve(target.lineId, target.from, target.to, control);
  }

  resetCurve.addEventListener('click', () => {
    if (!editor || !segment) return;
    const target = segment;
    perform(() => commitCurve(target, null));
  });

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
  $('removeLine').addEventListener('click', () => {
    if (editor && selected?.kind === 'line') perform(() => editor.removeLine(selected.id));
  });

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

  function hitTrack(draft, sx, sy, radius) {
    const unit = 1 / scene.getView().scale;
    const { segments } = metroTrackGeometry(draft.nodes, draft.stations, draft.lines, unit);
    let best = null;
    let distance = radius;
    for (const track of segments) {
      const points = track.points.map(p => scene.worldToScreen(p.x, p.y));
      const d = polylineDistance(sx, sy, points);
      if (d < distance) { best = track; distance = d; }
    }
    return best;
  }

  function trackSegment(track) {
    return { kind: 'track', lineId: track.line.id, key: track.key, from: track.from, to: track.to };
  }

  function hitCurveHandle(draft, sx, sy, ev) {
    if (!segment) return null;
    const info = segmentGeometry(segment, draft, 1 / scene.getView().scale);
    if (!info) return null;
    const mid = curvePointAt(info.curve, info.curve.length / 2, info.offset);
    const p = scene.worldToScreen(mid.x, mid.y);
    return Math.hypot(p.x - sx, p.y - sy) <= handleRadius(ev) ? info : null;
  }

  // 让轨迹中点跟着指针走：二次贝塞尔中点对控制点的系数是 2t(1-t)，迭代几次即可收敛。
  // grab 是按下时指针与手柄的偏移，拖动和松手都保持它，手柄不会在按下瞬间跳到指针下。
  function controlFromHandle(info, sx, sy, grab = { x: 0, y: 0 }) {
    const point = scene.screenToWorld(sx, sy);
    const target = { x: point.x + grab.x, y: point.y + grab.y };
    const mid = { x: (info.a.x + info.b.x) / 2, y: (info.a.y + info.b.y) / 2 };
    let control = { x: 2 * target.x - mid.x, y: 2 * target.y - mid.y };
    for (let i = 0; i < 4; i++) {
      const curve = createCurve(info.a, info.b, control);
      const at = curvePointAt(curve, curve.length / 2, info.offset);
      control = { x: control.x + 2 * (target.x - at.x), y: control.y + 2 * (target.y - at.y) };
    }
    // 控制点落回弦中点附近时按直线提交，避免存一个没有意义的控制点。
    return Math.hypot(control.x - mid.x, control.y - mid.y) < 0.5 ? null : control;
  }

  function curveDrag(info, target, sx, sy) {
    const start = scene.screenToWorld(sx, sy);
    const mid = curvePointAt(info.curve, info.curve.length / 2, info.offset);
    const grab = { x: mid.x - start.x, y: mid.y - start.y };
    const controlAt = (x, y) => controlFromHandle(info, x, y, grab);
    const token = { kind: 'curve', control: info.control ?? null };
    return dragPreview(token, (x, y) => {
      token.control = controlAt(x, y);
    }, (x, y) => {
      // 以松手坐标为准提交一次，拖动过程只做预览。
      commitCurve(target, controlAt(x, y));
    });
  }

  function metroEndpoint(draft, sx, sy, ev) {
    const byNode = new Map(draft.stations.map(s => [s.nodeId, s]));
    const exits = stationExits(draft);
    const candidates = draft.nodes.filter(n => !n.express).flatMap(node => {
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
    return point;
  }

  function roadEndpoint(nodes, sx, sy, ev) {
    return hitNode(nodes, sx, sy, nodeRadius(ev))?.id ?? snap(sx, sy, snapRadius(ev));
  }

  function endpointPoint(endpoint, nodes) {
    return typeof endpoint === 'number' ? nodes.get(endpoint) : endpoint;
  }

  function sameEndpoint(a, b) {
    return a === b || (typeof a === 'object' && typeof b === 'object' && a.x === b.x && a.y === b.y);
  }

  function onTap(sx, sy, ev) {
    if (!editor) return;
    const draft = editor.draft;
    perform(() => {
      if (tool === 'road') {
        const to = roadEndpoint(draft.nodes, sx, sy, ev);
        if (linkFrom === null) {
          selected = null;
          segment = null;
          linkFrom = to;
        } else {
          if (!sameEndpoint(linkFrom, to)) {
            selected = { kind: 'road', id: editor.addRoad(linkFrom, to, drawClass.value) };
            segment = { kind: 'road', id: selected.id };
          }
          linkFrom = null;
        }
        return;
      }
      const radius = ev.pointerType === 'touch' ? 13 : 9;
      if (tool === 'line') {
        // 点轨道选中具体区段，并显示它所属线路的属性。
        const track = hitTrack(draft, sx, sy, ev.pointerType === 'touch' ? 14 : 10);
        if (track) {
          selected = { kind: 'line', id: track.line.id };
          segment = trackSegment(track);
          return;
        }
        const stationId = metroEndpoint(draft, sx, sy, ev)?.stationId;
        const line = stationId == null ? null
          : [selectedLine(), ...draft.lines].find(l => l?.stationIds.includes(stationId));
        selected = line ? { kind: 'line', id: line.id } : null;
        segment = null;
        return;
      }
      const node = hitNode(draft.nodes, sx, sy, nodeRadius(ev));
      const road = !node ? hitRoad(draft, sx, sy, radius) : null;
      if (tool === 'node') {
        if (node) throw Object.assign(new Error('此处已有路口，请点击空白处或道路中间。'), { nodeId: node.id });
        if (road) {
          const p = scene.screenToWorld(sx, sy);
          selected = { kind: 'node', id: editor.splitRoad(road.id, p.x, p.y) };
        } else {
          const p = snap(sx, sy, snapRadius(ev));
          selected = { kind: 'node', id: editor.addNode(p.x, p.y) };
        }
        segment = null;
        return;
      }
      if (tool === 'delete') {
        if (node) editor.removeNode(node.id);
        else if (road) editor.removeRoad(road.id);
        selected = null;
        segment = null;
        return;
      }
      const track = !node ? hitTrack(draft, sx, sy, radius) : null;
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
      } else {
        selected = null;
        segment = null;
      }
    });
  }

  function dragPreview(token, update, finish) {
    drag = token;
    return {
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
        const hadPreview = !!token.point || token.kind === 'curve';
        drag = null;
        if (hadPreview) publishPreview();
      }
    };
  }

  function onDragStart(sx, sy, ev) {
    if (!editor) return null;
    const draft = editor.draft;
    if (tool === 'road' && !ev.altKey) {
      const from = roadEndpoint(draft.nodes, sx, sy, ev);
      const byId = new Map(draft.nodes.map(n => [n.id, n]));
      const roadClass = drawClass.value;
      const token = { kind: 'road', from: endpointPoint(from, byId), roadClass };
      return dragPreview(token, (x, y, event = ev) => {
        const to = roadEndpoint(draft.nodes, x, y, event);
        token.point = endpointPoint(to, byId);
        token.snapped = typeof to === 'number';
      }, (x, y, event = ev) => {
        const to = roadEndpoint(draft.nodes, x, y, event);
        linkFrom = null;
        if (!sameEndpoint(from, to)) {
          selected = { kind: 'road', id: editor.addRoad(from, to, roadClass) };
          segment = { kind: 'road', id: selected.id };
        }
      });
    }
    if (tool === 'line' && !ev.altKey) {
      // 站点/路口拖线优先，不能被曲率手柄抢占。
      const from = metroEndpoint(draft, sx, sy, ev);
      if (from) {
        const line = selectedLine();
        const stops = line?.stationIds ?? [];
        const extending = from.stationId != null && (from.stationId === stops[0] || from.stationId === stops.at(-1));
        const targetAt = (x, y, event) => {
          const to = metroEndpoint(draft, x, y, event);
          return to && to.nodeId !== from.nodeId && (!extending || !stops.includes(to.stationId)) ? to : null;
        };
        const token = { kind: 'line', from: from.point, color: extending ? line.color : '#34d399' };
        return dragPreview(token, (x, y, event = ev) => {
          const to = targetAt(x, y, event);
          token.point = to?.point ?? scene.screenToWorld(x, y);
          token.snapped = !!to;
        }, (x, y, event = ev) => {
          const to = targetAt(x, y, event);
          if (!to) return;
          selected = { kind: 'line', id: editor.connectMetro(from.nodeId, to.nodeId, extending ? line.id : undefined) };
          segment = null;
        });
      }
      const info = hitCurveHandle(draft, sx, sy, ev);
      return info ? curveDrag(info, segment, sx, sy) : null;
    }
    if (tool !== 'select' && tool !== 'properties') return null;
    if (tool === 'select') {
      const node = hitNode(draft.nodes, sx, sy, nodeRadius(ev));
      if (node) {
        const token = { kind: 'node', id: node.id };
        const offset = scene.worldToScreen(node.x, node.y);
        const pointAt = (x, y, event) => snap(x + offset.x - sx, y + offset.y - sy, snapRadius(event), node.id);
        return dragPreview(token, (x, y, event = ev) => {
          token.point = pointAt(x, y, event);
        }, (x, y, event = ev) => {
          const p = pointAt(x, y, event);
          selected = { kind: 'node', id: node.id };
          segment = null;
          // 移动节点时保持控制点不动，曲线跟着端点走。
          if (p.x !== node.x || p.y !== node.y) editor.moveNode(node.id, p.x, p.y);
        });
      }
    }
    if (ev.altKey) return null;
    const info = hitCurveHandle(draft, sx, sy, ev);
    return info ? curveDrag(info, segment, sx, sy) : null;
  }

  function onKeyDown(ev) {
    if (!editor) return false;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      if (linkFrom !== null || drag) perform(() => { linkFrom = null; });
      else close(false);
      return true;
    }
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(ev.target?.tagName)) return false;
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
      const key = ev.key.toLowerCase();
      if (key === 'z' || key === 'y') {
        ev.preventDefault();
        history(key === 'y' || ev.shiftKey ? 'redo' : 'undo');
        return true;
      }
    }
    return false;
  }

  return { isActive: () => !!editor, onTap, onDragStart, onKeyDown };
}
