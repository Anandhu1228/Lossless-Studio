import {
  store, layout, clipStatus, isKeyframe, isSourceEnd, projectSummary, totalDuration, selectedOverlay, overlayCost,
  beginGesture, liveUpdate, endGesture, commit, isImageClip, projectFrameDur, frameSize, clipCropInfo, globalCropInfo,
} from './store.js';
import { $, h, fmtTime, fmtPrecise, icon, clamp } from './util.js';
import { codecLabel, fpsLabel } from '../../shared/compat.mjs';
import { evenPx } from '../../shared/crop.mjs';
import { FONTS, SWATCHES, TEXT_PRESETS, overlayLabel, overlayBox } from './overlays.js';

function kv(rows) {
  return h('div', { class: 'kv' }, rows.flatMap(([k, v]) => [h('div', { class: 'k' }, k), h('div', { class: 'v' }, v)]));
}

function mode(kind, text) {
  return h('div', { class: `mode ${kind}` }, h('span', { class: 'dot' }), h('span', {}, text));
}

const card = (title, ...children) => h('div', { class: 'card' }, h('h3', {}, title), ...children);

export function renderInspector(actions) {
  const root = $('#inspector');
  const sel = store.ui.selected || '';
  const scroll = root.scrollTop;
  // Don't rebuild under the user's cursor while they type or drag a slider; the value is already live.
  const ae = document.activeElement;
  if (root.dataset.sel === sel && ae && root.contains(ae) && ae.matches('textarea, input:not([type=checkbox])') && !store.ui.focusText) return;
  root.dataset.sel = sel;
  const o = selectedOverlay();
  const l = o ? null : layout().find((x) => x.clip.id === store.ui.selected);
  root.replaceChildren(...(o ? overlayView(o, actions) : l ? (isImageClip(l.clip) ? imageView(l, actions) : clipView(l, actions)) : projectView(actions)));
  root.scrollTop = scroll;
  if (store.ui.focusText) {
    store.ui.focusText = false;
    const ta = root.querySelector('textarea');
    if (ta) { ta.focus(); ta.select(); }
  }
}

// ------------------------------------------------------------------------------------------------
// Overlay editing helpers (live while dragging / typing, one undo step per change)
// ------------------------------------------------------------------------------------------------

let liveOn = false;
const apply = (id, patch) => (doc) => {
  const o = doc.overlays.find((x) => x.id === id);
  if (o) Object.assign(o, typeof patch === 'function' ? patch(o) : patch);
};
function live(id, patch) {
  if (!liveOn) { beginGesture(); liveOn = true; }
  liveUpdate(apply(id, patch));
}
function done() { if (liveOn) { liveOn = false; endGesture(); } }
function set(id, patch) { done(); commit(apply(id, patch)); }

function slider(label, { min, max, step, value, fmt = (v) => String(v), onLive }) {
  const val = h('span', { class: 'val' }, fmt(value));
  return h('div', { class: 'slider-row' }, h('span', {}, label), h('input', {
    type: 'range', min: String(min), max: String(max), step: String(step), value: String(value),
    oninput: (e) => { const v = Number(e.target.value); val.textContent = fmt(v); onLive(v); },
    onchange: done,
  }), val);
}

function colorRow(value, onPick, { live: liveFn } = {}) {
  const lc = String(value || '').toLowerCase();
  return h('div', { class: 'swatches' },
    ...SWATCHES.map((c) => h('button', { class: `swatch${c === lc ? ' on' : ''}`, style: { background: c }, title: c, onclick: () => onPick(c) })),
    h('input', {
      type: 'color', class: 'swatch-pick', value: /^#[0-9a-f]{6}$/i.test(value || '') ? value : '#ffffff', title: 'Custom colour',
      oninput: (e) => (liveFn ? liveFn(e.target.value) : null),
      onchange: (e) => onPick(e.target.value),
    }));
}

function toggle(label, on, onClick, title) {
  return h('button', { class: `tbtn${on ? ' on' : ''}`, title: title || '', onclick: onClick, html: label.startsWith('<') ? label : null }, label.startsWith('<') ? null : label);
}

