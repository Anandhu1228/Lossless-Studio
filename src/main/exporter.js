'use strict';
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { ffmpegPath } = require('./ffbin');
const { run, parseTime } = require('./proc');
const { encodeArgs, vendor, gpuEncoders } = require('./hwenc');
const cache = require('./cache');
const media = require('./media');

let compatPromise;
const compat = () => (compatPromise ||= import(pathToFileURL(path.join(__dirname, '..', 'shared', 'compat.mjs')).href));
let cropPromise;
const cropMod = () => (cropPromise ||= import(pathToFileURL(path.join(__dirname, '..', 'shared', 'crop.mjs')).href));

// Concat in/outpoints are nudged by 2 µs: larger than ffprobe's 6-decimal rounding, smaller than
// one tick of any real time base, so seeks land on the intended keyframe without shifting timestamps.
const EPS = 0.000002;
const f6 = (x) => (Math.round(x * 1e6) / 1e6).toFixed(6);

const CONTAINERS = {
  '.mp4': { muxer: 'mp4', label: 'MP4', video: ['h264', 'hevc', 'av1', 'vp9', 'mpeg4'], audio: ['aac', 'mp3', 'opus', 'ac3', 'eac3', 'flac', 'alac'], mov: true },
  '.mov': { muxer: 'mov', label: 'MOV', video: ['h264', 'hevc', 'prores', 'mpeg4', 'mjpeg'], audio: ['aac', 'mp3', 'ac3', 'alac', 'pcm_s16le', 'pcm_s24le', 'pcm_f32le'], mov: true },
  '.mkv': { muxer: 'matroska', label: 'MKV', video: null, audio: null, mov: false },
};

function containerSupports(ext, fmt) {
  const c = CONTAINERS[ext];
  if (!c || !fmt) return false;
  if (c.video && !c.video.includes(fmt.vcodec)) return false;
  if (c.audio && !(fmt.audio || []).every((a) => c.audio.includes(a.codec))) return false;
  return true;
}

function suggestExt(fmt) {
  return ['.mp4', '.mov', '.mkv'].find((e) => containerSupports(e, fmt)) || '.mkv';
}

function nearestKf(kfs, t) {
  let lo = 0;
  let hi = kfs.length - 1;
  if (hi < 0) return null;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (kfs[mid].pts < t) lo = mid + 1; else hi = mid;
  }
  const a = kfs[lo];
  const b = lo > 0 ? kfs[lo - 1] : null;
  return b && Math.abs(b.pts - t) < Math.abs(a.pts - t) ? b : a;
}

function kfAt(kfs, t, tol) {
  const k = nearestKf(kfs, t);
  return k && Math.abs(k.pts - t) <= tol ? k : null;
}

const pct = (v) => `${Math.round(v * 100)}%`;

// ---------------------------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------------------------

/**
 * project = { name, reference: { ...formatOf(probe), source }, clips: [{ id, path, in, out, muted, volume, speed, reencode }] }
 * Produces an ordered list of parts. A part is either a plain stream-copy range of a source file
 * or a "piece" that is rendered to a temp file first (only the affected range is processed).
 */
