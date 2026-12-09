import { MARGIN, ROAD_SPEC } from '../simulation/constants.js';

export function draftBounds(nodes) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - MARGIN);
    minY = Math.min(minY, n.y - MARGIN);
    maxX = Math.max(maxX, n.x + MARGIN);
    maxY = Math.max(maxY, n.y + MARGIN);
  }
  return { minX, minY, maxX, maxY };
}

export function drawEditorOverlay(ctx, preview, scale, drawMetroLine) {
  const { nodes, roads, roadId, nodeId, linkFrom, errorRoadId, errorNodeId } = preview;
  const px = 1 / scale;
  const drawRoad = (r) => {
    const a = nodes.get(r.from);
    const b = nodes.get(r.to);
    if (!a || !b) return;
    const invalid = !r.locked && a.x !== b.x && a.y !== b.y;
    const highlighted = r.id === roadId || r.id === errorRoadId;
    const width = Math.max((ROAD_SPEC[r.roadClass]?.width || 18) * 0.58, 3 * px);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.lineWidth = width + 2 * px;
    ctx.strokeStyle = r.id === errorRoadId ? '#f87171' : highlighted ? '#fbbf24' : '#132337';
    ctx.stroke();
    ctx.lineWidth = width;
    ctx.strokeStyle = r.locked ? '#52647b' : r.roadClass === 'arterial' ? '#4b7794' : '#35526d';
    ctx.stroke();
    ctx.lineWidth = px;
    ctx.setLineDash([4 * px, 4 * px]);
    ctx.strokeStyle = invalid ? '#f87171' : r.locked ? '#a7b6c9' : '#81a3b8';
    ctx.stroke();
    ctx.setLineDash([]);
  };

  ctx.save();
  for (const r of roads) if (!r.locked) drawRoad(r);
  for (const r of roads) if (r.locked) drawRoad(r);
  drawMetroLine();

  for (const n of nodes.values()) {
    const active = n.id === nodeId || n.id === linkFrom || n.id === errorNodeId;
    const r = (active ? 7 : 4.5) * px;
    const color = n.id === errorNodeId ? '#f87171' : active ? '#fbbf24' : n.locked ? '#a7b6c9' : '#7dd3fc';
    ctx.strokeStyle = color;
    ctx.fillStyle = '#0b1728';
    ctx.lineWidth = 1.5 * px;
    ctx.beginPath();
    if (n.locked && !n.express) ctx.rect(n.x - r, n.y - r, 2 * r, 2 * r);
    else ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}
