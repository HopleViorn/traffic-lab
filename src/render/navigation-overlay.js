const TRAFFIC_COLORS = ['#34d399', '#facc15', '#fb7185'];
const ROUTE_COLOR = '#38bdf8';

export function trafficLevel(edge, delay) {
  const ratio = delay / (edge.length / edge.speed);
  return ratio >= 0.75 ? 2 : ratio >= 0.25 ? 1 : 0;
}

export function drawRoadTraffic(ctx, net, traffic, scale, elevated) {
  if (!traffic) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.globalAlpha = 0.84;
  const groups = [[], [], []];
  for (const edge of net.edges) {
    if ((edge.roadClass === 'expressway' || edge.roadClass === 'ramp') !== elevated) continue;
    groups[trafficLevel(edge, traffic.delays[edge.id])].push(edge);
  }
  ctx.lineWidth = Math.min(6, Math.max(1.5, 3 / scale));
  for (const [level, group] of groups.entries()) {
    if (!group.length) continue;
    ctx.strokeStyle = TRAFFIC_COLORS[level];
    ctx.beginPath();
    for (const edge of group) {
      const lanes = edge.laneCenters;
      const first = lanes[0];
      const last = lanes[lanes.length - 1];
      ctx.moveTo((first.ax + last.ax) / 2, (first.ay + last.ay) / 2);
      ctx.lineTo((first.ex + last.ex) / 2, (first.ey + last.ey) / 2);
    }
    ctx.stroke();
  }
  ctx.restore();
}

export function drawNavigationRoute(ctx, net, overlay, scale) {
  if (!overlay) return;
  const { route, origin, destination, picking } = overlay;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (route?.edges.length) {
    const a = net.nodes[origin];
    const b = net.nodes[destination];
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    for (const [index, edge] of route.edges.entries()) {
      if (index) {
        const conn = net.getConnector(route.edges[index - 1].id, edge.id);
        for (const p of conn.pts) ctx.lineTo(p.x, p.y);
      }
      ctx.lineTo(edge.ax, edge.ay);
      ctx.lineTo(edge.ex, edge.ey);
    }
    ctx.lineTo(b.x, b.y);
    ctx.lineWidth = 8 / scale;
    ctx.strokeStyle = '#082338';
    ctx.stroke();
    ctx.lineWidth = 4 / scale;
    ctx.strokeStyle = ROUTE_COLOR;
    ctx.stroke();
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
