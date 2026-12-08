import { uid, clamp } from './util.js';

/**
 * Text, shapes and masks. Geometry is stored normalised to the frame (0..1) and everything is
 * drawn in reference-frame pixels (W×H). The same functions draw the preview and render the
 * transparent PNG layers that ffmpeg burns in, so the export matches what the preview shows.
 *
 * text:  { id, kind:'text', start, end, x, y, w, text, font, size, bold, italic, underline, color, align,
 *          opacity, lineHeight, spacing, bg, bgOpacity, radius, stroke, strokeW, shadow, shadowColor, shadowBlur }
 * shape: { id, kind:'shape', shape:'rect'|'ellipse'|'line'|'arrow', start, end, x, y, w, h,
 *          stroke, strokeW, fill, fillOpacity, opacity, radius }   (line/arrow: (x,y) → (x+w, y+h))
 * mask:  { id, kind:'mask', mask:'blur'|'pixelate', shape:'rect'|'ellipse', start, end, x, y, w, h, strength }
 * size, strokeW, radius and strength are fractions of the frame height; text strokeW / radius are
 * fractions of the font size.
 */

export const FONTS = [
  'Segoe UI', 'Segoe UI Black', 'Segoe UI Light', 'Arial', 'Arial Black', 'Bahnschrift', 'Calibri', 'Cambria',
  'Candara', 'Comic Sans MS', 'Consolas', 'Constantia', 'Corbel', 'Courier New', 'Franklin Gothic Medium',
  'Gabriola', 'Georgia', 'Impact', 'Ink Free', 'Lucida Console', 'Palatino Linotype', 'Segoe Print',
  'Segoe Script', 'Sitka Text', 'Tahoma', 'Times New Roman', 'Trebuchet MS', 'Verdana',
];

export const SWATCHES = ['#ffffff', '#000000', '#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#00c7be', '#0a84ff', '#7c5cff', '#ff2d92'];

const TEXT_BASE = {
  kind: 'text', x: 0.1, y: 0.4, w: 0.8, text: 'Your text here', font: 'Segoe UI', size: 0.08, bold: true, italic: false,
  underline: false, color: '#ffffff', align: 'center', opacity: 1, lineHeight: 1.15, spacing: 0, bg: null, bgOpacity: 0.6,
  radius: 0.25, stroke: '#000000', strokeW: 0, shadow: false, shadowColor: '#000000', shadowBlur: 0.15,
};

export const TEXT_PRESETS = [
  { id: 'title', name: 'Title', props: { text: 'Big title', size: 0.12, y: 0.36, font: 'Segoe UI Black', bold: false, shadow: true } },
  { id: 'plain', name: 'Simple', props: { text: 'Simple text', size: 0.07, bold: false } },
  { id: 'subtitle', name: 'Subtitle', props: { text: 'Subtitle text', size: 0.05, y: 0.8, bold: false, bg: '#000000', bgOpacity: 0.6, radius: 0.2 } },
  { id: 'lower', name: 'Lower third', props: { text: 'Name Surname\nTitle or role', size: 0.05, x: 0.05, y: 0.72, w: 0.5, align: 'left', bg: '#7c5cff', bgOpacity: 0.92, radius: 0.15, lineHeight: 1.25 } },
  { id: 'outline', name: 'Outline', props: { text: 'OUTLINE', size: 0.12, font: 'Impact', bold: false, stroke: '#000000', strokeW: 0.14, spacing: 0.03 } },
  { id: 'neon', name: 'Neon', props: { text: 'Neon glow', size: 0.1, font: 'Segoe Script', bold: true, color: '#7df9ff', shadow: true, shadowColor: '#00e5ff', shadowBlur: 0.45 } },
  { id: 'handwritten', name: 'Handwritten', props: { text: 'Handwritten note', size: 0.08, font: 'Ink Free', bold: false, color: '#ffe36e', shadow: true } },
  { id: 'typewriter', name: 'Typewriter', props: { text: 'typewriter text', size: 0.055, font: 'Consolas', bold: false, align: 'left', x: 0.08, w: 0.6, color: '#f2f2f2', bg: '#111111', bgOpacity: 0.85, radius: 0.1 } },
  { id: 'caption', name: 'Caption box', props: { text: 'Caption', size: 0.055, y: 0.12, bold: true, color: '#111111', bg: '#ffcc00', bgOpacity: 1, radius: 0.35 } },
  { id: 'serif', name: 'Elegant serif', props: { text: 'Elegant', size: 0.1, font: 'Georgia', bold: false, italic: true, spacing: 0.02, shadow: true } },
];

