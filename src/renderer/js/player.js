import { clamp } from './util.js';

/**
 * Virtual timeline player with two <video> elements (double buffering).
 *
 * The front element plays the current clip from the original file; the back element is
 * pre-loaded and paused on the next clip's in-point (its first frame already decoded, hidden
 * behind the front one). requestVideoFrameCallback gives the exact presentation time of every
 * front frame, from which the clip's end is predicted in performance.now() time:
 *   - the back element's play() is issued early by the measured start-up latency, so its second
 *     frame lands exactly one frame after the swap,
 *   - the z-order swap happens when the front's last frame has had its full duration.
 * If the back element is not ready in time the front holds its last frame (never black, never a
 * frame past the out-point) until it is.
 *
 * Image segments are shown in an <img> layer on top, timed by performance.now(); the next video is
 * pre-seeked behind it and started early by the measured latency, like a video→video join.
 *
 * Segment: { type: 'video'|'image', url, start, end, in, out, speed, gain, fd, fit }
 */
const SEEK_EPS = 0.001;

function waitEvent(el, name, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const done = (fn, v) => { el.removeEventListener(name, ok); el.removeEventListener('error', bad); clearTimeout(tm); fn(v); };
    const ok = () => done(resolve);
    const bad = () => done(reject, new Error(`Video error: ${el.error && el.error.message}`));
    const tm = setTimeout(() => done(reject, new Error(`Timed out waiting for ${name}`)), timeout);
    el.addEventListener(name, ok);
    el.addEventListener('error', bad);
  });
}

export class VirtualPlayer {
  constructor(frame) {
    this.frame = frame;
    this.els = [0, 1].map(() => {
      const v = document.createElement('video');
      v.className = 'pv';
      v.preload = 'auto';
      v.muted = false;
      v.playsInline = true;
      v.disablePictureInPicture = true;
      v.disableRemotePlayback = true;
      frame.append(v);
      return v;
    });
    this.slots = this.els.map(() => ({ seg: -1, ready: false, token: 0, playing: false, measuring: false }));
    this.img = document.createElement('img');
    this.img.className = 'pv-img hidden';
    this.img.alt = '';
    this.img.draggable = false;
    frame.append(this.img);
    this.imageSeg = -1;
    this.raf = 0;
    this.gapRaf = 0;
    this.gapping = false;
    this.imageCache = new Map();
    this.front = 0;
    this.segs = [];
    this.sig = '';
    this.duration = 0;
    this.time = 0;
    this.playing = false;
    this.latency = 0.05;
    this.timers = [];
    this.holding = false;
    this.holdStart = 0;
    this.seekToken = 0;
    this.stats = { swaps: 0, lateSwaps: 0, maxHoldMs: 0, latencyMs: [] };
    this.handlers = { time: new Set(), state: new Set(), frame: new Set(), swap: new Set(), shown: new Set() };
    this.els.forEach((v, i) => {
      const cb = (now, meta) => { v.requestVideoFrameCallback(cb); this.onVideoFrame(i, now, meta); };
      v.requestVideoFrameCallback(cb);
      v.addEventListener('ended', () => this.onEnded(i));
    });
    this.setFront(0);
    this.frame.classList.add('empty');
  }

  on(type, fn) { this.handlers[type].add(fn); return () => this.handlers[type].delete(fn); }
  emit(type, data) { for (const fn of this.handlers[type]) fn(data); }

  // The media element plays its own audio. Routing it through Web Audio kept the
  // picture and dropped the sound on this machine. Preview volume stops at 100%.
  setGain(i, value) {
    const v = this.els[i];
    v.muted = false;
    v.volume = clamp(value, 0, 1);
  }

  // ---- segments -------------------------------------------------------------------------------
  setSegments(segs) {
    const sig = JSON.stringify(segs.map((s) => [s.type, s.url, s.start, s.end, s.in, s.out, s.speed, s.gain, s.fit]));
    if (sig === this.sig) return false;
    this.sig = sig;
    const wasPlaying = this.playing;
    this.stopPlayback();
    this.segs = segs;
    this.duration = segs.length ? segs[segs.length - 1].end : 0;
    this.slots.forEach((s) => { s.seg = -1; s.ready = false; s.token++; });
    this.frame.classList.toggle('empty', !segs.length);
    this.hideImage();
    this.seek(clamp(this.time, 0, this.duration));
    return wasPlaying;
  }

