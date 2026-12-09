import { buildEditedNetwork, createNetworkEditor } from '../simulation/network-editor.js';
import { draftBounds, editorStationPoint } from '../render/editor-overlay.js';

const HINTS = {
  select: '点选查看属性；拖动路口可移动（按住 Shift 不吸附），拖动空白处可平移地图。',
  node: '点击空白处添加路口；靠近横轴或纵轴时自动对齐，按住 Shift 可自由放置。',
  road: '依次点击两个路口连路，支持任意角度。',
  delete: '点击要删除的路口或道路。删除路口也会移除相连道路、车站及其站序引用。',
  properties: '点击任意路口或道路，编辑其属性。',
  station: '点击路口添加地铁站，或点击地图上的站点查看并编辑。',
  line: '选择或新建线路；点击地图上的地铁站，或使用列表添加停靠站。'
};

const ROAD_LABELS = {
  local: '支路', arterial: '主干路', expressway: '快速路', ramp: '匝道'
};

export function installEditorControls({ canvas, scene, getDefinition, onEnter, onApply, onClose }) {
  const $ = (id) => document.getElementById(id);
  const entry = $('editNetwork');
  const panel = $('networkEditor');
  const tools = $('editorTools');
  const nodeForm = $('nodeProperties');
  const signalField = $('nodeSignalized');
  const expressField = $('nodeExpress');
  const homeField = $('nodeHome');
  const workField = $('nodeWork');
  const roadForm = $('roadProperties');
  const classField = $('roadClass');
  const speedField = $('roadSpeed');
  const walkField = $('roadWalkable');
  const stationEditor = $('stationEditor');
  const stationPicker = $('editorStation');
  const newStationNode = $('newStationNode');
  const addStationButton = $('addStation');
  const stationForm = $('stationProperties');
  const stationName = $('stationName');
  const stationNode = $('stationNode');
  const lineEditor = $('lineEditor');
  const linePicker = $('editorLine');
  const lineForm = $('lineProperties');
  const lineName = $('lineName');
  const lineColor = $('lineColor');
  const lineTrainCount = $('lineTrainCount');
  const lineRoute = $('lineRoute');
  const lineStops = $('lineStops');
  const lineStation = $('lineStation');
  const appendStationButton = $('appendLineStation');
  const toggle = $('toggleEditor');
  const undo = $('editorUndo');
  const redo = $('editorRedo');
  const selection = $('editorSelection');
  const errorBox = $('editorError');
  let editor = null;
  let tool = 'select';
  let selected = null;
  let linkFrom = null;
  let drag = null;
  let error = null;
  let lineSnapshot = null;

  function publishPreview() {
    const draft = editor.draft;
    const nodes = new Map(draft.nodes.map(n => [n.id, n]));
    const bounds = draftBounds(nodes.values());
    if (drag?.point) nodes.set(drag.id, { ...nodes.get(drag.id), ...drag.point });
    scene.setEditorPreview({
      nodes, bounds, roads: draft.roads, stations: draft.stations, lines: draft.lines, linkFrom,
      homes: new Set(draft.homeColumns.flat()), works: new Set(draft.workColumns.flat()), tool,
      nodeId: selected?.kind === 'node' ? selected.id : null,
      roadId: selected?.kind === 'road' ? selected.id : null,
      stationId: selected?.kind === 'station' ? selected.id : null,
      lineId: selected?.kind === 'line' ? selected.id : null,
      errorNodeId: error?.nodeId,
      errorRoadId: error?.roadId,
      errorStationId: error?.stationId,
      errorLineId: error?.lineId
    });
  }

  function populatePicker(picker, items, label, id, empty) {
    const previous = picker.value;
    const options = items.map(item => new Option(label(item), String(item.id)));
    if (empty) options.unshift(new Option(empty, ''));
    picker.replaceChildren(...options);
    if (id != null) picker.value = String(id);
    else if (options.some(option => option.value === previous)) picker.value = previous;
  }

  function renderMetro({ nodes, stations, lines }, item) {
    stationEditor.hidden = tool !== 'station';
    lineEditor.hidden = tool !== 'line';
    if (lineEditor.hidden) lineSnapshot = null;
    if (!stationEditor.hidden) {
      const station = selected?.kind === 'station' ? item : null;
      const occupied = new Set(stations.map(s => s.nodeId));
      const groundNodes = nodes.filter(n => !n.express);
      const available = groundNodes.filter(n => !occupied.has(n.id));
      const label = n => `路口 #${n.id} · (${Math.round(n.x)}, ${Math.round(n.y)})`;
      populatePicker(stationPicker, stations, s => s.name, station?.id ?? '', '请选择车站');
      populatePicker(newStationNode, available, label, null, available.length ? null : '无可用地面路口');
      newStationNode.disabled = addStationButton.disabled = !available.length;
      stationForm.hidden = !station;
      if (station) {
        stationName.value = station.name;
        const choices = nodes.filter(n => n.id === station.nodeId || (!n.express && !occupied.has(n.id)));
        populatePicker(stationNode, choices,
          n => n.express ? `${label(n)} · 高架，请改选` : label(n), station.nodeId);
      }
    }
    if (!lineEditor.hidden) {
      const line = selected?.kind === 'line' ? item : null;
      populatePicker(linePicker, lines, l => l.name, line?.id ?? '', '请选择线路');
      lineForm.hidden = lineRoute.hidden = !line;
      if (!line) { lineSnapshot = null; return; }
      const metadata = [line.id, line.name, line.color, line.trainCount];
      if (!lineSnapshot || metadata.some((value, index) => value !== lineSnapshot[index])) {
        lineName.value = line.name;
        lineColor.value = line.color;
        lineTrainCount.value = line.trainCount;
      }
      lineSnapshot = metadata;
      const byId = new Map(stations.map(s => [s.id, s]));
      lineStops.replaceChildren(...line.stationIds.map((id, index) => {
        const item = document.createElement('li');
        const row = document.createElement('div');
        const name = document.createElement('span');
        const transfer = lines.some(other => other.id !== line.id && other.stationIds.includes(id));
        name.textContent = `${byId.get(id)?.name ?? `车站 #${id}`}${transfer ? '（换乘）' : ''}`;
        row.className = 'editor-stop';
        row.append(name);
        for (const [action, text, label, disabled] of [
          ['up', '↑', '上移', index === 0],
          ['down', '↓', '下移', index === line.stationIds.length - 1],
          ['remove', '×', '移除', false]
        ]) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'icon-btn';
          button.textContent = text;
          button.title = `${label} ${name.textContent}`;
          button.setAttribute('aria-label', button.title);
          button.dataset.action = action;
          button.dataset.index = index;
          button.disabled = disabled;
          row.append(button);
        }
        item.append(row);
        return item;
      }));
      const available = stations.filter(s => !line.stationIds.includes(s.id));
      populatePicker(lineStation, available, s => s.name, null, available.length ? null : '无可添加车站');
      lineStation.disabled = appendStationButton.disabled = !available.length;
    }
  }

  function render() {
    if (!editor) return;
    const draft = editor.draft;
    const { nodes, roads, homeColumns, workColumns, stations, lines } = draft;
    const byKind = { node: nodes, road: roads, station: stations, line: lines };
    const kind = selected?.kind;
    const item = byKind[kind]?.find(candidate => candidate.id === selected.id);
    if (!item) selected = null;
    for (const btn of tools.querySelectorAll('[data-tool]')) {
      const active = btn.dataset.tool === tool;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    canvas.dataset.tool = tool;
    $('editorHint').textContent = tool === 'road' && linkFrom != null
      ? `已选路口 #${linkFrom}，请选择另一个路口。再次点击起点可取消。` : HINTS[tool];
    let summary = '';
    if (item && kind === 'node') {
      summary = `路口 #${item.id} · (${Number(item.x.toFixed(1))}, ${Number(item.y.toFixed(1))})`;
    } else if (item && kind === 'road') {
      summary = `道路 #${item.id} · ${item.from} ↔ ${item.to} · ${ROAD_LABELS[item.roadClass]}`;
    } else if (item && kind === 'station') {
      const serving = lines.filter(line => line.stationIds.includes(item.id)).map(line => line.name);
      summary = `${item.name} · 路口 #${item.nodeId} · ${serving.length ? serving.join(' / ') : '尚无线路停靠'}`;
      if (serving.length > 1) summary += '（换乘）';
    } else if (item && kind === 'line') {
      summary = `${item.name} · ${item.stationIds.length} 站 · ${item.trainCount} 列车`;
      if (item.stationIds.length < 2) summary += ' · 至少需要 2 站';
    }
    selection.hidden = !summary;
    selection.textContent = summary;
    const showProperties = tool === 'select' || tool === 'properties';
    nodeForm.hidden = !(showProperties && selected?.kind === 'node');
    roadForm.hidden = !(showProperties && selected?.kind === 'road');
    if (!nodeForm.hidden) {
      signalField.checked = !!item.signalized;
      expressField.checked = !!item.express;
      homeField.checked = homeColumns.flat().includes(item.id);
      workField.checked = workColumns.flat().includes(item.id);
    }
    if (!roadForm.hidden) {
      classField.value = item.roadClass;
      speedField.value = String(Number((item.speed * 3.6).toFixed(9)));
      walkField.checked = !!item.walkable;
    }
    renderMetro(draft, item);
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
    document.body.classList.remove('is-editing');
    entry.setAttribute('aria-expanded', 'false');
    panel.hidden = true;
    delete canvas.dataset.tool;
    scene.setEditorPreview(null);
    onClose(applied);
    entry.focus({ preventScroll: true });
  }

  entry.addEventListener('click', () => {
    if (editor) return;
    editor = createNetworkEditor(getDefinition());
    tool = 'select';
    selected = null;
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

  tools.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-tool]');
    if (!editor || !btn || btn.dataset.tool === tool) return;
    perform(() => {
      tool = btn.dataset.tool;
      linkFrom = null;
      if (!['select', 'properties'].includes(tool)) selected = null;
    });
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
    const draft = editor.draft;
    try {
      onApply(draft, buildEditedNetwork(draft));
    } catch (e) {
      error = e;
      drag = null;
      render();
      scene.resize();
      // 窄屏工具栏可滚动，应用失败时确保原因可见。
      revealError();
      return;
    }
    close(true);
  });

  nodeForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (!editor || nodeForm.hidden || selected?.kind !== 'node') return;
    perform(() => editor.updateNode(selected.id, {
      signalized: signalField.checked, express: expressField.checked,
      home: homeField.checked, work: workField.checked
    }));
  });

  roadForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (!editor || roadForm.hidden || selected?.kind !== 'road') return;
    const road = editor.draft.roads.find(r => r.id === selected.id);
    const patch = {};
    if (classField.value !== road.roadClass) patch.roadClass = classField.value;
    if (speedField.valueAsNumber !== Number((road.speed * 3.6).toFixed(9))) {
      patch.speed = speedField.valueAsNumber / 3.6;
    }
    if (walkField.checked !== !!road.walkable) patch.walkable = walkField.checked;
    if (Object.keys(patch).length) perform(() => editor.updateRoad(road.id, patch));
  });

  $('removeNode').addEventListener('click', () => {
    if (editor && selected?.kind === 'node') perform(() => editor.removeNode(selected.id));
  });
  $('removeRoad').addEventListener('click', () => {
    if (editor && selected?.kind === 'road') perform(() => editor.removeRoad(selected.id));
  });

  stationPicker.addEventListener('change', () => {
    if (!editor) return;
    perform(() => { selected = pickItem('station', editor.draft.stations, stationPicker); });
  });

  function pickItem(kind, items, picker) {
    const item = items.find(item => String(item.id) === picker.value);
    return item ? { kind, id: item.id } : null;
  }

  function selectStationAt(nodeId) {
    const station = editor.draft.stations.find(s => s.nodeId === nodeId);
    selected = { kind: 'station', id: station?.id ?? editor.addStation(nodeId) };
  }

  addStationButton.addEventListener('click', () => {
    if (!editor || addStationButton.disabled) return;
    perform(() => selectStationAt(Number(newStationNode.value)));
  });
  stationForm.addEventListener('submit', ev => {
    ev.preventDefault();
    if (!editor || stationForm.hidden || selected?.kind !== 'station') return;
    perform(() => editor.updateStation(selected.id, {
      name: stationName.value.trim(), nodeId: Number(stationNode.value)
    }));
  });
  $('removeStation').addEventListener('click', () => {
    if (editor && selected?.kind === 'station') perform(() => editor.removeStation(selected.id));
  });

  linePicker.addEventListener('change', () => {
    if (!editor) return;
    perform(() => { selected = pickItem('line', editor.draft.lines, linePicker); });
  });
  $('addLine').addEventListener('click', () => {
    if (editor) perform(() => { selected = { kind: 'line', id: editor.addLine() }; });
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

  function selectedLine() {
    return selected?.kind === 'line' ? editor.draft.lines.find(line => line.id === selected.id) : null;
  }

  function appendStation(stationId) {
    const line = selectedLine();
    if (!line) throw new Error('请先选择或新增线路。');
    if (line.stationIds.includes(stationId)) throw new Error('这座车站已在此线路停靠。');
    editor.updateLine(line.id, { stationIds: [...line.stationIds, stationId] });
  }

  appendStationButton.addEventListener('click', () => {
    if (editor && !appendStationButton.disabled) perform(() => appendStation(Number(lineStation.value)));
  });
  lineStops.addEventListener('click', ev => {
    const button = ev.target.closest('[data-action]');
    const line = editor && selectedLine();
    if (!line || !button || button.disabled) return;
    const index = Number(button.dataset.index);
    const { action } = button.dataset;
    const ids = [...line.stationIds];
    const nextIndex = action === 'up' ? index - 1 : index + 1;
    if (action === 'remove') ids.splice(index, 1);
    else [ids[index], ids[nextIndex]] = [ids[nextIndex], ids[index]];
    perform(() => editor.updateLine(line.id, { stationIds: ids }));
    const targetIndex = action === 'remove' ? Math.min(index, ids.length - 1) : nextIndex;
    const row = lineStops.children[targetIndex];
    const target = row?.querySelector(`[data-action="${action}"]:not(:disabled)`) ?? row?.querySelector('button:not(:disabled)');
    (target ?? (appendStationButton.disabled ? lineName : appendStationButton)).focus({ preventScroll: true });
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

  function hitStation({ nodes, stations }, sx, sy, radius) {
    const byId = new Map(nodes.map(n => [n.id, n]));
    const points = stations.flatMap(station => {
      const node = byId.get(station.nodeId);
      return node ? [{ ...station, ...editorStationPoint(node) }] : [];
    });
    return hitNode(points, sx, sy, radius);
  }

  function hitRoad({ nodes, roads }, sx, sy, radius) {
    const byId = new Map(nodes.map(n => [n.id, scene.worldToScreen(n.x, n.y)]));
    let best = null;
    let distance = radius;
    for (const r of roads) {
      const a = byId.get(r.from);
      const b = byId.get(r.to);
      const dx = b.x - a.x, dy = b.y - a.y;
      const lengthSquared = dx * dx + dy * dy;
      if (!lengthSquared) continue;
      const t = Math.max(0, Math.min(1, ((sx - a.x) * dx + (sy - a.y) * dy) / lengthSquared));
      const d = Math.hypot(sx - a.x - t * dx, sy - a.y - t * dy);
      if (d < distance) { best = r; distance = d; }
    }
    return best;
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

  const nodeRadius = (ev) => ev.pointerType === 'touch' ? 16 : 10;
  const snapRadius = (ev) => ev.shiftKey ? 0 : ev.pointerType === 'touch' ? 9 : 6;

  function onTap(sx, sy, ev) {
    if (!editor) return;
    const draft = editor.draft;
    const node = hitNode(draft.nodes, sx, sy, nodeRadius(ev));
    const road = !node && ['select', 'delete', 'properties'].includes(tool)
      ? hitRoad(draft, sx, sy, ev.pointerType === 'touch' ? 13 : 9) : null;
    const station = ['station', 'line'].includes(tool) ? hitStation(draft, sx, sy, nodeRadius(ev)) : null;
    perform(() => {
      if (tool === 'node') {
        if (node) throw new Error('此处已有路口，请选择空白处。');
        const p = snap(sx, sy, snapRadius(ev));
        selected = { kind: 'node', id: editor.addNode(p.x, p.y) };
      } else if (tool === 'road') {
        if (!node) throw new Error('请点击一个路口。');
        if (linkFrom == null) linkFrom = node.id;
        else if (linkFrom === node.id) linkFrom = null;
        else {
          selected = { kind: 'road', id: editor.addRoad(linkFrom, node.id) };
          linkFrom = null;
        }
      } else if (tool === 'station') {
        // 缩得很小时车站标记会靠近路口，选择离点击位置更近的对象。
        const distance = (point) => {
          if (!point) return Infinity;
          const p = scene.worldToScreen(point.x, point.y);
          return Math.hypot(p.x - sx, p.y - sy);
        };
        if (station && distance(station) <= distance(node)) selected = { kind: 'station', id: station.id };
        else if (node) selectStationAt(node.id);
        else selected = null;
      } else if (tool === 'line') {
        if (station) appendStation(station.id);
      } else {
        selected = node ? { kind: 'node', id: node.id } : road ? { kind: 'road', id: road.id } : null;
        if (tool === 'delete') {
          if (node) editor.removeNode(node.id);
          else if (road) editor.removeRoad(road.id);
        }
      }
    });
  }

  function onDragStart(sx, sy, ev) {
    if (!editor || tool !== 'select') return null;
    const n = hitNode(editor.draft.nodes, sx, sy, nodeRadius(ev));
    if (!n) return null;
    const token = { id: n.id, point: null };
    const offset = scene.worldToScreen(n.x, n.y);
    drag = token;
    const pointAt = (x, y) => snap(x + offset.x - sx, y + offset.y - sy, snapRadius(ev), n.id);
    return {
      move(x, y) {
        if (drag !== token) return;
        selected = { kind: 'node', id: n.id };
        token.point = pointAt(x, y);
        publishPreview();
      },
      end(x, y) {
        if (drag !== token) return;
        const p = pointAt(x, y);
        perform(() => {
          if (p.x !== n.x || p.y !== n.y) editor.moveNode(n.id, p.x, p.y);
        });
      },
      cancel() {
        if (drag !== token) return;
        drag = null;
        render();
      }
    };
  }

  function onKeyDown(ev) {
    if (!editor) return false;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      if (linkFrom != null || drag) perform(() => { linkFrom = null; });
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
