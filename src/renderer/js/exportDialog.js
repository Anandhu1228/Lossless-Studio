import { store, exportProjectData } from './store.js';
import { h, modal, fmtTime, icon } from './util.js';
import { renderOverlayAssets } from './overlays.js';

const api = window.api;
const FORMATS = [['.mp4', 'MP4'], ['.mov', 'MOV'], ['.mkv', 'MKV']];

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

function cleanError(e) {
  return String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

function planItem(p) {
  const badge = p.kind === 'image'
    ? h('span', { class: 'badge warn' }, 'IMAGE · ENCODED')
    : p.kind === 'overlay'
      ? h('span', { class: 'badge warn' }, 'GRAPHICS · RE-ENCODE')
      : p.videoMode === 'encode'
        ? h('span', { class: 'badge warn' }, 'VIDEO RE-ENCODE')
    : p.audioMode === 'encode' ? h('span', { class: 'badge info' }, 'AUDIO ONLY') : h('span', { class: 'badge ok' }, 'STREAM COPY');
  return h('div', { class: 'plan-item' },
    h('span', { class: 't' }, `${fmtTime(p.start)}–${fmtTime(p.start + p.duration)}`),
    h('div', {}, h('div', {}, p.label), h('div', { class: 'why' }, p.reason)),
    badge);
}

function bigBadge(lossless, title, sub) {
  return h('div', { class: `big-badge ${lossless ? 'ok' : 'warn'}` },
    h('span', { html: icon(lossless ? 'check' : 'warn') }),
    h('div', {}, h('div', {}, title), sub ? h('div', { class: 'sub' }, sub) : null));
}

function planBadge(plan) {
  const enc = plan.parts.filter((p) => p.videoMode === 'encode');
  if (plan.cropExact && plan.outputCrop) {
    return bigBadge(true, 'Lossless crop',
      `The edges are cut off. The picture is ${plan.outputCrop.width}×${plan.outputCrop.height}. The kept picture is unchanged.`);
  }
  const cropNote = plan.outputCrop ? ` Crop & remove cuts the edges off to ${plan.outputCrop.width}×${plan.outputCrop.height}. The frames are copied, not scaled or re-encoded.` : '';
  if (!enc.length) {
    return bigBadge(true, plan.outputCrop ? 'Lossless, with crop & remove' : 'Lossless: video stream copied',
      (plan.audioReencoded ? 'Audio is re-encoded only where clips are muted or have a volume change.' : 'Every frame is copied bit-for-bit from your originals.') + cropNote);
  }
  return bigBadge(false, `Not fully lossless: ${enc.length} segment${enc.length > 1 ? 's' : ''} will be re-encoded`,
    `Only the segments listed below are re-encoded; everything else is stream-copied.${cropNote}`);
}

export async function openExportDialog() {
  const project = exportProjectData();
  let plan;
  try {
    plan = await api.planExport(project);
  } catch (e) {
    await modal({ title: 'Export', body: h('div', { class: 'errorbox' }, cleanError(e)), buttons: [{ label: 'Close', value: null }] });
    return;
  }
  const dlg = modal({ title: 'Export video', wide: true, handle: true, dismissValue: null, buttons: [] });
  let busy = false;
  dlg.promise.then(() => { if (busy) api.cancelExport(); });

  // ---- setup --------------------------------------------------------------------------------
  const nameInput = h('input', { class: 'text-input', value: `${store.doc.name.replace(/[<>:"/\\|?*]/g, '_')}_${stamp()}`, spellcheck: false });
  const fmtSelect = h('select', { class: 'text-input' }, FORMATS.map(([v, l]) => h('option', { value: v, selected: v === plan.suggestedExt }, l)));
  let folder = localStorage.getItem('exportDir') || store.info.videosDir;
  const folderInput = h('input', { class: 'text-input', value: folder, readOnly: true });
  const overwriteNote = h('div', { class: 'errorbox hidden' });
  let confirmOverwrite = null;

  const setup = [
    planBadge(plan),
    plan.errors.length ? h('div', { class: 'errorbox' }, plan.errors.join('\n')) : null,
    plan.warnings.length ? h('div', { class: 'reason' }, plan.warnings.join('\n')) : null,
    h('div', { class: 'field' }, h('span', {}, `Segments (${fmtTime(plan.duration)} total)`), h('div', { class: 'plan-list' }, plan.parts.map(planItem))),
    h('label', { class: 'field' }, h('span', {}, 'File name'), h('div', { class: 'inline' }, nameInput, fmtSelect)),
    h('div', { class: 'field' }, h('span', {}, 'Folder'), h('div', { class: 'inline' }, folderInput,
      h('button', {
        class: 'btn',
        html: `${icon('folder')}Choose…`,
        onclick: async () => {
          const f = await api.chooseFolder(folder);
          if (f) { folder = f; folderInput.value = f; localStorage.setItem('exportDir', f); }
        },
      }))),
    overwriteNote,
    h('div', { class: 'pop-note' }, 'Your original files are never modified. The output is written to a new file.'),
  ];
  dlg.body.replaceChildren(...setup.filter(Boolean));
  const resetOverwrite = () => { confirmOverwrite = null; overwriteNote.classList.add('hidden'); setSetupButtons(); };
  nameInput.addEventListener('input', resetOverwrite);
  fmtSelect.addEventListener('change', resetOverwrite);

  const setSetupButtons = () => dlg.setButtons([
    { label: 'Cancel', onClick: () => dlg.close(null) },
    { label: confirmOverwrite ? 'Overwrite and export' : 'Export', kind: confirmOverwrite ? 'danger' : 'primary', disabled: plan.errors.length > 0, onClick: start },
  ]);
  setSetupButtons();
  nameInput.focus();

  async function start() {
    const r = await api.resolveExportPath({ folder, fileName: nameInput.value, ext: fmtSelect.value });
    if (r.exists && confirmOverwrite !== r.path) {
      confirmOverwrite = r.path;
      overwriteNote.textContent = `"${r.path}" already exists. Click again to overwrite it.`;
      overwriteNote.classList.remove('hidden');
      setSetupButtons();
      return;
    }
    runExport(r.path);
  }

  // ---- progress -----------------------------------------------------------------------------
  async function runExport(outPath) {
    busy = true;
    const bar = h('div');
    const detail = h('div', {}, 'Starting…');
    const pctEl = h('span', {}, '0%');
    const timeEl = h('span', {}, '');
    dlg.body.replaceChildren(
      planBadge(plan),
      h('div', { class: 'field' }, h('span', {}, `Exporting to ${outPath}`), h('div', { class: 'progress' }, bar)),
      h('div', { class: 'progress-meta' }, detail, h('span', {}, pctEl, ' · ', timeEl)),
    );
    dlg.setButtons([{ label: 'Cancel export', kind: 'danger', onClick: () => { detail.textContent = 'Cancelling…'; api.cancelExport(); } }]);
    const t0 = performance.now();
    const off = api.onExportProgress((p) => {
      const f = Math.max(0, Math.min(1, p.fraction || 0));
      bar.style.width = `${(f * 100).toFixed(1)}%`;
      pctEl.textContent = `${Math.floor(f * 100)}%`;
      detail.textContent = p.detail || '';
      const el = (performance.now() - t0) / 1000;
      timeEl.textContent = f > 0.03 && f < 1 ? `${fmtTime(el, { ms: false })} elapsed · ~${fmtTime((el / f) * (1 - f), { ms: false })} left` : `${fmtTime(el, { ms: false })} elapsed`;
    });
    let res;
    try {
      const ref = store.doc.reference;
      const used = new Set(plan.parts.flatMap((p) => (p.overlays || []).map((o) => o.id)));
      const overlays = store.doc.overlays.filter((o) => used.has(o.id));
      if (overlays.length) detail.textContent = 'Rendering text & graphics…';
      const assets = overlays.length ? await renderOverlayAssets(overlays, ref.width, ref.height) : {};
      res = await api.startExport(project, outPath, assets);
    } catch (e) {
      off();
      busy = false;
      dlg.body.replaceChildren(h('div', { class: 'errorbox' }, `Export failed:\n${cleanError(e)}`));
      dlg.setButtons([{ label: 'Close', kind: 'primary', onClick: () => dlg.close(null) }]);
      return;
    }
    off();
    busy = false;
    if (res.cancelled) {
      dlg.body.replaceChildren(h('div', { class: 'reason' }, 'Export cancelled. The partial output file was removed.'));
      dlg.setButtons([{ label: 'Close', kind: 'primary', onClick: () => dlg.close(null) }]);
      return;
    }
    showResult(res);
  }

  // ---- verification -------------------------------------------------------------------------
  function showResult(res) {
    const v = res.verification;
    const enc = v.reencoded;
    const head = v.cropExact
      ? bigBadge(true, 'Lossless crop', `The edges are cut off. The kept picture is unchanged. Output is ${v.output.width}×${v.output.height}.`)
      : enc.length === 0
      ? bigBadge(true, 'Lossless: video stream copied', v.audioReencoded.length ? `Audio re-encoded only in ${v.audioReencoded.length} segment(s) (mute / volume).` : 'Every frame was copied bit-for-bit from the source files.')
      : bigBadge(false, `${enc.length} segment${enc.length > 1 ? 's were' : ' was'} re-encoded (not lossless)`, 'All other segments were stream-copied.');
    const segList = (arr) => h('div', { class: 'plan-list' }, arr.map((s) => h('div', { class: 'plan-item' },
      h('span', { class: 't' }, `${fmtTime(s.start)}–${fmtTime(s.end)}`), h('div', {}, h('div', {}, s.label), h('div', { class: 'why' }, s.reason)), h('span'))));
    const table = h('table', { class: 'vt' },
      h('tr', {}, h('th', {}, 'Property'), h('th', {}, 'Sources'), h('th', {}, 'Output'), h('th', {}, '')),
      v.checks.map((c) => h('tr', {}, h('td', {}, c.label), h('td', {}, c.source), h('td', {}, c.output), h('td', { class: c.ok ? 'okc' : 'badc' }, c.ok ? '✓' : '✗'))));
    const srcTable = h('table', { class: 'vt' },
      h('tr', {}, ['Source', 'Codec', 'Resolution', 'fps', 'Video bitrate', 'Duration', 'Kept'].map((x) => h('th', {}, x))),
      v.sources.map((s) => h('tr', {}, [s.name, s.codec, s.resolution, s.fps, s.bitrate, s.duration, s.kept].map((x) => h('td', {}, x)))));
    const deepBox = h('div', { class: 'field' });
    dlg.body.replaceChildren(
      head,
      enc.length ? h('div', { class: 'field' }, h('span', {}, 'Re-encoded segments'), segList(enc)) : null,
      v.audioReencoded.length ? h('div', { class: 'field' }, h('span', {}, 'Audio-only re-encodes (video stream-copied)'), segList(v.audioReencoded)) : null,
      h('div', { class: 'field' }, h('span', {}, `Verification (ffprobe of ${v.output.path})`), table),
      h('div', { class: 'field' }, h('span', {}, 'Sources'), srcTable),
      deepBox,
      v.ffmpegWarnings && v.ffmpegWarnings.length
        ? h('details', {}, h('summary', {}, `ffmpeg messages (${v.ffmpegWarnings.length})`), h('pre', { class: 'mono' }, v.ffmpegWarnings.join('\n')))
        : null,
    );
    const deep = async () => {
      busy = true;
      const status = h('div', { class: 'pop-note' }, 'Hashing packets…');
      deepBox.replaceChildren(h('span', {}, 'Packet-level verification'), status);
      const off = api.onVerifyProgress((p) => { status.textContent = p.detail; });
      dlg.setButtons([{ label: 'Cancel', onClick: () => api.cancelExport() }]);
      try {
        const r = await api.deepVerify(res.outPath);
        if (r.cancelled) status.textContent = 'Cancelled.';
        else {
          deepBox.replaceChildren(
            h('span', {}, `Packet-level verification (${r.outputPackets} video packets in output)`),
            bigBadge(r.allIdentical, r.allIdentical ? 'Every stream-copied segment is bit-identical to its source' : 'Some packets differ from the source', null),
            h('table', { class: 'vt' },
              h('tr', {}, h('th', {}, 'Segment'), h('th', {}, 'Packets'), h('th', {}, 'Result')),
              r.results.map((x) => h('tr', {}, h('td', {}, x.label), h('td', {}, String(x.packets)),
                h('td', { class: x.status === 'identical' ? 'okc' : x.status === 'mismatch' ? 'badc' : '' },
                  x.status === 'identical' ? 'bit-identical ✓' : x.status === 'mismatch' ? 'differs ✗' : 're-encoded (not compared)')))));
        }
      } catch (e) {
        status.textContent = `Failed: ${cleanError(e)}`;
      } finally {
        off();
        busy = false;
        resultButtons();
      }
    };
    const resultButtons = () => dlg.setButtons([
      { label: 'Show in folder', onClick: () => api.showItem(res.outPath) },
      ...(v.cropExact ? [] : [{ label: 'Deep verify (packet hashes)', onClick: deep }]),
      { label: 'Done', kind: 'primary', onClick: () => dlg.close(true) },
    ]);
    resultButtons();
  }
}
