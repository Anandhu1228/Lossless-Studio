import {
  store, subscribe, emit, commit, undo, redo, canUndo, canRedo, clearHistory, layout, totalDuration, frameDur,
  quantizeFrame, nearestKeyframe, projectSummary, serializeProject, isImageClip, projectFrameDur, selectedOverlay, followGap, applyTrimSpan,
  frameSize, clipCropInfo, globalCropInfo, beginGesture, liveUpdate, endGesture, encodeEngine,
} from './store.js';
import { $, h, toast, toastOnce, modal, debounce, fmtTime, uid, setIcon, icon, clamp } from './util.js';
import { evenPx } from '../../shared/crop.mjs';
import { formatOf, compareFormats, canReencodeTo, codecLabel, fpsLabel } from '../../shared/compat.mjs';
import { VirtualPlayer } from './player.js';
import { Timeline, MIN_PPS, MAX_PPS } from './timeline.js';
import { renderLibrary, libraryReference, pickedMedia, setAllPicked } from './library.js';
import { renderInspector } from './inspector.js';
import { openExportDialog } from './exportDialog.js';
import { newText, newShape, newMask, isActive, renderOverlayAssets } from './overlays.js';
import { OverlayEditor } from './overlayEditor.js';
import { renderCatalogs, setupLibraryTabs, showTab } from './catalog.js';

const api = window.api;
let player;
let timeline;
let overlayEditor;

const basename = (p) => p.split(/[\\/]/).pop();
const IMAGE_RE = /\.(png|jpe?g|webp|bmp)$/i;
const kindOf = (p) => (IMAGE_RE.test(p) ? 'image' : 'video');
const cleanError = (e) => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

// ------------------------------------------------------------------------------------------------
// Media import & analysis
// ------------------------------------------------------------------------------------------------

export async function importPaths(paths) {
  const ids = [];
  const fresh = [];
  for (const p of paths) {
    const existing = [...store.media.values()].find((m) => m.path.toLowerCase() === p.toLowerCase());
    if (existing) { ids.push(existing.id); continue; }
    const m = { id: uid('m'), path: p, name: basename(p), kind: kindOf(p), status: 'probing', thumbs: [], kf: null, wave: null };
    store.media.set(m.id, m);
    store.mediaOrder.push(m.id);
    ids.push(m.id);
    fresh.push(m);
  }
  emit('media');
  await Promise.all(fresh.map((m) => analyze(m, true)));
  return ids;
}

async function analyze(m, warnCompat) {
  try {
    const probe = await api.probe(m.path);
    m.probe = probe;
    m.url = probe.url;
    m.fmt = formatOf(probe);
    m.status = 'ready';
  } catch (e) {
    m.status = 'error';
    m.error = cleanError(e);
    emit('media');
    toast(`Cannot import "${m.name}": ${m.error}`, 'error');
    return;
  }
  if (m.kind === 'image') {
    m.thumbs = [{ t: 0, url: m.url }];
    emit('media');
    return;
  }
  emit('media');
  if (warnCompat) {
    const ref = libraryReference(m.id);
    const reasons = ref ? compareFormats(m.fmt, ref.fmt) : [];
    if (reasons.length) {
      toast(`"${m.name}" cannot be joined losslessly with ${ref.name === 'the timeline' ? 'the timeline' : `"${ref.name}"`}. Reason: ${reasons.join(', ')}`, 'warn', 9000);
    }
  }
  api.keyframes(m.path).then((kf) => {
    m.kf = kf;
    // Untrimmed clips added before the scan finished end exactly at the last frame.
    for (const c of store.doc.clips) {
      if (c.mediaId === m.id && Math.abs(c.out - m.probe.duration) < 0.15) c.out = kf.videoEnd;
    }
    emit('media');
    emit('doc-live');
  }).catch((e) => toast(`Keyframe scan failed for "${m.name}": ${cleanError(e)}`, 'error'));
  api.thumbnails(m.path).then((t) => { m.thumbs = t || []; emit('media'); }).catch(() => {});
  api.waveform(m.path).then((w) => { m.wave = w ? new Float32Array(w) : null; emit('media'); }).catch(() => {});
}

async function importDialog() {
  const paths = await api.openMediaDialog();
  if (paths.length) importPaths(paths);
}

async function removeMedia(id) {
  await removeMediaIds([id]);
}

async function removeMediaIds(ids) {
  const list = [...new Set(ids)].filter((id) => store.media.has(id));
  if (!list.length) return;
  const used = store.doc.clips.filter((c) => list.includes(c.mediaId));
  if (used.length) {
    const one = list.length === 1 ? store.media.get(list[0]) : null;
    const ok = await modal({
      title: 'Remove from library?',
      body: one
        ? `"${one.name}" is used by ${used.length} clip(s) on the timeline. Removing it also removes those clips. The file on disk is not touched.`
        : `${list.length} files are ticked. ${used.length} clip(s) on the timeline use them and will be removed too. Files on disk are not touched.`,
      buttons: [{ label: 'Cancel', value: false }, { label: 'Remove', value: true, kind: 'danger' }],
      dismissValue: false,
    });
    if (!ok) return;
    commit((doc) => { doc.clips = doc.clips.filter((c) => !list.includes(c.mediaId)); });
  }
  for (const id of list) store.media.delete(id);
  store.mediaOrder = store.mediaOrder.filter((x) => !list.includes(x));
  emit('media');
}

// ------------------------------------------------------------------------------------------------
// Timeline actions
// ------------------------------------------------------------------------------------------------

async function addToTimeline(mediaId, index = store.doc.clips.length, track = 0) {
  const m = store.media.get(mediaId);
  if (!m || m.status !== 'ready') {
    toast(m && m.status === 'error' ? `Cannot use "${m.name}": ${m.error}` : 'Still reading this file…', 'warn');
    return;
  }
  if (m.kind === 'image') { addImage(m, index); return; }
  const ref = store.doc.reference;
  let reencode = null;
  if (ref) {
    const reasons = compareFormats(m.fmt, ref);
    if (reasons.length) {
      const can = canReencodeTo(ref, store.info.encoders);
      const choice = await modal({
        title: 'This clip cannot be joined losslessly',
        icon: 'warn',
        body: [
          h('div', { class: 'reason' }, `Reason: ${reasons.join(', ')}`),
          h('div', {}, `"${m.name}" does not match the project format (${ref.width}×${ref.height}, ${fpsLabel(ref.fps)} fps, ${codecLabel(ref.vcodec)} ${ref.profile}, ${ref.pixFmt}). Stream copy can only join clips whose codec, profile, resolution, frame rate, pixel format and audio format are identical.`),
          h('div', {}, can
            ? `You can re-encode only this clip to match ${encodeEngine()} (${ref.width}×${ref.height} @ ${fpsLabel(ref.fps)} fps). That part will not be lossless; all other clips stay stream-copied.`
            : `Re-encoding to ${codecLabel(ref.vcodec)} is not supported by the bundled ffmpeg, so this clip cannot be used in this project.`),
        ],
        buttons: [
          { label: 'Cancel', value: null },
          { label: 'Re-encode only this clip to match', value: 'compat', kind: 'primary', disabled: !can },
        ],
        dismissValue: null,
      });
      if (!choice) return;
      reencode = 'compat';
    }
  }
  const clip = {
    id: uid('c'),
    mediaId,
    in: m.kf && m.kf.times.length ? m.kf.times[0] : 0,
    out: m.kf ? m.kf.videoEnd : m.probe.duration,
    muted: false,
    volume: 1,
    speed: 1,
    reencode,
    track: Math.max(0, Math.min(3, track || 0)),
  };
  const first = !store.doc.reference;
  commit((doc) => {
    if (!doc.reference) doc.reference = { ...m.fmt, source: m.path };
    doc.clips.splice(clamp(index, 0, doc.clips.length), 0, clip);
  });
  store.ui.selected = clip.id;
  emit('ui');
  if (first) {
    toastOnce('format', `Project format set from "${m.name}": ${m.fmt.width}×${m.fmt.height}, ${fpsLabel(m.fmt.fps)} fps, ${codecLabel(m.fmt.vcodec)} ${m.fmt.profile}. Clips that match are joined losslessly.`, 'info', 8000);
  }
}