  isImage(i) { const s = this.segs[i]; return !!s && s.type === 'image'; }

  preloadImage(i) {
    const s = this.segs[i];
    if (!s || this.imageCache.has(s.url)) return;
    const im = new Image();
    im.src = s.url;
    this.imageCache.set(s.url, im);
    if (this.imageCache.size > 24) this.imageCache.delete(this.imageCache.keys().next().value);
  }

  showImage(idx) {
    const s = this.segs[idx];
    if (this.img.dataset.url !== s.url) { this.img.dataset.url = s.url; this.img.src = s.url; }
    this.img.style.objectFit = s.fit === 'cover' ? 'cover' : 'contain';
    this.img.classList.remove('hidden');
    this.imageSeg = idx;
    this.els.forEach((_, i) => this.setGain(i, 0, 0.003));
    this.emit('shown');
  }

  hideImage() {
    const was = this.imageSeg;
    this.img.classList.add('hidden');
    this.imageSeg = -1;
    if (was >= 0) this.emit('shown');
  }

  /** The element currently on screen and how it is fitted (used to preview blur / pixelate masks). */
  currentSource() {
    if (this.imageSeg >= 0) return { el: this.img, fit: this.segs[this.imageSeg].fit || 'contain' };
    const v = this.els[this.front];
    return v.readyState >= 2 ? { el: v, fit: 'contain' } : null;
  }

  segAt(t) {
    const n = this.segs.length;
    if (!n) return -1;
    for (let i = 0; i < n; i++) if (t < this.segs[i].end - 1e-7) return i;
    return n - 1;
  }

  srcTimeAt(i, t) {
    const s = this.segs[i];
    return clamp(s.in + (t - s.start) * s.speed, s.in, s.out - s.fd * 0.5);
  }

  inGap(t) {
    const i = this.segAt(t);
    if (i < 0) return false;
    return t < this.segs[i].start - 1e-3;
  }

  setGap(on) { this.frame.classList.toggle('gap-hold', !!on); }

  continuous(a, b) {
    const x = this.segs[a];
    const y = this.segs[b];
    return x && y && x.type !== 'image' && y.type !== 'image' && x.url === y.url
      && Math.abs(y.in - x.out) < x.fd * 0.5
      && Math.abs(y.start - x.end) < Math.max(x.fd, 0.04)
      && x.speed === y.speed;
  }

  nextSwapIdx(i) {
    let j = i + 1;
    while (j < this.segs.length && this.continuous(j - 1, j)) j++;
    return j;
  }

  // ---- element loading ------------------------------------------------------------------------
  async prepare(i, segIdx, srcTime) {
    const v = this.els[i];
    const slot = this.slots[i];
    const token = ++slot.token;
    slot.seg = segIdx;
    slot.ready = false;
    slot.loading = true;
    slot.playing = false;
    const seg = this.segs[segIdx];
    try {
      if (v.dataset.url !== seg.url) {
        v.dataset.url = seg.url;
        const p = waitEvent(v, 'loadedmetadata');
        v.src = seg.url;
        await p;
        if (token !== slot.token) return false;
      }
      v.defaultPlaybackRate = seg.speed;
      v.playbackRate = seg.speed;
      const target = srcTime + SEEK_EPS;
      if (!(Math.abs(v.currentTime - target) < 1e-4 && v.readyState >= 2 && !v.seeking)) {
        const p = waitEvent(v, 'seeked');
        v.currentTime = target;
        await p;
      }
      if (token !== slot.token) return false;
      slot.ready = true;
      slot.loading = false;
      if (this.holding && this.playing && i !== this.front && segIdx === this.nextSwapIdx(this.slots[this.front].seg)) this.lateSwap();
      return true;
    } catch (e) {
      if (token === slot.token) { slot.loading = false; console.warn('prepare failed', e); }
      return false;
    }
  }

