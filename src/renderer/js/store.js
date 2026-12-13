import { compareFormats } from '../../shared/compat.mjs';
import { normalizeCrop } from '../../shared/crop.mjs';
import { overlayExportData } from './overlays.js';

/**
 * media: Map<id, MediaItem> (library, not part of undo history)
 *   MediaItem = { id, path, name, url, kind: 'video'|'image', status: 'probing'|'ready'|'error', error, probe, fmt,
 *                 kf: { times[], videoStart, videoEnd } | null, thumbs: [{t,url}], wave: Float32Array|null }
 * doc: the undoable document
 *   clips: [{ id, mediaId, in, out, muted, volume, speed, reencode: null|'compat' }]  (in/out in source seconds)
 *          image clips: { id, mediaId, kind: 'image', in: 0, out: duration, fit: 'contain'|'cover' }
 *   overlays: text / shapes / masks on the timeline (see overlays.js); array order = stacking order
 *   reference: { ...formatOf(probe), source } — the format every clip must match for a lossless join
 */
export const store = {
  media: new Map(),
  mediaOrder: [],
  doc: { name: 'Untitled project', clips: [], overlays: [], reference: null, settings: { smartCut: false, snap: true, closeGap: false } },
  ui: { selected: null, time: 0, filePath: null },
  info: { encoders: [] },
};

const listeners = new Set();
export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
export function emit(kind) { for (const fn of listeners) fn(kind); }

const past = [];
const future = [];
const snap = () => JSON.stringify({
  clips: store.doc.clips, overlays: store.doc.overlays, reference: store.doc.reference, settings: store.doc.settings,
});
function restore(s) {
  const o = JSON.parse(s);
  store.doc.clips = o.clips;
  store.doc.overlays = o.overlays || [];
  store.doc.reference = o.reference;
  store.doc.settings = o.settings;
  const sel = store.ui.selected;
  if (sel && !store.doc.clips.some((c) => c.id === sel) && !store.doc.overlays.some((x) => x.id === sel)) store.ui.selected = null;
}

/** Applies an undoable change. */
export function commit(mutator) {
  const before = snap();
  mutator(store.doc);
  normalize();
  if (snap() === before) return;
  past.push(before);
  if (past.length > 200) past.shift();
  future.length = 0;
  emit('doc');
}

let gesture = null;
/** Live changes during a drag; one history entry on endGesture(). */
export function beginGesture() { gesture = snap(); }
export function liveUpdate(mutator) { mutator(store.doc); emit('doc-live'); }
export function endGesture() {
  if (gesture == null) return;
  normalize();
  if (snap() !== gesture) { past.push(gesture); future.length = 0; }
  gesture = null;
  emit('doc');
}
export function cancelGesture() {
  if (gesture == null) return;
  restore(gesture);
  gesture = null;
  emit('doc');
}

export function undo() {
  if (!past.length) return false;
  future.push(snap());
  restore(past.pop());
  emit('doc');
  return true;
}
export function redo() {
  if (!future.length) return false;
  past.push(snap());
  restore(future.pop());
  emit('doc');
  return true;
}
export const canUndo = () => past.length > 0;
export const canRedo = () => future.length > 0;
export function clearHistory() { past.length = 0; future.length = 0; }

function normalize() {
  if (!store.doc.clips.some((c) => c.kind !== 'image')) store.doc.reference = null;
}

export const isImageClip = (c) => c.kind === 'image';
export const selectedOverlay = () => store.doc.overlays.find((o) => o.id === store.ui.selected) || null;

/** Frame duration of the project (reference) format. */
export function projectFrameDur() {
  return 1 / ((store.doc.reference && store.doc.reference.fps) || 30);
}

/** How a re-encode runs on this PC. Lossless stream copy never uses this. */
export function encodeEngine() {
  const codec = (store.doc.reference && store.doc.reference.vcodec) || 'h264';
  const who = store.info && store.info.gpuLabel && store.info.gpuLabel[codec];
  if (who) return `on the ${who} GPU`;
  if (codec === 'hevc') return 'with libx265 CRF 14, slow';
  if (codec === 'av1') return 'with libaom-av1';
  return 'with libx264 CRF 14, slow';
}

export function frameSize() {
  const r = store.doc.reference;
  return { width: (r && r.width) || 1920, height: (r && r.height) || 1080 };
}

