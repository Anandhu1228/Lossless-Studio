'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const { ffmpegPath, ffprobePath } = require('./ffbin');
const { run, limiter } = require('./proc');

const heavy = limiter(2);

function ratio(str) {
  if (!str || typeof str !== 'string') return 0;
  const [n, d] = str.split('/').map(Number);
  if (!d) return Number(n) || 0;
  return n / d;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Full ffprobe of a file, summarised into the fields the editor and exporter need. */
async function probe(filePath) {
  const { stdout } = await run(ffprobePath, [
    '-v', 'error', '-show_data_hash', 'MD5', '-show_format', '-show_streams', '-of', 'json', filePath,
  ]);
  const j = JSON.parse(stdout.toString('utf8'));
  const st = fs.statSync(filePath);
  const streams = j.streams || [];
  const vs = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const as = streams.filter((s) => s.codec_type === 'audio');
  if (!vs) throw new Error('No video stream found (audio-only files are not supported).');

  let fps = ratio(vs.r_frame_rate);
  const avg = ratio(vs.avg_frame_rate);
  if (!fps || fps > 1000) fps = avg;
  const vfr = avg > 0 && fps > 0 && Math.abs(avg - fps) / fps > 0.01;

  return {
    path: filePath,
    name: path.basename(filePath),
    size: st.size,
    mtimeMs: st.mtimeMs,
    formatName: j.format && j.format.format_name,
    duration: num(j.format && j.format.duration) ?? num(vs.duration) ?? 0,
    bitRate: num(j.format && j.format.bit_rate),
    video: {
      index: vs.index,
      codec: vs.codec_name,
      codecLong: vs.codec_long_name,
      profile: vs.profile || '',
      level: vs.level,
      width: vs.width,
      height: vs.height,
      sar: vs.sample_aspect_ratio || '1:1',
      pixFmt: vs.pix_fmt,
      fps,
      fpsStr: vs.r_frame_rate,
      avgFps: avg,
      vfr,
      timeBase: vs.time_base,
      bitRate: num(vs.bit_rate),
      duration: num(vs.duration),
      startTime: num(vs.start_time) || 0,
      tag: vs.codec_tag_string,
      extradataHash: vs.extradata_hash || null,
      colorRange: vs.color_range,
      colorSpace: vs.color_space,
      colorTransfer: vs.color_transfer,
      colorPrimaries: vs.color_primaries,
      fieldOrder: vs.field_order,
      nbFrames: num(vs.nb_frames),
      hasBFrames: vs.has_b_frames || 0,
    },
    audio: as.map((a) => ({
      index: a.index,
      codec: a.codec_name,
      profile: a.profile || '',
      sampleRate: num(a.sample_rate),
      channels: a.channels,
      channelLayout: a.channel_layout || '',
      bitRate: num(a.bit_rate),
      timeBase: a.time_base,
      extradataHash: a.extradata_hash || null,
      duration: num(a.duration),
    })),
  };
}

/**
 * Scans video packets (no decoding) as requested:
 *   ffprobe -select_streams v:0 -show_entries packet=pts_time,flags ...
 * dts_time and size are read as well: the exporter needs the keyframe DTS to place concat
 * outpoints exactly (B-frames), and sizes give the expected byte count of kept parts.
 */
function scanKeyframes(filePath) {
  return heavy(() => new Promise((resolve, reject) => {
    const child = spawn(ffprobePath, [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'packet=pts_time,dts_time,duration_time,size,flags',
      '-of', 'compact=p=0:nk=0', filePath,
    ], { windowsHide: true });
    const kfs = [];
    let bytes = 0;
    let maxEnd = 0;
    let minPts = Infinity;
    let count = 0;
    let lastDur = 0;
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const f = {};
      for (const kv of line.split('|')) {
        const i = kv.indexOf('=');
        if (i > 0) f[kv.slice(0, i)] = kv.slice(i + 1);
      }
      const pts = parseFloat(f.pts_time);
      const dts = parseFloat(f.dts_time);
      const dur = parseFloat(f.duration_time);
      const size = parseInt(f.size, 10) || 0;
      if (Number.isFinite(dur) && dur > 0) lastDur = dur;
      if (Number.isFinite(pts)) {
        if (pts < minPts) minPts = pts;
        const end = pts + (Number.isFinite(dur) && dur > 0 ? dur : lastDur);
        if (end > maxEnd) maxEnd = end;
        if (f.flags && f.flags.includes('K')) {
          kfs.push({ pts, dts: Number.isFinite(dts) ? dts : pts, bytes });
        }
      }
      bytes += size;
      count++;
    });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 && !kfs.length) return reject(new Error(`ffprobe keyframe scan failed: ${err.trim()}`));
      kfs.sort((a, b) => a.pts - b.pts);
      resolve({
        keyframes: kfs,           // [{ pts, dts, bytes (video bytes before this keyframe in decode order) }]
        totalBytes: bytes,
        videoStart: Number.isFinite(minPts) ? minPts : 0,
        videoEnd: maxEnd,
        packetCount: count,
      });
    });
  }));
}

