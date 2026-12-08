import { h, icon } from './util.js';
import {
  TEXT_PRESETS, SHAPE_PRESETS, MASK_PRESETS, SWATCHES, newText, newShape, newMask, drawOverlay, layoutText,
} from './overlays.js';

const PW = 320;
const PH = 180;

function previewCanvas(draw) {
  const dpr = window.devicePixelRatio || 1;
  const c = h('canvas', { width: Math.round(PW * dpr), height: Math.round(PH * dpr) });
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  draw(ctx);
  return c;
}

/** Text preset preview: the real style, centred vertically in the card. */
function textPreview(presetId) {
  const o = newText(presetId, 0, 1);
  return previewCanvas((ctx) => {
    o.size = Math.min(Math.max(o.size * 1.6, 0.13), 0.2);
    o.x = 0.04;
    o.w = 0.92;
    if (o.text.includes('\n') || o.text.length > 12) o.size *= 0.8;
    const L = layoutText(ctx, o, PW, PH);
    o.y = (PH - L.h) / 2 / PH;
    drawOverlay(ctx, o, PW, PH, { k: window.devicePixelRatio || 1 });
  });
}

function sampleScene(ctx) {
  const g = ctx.createLinearGradient(0, 0, PW, PH);
  g.addColorStop(0, '#2a6f97');
  g.addColorStop(1, '#5a3d8a');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, PW, PH);
  ctx.fillStyle = '#f2c14e';
  ctx.beginPath();
  ctx.arc(PW * 0.5, PH * 0.45, PH * 0.17, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#1b1a21';
  ctx.fillRect(PW * 0.43, PH * 0.4, PW * 0.03, PH * 0.05);
  ctx.fillRect(PW * 0.54, PH * 0.4, PW * 0.03, PH * 0.05);
  ctx.fillStyle = '#ffffffcc';
  ctx.font = `700 ${PH * 0.12}px "Segoe UI"`;
  ctx.textAlign = 'center';
  ctx.fillText('ABC 123', PW * 0.5, PH * 0.86);
}

function shapePreview(presetId, color) {
  const o = newShape(presetId, 0, 1, color);
  return previewCanvas((ctx) => {
    const fit = { x: 0.3, y: 0.22, w: 0.4, h: 0.56 };
    if (o.shape === 'line') Object.assign(o, { x: 0.2, y: 0.5, w: 0.6, h: 0 });
    else if (o.shape === 'arrow') Object.assign(o, { x: 0.25, y: 0.72, w: 0.5, h: -0.44 });
    else if (o.shape === 'ellipse') Object.assign(o, { x: 0.34, y: 0.2, w: 0.32, h: 0.6 });
    else Object.assign(o, fit);
    o.strokeW = Math.max(o.strokeW * 2.2, o.strokeW ? 0.02 : 0);
    drawOverlay(ctx, o, PW, PH);
  });
}

function maskPreview(presetId) {
  const o = newMask(presetId, 0, 1);
  const scene = document.createElement('canvas');
  scene.width = PW;
  scene.height = PH;
  sampleScene(scene.getContext('2d'));
  return previewCanvas((ctx) => {
    ctx.drawImage(scene, 0, 0, PW, PH);
    Object.assign(o, o.shape === 'ellipse' ? { x: 0.36, y: 0.12, w: 0.28, h: 0.68 } : { x: 0.25, y: 0.18, w: 0.5, h: 0.58 });
    o.strength *= 1.2;
    drawOverlay(ctx, o, PW, PH, { k: window.devicePixelRatio || 1, source: { el: scene, fit: 'contain' } });
  });
}

function card(name, canvas, onclick, title) {
  return h('button', { class: 'cat-card', title: title || `Add "${name}" at the playhead`, onclick },
    canvas, h('span', { class: 'plus', html: icon('plus') }), h('span', { class: 'nm' }, name));
}

const COST_NOTE = () => h('div', { class: 'cat-note' },
  h('b', {}, 'Burned into the video. '),
  'Only the part under it is re-encoded — from the keyframe before it to the keyframe after it (CRF 14). Everything else, and all audio, stays stream-copied. The timeline shows the exact span with amber stripes.');

/** Builds the Text and Graphics tabs of the left panel. */
export function renderCatalogs({ onAddText, onAddShape, onAddMask }) {
  const textPane = document.getElementById('textPane');
  textPane.replaceChildren(h('div', { class: 'cat' },
    h('h3', {}, 'Text styles'),
    COST_NOTE(),
    h('div', { class: 'cat-grid' }, TEXT_PRESETS.map((p) => card(p.name, textPreview(p.id), () => onAddText(p.id)))),
  ));

  let color = '#ff3b30';
  const shapeGrid = h('div', { class: 'cat-grid' });
  const drawShapes = () => shapeGrid.replaceChildren(...SHAPE_PRESETS.map((p) => card(p.name, shapePreview(p.id, color), () => onAddShape(p.id, color))));
  const sw = h('div', { class: 'swatches' });
  const drawSwatches = () => sw.replaceChildren(
    ...SWATCHES.map((c) => h('button', {
      class: `swatch${c === color ? ' on' : ''}`, style: { background: c }, title: c,
      onclick: () => { color = c; drawSwatches(); drawShapes(); },
    })),
    h('input', {
      type: 'color', class: 'swatch-pick', value: color, title: 'Custom colour',
      onchange: (e) => { color = e.target.value; drawSwatches(); drawShapes(); },
    }),
  );
  drawSwatches();
  drawShapes();
  const graphicsPane = document.getElementById('graphicsPane');
  graphicsPane.replaceChildren(h('div', { class: 'cat' },
    h('h3', {}, 'Shapes & markup'),
    h('div', { class: 'row' }, h('label', {}, 'Colour'), sw),
    shapeGrid,
    h('h3', {}, 'Hide things (blur / pixelate)'),
    h('div', { class: 'cat-grid' }, MASK_PRESETS.map((p) => card(p.name, maskPreview(p.id), () => onAddMask(p.id)))),
    COST_NOTE(),
  ));
}

export function setupLibraryTabs() {
  const tabs = [...document.querySelectorAll('.lib-tab')];
  for (const t of tabs) {
    t.querySelector('.ti').innerHTML = icon(t.querySelector('.ti').dataset.icon);
    t.onclick = () => showTab(t.dataset.tab);
  }
}

export function showTab(name) {
  for (const t of document.querySelectorAll('.lib-tab')) t.classList.toggle('on', t.dataset.tab === name);
  for (const p of document.querySelectorAll('.lib-pane')) p.classList.toggle('hidden', p.dataset.pane !== name);
}