function addImage(m, index) {
  const fd = projectFrameDur();
  const clip = { id: uid('c'), mediaId: m.id, kind: 'image', in: 0, out: Math.round(5 / fd) * fd, fit: 'contain' };
  commit((doc) => { doc.clips.splice(clamp(index, 0, doc.clips.length), 0, clip); });
  store.ui.selected = clip.id;
  emit('ui');
  if (!store.doc.reference) {
    toast('Add a video too: an image is encoded in the format of the timeline\'s videos, so it can\'t be exported on its own.', 'warn', 8000);
  } else {
    toastOnce('image', 'Images become a short video segment encoded in the project format (CRF 14, silent audio). Only that segment is encoded — the videos around it stay stream-copied. Drag its edge to change how long it shows.', 'info', 9000);
  }
}

function selectedEntry() {
  return layout().find((l) => l.clip.id === store.ui.selected) || null;
}

function splitOverlay(o) {
  const fd = projectFrameDur();
  const t = Math.round(player.time / fd) * fd;
  if (t <= o.start + fd * 0.5 || t >= o.end - fd * 0.5) { toast('Move the playhead inside the selected item to split it.', 'warn'); return; }
  const b = { ...o, id: uid('o'), start: t };
  commit((doc) => {
    const i = doc.overlays.findIndex((x) => x.id === o.id);
    doc.overlays[i].end = t;
    doc.overlays.splice(i + 1, 0, b);
  });
  store.ui.selected = b.id;
  emit('ui');
}

function split() {
  const ov = selectedOverlay();
  if (ov) { splitOverlay(ov); return; }
  const t = player.time;
  const L = layout();
  const l = L.find((x) => t > x.start + 1e-6 && t < x.end - 1e-6);
  if (!l) { toast('Move the playhead over a clip to split it.', 'warn'); return; }
  const m = l.media;
  if (!m || m.status !== 'ready') return;
  const c = l.clip;
  if (isImageClip(c)) {
    const fd = projectFrameDur();
    const cut = c.in + Math.round((t - l.start) / fd) * fd;
    if (cut <= c.in + fd * 0.5 || cut >= c.out - fd * 0.5) { toast('Nothing to split here.', 'warn'); return; }
    const a = { ...c, id: uid('c'), out: cut };
    const b = { ...c, id: uid('c'), in: cut, gapBefore: 0 };
    commit((doc) => { doc.clips.splice(l.index, 1, a, b); });
    store.ui.selected = b.id;
    emit('ui');
    return;
  }
  const speed = c.speed || 1;
  const fd = frameDur(m);
  const srcT = c.in + (t - l.start) * speed;
  const cut = quantizeFrame(m, srcT);
  if (cut <= c.in + fd * 0.5 || cut >= c.out - fd * 0.5) { toast('Nothing to split here.', 'warn'); return; }
  const a = { ...c, id: uid('c'), out: cut };
  const b = { ...c, id: uid('c'), in: cut, gapBefore: 0 };
  commit((doc) => { doc.clips.splice(l.index, 1, a, b); });
  store.ui.selected = b.id;
  emit('ui');
  const onKf = m.kf && m.kf.times && m.kf.times.some((k) => Math.abs(k - cut) <= fd * 0.5);
  if (speed === 1 && c.reencode !== 'compat' && !onKf) {
    toast('Split at the playhead. Only the short stretch to the next keyframe is re-encoded; the rest of the clip stays a stream copy.', 'info', 5000);
  }
}

function deleteSelected() {
  const ov = selectedOverlay();
  if (ov) { deleteOverlay(ov.id); return; }
  const l = selectedEntry();
  if (!l) return;
  const fd = projectFrameDur();
  const close = !!store.doc.settings.closeGap;
  let dropped = 0;
  commit((doc) => {
    const removed = doc.clips[l.index];
    const hold = (removed && removed.gapBefore ? removed.gapBefore : 0) + l.dur;
    doc.clips.splice(l.index, 1);
    if (!close && doc.clips[l.index]) {
      doc.clips[l.index].gapBefore = (doc.clips[l.index].gapBefore || 0) + hold;
    }
    if (!close) {
      doc.overlays = doc.overlays.filter((o) => {
        const inside = o.start >= l.start - 1e-6 && o.end <= l.end + 1e-6;
        if (inside) dropped++;
        return !inside;
      });
      return;
    }
    // Ripple: text and graphics after the clip move with their footage; the deleted span is cut out of them.
    doc.overlays = doc.overlays.flatMap((o) => {
      if (o.end <= l.start + 1e-6) return [o];
      if (o.start >= l.end - 1e-6) return [{ ...o, start: o.start - l.dur, end: o.end - l.dur }];
      const start = Math.min(o.start, l.start);
      const end = o.end > l.end ? o.end - l.dur : l.start;
      if (end - start < fd * 0.5) { dropped++; return []; }
      return [{ ...o, start, end }];
    });
  });
  const next = store.doc.clips[l.index] || store.doc.clips[l.index - 1];
  store.ui.selected = next ? next.id : null;
  emit('ui');
  if (dropped) toast(`Also removed ${dropped} text/graphic item(s) that were only on that clip. Undo (Ctrl+Z) brings them back.`, 'info', 5000);
}

// ------------------------------------------------------------------------------------------------
// Text & graphics
// ------------------------------------------------------------------------------------------------

function overlaySlot() {
  const fd = projectFrameDur();
  const total = totalDuration();
  let start = Math.round(player.time / fd) * fd;
  if (total > 0 && start > total - 1) start = Math.max(0, Math.round((total - 5) / fd) * fd);
  const dur = total > 0 ? clamp(total - start, Math.min(1, total), 5) : 5;
  return { start, dur: Math.round(dur / fd) * fd };
}

function addOverlay(o) {
  if (!store.doc.clips.length) { toast('Add a video to the timeline first.', 'warn'); return false; }
  commit((doc) => { doc.overlays.push(o); });
  store.ui.selected = o.id;
  emit('ui');
  if (!isActive(o, player.time)) player.seek(o.start);
  toastOnce('overlay-cost', 'Text and graphics are burned into the picture: only the frames under them are re-encoded, from the keyframe before to the keyframe after (amber stripes on the timeline). Everything else stays stream-copied.', 'info', 9000);
  return true;
}

const addText = (presetId) => {
  const s = overlaySlot();
  if (addOverlay(newText(presetId, s.start, s.dur))) { store.ui.focusText = true; emit('ui'); }
};
const addShape = (presetId, color) => { const s = overlaySlot(); addOverlay(newShape(presetId, s.start, s.dur, color)); };
const addMask = (presetId) => { const s = overlaySlot(); addOverlay(newMask(presetId, s.start, s.dur)); };

function deleteOverlay(id) {
  commit((doc) => { doc.overlays = doc.overlays.filter((o) => o.id !== id); });
  store.ui.selected = null;
  emit('ui');
}

