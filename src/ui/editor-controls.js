import { buildEditedNetwork, createNetworkEditor } from '../simulation/network-editor.js';
import { buildArmRects, draftStationExits, draftStationExitsForStations } from '../simulation/walk.js';
import { draftBounds, editorStationPoint, metroTrackGeometry } from '../render/editor-overlay.js';

const HINTS = {
  select: '点选查看属性；拖动路口可移动（按住 Shift 不吸附），拖动空白处可平移地图。',
  node: '点击空白处添加路口；靠近横轴或纵轴时自动对齐，按住 Shift 可自由放置。',
  road: '依次点击两个路口连路，支持任意角度。',
  delete: '点击要删除的路口或道路。删除路口也会移除相连道路、车站及其站序引用。',
  properties: '点击任意路口或道路，编辑其属性。',
  station: '点击地图上的车站或它关联的路口查看；「新增车站 / 迁移车站」后在地图上点选地面路口。',
  line: '选择或新建线路；点地图车站加入停靠站，点彩色轨道切换线路。'
};

const ROAD_LABELS = {
  local: '支路', collector: '次干路', arterial: '主干路', expressway: '快速路', ramp: '匝道'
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
  const addStationButton = $('addStation');
  const moveStationButton = $('moveStation');
  const cancelStationPick = $('cancelStationPick');
  const stationList = $('stationList');
  const stationEmpty = $('stationEmpty');
  const stationNotice = $('stationNotice');
  const stationCandidates = $('stationCandidates');
  const stationCandidatesSummary = $('stationCandidatesSummary');
  const stationCandidateList = $('stationCandidateList');
  const stationCandidateEmpty = $('stationCandidateEmpty');
  const stationForm = $('stationProperties');
  const stationName = $('stationName');
  const stationNodeLabel = $('stationNodeLabel');
  const lineEditor = $('lineEditor');
  const lineList = $('editorLineList');
  const lineEmpty = $('lineEmpty');
  const lineNotice = $('lineNotice');
  const lineForm = $('lineProperties');
  const lineName = $('lineName');
  const lineColor = $('lineColor');
  const lineTrainCount = $('lineTrainCount');
  const lineRoute = $('lineRoute');
  const lineStops = $('lineStops');
  const lineStationCandidates = $('lineStationCandidates');
  const lineStationCandidatesSummary = $('lineStationCandidatesSummary');
  const lineStationList = $('lineStationList');
  const lineStationEmpty = $('lineStationEmpty');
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
  let stationSnapshot = null;
  let pick = null;
  let pickReturnFocus = null;
  let stationNoticeText = '';
  let lineNoticeText = '';

  const nodeLabel = n => `路口 #${n.id} · (${Math.round(n.x)}, ${Math.round(n.y)})`;

  function nodeCandidates({ nodes, stations }, moving = null) {
    const occupied = new Set(stations.filter(s => s.id !== moving?.id).map(s => s.nodeId));
    return nodes.filter(n => !n.express && !occupied.has(n.id) && n.id !== moving?.nodeId);
  }

  function focusedKey(container) {
    const active = document.activeElement;
    return active && container.contains(active) ? active.dataset.key : null;
  }

  function focusChoice(container, key) {
    const target = [...container.children].find(el => el.dataset.key === key);
    target?.focus({ preventScroll: true });
    return !!target;
  }

  function choiceButton(key, pressed) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'choice-btn';
    button.dataset.key = key;
    if (pressed != null) button.setAttribute('aria-pressed', String(pressed));
    return button;
  }

  function renderStationList(stations, station) {
    const focused = focusedKey(stationList);
    stationList.replaceChildren(...stations.map(s => {
      const button = choiceButton(`s${s.id}`, s.id === station?.id);
      const name = document.createElement('span');
      const id = document.createElement('small');
      name.textContent = s.name;
      id.textContent = `#${s.id}`;
      button.title = `${s.name} · 路口 #${s.nodeId}`;
      button.append(name, id);
      return button;
    }));
    stationEmpty.hidden = stations.length > 0;
    if (focused) focusChoice(stationList, focused);
  }

  function renderLineList(lines, line) {
    const focused = focusedKey(lineList);
    lineList.replaceChildren(...lines.map(l => {
      const button = choiceButton(`l${l.id}`, l.id === line?.id);
      const dot = document.createElement('i');
      const name = document.createElement('span');
      const count = document.createElement('small');
      dot.className = 'choice-dot';
      dot.style.background = l.color;
      name.textContent = l.name;
      count.textContent = `${l.stationIds.length} 站`;
      button.title = `${l.name} · ${l.stationIds.length} 站`;
      button.append(dot, name, count);
      return button;
    }));
    lineEmpty.hidden = lines.length > 0;
    if (focused) focusChoice(lineList, focused);
  }

  function renderChoices(container, items, prefix, label) {
    const focused = focusedKey(container);
    container.replaceChildren(...items.map(item => {
      const button = choiceButton(`${prefix}${item.id}`);
      const name = document.createElement('span');
      name.textContent = label(item);
      button.append(name);
      return button;
    }));
    if (focused) focusChoice(container, focused);
  }

  function publishPreview(lines = editor.draft.lines) {
    const draft = editor.draft;
    const nodes = new Map(draft.nodes.map(n => [n.id, n]));
    const bounds = draftBounds(nodes.values());
    if (drag?.point) nodes.set(drag.id, { ...nodes.get(drag.id), ...drag.point });
    const pickStation = pick?.kind === 'move' ? draft.stations.find(s => s.id === pick.stationId) : null;
    // 出口只在草稿发布时算一次，和运行图的街角几何共用同一套算法。
    const stationExits = draftStationExitsForStations(nodes, draft.roads, draft.stations);
    scene.setEditorPreview({
      nodes, bounds, roads: draft.roads, stations: draft.stations, lines, river: draft.river, linkFrom,
      stationExits,
      pickNodes: new Set(pick && tool === 'station' ? nodeCandidates(draft, pickStation).map(n => n.id) : []),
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

  function renderMetro({ nodes, stations, lines }, item) {
    stationEditor.hidden = tool !== 'station';
    lineEditor.hidden = tool !== 'line';
    if (lineEditor.hidden) lineSnapshot = null;
    if (stationEditor.hidden) {
      pick = null;
      stationSnapshot = null;
    } else {
      const station = selected?.kind === 'station' ? item : null;
      if (pick?.kind === 'move' && (!station || pick.stationId !== station.id)) pick = null;
      const addCandidates = nodeCandidates({ nodes, stations });
      const moveCandidates = station ? nodeCandidates({ nodes, stations }, station) : [];
      renderStationList(stations, station);
      addStationButton.disabled = !addCandidates.length;
      addStationButton.title = addCandidates.length ? '' : '没有可用的地面路口';
      moveStationButton.disabled = !station || !moveCandidates.length;
      moveStationButton.title = !station ? '请先选择车站'
        : moveCandidates.length ? '' : '没有其他可用的地面路口';
      cancelStationPick.hidden = !pick;
      const notice = pick
        ? (pick.kind === 'add'
          ? '点地图或下方路口新增车站；高架或已占用路口不可用。Esc 取消。'
          : '点地图或下方路口迁移当前车站；高架或已占用路口不可用。Esc 取消。')
        : stationNoticeText;
      stationNotice.hidden = !notice;
      stationNotice.textContent = notice;
      stationCandidates.hidden = !pick;
      if (pick) {
        const candidates = pick.kind === 'add' ? addCandidates : moveCandidates;
        stationCandidatesSummary.textContent =
          `${pick.kind === 'add' ? '新增' : '迁移'} · 可选地面路口（${candidates.length}）`;
        renderChoices(stationCandidateList, candidates, 'n', nodeLabel);
        stationCandidateEmpty.hidden = candidates.length > 0;
      }
      stationForm.hidden = !station;
      if (station) {
        // 迁移或其它操作触发重绘时，不覆盖正在输入、尚未保存的站名。
        if (!stationSnapshot || stationSnapshot.id !== station.id || stationSnapshot.name !== station.name) {
          stationName.value = station.name;
        }
        stationSnapshot = { id: station.id, name: station.name, nodeId: station.nodeId };
        const node = nodes.find(n => n.id === station.nodeId);
        stationNodeLabel.textContent = node ? nodeLabel(node) : `路口 #${station.nodeId}（不存在）`;
      } else {
        stationSnapshot = null;
      }
    }
    if (!lineEditor.hidden) {
      const line = selected?.kind === 'line' ? item : null;
      renderLineList(lines, line);
      lineForm.hidden = lineRoute.hidden = !line;
      lineNotice.hidden = !line || !lineNoticeText;
      lineNotice.textContent = lineNoticeText;
      if (!line) { lineSnapshot = null; return; }
      const sameLine = lineSnapshot?.id === line.id;
      if (!sameLine || lineSnapshot.name !== line.name) lineName.value = line.name;
      if (!sameLine || lineSnapshot.color !== line.color) lineColor.value = line.color;
      if (!sameLine || lineSnapshot.trainCount !== line.trainCount) lineTrainCount.value = line.trainCount;
      lineSnapshot = { id: line.id, name: line.name, color: line.color, trainCount: line.trainCount };
      const byId = new Map(stations.map(s => [s.id, s]));
      lineStops.replaceChildren(...line.stationIds.map((stationId, index) => {
        const stop = document.createElement('li');
        const row = document.createElement('div');
        const name = document.createElement('span');
        const transfer = lines.some(other => other.id !== line.id && other.stationIds.includes(stationId));
        name.textContent = `${byId.get(stationId)?.name ?? `车站 #${stationId}`}${transfer ? '（换乘）' : ''}`;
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
        stop.append(row);
        return stop;
      }));
      const available = stations.filter(s => !line.stationIds.includes(s.id));
      lineStationCandidatesSummary.textContent = `可添加停靠站（${available.length}）`;
      renderChoices(lineStationList, available, 's', station => station.name);
      lineStationEmpty.hidden = available.length > 0;
      lineStationEmpty.textContent = stations.length ? '所有车站都已在此线路停靠。' : '尚未创建车站。';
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
    $('editorHint').textContent = pick
      ? `点选一个可用地面路口${pick.kind === 'add' ? '新增车站' : '迁移车站'}；Esc 取消。`
      : tool === 'road' && linkFrom != null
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

  for (const details of [stationCandidates, lineStationCandidates]) {
    details.addEventListener('toggle', () => { if (editor) scene.resize(); });
  }

  function close(applied) {
    editor = null;
    drag = null;
    error = null;
    pick = null;
    pickReturnFocus = null;
    stationSnapshot = null;
    lineSnapshot = null;
    stationNoticeText = '';
    lineNoticeText = '';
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
    pick = null;
    pickReturnFocus = null;
    stationSnapshot = null;
    lineSnapshot = null;
    stationNoticeText = '';
    lineNoticeText = '';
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
      pick = null;
      stationNoticeText = '';
      lineNoticeText = '';
      if (!['select', 'properties'].includes(tool)) selected = null;
    });
  });

  function history(method) {
    if (!editor || !editor[method === 'undo' ? 'canUndo' : 'canRedo']) return;
    perform(() => {
      editor[method]();
      linkFrom = null;
      pick = null;
      stationNoticeText = '';
      lineNoticeText = '';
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

  stationList.addEventListener('click', ev => {
    const button = ev.target.closest('[data-key]');
    if (!editor || !button) return;
    perform(() => {
      pick = null;
      stationNoticeText = '';
      selected = { kind: 'station', id: Number(button.dataset.key.slice(1)) };
    });
  });

  function startPick(kind) {
    if (!editor || tool !== 'station') return;
    const station = selected?.kind === 'station'
      ? editor.draft.stations.find(s => s.id === selected.id) : null;
    if (kind === 'move' && !station) return;
    const candidates = nodeCandidates(editor.draft, kind === 'move' ? station : null);
    if (!candidates.length) {
      error = new Error(kind === 'add' ? '没有可用的地面路口。' : '没有其他可用的地面路口。');
      render();
      revealError();
      return;
    }
    pick = { kind, stationId: station?.id };
    pickReturnFocus = kind === 'add' ? addStationButton : moveStationButton;
    stationNoticeText = '';
    stationCandidates.open = false;
    perform(() => {});
    stationCandidatesSummary.focus();
  }

  function cancelPick() {
    if (!pick) return;
    const target = pickReturnFocus;
    perform(() => {
      pick = null;
      stationNoticeText = '';
    });
    target?.focus();
  }

  function pickStationNode(nodeId) {
    const draft = editor.draft;
    const node = draft.nodes.find(n => n.id === nodeId);
    if (!node) throw new Error('请点击一个地面路口。');
    if (node.express) {
      throw Object.assign(new Error('地铁站只能关联地面路口，不能选择高架路口。'), { nodeId });
    }
    const moving = pick.kind === 'move' ? draft.stations.find(s => s.id === pick.stationId) : null;
    if (pick.kind === 'move' && !moving) throw new Error('找不到要迁移的车站。');
    const occupant = draft.stations.find(s => s.nodeId === nodeId && s.id !== moving?.id);
    if (occupant) {
      throw Object.assign(new Error(`路口 #${nodeId} 已关联车站「${occupant.name}」，请另选地面路口。`), { nodeId });
    }
    if (pick.kind === 'add') {
      selected = { kind: 'station', id: editor.addStation(nodeId) };
      pick = null;
      stationNoticeText = '已新增车站，可填写站名。';
    } else if (moving.nodeId === nodeId) {
      pick = null;
      stationNoticeText = '该车站已关联此路口。';
    } else {
      // 迁移只改 nodeId，不使用输入框里尚未保存的站名覆盖旧站名。
      editor.updateStation(moving.id, { nodeId });
      pick = null;
      stationNoticeText = `「${moving.name}」已迁移到 ${nodeLabel(node)}。`;
    }
  }

  addStationButton.addEventListener('click', () => startPick('add'));
  moveStationButton.addEventListener('click', () => startPick('move'));
  cancelStationPick.addEventListener('click', () => cancelPick());

  stationCandidateList.addEventListener('click', ev => {
    const button = ev.target.closest('[data-key]');
    if (!editor || !button || !pick) return;
    perform(() => pickStationNode(Number(button.dataset.key.slice(1))));
    if (!error && selected?.kind === 'station') focusChoice(stationList, `s${selected.id}`);
  });

  stationForm.addEventListener('submit', ev => {
    ev.preventDefault();
    if (!editor || stationForm.hidden || selected?.kind !== 'station') return;
    perform(() => editor.updateStation(selected.id, { name: stationName.value.trim() }));
  });
  $('removeStation').addEventListener('click', () => {
    if (editor && selected?.kind === 'station') perform(() => {
      pick = null;
      stationNoticeText = '';
      editor.removeStation(selected.id);
    });
  });

  lineList.addEventListener('click', ev => {
    const button = ev.target.closest('[data-key]');
    if (!editor || !button) return;
    perform(() => {
      lineNoticeText = '';
      selected = { kind: 'line', id: Number(button.dataset.key.slice(1)) };
    });
  });
  $('addLine').addEventListener('click', () => {
    if (editor) perform(() => {
      lineNoticeText = '';
      selected = { kind: 'line', id: editor.addLine() };
    });
  });
  function commitLineColor() {
    const line = editor && !lineForm.hidden && selectedLine();
    if (!line || line.color.toLowerCase() === lineColor.value) return;
    perform(() => editor.updateLine(line.id, { color: lineColor.value }));
  }

  lineColor.addEventListener('input', () => {
    const line = editor && !lineForm.hidden && selectedLine();
    if (!line) return;
    const next = { ...line, color: lineColor.value };
    const lines = editor.draft.lines.map(item => item.id === line.id ? next : item);
    renderLineList(lines, next);
    publishPreview(lines);
  });
  lineColor.addEventListener('change', commitLineColor);

  lineForm.addEventListener('submit', ev => {
    ev.preventDefault();
    if (!editor || lineForm.hidden || selected?.kind !== 'line') return;
    perform(() => editor.updateLine(selected.id, {
      name: lineName.value.trim(), color: lineColor.value, trainCount: lineTrainCount.valueAsNumber
    }));
  });
  $('removeLine').addEventListener('click', () => {
    if (editor && selected?.kind === 'line') perform(() => {
      lineNoticeText = '';
      editor.removeLine(selected.id);
    });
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

  lineStationList.addEventListener('click', ev => {
    const button = ev.target.closest('[data-key]');
    const line = editor && selectedLine();
    if (!line || !button) return;
    const station = editor.draft.stations.find(s => s.id === Number(button.dataset.key.slice(1)));
    if (!station) return;
    perform(() => {
      appendStation(station.id);
      lineNoticeText = `已添加「${station.name}」到「${line.name}」。`;
    });
    const next = lineStationList.querySelector('button')
      ?? lineStops.querySelector('li:last-child button:not(:disabled)') ?? lineName;
    next.focus({ preventScroll: true });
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
    (target ?? lineStationList.querySelector('button') ?? lineName).focus({ preventScroll: true });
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

  function hitStation({ nodes, stations, roads }, sx, sy, radius) {
    const byId = new Map(nodes.map(n => [n.id, n]));
    const rects = buildArmRects(nodes, roads);
    const points = stations.flatMap(station => {
      const node = byId.get(station.nodeId);
      if (!node) return [];
      // 站厅锚点保持原有点选习惯；街角出口也能直接命中同一个车站。
      return [
        { ...station, ...editorStationPoint(node) },
        ...draftStationExits(nodes, roads, station, rects).map(exit => ({ ...station, ...exit }))
      ];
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

  function hitTrack(draft, sx, sy, radius) {
    const unit = 1 / scene.getView().scale;
    const { segments } = metroTrackGeometry(draft.nodes, draft.stations, draft.lines, unit);
    let best = null;
    let distance = radius;
    for (const segment of segments) {
      const a = scene.worldToScreen(segment.a.x, segment.a.y);
      const b = scene.worldToScreen(segment.b.x, segment.b.y);
      const dx = b.x - a.x, dy = b.y - a.y;
      const lengthSquared = dx * dx + dy * dy;
      if (!lengthSquared) continue;
      const t = Math.max(0, Math.min(1, ((sx - a.x) * dx + (sy - a.y) * dy) / lengthSquared));
      const d = Math.hypot(sx - a.x - t * dx, sy - a.y - t * dy);
      if (d < distance) { best = segment; distance = d; }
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
        if (pick) {
          const target = node ?? (station ? draft.nodes.find(n => n.id === station.nodeId) : null);
          if (!target) throw new Error('请点击一个地面路口。');
          pickStationNode(target.id);
          return;
        }
        // 缩得很小时车站标记会靠近路口，选择离点击位置更近的对象。
        const distance = (point) => {
          if (!point) return Infinity;
          const p = scene.worldToScreen(point.x, point.y);
          return Math.hypot(p.x - sx, p.y - sy);
        };
        stationNoticeText = '';
        if (station && distance(station) <= distance(node)) {
          selected = { kind: 'station', id: station.id };
        } else if (node) {
          const existing = draft.stations.find(s => s.nodeId === node.id);
          if (existing) selected = { kind: 'station', id: existing.id };
          else {
            stationNoticeText = node.express
              ? '高架路口不能关联地铁站，请选择地面路口。'
              : '点「新增车站」后再在地图上选择这个路口。';
          }
        } else {
          selected = null;
        }
      } else if (tool === 'line') {
        const line = selectedLine();
        if (station) {
          if (!line) throw new Error('请先选择或新增线路。');
          if (line.stationIds.includes(station.id)) {
            lineNoticeText = `「${station.name}」已在此线路停靠。`;
          } else {
            appendStation(station.id);
            lineNoticeText = `已添加「${station.name}」到「${line.name}」。`;
          }
        } else {
          const track = hitTrack(draft, sx, sy, ev.pointerType === 'touch' ? 14 : 10);
          if (track) {
            selected = { kind: 'line', id: track.line.id };
            lineNoticeText = `已切换到「${track.line.name}」；点车站可加入停靠站。`;
          } else {
            lineNoticeText = '';
          }
        }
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
      if (pick) cancelPick();
      else if (linkFrom != null || drag) perform(() => { linkFrom = null; });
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
