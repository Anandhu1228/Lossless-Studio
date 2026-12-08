import { store, commit, frameDur, emit, exportProjectData, overlayEncodeRanges } from './store.js';
import { sleep, uid } from './util.js';
import { renderOverlayAssets } from './overlays.js';

/**
 * `npm run test:ui`: drives the text / graphics / image features end to end in the real window
 * (no input simulation) and saves screenshots to test-output/ui-selftest.
 */
export async function runUiSelftest(app, dir, imagePath) {
  const { importPaths, player, addText, addShape, addMask, showTab } = app;
  const report = { pass: false, checks: [], notes: [] };
  const check = (name, ok, detail = '') => report.checks.push({ name, ok: !!ok, detail: String(detail) });
  const select = (id) => { store.ui.selected = id; emit('ui'); };
  const shot = async (name) => { await sleep(500); await window.api.selftestShot(name); };
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason && e.reason.stack || e.reason)));
  try {
    const [A, B, IMG] = await importPaths([`${dir}\\OBS clip A.mp4`, `${dir}\\OBS clip B.mp4`, imagePath]);
    const t0 = performance.now();
    while ([A, B].some((id) => !store.media.get(id).kf) && performance.now() - t0 < 60000) await sleep(100);
    check('image imported as image', store.media.get(IMG).kind === 'image' && store.media.get(IMG).status === 'ready');
    commit((doc) => {
      doc.reference = { ...store.media.get(A).fmt, source: store.media.get(A).path };
      doc.clips = [
        { id: uid('c'), mediaId: A, in: 0, out: 6, muted: false, volume: 1, speed: 1, reencode: null },
        { id: uid('c'), mediaId: IMG, kind: 'image', in: 0, out: 3, fit: 'contain' },
        { id: uid('c'), mediaId: B, in: 0, out: 6, muted: false, volume: 1, speed: 1, reencode: null },
      ];
    });
    await sleep(800);

    await player.seek(1.5);
    addText('title');
    const title = store.doc.overlays[store.doc.overlays.length - 1];
    addText('lower');
    addShape('arrow', '#ffcc00');
    addShape('round', '#34c759');
    await player.seek(12);
    addMask('blurEllipse');
    addMask('pixelate');
    check('6 overlays added', store.doc.overlays.length === 6, store.doc.overlays.length);
    const ranges = overlayEncodeRanges();
    check('overlay re-encode ranges are keyframe-aligned', ranges.some((r) => !r.already) && ranges.every((r) => r.already || (Math.abs(r.start * 2 - Math.round(r.start * 2)) < 1e-6)),
      ranges.map((r) => `${r.start.toFixed(2)}-${r.end.toFixed(2)}${r.already ? '*' : ''}`).join(' '));

    await player.seek(2.5);
    select(title.id);
    showTab('text');
    await shot('1-text-selected');
    check('text inspector shows textarea', !!document.querySelector('#inspector textarea'));
    check('selection box visible on preview', !document.querySelector('.ov-sel').classList.contains('hidden'));
    check('timeline overlay items', document.querySelectorAll('.ovl').length === 6);

    const arrow = store.doc.overlays.find((o) => o.shape === 'arrow');
    select(arrow.id);
    showTab('graphics');
    await shot('2-shape-selected');
    check('line handles for arrow', document.querySelectorAll('.ov-sel .ov-h').length === 2);

    const mask = store.doc.overlays.find((o) => o.kind === 'mask');
    await player.seek(13);
    select(mask.id);
    await shot('3-mask-selected');
    {
      // The blurred area must be drawn from the frame that is actually on screen, in the same place.
      const cv = document.querySelector('.ov-canvas');
      const src = player.currentSource();
      const tmp = document.createElement('canvas');
      tmp.width = cv.width;
      tmp.height = cv.height;
      tmp.getContext('2d').drawImage(src.el, 0, 0, cv.width, cv.height);
      const cx = Math.round((mask.x + mask.w * 0.35) * cv.width);
      const cy = Math.round((mask.y + mask.h * 0.35) * cv.height);
      const w = Math.round(mask.w * 0.3 * cv.width);
      const hh = Math.round(mask.h * 0.3 * cv.height);
      const mean = (c) => {
        const d = c.getContext('2d').getImageData(cx, cy, w, hh).data;
        const s = [0, 0, 0];
        for (let i = 0; i < d.length; i += 4) { s[0] += d[i]; s[1] += d[i + 1]; s[2] += d[i + 2]; }
        return s.map((v) => v / (d.length / 4));
      };
      const a = mean(cv);
      const b = mean(tmp);
      const diff = Math.max(...a.map((v, i) => Math.abs(v - b[i])));
      check('blur preview matches the on-screen frame', diff < 30, `canvas ${a.map(Math.round)} vs frame ${b.map(Math.round)}`);
    }

    // Playback across the image segment (6–9 s) and back into video.
    await player.seek(5.2);
    select(null);
    showTab('media');
    await player.play();
    await sleep(1600);
    const onImage = player.imageSeg >= 0 && !player.img.classList.contains('hidden');
    check('image shown during playback', onImage, `t=${player.time.toFixed(2)} imageSeg=${player.imageSeg}`);
    await shot('4-image-playing');
    await sleep(3000);
    check('playback continued into the next video', player.time > 9.1 && player.imageSeg < 0 && player.img.classList.contains('hidden'), `t=${player.time.toFixed(2)}`);
    player.pause();
    await player.seek(7);
    await sleep(300);
    check('seek onto image shows it', player.imageSeg === 1 && !player.img.classList.contains('hidden'));
    const imgClip = store.doc.clips[1];
    select(imgClip.id);
    await shot('5-image-selected');
    check('image inspector', /Fit/.test(document.querySelector('#inspector').textContent));

    const ref = store.doc.reference;
    const assets = await renderOverlayAssets(store.doc.overlays, ref.width, ref.height);
    const pngOk = Object.values(assets).every((a) => a.length > 100 && a[0] === 0x89 && a[1] === 0x50);
    check('overlay PNG layers rendered', Object.keys(assets).length === 6 && pngOk, Object.values(assets).map((a) => a.length).join(','));
    const plan = await window.api.planExport(exportProjectData());
    const kinds = plan.parts.map((p) => `${p.kind || p.type}:${p.videoMode}`);
    check('export plan has image + overlay segments', kinds.some((k) => k.startsWith('image')) && kinds.some((k) => k.startsWith('overlay')) && !plan.errors.length, kinds.join(' | '));
    check('plan lists overlays per segment', plan.parts.some((p) => p.overlays && p.overlays.length));
    const outPath = `${dir}\\..\\..\\test-output\\ui-selftest\\ui-export.mp4`;
    const res = await window.api.startExport(exportProjectData(), outPath, assets);
    const v = res.verification;
    check('export with renderer-drawn layers verifies', v.allOk && !v.ffmpegWarnings.length,
      `${v.checks.filter((c) => !c.ok).map((c) => c.label).join(', ')} ${v.ffmpegWarnings.join(' ')}`.trim());
    check('no renderer errors', errors.length === 0, errors.join('\n'));
    report.pass = report.checks.every((c) => c.ok);
  } catch (e) {
    report.notes.push(String(e && e.stack || e));
  }
  await window.api.selftestReport(report);
}

