export const $ = (sel, root = document) => root.querySelector(sel);
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export function uid(prefix = 'id') {
  return `${prefix}_${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-4)}`;
}

/** Tiny hyperscript helper: h('div', { class: 'x', onclick }, 'text', child) */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function fmtTime(t, { ms = true } = {}) {
  if (!Number.isFinite(t) || t < 0) t = 0;
  const cs = Math.floor(t * 100 + 1e-6);
  const hrs = Math.floor(cs / 360000);
  const mins = Math.floor((cs % 360000) / 6000);
  const secs = Math.floor((cs % 6000) / 100);
  const frac = cs % 100;
  const p2 = (n) => String(n).padStart(2, '0');
  const base = hrs ? `${hrs}:${p2(mins)}:${p2(secs)}` : `${p2(mins)}:${p2(secs)}`;
  return ms ? `${base}.${p2(frac)}` : base;
}

export function fmtPrecise(t) {
  return `${fmtTime(t, { ms: false })}.${String(Math.round((t % 1) * 1000) % 1000).padStart(3, '0')}`;
}

export function debounce(fn, ms) {
  let tm = null;
  const d = (...a) => { clearTimeout(tm); tm = setTimeout(() => fn(...a), ms); };
  d.flush = (...a) => { clearTimeout(tm); fn(...a); };
  return d;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function toast(message, kind = 'info', ms = 4200) {
  const box = document.getElementById('toasts');
  const el = h('div', { class: `toast ${kind}` }, message);
  box.append(el);
  setTimeout(() => el.remove(), ms);
  while (box.children.length > 4) box.firstChild.remove();
  return el;
}

const onceKeys = new Set();
export function toastOnce(key, message, kind = 'info', ms = 7000) {
  if (onceKeys.has(key)) return;
  onceKeys.add(key);
  toast(message, kind, ms);
}

/**
 * modal({ title, body, buttons: [{ label, value, kind }], wide, dismissValue })
 * Resolves with the value of the clicked button (Escape resolves dismissValue).
 * Returns { promise, el, close } when opts.handle is true, for dialogs that update themselves.
 */
export function modal(opts) {
  const { title, body, buttons = [{ label: 'OK', value: true, kind: 'primary' }], wide = false, dismissValue = null, icon: ic } = opts;
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  const foot = h('div', { class: 'modal-foot' });
  const bodyEl = h('div', { class: 'modal-body' }, body);
  const box = h('div', { class: `modal${wide ? ' wide' : ''}`, role: 'dialog' },
    h('div', { class: 'modal-head' }, ic ? h('span', { html: icon(ic) }) : null, h('h2', {}, title)),
    bodyEl,
    foot);
  const back = h('div', { class: 'modal-back' }, box);
  const close = (v) => {
    back.remove();
    document.removeEventListener('keydown', onKey, true);
    resolve(v);
  };
  const onKey = (e) => {
    if (e.key === 'Escape' && dismissValue !== undefined && !opts.noEscape) { e.stopPropagation(); close(dismissValue); }
    e.stopPropagation();
  };
  const setButtons = (btns) => {
    foot.replaceChildren(...btns.map((b) => h('button', {
      class: `btn ${b.kind || ''}`,
      disabled: !!b.disabled,
      onclick: () => (b.onClick ? b.onClick() : close(b.value)),
    }, b.label)));
  };
  setButtons(buttons);
  document.addEventListener('keydown', onKey, true);
  document.body.append(back);
  const primary = foot.querySelector('.btn.primary');
  if (primary) primary.focus();
  if (opts.handle) return { promise, el: box, body: bodyEl, close, setButtons };
  return promise;
}

const P = {
  play: '<path d="M7 4.5v15l12.5-7.5z"/>',
  pause: '<rect x="6" y="4.5" width="4" height="15" rx="1"/><rect x="14" y="4.5" width="4" height="15" rx="1"/>',
  prevFrame: '<path d="M15 6l-6 6 6 6"/><path d="M6 5v14"/>',
  nextFrame: '<path d="M9 6l6 6-6 6"/><path d="M18 5v14"/>',
  home: '<path d="M18 6l-6 6 6 6"/><path d="M12 6l-6 6 6 6"/>',
  end: '<path d="M6 6l6 6-6 6"/><path d="M12 6l6 6-6 6"/>',
  split: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4L8.1 15.9M14.5 14.5L20 20M8.1 8.1L12 12"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  mute: '<path d="M11 5L6 9H3v6h3l5 4z"/><path d="M22 9l-6 6M16 9l6 6"/>',
  volume: '<path d="M11 5L6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 010 7M18.5 5.5a9 9 0 010 13"/>',
  speed: '<path d="M12 14l4-5"/><path d="M3.5 17a9 9 0 1117 0"/><circle cx="12" cy="14" r="1.5"/>',
  undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 010 11H11"/>',
  redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 000 11H13"/>',
  magnet: '<path d="M6 3v8a6 6 0 0012 0V3"/><path d="M6 7h4M14 7h4M10 3v8a2 2 0 004 0V3"/>',
  zoomIn: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3M11 8v6M8 11h6"/>',
  zoomOut: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3M8 11h6"/>',
  fit: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 16v3a1 1 0 001 1h14a1 1 0 001-1v-3"/>',
  film: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M17 9h4M3 15h4M17 15h4"/>',
  audio: '<path d="M3 12h2l2-5 3 10 3-14 3 12 2-3h3"/>',
  warn: '<path d="M12 3l10 18H2z"/><path d="M12 10v4M12 17.5v.5"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  folder: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>',
  drop: '<path d="M12 4v11M7 10l5 5 5-5"/><path d="M4 17v2a1 1 0 001 1h14a1 1 0 001-1v-2"/>',
  text: '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>',
  shapes: '<rect x="3" y="11" width="9" height="9" rx="1"/><circle cx="16.5" cy="7.5" r="4.5"/>',
  mask: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 9h2v2H7zM11 11h2v2h-2zM15 9h2v2h-2zM7 13h2v2H7zM15 13h2v2h-2z"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.8"/><path d="M21 16l-5-5-9 9"/>',
  media: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M10 9l5 3-5 3z"/>',
  alignLeft: '<path d="M4 6h16M4 10h10M4 14h16M4 18h10"/>',
  alignCenter: '<path d="M4 6h16M7 10h10M4 14h16M7 18h10"/>',
  alignRight: '<path d="M4 6h16M10 10h10M4 14h16M10 18h10"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 00-1-1H5a1 1 0 00-1 1v10a1 1 0 001 1h3"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  panelLeft: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  panelRight: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
};

export function icon(name, cls = 'i') {
  const fill = name === 'play' || name === 'pause';
  return `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true"${fill ? ' style="fill:currentColor;stroke:none"' : ''}>${P[name] || ''}</svg>`;
}

export function setIcon(el, name, label) {
  el.innerHTML = icon(name) + (label ? `<span class="lbl">${label}</span>` : '');
}
