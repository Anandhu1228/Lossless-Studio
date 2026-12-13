import { store } from './store.js';
import { $, h, fmtTime, icon } from './util.js';
import { compareFormats, codecLabel, fpsLabel } from '../../shared/compat.mjs';
import { MEDIA_MIME } from './timeline.js';

const items = new Map();
const picks = new Set();
let lastOpts = null;

/** The format new media is compared against: the timeline's, else the first imported clip's. */
export function libraryReference(exceptId) {
  if (store.doc.reference) return { fmt: store.doc.reference, name: 'the timeline' };
  for (const id of store.mediaOrder) {
    const m = store.media.get(id);
    if (id !== exceptId && m.status === 'ready' && m.kind !== 'image') return { fmt: m.fmt, name: m.name };
  }
  return null;
}

export function renderLibrary(opts) {
  if (opts) lastOpts = opts;
  const { onAdd, onRemove } = lastOpts || {};
  const list = $('#mediaList');
  if (!list) return;
  $('#libraryEmpty').classList.toggle('hidden', store.mediaOrder.length > 0);
  const seen = new Set();
  store.mediaOrder.forEach((id, i) => {
    const m = store.media.get(id);
    seen.add(id);
    const ref = libraryReference(id);
    const reasons = m.status === 'ready' && ref && m.kind !== 'image' ? compareFormats(m.fmt, ref.fmt) : [];
    const key = JSON.stringify([m.status, m.error, !!m.kf, m.thumbs.length, reasons, i, ref && ref.name, picks.has(id)]);
    let it = items.get(id);
    if (it && it.key === key) return;
    const el = buildItem(m, reasons, ref, { onAdd, onRemove });
    if (it) it.el.replaceWith(el); else list.append(el);
    items.set(id, { el, key });
  });
  for (const [id, it] of items) if (!seen.has(id)) { it.el.remove(); items.delete(id); picks.delete(id); }
  // keep DOM order in sync
  store.mediaOrder.forEach((id) => list.append(items.get(id).el));
  const all = $('#chkSelectAll');
  const rm = $('#btnRemoveSel');
  if (all) {
    all.checked = store.mediaOrder.length > 0 && store.mediaOrder.every((id) => picks.has(id));
    all.indeterminate = !all.checked && store.mediaOrder.some((id) => picks.has(id));
  }
  if (rm) rm.disabled = ![...picks].some((id) => store.media.has(id));
}

export function pickedMedia() {
  return [...picks].filter((id) => store.media.has(id));
}

function togglePick(id, on) {
  if (on) picks.add(id); else picks.delete(id);
  renderLibrary();
}

export function setAllPicked(on) {
  picks.clear();
  if (on) store.mediaOrder.forEach((id) => picks.add(id));
  renderLibrary();
}

function pickBox(id) {
  return h('label', {
    class: 'pick',
    title: 'Select',
    onpointerdown: (e) => e.stopPropagation(),
    onclick: (e) => e.stopPropagation(),
    ondblclick: (e) => e.stopPropagation(),
  }, h('input', {
    type: 'checkbox',
    checked: picks.has(id),
    onchange: (e) => togglePick(id, e.target.checked),
  }));
}

function buildImageItem(m, { onAdd, onRemove }) {
  const v = m.probe && m.probe.video;
  const thumb = h('div', { class: 'thumb image', title: m.name, style: m.url ? { backgroundImage: `url("${m.url}")` } : {} },
    pickBox(m.id),
    h('span', { class: 'dur' }, 'IMAGE'),
    h('span', { class: 'fname' }, m.name),
    h('button', { class: 'add', title: 'Add to the end of the timeline', html: icon('plus'), onclick: (e) => { e.stopPropagation(); onAdd(m.id); } }));
  const meta = h('div', { class: 'meta' }, h('div', { class: 'name', title: m.path }, m.name));
  if (m.status === 'probing') meta.append(h('div', { class: 'status' }, 'Reading file…'));
  if (m.status === 'error') meta.append(h('div', { class: 'errline' }, m.error || 'Cannot read file'));
  if (v) {
    meta.append(h('div', { class: 'specs' }, `Image · ${v.width}×${v.height} · ${String(v.codec).toUpperCase()}`));
    meta.append(h('div', { class: 'specs', title: 'The image becomes a short video segment encoded in the project format. Only that segment is encoded; the videos around it stay stream-copied.' },
      'Added as a 5 s still (only it is encoded)'));
  }
  return h('div', {
    class: `media-item${m.status === 'error' ? ' error' : ''}`,
    draggable: m.status === 'ready' ? 'true' : 'false',
    title: m.path,
    ondragstart: (e) => {
      if (e.target.closest('.pick')) { e.preventDefault(); return; }
      e.dataTransfer.setData(MEDIA_MIME, m.id); e.dataTransfer.setData('text/plain', m.id); e.dataTransfer.effectAllowed = 'copy';
    },
    ondblclick: () => onAdd(m.id),
  }, thumb, meta, h('button', { class: 'remove', title: 'Remove from library', onclick: (e) => { e.stopPropagation(); onRemove(m.id); } }, '×'));
}