  prepareStandby(segIdx) {
    if (segIdx >= this.segs.length) return;
    if (this.isImage(segIdx)) { this.preloadImage(segIdx); return; }
    const b = 1 - this.front;
    const s = this.slots[b];
    const seg = this.segs[segIdx];
    const v = this.els[b];
    // A clip that already played is left further in. Park it on the real first frame again.
    if (s.seg === segIdx && (s.loading || s.playing)) return;
    const parked = seg.in + SEEK_EPS;
    if (s.seg === segIdx && s.ready && !v.seeking && Math.abs(v.currentTime - parked) < Math.max(seg.fd * 1.5, 0.05)) return;
    this.prepare(b, segIdx, seg.in);
  }

  setFront(i) {
    this.front = i;
    this.els[i].classList.add('front');
    this.els[1 - i].classList.remove('front');
    if (this.handlers) this.emit('shown');
  }

  // ---- transport ------------------------------------------------------------------------------
  async play() {
    if (!this.segs.length || this.playing) return;
    if (this.time >= this.duration - 1e-3) await this.seek(0);
    this.playing = true;
    this.emit('state', true);
    const idx = this.segAt(this.time);
    if (this.inGap(this.time)) { this.enterGap(idx, this.time); return; }
    if (this.isImage(idx)) {
      this.showImage(idx);
      this.startClock();
      this.prepareStandby(idx + 1);
      return;
    }
    const i = this.front;
    const want = this.srcTimeAt(idx, this.time);
    const v = this.els[i];
    if (this.slots[i].seg !== idx || !this.slots[i].ready || Math.abs(v.currentTime - want) > this.segs[idx].fd) {
      const ok = await this.prepare(i, idx, want);
      if (!ok || !this.playing) return;
    }
    this.hideImage();
    this.setGain(i, this.segs[idx].gain, 0.01);
    this.setGain(1 - i, 0, 0);
    this.slots[i].playing = true;
    v.play().catch((e) => console.warn(e));
    this.prepareStandby(this.nextSwapIdx(idx));
  }

  stopPlayback() {
    this.playing = false;
    this.holding = false;
    this.gapping = false;
    cancelAnimationFrame(this.raf);
    cancelAnimationFrame(this.gapRaf);
    this.timers.forEach(clearTimeout);
    this.timers = [];
    this.els.forEach((v, i) => { v.pause(); this.setGain(i, 0, 0.005); this.slots[i].playing = false; this.slots[i].measuring = false; });
    this.setGap(this.inGap(this.time));
  }

  pause() {
    this.resumeAfterSeek = false;
    if (!this.playing) { this.emit('state', false); return; }
    const holdGap = this.gapping || this.inGap(this.time);
    if (this.imageSeg >= 0) {
      this.stopPlayback();
      // A video started early behind the image goes back to its in-point.
      for (const [i, s] of this.slots.entries()) if (s.seg >= 0 && !this.isImage(s.seg)) this.prepare(i, s.seg, this.segs[s.seg].in);
      this.emit('state', false);
      this.emit('time', this.time);
      return;
    }
    this.stopPlayback();
    if (holdGap) {
      this.setGap(true);
      this.emit('state', false);
      this.emit('time', this.time);
      return;
    }
    const slot = this.slots[this.front];
    const seg = this.segs[slot.seg];
    if (seg) this.time = clamp(seg.start + (this.els[this.front].currentTime - seg.in) / seg.speed, seg.start, seg.end);
    // The back element may already have started; put it back on its in-point.
    const b = 1 - this.front;
    if (this.slots[b].seg >= 0) this.prepare(b, this.slots[b].seg, this.segs[this.slots[b].seg].in);
    this.emit('state', false);
    this.emit('time', this.time);
  }

  toggle() { if (this.playing) this.pause(); else this.play(); }