function positionGrid(o) {
  const H = (store.doc.reference && store.doc.reference.height) || 1080;
  const W = (store.doc.reference && store.doc.reference.width) || 1920;
  const m = 0.05;
  const place = (col, row) => {
    const b = overlayBox(o, W, H);
    const bw = b.w / W;
    const bh = b.h / H;
    const nx = [m, (1 - bw) / 2, 1 - m - bw][col];
    const ny = [m, (1 - bh) / 2, 1 - m - bh][row];
    // overlayBox may be flipped for shapes drawn right-to-left; shift by the delta instead of assigning.
    set(o.id, (x) => ({ x: x.x + (nx - b.x / W), y: x.y + (ny - b.y / H) }));
  };
  const grid = h('div', { class: 'pos-grid' });
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) grid.append(h('button', { title: `${['Top', 'Middle', 'Bottom'][r]} ${['left', 'centre', 'right'][c]}`, onclick: () => place(c, r) }));
  return h('div', { class: 'row' }, h('label', {}, 'Snap to position'), grid);
}

function timingCard(o) {
  const fd = projectFrameDur();
  const q = (v) => Math.round(v / fd) * fd;
  const num = (value, onSet) => h('input', {
    type: 'number', class: 'insp-num', step: '0.1', min: '0', value: value.toFixed(2),
    onchange: (e) => { const v = Number(e.target.value); if (Number.isFinite(v)) onSet(v); },
  });
  return card('Timing',
    h('div', { class: 'row' }, h('label', {}, 'Start (s)'), num(o.start, (v) => set(o.id, (x) => { const s = q(Math.max(0, v)); return { start: s, end: s + (x.end - x.start) }; }))),
    h('div', { class: 'row' }, h('label', {}, 'Duration (s)'), num(o.end - o.start, (v) => set(o.id, (x) => ({ end: x.start + Math.max(fd, q(v)) })))),
    h('div', { class: 'pop-note' }, `${fmtPrecise(o.start)} – ${fmtPrecise(o.end)}. Drag the item or its edges on the timeline to change it.`));
}

function exportCard(o) {
  const cost = overlayCost(o);
  const c = card('Export');
  if (!cost.ranges.length) {
    c.append(mode('bad', 'Not over any video — it will not appear in the export.'));
  } else if (cost.seconds > 0) {
    c.append(h('div', { class: 'row' }, h('span', { class: 'badge warn' }, 'RE-ENCODE'), h('span', { class: 'cost' }, `${cost.seconds.toFixed(2)} s of video`)));
    c.append(h('div', { class: 'cost' }, ...cost.ranges.filter((r) => !r.already).map((r) => h('div', { class: 'r' }, `${fmtPrecise(r.start)} – ${fmtPrecise(r.end)}`))));
    c.append(h('div', { class: 'pop-note' }, 'Burned into the picture, so the frames under it are re-encoded (CRF 14) — but only from the keyframe before it to the keyframe after it. The rest of the video and all audio stay stream-copied (bit-identical).'));
  } else {
    c.append(mode('info', 'On a part that is re-encoded anyway (speed, image or format match) — no extra quality cost.'));
  }
  return c;
}

function actionsCard(o, actions) {
  const i = store.doc.overlays.findIndex((x) => x.id === o.id);
  return h('div', { class: 'row', style: { flexWrap: 'wrap' } },
    h('button', { class: 'btn small', onclick: () => actions.onDuplicateOverlay(o.id), title: 'Duplicate (Ctrl+D)' }, h('span', { html: icon('copy') }), 'Duplicate'),
    h('button', { class: 'btn small', disabled: i >= store.doc.overlays.length - 1, onclick: () => actions.onReorderOverlay(o.id, 1), title: 'Bring forward (drawn on top)' }, h('span', { html: icon('up') })),
    h('button', { class: 'btn small', disabled: i <= 0, onclick: () => actions.onReorderOverlay(o.id, -1), title: 'Send backward' }, h('span', { html: icon('down') })),
    h('div', { class: 'spacer' }),
    h('button', { class: 'btn small danger', onclick: () => actions.onDeleteOverlay(o.id), title: 'Delete (Del)' }, h('span', { html: icon('trash') }), 'Delete'));
}

function overlayView(o, actions) {
  const kindName = o.kind === 'text' ? 'Text' : o.kind === 'mask' ? (o.mask === 'pixelate' ? 'Pixelate mask' : 'Blur mask') : 'Shape';
  const head = h('div', {}, h('h3', { class: 'insp-title' }, overlayLabel(o)), h('div', { class: 'insp-sub' }, `${kindName} · ${fmtTime(o.start)} – ${fmtTime(o.end)}`));
  const body = o.kind === 'text' ? textCards(o) : o.kind === 'mask' ? maskCards(o) : shapeCards(o);
  const line = o.kind === 'shape' && (o.shape === 'line' || o.shape === 'arrow');
  return [head, ...body, card('Position', line ? h('div', { class: 'pop-note' }, 'Drag the end points on the preview. Hold Shift for 45° steps.') : positionGrid(o),
    h('div', { class: 'pop-note' }, 'Drag on the preview to move; use the handles to resize. Edges snap to the centre and borders.')),
  timingCard(o), exportCard(o), actionsCard(o, actions)];
}

