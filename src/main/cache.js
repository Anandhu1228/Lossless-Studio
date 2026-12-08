'use strict';
const path = require('path');
const fs = require('fs');
const media = require('./media');

// Per-file analysis cache. Invalidated when size or mtime changes.
const entries = new Map();

const keyOf = (p) => path.resolve(p).toLowerCase();

function entry(p) {
  const k = keyOf(p);
  let st;
  try { st = fs.statSync(p); } catch { st = null; }
  let e = entries.get(k);
  if (e && st && (e.size !== st.size || e.mtimeMs !== st.mtimeMs)) e = null;
  if (!e) {
    e = { size: st && st.size, mtimeMs: st && st.mtimeMs, probe: null, kf: null, grid: null, wave: null, thumbs: null };
    entries.set(k, e);
  }
  return e;
}

function memo(e, field, fn) {
  if (!e[field]) {
    e[field] = fn();
    e[field].catch(() => { e[field] = null; });
  }
  return e[field];
}

const getProbe = (p) => memo(entry(p), 'probe', () => media.probe(p));
const getKeyframes = (p) => memo(entry(p), 'kf', () => media.scanKeyframes(p));
const getGrid = (p) => memo(entry(p), 'grid', () => media.audioGrid(p));
const getWaveform = (p) => memo(entry(p), 'wave', () => media.waveform(p));
const getThumbnails = (p) => memo(entry(p), 'thumbs', async () => media.thumbnails(p, (await getProbe(p)).duration));

module.exports = { getProbe, getKeyframes, getGrid, getWaveform, getThumbnails, keyOf };
