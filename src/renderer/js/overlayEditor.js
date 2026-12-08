import { store, beginGesture, liveUpdate, endGesture } from './store.js';
import { h, clamp } from './util.js';
import { drawOverlay, overlayBox, hitTest, isActive, layoutText } from './overlays.js';

const SNAP_PX = 6;
const BOX_HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const TEXT_HANDLES = ['nw', 'ne', 'e', 'se', 'sw', 'w'];

/**
 * Draws the active overlays over the preview (same drawing code as the export) and lets the user
 * select, move and resize them directly on the video.
 */
export class OverlayEditor {
  constructor(frame, player, cb) {
    this.frame = frame;
    this.player = player;
    this.cb = cb; // { onSelect(id), onEditText(id) }
    this.canvas = h('canvas', { class: 'ov-canvas' });
    this.sel = h('div', { class: 'ov-sel hidden' });
    this.guideV = h('div', { class: 'ov-guide v hidden' });
    this.guideH = h('div', { class: 'ov-guide h hidden' });
    this.layer = h('div', { class: 'ov-layer' }, this.sel, this.guideV, this.guideH);
    frame.append(this.canvas, this.layer);
    this.queued = false;
    this.dragging = false;
    this.measure = document.createElement('canvas').getContext('2d');

    new ResizeObserver(() => this.render()).observe(frame);
    player.on('time', () => this.render());
    player.on('frame', () => this.render());
    player.on('shown', () => this.render());
    for (const el of frame.querySelectorAll('video, img')) {
      el.addEventListener('seeked', () => this.render());
      el.addEventListener('loadeddata', () => this.render());
      el.addEventListener('load', () => this.render());
    }
    this.layer.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    this.layer.addEventListener('dblclick', (e) => this.onDblClick(e));
    this.layer.addEventListener('pointermove', (e) => { if (!this.dragging) this.hover(e); });
  }

  get W() { return (store.doc.reference && store.doc.reference.width) || 1920; }
  get H() { return (store.doc.reference && store.doc.reference.height) || 1080; }

  active() {
    const t = this.player.time;
    return store.doc.overlays.filter((o) => isActive(o, t));
  }