function duplicateOverlay(id) {
  const o = store.doc.overlays.find((x) => x.id === id);
  if (!o) return;
  const copy = { ...o, id: uid('o'), x: o.x + 0.03, y: o.y + 0.03 };
  commit((doc) => { doc.overlays.splice(doc.overlays.findIndex((x) => x.id === id) + 1, 0, copy); });
  store.ui.selected = copy.id;
  emit('ui');
}

function reorderOverlay(id, dir) {
  commit((doc) => {
    const i = doc.overlays.findIndex((x) => x.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= doc.overlays.length) return;
    [doc.overlays[i], doc.overlays[j]] = [doc.overlays[j], doc.overlays[i]];
  });
}

function nudgeOverlay(o, dx, dy) {
  const W = (store.doc.reference && store.doc.reference.width) || 1920;
  const H = (store.doc.reference && store.doc.reference.height) || 1080;
  commit((doc) => {
    const x = doc.overlays.find((y) => y.id === o.id);
    if (x) { x.x += dx / W; x.y += dy / H; }
  });
}

function cropEdges(crop) {
  return {
    top: (crop && crop.top) || 0,
    bottom: (crop && crop.bottom) || 0,
    left: (crop && crop.left) || 0,
    right: (crop && crop.right) || 0,
    color: (crop && crop.color) || '#000000',
  };
}

function applyClipCrop(doc, id, crop) {
  const c = doc.clips.find((x) => x.id === id);
  if (!c) return;
  if (!c.cropMemory) c.cropMemory = {};
  if (c.crop && c.crop.mode) c.cropMemory[c.crop.mode] = cropEdges(c.crop);
  if (!crop) { c.crop = null; return; }
  const mode = crop.mode || (c.crop && c.crop.mode) || 'remove';
  const switching = !c.crop || c.crop.mode !== mode;
  const base = switching
    ? { mode, top: 0, bottom: 0, left: 0, right: 0, color: '#000000', ...(c.cropMemory[mode] || {}) }
    : { ...c.crop, mode };
  c.crop = { ...base, ...crop, mode };
  c.cropMemory[mode] = cropEdges(c.crop);
}

function skipSeconds() {
  const n = Math.round(Number(store.doc.settings.skip));
  return clamp(Number.isFinite(n) ? n : 5, 1, 20);
}

function setClipRange(id) {
  const l = layout().find((x) => x.clip.id === id);
  if (!l) return;
  const c = l.clip;
  const m = l.media;
  const image = isImageClip(c);
  if (!image && (!m || m.status !== 'ready')) { toast('This file is not ready yet.', 'warn'); return; }
  const srcStart = !image && m && m.kf ? m.kf.videoStart : 0;
  const srcEnd = image ? Math.max(c.out, 3600) : (m && m.kf ? m.kf.videoEnd : (m && m.probe ? m.probe.duration : c.out));
  const startIn = h('input', { type: 'number', class: 'insp-num', min: '0', step: '0.01', value: c.in.toFixed(2) });
  const endIn = h('input', { type: 'number', class: 'insp-num', min: '0', step: '0.01', value: c.out.toFixed(2) });
  modal({
    title: 'Set start and end',
    body: h('div', {},
      h('div', { class: 'pop-note' }, 'This clip keeps only the part between these times, in seconds from the start of its own file.'),
      h('div', { class: 'crop-fields' },
        h('label', { class: 'crop-field' }, h('span', {}, 'Start'), startIn),
        h('label', { class: 'crop-field' }, h('span', {}, 'End'), endIn)),
    ),
    buttons: [
      { label: 'Cancel', value: null },
      { label: 'Set', kind: 'primary', value: 'ok' },
    ],
  }).then((v) => {
    if (v !== 'ok') return;
    let inn = Number(startIn.value);
    let out = Number(endIn.value);
    if (!Number.isFinite(inn) || !Number.isFinite(out)) { toast('Enter a start and an end.', 'warn'); return; }
    inn = clamp(inn, srcStart, srcEnd);
    out = clamp(out, srcStart, srcEnd);
    if (image) {
      const fd = projectFrameDur();
      if (out - inn < fd) { toast('The end has to be after the start.', 'warn'); return; }
      const oldDur = c.out - c.in;
      const origNextGap = (layout()[l.index + 1] && layout()[l.index + 1].clip.gapBefore) || 0;
      commit((doc) => {
        const cl = doc.clips.find((x) => x.id === id);
        if (!cl) return;
        cl.in = inn;
        cl.out = out;
        followGap(doc, id, origNextGap, oldDur, out - inn);
      });
      return;
    }
    const speed = c.speed || 1;
    const fd = frameDur(m);
    const kfMode = !store.doc.settings.smartCut && speed === 1 && c.reencode !== 'compat';
    if (kfMode && !m.kf) { toast('Still analyzing keyframes for this file…', 'warn'); return; }
    let moved = false;
    if (kfMode) {
      const a = nearestKeyframe(m, inn, -Infinity, out);
      const b = nearestKeyframe(m, out, inn, Infinity, true);
      if (a == null || b == null || b - a < fd) { toast('Those times do not land on keyframes.', 'warn'); return; }
      if (Math.abs(a - inn) > fd * 0.5 || Math.abs(b - out) > fd * 0.5) moved = true;
      inn = a;
      out = b;
    } else {
      inn = quantizeFrame(m, inn);
      out = quantizeFrame(m, out);
      if (srcEnd - out < fd * 0.5) out = srcEnd;
    }
    if (out - inn < fd) { toast('The end has to be after the start.', 'warn'); return; }
    const oldDur = (c.out - c.in) / speed;
    const origNextGap = (layout()[l.index + 1] && layout()[l.index + 1].clip.gapBefore) || 0;
    const origOwnGap = c.gapBefore || 0;
    const left = (c.in - inn) / speed;
    const right = (out - c.out) / speed;
    commit((doc) => {
      const cl = doc.clips.find((x) => x.id === id);
      if (!cl) return;
      cl.in = inn;
      cl.out = out;
      const own = Math.max(0, origOwnGap);
      if (left >= 0) cl.gapBefore = Math.max(0, own - left);
      else if (!doc.settings.closeGap) cl.gapBefore = own - left;
      else cl.gapBefore = own;
      const endFromLeft = left - (own - cl.gapBefore);
      followGap(doc, id, origNextGap, 0, right + endFromLeft);
    });
    if (moved) toast('The times moved to the nearest keyframes so this stays a stream copy.', 'info', 4000);
  });
}

function setClipCrop(id, crop) {
  commit((doc) => applyClipCrop(doc, id, crop));
}

function setClipFitColor(id, color) {
  const col = /^#[0-9a-fA-F]{6}$/.test(color || '') ? color.toLowerCase() : '#000000';
  commit((doc) => {
    const c = doc.clips.find((x) => x.id === id);
    if (!c) return;
    c.fitColor = col;
    if (c.crop && c.crop.mode === 'fit' && !((c.crop.top || 0) + (c.crop.bottom || 0) + (c.crop.left || 0) + (c.crop.right || 0))) c.crop = null;
  });
}

function setGlobalCrop(crop) {
  commit((doc) => {
    const cur = doc.settings.crop || { top: 0, bottom: 0, left: 0, right: 0, color: '#000000' };
    const remember = { ...(cur.remember || {}) };
    const curMode = cur.mode || ((cur.top || cur.bottom || cur.left || cur.right) ? 'remove' : null);
    if (curMode) remember[curMode] = cropEdges(cur);
    if (!crop) { doc.settings.crop = { remember }; return; }
    const mode = crop.mode || curMode || 'remove';
    const switching = curMode !== mode;
    const base = switching
      ? { mode, top: 0, bottom: 0, left: 0, right: 0, color: '#000000', ...(remember[mode] || {}) }
      : { ...cur, mode };
    doc.settings.crop = { ...base, ...crop, mode, remember };
    remember[mode] = cropEdges(doc.settings.crop);
    doc.settings.crop.remember = remember;
  });
}