/**
 * First audio packets as seen by ffmpeg's own demuxer (same libavformat as the concat step),
 * giving the packet grid used to place audio outpoints without drift.
 */
async function audioGrid(filePath, streamIdx = 0) {
  const { stdout } = await run(ffmpegPath, [
    '-v', 'error', '-copyts', '-i', filePath, '-map', `0:a:${streamIdx}`, '-c', 'copy',
    '-frames:a', '4', '-f', 'framecrc', '-',
  ], { allowFailure: true });
  const text = stdout.toString('utf8');
  const tb = /#tb \d+: (\d+)\/(\d+)/.exec(text);
  if (!tb) return null;
  const unit = Number(tb[1]) / Number(tb[2]);
  const pk = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const c = line.split(',').map((s) => s.trim());
    pk.push({ pts: Number(c[2]) * unit, dur: Number(c[3]) * unit });
  }
  if (!pk.length || !(pk[0].dur > 0)) return null;
  const uniform = pk.every((p, i) => i === 0 || Math.abs(p.pts - pk[i - 1].pts - pk[i - 1].dur) < 1e-6);
  return { start: pk[0].pts, frameDur: pk[0].dur, uniform };
}

/** N evenly spaced JPEG thumbnails (keyframe seek, no full decode). */
async function thumbnails(filePath, duration, count = 24, height = 90) {
  const one = limiter(3);
  const times = [];
  for (let i = 0; i < count; i++) times.push((duration * (i + 0.5)) / count);
  const results = await Promise.all(times.map((t) => one(async () => {
    try {
      const { stdout } = await run(ffmpegPath, [
        '-v', 'error', '-noaccurate_seek', '-ss', t.toFixed(3), '-i', filePath,
        '-frames:v', '1', '-vf', `scale=-2:${height}`, '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '5', 'pipe:1',
      ]);
      if (!stdout.length) return null;
      return { t, url: `data:image/jpeg;base64,${stdout.toString('base64')}` };
    } catch {
      return null;
    }
  })));
  return results.filter(Boolean);
}

/** Audio peaks (max |sample|) at 100 values per second from the first audio stream. */
function waveform(filePath) {
  return heavy(() => new Promise((resolve, reject) => {
    const RATE = 8000;
    const PER = 80; // 8000 / 80 = 100 peaks per second
    const child = spawn(ffmpegPath, [
      '-v', 'error', '-i', filePath, '-map', '0:a:0', '-ac', '1', '-ar', String(RATE),
      '-f', 'f32le', 'pipe:1',
    ], { windowsHide: true });
    const peaks = [];
    let cur = 0;
    let n = 0;
    let rest = Buffer.alloc(0);
    child.stdout.on('data', (chunk) => {
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const usable = buf.length - (buf.length % 4);
      for (let o = 0; o < usable; o += 4) {
        const v = Math.abs(buf.readFloatLE(o));
        if (v > cur) cur = v;
        if (++n === PER) { peaks.push(cur); cur = 0; n = 0; }
      }
      rest = buf.subarray(usable);
    });
    child.on('error', reject);
    child.on('close', () => {
      if (n) peaks.push(cur);
      resolve(Float32Array.from(peaks.map((p) => Math.min(1, p))));
    });
  }));
}

module.exports = { probe, scanKeyframes, audioGrid, thumbnails, waveform, ratio };