function textCards(o) {
  const H = (store.doc.reference && store.doc.reference.height) || 1080;
  const ta = h('textarea', {
    class: 'insp-text', spellcheck: 'false', rows: '3',
    oninput: (e) => live(o.id, { text: e.target.value }),
    onblur: done,
  });
  ta.value = o.text;
  const keep = ['text', 'x', 'y', 'w', 'id', 'start', 'end', 'kind'];
  const presets = h('div', { class: 'preset-row' }, TEXT_PRESETS.map((p) => h('button', {
    title: `Apply the "${p.name}" style`,
    onclick: () => set(o.id, () => {
      const props = { ...p.props };
      for (const k of keep) delete props[k];
      return { bg: null, strokeW: 0, shadow: false, spacing: 0, italic: false, underline: false, lineHeight: 1.15, color: '#ffffff', ...props, preset: p.id };
    }),
  }, p.name)));

  const font = h('select', { class: 'insp-select', onchange: (e) => set(o.id, { font: e.target.value }) },
    ...FONTS.map((f) => h('option', { value: f, selected: f === o.font, style: { fontFamily: `"${f}"` } }, f)));
  const style = h('div', { class: 'tbtn-group' },
    toggle('B', o.bold, () => set(o.id, { bold: !o.bold }), 'Bold'),
    toggle('I', o.italic, () => set(o.id, { italic: !o.italic }), 'Italic'),
    toggle('U', o.underline, () => set(o.id, { underline: !o.underline }), 'Underline'));
  style.children[0].style.fontWeight = '700';
  style.children[1].style.fontStyle = 'italic';
  style.children[2].style.textDecoration = 'underline';
  const align = h('div', { class: 'tbtn-group' }, ...['left', 'center', 'right'].map((a) => toggle(icon(`align${a[0].toUpperCase()}${a.slice(1)}`), o.align === a, () => set(o.id, { align: a }), `Align ${a}`)));

  return [
    card('Text', ta, h('div', { class: 'pop-note' }, 'Press Enter for a new line. Long lines wrap inside the box — drag its side handles to change the width.')),
    card('Style presets', presets),
    card('Font',
      h('div', { class: 'row' }, font),
      h('div', { class: 'row' }, style, h('div', { class: 'spacer' }), align),
      slider('Size', { min: 8, max: 400, step: 1, value: Math.round(o.size * H), fmt: (v) => `${v}px`, onLive: (v) => live(o.id, { size: v / H }) }),
      slider('Spacing', { min: -0.05, max: 0.5, step: 0.01, value: o.spacing || 0, fmt: (v) => v.toFixed(2), onLive: (v) => live(o.id, { spacing: v }) }),
      slider('Line height', { min: 0.8, max: 2.5, step: 0.05, value: o.lineHeight || 1.15, fmt: (v) => v.toFixed(2), onLive: (v) => live(o.id, { lineHeight: v }) })),
    card('Colour',
      colorRow(o.color, (c) => set(o.id, { color: c }), { live: (c) => live(o.id, { color: c }) }),
      slider('Opacity', { min: 0, max: 100, step: 1, value: Math.round((o.opacity ?? 1) * 100), fmt: (v) => `${v}%`, onLive: (v) => live(o.id, { opacity: v / 100 }) })),
    card('Background',
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!o.bg, onchange: (e) => set(o.id, { bg: e.target.checked ? (o.lastBg || '#000000') : null, lastBg: o.bg || o.lastBg }) }), 'Box behind the text'),
      ...(o.bg ? [
        colorRow(o.bg, (c) => set(o.id, { bg: c }), { live: (c) => live(o.id, { bg: c }) }),
        slider('Opacity', { min: 0, max: 100, step: 1, value: Math.round((o.bgOpacity ?? 1) * 100), fmt: (v) => `${v}%`, onLive: (v) => live(o.id, { bgOpacity: v / 100 }) }),
        slider('Corners', { min: 0, max: 1, step: 0.05, value: o.radius || 0, fmt: (v) => v.toFixed(2), onLive: (v) => live(o.id, { radius: v }) }),
      ] : [])),
    card('Outline & shadow',
      slider('Outline', { min: 0, max: 0.3, step: 0.01, value: o.strokeW || 0, fmt: (v) => (v ? v.toFixed(2) : 'off'), onLive: (v) => live(o.id, { strokeW: v }) }),
      ...(o.strokeW > 0 ? [colorRow(o.stroke, (c) => set(o.id, { stroke: c }), { live: (c) => live(o.id, { stroke: c }) })] : []),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!o.shadow, onchange: (e) => set(o.id, { shadow: e.target.checked }) }), 'Shadow / glow'),
      ...(o.shadow ? [
        colorRow(o.shadowColor, (c) => set(o.id, { shadowColor: c }), { live: (c) => live(o.id, { shadowColor: c }) }),
        slider('Softness', { min: 0, max: 1, step: 0.01, value: o.shadowBlur ?? 0.15, fmt: (v) => v.toFixed(2), onLive: (v) => live(o.id, { shadowBlur: v }) }),
      ] : [])),
  ];
}

