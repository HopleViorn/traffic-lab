import { buildEditedNetwork, createNetworkEditor } from '../simulation/network-editor.js';
import { draftBounds } from '../render/editor-overlay.js';

const HINTS = {
  select: '点选道路或路口；拖动未锁定的路口。空白处拖动地图。',
  node: '点击空白处添加路口；靠近现有路口的横轴或纵轴时自动对齐。',
  road: '依次点击两个水平或垂直对齐的地面路口；方形锁定锚点也可以连接。',
  delete: '点击要删除的道路或路口；删除路口也会删除相连道路。',
  properties: '点击地面道路，然后编辑等级与限速。'
};

export function installEditorControls({ canvas, scene, getDefinition, onEnter, onApply, onClose }) {
  const $ = (id) => document.getElementById(id);
  const entry = $('editNetwork');
  const panel = $('networkEditor');
  const tools = $('editorTools');
  const form = $('roadProperties');
  const classField = $('roadClass');
  const speedField = $('roadSpeed');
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

  function publishPreview() {
    const draft = editor.draft;
    const nodes = new Map(draft.nodes.map(n => [n.id, n]));
    const bounds = draftBounds(nodes.values());
    if (drag?.point) nodes.set(drag.id, { ...nodes.get(drag.id), ...drag.point });
    scene.setEditorPreview({
      nodes, bounds, roads: draft.roads, linkFrom,
      nodeId: selected?.kind === 'node' ? selected.id : null,
      roadId: selected?.kind === 'road' ? selected.id : null,
      errorNodeId: error?.nodeId,
      errorRoadId: error?.roadId
    });
  }

  function render() {
    if (!editor) return;
    const { nodes, roads } = editor.draft;
    const item = selected?.kind === 'node' ? nodes.find(n => n.id === selected.id)
      : selected?.kind === 'road' ? roads.find(r => r.id === selected.id) : null;
    if (!item) selected = null;
    for (const btn of tools.querySelectorAll('[data-tool]')) {
      const active = btn.dataset.tool === tool;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    canvas.dataset.tool = tool;
    $('editorHint').textContent = tool === 'road' && linkFrom != null
      ? `已选路口 #${linkFrom}，请选择另一个对齐的地面路口。` : HINTS[tool];
    selection.hidden = !item;
    selection.textContent = !item ? '' : selected.kind === 'node'
      ? `路口 #${item.id} · (${Number(item.x.toFixed(1))}, ${Number(item.y.toFixed(1))})${item.locked ? ' · 已锁定' : ''}`
      : `道路 #${item.id} · ${item.from} ↔ ${item.to} · ${Number((item.speed * 3.6).toFixed(2))} km/h${item.locked ? ' · 已锁定' : ''}`;
    const editRoad = tool === 'properties' && selected?.kind === 'road' && !item.locked;
    form.hidden = !editRoad;
    if (editRoad) {
      classField.value = item.roadClass;
      speedField.value = String(Number((item.speed * 3.6).toFixed(9)));
    }
    undo.disabled = !editor.canUndo;
    redo.disabled = !editor.canRedo;
    errorBox.textContent = error?.message || '';
    publishPreview();
  }

  function perform(action) {
    drag = null;
    error = null;
    try { action(); } catch (e) { error = e; }
    render();
  }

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
      if (tool !== 'properties' || selected?.kind !== 'road') selected = null;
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
      errorBox.scrollIntoView({ block: 'nearest' });
      return;
    }
    close(true);
  });

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (!editor || form.hidden || selected?.kind !== 'road') return;
    const road = editor.draft.roads.find(r => r.id === selected.id);
    const patch = {};
    if (classField.value !== road.roadClass) patch.roadClass = classField.value;
    if (speedField.valueAsNumber !== Number((road.speed * 3.6).toFixed(9))) {
      patch.speed = speedField.valueAsNumber / 3.6;
    }
    if (Object.keys(patch).length) perform(() => editor.updateRoad(road.id, patch));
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
    let dx = radius, dy = radius;
    for (const n of editor.draft.nodes) {
      if (n.id === excludeId || n.express) continue;
      const p = scene.worldToScreen(n.x, n.y);
      const px = Math.abs(p.x - x), py = Math.abs(p.y - y);
      if (px < dx) { point.x = n.x; dx = px; }
      if (py < dy) { point.y = n.y; dy = py; }
    }
    return point;
  }

  const nodeRadius = (ev) => ev.pointerType === 'touch' ? 16 : 10;
  const snapRadius = (ev) => ev.pointerType === 'touch' ? 12 : 8;

  function onTap(sx, sy, ev) {
    if (!editor) return;
    const draft = editor.draft;
    const node = tool !== 'properties' ? hitNode(draft.nodes, sx, sy, nodeRadius(ev)) : null;
    const road = !node && ['select', 'delete', 'properties'].includes(tool)
      ? hitRoad(draft, sx, sy, ev.pointerType === 'touch' ? 13 : 9) : null;
    perform(() => {
      if (tool === 'node') {
        if (node) throw new Error('此处已有路口，请选择空白处。');
        const p = snap(sx, sy, snapRadius(ev));
        selected = { kind: 'node', id: editor.addNode(p.x, p.y) };
      } else if (tool === 'road') {
        if (!node || node.express) throw new Error('请选择地面路口。');
        if (linkFrom == null) linkFrom = node.id;
        else if (linkFrom === node.id) linkFrom = null;
        else {
          selected = { kind: 'road', id: editor.addRoad(linkFrom, node.id) };
          linkFrom = null;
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
    if (!n || n.locked) return null;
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