async function extractAudio(clipId) {
  const project = exportProjectData();
  const clip = clipId ? store.doc.clips.find((c) => c.id === clipId) : null;
  const media = clip && store.media.get(clip.mediaId);
  const codec = clipId
    ? (media && media.probe && media.probe.audio[0] && media.probe.audio[0].codec)
    : (store.doc.reference && store.doc.reference.audio[0] && store.doc.reference.audio[0].codec);
  if (!codec) { toast('There is no audio to extract.', 'warn'); return; }
  const ext = ['aac', 'mp3', 'ac3', 'eac3', 'alac'].includes(codec) ? '.m4a' : '.mkv';
  const name = clipId ? `${media.name.replace(/\.[^.]+$/, '')} audio` : `${store.doc.name} audio`;
  const outPath = await api.saveAudioDialog(name, ext);
  if (!outPath) return;
  const dlg = modal({
    title: clipId ? 'Extracting clip audio' : 'Extracting timeline audio',
    body: h('div', {}, 'Copying the audio. The video is not changed, and its audio stays on the timeline.'),
    buttons: [{ label: 'Cancel', value: 'cancel' }],
    dismissValue: 'cancel',
    handle: true,
  });
  let cancelled = false;
  dlg.promise.then((v) => { if (v === 'cancel') { cancelled = true; api.cancelExport(); } });
  const off = api.onAudioProgress((p) => { if (p && p.detail) dlg.body.textContent = p.detail; });
  try {
    const used = new Set();
    if (!clipId) {
      const plan = await api.planExport(project);
      for (const p of plan.parts) for (const o of p.overlays || []) used.add(o.id);
    }
    const overlays = store.doc.overlays.filter((o) => used.has(o.id));
    const ref = store.doc.reference;
    const assets = overlays.length && ref ? await renderOverlayAssets(overlays, ref.width, ref.height) : {};
    const res = await api.extractAudio({ project, clipId, outPath, assets });
    off();
    if (cancelled || (res && res.cancelled)) { dlg.close(null); return; }
    dlg.body.replaceChildren(h('div', { class: 'reason' }, `Saved ${outPath}. The audio was copied as-is (${res.codec}). Your video still has its audio.`));
    dlg.setButtons([
      { label: 'Show in folder', onClick: () => api.showItem(outPath) },
      { label: 'Done', kind: 'primary', onClick: () => dlg.close(true) },
    ]);
  } catch (e) {
    off();
    if (cancelled) { dlg.close(null); return; }
    dlg.body.replaceChildren(h('div', { class: 'errorbox' }, cleanError(e)));
    dlg.setButtons([{ label: 'Close', kind: 'primary', onClick: () => dlg.close(null) }]);
  }
}

function globalCropTarget(W, H) {
  const g = store.doc.settings.crop;
  const gMode = g && (g.mode === 'fit' || g.mode === 'fill' || g.mode === 'remove' || (!g.mode && (g.top || g.bottom || g.left || g.right)));
  if (!gMode) return null;
  return { kind: 'global', crop: { mode: g.mode || 'remove', color: '#000000', ...g }, W, H };
}

function cropEditTarget() {
  // Skip buttons and arrow keys only move the playhead. A seek that will keep playing
  // must stay on the fitted preview for the whole slide.
  if (!player || player.playing || player.resumeAfterSeek || selectedOverlay()) return null;
  const ref = store.doc.reference;
  if (!ref) return null;
  const { width: W, height: H } = frameSize();
  const sel = store.ui.selected;
  const at = sel ? layout().find((x) => x.clip.id === sel) : null;
  // A clicked clip keeps its own full frame and box, and only while the playhead is on it.
  if (at && !isImageClip(at.clip) && player.time >= at.start - 1e-4 && player.time < at.end - 1e-4) {
    if (at.clip.fitColor && !(at.clip.crop && at.clip.crop.mode)) return null;
    if (at.clip.crop && at.clip.crop.mode) {
      const src = at.media && at.media.probe && at.media.probe.video;
      const projectPx = at.clip.crop.mode === 'remove';
      return {
        kind: 'clip', id: at.clip.id, crop: at.clip.crop,
        W: projectPx || !src ? W : src.width,
        H: projectPx || !src ? H : src.height,
      };
    }
    return globalCropTarget(W, H);
  }
  // Crop all is edited with no clip selected. Show the full frame and box then, so the
  // dials can be read against the picture. Playback and a selected clip stay as they were.
  if (sel) return null;
  const here = layout().find((x) => player.time >= x.start - 1e-4 && player.time < x.end - 1e-4);
  if (!here || isImageClip(here.clip)) return null;
  return globalCropTarget(W, H);
}

function pictureRect(W, H) {
  const fr = $('#frame').getBoundingClientRect();
  const scale = fr.width && fr.height && W && H ? Math.min(fr.width / W, fr.height / H) : 0;
  const width = W * scale;
  const height = H * scale;
  return {
    left: (fr.width - width) / 2,
    top: (fr.height - height) / 2,
    width, height,
  };
}

function layoutCropBox(target) {
  const box = $('#cropBox');
  const rect = $('#cropRect');
  if (!box || !rect) return;
  if (!target) { box.classList.add('hidden'); return; }
  const pic = pictureRect(target.W, target.H);
  box.style.left = `${pic.left}px`;
  box.style.top = `${pic.top}px`;
  box.style.width = `${pic.width}px`;
  box.style.height = `${pic.height}px`;
  box.style.right = 'auto';
  box.style.bottom = 'auto';
  const top = target.crop.top || 0;
  const bottom = target.crop.bottom || 0;
  const left = target.crop.left || 0;
  const right = target.crop.right || 0;
  box.classList.remove('hidden');
  rect.style.left = `${(left / target.W) * 100}%`;
  rect.style.top = `${(top / target.H) * 100}%`;
  rect.style.width = `${((target.W - left - right) / target.W) * 100}%`;
  rect.style.height = `${((target.H - top - bottom) / target.H) * 100}%`;
}