function shapeCards(o) {
  const H = (store.doc.reference && store.doc.reference.height) || 1080;
  const line = o.shape === 'line' || o.shape === 'arrow';
  const types = [['rect', 'Rectangle'], ['ellipse', 'Ellipse'], ['line', 'Line'], ['arrow', 'Arrow']];
  const setType = (t) => set(o.id, (x) => {
    const wasLine = x.shape === 'line' || x.shape === 'arrow';
    const toLine = t === 'line' || t === 'arrow';
    if (wasLine === toLine) return { shape: t };
    if (toLine) return { shape: t, strokeW: x.strokeW || 0.006, h: x.h * 0.5 };
    return { shape: t, x: Math.min(x.x, x.x + x.w), y: Math.min(x.y, x.y + x.h), w: Math.max(0.05, Math.abs(x.w)), h: Math.max(0.05, Math.abs(x.h)) };
  });
  const out = [card('Shape', h('div', { class: 'seg' }, types.map(([t, n]) => h('button', { class: o.shape === t ? 'on' : '', onclick: () => setType(t) }, n))))];
  out.push(card(line ? 'Line' : 'Outline',
    colorRow(o.stroke, (c) => set(o.id, { stroke: c }), { live: (c) => live(o.id, { stroke: c }) }),
    slider('Width', { min: line ? 1 : 0, max: 60, step: 1, value: Math.round((o.strokeW || 0) * H), fmt: (v) => (v ? `${v}px` : 'off'), onLive: (v) => live(o.id, { strokeW: v / H }) })));
  if (!line) {
    out.push(card('Fill',
      colorRow(o.fill, (c) => set(o.id, { fill: c, fillOpacity: o.fillOpacity > 0 ? o.fillOpacity : 1 }), { live: (c) => live(o.id, { fill: c }) }),
      slider('Fill', { min: 0, max: 100, step: 1, value: Math.round((o.fillOpacity || 0) * 100), fmt: (v) => (v ? `${v}%` : 'none'), onLive: (v) => live(o.id, { fillOpacity: v / 100 }) }),
      ...(o.shape === 'rect' ? [slider('Corners', { min: 0, max: 200, step: 1, value: Math.round((o.radius || 0) * H), fmt: (v) => `${v}px`, onLive: (v) => live(o.id, { radius: v / H }) })] : [])));
  }
  out.push(card('Appearance', slider('Opacity', { min: 0, max: 100, step: 1, value: Math.round((o.opacity ?? 1) * 100), fmt: (v) => `${v}%`, onLive: (v) => live(o.id, { opacity: v / 100 }) })));
  return out;
}

function maskCards(o) {
  const H = (store.doc.reference && store.doc.reference.height) || 1080;
  return [card('Effect',
    h('div', { class: 'seg' }, [['blur', 'Blur'], ['pixelate', 'Pixelate']].map(([t, n]) => h('button', { class: o.mask === t ? 'on' : '', onclick: () => set(o.id, { mask: t }) }, n))),
    h('div', { class: 'seg' }, [['rect', 'Rectangle'], ['ellipse', 'Ellipse']].map(([t, n]) => h('button', { class: o.shape === t ? 'on' : '', onclick: () => set(o.id, { shape: t }) }, n))),
    slider(o.mask === 'pixelate' ? 'Block size' : 'Strength', {
      min: 2, max: 120, step: 1, value: Math.round(o.strength * H), fmt: (v) => `${v}px`, onLive: (v) => live(o.id, { strength: v / H }),
    }),
    h('div', { class: 'pop-note' }, 'Hides faces, plates or text. The preview approximates the effect; the export uses ffmpeg\'s gaussian blur / pixelation over exactly this shape.'))];
}

// ------------------------------------------------------------------------------------------------
// Clips
// ------------------------------------------------------------------------------------------------