  async seek(t) {
    t = clamp(t, 0, this.duration);
    this.time = t;
    const resume = this.playing || !!this.resumeAfterSeek;
    if (this.segs.length) this.resumeAfterSeek = resume;
    this.emit('time', t);
    if (!this.segs.length) return;
    if (this.playing) this.stopPlayback();
    const token = ++this.seekToken;
    const finish = async () => {
      if (token !== this.seekToken) return;
      if (this.resumeAfterSeek) {
        this.resumeAfterSeek = false;
        await this.play();
      } else if (resume) this.emit('state', false);
    };
    const idx = this.segAt(t);
    if (this.inGap(t)) {
      this.setGap(true);
      this.hideImage();
      await finish();
      return;
    }
    this.setGap(false);
    if (this.isImage(idx)) {
      this.showImage(idx);
      this.prepareStandby(idx + 1);
      await finish();
      return;
    }
    const st = this.srcTimeAt(idx, t);
    let i = this.front;
    if (this.slots[i].seg !== idx && this.slots[1 - i].seg === idx && this.slots[1 - i].ready) i = 1 - i;
    const ok = await this.prepare(i, idx, st);
    if (!ok || token !== this.seekToken) {
      if (token === this.seekToken) {
        this.resumeAfterSeek = false;
        this.emit('state', false);
      }
      return;
    }
    this.setFront(i);
    this.hideImage();
    this.prepareStandby(this.nextSwapIdx(idx));
    await finish();
  }