export const SHAPE_PRESETS = [
  { id: 'rect', name: 'Rectangle', props: { shape: 'rect', stroke: '#ff3b30', strokeW: 0.006, fillOpacity: 0 } },
  { id: 'round', name: 'Rounded box', props: { shape: 'rect', stroke: '#ffcc00', strokeW: 0.006, radius: 0.03, fillOpacity: 0 } },
  { id: 'ellipse', name: 'Circle', props: { shape: 'ellipse', stroke: '#ff3b30', strokeW: 0.006, fillOpacity: 0, x: 0.4, y: 0.32, w: 0.2, h: 0.36 } },
  { id: 'filled', name: 'Filled box', props: { shape: 'rect', stroke: '#ffffff', strokeW: 0, fill: '#0a84ff', fillOpacity: 1, radius: 0.015 } },
  { id: 'highlight', name: 'Highlight', props: { shape: 'rect', strokeW: 0, fill: '#ffcc00', fillOpacity: 0.35, radius: 0.01 } },
  { id: 'arrow', name: 'Arrow', props: { shape: 'arrow', stroke: '#ff3b30', strokeW: 0.008, x: 0.3, y: 0.3, w: 0.25, h: 0.2 } },
  { id: 'line', name: 'Line', props: { shape: 'line', stroke: '#ffffff', strokeW: 0.006, x: 0.25, y: 0.5, w: 0.5, h: 0 } },
];

export const MASK_PRESETS = [
  { id: 'blur', name: 'Blur area', props: { mask: 'blur', shape: 'rect', strength: 0.018 } },
  { id: 'blurEllipse', name: 'Blur face', props: { mask: 'blur', shape: 'ellipse', strength: 0.022, x: 0.42, y: 0.25, w: 0.16, h: 0.32 } },
  { id: 'pixelate', name: 'Pixelate', props: { mask: 'pixelate', shape: 'rect', strength: 0.035 } },
];

export function newText(presetId, start, dur) {
  const p = TEXT_PRESETS.find((x) => x.id === presetId) || TEXT_PRESETS[0];
  return { ...TEXT_BASE, ...p.props, id: uid('o'), start, end: start + dur, preset: p.id };
}

export function newShape(presetId, start, dur, color) {
  const p = SHAPE_PRESETS.find((x) => x.id === presetId) || SHAPE_PRESETS[0];
  const o = {
    kind: 'shape', x: 0.35, y: 0.3, w: 0.3, h: 0.4, stroke: '#ff3b30', strokeW: 0.006, fill: '#ff3b30', fillOpacity: 0,
    opacity: 1, radius: 0, ...p.props, id: uid('o'), start, end: start + dur,
  };
  if (color) {
    if (o.strokeW > 0) o.stroke = color;
    if (o.fillOpacity > 0) o.fill = color;
  }
  return o;
}

export function newMask(presetId, start, dur) {
  const p = MASK_PRESETS.find((x) => x.id === presetId) || MASK_PRESETS[0];
  return { kind: 'mask', x: 0.35, y: 0.3, w: 0.3, h: 0.35, ...p.props, id: uid('o'), start, end: start + dur };
}