function imageView(l, actions) {
  const c = l.clip;
  const m = l.media;
  const st = clipStatus(c, m);
  const ref = store.doc.reference;
  const fd = projectFrameDur();
  const out = [h('div', {}, h('h3', { class: 'insp-title' }, m ? m.name : 'Missing image'), h('div', { class: 'insp-sub' }, `Image · clip ${l.index + 1} of ${store.doc.clips.length}`))];
  out.push(card('Image',
    kv([['Starts at', fmtTime(l.start)], ['Size', m && m.probe ? `${m.probe.video.width}×${m.probe.video.height}` : '—']]),
    h('div', { class: 'row' }, h('label', {}, 'Duration (s)'), h('input', {
      type: 'number', class: 'insp-num', min: '0.1', step: '0.5', value: (c.out - c.in).toFixed(2),
      onchange: (e) => { const v = Number(e.target.value); if (Number.isFinite(v) && v > 0) actions.onImageDuration(c.id, clamp(Math.round(v / fd) * fd, fd, 3600)); },
    })),
    h('div', { class: 'row' }, h('label', {}, 'Fit'), h('div', { class: 'seg' },
      h('button', { class: (c.fit || 'contain') === 'contain' ? 'on' : '', onclick: () => actions.onImageFit(c.id, 'contain'), title: 'Whole image visible, black bars if the shape differs' }, 'Fit'),
      h('button', { class: c.fit === 'cover' ? 'on' : '', onclick: () => actions.onImageFit(c.id, 'cover'), title: 'Fill the frame, cropping the edges' }, 'Fill'))),
    h('div', { class: 'pop-note' }, 'Drag either edge of the clip on the timeline to change how long it shows.')));
  const exp = card('Export');
  if (st.blocked) exp.append(mode('bad', st.notes[0]));
  else {
    exp.append(h('div', { class: 'row' }, h('span', { class: 'badge warn' }, 'ENCODED'), h('span', { class: 'cost' }, `${(c.out - c.in).toFixed(2)} s segment`)));
    exp.append(mode('warn', `Video: the image is encoded as ${ref.width}×${ref.height} @ ${fpsLabel(ref.fps)} fps ${codecLabel(ref.vcodec)} (CRF 14) — only this segment.`));
    exp.append(mode('info', 'Audio: silence, encoded to match the project audio.'));
    exp.append(mode('ok', 'The videos before and after it stay stream-copied.'));
  }
  out.push(exp);
  return out;
}

function pxInput(value, edge, onCommit) {
  return h('input', {
    type: 'number', class: 'insp-num', min: '0', step: '2', value: String(value || 0),
    'data-edge': edge,
    onchange: (e) => onCommit(evenPx(e.target.value)),
  });
}

function cropFields(crop, onChange) {
  const c = crop || { top: 0, bottom: 0, left: 0, right: 0 };
  const field = (k, label) => h('label', { class: 'crop-field' },
    h('span', {}, label), pxInput(c[k], k, (v) => onChange({ [k]: v })));
  return h('div', { class: 'crop-fields' }, field('top', 'Top'), field('bottom', 'Bottom'), field('left', 'Left'), field('right', 'Right'));
}