/**
 * `npm run test:preview`: builds a 5-clip timeline from the generated test media (4 joins,
 * mixed sources), plays it through and measures, per join, how long the last frame of the
 * outgoing clip stayed on screen and whether any frames were skipped.
 */
export async function runPreviewSelftest({ importPaths, player }, dir) {
  const report = { pass: false, joins: [], notes: [] };
  try {
    const names = ['OBS clip A.mp4', 'OBS clip B.mp4', "it's OBS clip C.mp4"];
    const ids = await importPaths(names.map((n) => `${dir}\\${n}`));
    const t0 = performance.now();
    while (ids.some((id) => !store.media.get(id).kf) && performance.now() - t0 < 60000) await sleep(100);
    const [A, B, C] = ids;
    const spec = [[A, 0, 4], [B, 6, 10], [C, 2, 8], [A, 12, 16], [B, 0, 4]];
    commit((doc) => {
      doc.reference = { ...store.media.get(A).fmt, source: store.media.get(A).path };
      doc.clips = spec.map(([mediaId, i, o]) => ({ id: uid('c'), mediaId, in: i, out: o, muted: false, volume: 1, speed: 1, reencode: null }));
    });
    await sleep(1500);
    await player.seek(0);
    await sleep(1000);

    const frames = [];
    const swaps = [];
    const offF = player.on('frame', (f) => frames.push(f));
    const offS = player.on('swap', (s) => swaps.push(s));
    await player.play();
    const start = performance.now();
    while (player.playing && performance.now() - start < (player.duration + 15) * 1000) await sleep(50);
    offF();
    offS();

    const fd = frameDur(store.media.get(A));
    const segs = player.segs;
    const intervals = [];
    for (let i = 1; i < frames.length; i++) if (frames[i].seg === frames[i - 1].seg) intervals.push(frames[i].displayTime - frames[i - 1].displayTime);
    intervals.sort((a, b) => a - b);
    const median = intervals[Math.floor(intervals.length / 2)] || 16.7;
    report.medianFrameIntervalMs = +median.toFixed(2);
    report.p99FrameIntervalMs = +(intervals[Math.floor(intervals.length * 0.99)] || 0).toFixed(2);
    report.framesPresented = frames.length;
    report.expectedFrames = Math.round(player.duration / fd);

    for (let i = 1; i < frames.length; i++) {
      const a = frames[i - 1];
      const b = frames[i];
      if (b.seg === a.seg) continue;
      const sa = segs[a.seg];
      const sb = segs[b.seg];
      // The incoming clip's first frame is already on screen when the elements swap (it was decoded
      // while hidden), so the first callback of the new clip is its 2nd frame: expect 2 frame periods.
      const gap = b.displayTime - a.displayTime;
      const extra = gap - 2 * median;
      const lastMissing = Math.round((sa.out - fd - a.mediaTime) / fd);
      const skipped = Math.round((b.mediaTime - sb.in) / fd) - 1;
      report.joins.push({
        join: `${a.seg}→${b.seg}`,
        gapMs: +gap.toFixed(1),
        extraHoldMs: +extra.toFixed(1),
        framesCutBeforeJoin: lastMissing,
        framesSkippedAfterJoin: skipped,
      });
    }
    report.swaps = swaps.length;
    report.stats = { ...player.stats, latencyMs: player.stats.latencyMs.slice(-8) };
    const okJoin = (j) => j.extraHoldMs <= 1.6 * median && Math.abs(j.framesCutBeforeJoin) <= 1 && Math.abs(j.framesSkippedAfterJoin) <= 1;
    report.pass = report.joins.length === spec.length - 1 && report.joins.every(okJoin) && player.stats.lateSwaps === 0;
    if (report.joins.length !== spec.length - 1) report.notes.push(`Expected ${spec.length - 1} joins, saw ${report.joins.length}.`);
  } catch (e) {
    report.notes.push(String(e && e.stack || e));
  }
  await window.api.selftestReport(report);
}
