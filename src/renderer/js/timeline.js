import {
  store, layout, beginGesture, liveUpdate, endGesture, commit, frameDur, quantizeFrame, followGap, applyTrimSpan,
  clipStatus, isKeyframe, isSourceEnd, totalDuration, isImageClip, projectFrameDur, overlayEncodeRanges,
} from './store.js';
import { $, clamp, h, fmtTime, fmtPrecise, toast, icon } from './util.js';
import { overlayLabel } from './overlays.js';

const PAD = 16;
const RULER = 28;
const O_TOP = 32;
const O_H = 58;
const V_H = 70;
const V_GAP = 6;
const A_H = 44;
const MAX_TRACKS = 4;
const SNAP_PX = 8;
export const MIN_PPS = 0.05;
export const MAX_PPS = 1200;
const MEDIA_MIME = 'application/x-lossless-media';

export class Timeline {
  constructor(cb) {
    this.cb = cb; // { onSeek(t), onDropMedia(id, index), onDropFiles(paths, index), onSelect(id) }
    this.area = $('#tlArea');
    this.canvas = $('#tlCanvas');
    this.scroll = $('#tlScroll');
    this.content = $('#tlContent');
    this.clipsEl = $('#tlClips');
    this.insertEl = $('#tlInsert');
    this.snapEl = $('#tlSnap');
    this.playhead = $('#tlPlayhead');
    this.playClip = $('#tlPlayClip');
    this.hover = $('#tlHover');
    this.hoverTop = $('#tlHoverTop');
    this.hoverBot = $('#tlHoverBot');
    this.tip = $('#tlTip');
    this.menu = h('div', { class: 'clip-menu hidden' });
    document.body.append(this.menu);
    this.emptyEl = $('#tlEmpty');
    this.pps = 40;
    this.autoFit = true;
    this.L = [];
    this.clipEls = new Map();
    this.ovEls = new Map();
    this.encRanges = [];
    this.images = new Map();
    this.drawQueued = false;
    this.time = 0;

    new ResizeObserver(() => { if (this.autoFit) this.fit(); this.resizeCanvas(); }).observe(this.area);
    this.scroll.addEventListener('scroll', () => {
      const heads = document.querySelector('.tl-heads');
      if (heads) heads.style.transform = `translateY(${-this.scroll.scrollTop}px)`;
      this.requestDraw();
    });
    this.area.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    this.content.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    this.content.addEventListener('pointermove', (e) => this.onHover(e));
    this.area.addEventListener('pointerleave', () => this.hideHover());
    this.content.addEventListener('contextmenu', (e) => this.onContextMenu(e));
    document.addEventListener('pointerdown', (e) => {
      if (!this.menu.contains(e.target)) this.menu.classList.add('hidden');
    });
    this.area.addEventListener('dragover', (e) => this.onDragOver(e));
    this.area.addEventListener('dragleave', (e) => { if (!this.area.contains(e.relatedTarget)) this.hideInsert(); });
    this.area.addEventListener('drop', (e) => this.onDrop(e));
    this.resizeCanvas();
  }

  x(t) { return PAD + t * this.pps; }

  trackCount() {
    let used = 1;
    for (const c of store.doc.clips) used = Math.max(used, (c.track || 0) + 1);
    return Math.min(MAX_TRACKS, used);
  }

  videoTop(track) { return O_TOP + O_H + V_GAP + track * (V_H + V_GAP); }

  audioTop() { return this.videoTop(this.trackCount()) + V_GAP; }

  trackAt(clientY) {
    const r = this.scroll.getBoundingClientRect();
    const y = clientY - r.top + this.scroll.scrollTop;
    const n = this.trackCount();
    for (let i = 0; i < n; i++) {
      const top = this.videoTop(i);
      if (y >= top && y < top + V_H) return i;
    }
    const next = this.videoTop(n);
    if (n < MAX_TRACKS && y >= next && y < next + V_H) return n;
    return null;
  }
  tAt(clientX) {
    const r = this.scroll.getBoundingClientRect();
    return (clientX - r.left + this.scroll.scrollLeft - PAD) / this.pps;
  }

  // ---- zoom -----------------------------------------------------------------------------------
  setZoom(pps, anchorClientX = null) {
    pps = clamp(pps, MIN_PPS, MAX_PPS);
    const r = this.scroll.getBoundingClientRect();
    const ax = anchorClientX == null ? (this.x(this.time) - this.scroll.scrollLeft) : anchorClientX - r.left;
    const tAnchor = (ax + this.scroll.scrollLeft - PAD) / this.pps;
    this.pps = pps;
    this.render();
    this.scroll.scrollLeft = Math.max(0, PAD + tAnchor * pps - ax);
    this.cb.onZoom && this.cb.onZoom(pps);
    this.requestDraw();
  }

