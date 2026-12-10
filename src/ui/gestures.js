// 画布手势：默认拖拽平移、滚轮 / 双指缩放、双击放大、松手惯性、点选。
// 只有 onDragStart 明确返回对象拖动（手柄、显式移动模式）时才接管指针，
// 对象拖动可以带 active()：返回 false 时视为已取消，后续移动回到平移。
// 所有交互都落到 scene 的 target 视图上，由 scene.updateView 做平滑。
export function installGestures({ canvas, scene, onTap, onDragStart, allowDoubleTap = () => true }) {
  const pointers = new Map();
  let drag = null;
  let objectDrag = null;
  let pinch = null;
  let lastTap = { t: 0, x: 0, y: 0 };

  const local = (ev) => {
    const r = canvas.getBoundingClientRect();
    return { x: ev.clientX - r.left, y: ev.clientY - r.top };
  };

  const pinchState = () => {
    const [a, b] = [...pointers.values()];
    return {
      dist: Math.hypot(b.x - a.x, b.y - a.y),
      cx: (a.x + b.x) / 2,
      cy: (a.y + b.y) / 2
    };
  };

  const newDrag = (p, moved) => ({
    sx: p.x, sy: p.y, lx: p.x, ly: p.y,
    moved, t: performance.now(), vx: 0, vy: 0, vt: performance.now()
  });

  const capture = (id, on) => {
    try {
      if (on) canvas.setPointerCapture(id);
      else canvas.releasePointerCapture(id);
    } catch {
      // 指针已经抬起或不是真实指针时忽略
    }
  };

  canvas.addEventListener('pointerdown', (ev) => {
    if (ev.button > 0) return;                    // 只响应主键 / 触摸
    capture(ev.pointerId, true);
    pointers.set(ev.pointerId, local(ev));
    scene.stopMotion();

    if (pointers.size === 1) {
      const p = pointers.get(ev.pointerId);
      drag = newDrag(p, false);
      objectDrag = onDragStart?.(p.x, p.y, ev) ?? null;
      canvas.classList.add('dragging');
    } else if (pointers.size === 2) {
      objectDrag?.cancel();
      objectDrag = null;
      drag = null;
      pinch = pinchState();
    }
  });

  canvas.addEventListener('pointermove', (ev) => {
    if (!pointers.has(ev.pointerId)) return;
    const p = local(ev);
    pointers.set(ev.pointerId, p);

    if (pointers.size >= 2) {
      const now = pinchState();
      if (pinch && pinch.dist > 1 && now.dist > 1) {
        scene.panBy(now.cx - pinch.cx, now.cy - pinch.cy);
        scene.zoomAt(now.cx, now.cy, now.dist / pinch.dist, false);
      }
      pinch = now;
      return;
    }

    if (!drag) return;
    const dx = p.x - drag.lx;
    const dy = p.y - drag.ly;
    drag.lx = p.x;
    drag.ly = p.y;

    if (!drag.moved && Math.hypot(p.x - drag.sx, p.y - drag.sy) > 5) drag.moved = true;
    if (!drag.moved) return;

    // 对象拖动被 Esc 等外部取消后，同一次按压剩余的移动回到平移。
    if (objectDrag && objectDrag.active && !objectDrag.active()) objectDrag = null;
    if (objectDrag) {
      objectDrag.move(p.x, p.y, ev);
      return;
    }
    scene.panBy(dx, dy);

    // 指数滑动平均估速度，松手后交给 scene 做惯性
    const t = performance.now();
    const dt = Math.max(1, t - drag.vt) / 1000;
    drag.vx = drag.vx * 0.6 + (dx / dt) * 0.4;
    drag.vy = drag.vy * 0.6 + (dy / dt) * 0.4;
    drag.vt = t;
  });

  const end = (ev) => {
    if (!pointers.has(ev.pointerId)) return;
    const p = local(ev);
    pointers.delete(ev.pointerId);
    capture(ev.pointerId, false);

    if (pointers.size === 1) {
      // 双指抬起一根：重新起一个拖拽，避免画面跳一下
      const [q] = [...pointers.values()];
      drag = newDrag(q, true);
      pinch = null;
      return;
    }
    if (pointers.size >= 2) {
      pinch = pinchState();
      return;
    }

    canvas.classList.remove('dragging');
    const d = drag;
    const object = objectDrag;
    drag = null;
    objectDrag = null;
    pinch = null;
    if (!d) return;

    const now = performance.now();
    if (object) {
      const live = !object.active || object.active();
      // 已被外部取消（Esc 等）：既不提交也不点选，直接收尾。
      if (!live) return;
      if (d.moved && ev.type === 'pointerup') object.end(p.x, p.y, ev);
      else object.cancel();
      if (d.moved) return;
    }

    if (!d.moved && ev.type === 'pointerup' && now - d.t < 500) {
      const doubleTap = allowDoubleTap();
      const isDouble = doubleTap && lastTap.t > 0 && now - lastTap.t < 320 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 32;
      lastTap = !doubleTap || isDouble ? { t: 0, x: p.x, y: p.y } : { t: now, x: p.x, y: p.y };
      if (isDouble) scene.zoomAt(p.x, p.y, 1.8, true);
      else if (onTap) onTap(p.x, p.y, ev);
      return;
    }

    if (d.moved && now - d.vt < 90) {
      // 事件密集时估出来的速度会离谱，给个上限
      const max = 2400;
      const speed = Math.hypot(d.vx, d.vy);
      const k = speed > max ? max / speed : 1;
      scene.flingBy(d.vx * k, d.vy * k);
    }
  };

  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  // 系统接管指针时不会补发 pointerup：按同一条收尾路径清理，避免残留手势。
  canvas.addEventListener('lostpointercapture', end);

  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const p = local(ev);
    const unit = ev.deltaMode === 1 ? 32 : ev.deltaMode === 2 ? 400 : 1;
    const delta = Math.max(-400, Math.min(400, ev.deltaY * unit));
    scene.zoomAt(p.x, p.y, Math.exp(-delta * 0.0016), true);
  }, { passive: false });
}