  // ---- image segments -------------------------------------------------------------------------
  startClock() {
    cancelAnimationFrame(this.raf);
    const t0 = performance.now();
    const time0 = this.time;
    const tick = () => {
      if (!this.playing || this.imageSeg < 0) return;
      const t = time0 + (performance.now() - t0) / 1000;
      const idx = this.imageSeg;
      const seg = this.segs[idx];
      const next = idx + 1;
      const b = 1 - this.front;
      const sb = this.slots[b];
      const nextVideo = next < this.segs.length && !this.isImage(next);
      const gapAhead = next < this.segs.length && this.segs[next].start - seg.end > 0.04;
      if (nextVideo && !gapAhead && sb.seg === next && sb.ready && !sb.playing && t >= seg.end - this.latency) this.startBack(b);
      if (t >= seg.end - 1e-4) {
        if (next >= this.segs.length) { this.finish(); return; }
        if (gapAhead) { this.imageSeg = -1; this.enterGap(next); return; }
        if (!nextVideo) {
          this.showImage(next);
          this.prepareStandby(next + 1);
        } else if (sb.seg === next && sb.ready) {
          if (!sb.playing) this.startBack(b);
          this.setFront(b);
          this.hideImage();
          this.setGain(b, this.segs[next].gain, 0.003);
          this.stats.swaps++;
          this.time = this.segs[next].start;
          this.emit('time', this.time);
          this.prepareStandby(this.nextSwapIdx(next));
          return;
        } else {
          if (sb.seg !== next) this.prepareStandby(next);
          // Hold the image until the next video is ready.
          this.time = seg.end;
          this.emit('time', this.time);
          this.raf = requestAnimationFrame(tick);
          return;
        }
      }
      this.time = Math.min(t, this.segs[this.imageSeg].end);
      this.emit('time', this.time);
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  enterImage(idx) {
    if (!this.playing || this.imageSeg >= 0) return;
    const f = this.front;
    this.els[f].pause();
    this.slots[f].playing = false;
    this.showImage(idx);
    this.stats.swaps++;
    this.time = this.segs[idx].start;
    this.emit('time', this.time);
    this.startClock();
    this.prepareStandby(idx + 1);
  }

  /** Steps one source frame (in timeline time) forward/back. */
  step(dir) {
    if (!this.segs.length) return;
    let idx = this.segAt(this.time);
    let seg = this.segs[idx];
    const src = this.srcTimeAt(idx, this.time);
    let frame = Math.round((src - seg.in) / seg.fd) + dir;
    const last = Math.max(0, Math.round((seg.out - seg.in) / seg.fd) - 1);
    if (frame < 0) {
      if (idx === 0) frame = 0;
      else { idx--; seg = this.segs[idx]; frame = Math.max(0, Math.round((seg.out - seg.in) / seg.fd) - 1); }
    } else if (frame > last) {
      if (idx === this.segs.length - 1) frame = last;
      else { idx++; seg = this.segs[idx]; frame = 0; }
    }
    this.seek(seg.start + (frame * seg.fd) / seg.speed);
  }

  // ---- frame clock & swapping -----------------------------------------------------------------
  onVideoFrame(i, now, meta) {
    const slot = this.slots[i];
    if (slot.seg < 0) return;
    if (i !== this.front) {
      if (slot.measuring) {
        slot.measuring = false;
        const lat = (meta.expectedDisplayTime - slot.playCalledAt) / 1000;
        if (lat > 0 && lat < 0.5) {
          this.latency = clamp(this.latency * 0.6 + lat * 0.4, 0.008, 0.25);
          this.stats.latencyMs.push(Math.round(lat * 1000));
        }
      }
      return;
    }
    if (slot.measuring) {
      slot.measuring = false;
      const lat = (meta.expectedDisplayTime - slot.playCalledAt) / 1000;
      if (lat > 0 && lat < 0.5) {
        this.latency = clamp(this.latency * 0.6 + lat * 0.4, 0.008, 0.25);
        this.stats.latencyMs.push(Math.round(lat * 1000));
      }
    }
    const seg = this.segs[slot.seg];
    if (!seg || this.imageSeg >= 0 || this.gapping) return;
    this.emit('frame', { el: i, seg: slot.seg, mediaTime: meta.mediaTime, displayTime: meta.expectedDisplayTime, now });
    if (!this.playing) return;
    this.time = clamp(seg.start + (meta.mediaTime - seg.in) / seg.speed, seg.start, seg.end);
    this.emit('time', this.time);
    this.checkBoundary(i, meta);
  }

  checkBoundary(i, meta) {
    const slot = this.slots[i];
    const segIdx = slot.seg;
    const seg = this.segs[segIdx];
    const m = meta.mediaTime;
    const fd = seg.fd;
    const atLastFrame = m >= seg.out - fd * 1.5;
    const next = segIdx + 1;

    if (next >= this.segs.length) {
      if (atLastFrame) {
        this.els[i].pause();
        setTimeout(() => this.finish(), (fd / seg.speed) * 1000);
      }
      return;
    }
    if (this.isImage(next)) {
      this.preloadImage(next);
      const endAtI = meta.expectedDisplayTime + ((seg.out - m) / seg.speed) * 1000;
      const nowI = performance.now();
      if (endAtI - nowI < 250) {
        this.timers.forEach(clearTimeout);
        this.timers = [setTimeout(() => this.enterImage(next), Math.max(0, endAtI - 4 - nowI))];
      }
      if (atLastFrame) this.els[i].pause();
      return;
    }
    if (this.continuous(segIdx, next)) {
      if (m >= seg.out - fd * 0.5) {
        slot.seg = next;
        this.setGain(i, this.segs[next].gain);
        this.prepareStandby(this.nextSwapIdx(next));
      }
      return;
    }

    if (this.segs[next].start - seg.end > Math.max(0.04, fd)) {
      if (atLastFrame) this.enterGap(next);
      return;
    }

    const b = 1 - i;
    const sb = this.slots[b];
    this.prepareStandby(next);
    const endAt = meta.expectedDisplayTime + ((seg.out - m) / seg.speed) * 1000;
    const nowMs = performance.now();

    if (sb.seg === next && sb.ready && !sb.playing && endAt - nowMs < 250) {
      // Re-arm on every frame so the prediction uses the freshest clock.
      this.timers.forEach(clearTimeout);
      const nseg = this.segs[next];
      const playAt = endAt + (nseg.fd / nseg.speed) * 1000 - this.latency * 1000;
      const swapAt = endAt - 4;
      this.timers = [
        setTimeout(() => this.startBack(b), Math.max(0, playAt - nowMs)),
        setTimeout(() => this.swap(b), Math.max(0, swapAt - nowMs)),
      ];
    }
    if (atLastFrame) {
      // Hold the last frame until the swap: nothing past the out-point may ever be composited.
      this.els[i].pause();
      if (!(sb.seg === next && sb.ready) && !this.holding) { this.holding = true; this.holdStart = performance.now(); }
    }
  }

  enterGap(next, fromTime) {
    if (this.gapping || !this.playing || !this.segs[next]) return;
    this.gapping = true;
    this.timers.forEach(clearTimeout);
    this.timers = [];
    const i = this.front;
    this.els[i].pause();
    this.slots[i].playing = false;
    this.setGap(true);
    this.prepareStandby(next);
    const prev = this.segs[this.slots[i].seg];
    const from = fromTime != null ? fromTime : (prev ? prev.end : this.time);
    const t0 = performance.now();
    const tick = () => {
      if (!this.playing || !this.gapping) return;
      const t = from + (performance.now() - t0) / 1000;
      const nseg = this.segs[next];
      if (!nseg) { this.gapping = false; this.setGap(false); return; }
      const b = 1 - this.front;
      const sb = this.slots[b];
      const lead = (nseg.fd || 0.03) * 1000;
      if (!this.isImage(next) && sb.seg === next && sb.ready && !sb.playing && (nseg.start - t) * 1000 < this.latency * 1000 + lead) {
        this.startBack(b);
      }
      if (t >= nseg.start - 0.02) {
        this.gapping = false;
        this.setGap(false);
        cancelAnimationFrame(this.gapRaf);
        if (this.isImage(next)) { this.enterImage(next); return; }
        if (sb.seg === next && sb.ready) {
          if (!sb.playing) this.startBack(b);
          this.swap(b);
        } else this.seek(nseg.start);
        return;
      }
      this.time = t;
      this.emit('time', this.time);
      this.gapRaf = requestAnimationFrame(tick);
    };
    this.gapRaf = requestAnimationFrame(tick);
  }

  startBack(b) {
    const s = this.slots[b];
    if (!this.playing || s.playing || !s.ready) return;
    s.playing = true;
    s.measuring = true;
    s.playCalledAt = performance.now();
    if (this.front === b) this.setGain(b, this.segs[s.seg].gain);
    this.els[b].play().catch((e) => console.warn(e));
  }

  swap(b) {
    if (!this.playing || this.front === b) return;
    const s = this.slots[b];
    if (!s.ready) return;
    const old = this.front;
    this.setFront(b);
    this.els[old].pause();
    this.slots[old].playing = false;
    this.setGain(old, 0, 0.003);
    this.setGain(b, this.segs[s.seg].gain, 0.003);
    this.stats.swaps++;
    if (this.holding) {
      this.stats.lateSwaps++;
      this.stats.maxHoldMs = Math.max(this.stats.maxHoldMs, performance.now() - this.holdStart);
      this.holding = false;
    }
    this.emit('swap', { from: old, to: b, seg: s.seg, at: performance.now() });
    this.time = this.segs[s.seg].start;
    this.emit('time', this.time);
    this.prepareStandby(this.nextSwapIdx(s.seg));
  }

  lateSwap() {
    const b = 1 - this.front;
    this.timers.forEach(clearTimeout);
    this.timers = [];
    this.swap(b);
    this.startBack(b);
  }

  onEnded(i) {
    if (i !== this.front || !this.playing || this.imageSeg >= 0) return;
    const idx = this.slots[i].seg;
    const next = idx + 1;
    if (next < this.segs.length && this.segs[idx] && this.segs[next].start - this.segs[idx].end > Math.max(0.04, this.segs[idx].fd || 0.04)) {
      this.enterGap(next);
      return;
    }
    if (idx >= this.segs.length - 1) this.finish();
    else if (this.slots[1 - i].ready && this.slots[1 - i].seg === idx + 1) this.lateSwap();
    else { this.holding = true; this.holdStart = performance.now(); }
  }

  finish() {
    if (!this.playing) return;
    this.stopPlayback();
    this.time = this.duration;
    this.emit('state', false);
    this.emit('time', this.time);
  }
}