  zoomBy(f, anchor) { this.autoFit = false; this.setZoom(this.pps * f, anchor); }

  fit() {
    const W = this.area.clientWidth || 800;
    const d = Math.max(totalDuration(), 5);
    this.autoFit = true;
    this.pps = clamp((W - PAD * 2 - 60) / d, MIN_PPS, MAX_PPS);
    this.render();
    this.scroll.scrollLeft = 0;
    this.cb.onZoom && this.cb.onZoom(this.pps);
  }

  onWheel(e) {
    if (e.ctrlKey) {
      e.preventDefault();
      this.zoomBy(e.deltaY < 0 ? 1.2 : 1 / 1.2, e.clientX);
    } else {
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault();
        this.scroll.scrollLeft += e.deltaX;
      } else if (this.content.offsetHeight > this.scroll.clientHeight) {
        e.preventDefault();
        this.scroll.scrollTop += e.deltaY;
      }
    }
  }

  // ---- rendering ------------------------------------------------------------------------------
  resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    const W = this.area.clientWidth;
    const H = this.area.clientHeight;
    this.canvas.width = Math.round(W * dpr);
    this.canvas.height = Math.round(H * dpr);
    this.canvas.style.width = `${W}px`;
    this.canvas.style.height = `${H}px`;
    this.requestDraw();
  }

  render() {
    this.L = layout();
    const total = this.L.length ? this.L[this.L.length - 1].end : 0;
    const ovEnd = store.doc.overlays.reduce((m, o) => Math.max(m, o.end), 0);
    this.content.style.width = `${Math.max(this.area.clientWidth, this.x(Math.max(total, ovEnd)) + PAD + 300)}px`;
    const lanes = this.trackCount();
    const bodyH = this.audioTop() + A_H + 16;
    this.content.style.height = `${bodyH}px`;
    const head = document.querySelector('.video-head');
    if (head) {
      head.style.height = `${lanes * V_H + (lanes - 1) * V_GAP}px`;
      head.innerHTML = lanes === 1
        ? '<span class="vlane">Video</span>'
        : Array.from({ length: lanes }, (_, i) => `<span class="vlane">V${i + 1}</span>`).join('');
    }
    this.emptyEl.classList.toggle('hidden', this.L.length > 0);
    this.encRanges = overlayEncodeRanges();
    this.renderClips();
    this.renderOverlays();
    this.setTime(this.time);
    this.requestDraw();
  }

  /** Greedy lane assignment so overlapping overlays sit on separate rows. */
  lanes() {
    const order = [...store.doc.overlays].sort((a, b) => a.start - b.start || a.end - b.end);
    const ends = [];
    const lane = new Map();
    for (const o of order) {
      let i = ends.findIndex((e) => e <= o.start + 1e-6);
      if (i < 0) { i = ends.length; ends.push(0); }
      ends[i] = o.end;
      lane.set(o.id, i);
    }
    return { lane, count: Math.max(1, ends.length) };
  }

  renderOverlays() {
    const { lane, count } = this.lanes();
    const lh = Math.min(28, O_H / count);
    const seen = new Set();
    const KIND_ICON = { text: 'text', shape: 'shapes', mask: 'mask' };
    for (const o of store.doc.overlays) {
      seen.add(o.id);
      let el = this.ovEls.get(o.id);
      if (!el) {
        el = h('div', { class: 'ovl', 'data-oid': o.id }, h('div', { class: 'label' }), h('div', { class: 'h l' }), h('div', { class: 'h r' }));
        this.clipsEl.append(el);
        this.ovEls.set(o.id, el);
      }
      el.className = `ovl ${o.kind}${store.ui.selected === o.id ? ' selected' : ''}${lh < 20 ? ' slim' : ''}`;
      el.style.left = `${this.x(o.start)}px`;
      el.style.width = `${Math.max(4, (o.end - o.start) * this.pps)}px`;
      el.style.top = `${O_TOP + lane.get(o.id) * lh + 1}px`;
      el.style.height = `${lh - 2}px`;
      const rs = this.encRanges.filter((r) => !r.already && r.start < o.end - 1e-6 && r.end > o.start + 1e-6);
      const cost = { seconds: rs.reduce((a, r) => a + (r.end - r.start), 0) };
      const key = JSON.stringify([overlayLabel(o), o.kind, cost.seconds.toFixed(2)]);
      if (el.dataset.key !== key) {
        el.dataset.key = key;
        el.querySelector('.label').replaceChildren(
          h('span', { class: 'ic', html: icon(KIND_ICON[o.kind] || 'text') }),
          h('span', { class: 'nm' }, overlayLabel(o)),
          cost.seconds > 0 ? h('span', { class: 'badge warn' }, `RE-ENCODES ${cost.seconds.toFixed(1)}s`) : null,
        );
        el.title = `${overlayLabel(o)}\nBurned into the video. ${cost.seconds > 0
          ? `Re-encodes ${cost.seconds.toFixed(2)} s of video (from the keyframe before it to the keyframe after it). Everything else stays stream-copied.`
          : 'It lies on a part that is re-encoded anyway (no extra cost).'}`;
      }
    }
    for (const [id, el] of this.ovEls) if (!seen.has(id)) { el.remove(); this.ovEls.delete(id); }
  }

  renderClips() {
    const seen = new Set();
    for (const l of this.L) {
      const c = l.clip;
      seen.add(c.id);
      let pair = this.clipEls.get(c.id);
      if (!pair) {
        const mk = (kind) => h('div', { class: `clip ${kind}`, 'data-id': c.id },
          h('div', { class: 'label' }), h('div', { class: 'h l' }), h('div', { class: 'h r' }));
        pair = { v: mk('v'), a: mk('a'), key: '' };
        this.clipsEl.append(pair.v, pair.a);
        this.clipEls.set(c.id, pair);
      }
      const left = `${this.x(l.start)}px`;
      const width = `${Math.max(3, l.dur * this.pps)}px`;
      const vTop = `${this.videoTop(Math.min(MAX_TRACKS - 1, c.track || 0))}px`;
      const aTop = `${this.audioTop()}px`;
      const st = clipStatus(c, l.media);
      for (const el of [pair.v, pair.a]) {
        el.style.left = left;
        el.style.width = width;
        el.style.top = el.classList.contains('a') ? aTop : vTop;
        el.classList.toggle('selected', store.ui.selected === c.id);
      }
      pair.v.classList.toggle('blocked', st.blocked);
      const name = l.media ? l.media.name : 'Missing media';
      const key = JSON.stringify([name, st, c.speed, c.muted, c.volume]);
      if (key !== pair.key) {
        pair.key = key;
        const vb = [];
        if (st.blocked) vb.push(h('span', { class: 'badge bad' }, st.missing ? 'MISSING' : st.image ? 'NEEDS A VIDEO' : 'NOT JOINABLE'));
        else if (st.image) vb.push(h('span', { class: 'badge warn' }, 'IMAGE · ENCODED'));
        else if (st.video === 'encode') vb.push(h('span', { class: 'badge warn' }, 'RE-ENCODE'));
        else if (st.video === 'partial') vb.push(h('span', { class: 'badge warn' }, `SMART CUT ~${st.partialFrames}f`));
        if ((c.speed || 1) !== 1) vb.push(h('span', { class: 'badge plain' }, `${c.speed}×`));
        if (c.crop && c.crop.mode === 'fit') vb.push(h('span', { class: 'badge warn' }, 'CROP & FIT'));
        else if (c.crop && c.crop.mode === 'fill') vb.push(h('span', { class: 'badge warn' }, 'CROP & FILL'));
        else if (c.crop && (c.crop.top || c.crop.bottom || c.crop.left || c.crop.right)) vb.push(h('span', { class: 'badge ok' }, 'CROP'));
        pair.v.querySelector('.label').replaceChildren(h('span', { class: 'nm' }, name), ...vb);
        const ab = [];
        if (st.image) ab.push(h('span', { class: 'badge info' }, 'SILENCE'));
        else if (c.muted) ab.push(h('span', { class: 'badge info' }, 'MUTED'));
        else if (Math.abs((c.volume ?? 1) - 1) > 1e-6) ab.push(h('span', { class: 'badge info' }, `VOL ${Math.round(c.volume * 100)}%`));
        pair.a.querySelector('.label').replaceChildren(...ab);
        const tip = st.notes.length ? st.notes.join('\n') : 'Stream copy (lossless)';
        pair.v.title = `${name}\n${tip}`;
        pair.a.title = c.muted ? 'Muted' : tip;
      }
    }
    for (const [id, pair] of this.clipEls) {
      if (!seen.has(id)) { pair.v.remove(); pair.a.remove(); this.clipEls.delete(id); }
    }
  }

  setTime(t) {
    this.time = t;
    this.playhead.style.transform = `translateX(${this.x(t)}px)`;
    const clip = this.L.find((l) => t >= l.start - 1e-4 && t < l.end - 1e-4);
    if (this.playClip) this.playClip.textContent = clip ? fmtTime(t - clip.start) : '';
  }

  followPlayhead() {
    const x = this.x(this.time);
    const sl = this.scroll.scrollLeft;
    const W = this.area.clientWidth;
    if (x > sl + W - 30 || x < sl) this.scroll.scrollLeft = Math.max(0, x - 60);
  }

  requestDraw() {
    if (this.drawQueued) return;
    this.drawQueued = true;
    requestAnimationFrame(() => { this.drawQueued = false; this.draw(); });
  }

  image(url) {
    let img = this.images.get(url);
    if (!img) {
      img = new Image();
      img.onload = () => this.requestDraw();
      img.src = url;
      this.images.set(url, img);
    }
    return img.complete && img.naturalWidth ? img : null;
  }

  draw() {
    const ctx = this.canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const W = this.area.clientWidth;
    const H = this.area.clientHeight;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.translate(0, -this.scroll.scrollTop);
    const sl = this.scroll.scrollLeft;
    ctx.fillStyle = '#1a1a1a';
    for (let i = 0; i < this.trackCount(); i++) ctx.fillRect(0, this.videoTop(i), W, V_H);
    ctx.fillRect(0, this.audioTop(), W, A_H);
    ctx.fillStyle = '#141414';
    ctx.fillRect(0, O_TOP, W, O_H);
    if (!store.doc.overlays.length && this.L.length) {
      ctx.fillStyle = '#8a8a8a';
      ctx.font = '12px "Segoe UI", sans-serif';
      ctx.fillText('Text, shapes and blur masks appear here — add them from the Text and Graphics tabs', 12, O_TOP + O_H / 2 + 4);
    }
    this.drawRuler(ctx, W, sl);
    for (const l of this.L) {
      const x0 = this.x(l.start) - sl;
      const x1 = this.x(l.end) - sl;
      if (x1 < -2 || x0 > W + 2) continue;
      this.drawVideo(ctx, l, x0, x1, W);
      this.drawAudio(ctx, l, x0, x1, W);
    }
    this.drawEncodeRanges(ctx, W, sl);
  }

  /** Hatch the exact video spans that overlays force to re-encode (keyframe to keyframe). */
  drawEncodeRanges(ctx, W, sl) {
    for (const r of this.encRanges) {
      if (r.already) continue;
      const x0 = Math.max(-2, this.x(r.start) - sl);
      const x1 = Math.min(W + 2, this.x(r.end) - sl);
      if (x1 <= x0) continue;
      ctx.save();
      ctx.beginPath();
      const y = this.videoTop(0);
      ctx.rect(x0, y, x1 - x0, V_H);
      ctx.clip();
      ctx.fillStyle = '#ffffff18';
      ctx.fillRect(x0, y, x1 - x0, V_H);
      ctx.strokeStyle = '#ffffff44';
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let x = x0 - V_H - ((x0 + sl) % 12); x < x1; x += 12) {
        ctx.moveTo(x, y + V_H);
        ctx.lineTo(x + V_H, y);
      }
      ctx.stroke();
      ctx.fillStyle = '#e8e8e8';
      ctx.fillRect(x0, y, x1 - x0, 3);
      ctx.restore();
    }
  }

  drawRuler(ctx, W, sl) {
    const steps = [1 / 60, 1 / 30, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
    const major = steps.find((s) => s * this.pps >= 90) || 7200;
    const minor = major / 5;
    const t0 = Math.max(0, (sl - PAD) / this.pps);
    const t1 = (sl + W - PAD) / this.pps;
    ctx.fillStyle = '#8a8a8a';
    ctx.strokeStyle = '#3a3a3a';
    ctx.font = '11px "Segoe UI", sans-serif';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let k = Math.floor(t0 / minor); k * minor <= t1; k++) {
      const t = k * minor;
      const x = Math.round(this.x(t) - sl) + 0.5;
      const isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
      ctx.moveTo(x, isMajor ? 8 : 18);
      ctx.lineTo(x, RULER - 4);
      if (isMajor) ctx.fillText(fmtTime(t, { ms: major < 1 }), x + 4, 14);
    }
    ctx.stroke();
  }

  roundRect(ctx, x, y, w, hh, r) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, hh, r);
  }

  drawVideo(ctx, l, x0, x1, W) {
    const c = l.clip;
    const m = l.media;
    const y = this.videoTop(Math.min(MAX_TRACKS - 1, c.track || 0));
    ctx.save();
    this.roundRect(ctx, x0, y, x1 - x0, V_H, 8);
    ctx.fillStyle = '#2a2a2a';
    ctx.fill();
    ctx.clip();
    if (m && m.thumbs && m.thumbs.length && m.probe) {
      const aspect = m.probe.video.width / m.probe.video.height || 16 / 9;
      const tw = Math.max(20, V_H * aspect);
      const speed = c.speed || 1;
      const kStart = Math.max(0, Math.floor(-x0 / tw));
      for (let k = kStart; x0 + k * tw < Math.min(x1, W); k++) {
        const px = x0 + k * tw;
        const srcT = c.in + ((px - x0 + tw / 2) / this.pps) * speed;
        let best = m.thumbs[0];
        for (const th of m.thumbs) if (Math.abs(th.t - srcT) < Math.abs(best.t - srcT)) best = th;
        const img = this.image(best.url);
        if (img) ctx.drawImage(img, px, y, tw, V_H);
      }
      const g = ctx.createLinearGradient(0, y, 0, y + 26);
      g.addColorStop(0, '#000a');
      g.addColorStop(1, '#0000');
      ctx.fillStyle = g;
      ctx.fillRect(x0, y, x1 - x0, 26);
    }
    if (m && m.kf && m.kf.times.length > 1) {
      const speed = c.speed || 1;
      const spacing = ((m.kf.times[1] - m.kf.times[0]) / speed) * this.pps;
      if (spacing >= 5) {
        ctx.fillStyle = '#e8e8e8';
        const yb = y + V_H;
        for (const k of m.kf.times) {
          if (k < c.in - 1e-6 || k > c.out + 1e-6) continue;
          const x = x0 + ((k - c.in) / speed) * this.pps;
          if (x < -4 || x > W + 4) continue;
          ctx.beginPath();
          ctx.moveTo(x - 4, yb);
          ctx.lineTo(x + 4, yb);
          ctx.lineTo(x, yb - 7);
          ctx.closePath();
          ctx.fill();
        }
      }
    }
    ctx.restore();
  }

  drawAudio(ctx, l, x0, x1, W) {
    const c = l.clip;
    const m = l.media;
    ctx.save();
    const ay = this.audioTop();
    this.roundRect(ctx, x0, ay, x1 - x0, A_H, 8);
    ctx.fillStyle = c.muted ? '#242424' : '#2e2e2e';
    ctx.fill();
    ctx.clip();
    const mid = ay + A_H / 2 + 6;
    const hmax = A_H / 2 - 8;
    ctx.fillStyle = c.muted ? '#6a6a6a' : '#d8d8d8';
    if (m && m.wave && !c.muted) {
      const speed = c.speed || 1;
      const vol = c.volume ?? 1;
      const pxStart = Math.max(0, Math.floor(x0));
      const pxEnd = Math.min(W, Math.ceil(x1));
      for (let px = pxStart; px < pxEnd; px++) {
        const t0 = c.in + ((px - x0) / this.pps) * speed;
        const t1 = t0 + speed / this.pps;
        let i0 = Math.floor(t0 * 100);
        const i1 = Math.max(i0 + 1, Math.ceil(t1 * 100));
        let peak = 0;
        for (; i0 < i1 && i0 < m.wave.length; i0++) if (i0 >= 0 && m.wave[i0] > peak) peak = m.wave[i0];
        const db = 20 * Math.log10(Math.max(1e-6, peak * vol));
        const hh = Math.max(0.5, clamp((db + 54) / 54, 0, 1) * hmax);
        ctx.fillRect(px, mid - hh, 1, hh * 2);
      }
    } else {
      ctx.fillRect(x0, mid - 0.5, x1 - x0, 1);
    }
    ctx.restore();
  }

  // ---- interaction ----------------------------------------------------------------------------
  snapTime(t, { exclude, playhead = false } = {}) {
    if (!store.doc.settings.snap) return { t, snapped: false };
    const cands = [0];
    for (const l of this.L) {
      if (l.clip.id === exclude) continue;
      cands.push(l.start, l.end);
    }
    for (const o of store.doc.overlays) if (o.id !== exclude) cands.push(o.start, o.end);
    if (playhead) cands.push(this.time);
    let best = null;
    for (const c of cands) {
      const d = Math.abs(c - t) * this.pps;
      if (d < SNAP_PX && (!best || d < best.d)) best = { c, d };
    }
    return best ? { t: best.c, snapped: true } : { t, snapped: false };
  }

  showSnap(t) {
    if (t == null) { this.snapEl.classList.add('hidden'); return; }
    this.snapEl.style.left = `${this.x(t)}px`;
    this.snapEl.classList.remove('hidden');
  }

  showTip(t, text) {
    if (text == null) { this.tip.classList.add('hidden'); return; }
    this.tip.style.left = `${this.x(t)}px`;
    this.tip.textContent = text;
    this.tip.classList.remove('hidden');
  }

  hideHover() {
    this.hover.classList.add('hidden');
  }

  onHover(e) {
    if (e.buttons || !this.L.length) { this.hideHover(); return; }
    const total = Math.max(this.L[this.L.length - 1].end, ...store.doc.overlays.map((o) => o.end), 0);
    const t = clamp(this.tAt(e.clientX), 0, total);
    this.hover.style.left = `${this.x(t)}px`;
    this.hoverTop.textContent = fmtTime(t);
    const clip = this.L.find((l) => t >= l.start - 1e-4 && t < l.end - 1e-4);
    this.hoverBot.textContent = clip ? fmtTime(t - clip.start) : '';
    this.hover.classList.remove('hidden');
  }

  onContextMenu(e) {
    const clipEl = e.target.closest('.clip');
    if (!clipEl) { this.menu.classList.add('hidden'); return; }
    e.preventDefault();
    const id = clipEl.dataset.id;
    this.cb.onSelect(id);
    this.menu.replaceChildren(h('button', {
      type: 'button',
      onclick: () => { this.menu.classList.add('hidden'); this.cb.onSetRange(id); },
    }, 'Set start and end'));
    this.menu.classList.remove('hidden');
    const w = this.menu.offsetWidth;
    const hgt = this.menu.offsetHeight;
    this.menu.style.left = `${Math.max(8, Math.min(e.clientX, window.innerWidth - w - 8))}px`;
    this.menu.style.top = `${Math.max(8, Math.min(e.clientY, window.innerHeight - hgt - 8))}px`;
  }

  onPointerDown(e) {
    this.hideHover();
    if (e.button !== 0) return;
    const ovEl = e.target.closest('.ovl');
    if (ovEl) {
      if (e.target.classList.contains('h')) return this.startOvTrim(e, ovEl.dataset.oid, e.target.classList.contains('l') ? 'start' : 'end');
      return this.startOvMove(e, ovEl.dataset.oid);
    }
    const clipEl = e.target.closest('.clip');
    if (e.target.classList.contains('h') && clipEl) return this.startTrim(e, clipEl.dataset.id, e.target.classList.contains('l') ? 'in' : 'out');
    if (clipEl) return this.startMove(e, clipEl.dataset.id);
    this.startScrub(e);
  }

  capture(e, move, up) {
    const target = e.target;
    target.setPointerCapture(e.pointerId);
    const mv = (ev) => move(ev);
    const finish = (ev) => {
      target.removeEventListener('pointermove', mv);
      target.removeEventListener('pointerup', finish);
      target.removeEventListener('pointercancel', finish);
      up(ev);
    };
    target.addEventListener('pointermove', mv);
    target.addEventListener('pointerup', finish);
    target.addEventListener('pointercancel', finish);
  }

  startScrub(e) {
    if (!this.L.length) return;
    if (!e.target.closest('.ph-head') && !e.target.closest('.clip') && !e.target.closest('.ovl')) this.cb.onSelect(null);
    const total = this.L[this.L.length - 1].end;
    const go = (ev) => {
      const r = this.snapTime(clamp(this.tAt(ev.clientX), 0, total));
      this.showSnap(r.snapped ? r.t : null);
      this.cb.onSeek(r.t);
    };
    go(e);
    this.capture(e, go, () => this.showSnap(null));
  }

  startOvMove(e, id) {
    this.cb.onSelect(id);
    const o0 = store.doc.overlays.find((o) => o.id === id);
    if (!o0) return;
    const orig = { start: o0.start, end: o0.end };
    const len = orig.end - orig.start;
    const fd = projectFrameDur();
    const x0 = e.clientX;
    let started = false;
    const move = (ev) => {
      if (!started && Math.abs(ev.clientX - x0) < 4) return;
      if (!started) { started = true; beginGesture(); }
      let s = Math.max(0, orig.start + (ev.clientX - x0) / this.pps);
      const a = this.snapTime(s, { exclude: id, playhead: true });
      const b = this.snapTime(s + len, { exclude: id, playhead: true });
      let snapAt = null;
      if (a.snapped && (!b.snapped || Math.abs(a.t - s) <= Math.abs(b.t - s - len))) { s = a.t; snapAt = a.t; } else if (b.snapped) { s = Math.max(0, b.t - len); snapAt = b.t; }
      s = Math.round(s / fd) * fd;
      liveUpdate((doc) => {
        const o = doc.overlays.find((x) => x.id === id);
        if (o) { o.start = s; o.end = s + len; }
      });
      this.showSnap(snapAt);
      this.showTip(s, `${fmtPrecise(s)} – ${fmtPrecise(s + len)}`);
    };
    this.capture(e, move, () => {
      this.showTip(null);
      this.showSnap(null);
      if (started) endGesture();
    });
  }

  startOvTrim(e, id, edge) {
    this.cb.onSelect(id);
    const o0 = store.doc.overlays.find((o) => o.id === id);
    if (!o0) return;
    const orig = { start: o0.start, end: o0.end };
    const fd = projectFrameDur();
    const x0 = e.clientX;
    beginGesture();
    const move = (ev) => {
      let v = orig[edge] + (ev.clientX - x0) / this.pps;
      const sn = this.snapTime(v, { exclude: id, playhead: true });
      v = Math.round(sn.t / fd) * fd;
      v = edge === 'start' ? clamp(v, 0, orig.end - fd) : Math.max(orig.start + fd, v);
      liveUpdate((doc) => {
        const o = doc.overlays.find((x) => x.id === id);
        if (o) o[edge] = v;
      });
      this.showSnap(sn.snapped ? sn.t : null);
      this.showTip(v, `${edge === 'start' ? 'Start' : 'End'} ${fmtPrecise(v)}`);
    };
    this.capture(e, move, () => { this.showTip(null); this.showSnap(null); endGesture(); });
  }

  startImageTrim(e, l, edge) {
    const c = l.clip;
    const fd = projectFrameDur();
    const orig = { in: c.in, out: c.out, start: l.start };
    const oldDur = orig.out - orig.in;
    const nxt = this.L[l.index + 1];
    const origNextGap = nxt ? (nxt.clip.gapBefore || 0) : 0;
    const x0 = e.clientX;
    beginGesture();
    const move = (ev) => {
      const dt = (ev.clientX - x0) / this.pps;
      let dur = oldDur + (edge === 'out' ? dt : -dt);
      if (edge === 'out') {
        const sn = this.snapTime(orig.start + dur, { exclude: c.id, playhead: true });
        if (sn.snapped) dur = sn.t - orig.start;
        this.showSnap(sn.snapped ? sn.t : null);
      }
      dur = clamp(Math.round(dur / fd) * fd, fd, 3600);
      liveUpdate((doc) => {
        const cl = doc.clips.find((x) => x.id === c.id);
        if (!cl) return;
        cl.out = cl.in + dur;
        followGap(doc, c.id, origNextGap, oldDur, dur);
      });
      this.showTip(orig.start + (edge === 'out' ? dur : 0), `Image duration ${fmtPrecise(dur)}`);
    };
    this.capture(e, move, () => { this.showTip(null); this.showSnap(null); endGesture(); });
  }

  startTrim(e, id, edge) {
    const l = this.L.find((x) => x.clip.id === id);
    if (l && isImageClip(l.clip)) { this.cb.onSelect(id); return this.startImageTrim(e, l, edge); }
    if (!l || !l.media || l.media.status !== 'ready') return;
    this.cb.onSelect(id);
    const m = l.media;
    const c = l.clip;
    const speed = c.speed || 1;
    const fd = frameDur(m);
    const srcStart = m.kf ? m.kf.videoStart : 0;
    const srcEnd = m.kf ? m.kf.videoEnd : m.probe.duration;
    const orig = { in: c.in, out: c.out, start: l.start };
    const oldDur = (orig.out - orig.in) / speed;
    const nxt = this.L[l.index + 1];
    const origNextGap = nxt ? (nxt.clip.gapBefore || 0) : 0;
    const origOwnGap = c.gapBefore || 0;
    const x0 = e.clientX;
    beginGesture();
    const move = (ev) => {
      const dt = ((ev.clientX - x0) / this.pps) * speed;
      let v;
      let snappedToPlayhead = false;
      if (edge === 'out') {
        let raw = orig.out + dt;
        const endPos = orig.start + (raw - orig.in) / speed;
        if (store.doc.settings.snap && Math.abs(endPos - this.time) * this.pps < SNAP_PX) {
          raw = orig.in + (this.time - orig.start) * speed;
          snappedToPlayhead = true;
        }
        raw = clamp(raw, orig.in + fd, srcEnd);
        v = clamp(quantizeFrame(m, raw), orig.in + fd, srcEnd);
        if (srcEnd - v < fd * 0.5) v = srcEnd;
      } else {
        const raw = clamp(orig.in + dt, srcStart, orig.out - fd);
        v = clamp(quantizeFrame(m, raw), srcStart, orig.out - fd);
      }
      liveUpdate((doc) => {
        const cl = doc.clips.find((x) => x.id === id);
        if (!cl) return;
        cl[edge] = v;
        applyTrimSpan(doc, id, edge, origOwnGap, origNextGap, oldDur, (cl.out - cl.in) / (cl.speed || 1));
      });
      const kind = edge === 'out' && isSourceEnd(m, v) ? 'end of file' : isKeyframe(m, v) ? 'keyframe' : 'frame — smart cut';
      const tPos = edge === 'out' ? orig.start + (v - orig.in) / speed : orig.start;
      this.showTip(tPos, `${edge === 'in' ? 'In' : 'Out'} ${fmtPrecise(v)} · ${kind}`);
      this.showSnap(snappedToPlayhead ? this.time : null);
    };
    this.capture(e, move, () => { this.showTip(null); this.showSnap(null); endGesture(); });
  }

  insertionIndex(clientX, excludeId = null) {
    const t = this.tAt(clientX);
    let idx = 0;
    for (const l of this.L) {
      if (l.clip.id === excludeId) { if (t > (l.start + l.end) / 2) idx++; continue; }
      if (t > (l.start + l.end) / 2) idx++;
    }
    return idx;
  }

  showInsert(idx) {
    const t = idx >= this.L.length ? (this.L.length ? this.L[this.L.length - 1].end : 0) : this.L[idx].start;
    this.insertEl.style.left = `${this.x(t)}px`;
    this.insertEl.classList.remove('hidden');
  }

  hideInsert() {
    this.insertEl.classList.add('hidden');
    this.area.classList.remove('dragover');
  }

  startMove(e, id) {
    this.cb.onSelect(id);
    const from = this.L.findIndex((l) => l.clip.id === id);
    if (from < 0) return;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const origTrack = this.L[from].clip.track || 0;
    const origGap = this.L[from].clip.gapBefore || 0;
    let track = origTrack;
    let ghost = null;
    let idx = from;
    const pair = this.clipEls.get(id);
    const rect = pair.v.getBoundingClientRect();
    const grab = x0 - rect.left;
    const move = (ev) => {
      if (!ghost && Math.abs(ev.clientX - x0) < 5 && Math.abs(ev.clientY - y0) < 5) return;
      if (!ghost) {
        ghost = h('div', { class: 'clip-ghost', style: { width: `${Math.min(rect.width, 260)}px`, top: `${rect.top}px` } },
          this.L[from].media ? this.L[from].media.name : '');
        document.body.append(ghost);
        pair.v.classList.add('dragging');
        pair.a.classList.add('dragging');
      }
      ghost.style.left = `${ev.clientX - Math.min(grab, 250)}px`;
      const hit = this.trackAt(ev.clientY);
      if (hit != null) track = hit;
      idx = this.insertionIndex(ev.clientX);
      if (idx === from || idx === from + 1) this.insertEl.classList.add('hidden');
      else this.showInsert(idx);
      const r = this.scroll.getBoundingClientRect();
      if (ev.clientX > r.right - 30) this.scroll.scrollLeft += 12;
      if (ev.clientX < r.left + 30) this.scroll.scrollLeft -= 12;
    };
    const up = (ev) => {
      if (!ghost) return;
      ghost.remove();
      pair.v.classList.remove('dragging');
      pair.a.classList.remove('dragging');
      this.hideInsert();
      const to = idx > from ? idx - 1 : idx;
      if (to !== from || track !== origTrack) {
        commit((doc) => {
          const [c] = doc.clips.splice(from, 1);
          c.track = track;
          doc.clips.splice(to, 0, c);
        });
      } else if (ev && Number.isFinite(ev.clientX)) {
        const dt = (ev.clientX - x0) / this.pps;
        if (Math.abs(dt) > 0.02) {
          commit((doc) => {
            const c = doc.clips.find((x) => x.id === id);
            if (c) c.gapBefore = Math.max(0, origGap + dt);
          });
        }
      }
    };
    this.capture(e, move, up);
  }

  onDragOver(e) {
    const types = [...e.dataTransfer.types];
    if (!types.includes(MEDIA_MIME) && !types.includes('text/plain') && !types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    this.area.classList.add('dragover');
    this.showInsert(this.insertionIndex(e.clientX));
  }

  onDrop(e) {
    e.preventDefault();
    const idx = this.insertionIndex(e.clientX);
    const track = this.trackAt(e.clientY) || 0;
    this.hideInsert();
    const id = e.dataTransfer.getData(MEDIA_MIME) || e.dataTransfer.getData('text/plain');
    if (id && store.media.has(id)) { this.cb.onDropMedia(id, idx, track); return; }
    const files = [...e.dataTransfer.files];
    if (files.length) this.cb.onDropFiles(files, idx, track);
  }
}

export { MEDIA_MIME };