async function buildPlan(project) {
  const C = await compat();
  const { normalizeCrop, sameCrop } = await cropMod();
  const ref = project.reference;
  const errors = [];
  const warnings = [];
  const parts = [];
  const clips = project.clips || [];
  if (!clips.length) errors.push('The timeline is empty.');
  if (!ref) errors.push('The project has no reference format (add a clip to the timeline).');

  let refProbe = null;
  if (ref && ref.source) {
    try { refProbe = await cache.getProbe(ref.source); } catch { refProbe = null; }
    if (refProbe && C.compareFormats(C.formatOf(refProbe), ref).length) refProbe = null;
  }

  for (let ci = 0; ci < clips.length; ci++) {
    const clip = clips[ci];
    let placedGap = false;
    const placeGap = () => {
      if (placedGap || !ref || !ref.fps || !refProbe) return;
      const gap = Math.max(0, Number(clip.gapBefore) || 0);
      if (gap < 0.5 / ref.fps) return;
      placedGap = true;
      const frames = Math.max(1, Math.round(gap * ref.fps));
      const D = frames / ref.fps;
      parts.push({
        clipIndex: ci, clipIds: [], label: 'Blank',
        type: 'piece', kind: 'gap', frames, duration: D,
        videoMode: 'encode', audioMode: 'encode', muted: true, speed: 1, volume: 0,
        reason: `Blank on the timeline (${D.toFixed(2)} s) is encoded as black. The clips around it stay as they were.`,
      });
    };
    let pr;
    let kf;
    if (clip.kind === 'image') {
      try {
        pr = await cache.getProbe(clip.path);
      } catch (e) {
        errors.push(`Clip ${ci + 1}: cannot read "${clip.path}" (${e.message}).`);
        continue;
      }
      if (!ref) continue;
      if (!C.canReencodeTo(ref, null)) { errors.push(`Clip ${ci + 1}: encoding images as ${C.codecLabel(ref.vcodec)} is not supported.`); continue; }
      const frames = Math.max(1, Math.round((clip.out - clip.in) * ref.fps));
      const D = frames / ref.fps;
      placeGap();
      parts.push({
        clipIndex: ci, clipIds: [clip.id], label: `Clip ${ci + 1} · ${pr.name}`, path: clip.path, srcName: pr.name,
        fd: 1 / ref.fps, speed: 1, volume: 1, muted: true, fit: clip.fit === 'cover' ? 'cover' : 'contain',
        type: 'piece', kind: 'image', in: 0, out: D, frames, duration: D, videoMode: 'encode', audioMode: 'encode',
        reason: `Image shown for ${D.toFixed(2)} s: encoded as a matching ${C.codecLabel(ref.vcodec)} segment (CRF 14) with silent audio. Only this segment.`,
      });
      continue;
    }
    try {
      pr = await cache.getProbe(clip.path);
      kf = await cache.getKeyframes(clip.path);
    } catch (e) {
      errors.push(`Clip ${ci + 1}: cannot read "${clip.path}" (${e.message}).`);
      continue;
    }
    const fmt = C.formatOf(pr);
    const mism = ref ? C.compareFormats(fmt, ref) : [];
    if (!refProbe && ref && !mism.length) refProbe = pr;

    const fd = 1 / pr.video.fps;
    const speed = clip.speed || 1;
    const volume = clip.volume == null ? 1 : clip.volume;
    const muted = !!clip.muted;
    const audioMod = muted || Math.abs(volume - 1) > 1e-6;
    const label = `Clip ${ci + 1} · ${pr.name}`;
    const globalFit = project.crop && (project.crop.mode === 'fit' || project.crop.mode === 'fill') ? project.crop : null;
    const visual = normalizeCrop(clip.crop || globalFit, pr.video.width, pr.video.height);
    if (visual && !visual.error && visual.mode === 'fit' && !clip.crop && clip.fitColor && /^#[0-9a-fA-F]{6}$/.test(clip.fitColor)) visual.color = clip.fitColor.toLowerCase();
    if (visual && visual.error) { errors.push(`${label}: ${visual.error}`); continue; }
    const fitCrop = visual && visual.mode !== 'remove' ? visual : null;
    const base = {
      clipIndex: ci, clipIds: [clip.id], label, path: clip.path, srcName: pr.name, fd, speed, volume, muted,
      crop: fitCrop,
    };
    const inT = clip.in;
    const endT = kf.videoEnd;
    const outAtEnd = clip.out >= endT - fd * 0.5;
    const outT = outAtEnd ? endT : clip.out;
    if (!(outT - inT > fd * 0.5)) { errors.push(`${label}: empty range.`); continue; }
    if (pr.video.vfr) warnings.push(`${label} has a variable frame rate; cut points are approximate.`);

    if (mism.length) {
      if (clip.reencode !== 'compat') {
        errors.push(`${label} cannot be joined losslessly (${mism.join(', ')}). Remove it or choose "Re-encode only this clip to match".`);
        continue;
      }
      if (!C.canReencodeTo(ref, null)) { errors.push(`${label}: re-encoding to ${C.codecLabel(ref.vcodec)} is not supported.`); continue; }
      const frames = Math.max(1, Math.round(((outT - inT) / speed) * ref.fps));
      placeGap();
      parts.push({
        ...base, type: 'piece', kind: 'compat', in: inT, out: outT, frames, duration: frames / ref.fps,
        videoMode: 'encode', audioMode: 'encode',
        reason: `Re-encoded to match the project format (${mism.join(', ')})${speed !== 1 ? `, speed ${speed}×` : ''}${fitCrop ? `, ${fitCrop.mode === 'fill' ? 'crop & fill' : 'crop & fit'}` : ''}. Not lossless.`,
      });
      continue;
    }

    if (Math.abs(speed - 1) > 1e-6) {
      const frames = Math.max(1, Math.round(((outT - inT) / speed) * ref.fps));
      placeGap();
      parts.push({
        ...base, type: 'piece', kind: 'speed', in: inT, out: outT, frames, duration: frames / ref.fps,
        videoMode: 'encode', audioMode: 'encode',
        reason: `Speed ${speed}×: this clip is re-encoded (${C.VIDEO_ENCODERS[ref.vcodec] || '?'} CRF 14, preset slow)${fitCrop ? `, with ${fitCrop.mode === 'fill' ? 'crop & fill' : 'crop & fit'}` : ''}. Not lossless.`,
      });
      continue;
    }

    const kfs = kf.keyframes;
    if (fitCrop) {
      const frames = Math.max(1, Math.round((outT - inT) * pr.video.fps));
      const inK = kfAt(kfs, inT, fd * 0.5);
      const outK = outAtEnd ? null : kfAt(kfs, outT, fd * 0.5);
      const audioCopy = !audioMod && inK && (outK || outAtEnd);
      const how = fitCrop.mode === 'fill'
        ? 'Crop & fill: the cropped area is scaled to fill the frame. This clip is re-encoded.'
        : `Crop & fit: the cropped area stays at its original size and the border is filled with ${fitCrop.color}. This clip is re-encoded.`;
      placeGap();
      parts.push({
        ...base, type: 'piece', kind: 'crop', in: inT, out: outT, frames, duration: frames / pr.video.fps,
        inKf: audioCopy ? inK : null, outKf: audioCopy ? (outK || null) : null,
        videoMode: 'encode', audioMode: audioCopy ? 'copy' : 'encode',
        reason: audioCopy ? `${how} Audio is stream-copied.` : `${how} Audio is re-encoded because the cut is not on a keyframe, or mute/volume is set.`,
      });
      continue;
    }

    const inK = kfAt(kfs, inT, fd * 0.5);
    const outK = outAtEnd ? null : kfAt(kfs, outT, fd * 0.5);
    const segs = [];
    if (inK && (outK || outAtEnd)) {
      segs.push({ mode: 'copy', a: inK.pts, b: outAtEnd ? endT : outK.pts, inK, outK });
    } else {
      // Frame-accurate (smart) cut: re-encode only the partial GOPs at the boundaries.
      const startK = inK || kfs.find((k) => k.pts > inT + fd * 0.5);
      let endK = null;
      if (!outK && !outAtEnd) {
        for (let i = kfs.length - 1; i >= 0; i--) if (kfs[i].pts < outT - fd * 0.5) { endK = kfs[i]; break; }
      }
      const copyEnd = outK || outAtEnd ? (outAtEnd ? endT : outK.pts) : endK && endK.pts;
      if (!startK || copyEnd == null || copyEnd <= startK.pts + fd * 0.5) {
        segs.push({ mode: 'encode', a: inT, b: outT });
      } else {
        if (!inK) segs.push({ mode: 'encode', a: inT, b: startK.pts });
        segs.push({ mode: 'copy', a: startK.pts, b: copyEnd, inK: startK, outK: outK || (outAtEnd ? null : endK) });
        if (!outK && !outAtEnd) segs.push({ mode: 'encode', a: endK.pts, b: outT });
      }
    }

    placeGap();
    for (const s of segs) {
      if (s.mode === 'copy') {
        const bytes = (s.outK ? s.outK.bytes : kf.totalBytes) - s.inK.bytes;
        const p = {
          ...base, in: s.a, out: s.b, duration: s.b - s.a, inKf: s.inK, outKf: s.outK || null,
          expectedBytes: bytes, videoMode: 'copy',
        };
        if (!audioMod) {
          parts.push({ ...p, type: 'copy', kind: 'copy', audioMode: 'copy', reason: 'Stream copy (lossless).' });
        } else {
          parts.push({
            ...p, type: 'piece', kind: 'audio', audioMode: 'encode',
            reason: muted
              ? 'Muted: video stream-copied (bit-identical), silent audio track generated.'
              : `Volume ${pct(volume)}: video stream-copied (bit-identical), audio re-encoded.`,
          });
        }
      } else {
        const frames = Math.max(1, Math.round((s.b - s.a) * pr.video.fps));
        if (!C.canReencodeTo(ref, null)) {
          errors.push(`${label}: frame-accurate cut needs ${C.codecLabel(ref.vcodec)} re-encoding, which is not supported. Turn off "Frame-accurate" and re-trim to keyframes.`);
          continue;
        }
        parts.push({
          ...base, type: 'piece', kind: 'smartcut', in: s.a, out: s.b, frames, duration: frames / pr.video.fps,
          videoMode: 'encode', audioMode: 'encode',
          reason: `Frame-accurate cut: ${frames} frame${frames === 1 ? '' : 's'} re-encoded at the cut boundary. Not lossless.`,
        });
      }
    }
  }

  const withOverlays = await applyOverlays(parts, project.overlays || []);

  // Merge adjacent copy ranges of the same file (e.g. a split that was not deleted).
  const merged = [];
  for (const p of withOverlays) {
    const prev = merged[merged.length - 1];
    if (prev && prev.type === 'copy' && p.type === 'copy' && prev.path === p.path && prev.outKf && p.inKf
      && Math.abs(prev.outKf.pts - p.inKf.pts) < 1e-6) {
      prev.out = p.out;
      prev.outKf = p.outKf;
      prev.duration += p.duration;
      prev.expectedBytes += p.expectedBytes;
      prev.clipIds = [...new Set([...prev.clipIds, ...p.clipIds])];
      if (!prev.label.includes(p.label)) prev.label = `${prev.label} + ${p.label}`;
      continue;
    }
    merged.push({ ...p });
  }
  let t = 0;
  merged.forEach((p, i) => { p.id = `p${i}`; p.start = t; t += p.duration; });

  if (!refProbe && !errors.length) errors.push('The clip that defines the project format is no longer available.');

  // Crop & remove is a header flag on the finished file, so every clip must come out the same size.
  // A per-clip crop of any kind turns the project-wide crop off.
  let outputCrop = null;
  let cropExact = false;
  if (ref && !errors.length) {
    const videos = clips.filter((c) => c.kind !== 'image');
    // Remove is applied to the finished (project-sized) picture. Fit and fill are applied to the
    // source frame, so they are only checked for "is a crop set", not against the project size.
    const visuals = videos.map((c) => {
      if (!c.crop) return null;
      const mode = c.crop.mode === 'fit' || c.crop.mode === 'fill' ? c.crop.mode : 'remove';
      const W = mode === 'remove' ? ref.width : 100000;
      const H = mode === 'remove' ? ref.height : 100000;
      return normalizeCrop({ ...c.crop, mode }, W, H);
    });
    const bad = visuals.find((v) => v && v.error);
    if (bad) errors.push(bad.error);
    else if (visuals.some((v) => v && !v.error)) {
      const removes = visuals.filter((v) => v && !v.error && v.mode === 'remove');
      const other = visuals.some((v) => v && !v.error && v.mode !== 'remove');
      const bare = visuals.some((v) => !v);
      const uniform = removes.length > 0 && removes.every((v) => sameCrop(v, removes[0]));
      if (removes.length && (other || bare || !uniform)) {
        errors.push('Crop & remove on a single clip changes its picture size, so it cannot be joined losslessly with clips that are cropped differently (or not cropped). Set the same Crop & remove on every video clip, or use Crop & fit / Crop & fill on this clip — those re-encode it and keep the project size. Crop all is turned off while any clip has its own crop.');
      } else if (uniform) {
        outputCrop = removes[0];
        warnings.push(`Crop & remove: the video is cut to ${outputCrop.width}×${outputCrop.height}. Frames are not re-encoded.`);
      }
    } else if (!(project.crop && (project.crop.mode === 'fit' || project.crop.mode === 'fill'))) {
      const global = normalizeCrop({ ...(project.crop || {}), mode: 'remove' }, ref.width, ref.height);
      if (global && global.error) errors.push(`Crop all: ${global.error}`);
      else if (global) {
        outputCrop = global;
        warnings.push(`Crop all: the video is cut to ${outputCrop.width}×${outputCrop.height} as it is saved. Frames are not re-encoded.`);
      }
    }
    if (outputCrop && ref.vcodec !== 'h264' && ref.vcodec !== 'hevc') {
      cropExact = true;
      const msg = `Crop & remove: the video is cut to ${outputCrop.width}×${outputCrop.height}. The kept picture is unchanged.`;
      const i = warnings.findIndex((w) => /not re-encoded/.test(w));
      if (i >= 0) warnings[i] = msg;
      else warnings.push(msg);
    }
  }

  return {
    parts: merged,
    errors,
    warnings,
    duration: t,
    outputCrop,
    cropExact,
    lossless: merged.every((p) => p.videoMode === 'copy') && !cropExact,
    audioReencoded: merged.some((p) => p.videoMode === 'copy' && p.audioMode === 'encode'),
    refProbe,
    ref,
    suggestedExt: ref ? suggestExt(ref) : '.mp4',
  };
}

const fmtS = (s) => `${s.toFixed(2)} s`;

function describeOverlays(list) {
  const names = [...new Set(list.map((o) => o.label || o.kind))];
  return names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3}` : names.join(', ');
}

/**
 * Overlays (text, shapes, masks) are burned in. A part whose video is re-encoded anyway just gets
 * them composited. A stream-copied part is split at keyframes so that only the GOPs an overlay
 * touches are re-encoded; audio of those GOPs is still copied from the source.
 */
async function applyOverlays(parts, overlays) {
  const ovs = overlays.filter((o) => o && o.end - o.start > 1e-4);
  if (!ovs.length) return parts;
  const out = [];
  let tl = 0;
  for (const p of parts) {
    const S = tl;
    const E = tl + p.duration;
    tl = E;
    const hit = ovs.filter((o) => o.start < E - 1e-6 && o.end > S + 1e-6);
    if (!hit.length) { out.push(p); continue; }
    const rel = (s0, dur) => hit
      .filter((o) => o.start < s0 + dur - 1e-6 && o.end > s0 + 1e-6)
      .map((o) => ({ id: o.id, kind: o.kind, label: o.label, mask: o.mask || null, a: Math.max(0, o.start - s0), b: Math.min(dur, o.end - s0) }));

    if (p.videoMode === 'encode') {
      const list = rel(S, p.duration);
      out.push({ ...p, overlays: list, reason: `${p.reason} Includes ${describeOverlays(list)}.` });
      continue;
    }

    const kf = await cache.getKeyframes(p.path);
    const { fd } = p;
    // Cut points available inside this part: its own ends plus every keyframe in between.
    const pts = [{ pts: p.in, kf: p.inKf }];
    for (const k of kf.keyframes) if (k.pts > p.in + fd * 0.5 && k.pts < p.out - fd * 0.5) pts.push({ pts: k.pts, kf: k });
    pts.push({ pts: p.out, kf: p.outKf || null });

    const ranges = hit.map((o) => {
      const a = p.in + Math.max(0, o.start - S);
      const b = p.in + Math.min(p.duration, o.end - S);
      let lo = 0;
      for (let i = 0; i < pts.length - 1; i++) if (pts[i].pts <= a + 1e-4) lo = i;
      let hi = pts.length - 1;
      for (let i = pts.length - 1; i > lo; i--) if (pts[i].pts >= b - 1e-4) hi = i;
      return [lo, hi];
    }).sort((x, y) => x[0] - y[0]);
    const mergedR = [];
    for (const r of ranges) {
      const last = mergedR[mergedR.length - 1];
      if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
      else mergedR.push([...r]);
    }

    const pushCopy = (i0, i1) => {
      if (i1 <= i0) return;
      const A = pts[i0];
      const B = pts[i1];
      out.push({
        ...p, in: A.pts, out: B.pts, duration: B.pts - A.pts, inKf: A.kf, outKf: B.kf,
        expectedBytes: (B.kf ? B.kf.bytes : kf.totalBytes) - A.kf.bytes,
      });
    };
    let cur = 0;
    for (const [lo, hi] of mergedR) {
      pushCopy(cur, lo);
      const A = pts[lo];
      const B = pts[hi];
      const frames = Math.max(1, Math.round((B.pts - A.pts) / fd));
      const D = frames * fd;
      const list = rel(S + (A.pts - p.in), D);
      out.push({
        ...p, type: 'piece', kind: 'overlay', in: A.pts, out: B.pts, inKf: A.kf, outKf: B.kf, frames, duration: D,
        expectedBytes: undefined, videoMode: 'encode', overlays: list,
        label: `${p.label} · ${describeOverlays(list)}`,
        reason: `Text / graphics burned in: ${fmtS(D)} of video re-encoded (keyframe-aligned, CRF 14), ${p.audioMode === 'copy' ? 'audio stream-copied' : 'audio re-encoded'}. The rest of the clip is stream-copied.`,
      });
      cur = hi;
    }
    pushCopy(cur, pts.length - 1);
  }
  return out;
}

function serializePlan(plan) {
  return {
    errors: plan.errors,
    warnings: plan.warnings,
    duration: plan.duration,
    lossless: plan.lossless,
    audioReencoded: plan.audioReencoded,
    suggestedExt: plan.suggestedExt,
    parts: plan.parts.map((p) => ({
      id: p.id, kind: p.kind, type: p.type, label: p.label, srcName: p.srcName, clipIds: p.clipIds,
      start: p.start, duration: p.duration, in: p.in, out: p.out,
      videoMode: p.videoMode, audioMode: p.audioMode, reason: p.reason,
      overlays: (p.overlays || []).map((o) => ({ id: o.id, label: o.label })),
    })),
    outputCrop: plan.outputCrop || null,
    cropExact: !!plan.cropExact,
  };
}

/** Crop & fit keeps the cropped pixels at 1:1 and pads; crop & fill scales them to cover the frame. */
function cropFilters(crop, W, H) {
  if (!crop || crop.mode === 'remove') return [];
  const cut = `crop=${crop.width}:${crop.height}:${crop.left}:${crop.top}`;
  if (crop.mode === 'fill') {
    return [cut, `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos`, `crop=${W}:${H}`];
  }
  const col = (crop.color || '#000000').replace('#', '0x');
  return [cut, `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${col}`];
}

// ---------------------------------------------------------------------------------------------
// Pieces (segments that need processing)
// ---------------------------------------------------------------------------------------------

const X264_PROFILES = {
  High: 'high', Main: 'main', Baseline: 'baseline', 'Constrained Baseline': 'baseline',
  'High 10': 'high10', 'High 4:2:2': 'high422', 'High 4:4:4 Predictive': 'high444',
};

function gpuCanMatch(rv) {
  const pix = String(rv.pixFmt || '').replace('yuvj', 'yuv');
  if (pix !== 'yuv420p') return false;
  if (/10|4:2:2|4:4:4|422|444/i.test(rv.profile || '')) return false;
  return rv.codec === 'h264' || rv.codec === 'hevc' || rv.codec === 'av1';
}

function videoEncodeArgs(rv, ext, gpu) {
  const a = [];
  // Match the B-frame reorder depth of the source so DTS stay monotonic across joins.
  const delay = rv.hasBFrames || 0;
  const bf = delay === 0 ? 0 : delay === 1 ? 2 : 3;
  const hwName = gpu && gpuCanMatch(rv) ? gpu[rv.codec] : null;
  if (rv.codec === 'h264') {
    const prof = X264_PROFILES[rv.profile];
    const profile = prof && ['baseline', 'main', 'high'].includes(prof) ? prof : 'high';
    const hw = hwName && encodeArgs('h264', hwName, { profile, bf });
    if (hw) a.push(...hw);
    else {
      a.push('-c:v', 'libx264', '-crf', '14', '-preset', 'slow');
      if (prof) a.push('-profile:v', prof);
      const xbf = delay === 0 ? 'bframes=0' : delay === 1 ? 'bframes=2:b-pyramid=none' : 'bframes=3:b-pyramid=normal';
      a.push('-x264-params', xbf);
    }
  } else if (rv.codec === 'hevc') {
    const hw = hwName && encodeArgs('hevc', hwName, { profile: 'main', bf });
    if (hw) a.push(...hw);
    else {
      a.push('-c:v', 'libx265', '-crf', '14', '-preset', 'slow');
      const xbf = delay === 0 ? 'bframes=0' : delay === 1 ? 'bframes=2:b-pyramid=0' : 'bframes=4';
      a.push('-x265-params', `log-level=error:${xbf}`);
    }
    if (rv.tag === 'hvc1' && CONTAINERS[ext].mov) a.push('-tag:v', 'hvc1');
  } else if (rv.codec === 'av1') {
    const hw = hwName && encodeArgs('av1', hwName, { profile: 'main', bf });
    if (hw) a.push(...hw);
    else a.push('-c:v', 'libaom-av1', '-crf', '18', '-cpu-used', '6', '-row-mt', '1');
  } else {
    throw new Error(`Re-encoding ${rv.codec} is not supported.`);
  }
  a.push('-pix_fmt', hwName && String(rv.pixFmt).startsWith('yuvj') ? 'yuv420p' : rv.pixFmt);
  const known = (v) => v && v !== 'unknown';
  if (known(rv.colorRange)) a.push('-color_range', rv.colorRange);
  if (known(rv.colorSpace)) a.push('-colorspace', rv.colorSpace);
  if (known(rv.colorPrimaries)) a.push('-color_primaries', rv.colorPrimaries);
  if (known(rv.colorTransfer)) a.push('-color_trc', rv.colorTransfer);
  if (CONTAINERS[ext].mov && rv.timeBase) {
    const den = Number(String(rv.timeBase).split('/')[1]);
    if (den > 0) a.push('-video_track_timescale', String(den));
  }
  return a;
}

const AUDIO_ENC = {
  aac: ['aac', '256k'], opus: ['libopus', '256k'], mp3: ['libmp3lame', '256k'], ac3: ['ac3', '448k'],
  eac3: ['eac3', '448k'], flac: ['flac', null], alac: ['alac', null],
  pcm_s16le: ['pcm_s16le', null], pcm_s24le: ['pcm_s24le', null], pcm_f32le: ['pcm_f32le', null],
};

function audioEncodeArgs(refAudio) {
  const a = [];
  refAudio.forEach((ra, j) => {
    const enc = AUDIO_ENC[ra.codec];
    if (!enc) throw new Error(`Re-encoding audio codec ${ra.codec} is not supported.`);
    a.push(`-c:a:${j}`, enc[0]);
    if (enc[1]) a.push(`-b:a:${j}`, enc[1]);
    a.push(`-ar:a:${j}`, String(ra.sampleRate), `-ac:a:${j}`, String(ra.channels));
  });
  return a;
}

function layoutOf(ra) {
  if (ra.channelLayout && !/unknown/.test(ra.channelLayout)) return ra.channelLayout.replace(/\(.*\)/, '');
  return { 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' }[ra.channels] || 'stereo';
}

function atempoChain(speed) {
  const f = [];
  let s = speed;
  while (s > 2.0001) { f.push('atempo=2'); s /= 2; }
  while (s < 0.4999) { f.push('atempo=0.5'); s /= 0.5; }
  if (Math.abs(s - 1) > 1e-6) f.push(`atempo=${s.toFixed(6)}`);
  return f;
}

/** Audio filter chains for all reference audio tracks; input `inIdx` provides source audio. */
function audioGraph(part, refAudio, srcAudioCount, inIdx, D) {
  return refAudio.map((ra, j) => {
    const lay = layoutOf(ra);
    if (part.muted || j >= srcAudioCount || inIdx == null) {
      return `anullsrc=r=${ra.sampleRate}:cl=${lay},atrim=end=${f6(D)}[a${j}]`;
    }
    const f = ['asetpts=PTS-STARTPTS', ...atempoChain(part.speed || 1)];
    if (Math.abs((part.volume ?? 1) - 1) > 1e-6) f.push(`volume=${part.volume.toFixed(4)}`);
    f.push(`aformat=sample_rates=${ra.sampleRate}:channel_layouts=${lay}`, 'apad', `atrim=end=${f6(D)}`);
    return `[${inIdx}:a:${j}]${f.join(',')}[a${j}]`;
  });
}

/** A still image as a looping video input (image2 without pattern expansion, so '%' in paths is safe). */
function imageInput(file, rate, D) {
  return ['-f', 'image2', '-pattern_type', 'none', '-loop', '1', '-framerate', rate, '-t', f6(D + 1), '-thread_queue_size', '512', '-i', file];
}

/** RGB→YUV conversion matching the source's colour matrix and range (swscale defaults to BT.601). */
function colorConv(rv) {
  const M = { bt709: 'bt709', smpte170m: 'bt601', bt470bg: 'bt601', bt2020nc: 'bt2020', bt2020c: 'bt2020', fcc: 'fcc', smpte240m: 'smpte240m' };
  const m = M[rv.colorSpace] || (rv.height >= 720 ? 'bt709' : 'bt601');
  const full = rv.colorRange === 'pc' || /^yuvj/.test(rv.pixFmt || '');
  return `out_color_matrix=${m}:out_range=${full ? 'pc' : 'tv'}`;
}

function yuva8(pixFmt) {
  if (/444/.test(pixFmt)) return 'yuva444p';
  if (/422/.test(pixFmt)) return 'yuva422p';
  return 'yuva420p';
}

function quote(p) {
  return `'${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;
}