function buildItem(m, reasons, ref, { onAdd, onRemove }) {
  if (m.kind === 'image') return buildImageItem(m, { onAdd, onRemove });
  const p = m.probe;
  const thumb = h('div', { class: 'thumb', title: m.name, style: m.thumbs.length ? { backgroundImage: `url("${m.thumbs[Math.min(2, m.thumbs.length - 1)].url}")` } : {} },
    pickBox(m.id),
    p ? h('span', { class: 'dur' }, fmtTime(p.duration, { ms: false })) : null,
    h('span', { class: 'fname' }, m.name),
    h('button', { class: 'add', title: 'Add to the end of the timeline', html: icon('plus'), onclick: (e) => { e.stopPropagation(); onAdd(m.id); } }));
  const meta = h('div', { class: 'meta' }, h('div', { class: 'name', title: m.path }, m.name));
  if (m.status === 'probing') meta.append(h('div', { class: 'status' }, 'Reading file…'));
  if (m.status === 'error') meta.append(h('div', { class: 'errline' }, m.error || 'Cannot read file'));
  if (p) {
    const v = p.video;
    meta.append(h('div', { class: 'specs' }, `${v.width}×${v.height} · ${fpsLabel(v.fps)} fps · ${v.pixFmt}`));
    const a = p.audio.length ? p.audio.map((x) => `${codecLabel(x.codec)} ${Math.round(x.sampleRate / 100) / 10} kHz`).join(' + ') : 'no audio';
    meta.append(h('div', { class: 'specs', title: `${v.codecLong}` }, `${codecLabel(v.codec)} ${v.profile} · ${a}`));
    if (!m.kf && m.status === 'ready') meta.append(h('div', { class: 'status' }, 'Analyzing keyframes…'));
    else if (m.kf && m.kf.times.length > 1) {
      const gop = (m.kf.times[m.kf.times.length - 1] - m.kf.times[0]) / (m.kf.times.length - 1);
      meta.append(h('div', { class: 'specs' }, `Keyframe every ~${gop.toFixed(2)} s`));
    }
    if (v.vfr) meta.append(h('div', { class: 'warnline' }, '⚠ Variable frame rate — cuts are approximate'));
    if (reasons.length) {
      meta.append(h('div', { class: 'warnline', title: `Compared with ${ref.name}` },
        `⚠ Cannot be joined losslessly with ${ref.name === 'the timeline' ? 'the timeline' : `"${ref.name}"`}. Reason: ${reasons.join(', ')}`));
    }
  }
  const el = h('div', {
    class: `media-item${reasons.length ? ' incompatible' : ''}${m.status === 'error' ? ' error' : ''}`,
    draggable: m.status === 'ready' ? 'true' : 'false',
    title: m.path,
    ondragstart: (e) => {
      if (e.target.closest('.pick')) { e.preventDefault(); return; }
      e.dataTransfer.setData(MEDIA_MIME, m.id);
      e.dataTransfer.setData('text/plain', m.id);
      e.dataTransfer.effectAllowed = 'copy';
    },
    ondblclick: () => onAdd(m.id),
  }, thumb, meta, h('button', { class: 'remove', title: 'Remove from library', onclick: (e) => { e.stopPropagation(); onRemove(m.id); } }, '×'));
  return el;
}
