// Headless acceptance tests for the export pipeline (runs the real main-process modules in Node).
//   npm run make-test-media   (once)
//   npm test
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatOf, compareFormats } from '../src/shared/compat.mjs';

const require = createRequire(import.meta.url);
const exporter = require('../src/main/exporter.js');
const cache = require('../src/main/cache.js');
const { ffmpegPath, ffprobePath } = require('../src/main/ffbin.js');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mediaDir = path.join(root, 'test-media', 'obs recordings');
const outDir = path.join(root, 'test-output', 'export results');
mkdirSync(outDir, { recursive: true });

const A = path.join(mediaDir, 'OBS clip A.mp4');
const B = path.join(mediaDir, 'OBS clip B.mp4');
const Cc = path.join(mediaDir, "it's OBS clip C.mp4");
const P30 = path.join(mediaDir, 'phone 30fps.mp4');
for (const f of [A, B, Cc, P30]) {
  if (!existsSync(f)) {
    console.error(`Missing ${f}. Run "npm run make-test-media" first.`);
    process.exit(2);
  }
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
const before = Object.fromEntries([A, B, Cc, P30].map((f) => [f, sha(f)]));

const refProbe = await cache.getProbe(A);
const reference = { ...formatOf(refProbe), source: A };
const kfA = await cache.getKeyframes(A);
let n = 0;
const clip = (p, inT, outT, extra = {}) => ({ id: `c${++n}`, path: p, in: inT, out: outT, muted: false, volume: 1, speed: 1, ...extra });
const end = async (p) => (await cache.getKeyframes(p)).videoEnd;

function streamInfo(file) {
  const r = spawnSync(ffprobePath, ['-v', 'error', '-count_packets', '-show_entries',
    'stream=codec_type,nb_read_packets,duration,r_frame_rate', '-of', 'json', file], { encoding: 'utf8' });
  return JSON.parse(r.stdout).streams;
}

async function runExport(name, clips) {
  const out = path.join(outDir, `${name}.mp4`);
  const res = await exporter.exportProject({ name, reference, clips }, out, {});
  const deep = await exporter.deepVerify(res.plan, out);
  return { out, res, deep };
}

console.log(`Keyframes in clip A: ${kfA.keyframes.map((k) => k.pts).join(', ')}`);

// ---- Test 1: three 1080p60 clips, reorder, split + delete a section, lossless export ----------
{
  const eA = await end(A);
  const clips = [clip(B, 0, await end(B)), clip(A, 0, 6), clip(A, 12, eA), clip(Cc, 0, await end(Cc))];
  const { out, res, deep } = await runExport('test1 reorder split delete', clips);
  const v = res.verification;
  for (const c of v.checks) check(`T1 ${c.label}`, c.ok, `source ${c.source} | output ${c.output}`);
  check('T1 plan is lossless (video stream copy only)', res.plan.lossless);
  check('T1 packets bit-identical to sources', deep.allIdentical, deep.results.map((r) => `${r.label}: ${r.status} (${r.packets})`).join('; '));
  const st = streamInfo(out);
  const vs = st.find((s) => s.codec_type === 'video');
  const as = st.find((s) => s.codec_type === 'audio');
  check('T1 video packet count = kept frames', Number(vs.nb_read_packets) === (20 + 6 + 8 + 20) * 60, `${vs.nb_read_packets} packets`);
  check('T1 audio/video duration drift < 25 ms', Math.abs(Number(as.duration) - Number(vs.duration)) < 0.025, `video ${vs.duration} s, audio ${as.duration} s`);
  check('T1 no non-monotonic DTS warnings', !v.ffmpegWarnings.some((w) => /monoton/i.test(w)), v.ffmpegWarnings.join(' | '));
}

// ---- Test 3: compatibility warning for a 30 fps clip next to 60 fps clips ---------------------
{
  const reasons = compareFormats(formatOf(await cache.getProbe(P30)), reference);
  check('T3 30 fps clip flagged as not joinable losslessly', reasons.includes('fps 30 vs 60'), `Reason: ${reasons.join(', ')}`);
  const plan = await exporter.buildPlan({ reference, clips: [clip(A, 0, 4), clip(P30, 0, 4)] });
  check('T3 export refuses an unflagged incompatible clip', plan.errors.length > 0, plan.errors[0] || '');
}

// ---- Test 4: mute keeps the video stream bit-identical ----------------------------------------
{
  const clips = [clip(A, 0, 10, { muted: true }), clip(B, 4, 14)];
  const { out, res, deep } = await runExport('test4 mute', clips);
  check('T4 plan: video copied, audio re-encoded only', res.plan.lossless && res.plan.audioReencoded);
  check('T4 muted clip video packets bit-identical', deep.allIdentical, deep.results.map((r) => `${r.label}: ${r.status} (${r.packets})`).join('; '));
  const vd = spawnSync(ffmpegPath, ['-hide_banner', '-t', '9.9', '-i', out, '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  const max = /max_volume:\s*(-?[\d.inf]+)/.exec(vd.stderr);
  check('T4 muted section is silent', max && (max[1] === '-inf' || Number(max[1]) < -80), `max_volume ${max && max[1]} dB`);
  for (const c of res.verification.checks) if (!c.ok) check(`T4 ${c.label}`, false, `source ${c.source} | output ${c.output}`);
}

// ---- Volume (audio-only re-encode) -------------------------------------------------------------
{
  const { res, deep } = await runExport('test volume', [clip(Cc, 2, 10, { volume: 1.5 }), clip(A, 0, 4)]);
  check('Volume: video bit-identical, audio re-encoded', res.plan.lossless && deep.allIdentical);
}

// ---- Speed (clip re-encoded, flagged) ----------------------------------------------------------
{
  const { out, res, deep } = await runExport('test speed', [clip(A, 0, 4), clip(B, 0, 8, { speed: 2 }), clip(Cc, 0, 4)]);
  const v = res.verification;
  check('Speed: plan flags exactly one re-encoded segment', !res.plan.lossless && v.reencoded.length === 1, v.reencoded.map((r) => r.reason).join(' '));
  for (const c of v.checks.filter((x) => ['Resolution', 'Frame rate', 'Duration', 'Video codec'].includes(x.label))) {
    check(`Speed: ${c.label}`, c.ok, `source ${c.source} | output ${c.output}`);
  }
  check('Speed: untouched clips still bit-identical', deep.allIdentical, deep.results.map((r) => `${r.label}: ${r.status}`).join('; '));
  const vs = streamInfo(out).find((s) => s.codec_type === 'video');
  check('Speed: frame count', Number(vs.nb_read_packets) === (4 + 4 + 4) * 60, `${vs.nb_read_packets} packets`);
}

// ---- Smart cut (frame-accurate trims) ----------------------------------------------------------
{
  const { out, res, deep } = await runExport('test smartcut', [clip(A, 0.5, 7.25), clip(B, 3.0 + 1 / 60, 9)]);
  const st = streamInfo(out);
  const vs = st.find((s) => s.codec_type === 'video');
  const expectFrames = Math.round((7.25 - 0.5) * 60) + Math.round((9 - 3 - 1 / 60) * 60);
  check('Smart cut: exact frame count', Number(vs.nb_read_packets) === expectFrames, `${vs.nb_read_packets} vs ${expectFrames}`);
  check('Smart cut: boundary segments flagged', res.verification.reencoded.length === 4, res.verification.reencoded.map((r) => `${r.label} ${r.start.toFixed(2)}-${r.end.toFixed(2)}`).join('; '));
  check('Smart cut: middle GOPs bit-identical', deep.allIdentical, deep.results.map((r) => `${r.status}(${r.packets})`).join(' '));
  const dur = res.verification.checks.find((c) => c.label === 'Duration');
  check('Smart cut: duration', dur.ok, `${dur.source} | ${dur.output}`);
}

// ---- Compat re-encode of the 30 fps clip -------------------------------------------------------
{
  const { out, res, deep } = await runExport('test compat', [clip(A, 0, 4), clip(P30, 0, 4, { reencode: 'compat' }), clip(B, 0, 4)]);
  const v = res.verification;
  for (const c of v.checks.filter((x) => ['Resolution', 'Frame rate', 'Duration'].includes(x.label))) {
    check(`Compat: ${c.label}`, c.ok, `source ${c.source} | output ${c.output}`);
  }
  const vs = streamInfo(out).find((s) => s.codec_type === 'video');
  check('Compat: frame count', Number(vs.nb_read_packets) === 12 * 60, `${vs.nb_read_packets} packets`);
  check('Compat: other clips bit-identical', deep.allIdentical);
}

// ---- Overlays, masks and images -----------------------------------------------------------------
const run = (args) => spawnSync(ffmpegPath, ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 28 });
const makeLayer = (file, filter) => run(['-f', 'lavfi', '-i', `color=c=black@0.0:s=1920x1080,format=rgba,${filter}`, '-frames:v', '1', file]);
const redBox = path.join(outDir, 'layer red box.png');
const maskRect = path.join(outDir, 'layer mask.png');
const still = path.join(outDir, 'still 4x3.png');
makeLayer(redBox, 'drawbox=x=200:y=150:w=400:h=200:color=red@1:t=fill:replace=1');
makeLayer(maskRect, 'drawbox=x=760:y=380:w=400:h=320:color=white@1:t=fill:replace=1');
run(['-f', 'lavfi', '-i', 'testsrc2=s=1280x960', '-frames:v', '1', still]);
const readPng = (f) => new Uint8Array(readFileSync(f));

/** RGB bytes of a w×h block of frame n. */
function block(file, n, x, y, w = 2, hh = 2) {
  const r = run(['-i', file, '-vf', `select=eq(n\\,${n}),format=rgb24,crop=${w}:${hh}:${x}:${y}`, '-frames:v', '1', '-f', 'rawvideo', '-']);
  if (!r.stdout || r.stdout.length !== w * hh * 3) throw new Error(`Could not read frame ${n} of ${file}: ${r.stderr}`);
  return r.stdout;
}
const meanDiff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
const isRed = (px) => px[0] > 200 && px[1] < 60 && px[2] < 60;
const silentBetween = (file, ss, t) => {
  const vd = spawnSync(ffmpegPath, ['-hide_banner', '-ss', String(ss), '-t', String(t), '-i', file, '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  const max = /max_volume:\s*(-?[\d.inf]+)/.exec(vd.stderr);
  return { ok: !!max && (max[1] === '-inf' || Number(max[1]) < -80), v: max && max[1] };
};

async function runOverlayExport(name, clips, overlays, assets) {
  const out = path.join(outDir, `${name}.mp4`);
  const res = await exporter.exportProject({ name, reference, clips, overlays }, out, { assets });
  const deep = await exporter.deepVerify(res.plan, out);
  return { out, res, deep };
}

{
  const ov = [{ id: 'o1', kind: 'text', label: 'Title', start: 3.2, end: 5.1 }];
  const { out, res, deep } = await runOverlayExport('test overlay text', [clip(A, 0, 10), clip(B, 0, 6)], ov, { o1: readPng(redBox) });
  const enc = res.verification.reencoded;
  check('Overlay: only the touched GOPs are re-encoded (2.00–6.00 s)', enc.length === 1 && Math.abs(enc[0].start - 2) < 1e-3 && Math.abs(enc[0].end - 6) < 1e-3,
    enc.map((r) => `${r.start.toFixed(2)}–${r.end.toFixed(2)}`).join(', '));
  check('Overlay: audio of the re-encoded GOPs is stream-copied', res.plan.parts.filter((p) => p.kind === 'overlay').every((p) => p.audioMode === 'copy'));
  check('Overlay: everything else bit-identical', deep.allIdentical, deep.results.map((r) => `${r.label}: ${r.status}(${r.packets})`).join('; '));
  const st = streamInfo(out);
  const vs = st.find((s) => s.codec_type === 'video');
  const as = st.find((s) => s.codec_type === 'audio');
  check('Overlay: exact frame count', Number(vs.nb_read_packets) === 16 * 60, `${vs.nb_read_packets} packets`);
  check('Overlay: A/V drift < 25 ms', Math.abs(Number(as.duration) - Number(vs.duration)) < 0.025, `video ${vs.duration} s, audio ${as.duration} s`);
  const first = 3.2 * 60;
  const last = 5.1 * 60 - 1;
  check('Overlay: appears exactly on its first frame', isRed(block(out, first, 300, 200)) && !isRed(block(out, first - 1, 300, 200)),
    `frame ${first - 1}: ${[...block(out, first - 1, 300, 200).subarray(0, 3)]}, frame ${first}: ${[...block(out, first, 300, 200).subarray(0, 3)]}`);
  check('Overlay: disappears right after its last frame', isRed(block(out, last, 300, 200)) && !isRed(block(out, last + 1, 300, 200)));
  const d1 = meanDiff(block(out, 150, 300, 200, 16, 16), block(A, 150, 300, 200, 16, 16));
  check('Overlay: re-encoded frames outside the overlay time match the source', d1 < 6, `mean abs diff ${d1.toFixed(2)}`);
  check('Overlay: no ffmpeg warnings', !res.verification.ffmpegWarnings.length, res.verification.ffmpegWarnings.join(' | '));
  for (const c of res.verification.checks) if (!c.ok) check(`Overlay ${c.label}`, false, `source ${c.source} | output ${c.output}`);
}

{
  const ov = [
    { id: 'm1', kind: 'mask', label: 'Blur', start: 1.0, end: 3.0, mask: { type: 'blur', amount: 18 } },
    { id: 'm2', kind: 'mask', label: 'Pixelate', start: 8.5, end: 9.0, mask: { type: 'pixelate', amount: 40 } },
  ];
  const { out, res, deep } = await runOverlayExport('test overlay masks', [clip(B, 0, 12)], ov, { m1: readPng(maskRect), m2: readPng(maskRect) });
  const enc = res.verification.reencoded;
  check('Masks: two GOP-aligned re-encoded ranges', enc.length === 2, enc.map((r) => `${r.start.toFixed(2)}–${r.end.toFixed(2)}`).join(', '));
  check('Masks: untouched GOPs bit-identical', deep.allIdentical);
  const vs = streamInfo(out).find((s) => s.codec_type === 'video');
  check('Masks: exact frame count', Number(vs.nb_read_packets) === 12 * 60, `${vs.nb_read_packets} packets`);
  const inBlur = meanDiff(block(out, 120, 860, 460, 64, 64), block(B, 120, 860, 460, 64, 64));
  const outside = meanDiff(block(out, 120, 200, 120, 64, 64), block(B, 120, 200, 120, 64, 64));
  check('Masks: blurred inside the mask, unchanged outside', inBlur > 4 && outside < 4, `inside ${inBlur.toFixed(2)}, outside ${outside.toFixed(2)}`);
  const pix = block(out, 520, 760, 380, 40, 1);
  check('Masks: pixelate makes flat blocks', pix.every((v, i) => Math.abs(v - pix[i % 3]) <= 6), [...pix.subarray(0, 9)].join(','));
}

{
  const clips = [clip(A, 0, 4), { id: 'img', kind: 'image', path: still, in: 0, out: 3, fit: 'contain' }, clip(B, 0, 4)];
  const { out, res, deep } = await runOverlayExport('test image clip', clips, [], {});
  const enc = res.verification.reencoded;
  check('Image: only the image segment is encoded', enc.length === 1 && Math.abs(enc[0].end - enc[0].start - 3) < 1e-3, enc.map((r) => r.reason).join(' '));
  check('Image: video clips bit-identical', deep.allIdentical);
  const st = streamInfo(out);
  const vs = st.find((s) => s.codec_type === 'video');
  const as = st.find((s) => s.codec_type === 'audio');
  check('Image: exact frame count', Number(vs.nb_read_packets) === 11 * 60, `${vs.nb_read_packets} packets`);
  check('Image: A/V drift < 25 ms', Math.abs(Number(as.duration) - Number(vs.duration)) < 0.025, `video ${vs.duration} s, audio ${as.duration} s`);
  const bar = block(out, 4 * 60 + 30, 100, 500);
  const mid = block(out, 4 * 60 + 30, 960, 540, 16, 16);
  check('Image: letterboxed to 1920×1080 (4:3 image, black bars)', bar.every((v) => v < 24) && mid.some((v) => v > 60), `bar ${[...bar.subarray(0, 3)]}`);
  const s = silentBetween(out, 4.1, 2.8);
  check('Image: silent audio during the image', s.ok, `max_volume ${s.v} dB`);
  for (const c of res.verification.checks) if (!c.ok) check(`Image ${c.label}`, false, `source ${c.source} | output ${c.output}`);
}

{
  const ov = [{ id: 'o2', kind: 'shape', label: 'Box', start: 1.0, end: 1.5 }];
  const { out, res, deep } = await runOverlayExport('test overlay muted', [clip(A, 0, 8, { muted: true })], ov, { o2: readPng(redBox) });
  check('Overlay + mute: video copied outside the overlay GOP', deep.allIdentical && res.verification.reencoded.length === 1);
  const s = silentBetween(out, 0, 7.9);
  check('Overlay + mute: whole clip silent (incl. overlay GOP)', s.ok, `max_volume ${s.v} dB`);
  check('Overlay + mute: overlay visible', isRed(block(out, 70, 300, 200)));
}

{
  const ov = [{ id: 'o3', kind: 'text', label: 'Fast', start: 5.0, end: 6.0 }];
  const { out, res } = await runOverlayExport('test overlay speed', [clip(A, 0, 4), clip(B, 0, 8, { speed: 2 })], ov, { o3: readPng(redBox) });
  check('Overlay + speed: no extra segments (clip already re-encoded)', res.verification.reencoded.length === 1);
  const vs = streamInfo(out).find((s) => s.codec_type === 'video');
  check('Overlay + speed: frame count', Number(vs.nb_read_packets) === 8 * 60, `${vs.nb_read_packets} packets`);
  // Same first 8 s as "test speed" (exported earlier without overlay): compare against it.
  const plain = path.join(outDir, 'test speed.mp4');
  const diffAt = (n) => meanDiff(block(out, n, 200, 150, 400, 200), block(plain, n, 200, 150, 400, 200));
  const d = [299, 300, 359, 360].map(diffAt);
  check('Overlay + speed: overlay on exactly frames 300–359', d[0] < 3 && d[1] > 20 && d[2] > 20 && d[3] < 3, d.map((x) => x.toFixed(1)).join(' / '));
}

// ---- Crop & remove, crop & fit, audio extract --------------------------------------------------
{
  const out = path.join(outDir, 'test crop remove.mp4');
  const res = await exporter.exportProject({
    name: 'crop all', reference, clips: [clip(A, 0, 2)], crop: { top: 80, bottom: 48, left: 0, right: 0 },
  }, out, {});
  const reso = res.verification.checks.find((c) => c.label === 'Resolution');
  check('Crop all: resolution is the cropped size', reso.ok, `${reso.source} | ${reso.output}`);
  check('Crop all: video is still stream-copied', res.plan.lossless && res.plan.outputCrop.height === 952);
  check('Crop all: no ffmpeg warnings', !res.verification.ffmpegWarnings.length, res.verification.ffmpegWarnings.join(' | '));
  const kept = meanDiff(block(out, 30, 400, 20, 16, 16), block(A, 30, 400, 100, 16, 16));
  check('Crop all: kept pixels match the source', kept < 1, kept.toFixed(2));
  const gone = meanDiff(block(out, 30, 400, 0, 16, 16), block(A, 30, 400, 0, 16, 16));
  check('Crop all: the removed edge is gone', gone > 5, gone.toFixed(2));
  const st = streamInfo(out);
  check('Crop all: frame count unchanged', Number(st.find((s) => s.codec_type === 'video').nb_read_packets) === 120);
}

{
  const remove = { mode: 'remove', top: 80, bottom: 0, left: 0, right: 0 };
  const mixed = await exporter.buildPlan({ reference, clips: [clip(A, 0, 2, { crop: remove }), clip(B, 0, 2)] });
  check('Single crop & remove blocks a mixed-size export', mixed.errors.length > 0, mixed.errors[0] || '');
  const out = path.join(outDir, 'test crop remove both.mp4');
  const res = await exporter.exportProject({
    name: 'both', reference, clips: [clip(A, 0, 2, { crop: remove }), clip(B, 0, 2, { crop: { ...remove } })],
  }, out, {});
  check('Same crop & remove on every clip stays lossless', res.plan.lossless && res.plan.outputCrop.height === 1000 && !res.plan.errors.length);
}

{
  const out = path.join(outDir, 'test crop fit.mp4');
  const res = await exporter.exportProject({
    name: 'fit', reference,
    clips: [clip(A, 0, 2, { crop: { mode: 'fit', top: 80, bottom: 0, left: 0, right: 0, color: '#00aa00' } })],
  }, out, {});
  const reso = res.verification.checks.find((c) => c.label === 'Resolution');
  check('Crop & fit: frame size stays 1920×1080', reso.ok && /1920×1080/.test(reso.output), reso.output);
  check('Crop & fit: only this clip is re-encoded', !res.plan.lossless && res.plan.parts.every((p) => p.kind === 'crop'));
  const content = meanDiff(block(out, 10, 400, 40, 16, 16), block(A, 10, 400, 80, 16, 16));
  check('Crop & fit: the picture is not scaled', content < 20, content.toFixed(2));
  const border = block(out, 10, 8, 4, 4, 4);
  const g = border[1];
  check('Crop & fit: the border is the chosen colour', g > 80 && border[0] < 80 && border[2] < 80, [...border.subarray(0, 3)].join(','));
}

{
  const plan = await exporter.buildPlan({
    reference, clips: [clip(A, 0, 2, { crop: { mode: 'fill', top: 80, bottom: 0, left: 0, right: 0 } })],
  });
  check('Crop & fill: re-encodes only this clip and keeps the frame size',
    !plan.lossless && !plan.outputCrop && plan.parts.length === 1 && plan.parts[0].kind === 'crop' && plan.parts[0].videoMode === 'encode');
}

{
  const audioOut = path.join(outDir, 'clip-audio.m4a');
  await exporter.extractClipAudio(A, 1, 3, audioOut, {});
  const st = streamInfo(audioOut);
  const a = st.find((s) => s.codec_type === 'audio');
  check('Extract clip audio: audio only, stream-copied', !!a && !st.some((s) => s.codec_type === 'video') && Math.abs(Number(a.duration) - 2) < 0.08,
    a ? `${a.duration}s` : 'no audio');
  check('Extract clip audio: source file untouched', sha(A) === before[A]);
}

// ---- Test 5: originals untouched ---------------------------------------------------------------
{
  const changed = Object.entries(before).filter(([f, h]) => sha(f) !== h).map(([f]) => path.basename(f));
  check('T5 original files untouched (SHA-256)', changed.length === 0, changed.join(', '));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed. Outputs in ${outDir}`);
process.exit(failed.length ? 1 : 0);