function clipCropCard(l, actions) {
  const c = l.clip;
  const src = l.media && l.media.probe && l.media.probe.video;
  const mode = (c.crop && c.crop.mode) || 'none';
  const info = clipCropInfo(c, l.media);
  const setMode = (m) => {
    if (m === 'none') { actions.onClipCrop(c.id, null); return; }
    actions.onClipCrop(c.id, { mode: m });
  };
  const setEdge = (patch) => actions.onClipCrop(c.id, patch);
  const modes = [['none', 'None'], ['remove', 'Remove'], ['fit', 'Fit'], ['fill', 'Fill']];
  const body = [h('div', { class: 'seg' }, modes.map(([id, name]) => h('button', {
    class: mode === id ? 'on' : '', title: id === 'remove' ? 'Cut the edges off. Lossless. Turns Crop all off.' : id === 'fit' ? 'Cut the edges, keep the picture 1:1, fill the border with a colour. Re-encodes this clip.' : id === 'fill' ? 'Cut the edges and scale the rest to fill the frame. Re-encodes this clip.' : 'No crop on this clip',
    onclick: () => setMode(id),
  }, name)))];
  if (mode !== 'none') {
    body.push(cropFields(c.crop, setEdge));
    const px = mode === 'remove'
      ? `Drag the box on the preview, or type even pixels of the exported frame (${frameSize().width}×${frameSize().height}).`
      : (src ? `Drag the box, or type even pixels of this video (${src.width}×${src.height}).` : 'Even numbers only.');
    body.push(h('div', { class: 'pop-note' }, px));
  }
  if (info && info.mode === 'remove') {
    body.push(h('div', { class: 'row' }, h('span', { class: 'badge ok' }, 'LOSSLESS'), h('span', { class: 'cost' }, `${info.width}×${info.height}`)));
    body.push(h('div', { class: 'pop-note' }, 'Edges are cut off. The kept picture is not scaled, padded, or changed. Every video clip needs this same crop, or the export stays blocked. Crop all stays off.'));
  } else if (info && info.mode === 'fit') {
    body.push(h('div', { class: 'row' }, h('span', { class: 'badge warn' }, 'RE-ENCODE'), h('span', { class: 'cost' }, 'this clip only')));
    body.push(h('div', { class: 'row' }, h('label', {}, 'Border colour'), h('div', { class: 'swatches' },
      ...SWATCHES.map((col) => h('button', {
        class: `swatch${col === info.color ? ' on' : ''}`, style: { background: col }, title: col,
        onclick: () => actions.onClipCrop(c.id, { ...c.crop, color: col }),
      })),
      h('input', {
        type: 'color', class: 'swatch-pick', value: info.color, title: 'Custom colour',
        onchange: (e) => actions.onClipCrop(c.id, { ...c.crop, color: e.target.value }),
      }))));
    body.push(h('div', { class: 'pop-note' }, 'Kept picture stays 1:1 and centred. Only this clip is re-encoded. Crop all stays off.'));
  } else if (info && info.mode === 'fill') {
    body.push(h('div', { class: 'row' }, h('span', { class: 'badge warn' }, 'RE-ENCODE'), h('span', { class: 'cost' }, 'this clip only')));
    body.push(h('div', { class: 'pop-note' }, 'The box is scaled up to fill the frame. Only this clip is re-encoded. Crop all stays off.'));
  }
  const gFit = globalCropInfo();
  const cropAllFit = gFit && gFit.mode === 'fit';
  if (!info && (cropAllFit || mode === 'fit')) {
    const fromAll = !!cropAllFit;
    const picked = fromAll ? (c.fitColor || gFit.color) : ((c.crop && c.crop.color) || '#000000');
    const color = /^#[0-9a-fA-F]{6}$/.test(picked || '') ? picked.toLowerCase() : '#000000';
    const pick = (col) => (fromAll
      ? actions.onClipFitColor(c.id, col)
      : actions.onClipCrop(c.id, { ...(c.crop || {}), color: col }));
    body.push(h('div', { class: 'row' }, h('label', {}, 'Border colour'), h('div', { class: 'swatches' },
      ...SWATCHES.map((col) => h('button', {
        class: `swatch${col === color ? ' on' : ''}`, style: { background: col }, title: col,
        onclick: () => pick(col),
      })),
      h('input', {
        type: 'color', class: 'swatch-pick', value: color, title: 'Custom colour',
        onchange: (e) => pick(e.target.value),
      }))));
    if (fromAll) body.push(h('div', { class: 'pop-note' }, 'This clip keeps the Crop all fit. Only its border colour changes.'));
  }
  const codec = l.media && l.media.probe && l.media.probe.audio[0] && l.media.probe.audio[0].codec;
  body.push(h('button', {
    class: 'btn small',
    disabled: !codec,
    title: codec ? 'Save this clip\'s audio as its own file. The video is not changed and its audio stays.' : 'This clip has no audio',
    onclick: () => actions.onExtractAudio(c.id),
  }, h('span', { html: icon('audio') }), 'Extract audio'));
  return card('Crop', ...body);
}