/** A clip's own crop, in that clip's pixels for fit/fill and in project pixels for remove. */
export function clipCropInfo(clip, media = store.media.get(clip.mediaId)) {
  if (!clip || !clip.crop || isImageClip(clip)) return null;
  const ref = frameSize();
  const src = media && media.probe && media.probe.video;
  const mode = clip.crop.mode === 'fit' || clip.crop.mode === 'fill' ? clip.crop.mode : 'remove';
  const width = mode === 'remove' ? ref.width : ((src && src.width) || ref.width);
  const height = mode === 'remove' ? ref.height : ((src && src.height) || ref.height);
  const n = normalizeCrop({ ...clip.crop, mode }, width, height);
  return n && !n.error ? n : null;
}

export function anyClipCrop() {
  return store.doc.clips.some((c) => clipCropInfo(c));
}

/** Crop all. A clip with its own crop keeps that crop; every other clip uses this. */
export function globalCropInfo() {
  const c = store.doc.settings.crop || {};
  const mode = c.mode === 'fit' || c.mode === 'fill' ? c.mode : 'remove';
  const n = normalizeCrop({ ...c, mode }, frameSize().width, frameSize().height);
  return n && !n.error ? n : null;
}

// ------------------------------------------------------------------------------------------------
// Derived data
// ------------------------------------------------------------------------------------------------

export function layout() {
  let t = 0;
  return store.doc.clips.map((clip, index) => {
    const media = store.media.get(clip.mediaId);
    const dur = Math.max(0, (clip.out - clip.in) / (clip.speed || 1));
    const gap = Math.max(0, clip.gapBefore || 0);
    t += gap;
    const r = { clip, media, index, start: t, end: t + dur, dur, gap };
    t += dur;
    return r;
  });
}

export const totalDuration = () => {
  const L = layout();
  return L.length ? L[L.length - 1].end : 0;
};

/**
 * After a clip's timeline length changes: growing eats the blank after it, then pushes later
 * clips. Shrinking leaves that blank when Close gaps is off, and pulls later clips left when it is on.
 */
export function followGap(doc, clipId, origNextGap, oldDur, newDur) {
  const i = doc.clips.findIndex((c) => c.id === clipId);
  if (i < 0) return;
  const nxt = doc.clips[i + 1];
  if (!nxt) return;
  const delta = newDur - oldDur;
  let gap = Math.max(0, origNextGap || 0);
  if (delta > 0) gap = Math.max(0, gap - delta);
  else if (!doc.settings.closeGap) gap -= delta;
  nxt.gapBefore = Math.max(0, gap);
}

/** Out-edge lengthens into the blank on the right, then pushes. In-edge lengthens into this clip's own blank. */
export function applyTrimSpan(doc, clipId, edge, origOwnGap, origNextGap, oldDur, newDur) {
  const cl = doc.clips.find((c) => c.id === clipId);
  if (!cl) return;
  const grown = newDur - oldDur;
  if (edge !== 'in') { followGap(doc, clipId, origNextGap, oldDur, newDur); return; }
  const own = Math.max(0, origOwnGap || 0);
  if (grown >= 0) cl.gapBefore = Math.max(0, own - grown);
  else if (!doc.settings.closeGap) cl.gapBefore = own - grown;
  else cl.gapBefore = own;
  const endDelta = grown - (own - cl.gapBefore);
  followGap(doc, clipId, origNextGap, 0, endDelta);
}

export function frameDur(media) {
  return 1 / ((media && media.probe && media.probe.video.fps) || 30);
}

function nearestIdx(arr, t) {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < t) lo = mid + 1; else hi = mid;
  }
  if (lo > 0 && Math.abs(arr[lo - 1] - t) <= Math.abs(arr[lo] - t)) return lo - 1;
  return lo;
}

export function isKeyframe(media, t) {
  if (!media || !media.kf || !media.kf.times.length) return false;
  const i = nearestIdx(media.kf.times, t);
  return Math.abs(media.kf.times[i] - t) <= frameDur(media) * 0.5;
}

export function isSourceEnd(media, t) {
  return media && media.kf && t >= media.kf.videoEnd - frameDur(media) * 0.5;
}

/** Nearest keyframe strictly inside (lo, hi); optionally the source end counts as a cut point. */
export function nearestKeyframe(media, t, lo = -Infinity, hi = Infinity, includeEnd = false) {
  if (!media || !media.kf) return null;
  const fd = frameDur(media);
  const cands = media.kf.times.filter((k) => k > lo + fd * 0.5 && k < hi - fd * 0.5);
  if (includeEnd && media.kf.videoEnd > lo + fd * 0.5 && media.kf.videoEnd <= hi + 1e-6) cands.push(media.kf.videoEnd);
  if (!cands.length) return null;
  return cands.reduce((best, k) => (Math.abs(k - t) < Math.abs(best - t) ? k : best), cands[0]);
}