const SHAPE_NAMES = { rect: 'Rectangle', ellipse: 'Ellipse', line: 'Line', arrow: 'Arrow' };
export function overlayLabel(o) {
  if (o.kind === 'text') {
    const t = (o.text || '').replace(/\s+/g, ' ').trim();
    return t ? `"${t.length > 24 ? `${t.slice(0, 23)}…` : t}"` : 'Empty text';
  }
  if (o.kind === 'mask') return o.mask === 'pixelate' ? 'Pixelate' : 'Blur';
  return SHAPE_NAMES[o.shape] || 'Shape';
}

function rgba(hex, a) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return `rgba(0,0,0,${a})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

// ------------------------------------------------------------------------------------------------
// Text layout
// ------------------------------------------------------------------------------------------------

export function fontString(o, px) {
  return `${o.italic ? 'italic ' : ''}${o.bold ? '700' : '400'} ${px}px "${o.font}", "Segoe UI", sans-serif`;
}

function wrapParagraph(ctx, text, maxW) {
  const out = [];
  let line = '';
  for (const word of text.split(' ')) {
    const cand = line ? `${line} ${word}` : word;
    if (ctx.measureText(cand).width <= maxW) { line = cand; continue; }
    if (line) out.push(line);
    if (ctx.measureText(word).width <= maxW) { line = word; continue; }
    // A single word wider than the box is broken by characters.
    let part = '';
    for (const ch of word) {
      if (part && ctx.measureText(part + ch).width > maxW) { out.push(part); part = ''; }
      part += ch;
    }
    line = part;
  }
  out.push(line);
  return out;
}

/** Layout of a text overlay in frame pixels. */
export function layoutText(ctx, o, W, H) {
  const px = Math.max(1, o.size * H);
  ctx.font = fontString(o, px);
  ctx.letterSpacing = `${(o.spacing || 0) * px}px`;
  const pad = px * 0.25;
  const boxW = Math.max(px, o.w * W);
  const maxW = Math.max(px * 0.5, boxW - pad * 2);
  const lines = [];
  for (const para of String(o.text ?? '').split('\n')) lines.push(...wrapParagraph(ctx, para, maxW));
  const lineH = px * (o.lineHeight || 1.15);
  const widths = lines.map((l) => ctx.measureText(l).width);
  return { px, pad, lineH, lines, widths, x: o.x * W, y: o.y * H, w: boxW, h: lines.length * lineH + pad * 2 };
}

let measureCtx = null;
function mctx() {
  if (!measureCtx) measureCtx = new OffscreenCanvas(4, 4).getContext('2d');
  return measureCtx;
}

/** Bounding box in frame pixels (for selection and hit testing). */
export function overlayBox(o, W, H) {
  if (o.kind === 'text') {
    const L = layoutText(mctx(), o, W, H);
    return { x: L.x, y: L.y, w: L.w, h: L.h };
  }
  const x1 = o.x * W;
  const y1 = o.y * H;
  const x2 = (o.x + o.w) * W;
  const y2 = (o.y + o.h) * H;
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}

export function hitTest(o, px, py, W, H, tol) {
  if (o.kind === 'shape' && (o.shape === 'line' || o.shape === 'arrow')) {
    const x1 = o.x * W; const y1 = o.y * H; const x2 = (o.x + o.w) * W; const y2 = (o.y + o.h) * H;
    const dx = x2 - x1; const dy = y2 - y1;
    const L2 = dx * dx + dy * dy || 1;
    const t = clamp(((px - x1) * dx + (py - y1) * dy) / L2, 0, 1);
    const d = Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
    return d <= Math.max(tol, (o.strokeW * H) / 2 + tol / 2);
  }
  const b = overlayBox(o, W, H);
  return px >= b.x - tol && px <= b.x + b.w + tol && py >= b.y - tol && py <= b.y + b.h + tol;
}

// ------------------------------------------------------------------------------------------------
// Drawing (ctx is already scaled so that 1 unit = 1 frame pixel; k = device pixels per frame pixel,
// needed because canvas shadows and filters ignore the transform)
// ------------------------------------------------------------------------------------------------

function drawText(ctx, o, W, H, k) {
  const L = layoutText(ctx, o, W, H);
  ctx.save();
  ctx.globalAlpha = clamp(o.opacity ?? 1, 0, 1);
  if (o.bg && (o.bgOpacity ?? 1) > 0) {
    const widest = Math.max(0, ...L.widths);
    const bw = Math.min(L.w, widest + L.pad * 2);
    const bx = o.align === 'left' ? L.x : o.align === 'right' ? L.x + L.w - bw : L.x + (L.w - bw) / 2;
    ctx.fillStyle = rgba(o.bg, o.bgOpacity ?? 1);
    ctx.beginPath();
    ctx.roundRect(bx, L.y, bw, L.h, Math.min((o.radius || 0) * L.px, L.h / 2, bw / 2));
    ctx.fill();
  }
  ctx.textBaseline = 'middle';
  ctx.textAlign = o.align || 'center';
  const tx = o.align === 'left' ? L.x + L.pad : o.align === 'right' ? L.x + L.w - L.pad : L.x + L.w / 2;
  const sw = (o.strokeW || 0) * L.px;
  L.lines.forEach((line, i) => {
    const ty = L.y + L.pad + L.lineH * (i + 0.5);
    if (o.shadow) {
      ctx.shadowColor = rgba(o.shadowColor || '#000000', 0.85);
      ctx.shadowBlur = (o.shadowBlur ?? 0.15) * L.px * k;
      ctx.shadowOffsetY = L.px * 0.03 * k;
    }
    if (sw > 0) {
      ctx.lineJoin = 'round';
      ctx.lineWidth = sw;
      ctx.strokeStyle = o.stroke || '#000000';
      ctx.strokeText(line, tx, ty);
      ctx.shadowColor = 'transparent';
    }
    ctx.fillStyle = o.color || '#ffffff';
    ctx.fillText(line, tx, ty);
    ctx.shadowColor = 'transparent';
    if (o.underline && line) {
      const lw = L.widths[i];
      const ux = o.align === 'left' ? tx : o.align === 'right' ? tx - lw : tx - lw / 2;
      ctx.fillRect(ux, ty + L.px * 0.36, lw, Math.max(1, L.px * 0.06));
    }
  });
  ctx.restore();
}

function shapePath(ctx, o, W, H, inset = 0) {
  const b = overlayBox(o, W, H);
  const x = b.x + inset; const y = b.y + inset;
  const w = Math.max(0, b.w - inset * 2); const hh = Math.max(0, b.h - inset * 2);
  ctx.beginPath();
  if (o.shape === 'ellipse') ctx.ellipse(x + w / 2, y + hh / 2, w / 2, hh / 2, 0, 0, Math.PI * 2);
  else ctx.roundRect(x, y, w, hh, Math.min((o.radius || 0) * H, w / 2, hh / 2));
}

function drawShape(ctx, o, W, H) {
  ctx.save();
  const op = clamp(o.opacity ?? 1, 0, 1);
  const sw = (o.strokeW || 0) * H;
  if (o.shape === 'line' || o.shape === 'arrow') {
    const x1 = o.x * W; const y1 = o.y * H; const x2 = (o.x + o.w) * W; const y2 = (o.y + o.h) * H;
    const len = Math.hypot(x2 - x1, y2 - y1) || 1;
    const ux = (x2 - x1) / len; const uy = (y2 - y1) / len;
    const lw = Math.max(1, sw);
    const head = o.shape === 'arrow' ? Math.min(len * 0.6, Math.max(lw * 4, H * 0.025)) : 0;
    ctx.globalAlpha = op;
    ctx.strokeStyle = o.stroke;
    ctx.fillStyle = o.stroke;
    ctx.lineWidth = lw;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2 - ux * head * 0.8, y2 - uy * head * 0.8);
    ctx.stroke();
    if (head) {
      const bx = x2 - ux * head; const by = y2 - uy * head;
      const hw = head * 0.6;
      ctx.lineJoin = 'round';
      ctx.lineWidth = Math.max(1, lw * 0.5);
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(bx - uy * hw, by + ux * hw);
      ctx.lineTo(bx + uy * hw, by - ux * hw);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
    return;
  }
  if ((o.fillOpacity || 0) > 0) {
    ctx.globalAlpha = op * clamp(o.fillOpacity, 0, 1);
    ctx.fillStyle = o.fill;
    shapePath(ctx, o, W, H, sw > 0 ? sw / 2 : 0);
    ctx.fill();
  }
  if (sw > 0) {
    ctx.globalAlpha = op;
    ctx.strokeStyle = o.stroke;
    ctx.lineWidth = sw;
    shapePath(ctx, o, W, H, sw / 2);
    ctx.stroke();
  }
  ctx.restore();
}

/** Draws `el` (video or image) into a w×h area like the export does (contain = letterbox, cover = crop). */
export function drawSourceFrame(ctx, el, w, hh, fit = 'contain') {
  const sw = el.videoWidth || el.naturalWidth;
  const sh = el.videoHeight || el.naturalHeight;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, w, hh);
  if (!sw || !sh) return;
  const s = fit === 'cover' ? Math.max(w / sw, hh / sh) : Math.min(w / sw, hh / sh);
  ctx.drawImage(el, (w - sw * s) / 2, (hh - sh * s) / 2, sw * s, sh * s);
}

let pixCanvas = null;
/** Preview of a blur / pixelate mask, in device pixels (k = device px per frame px). */
function drawMaskPreview(ctx, o, W, H, k, source) {
  if (!source) return;
  const amt = Math.max(1, o.strength * H);
  ctx.save();
  ctx.setTransform(k, 0, 0, k, 0, 0);
  shapePath(ctx, o, W, H);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clip();
  const dw = W * k;
  const dh = H * k;
  if (o.mask === 'pixelate') {
    const cw = Math.max(1, Math.round(W / amt));
    const ch = Math.max(1, Math.round(H / amt));
    if (!pixCanvas) pixCanvas = document.createElement('canvas');
    pixCanvas.width = cw;
    pixCanvas.height = ch;
    const pc = pixCanvas.getContext('2d');
    pc.imageSmoothingQuality = 'high';
    drawSourceFrame(pc, source.el, cw, ch, source.fit);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(pixCanvas, 0, 0, dw, dh);
  } else {
    ctx.filter = `blur(${amt * k}px)`;
    drawSourceFrame(ctx, source.el, dw, dh, source.fit);
    ctx.filter = 'none';
  }
  ctx.restore();
}

/** Draws one overlay. opts: { k, source: { el, fit } } (source is only needed for mask previews). */
export function drawOverlay(ctx, o, W, H, { k = 1, source = null } = {}) {
  if (o.kind === 'text') drawText(ctx, o, W, H, k);
  else if (o.kind === 'shape') drawShape(ctx, o, W, H);
  else if (o.kind === 'mask') drawMaskPreview(ctx, o, W, H, k, source);
}

export const isActive = (o, t) => t >= o.start - 1e-6 && t < o.end - 1e-6;

// ------------------------------------------------------------------------------------------------
// Export assets
// ------------------------------------------------------------------------------------------------

/** PNG layers for ffmpeg: text/shapes as drawn; masks as an opaque shape whose alpha selects the area. */
export async function renderOverlayAssets(overlays, W, H) {
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d');
  const assets = {};
  for (const o of overlays) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (o.kind === 'mask') {
      ctx.fillStyle = '#ffffff';
      shapePath(ctx, o, W, H);
      ctx.fill();
    } else {
      drawOverlay(ctx, o, W, H, { k: 1 });
    }
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    assets[o.id] = new Uint8Array(await blob.arrayBuffer());
  }
  return assets;
}

/** What the exporter needs to know about overlays (all geometry is inside the PNG layers). */
export function overlayExportData(o, H) {
  return {
    id: o.id, kind: o.kind, label: overlayLabel(o), start: o.start, end: o.end,
    mask: o.kind === 'mask' ? { type: o.mask, amount: Math.max(1, o.strength * H) } : null,
  };
}