function concatList(entries, which) {
  const lines = ['ffconcat version 1.0'];
  for (const e of entries) {
    const own = which === 'a' && e.aFile;
    lines.push(`file ${quote(own ? e.aFile : e.file)}`);
    const inp = own ? e.aInpoint : e.inpoint;
    if (inp != null) lines.push(`inpoint ${f6(inp)}`);
    const op = which === 'a' ? e.aOut : e.vOut;
    if (op != null) lines.push(`outpoint ${f6(op)}`);
    lines.push(`duration ${f6(e.duration)}`);
  }
  return `${lines.join('\n')}\n`;
}

async function renderPiece(part, ctx) {
  const { refProbe, ext, tmpDir, job } = ctx;
  const rv = refProbe.video;
  const refAudio = refProbe.audio;
  const isImage = part.kind === 'image';
  const isGap = part.kind === 'gap';
  const src = (isImage || isGap) ? null : await cache.getProbe(part.path);
  const out = path.join(tmpDir, `${part.id}_${part.kind}${ext}`);
  const D = part.duration;
  const common = ['-hide_banner', '-nostdin', '-y', '-v', 'warning', '-stats'];
  let args;

  if (part.videoMode === 'copy') {
    // Video comes from the concat demuxer with exactly the same in/outpoint rules as the final join,
    // so the packets are bit-identical; only the audio is generated / re-encoded.
    const one = path.join(tmpDir, `${part.id}_video.txt`);
    await fsp.writeFile(one, concatList([{
      file: part.path, inpoint: part.inKf.pts + EPS, vOut: part.outKf ? part.outKf.dts - EPS : null, duration: D,
    }], 'v'), 'utf8');
    args = [...common, '-f', 'concat', '-safe', '0', '-auto_convert', '0', '-i', one];
    const needSrcAudio = !part.muted && src.audio.length > 0;
    if (needSrcAudio) args.push('-ss', f6(part.in), '-t', f6(D), '-i', part.path);
    const graph = audioGraph(part, refAudio, src.audio.length, needSrcAudio ? 1 : null, D);
    args.push('-filter_complex', graph.join(';'), '-map', '0:v:0');
    refAudio.forEach((_, j) => args.push('-map', `[a${j}]`));
    args.push('-c:v', 'copy', ...audioEncodeArgs(refAudio));
  } else {
    const W = rv.width;
    const H = rv.height;
    const rate = rv.fpsStr && !/^0\//.test(rv.fpsStr) ? rv.fpsStr : String(rv.fps);
    const conv = colorConv(rv);
    const vf = [];
    if (isGap) {
      vf.push(`format=${rv.pixFmt}`, 'setsar=1', 'setpts=PTS-STARTPTS');
      args = [...common, '-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${rate}:d=${f6(D + 0.5)}`];
    } else if (isImage) {
      const fit = part.fit === 'cover'
        ? [`scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos:${conv}`, `format=${rv.pixFmt}`, `crop=${W}:${H}`]
        : [`scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos:${conv}`, `format=${rv.pixFmt}`, `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`];
      vf.push(...fit, 'setsar=1', 'setpts=PTS-STARTPTS');
      args = [...common, ...imageInput(part.path, rate, D)];
    } else {
      const sfd = 1 / src.video.fps;
      vf.push(part.speed !== 1 ? `setpts=(PTS-STARTPTS)/${part.speed}` : 'setpts=PTS-STARTPTS');
      if (part.crop && part.crop.mode === 'fill') {
        vf.push(...cropFilters(part.crop, W, H));
      } else if (part.kind === 'compat') {
        if (part.crop) vf.push(`crop=${part.crop.width}:${part.crop.height}:${part.crop.left}:${part.crop.top}`);
        const col = part.crop ? (part.crop.color || '#000000').replace('#', '0x') : 'black';
        vf.push(
          `scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos`,
          `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${col}`,
          'setsar=1',
        );
      } else if (part.crop) {
        vf.push(...cropFilters(part.crop, W, H), 'setsar=1');
      }
      if (part.kind === 'speed' || part.kind === 'compat') vf.push(`fps=${rate}`);
      // Start a quarter frame early so ffprobe's rounded timestamp never drops the first frame.
      args = [...common, '-ss', f6(Math.max(0, part.in - sfd / 4)), '-t', f6(part.out - part.in), '-i', part.path];
    }
    const graph = [`[0:v:0]${vf.join(',')}[b0]`];
    let cur = 'b0';
    (part.overlays || []).forEach((o, k) => {
      const file = ctx.overlayFiles && ctx.overlayFiles[o.id];
      if (!file) throw new Error(`Missing rendered image for overlay "${o.label || o.id}".`);
      args.push(...imageInput(file, rate, D));
      const inp = `${k + 1}:v`;
      const fdo = 1 / rv.fps;
      const en = `enable='gte(t,${f6(o.a - fdo / 4)})*lt(t,${f6(o.b - fdo / 4)})'`;
      const next = `b${k + 1}`;
      if (o.mask) {
        const amt = Math.max(1, o.mask.amount || 12);
        const eff = o.mask.type === 'pixelate'
          ? `format=yuv444p,scale=${Math.max(1, Math.round(W / amt))}:${Math.max(1, Math.round(H / amt))}:flags=area,scale=${W}:${H}:flags=neighbor`
          : `gblur=sigma=${amt.toFixed(2)}`;
        graph.push(
          `[${cur}]split[m${k}a][m${k}b]`,
          `[m${k}b]${eff},format=${yuva8(rv.pixFmt)}[m${k}e]`,
          `[${inp}]format=rgba,alphaextract[m${k}k]`,
          `[m${k}e][m${k}k]alphamerge[m${k}m]`,
          `[m${k}a][m${k}m]overlay=0:0:format=auto:${en}[${next}]`,
        );
      } else {
        graph.push(
          `[${inp}]scale=${conv},format=${yuva8(rv.pixFmt)}[o${k}]`,
          `[${cur}][o${k}]overlay=0:0:format=auto:${en}[${next}]`,
        );
      }
      cur = next;
    });
    graph.push(`[${cur}]format=${rv.pixFmt}[v]`);
    const withAudio = part.audioMode === 'encode';
    const silent = isImage || isGap;
    if (withAudio) graph.push(...audioGraph(part, refAudio, silent ? 0 : src.audio.length, silent ? null : 0, D));
    args.push('-filter_complex', graph.join(';'), '-map', '[v]');
    if (withAudio) refAudio.forEach((_, j) => args.push('-map', `[a${j}]`));
    args.push(...videoEncodeArgs(rv, ext, ctx.gpu), '-frames:v', String(part.frames));
    if (withAudio) args.push(...audioEncodeArgs(refAudio)); else args.push('-an');
  }
  args.push('-f', CONTAINERS[ext].muxer, out);

  const log = [];
  await run(ffmpegPath, args, {
    job,
    onStderrLine: (l) => {
      const t = parseTime(l);
      if (t != null) ctx.onPieceProgress(Math.min(1, Math.max(0, t / D)));
      else log.push(l);
    },
  });

  const pp = await media.probe(out);
  const grid = refAudio.length && part.audioMode === 'encode' ? await media.audioGrid(out) : null;
  const videoBytes = part.videoMode === 'copy'
    ? part.expectedBytes
    : (pp.video.bitRate ? (pp.video.bitRate * D) / 8 : pp.size);
  return { file: out, probe: pp, grid, videoBytes, log };
}

// ---------------------------------------------------------------------------------------------
// Audio outpoints
// ---------------------------------------------------------------------------------------------

/**
 * The video list cuts at the keyframe DTS (so no frame of the next GOP leaks in with B-frames).
 * Audio comes from a second concat input over the same files. Its outpoints are chosen per
 * entry so that the cumulative audio length tracks the video timeline within half an audio frame,
 * avoiding both overlaps (non-monotonic DTS) and drift across many joins.
 */
function assignAudioOutpoints(entries) {
  const leads = entries.map((e) => {
    if (!e.grid) return 0;
    const g = e.grid;
    let first = g.start;
    if (e.aSeekRef != null) {
      const k = Math.floor((e.aSeekRef - g.start) / g.frameDur + 1e-6);
      if (k > 0) first = g.start + k * g.frameDur;
    }
    e.aFirst = first;
    return e.inp - first;
  });
  let aEnd = -leads[0];
  let T = 0;
  entries.forEach((e, i) => {
    T += e.duration;
    const target = T - (i + 1 < entries.length ? leads[i + 1] : 0);
    if (!e.grid || !e.grid.uniform) {
      e.aOut = e.vOut != null || e.aFile ? e.inp + e.duration : null;
      aEnd = target;
      return;
    }
    const fdA = e.grid.frameDur;
    const n = Math.max(1, Math.round((target - aEnd) / fdA));
    aEnd += n * fdA;
    e.aOut = e.aFirst + (n - 0.5) * fdA;
  });
}

// The crop bitstream filter replaces the SPS crop; it does not add to it. Encoder padding
// (1080 stored as 1088, for example) is already a crop, so a requested crop has to be added
// to those offsets or the picture comes out a few pixels too tall.
const headerCropCache = new Map();

function cropUnit(pixFmt) {
  const fmt = pixFmt || '';
  if (fmt.includes('420')) return { x: 2, y: 2 };
  if (fmt.includes('422')) return { x: 2, y: 1 };
  return { x: 1, y: 1 };
}

function headerCrop(filePath, pixFmt) {
  const hit = headerCropCache.get(filePath);
  if (hit) return hit;
  const pending = (async () => {
    const { stderr } = await run(ffmpegPath, [
      '-hide_banner', '-v', 'info', '-i', filePath,
      '-map', '0:v:0', '-c', 'copy', '-frames:v', '1',
      '-bsf:v', 'trace_headers', '-f', 'null', '-',
    ]);
    const raw = { left: 0, right: 0, top: 0, bottom: 0 };
    const re = /(?:frame_crop|conf_win)_(left|right|top|bottom)_offset\s+\d+\s*=\s*(-?\d+)/g;
    let m;
    while ((m = re.exec(stderr))) raw[m[1]] = Number(m[2]);
    const unit = cropUnit(pixFmt);
    return {
      left: raw.left * unit.x, right: raw.right * unit.x,
      top: raw.top * unit.y, bottom: raw.bottom * unit.y,
    };
  })();
  headerCropCache.set(filePath, pending);
  return pending;
}

// ---------------------------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------------------------

function samePath(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

async function concatEntries(plan, pieceInfo) {
  const hasAudio = plan.ref.audio.length > 0;
  const entries = [];
  for (const p of plan.parts) {
    if (p.type === 'copy') {
      const pr = await cache.getProbe(p.path);
      entries.push({
        file: p.path, inpoint: p.inKf.pts + EPS, vOut: p.outKf ? p.outKf.dts - EPS : null, duration: p.duration,
        aSeekRef: p.inKf.dts, inp: p.inKf.pts, grid: hasAudio ? await cache.getGrid(p.path) : null,
        hash: pr.video.extradataHash,
      });
    } else if (p.audioMode === 'copy' && p.inKf && !pieceInfo[p.id]) {
      // Audio extract does not render pieces whose audio is copied straight from the source.
      entries.push({
        file: p.path, inpoint: p.inKf.pts + EPS, vOut: null, duration: p.duration,
        aFile: p.path, aInpoint: p.inKf.pts + EPS, aSeekRef: p.inKf.dts, inp: p.inKf.pts,
        grid: hasAudio ? await cache.getGrid(p.path) : null, hash: null,
      });
    } else {
      const info = pieceInfo[p.id];
      const vStart = info.probe.video.startTime || 0;
      const e = {
        file: info.file, inpoint: vStart > 0.0005 ? vStart + EPS : null, vOut: null, duration: p.duration,
        aSeekRef: null, inp: vStart, grid: info.grid, hash: info.probe.video.extradataHash,
      };
      if (p.audioMode === 'copy' && p.inKf) {
        Object.assign(e, {
          aFile: p.path, aInpoint: p.inKf.pts + EPS, aSeekRef: p.inKf.dts, inp: p.inKf.pts,
          grid: hasAudio ? await cache.getGrid(p.path) : null,
        });
      }
      entries.push(e);
    }
  }
  if (hasAudio) assignAudioOutpoints(entries);
  return entries;
}

/**
 * Runs the full export. onProgress({ stage, fraction, detail }).
 * Never writes next to or over a source: output goes to a temporary name in the target folder and
 * is renamed only after ffmpeg succeeded.
 */
async function exportProject(project, outPath, { onProgress = () => {}, job, keepTemp = false, assets = {} } = {}) {
  const plan = await buildPlan(project);
  if (plan.errors.length) throw new Error(plan.errors.join('\n'));
  const C = await compat();
  const ext = path.extname(outPath).toLowerCase();
  if (!CONTAINERS[ext]) throw new Error(`Unsupported output format "${ext}". Use .mp4, .mov or .mkv.`);
  if (!containerSupports(ext, plan.ref)) {
    throw new Error(`${CONTAINERS[ext].label} cannot hold ${C.codecLabel(plan.ref.vcodec)} + ${plan.ref.audio.map((a) => C.codecLabel(a.codec)).join('/') || 'no audio'} without re-encoding. Choose ${suggestExt(plan.ref).slice(1).toUpperCase()}.`);
  }
  const sources = [...new Set(plan.parts.map((p) => p.path))];
  if (sources.some((s) => samePath(s, outPath))) throw new Error('The output file must not be one of the source files.');

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lossless-studio-'));
  const tmpOut = path.join(path.dirname(outPath), `${path.basename(outPath, ext)}.exporting${ext}`);
  const started = Date.now();
  const pieces = plan.parts.filter((p) => p.type === 'piece');
  const weight = (p) => (p.videoMode === 'encode' ? p.duration * 4 : p.duration * 0.15);
  const finalWeight = (plan.cropExact ? plan.duration * 4 : plan.duration * 0.1) + 0.5;
  const totalWeight = pieces.reduce((s, p) => s + weight(p), 0) + finalWeight;
  let doneWeight = 0;
  const pieceInfo = {};
  const ffLog = [];
  const WHAT = {
    smartcut: 'Re-encoding cut boundary', compat: 'Re-encoding to match format', image: 'Encoding image',
    overlay: 'Rendering text & graphics', crop: 'Cropping clip',
  };

  try {
    const overlayFiles = {};
    let n = 0;
    for (const p of pieces) {
      for (const o of p.overlays || []) {
        if (overlayFiles[o.id]) continue;
        const data = assets[o.id];
        if (!data) throw new Error(`The image for overlay "${o.label || o.id}" was not provided.`);
        const f = path.join(tmpDir, `overlay_${++n}.png`);
        await fsp.writeFile(f, Buffer.from(data));
        overlayFiles[o.id] = f;
      }
    }
    const needsGpu = pieces.some((p) => p.videoMode === 'encode');
    const gpu = needsGpu ? await gpuEncoders() : { h264: null, hevc: null, av1: null };
    const gpuWho = vendor(gpu[plan.refProbe.video.codec]);
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i];
      const w = weight(p);
      const what = p.kind === 'audio' ? (p.muted ? 'Generating silent audio' : 'Re-encoding audio')
        : p.kind === 'speed' ? `Re-encoding speed ${p.speed}×` : WHAT[p.kind] || 'Re-encoding';
      const onGpu = p.videoMode === 'encode' && gpuWho ? ` on ${gpuWho}` : '';
      onProgress({ stage: 'pieces', fraction: doneWeight / totalWeight, detail: `${what}${onGpu} — ${p.label} (${i + 1}/${pieces.length})` });
      pieceInfo[p.id] = await renderPiece(p, {
        refProbe: plan.refProbe, ext, tmpDir, job, overlayFiles, gpu,
        onPieceProgress: (f) => onProgress({ stage: 'pieces', fraction: (doneWeight + f * w) / totalWeight, detail: `${what}${onGpu} — ${p.label} (${i + 1}/${pieces.length})` }),
      });
      ffLog.push(...pieceInfo[p.id].log);
      doneWeight += w;
    }

    const hasAudio = plan.ref.audio.length > 0;
    const entries = await concatEntries(plan, pieceInfo);
    // Byte-exact packets when every part shares the same codec headers; otherwise let the concat
    // demuxer put SPS/PPS in-band (h264_mp4toannexb) so decoders switch headers at the join.
    const autoConvert = entries.some((e) => !e.hash || e.hash !== entries[0].hash);
    const vList = path.join(tmpDir, 'video.txt');
    const aList = path.join(tmpDir, 'audio.txt');
    await fsp.writeFile(vList, concatList(entries, 'v'), 'utf8');
    if (hasAudio) await fsp.writeFile(aList, concatList(entries, 'a'), 'utf8');

    const args = ['-hide_banner', '-nostdin', '-y', '-v', 'warning', '-stats',
      '-f', 'concat', '-safe', '0', '-auto_convert', autoConvert ? '1' : '0', '-fflags', '+genpts', '-i', vList];
    if (hasAudio) args.push('-f', 'concat', '-safe', '0', '-auto_convert', '0', '-fflags', '+genpts', '-i', aList);
    args.push('-map', '0:v:0');
    if (hasAudio) args.push('-map', '1:a');
    const joinDetail = plan.cropExact ? 'Cutting the edges' : 'Joining (stream copy)';
    if (plan.cropExact) {
      const c = plan.outputCrop;
      const rv = plan.refProbe.video;
      args.push('-vf', `crop=${c.width}:${c.height}:${c.left}:${c.top}`);
      args.push('-c:v', 'libaom-av1', '-aom-params', 'lossless=1', '-cpu-used', '8', '-row-mt', '1', '-tile-columns', '2', '-tile-rows', '1');
      args.push('-pix_fmt', rv.pixFmt || 'yuv420p');
      if (hasAudio) args.push('-c:a', 'copy');
      args.push('-avoid_negative_ts', 'make_zero');
    } else {
      args.push('-c', 'copy', '-avoid_negative_ts', 'make_zero');
      if (plan.outputCrop) {
        const codec = plan.refProbe.video.codec;
        const bsf = codec === 'hevc' ? 'hevc_metadata' : 'h264_metadata';
        const c = plan.outputCrop;
        const ex = await headerCrop(plan.refProbe.path, plan.refProbe.video.pixFmt);
        // Header crop: the frames are copied unchanged and the picture simply becomes smaller.
        args.push('-bsf:v', `${bsf}=crop_left=${c.left + ex.left}:crop_right=${c.right + ex.right}:crop_top=${c.top + ex.top}:crop_bottom=${c.bottom + ex.bottom}`);
      }
    }
    if (CONTAINERS[ext].mov) args.push('-movflags', '+faststart');
    args.push('-f', CONTAINERS[ext].muxer, tmpOut);

    onProgress({ stage: 'join', fraction: doneWeight / totalWeight, detail: `${joinDetail}…` });
    await run(ffmpegPath, args, {
      job,
      onStderrLine: (l) => {
        const t = parseTime(l);
        if (t != null) {
          const f = Math.min(1, t / Math.max(0.001, plan.duration));
          onProgress({
            stage: 'join',
            fraction: (doneWeight + f * finalWeight) / totalWeight,
            detail: f > 0.995 && CONTAINERS[ext].mov ? 'Finalizing (moving index to the front)…' : `${joinDetail}…`,
          });
        } else {
          ffLog.push(l);
        }
      },
    });

    if (fs.existsSync(outPath)) await fsp.unlink(outPath);
    await fsp.rename(tmpOut, outPath);
    onProgress({ stage: 'verify', fraction: 1, detail: 'Verifying output with ffprobe…' });
    const verification = await verifyOutput(outPath, plan, pieceInfo);
    // Input #0 is the video list and only its video is mapped: audio tracks of rendered pieces appearing there are ignored.
    const benign = (l) => /Thread message queue blocking/.test(l)
      || /^\[in#0\/concat[^\]]*\] New audio stream/.test(l.trim())
      // OBS writes 4 padding bytes after the AVCC. The crop filter rewrites that header and
      // reports the padding; the cropped file still decodes and the kept pixels match.
      || /bytes left at end of AVCC header/.test(l);
    verification.ffmpegWarnings = ffLog.filter((l) => l.trim() && !/^\s*(frame|size)=/.test(l) && !benign(l)).slice(0, 50);
    verification.elapsedMs = Date.now() - started;
    verification.autoConvert = autoConvert;
    return { outPath, plan, verification, lists: { video: concatList(entries, 'v'), audio: hasAudio ? concatList(entries, 'a') : null } };
  } catch (e) {
    try { if (fs.existsSync(tmpOut)) await fsp.unlink(tmpOut); } catch { /* ignore */ }
    throw e;
  } finally {
    if (!keepTemp) await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------------------------

const kbps = (b) => (b ? `${(b / 1000).toFixed(0)} kb/s` : '—');
const mb = (b) => `${(b / 1048576).toFixed(2)} MB`;
const secs = (s) => `${s.toFixed(3)} s`;

async function verifyOutput(outPath, plan, pieceInfo) {
  const C = await compat();
  const o = await media.probe(outPath);
  const rv = plan.refProbe.video;
  const ov = o.video;

  let expVideo = 0;
  let expAudio = 0;
  let srcRateSum = 0;
  let srcRateDur = 0;
  for (const p of plan.parts) {
    const sp = await cache.getProbe(p.path);
    const info = pieceInfo[p.id];
    expVideo += p.type === 'copy' ? p.expectedBytes : info.videoBytes;
    const audioProbe = p.type === 'copy' || p.audioMode === 'copy' ? sp : info.probe;
    for (const a of audioProbe.audio) expAudio += ((a.bitRate || 0) * p.duration) / 8;
    if (p.kind !== 'image' && sp.video.bitRate) { srcRateSum += sp.video.bitRate * p.duration; srcRateDur += p.duration; }
  }
  const expVideoRate = (expVideo * 8) / plan.duration;
  const srcRate = srcRateDur ? srcRateSum / srcRateDur : null;
  const expSize = expVideo + expAudio;
  const rel = (a, b) => (b ? Math.abs(a - b) / b : 1);
  const tolDur = 3 / rv.fps + 0.06;
  const crop = plan.outputCrop;
  const expW = crop ? crop.width : rv.width;
  const expH = crop ? crop.height : rv.height;
  const ra = plan.refProbe.audio;
  const audioStr = (arr) => (arr.length ? arr.map((a) => `${C.codecLabel(a.codec)} ${a.sampleRate} Hz ${a.channels} ch`).join(' + ') : 'none');

  const checks = [
    { label: 'Video codec', source: `${C.codecLabel(rv.codec)} ${rv.profile}`, output: `${C.codecLabel(ov.codec)} ${ov.profile}`, ok: plan.cropExact ? ov.codec === rv.codec : ov.codec === rv.codec && ov.profile === rv.profile },
    {
      label: 'Resolution',
      source: crop ? `${rv.width}×${rv.height} cropped to ${expW}×${expH}` : `${rv.width}×${rv.height}`,
      output: `${ov.width}×${ov.height}`,
      ok: ov.width === expW && ov.height === expH,
    },
    { label: 'Frame rate', source: `${C.fpsLabel(rv.fps)} fps`, output: `${C.fpsLabel(ov.fps)} fps`, ok: Math.abs(ov.fps - rv.fps) < 0.01 },
    { label: 'Pixel format', source: rv.pixFmt, output: ov.pixFmt, ok: ov.pixFmt === rv.pixFmt },
    {
      label: 'Video bitrate',
      source: plan.cropExact ? 'kept picture unchanged' : `${kbps(srcRate)} (kept parts: ${kbps(expVideoRate)})`,
      output: kbps(ov.bitRate),
      ok: plan.cropExact ? !!ov.bitRate : (ov.bitRate ? rel(ov.bitRate, expVideoRate) < 0.03 : false),
    },
    { label: 'Duration', source: `${secs(plan.duration)} (timeline)`, output: secs(o.duration), ok: Math.abs(o.duration - plan.duration) <= tolDur },
    { label: 'Audio', source: audioStr(ra), output: audioStr(o.audio), ok: audioStr(ra) === audioStr(o.audio) },
    { label: 'File size', source: plan.cropExact ? 'kept picture unchanged' : `≈ ${mb(expSize)} (sum of kept parts)`, output: mb(o.size), ok: plan.cropExact ? o.size > 0 : rel(o.size, expSize) < 0.03 },
  ];

  const sources = [];
  for (const pth of [...new Set(plan.parts.map((p) => p.path))]) {
    const sp = await cache.getProbe(pth);
    const used = plan.parts.filter((p) => p.path === pth);
    const kept = used.reduce((s, p) => s + (p.out - p.in), 0);
    if (used.every((p) => p.kind === 'image')) {
      sources.push({
        name: sp.name, codec: `Image (${C.codecLabel(sp.video.codec)})`, resolution: `${sp.video.width}×${sp.video.height}`,
        fps: '—', bitrate: '—', duration: '—', kept: secs(kept),
      });
      continue;
    }
    sources.push({
      name: sp.name, codec: `${C.codecLabel(sp.video.codec)} ${sp.video.profile}`, resolution: `${sp.video.width}×${sp.video.height}`,
      fps: C.fpsLabel(sp.video.fps), bitrate: kbps(sp.video.bitRate), duration: secs(sp.duration), kept: secs(kept),
    });
  }

  const seg = (p) => ({ label: p.label, start: p.start, end: p.start + p.duration, reason: p.reason, kind: p.kind });
  return {
    lossless: plan.lossless,
    cropExact: !!plan.cropExact,
    reencoded: plan.parts.filter((p) => p.videoMode === 'encode').map(seg),
    audioReencoded: plan.parts.filter((p) => p.videoMode === 'copy' && p.audioMode === 'encode').map(seg),
    checks,
    allOk: checks.every((c) => c.ok),
    sources,
    output: {
      path: outPath, size: o.size, duration: o.duration, codec: ov.codec, profile: ov.profile,
      width: ov.width, height: ov.height, fps: ov.fps, bitRate: ov.bitRate,
    },
  };
}

/**
 * Packet-level proof: hashes every video packet of the output and of the kept source ranges
 * (normalised with *_mp4toannexb so in-band parameter sets compare equal) and checks that each
 * stream-copied part appears in the output as an identical, contiguous run of packets.
 */
async function packetHashes(file, untilSec, bsf, job) {
  const args = ['-v', 'error', '-copyts'];
  if (untilSec != null) args.push('-t', f6(untilSec));
  args.push('-i', file, '-map', '0:v:0', '-c', 'copy');
  if (bsf) args.push('-bsf:v', bsf);
  args.push('-f', 'framemd5', '-');
  let tb = 1;
  const rows = [];
  let rest = '';
  await run(ffmpegPath, args, {
    job,
    onStdoutData: (d) => {
      const lines = (rest + d.toString('utf8')).split(/\r?\n/);
      rest = lines.pop();
      for (const line of lines) {
        if (line.startsWith('#tb')) {
          const m = /(\d+)\/(\d+)/.exec(line);
          if (m) tb = Number(m[1]) / Number(m[2]);
        } else if (line && !line.startsWith('#')) {
          const c = line.split(',').map((s) => s.trim());
          rows.push({ pts: Number(c[2]) * tb, size: Number(c[4]), hash: c[5] });
        }
      }
    },
  });
  return rows;
}

async function deepVerify(plan, outPath, { job, onProgress = () => {} } = {}) {
  const codec = plan.refProbe.video.codec;
  const bsf = codec === 'h264' ? 'h264_mp4toannexb' : codec === 'hevc' ? 'hevc_mp4toannexb' : null;
  onProgress({ fraction: 0, detail: 'Hashing output packets…' });
  const out = await packetHashes(outPath, null, bsf, job);
  const copied = plan.parts.filter((p) => p.videoMode === 'copy');
  const byPath = new Map();
  for (const p of copied) byPath.set(p.path, Math.max(byPath.get(p.path) || 0, p.out + 2));
  const srcHashes = new Map();
  let i = 0;
  for (const [pth, until] of byPath) {
    onProgress({ fraction: (++i) / (byPath.size + 1), detail: `Hashing source packets: ${path.basename(pth)}` });
    srcHashes.set(pth, await packetHashes(pth, until, bsf, job));
  }
  const results = [];
  let ptr = 0;
  for (const p of plan.parts) {
    if (p.videoMode !== 'copy') {
      results.push({ label: p.label, kind: p.kind, status: 'reencoded', packets: 0 });
      continue;
    }
    const tol = p.fd / 2;
    const exp = srcHashes.get(p.path).filter((r) => r.pts >= p.in - tol && r.pts < p.out - tol);
    let j = -1;
    for (let k = ptr; k < out.length && exp.length; k++) if (out[k].hash === exp[0].hash) { j = k; break; }
    const ok = j >= 0 && exp.every((e, k) => out[j + k] && out[j + k].hash === e.hash);
    if (ok) ptr = j + exp.length;
    results.push({ label: p.label, kind: p.kind, status: ok ? 'identical' : 'mismatch', packets: exp.length });
  }
  onProgress({ fraction: 1, detail: 'Done' });
  return {
    outputPackets: out.length,
    results,
    allIdentical: results.every((r) => r.status !== 'mismatch'),
  };
}

const AUDIO_IN_M4A = new Set(['aac', 'mp3', 'ac3', 'eac3', 'alac']);

/** One clip's audio, stream-copied. The video file is not modified. */
async function extractClipAudio(filePath, inSec, outSec, outPath, { job } = {}) {
  const pr = await cache.getProbe(filePath);
  if (!pr.audio.length) throw new Error('This clip has no audio track.');
  const codec = pr.audio[0].codec;
  const ext = path.extname(outPath).toLowerCase();
  if (ext === '.m4a' && !AUDIO_IN_M4A.has(codec)) {
    throw new Error(`This audio is ${codec}, which does not fit in an M4A file. Save it as .mkv instead.`);
  }
  await run(ffmpegPath, [
    '-hide_banner', '-nostdin', '-y', '-v', 'error',
    '-i', filePath, '-ss', f6(Math.max(0, inSec)), '-to', f6(outSec),
    '-vn', '-map', '0:a:0', '-c:a', 'copy', outPath,
  ], { job });
  return { outPath, codec };
}

/**
 * The timeline's audio, exactly as an export would join it (mute, volume and speed included),
 * stream-copied into one file. Video files are not modified.
 */
async function extractTimelineAudio(project, outPath, { onProgress = () => {}, job, assets = {} } = {}) {
  const plan = await buildPlan(project);
  if (plan.errors.length) throw new Error(plan.errors.join('\n'));
  if (!plan.ref || !plan.ref.audio.length) throw new Error('This project has no audio.');
  const codec = plan.ref.audio[0].codec;
  const ext = path.extname(outPath).toLowerCase();
  if (ext === '.m4a' && !AUDIO_IN_M4A.has(codec)) {
    throw new Error(`This audio is ${codec}, which does not fit in an M4A file. Save it as .mkv instead.`);
  }
  const sources = [...new Set(plan.parts.map((p) => p.path))];
  if (sources.some((s) => samePath(s, outPath))) throw new Error('The output file must not be one of the source files.');

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lossless-studio-'));
  const tmpOut = path.join(path.dirname(outPath), `${path.basename(outPath, ext)}.extracting${ext}`);
  const pieceInfo = {};
  try {
    const need = plan.parts.filter((p) => p.audioMode === 'encode');
    const overlayFiles = {};
    let n = 0;
    for (const p of need) {
      for (const o of p.overlays || []) {
        if (overlayFiles[o.id] || !assets[o.id]) continue;
        const f = path.join(tmpDir, `overlay_${++n}.png`);
        await fsp.writeFile(f, Buffer.from(assets[o.id]));
        overlayFiles[o.id] = f;
      }
    }
    const videoExt = suggestExt(plan.ref);
    for (let i = 0; i < need.length; i++) {
      const p = need[i];
      onProgress({ fraction: i / (need.length + 1), detail: `Preparing audio — ${p.label} (${i + 1}/${need.length})` });
      pieceInfo[p.id] = await renderPiece(p, {
        refProbe: plan.refProbe, ext: videoExt, tmpDir, job, overlayFiles, onPieceProgress: () => {},
      });
    }
    onProgress({ fraction: need.length / (need.length + 1), detail: 'Copying audio…' });
    const entries = await concatEntries(plan, pieceInfo);
    const list = path.join(tmpDir, 'audio.txt');
    await fsp.writeFile(list, concatList(entries, 'a'), 'utf8');
    await run(ffmpegPath, [
      '-hide_banner', '-nostdin', '-y', '-v', 'error',
      '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', tmpOut,
    ], { job });
    if (fs.existsSync(outPath)) await fsp.unlink(outPath);
    await fsp.rename(tmpOut, outPath);
    onProgress({ fraction: 1, detail: 'Audio extracted.' });
    return { outPath, codec };
  } catch (e) {
    try { if (fs.existsSync(tmpOut)) await fsp.unlink(tmpOut); } catch { /* ignore */ }
    throw e;
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  buildPlan, serializePlan, exportProject, deepVerify, verifyOutput, containerSupports, suggestExt, CONTAINERS,
  extractClipAudio, extractTimelineAudio,
};