export function quantizeFrame(media, t) {
  const fd = frameDur(media);
  const base = (media && media.kf && media.kf.videoStart) || 0;
  return base + Math.round((t - base) / fd) * fd;
}

/** Whether a clip is cut with keyframe precision (stream copy) or needs re-encoding. */
export function clipStatus(clip, media = store.media.get(clip.mediaId), ref = store.doc.reference) {
  const s = { video: 'copy', audio: 'copy', notes: [], blocked: false, missing: false, partialFrames: 0, compat: [], image: false };
  if (!media || media.status === 'error') {
    s.missing = true;
    s.blocked = true;
    s.notes.push(media ? `Cannot read file: ${media.error}` : 'Media missing');
    return s;
  }
  if (isImageClip(clip)) {
    s.image = true;
    s.video = 'encode';
    if (!ref) {
      s.blocked = true;
      s.notes.push('Add a video clip first: images are encoded in the format of the timeline\'s videos.');
    } else {
      s.notes.push(`Image: encoded as a ${ref.width}×${ref.height} video segment matching the project format (CRF 14) with silent audio. Only this segment.`);
    }
    return s;
  }
  if (media.status !== 'ready') return s;
  const own = clipCropInfo(clip, media);
  if (own && own.mode === 'remove') {
    s.notes.push(`Crop & remove: lossless cut to ${own.width}×${own.height}. Every video clip must use this same crop, and Crop all is turned off.`);
  }
  s.compat = ref ? compareFormats(media.fmt, ref) : [];
  if (s.compat.length) {
    if (clip.reencode === 'compat') {
      s.video = 'encode';
      s.notes.push(`Re-encoded to match the project format (${s.compat.join(', ')}).`);
      if (own && own.mode !== 'remove') s.notes.push(own.mode === 'fill' ? 'Crop & fill is included in that re-encode.' : 'Crop & fit is included in that re-encode.');
    } else {
      s.blocked = true;
      s.notes.push(`Cannot be joined losslessly: ${s.compat.join(', ')}.`);
    }
  } else if (own && own.mode !== 'remove') {
    s.video = 'encode';
    s.notes.push(own.mode === 'fill'
      ? 'Crop & fill: this clip is re-encoded so the cropped area fills the frame.'
      : `Crop & fit: this clip is re-encoded. The picture stays 1:1 and the border is ${own.color}.`);
    if ((clip.speed || 1) !== 1) s.notes.push(`Speed ${clip.speed}× is included in that re-encode.`);
  } else if ((clip.speed || 1) !== 1) {
    s.video = 'encode';
    s.notes.push(`Speed ${clip.speed}× re-encodes this clip ${encodeEngine()}.`);
  } else if (media.kf) {
    const fd = frameDur(media);
    const inOk = isKeyframe(media, clip.in);
    const outOk = isKeyframe(media, clip.out) || isSourceEnd(media, clip.out);
    if (!inOk || !outOk) {
      s.video = 'partial';
      let frames = 0;
      const times = media.kf.times;
      if (!inOk) {
        const next = times.find((k) => k > clip.in + fd * 0.5);
        frames += Math.round(((next != null ? Math.min(next, clip.out) : clip.out) - clip.in) / fd);
      }
      if (!outOk) {
        let prev = null;
        for (const k of times) if (k < clip.out - fd * 0.5) prev = k;
        frames += Math.round((clip.out - Math.max(prev ?? clip.in, clip.in)) / fd);
      }
      s.partialFrames = frames;
      s.notes.push(`Frame-accurate cut: about ${frames} frames at the cut boundaries are re-encoded.`);
    }
  }
  if (clip.muted) { s.audio = 'encode'; s.notes.push('Muted: a silent audio track is encoded; video is stream-copied.'); }
  else if (Math.abs((clip.volume ?? 1) - 1) > 1e-6) { s.audio = 'encode'; s.notes.push(`Volume ${Math.round(clip.volume * 100)}%: audio re-encoded (AAC 256 kb/s); video is stream-copied.`); }
  return s;
}