function bindCropBox() {
  const box = $('#cropBox');
  if (!box) return;
  box.addEventListener('pointerdown', (e) => {
    const handle = e.target.closest('.crop-h');
    if (!handle || !player) return;
    const target = cropEditTarget();
    if (!target) return;
    e.preventDefault();
    e.stopPropagation();
    const edge = handle.dataset.edge;
    layoutCropBox(target);
    const pic = box.getBoundingClientRect();
    const sx = target.W / pic.width;
    const sy = target.H / pic.height;
    const start = {
      x: e.clientX, y: e.clientY,
      top: target.crop.top || 0, bottom: target.crop.bottom || 0,
      left: target.crop.left || 0, right: target.crop.right || 0,
    };
    const evenLimit = (n, hi) => Math.min(evenPx(n), hi - (hi % 2));
    beginGesture();
    store.ui.cropDrag = true;
    try { handle.setPointerCapture(e.pointerId); } catch { /* already captured */ }
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      ev.preventDefault();
      const dx = (ev.clientX - start.x) * sx;
      const dy = (ev.clientY - start.y) * sy;
      const patch = {};
      if (edge.includes('n')) patch.top = evenLimit(Math.max(0, start.top + dy), target.H - start.bottom - 2);
      if (edge.includes('s')) patch.bottom = evenLimit(Math.max(0, start.bottom - dy), target.H - start.top - 2);
      if (edge.includes('w')) patch.left = evenLimit(Math.max(0, start.left + dx), target.W - start.right - 2);
      if (edge.includes('e')) patch.right = evenLimit(Math.max(0, start.right - dx), target.W - start.left - 2);
      const apply = target.kind === 'clip'
        ? (doc) => applyClipCrop(doc, target.id, patch)
        : (doc) => { doc.settings.crop = { ...(doc.settings.crop || {}), ...patch }; };
      liveUpdate(apply);
      const insp = document.getElementById('inspector');
      const scroll = insp ? insp.scrollTop : 0;
      for (const [k, v] of Object.entries(patch)) {
        const el = document.querySelector(`#inspector input[data-edge="${k}"]`);
        if (el) el.value = String(v);
      }
      if (insp) insp.scrollTop = scroll;
      syncCropPreview();
    };
    const up = (ev) => {
      if (ev && ev.pointerId !== e.pointerId) return;
      store.ui.cropDrag = false;
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      try { handle.releasePointerCapture(e.pointerId); } catch { /* already released */ }
      endGesture();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
  const frame = $('#frame');
  if (frame && window.ResizeObserver) {
    const ro = new ResizeObserver(() => layoutCropBox(cropEditTarget()));
    ro.observe(frame);
  }
}

function syncCropPreview() {
  const frame = $('#frame');
  const view = $('#cropView');
  if (!frame || !view || !player) return;
  const ref = store.doc.reference;
  const { width: W, height: H } = frameSize();
  const editing = cropEditTarget();
  layoutCropBox(editing);
  const at = ref ? (layout().find((x) => player.time < x.end - 1e-4) || null) : null;
  const own = at && !isImageClip(at.clip) ? clipCropInfo(at.clip, at.media) : null;
  let crop = ref ? (own || globalCropInfo()) : null;
  if (crop && !own && at && at.clip.fitColor && crop.mode === 'fit' && /^#[0-9a-fA-F]{6}$/.test(at.clip.fitColor)) {
    crop = { ...crop, color: at.clip.fitColor.toLowerCase() };
  }
  // Called on every preview frame. Rewriting styles when nothing changed makes the hidden
  // video drop its decoded frame, so joins stall for about a second.
  const sig = editing ? `edit:${editing.W}x${editing.H}`
    : !crop ? `full:${W}x${H}`
    : crop.mode === 'remove' ? `rm:${crop.left},${crop.top},${crop.width}x${crop.height}`
    : `${crop.mode}:${crop.left},${crop.top},${crop.right},${crop.bottom},${crop.color}:${W}x${H}`;
  if (syncCropPreview.sig === sig) return;
  syncCropPreview.sig = sig;
  view.style.cssText = '';
  frame.classList.remove('crop-fit', 'crop-fill');
  const setAr = (w, h) => frame.style.setProperty('--ar', String(w > 0 && h > 0 ? w / h : 16 / 9));
  if (!ref) { setAr(16, 9); frame.style.background = '#000'; return; }
  if (editing) { setAr(editing.W, editing.H); frame.style.background = '#000'; return; }
  if (!crop) { setAr(W, H); frame.style.background = '#000'; return; }
  if (crop.mode === 'remove') {
    setAr(crop.width, crop.height);
    frame.style.background = '#000';
    view.style.left = `${(-crop.left / crop.width) * 100}%`;
    view.style.top = `${(-crop.top / crop.height) * 100}%`;
    view.style.width = `${(W / crop.width) * 100}%`;
    view.style.height = `${(H / crop.height) * 100}%`;
    return;
  }
  setAr(W, H);
  frame.style.background = crop.mode === 'fit' ? crop.color : '#000';
  frame.classList.add(crop.mode === 'fill' ? 'crop-fill' : 'crop-fit');
  view.style.clipPath = `inset(${(crop.top / H) * 100}% ${(crop.right / W) * 100}% ${(crop.bottom / H) * 100}% ${(crop.left / W) * 100}%)`;
  if (crop.mode === 'fill') {
    const s = Math.max(W / crop.width, H / crop.height);
    view.style.transformOrigin = `${((crop.left + crop.width / 2) / W) * 100}% ${((crop.top + crop.height / 2) / H) * 100}%`;
    view.style.transform = `scale(${s})`;
  } else {
    view.style.transform = `translate(${((crop.right - crop.left) / 2 / W) * 100}%, ${((crop.bottom - crop.top) / 2 / H) * 100}%)`;
  }
}

function updateImageClip(id, patch) {
  commit((doc) => { const c = doc.clips.find((x) => x.id === id); if (c) Object.assign(c, patch); });
}

function updateClip(id, fn) {
  commit((doc) => { const c = doc.clips.find((x) => x.id === id); if (c) fn(c); });
}

function toggleMute(id = store.ui.selected) {
  const c = id && store.doc.clips.find((x) => x.id === id);
  if (!c || isImageClip(c)) return;
  updateClip(id, (c) => { c.muted = !c.muted; });
  toastOnce('mute', 'Muted clips keep their video stream-copied (bit-identical); only a silent audio track is encoded for that clip.');
}

function setVolume(id, v) {
  if (!id) return;
  updateClip(id, (c) => { c.volume = Math.round(v * 100) / 100; if (c.volume > 0) c.muted = false; });
  toastOnce('volume', 'Volume changes re-encode only this clip\'s audio (AAC 256 kb/s). The video stays stream-copied.');
}

async function setSpeed(id, s) {
  const l = layout().find((x) => x.clip.id === id);
  if (!l || Math.abs((l.clip.speed || 1) - s) < 0.001) return;
  s = Math.round(s * 10) / 10;
  if (s !== 1 && (l.clip.speed || 1) === 1) {
    const ref = store.doc.reference;
    const ok = await modal({
      title: `Change speed to ${s}×?`,
      icon: 'warn',
      body: [
        h('div', { class: 'reason' }, 'This clip will be re-encoded — this part of the export will NOT be lossless.'),
        h('div', {}, `Speed changes need new frames, so only this clip is re-encoded ${encodeEngine()} at the source resolution and frame rate${ref ? ` (${ref.width}×${ref.height} @ ${fpsLabel(ref.fps)} fps)` : ''}. All other clips stay stream-copied.`),
      ],
      buttons: [{ label: 'Cancel', value: false }, { label: `Apply ${s.toFixed(1)}× (re-encode clip)`, value: true, kind: 'primary' }],
      dismissValue: false,
    });
    if (!ok) { renderSpeedPop(); return; }
  }
  updateClip(id, (c) => { c.speed = s; });
}

function setReencode(id, v) {
  updateClip(id, (c) => { c.reencode = v; });
}

// ------------------------------------------------------------------------------------------------
// Projects
// ------------------------------------------------------------------------------------------------

async function loadProject(text, filePath = null) {
  let o;
  try { o = JSON.parse(text); } catch { toast('This is not a valid project file.', 'error'); return; }
  if (!o || o.app !== 'lossless-studio') { toast('This is not a Noctur Cut project.', 'error'); return; }
  player.pause();
  store.media.clear();
  store.mediaOrder = [];
  for (const mm of o.media || []) {
    store.media.set(mm.id, { id: mm.id, path: mm.path, name: basename(mm.path), kind: kindOf(mm.path), status: 'probing', thumbs: [], kf: null, wave: null });
    store.mediaOrder.push(mm.id);
  }
  store.doc.name = o.name || 'Untitled project';
  store.doc.clips = (o.clips || []).filter((c) => store.media.has(c.mediaId));
  store.doc.overlays = Array.isArray(o.overlays) ? o.overlays : [];
  store.doc.reference = o.reference || null;
  store.doc.settings = { smartCut: false, snap: true, closeGap: false, ...(o.settings || {}) };
  store.ui.selected = null;
  store.ui.filePath = filePath;
  clearHistory();
  $('#projectName').value = store.doc.name;
  emit('doc');
  emit('media');
  await Promise.all(store.mediaOrder.map((id) => analyze(store.media.get(id), false)));
  timeline.fit();
}

async function newProject() {
  if (store.doc.clips.length || store.mediaOrder.length || store.doc.overlays.length) {
    const ok = await modal({
      title: 'Start a new project?',
      body: 'The current project will be closed. Save it first if you want to keep it (the autosave is replaced).',
      buttons: [{ label: 'Cancel', value: false }, { label: 'New project', value: true, kind: 'primary' }],
      dismissValue: false,
    });
    if (!ok) return;
  }
  await loadProject(JSON.stringify({ app: 'lossless-studio', name: 'Untitled project', media: [], clips: [] }));
}

async function saveProject(saveAs = false) {
  let p = store.ui.filePath;
  if (!p || saveAs) p = await api.saveProjectDialog(store.doc.name);
  if (!p) return;
  try {
    await api.writeProject(p, serializeProject());
    store.ui.filePath = p;
    toast(`Project saved: ${p}`, 'ok');
  } catch (e) {
    toast(`Save failed: ${cleanError(e)}`, 'error');
  }
}

async function openProjectDialog() {
  const r = await api.openProject();
  if (r) await loadProject(r.json, r.filePath);
}

const autosave = debounce(async () => {
  try {
    await api.autosave(serializeProject());
    const d = new Date();
    $('#saveState').textContent = `Autosaved ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  } catch (e) {
    $('#saveState').textContent = 'Autosave failed';
  }
}, 800);

// ------------------------------------------------------------------------------------------------
// UI sync
// ------------------------------------------------------------------------------------------------

function segments() {
  return layout().filter((l) => l.media && l.media.status === 'ready' && l.dur > 0).map((l) => (isImageClip(l.clip)
    ? {
      type: 'image', url: l.media.url, start: l.start, end: l.end, in: 0, out: l.dur, speed: 1, gain: 0,
      fd: projectFrameDur(), fit: l.clip.fit || 'contain',
    }
    : {
      type: 'video',
      url: l.media.url,
      start: l.start,
      end: l.end,
      in: l.clip.in,
      out: l.clip.out,
      speed: l.clip.speed || 1,
      gain: l.clip.muted ? 0 : (l.clip.volume ?? 1),
      fd: frameDur(l.media),
    }));
}

function syncToolbar() {
  const anySel = selectedEntry();
  const ov = selectedOverlay();
  const sel = anySel && !isImageClip(anySel.clip) ? anySel : null;
  $('#btnUndo').disabled = !canUndo();
  $('#btnRedo').disabled = !canRedo();
  $('#btnDelete').disabled = !anySel && !ov;
  $('#btnMute').disabled = !sel;
  $('#btnVolume').disabled = !sel;
  $('#btnSpeed').disabled = !sel;
  $('#btnSplit').disabled = !store.doc.clips.length;
  $('#btnSplit').title = ov ? 'Split the selected text/graphic at the playhead (S)' : 'Split at playhead (S)';
  $('#btnDelete').title = ov ? 'Delete the selected text/graphic (Del)' : 'Delete clip, closing the gap (Del)';
  $('#btnMute').classList.toggle('on', !!(sel && sel.clip.muted));
  $('#btnMute').classList.toggle('toggle', true);
  $('#btnSnap').classList.toggle('on', store.doc.settings.snap);
  const skip = skipSeconds();
  const skipEl = $('#skipSec');
  if (skipEl && document.activeElement !== skipEl) skipEl.value = String(skip);
  $('#btnPrevFrame').title = `Back ${skip} seconds`;
  $('#btnNextFrame').title = `Forward ${skip} seconds`;
  $('#chkSmartCut').checked = store.doc.settings.smartCut;
  $('#smartCutWarn').classList.toggle('hidden', !store.doc.settings.smartCut);
  $('#chkCloseGap').checked = !!store.doc.settings.closeGap;
  const total = totalDuration();
  $('#tcDur').textContent = fmtTime(total);
  $('#tlInfo').textContent = store.doc.clips.length ? `${store.doc.clips.length} clip${store.doc.clips.length > 1 ? 's' : ''} · ${fmtTime(total)}` : '';
  const s = projectSummary();
  const pill = $('#losslessStatus');
  if (!store.doc.clips.length) { pill.className = 'status-pill ok'; pill.textContent = 'Lossless'; pill.title = 'Exports use ffmpeg stream copy.'; }
  else if (s.blocked) { pill.className = 'status-pill bad'; pill.textContent = `${s.blocked} clip${s.blocked > 1 ? 's' : ''} not joinable`; pill.title = 'Some clips do not match the project format. Select them for options.'; }
  else if (s.crop && !s.reencode && !s.partial && !s.images && !s.gaps && !(s.overlaySeconds > 0)) {
    pill.className = 'status-pill ok';
    pill.textContent = `Lossless · crop ${s.crop}`;
    pill.title = 'Crop all removes the edges when you export. The frames are still stream-copied.';
  }
  else if (s.reencode || s.partial || s.images || s.gaps || s.overlaySeconds > 0) {
    const parts = [];
    if (s.reencode + s.partial) parts.push(`${s.reencode + s.partial} clip${s.reencode + s.partial > 1 ? 's' : ''}`);
    if (s.images) parts.push(`${s.images} image${s.images > 1 ? 's' : ''}`);
    if (s.gaps) parts.push(`${s.gaps} blank${s.gaps > 1 ? 's' : ''}`);
    if (s.overlaySeconds > 0) parts.push(`${s.overlaySeconds.toFixed(1)} s under graphics`);
    pill.className = 'status-pill warn';
    pill.textContent = `Partly re-encoded: ${parts.join(', ')}`;
    pill.title = 'Only the flagged clips, images, cut boundaries and the keyframe-aligned spans under text/graphics are re-encoded; everything else is stream-copied.';
  }
  else { pill.className = 'status-pill ok'; pill.textContent = s.audio ? 'Lossless video' : 'Lossless'; pill.title = s.audio ? `Video is 100% stream-copied. Audio is re-encoded in ${s.audio} clip(s).` : 'Video and audio are 100% stream-copied.'; }
  if (sel) {
    $('#volumeRange').value = String(Math.round((sel.clip.volume ?? 1) * 100));
    $('#volumeVal').textContent = `${Math.round((sel.clip.volume ?? 1) * 100)}%`;
  }
}

function renderSpeedPop() {
  const sel = selectedEntry();
  const cur = sel ? Math.round((sel.clip.speed || 1) * 10) / 10 : 1;
  const pop = $('#speedPop');
  const label = h('span', {}, `${cur.toFixed(1)}×`);
  pop.replaceChildren(
    h('div', { class: 'pop-title' }, 'Clip speed', label),
    h('input', {
      class: 'speed-slider', type: 'range', min: '0.1', max: '4', step: '0.1', value: String(cur),
      oninput: (e) => { label.textContent = `${Number(e.target.value).toFixed(1)}×`; },
      onchange: (e) => { if (sel) setSpeed(sel.clip.id, Number(e.target.value)); },
    }),
    h('div', { class: 'pop-note' }, '0.1× to 4.0×, in steps of 0.1. Any speed other than 1.0× re-encodes this clip ', encodeEngine(), '. That part is not lossless.'),
  );
}

let renderQueued = false;
function onChange(kind) {
  if (kind === 'time') return;
  if (kind === 'doc' || kind === 'doc-live' || kind === 'media') {
    const wasPlaying = player.setSegments(segments());
    if (wasPlaying && kind === 'doc') toast('Playback paused after the edit.', 'info', 1500);
  }
  if (!renderQueued) {
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      timeline.render();
      renderLibrary({ onAdd: (id) => addToTimeline(id), onRemove: removeMedia });
      if (store.ui.cropDrag) return;
      renderInspector({
        onMute: toggleMute, onVolume: setVolume, onSpeed: setSpeed, onSetReencode: setReencode,
        onDeleteOverlay: deleteOverlay, onDuplicateOverlay: duplicateOverlay, onReorderOverlay: reorderOverlay,
        onImageFit: (id, fit) => updateImageClip(id, { fit }),
        onImageDuration: (id, d) => updateImageClip(id, { out: (store.doc.clips.find((c) => c.id === id)?.in || 0) + d }),
        onClipCrop: setClipCrop,
        onClipFitColor: setClipFitColor,
        onGlobalCrop: setGlobalCrop,
        onShowCropAll: () => { store.ui.selected = null; emit('ui'); },
        onExtractAudio: extractAudio,
      });
      syncToolbar();
      syncCropPreview();
    });
  }
  overlayEditor.render();
  if (kind === 'doc' || kind === 'media') autosave();
}

// ------------------------------------------------------------------------------------------------
// Wiring
// ------------------------------------------------------------------------------------------------

function setupIcons() {
  setIcon($('#btnExport'), 'upload', 'Export');
  setIcon($('#btnImport'), 'plus', 'Import');
  $('.drop-icon').innerHTML = icon('drop');
  setIcon($('#btnHome'), 'home');
  setIcon($('#btnPrevFrame'), 'prevFrame');
  setIcon($('#btnPlay'), 'play');
  setIcon($('#btnNextFrame'), 'nextFrame');
  setIcon($('#btnEnd'), 'end');
  setIcon($('#btnUndo'), 'undo');
  setIcon($('#btnRedo'), 'redo');
  setIcon($('#btnSplit'), 'split', 'Split');
  setIcon($('#btnDelete'), 'trash', 'Delete');
  setIcon($('#btnMute'), 'mute', 'Mute');
  setIcon($('#btnVolume'), 'volume', 'Volume');
  setIcon($('#btnSpeed'), 'speed', 'Speed');
  setIcon($('#btnSnap'), 'magnet');
  setIcon($('#btnZoomOut'), 'zoomOut');
  setIcon($('#btnZoomIn'), 'zoomIn');
  setIcon($('#btnFit'), 'fit');
  setIcon($('#btnToggleLib'), 'panelLeft');
  setIcon($('#btnToggleInsp'), 'panelRight');
  $('.overlay-head').innerHTML = `${icon('text')}<span>Text</span>`;
  $('.video-head').innerHTML = `${icon('film')}<span>Video</span>`;
  $('.audio-head').innerHTML = `${icon('audio')}<span>Audio</span>`;
  setupLibraryTabs();
}

function zoomToSlider(pps) {
  return Math.round((Math.log(pps / MIN_PPS) / Math.log(MAX_PPS / MIN_PPS)) * 1000);
}

function wire() {
  $('#btnImport').onclick = importDialog;
  $('#chkSelectAll').onchange = (e) => setAllPicked(e.target.checked);
  $('#chkMediaDetails').onchange = (e) => $('#mediaList').classList.toggle('thumbs-only', !e.target.checked);
  $('#btnRemoveSel').onclick = () => removeMediaIds(pickedMedia());
  $('#btnExport').onclick = () => { player.pause(); openExportDialog(); };
  $('#btnNew').onclick = newProject;
  $('#btnOpen').onclick = openProjectDialog;
  $('#btnSave').onclick = () => saveProject(false);
  $('#projectName').addEventListener('input', (e) => { store.doc.name = e.target.value || 'Untitled project'; autosave(); });

  $('#btnPlay').onclick = () => player.toggle();
  $('#btnPrevFrame').onclick = () => player.seek(Math.max(0, player.time - skipSeconds()));
  $('#btnNextFrame').onclick = () => player.seek(Math.min(player.duration, player.time + skipSeconds()));
  $('#skipSec').addEventListener('change', (e) => {
    let n = Math.round(Number(e.target.value));
    if (!Number.isFinite(n)) n = 5;
    n = clamp(n, 1, 20);
    e.target.value = String(n);
    commit((doc) => { doc.settings.skip = n; });
  });
  $('#btnHome').onclick = () => player.seek(0);
  $('#btnEnd').onclick = () => player.seek(player.duration);

  $('#btnUndo').onclick = () => undo();
  $('#btnRedo').onclick = () => redo();
  $('#btnSplit').onclick = split;
  $('#btnDelete').onclick = deleteSelected;
  $('#btnMute').onclick = () => toggleMute();
  $('#btnSnap').onclick = () => { store.doc.settings.snap = !store.doc.settings.snap; emit('ui'); autosave(); };
  const LIB_BASE = 300;
  const LIB_MIN = 220;
  const LIB_MAX = 460;
  let libSlide = LIB_BASE;
  const syncLibWidth = () => {
    const ws = $('#workspace');
    const w = ws.classList.contains('insp-collapsed') ? libSlide : LIB_BASE;
    ws.style.setProperty('--lib-w', `${w}px`);
  };
  const toggleSide = (btn, cls, openTitle, closedTitle) => {
    const ws = $('#workspace');
    ws.classList.toggle(cls);
    const open = !ws.classList.contains(cls);
    btn.classList.toggle('on', open);
    btn.title = open ? openTitle : closedTitle;
    syncLibWidth();
  };
  const grip = $('#libResize');
  if (grip) {
    grip.addEventListener('pointerdown', (e) => {
      const ws = $('#workspace');
      if (!ws.classList.contains('insp-collapsed') || ws.classList.contains('lib-collapsed')) return;
      e.preventDefault();
      const startX = e.clientX;
      const startW = libSlide;
      const max = Math.min(LIB_MAX, Math.round(ws.clientWidth * 0.42));
      grip.classList.add('drag');
      try { grip.setPointerCapture(e.pointerId); } catch { /* already captured */ }
      const move = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        libSlide = clamp(startW + (ev.clientX - startX), LIB_MIN, Math.max(LIB_MIN, max));
        ws.style.setProperty('--lib-w', `${libSlide}px`);
      };
      const up = (ev) => {
        if (ev && ev.pointerId !== e.pointerId) return;
        grip.classList.remove('drag');
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up);
        grip.removeEventListener('pointercancel', up);
        try { grip.releasePointerCapture(e.pointerId); } catch { /* already released */ }
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
      grip.addEventListener('pointercancel', up);
    });
  }
  $('#btnToggleLib').onclick = () => toggleSide($('#btnToggleLib'), 'lib-collapsed', 'Hide media panel', 'Show media panel');
  $('#btnToggleInsp').onclick = () => toggleSide($('#btnToggleInsp'), 'insp-collapsed', 'Hide details panel', 'Show details panel');
  $('#chkSmartCut').onchange = async (e) => {
    if (e.target.checked) {
      const ok = await modal({
        title: 'Enable frame-accurate cuts?',
        icon: 'warn',
        body: [
          h('div', {}, 'You can cut on any frame, down to a few milliseconds. The short stretch from that cut back to the previous keyframe is re-encoded. The rest of the video is copied unchanged.'),
          h('div', { class: 'reason' }, 'That short stretch is not lossless. The clip is marked SMART CUT.'),
        ],
        buttons: [{ label: 'Cancel', value: false }, { label: 'Enable', value: true, kind: 'primary' }],
        dismissValue: false,
      });
      if (!ok) { e.target.checked = false; return; }
    }
    store.doc.settings.smartCut = e.target.checked;
    emit('ui');
    autosave();
  };
  $('#chkCloseGap').onchange = (e) => {
    store.doc.settings.closeGap = e.target.checked;
    emit('ui');
    autosave();
  };

  const volPop = $('#volumePop');
  const speedPop = $('#speedPop');
  $('#btnVolume').onclick = (e) => { e.stopPropagation(); speedPop.classList.add('hidden'); volPop.classList.toggle('hidden'); };
  $('#btnSpeed').onclick = (e) => { e.stopPropagation(); volPop.classList.add('hidden'); renderSpeedPop(); speedPop.classList.toggle('hidden'); };
  volPop.addEventListener('pointerdown', (e) => e.stopPropagation());
  speedPop.addEventListener('pointerdown', (e) => e.stopPropagation());
  document.addEventListener('pointerdown', () => { volPop.classList.add('hidden'); speedPop.classList.add('hidden'); });
  $('#volumeRange').oninput = (e) => { $('#volumeVal').textContent = `${e.target.value}%`; };
  $('#volumeRange').onchange = (e) => setVolume(store.ui.selected, Number(e.target.value) / 100);

  const zr = $('#zoomRange');
  zr.oninput = () => {
    timeline.autoFit = false;
    timeline.setZoom(MIN_PPS * (MAX_PPS / MIN_PPS) ** (Number(zr.value) / 1000));
  };
  $('#btnZoomIn').onclick = () => timeline.zoomBy(1.5);
  $('#btnZoomOut').onclick = () => timeline.zoomBy(1 / 1.5);
  $('#btnFit').onclick = () => timeline.fit();

  // File drops anywhere import into the library (and never navigate the window).
  document.addEventListener('dragover', (e) => { e.preventDefault(); });
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    const files = [...(e.dataTransfer && e.dataTransfer.files) || []];
    if (files.length) importPaths(files.map((f) => api.pathForFile(f)).filter(Boolean));
  });
  const lib = $('#library');
  lib.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('Files')) lib.classList.add('dragover'); });
  lib.addEventListener('dragleave', (e) => { if (!lib.contains(e.relatedTarget)) lib.classList.remove('dragover'); });
  lib.addEventListener('drop', () => lib.classList.remove('dragover'));

  document.addEventListener('keydown', onKey);
}

function onKey(e) {
  const t = e.target;
  if (t && (t.isContentEditable || (t.tagName === 'INPUT' && t.type !== 'checkbox' && t.type !== 'range') || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
  const k = e.key;
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl) {
    const lk = k.toLowerCase();
    if (lk === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if (lk === 'y' || (lk === 'z' && e.shiftKey)) { e.preventDefault(); redo(); }
    else if (lk === 's') { e.preventDefault(); saveProject(e.shiftKey); }
    else if (lk === 'o') { e.preventDefault(); openProjectDialog(); }
    else if (lk === 'e') { e.preventDefault(); player.pause(); openExportDialog(); }
    else if (lk === 'i') { e.preventDefault(); importDialog(); }
    else if (lk === 'd') { e.preventDefault(); const o = selectedOverlay(); if (o) duplicateOverlay(o.id); }
    return;
  }
  const ov = selectedOverlay();
  if (ov && e.altKey && k.startsWith('Arrow')) {
    e.preventDefault();
    const step = e.shiftKey ? 10 : 1;
    nudgeOverlay(ov, k === 'ArrowLeft' ? -step : k === 'ArrowRight' ? step : 0, k === 'ArrowUp' ? -step : k === 'ArrowDown' ? step : 0);
    return;
  }
  if (k === ' ') { e.preventDefault(); player.toggle(); }
  else if (k === 't' || k === 'T') { e.preventDefault(); showTab('text'); addText('plain'); }
  else if (k === 'ArrowLeft') { e.preventDefault(); player.seek(Math.max(0, player.time - skipSeconds())); }
  else if (k === 'ArrowRight') { e.preventDefault(); player.seek(Math.min(player.duration, player.time + skipSeconds())); }
  else if (k === 'Home') { e.preventDefault(); player.seek(0); }
  else if (k === 'End') { e.preventDefault(); player.seek(player.duration); }
  else if (k === 's' || k === 'S') { e.preventDefault(); split(); }
  else if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); deleteSelected(); }
  else if (k === 'm' || k === 'M') { e.preventDefault(); toggleMute(); }
  else if (k === '+' || k === '=') { timeline.zoomBy(1.5); }
  else if (k === '-') { timeline.zoomBy(1 / 1.5); }
  else if (k === 'Escape') { store.ui.selected = null; emit('ui'); }
}

async function init() {
  setupIcons();
  try { store.info = await api.appInfo(); } catch { store.info = { encoders: [] }; }
  player = new VirtualPlayer($('#cropView'));
  bindCropBox();
  const select = (id) => { if (store.ui.selected !== id) { store.ui.selected = id; emit('ui'); } };
  overlayEditor = new OverlayEditor($('#cropView'), player, {
    onSelect: select,
    onEditText: (id) => { select(id); store.ui.focusText = true; emit('ui'); },
  });
  renderCatalogs({ onAddText: addText, onAddShape: addShape, onAddMask: addMask });
  timeline = new Timeline({
    onSeek: (t) => player.seek(t),
    onDropMedia: (id, idx, track) => addToTimeline(id, idx, track),
    onDropFiles: async (files, idx, track) => {
      const ids = await importPaths(files.map((f) => api.pathForFile(f)).filter(Boolean));
      for (const [k, id] of ids.entries()) await addToTimeline(id, idx + k, track);
    },
    onSelect: (id) => {
      select(id);
      // Selecting a text/graphic on the timeline brings the playhead onto it so it shows in the preview.
      const o = id && store.doc.overlays.find((x) => x.id === id);
      if (o && !player.playing && !isActive(o, player.time)) player.seek(o.start);
    },
    onZoom: (pps) => { $('#zoomRange').value = String(zoomToSlider(pps)); },
    onSetRange: (id) => setClipRange(id),
  });
  player.on('time', (t) => {
    store.ui.time = t;
    $('#tcNow').textContent = fmtTime(t);
    timeline.setTime(t);
    if (player.playing) timeline.followPlayhead();
    syncCropPreview();
  });
  player.on('state', (playing) => { setIcon($('#btnPlay'), playing ? 'pause' : 'play'); syncCropPreview(); });
  subscribe(onChange);
  wire();
  emit('doc');

  const params = new URLSearchParams(location.search);
  if (params.get('uitest')) {
    const { runUiSelftest } = await import('./selftest.js');
    runUiSelftest({ importPaths, player, addText, addShape, addMask, showTab }, params.get('uitest'), params.get('image'));
    return;
  }
  if (params.get('selftest')) {
    const { runPreviewSelftest } = await import('./selftest.js');
    runPreviewSelftest({ importPaths, player }, params.get('selftest'));
    return;
  }
  const saved = await api.loadAutosave();
  if (saved) {
    try {
      const o = JSON.parse(saved);
      if ((o.clips && o.clips.length) || (o.media && o.media.length)) {
        await loadProject(saved, null);
        toast('Restored your last session.', 'ok', 2500);
      }
    } catch { /* ignore corrupt autosave */ }
  }
}

init();