function projectCropCard(actions) {
  const { width, height } = frameSize();
  const saved = store.doc.settings.crop || { top: 0, bottom: 0, left: 0, right: 0, color: '#000000' };
  const ref = store.doc.reference;
  const codec = ref && ref.audio[0] && ref.audio[0].codec;
  const mode = saved.mode || ((saved.top || saved.bottom || saved.left || saved.right) ? 'remove' : 'none');
  const info = globalCropInfo();
  const setMode = (m) => {
    if (m === 'none') { actions.onGlobalCrop(null); return; }
    actions.onGlobalCrop({ mode: m });
  };
  const setEdge = (patch) => actions.onGlobalCrop(patch);
  const modes = [['none', 'None'], ['remove', 'Remove'], ['fit', 'Fit'], ['fill', 'Fill']];
  const clipOwnsCrop = store.doc.clips.some((c) => !isImageClip(c) && c.crop && c.crop.mode);
  const body = [
    clipOwnsCrop ? h('div', { class: 'pop-note' }, 'A clip with its own crop keeps that crop. Every other clip uses Crop all, and shows it while that clip plays.') : null,
    h('div', { class: 'seg' }, modes.map(([id, name]) => h('button', {
    class: mode === id ? 'on' : '',
    title: id === 'remove' ? 'Cut the edges off every clip. Same lossless crop as one clip.' : id === 'fit' ? 'Cut the edges on every clip, keep the picture 1:1, fill the border with a colour. Same re-encode as one clip.' : id === 'fill' ? 'Cut the edges on every clip and scale the rest to fill the frame. Same re-encode as one clip.' : 'No crop on the whole timeline',
    onclick: () => setMode(id),
  }, name)))];
  if (mode !== 'none') {
    body.push(cropFields(saved, setEdge));
    body.push(h('div', { class: 'pop-note' }, `Drag the box on the preview, or type even pixels of the project frame (${width}×${height}). This is applied to every clip that does not have its own crop.`));
  }
  const who = clipOwnsCrop ? 'other clips' : 'every clip';
  if (info && info.mode === 'remove') {
    body.push(h('div', { class: 'row' }, h('span', { class: 'badge ok' }, 'LOSSLESS'), h('span', { class: 'cost' }, `Output ${info.width}×${info.height}`)));
    body.push(h('div', { class: 'pop-note' }, 'Edges are cut off. The kept picture is not scaled, padded, or changed. Frame rate stays.'));
  } else if (info && info.mode === 'fit') {
    body.push(h('div', { class: 'row' }, h('span', { class: 'badge warn' }, 'RE-ENCODE'), h('span', { class: 'cost' }, who)));
    body.push(h('div', { class: 'row' }, h('label', {}, 'Border colour'), h('div', { class: 'swatches' },
      ...SWATCHES.map((col) => h('button', {
        class: `swatch${col === info.color ? ' on' : ''}`, style: { background: col }, title: col,
        onclick: () => actions.onGlobalCrop({ color: col }),
      })),
      h('input', {
        type: 'color', class: 'swatch-pick', value: info.color, title: 'Custom colour',
        onchange: (e) => actions.onGlobalCrop({ color: e.target.value }),
      }))));
    body.push(h('div', { class: 'pop-note' }, 'Kept picture stays 1:1 and centred. Clips without their own crop are re-encoded the same way as a single Fit crop. Frame size and frame rate stay.'));
  } else if (info && info.mode === 'fill') {
    body.push(h('div', { class: 'row' }, h('span', { class: 'badge warn' }, 'RE-ENCODE'), h('span', { class: 'cost' }, who)));
    body.push(h('div', { class: 'pop-note' }, 'The box is scaled up to fill the frame. Clips without their own crop are re-encoded the same way as a single Fill crop. Frame size and frame rate stay.'));
  }
  body.push(h('button', {
    class: 'btn small',
    disabled: !codec || !store.doc.clips.length,
    title: 'Save the timeline\'s audio as its own file, joined the same way as an export. The videos keep their audio.',
    onclick: () => actions.onExtractAudio(null),
  }, h('span', { html: icon('audio') }), 'Extract timeline audio'));
  return card('Crop all', ...body);
}

function clipView(l, actions) {
  const { onSetReencode } = actions;
  const c = l.clip;
  const m = l.media;
  const st = clipStatus(c, m);
  const out = [h('div', {}, h('h3', { class: 'insp-title' }, m ? m.name : 'Missing media'), h('div', { class: 'insp-sub' }, `Clip ${l.index + 1} of ${store.doc.clips.length}`))];
  const kfMark = (t, isOut) => {
    if (!m || !m.kf) return '';
    if (isOut && isSourceEnd(m, t)) return ' · end';
    return isKeyframe(m, t) ? ' · keyframe' : ' · mid-GOP';
  };
  out.push(h('div', { class: 'card' }, h('h3', {}, 'Clip'), kv([
    ['Starts at', fmtTime(l.start)],
    ['Duration', fmtTime(l.dur)],
    ['Source in', `${fmtPrecise(c.in)}${kfMark(c.in, false)}`],
    ['Source out', `${fmtPrecise(c.out)}${kfMark(c.out, true)}`],
  ])));

  const exp = h('div', { class: 'card' }, h('h3', {}, 'Export'));
  if (st.blocked) exp.append(mode('bad', st.notes[0]));
  else if (st.video === 'copy') exp.append(mode('ok', 'Video: stream copy (lossless, bit-identical)'));
  else if (st.video === 'partial') exp.append(mode('warn', `Video: stream copy, except ~${st.partialFrames} frames at the cut boundaries (re-encoded)`));
  else exp.append(mode('warn', `Video: re-encoded — not lossless. ${st.notes[0]}`));
  if (!st.blocked) {
    if (st.audio === 'copy') exp.append(mode('ok', 'Audio: stream copy'));
    else exp.append(mode('info', c.muted ? 'Audio: replaced with generated silence (audio-only encode)' : `Audio: re-encoded at ${Math.round(c.volume * 100)}% (AAC 256 kb/s)`));
  }
  const ovr = store.doc.overlays.filter((o) => o.start < l.end - 1e-6 && o.end > l.start + 1e-6);
  if (ovr.length && !st.blocked) exp.append(mode('warn', `${ovr.length} text/graphic item(s) on this clip: only the keyframe-aligned spans under them are re-encoded.`));
  if (st.compat.length && m && m.status === 'ready') {
    exp.append(c.reencode === 'compat'
      ? h('button', { class: 'btn small', onclick: () => onSetReencode(c.id, null) }, 'Cancel re-encode (clip will block export)')
      : h('button', { class: 'btn small primary', onclick: () => onSetReencode(c.id, 'compat') }, 'Re-encode only this clip to match'));
  }
  out.push(exp);
  out.push(clipCropCard(l, actions));
  out.push(h('button', {
    class: 'btn small',
    title: 'Clear the selection and open Crop all',
    onclick: () => actions.onShowCropAll(),
  }, 'Crop all'));
  return out;
}