export function projectSummary() {
  let reencode = 0;
  let partial = 0;
  let audio = 0;
  let blocked = 0;
  let images = 0;
  let gaps = 0;
  for (const c of store.doc.clips) {
    const s = clipStatus(c);
    if (s.blocked) blocked++;
    else if (s.image) images++;
    else if (s.video === 'encode') reencode++;
    else if (s.video === 'partial') partial++;
    if (s.audio === 'encode' && !s.blocked) audio++;
    if ((c.gapBefore || 0) > 0.02) gaps++;
  }
  const ov = overlayEncodeRanges();
  const overlaySeconds = ov.filter((r) => !r.already).reduce((a, r) => a + (r.end - r.start), 0);
  const g = globalCropInfo();
  if (g && g.mode !== 'remove') {
    for (const c of store.doc.clips) {
      if (isImageClip(c) || clipCropInfo(c)) continue;
      const s = clipStatus(c);
      if (!s.blocked && s.video !== 'encode' && s.video !== 'partial') reencode++;
    }
  }
  return {
    reencode, partial, audio, blocked, images, gaps, overlays: store.doc.overlays.length, overlaySeconds,
    crop: g ? `${g.width}×${g.height}` : null,
  };
}

/**
 * Timeline ranges re-encoded because of overlays, mirroring the exporter: inside a stream-copied
 * clip an overlay re-encodes from the keyframe before it to the keyframe after it. Ranges on clips
 * whose video is re-encoded anyway are marked `already` (no extra cost).
 */
export function overlayEncodeRanges() {
  const ovs = store.doc.overlays;
  if (!ovs.length) return [];
  const out = [];
  for (const l of layout()) {
    const hits = ovs.filter((o) => o.start < l.end - 1e-6 && o.end > l.start + 1e-6);
    if (!hits.length) continue;
    const st = clipStatus(l.clip, l.media);
    const m = l.media;
    if (st.video === 'encode' || !m || !m.kf) {
      out.push({ start: l.start, end: l.end, already: st.video === 'encode', clipId: l.clip.id });
      continue;
    }
    const c = l.clip;
    const fd = frameDur(m);
    const cuts = [c.in, ...m.kf.times.filter((k) => k > c.in + fd * 0.5 && k < c.out - fd * 0.5), c.out];
    const ranges = hits.map((o) => {
      const a = c.in + Math.max(0, o.start - l.start);
      const b = c.in + Math.min(l.dur, o.end - l.start);
      let lo = 0;
      for (let i = 0; i < cuts.length - 1; i++) if (cuts[i] <= a + 1e-4) lo = i;
      let hi = cuts.length - 1;
      for (let i = cuts.length - 1; i > lo; i--) if (cuts[i] >= b - 1e-4) hi = i;
      return [cuts[lo], cuts[hi]];
    }).sort((x, y) => x[0] - y[0]);
    const merged = [];
    for (const r of ranges) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1] + 1e-6) last[1] = Math.max(last[1], r[1]);
      else merged.push([...r]);
    }
    for (const [a, b] of merged) out.push({ start: l.start + (a - c.in), end: l.start + (b - c.in), already: false, clipId: c.id });
  }
  return out;
}

/** Re-encoded ranges caused by one overlay (for the inspector / timeline badge). */
export function overlayCost(o) {
  const rs = overlayEncodeRanges().filter((r) => r.start < o.end - 1e-6 && r.end > o.start + 1e-6);
  return { ranges: rs, seconds: rs.filter((r) => !r.already).reduce((a, r) => a + (r.end - r.start), 0) };
}

/** What the main process needs to export. */
export function exportProjectData() {
  const H = (store.doc.reference && store.doc.reference.height) || 1080;
  return {
    name: store.doc.name,
    reference: store.doc.reference,
    crop: store.doc.settings.crop || null,
    clips: store.doc.clips.map((c) => (isImageClip(c)
      ? { id: c.id, kind: 'image', path: store.media.get(c.mediaId)?.path, in: c.in, out: c.out, fit: c.fit || 'contain', gapBefore: c.gapBefore || 0 }
      : {
        id: c.id, path: store.media.get(c.mediaId)?.path, in: c.in, out: c.out,
        muted: !!c.muted, volume: c.volume ?? 1, speed: c.speed || 1, reencode: c.reencode || null,
        crop: c.crop || null, fitColor: c.fitColor || null, gapBefore: c.gapBefore || 0,
      })),
    overlays: store.doc.overlays.map((o) => overlayExportData(o, H)),
  };
}

export function serializeProject() {
  return JSON.stringify({
    app: 'lossless-studio',
    version: 1,
    savedAt: new Date().toISOString(),
    name: store.doc.name,
    media: store.mediaOrder.map((id) => ({ id, path: store.media.get(id).path })),
    clips: store.doc.clips,
    overlays: store.doc.overlays,
    reference: store.doc.reference,
    settings: store.doc.settings,
  }, null, 2);
}