  render() {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => { this.queued = false; this.draw(); });
  }

  draw() {
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.round(this.frame.clientWidth * dpr);
    const ch = Math.round(this.frame.clientHeight * dpr);
    if (this.canvas.width !== cw || this.canvas.height !== ch) { this.canvas.width = cw; this.canvas.height = ch; }
    const ctx = this.canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    const act = store.doc.clips.length ? this.active() : [];
    const W = this.W;
    const H = this.H;
    const k = cw / W;
    const source = act.some((o) => o.kind === 'mask') ? this.player.currentSource() : null;
    for (const o of act) {
      ctx.setTransform(k, 0, 0, k, 0, 0);
      drawOverlay(ctx, o, W, H, { k, source });
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.drawSelection(act);
  }

  /** Frame-pixel → CSS-pixel scale of the preview. */
  scale() { return this.frame.clientWidth / this.W; }

  drawSelection(act) {
    const o = act.find((x) => x.id === store.ui.selected);
    if (!o) { this.sel.classList.add('hidden'); this.sel.dataset.id = ''; return; }
    const s = this.scale();
    const line = o.kind === 'shape' && (o.shape === 'line' || o.shape === 'arrow');
    const handles = line ? ['p1', 'p2'] : o.kind === 'text' ? TEXT_HANDLES : BOX_HANDLES;
    const key = handles.join();
    if (this.sel.dataset.key !== key) {
      this.sel.dataset.key = key;
      this.sel.replaceChildren(...handles.map((p) => h('div', { class: `ov-h ${p}`, 'data-h': p })));
    }
    this.sel.dataset.id = o.id;
    this.sel.classList.remove('hidden');
    this.sel.classList.toggle('line', line);
    if (line) {
      const x1 = o.x * this.W * s; const y1 = o.y * this.H * s;
      const x2 = (o.x + o.w) * this.W * s; const y2 = (o.y + o.h) * this.H * s;
      Object.assign(this.sel.style, { left: '0px', top: '0px', width: '0px', height: '0px' });
      const [p1, p2] = this.sel.children;
      Object.assign(p1.style, { left: `${x1}px`, top: `${y1}px` });
      Object.assign(p2.style, { left: `${x2}px`, top: `${y2}px` });
      return;
    }
    const b = overlayBox(o, this.W, this.H);
    Object.assign(this.sel.style, { left: `${b.x * s}px`, top: `${b.y * s}px`, width: `${b.w * s}px`, height: `${b.h * s}px` });
    for (const c of this.sel.children) c.style.left = c.style.top = '';
  }

  toFrame(e) {
    const r = this.layer.getBoundingClientRect();
    const s = this.scale();
    return { x: (e.clientX - r.left) / s, y: (e.clientY - r.top) / s };
  }

  pick(e) {
    const p = this.toFrame(e);
    const tol = 6 / this.scale();
    const act = this.active();
    for (let i = act.length - 1; i >= 0; i--) if (hitTest(act[i], p.x, p.y, this.W, this.H, tol)) return act[i];
    return null;
  }

  hover(e) {
    if (e.target.dataset.h) return;
    this.layer.style.cursor = this.pick(e) ? 'move' : '';
  }

  onDblClick(e) {
    const o = this.pick(e);
    if (o && o.kind === 'text') this.cb.onEditText(o.id);
  }

  onPointerDown(e) {
    if (e.button !== 0) return;
    const handle = e.target.dataset.h;
    const id = handle ? this.sel.dataset.id : null;
    const o = handle ? store.doc.overlays.find((x) => x.id === id) : this.pick(e);
    if (!o) {
      if (store.ui.selected && store.doc.overlays.some((x) => x.id === store.ui.selected)) this.cb.onSelect(null);
      return;
    }
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    this.cb.onSelect(o.id);
    this.startDrag(e, o, handle || 'move');
  }

  startDrag(e, o, mode) {
    const W = this.W;
    const H = this.H;
    const s = this.scale();
    const p0 = this.toFrame(e);
    const orig = { ...o };
    const box0 = overlayBox(o, W, H);
    const id = o.id;
    const target = e.target;
    target.setPointerCapture(e.pointerId);
    let started = false;
    this.dragging = true;

    const move = (ev) => {
      const p = this.toFrame(ev);
      let dx = p.x - p0.x;
      let dy = p.y - p0.y;
      if (!started) {
        if (Math.hypot(dx * s, dy * s) < 2) return;
        started = true;
        beginGesture();
      }
      const snapTol = SNAP_PX / s;
      let gx = null;
      let gy = null;
      const patch = {};
      if (mode === 'move') {
        // Snap the box edges / centre to the frame edges / centre.
        const sx = this.snap1([box0.x + dx, box0.x + dx + box0.w / 2, box0.x + dx + box0.w], [0, W / 2, W], snapTol);
        if (sx) { dx += sx.d; gx = sx.at; }
        const sy = this.snap1([box0.y + dy, box0.y + dy + box0.h / 2, box0.y + dy + box0.h], [0, H / 2, H], snapTol);
        if (sy) { dy += sy.d; gy = sy.at; }
        patch.x = orig.x + dx / W;
        patch.y = orig.y + dy / H;
      } else if (mode === 'p1' || mode === 'p2') {
        let px = p.x;
        let py = p.y;
        const ax = mode === 'p1' ? (orig.x + orig.w) * W : orig.x * W;
        const ay = mode === 'p1' ? (orig.y + orig.h) * H : orig.y * H;
        if (ev.shiftKey) {
          // Constrain to 45° steps.
          const ang = Math.round(Math.atan2(py - ay, px - ax) / (Math.PI / 4)) * (Math.PI / 4);
          const len = Math.hypot(px - ax, py - ay);
          px = ax + Math.cos(ang) * len;
          py = ay + Math.sin(ang) * len;
        }
        if (mode === 'p1') { patch.x = px / W; patch.y = py / H; patch.w = (ax - px) / W; patch.h = (ay - py) / H; }
        else { patch.w = (px - ax) / W; patch.h = (py - ay) / H; }
      } else if (o.kind === 'text') {
        Object.assign(patch, this.resizeText(orig, box0, mode, dx, ev.shiftKey));
      } else {
        Object.assign(patch, this.resizeBox(orig, box0, mode, dx, dy, ev.shiftKey));
      }
      this.showGuides(gx, gy);
      liveUpdate((doc) => {
        const x = doc.overlays.find((y) => y.id === id);
        if (x) Object.assign(x, patch);
      });
      this.render();
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      this.dragging = false;
      this.showGuides(null, null);
      if (started) endGesture();
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  }

  snap1(points, targets, tol) {
    let best = null;
    for (const p of points) {
      for (const t of targets) {
        const d = t - p;
        if (Math.abs(d) <= tol && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, at: t };
      }
    }
    return best;
  }

  showGuides(gx, gy) {
    const s = this.scale();
    this.guideV.classList.toggle('hidden', gx == null);
    this.guideH.classList.toggle('hidden', gy == null);
    if (gx != null) this.guideV.style.left = `${gx * s}px`;
    if (gy != null) this.guideH.style.top = `${gy * s}px`;
  }

  /** Text: side handles change the wrap width, corner handles scale font size and width together. */
  resizeText(orig, box0, mode, dx) {
    const W = this.W;
    const H = this.H;
    const minW = 0.04;
    if (mode === 'e') return { w: Math.max(minW, orig.w + dx / W) };
    if (mode === 'w') {
      const w = Math.max(minW, orig.w - dx / W);
      return { w, x: orig.x + orig.w - w };
    }
    const left = mode === 'nw' || mode === 'sw';
    const newW = Math.max(minW * W, box0.w + (left ? -dx : dx));
    const f = newW / box0.w;
    const patch = { w: newW / W, size: clamp(orig.size * f, 0.01, 0.6) };
    if (left) patch.x = (box0.x + box0.w - newW) / W;
    if (mode === 'nw' || mode === 'ne') {
      const L = layoutText(this.measure, { ...orig, ...patch }, W, H);
      patch.y = (box0.y + box0.h - L.h) / H;
    }
    return patch;
  }

  resizeBox(orig, box0, mode, dx, dy, keepAspect) {
    const W = this.W;
    const H = this.H;
    let x0 = box0.x; let y0 = box0.y; let x1 = box0.x + box0.w; let y1 = box0.y + box0.h;
    if (mode.includes('w')) x0 += dx;
    if (mode.includes('e')) x1 += dx;
    if (mode.includes('n')) y0 += dy;
    if (mode.includes('s')) y1 += dy;
    if (keepAspect && mode.length === 2 && box0.w > 0 && box0.h > 0) {
      const f = Math.max(Math.abs(x1 - x0) / box0.w, Math.abs(y1 - y0) / box0.h);
      const nw = box0.w * f;
      const nh = box0.h * f;
      if (mode.includes('w')) x0 = x1 - nw; else x1 = x0 + nw;
      if (mode.includes('n')) y0 = y1 - nh; else y1 = y0 + nh;
    }
    const min = 6;
    if (x1 - x0 < min) { if (mode.includes('w')) x0 = x1 - min; else x1 = x0 + min; }
    if (y1 - y0 < min) { if (mode.includes('n')) y0 = y1 - min; else y1 = y0 + min; }
    return { x: x0 / W, y: y0 / H, w: (x1 - x0) / W, h: (y1 - y0) / H };
  }
}