function projectView(actions) {
  const ref = store.doc.reference;
  const out = [h('div', {}, h('h3', { class: 'insp-title' }, store.doc.name), h('div', { class: 'insp-sub' }, 'Project'))];
  if (ref) {
    out.push(h('div', { class: 'card' }, h('h3', {}, 'Project format'), kv([
      ['Video', `${codecLabel(ref.vcodec)} ${ref.profile}`],
      ['Resolution', `${ref.width}×${ref.height}`],
      ['Frame rate', `${fpsLabel(ref.fps)} fps`],
      ['Pixel format', ref.pixFmt],
      ['Audio', ref.audio.length ? ref.audio.map((a) => `${codecLabel(a.codec)} ${a.sampleRate} Hz ${a.channels} ch`).join(', ') : 'none'],
    ]), h('div', { class: 'pop-note' }, 'Set by the first video on the timeline. Clips must match it exactly to be joined losslessly.')));
  }
  const s = projectSummary();
  const c = h('div', { class: 'card' }, h('h3', {}, 'Export summary'), kv([
    ['Clips', String(store.doc.clips.length)],
    ['Text & graphics', String(s.overlays)],
    ['Duration', fmtTime(totalDuration())],
  ]));
  if (!store.doc.clips.length) c.append(mode('info', 'Add clips to the timeline.'));
  else {
    if (s.blocked) c.append(mode('bad', `${s.blocked} clip(s) cannot be exported — select them for details.`));
    if (s.reencode) c.append(mode('warn', `${s.reencode} clip(s) re-encoded (speed / format match).`));
    if (s.partial) c.append(mode('warn', `${s.partial} clip(s) with frame-accurate cuts (boundary GOPs re-encoded).`));
    if (s.images) c.append(mode('warn', `${s.images} image(s): each encoded as its own short segment.`));
    if (s.overlaySeconds > 0) c.append(mode('warn', `Text & graphics re-encode ${s.overlaySeconds.toFixed(1)} s of video (keyframe-aligned spans only).`));
    if (s.crop && !s.reencode) c.append(mode('ok', `Crop all: the export is cut to ${s.crop} with no re-encode.`));
    if (s.audio) c.append(mode('info', `${s.audio} clip(s) with audio-only changes (video stream-copied).`));
    if (!s.blocked && !s.reencode && !s.partial && !s.images && !(s.overlaySeconds > 0)) c.append(mode('ok', 'Video will be 100% stream-copied (lossless).'));
    else if (!s.blocked) c.append(mode('ok', 'Everything not listed above is stream-copied (bit-identical).'));
  }
  out.push(c);
  out.push(projectCropCard(actions));
  out.push(h('div', { class: 'card' }, h('h3', {}, 'Shortcuts'), kv([
    ['Play / pause', 'Space'], ['Frame step', '← →'], ['Jump 1 s', 'Shift ← →'], ['Split', 'S'], ['Delete (ripple)', 'Del'], ['Mute clip', 'M'],
    ['Add text', 'T'], ['Duplicate item', 'Ctrl+D'], ['Nudge item', 'Alt+arrows'],
    ['Undo / redo', 'Ctrl+Z / Ctrl+Y'], ['Zoom', 'Ctrl+scroll'], ['Export', 'Ctrl+E'],
  ])));
  return out;
}
