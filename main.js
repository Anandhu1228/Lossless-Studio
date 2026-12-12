'use strict';
const { app, BrowserWindow, ipcMain, dialog, protocol, session, shell, nativeTheme, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');
const { Readable } = require('stream');
const cache = require('./src/main/cache');
const exporter = require('./src/main/exporter');
const { ffmpegPath } = require('./src/main/ffbin');
const { run, createJob } = require('./src/main/proc');

// One privileged scheme serves both the UI and the imported media, so the renderer stays
// same-origin (needed for Web Audio gain on <video>) and nothing is ever loaded over the network.
protocol.registerSchemesAsPrivileged([{
  scheme: 'app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
}]);

const SRC_DIR = path.join(__dirname, 'src');
const SELFTEST_ARG = process.argv.find((a) => a === '--preview-selftest' || a.startsWith('--preview-selftest='));
const UITEST = process.argv.includes('--ui-selftest');
const SELFTEST = Boolean(SELFTEST_ARG) || UITEST;
const UITEST_OUT = path.join(__dirname, 'test-output', 'ui-selftest');
const SELFTEST_DIR = SELFTEST_ARG && SELFTEST_ARG.includes('=')
  ? SELFTEST_ARG.slice(SELFTEST_ARG.indexOf('=') + 1)
  : path.join(__dirname, 'test-media', 'obs recordings');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
};

const mediaTokens = new Map();
function registerMedia(p) {
  const token = crypto.createHash('sha1').update(cache.keyOf(p)).digest('hex');
  mediaTokens.set(token, p);
  return `app://ui/media/${token}`;
}

async function serveMedia(req, token) {
  const file = mediaTokens.get(token);
  if (!file) return new Response('Unknown media', { status: 404 });
  const { size } = await fsp.stat(file);
  const type = MIME[path.extname(file).toLowerCase()] || 'video/mp4';
  const range = req.headers.get('range');
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      if (m[1] === '' && m[2] !== '') { start = Math.max(0, size - Number(m[2])); } else {
        start = Number(m[1] || 0);
        if (m[2] !== '') end = Math.min(Number(m[2]), size - 1);
      }
      if (start >= size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      status = 206;
    }
  }
  const stream = fs.createReadStream(file, { start, end });
  const headers = { 'Content-Type': type, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes' };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  return new Response(Readable.toWeb(stream), { status, headers });
}

async function serveStatic(pathname) {
  const file = path.normalize(path.join(SRC_DIR, pathname));
  if (!file.startsWith(SRC_DIR + path.sep)) return new Response('Forbidden', { status: 403 });
  try {
    const data = await fsp.readFile(file);
    return new Response(data, { headers: { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' } });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1100,
    minHeight: 680,
    backgroundColor: '#141318',
    title: 'Noctur Cut',
    icon: path.join(__dirname, 'build', 'icon.png'),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      autoplayPolicy: 'no-user-gesture-required',
      backgroundThrottling: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  let url = 'app://ui/renderer/index.html';
  if (UITEST) {
    url += `?uitest=${encodeURIComponent(path.join(__dirname, 'test-media', 'obs recordings'))}&image=${encodeURIComponent(path.join(__dirname, 'test-output', 'export results', 'still 4x3.png'))}`;
    win.setSize(1600, 960);
  } else if (SELFTEST) url += `?selftest=${encodeURIComponent(SELFTEST_DIR)}`;
  win.loadURL(url);
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12' && !app.isPackaged) win.webContents.toggleDevTools();
  });
}

app.on('web-contents-created', (_e, wc) => {
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e, url) => { if (!url.startsWith('app://ui/')) e.preventDefault(); });
});

app.whenReady().then(() => {
  nativeTheme.themeSource = 'dark';
  Menu.setApplicationMenu(null);
  // Local only: refuse every network request.
  session.defaultSession.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*', 'ftp://*/*'] },
    (_d, cb) => cb({ cancel: true }),
  );
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  protocol.handle('app', (req) => {
    const u = new URL(req.url);
    if (u.host !== 'ui') return new Response('Not found', { status: 404 });
    const p = decodeURIComponent(u.pathname);
    if (p.startsWith('/media/')) return serveMedia(req, p.slice(7));
    return serveStatic(p);
  });
  createWindow();
});

app.on('window-all-closed', () => app.quit());

// ------------------------------------------------------------------------------------------------
// IPC
// ------------------------------------------------------------------------------------------------

const VIDEO_EXT = ['mp4', 'mov', 'mkv', 'm4v', 'webm', 'avi', 'ts', 'mts', 'm2ts', 'flv'];
const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'webp', 'bmp'];

ipcMain.handle('dialog:openMedia', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Import videos and images',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Videos and images', extensions: [...VIDEO_EXT, ...IMAGE_EXT] },
      { name: 'Videos', extensions: VIDEO_EXT },
      { name: 'Images', extensions: IMAGE_EXT },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  return r.canceled ? [] : r.filePaths;
});

ipcMain.handle('dialog:chooseFolder', async (_e, defaultPath) => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose export folder', defaultPath, properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('media:probe', async (_e, p) => {
  const probe = await cache.getProbe(p);
  return { ...probe, url: registerMedia(p) };
});

ipcMain.handle('media:keyframes', async (_e, p) => {
  const kf = await cache.getKeyframes(p);
  return { times: kf.keyframes.map((k) => k.pts), videoStart: kf.videoStart, videoEnd: kf.videoEnd };
});

ipcMain.handle('media:thumbnails', (_e, p) => cache.getThumbnails(p));
ipcMain.handle('media:waveform', async (_e, p) => {
  const probe = await cache.getProbe(p);
  if (!probe.audio.length) return null;
  return cache.getWaveform(p);
});

let encoders = null;
async function getEncoders() {
  if (!encoders) {
    const { stdout } = await run(ffmpegPath, ['-hide_banner', '-encoders']);
    encoders = stdout.toString('utf8').split(/\r?\n/).map((l) => /^\s[VAS.][F.][S.][X.][B.][D.]\s+(\S+)/.exec(l)).filter(Boolean).map((m) => m[1]);
  }
  return encoders;
}

ipcMain.handle('app:info', async () => {
  const { stdout } = await run(ffmpegPath, ['-hide_banner', '-version']);
  const encoders = await getEncoders();
  const { gpuEncoders, vendor } = require('./src/main/hwenc');
  const gpu = await gpuEncoders(encoders);
  return {
    version: app.getVersion(),
    electron: process.versions.electron,
    ffmpeg: stdout.toString('utf8').split(/\r?\n/)[0],
    encoders,
    gpu,
    gpuLabel: { h264: vendor(gpu.h264), hevc: vendor(gpu.hevc), av1: vendor(gpu.av1) },
    videosDir: app.getPath('videos'),
  };
});

// ---- export ------------------------------------------------------------------------------------

let currentJob = null;
const exportsDone = new Map();

ipcMain.handle('export:plan', async (_e, project) => exporter.serializePlan(await exporter.buildPlan(project)));

function sanitizeName(n) {
  return String(n || 'export').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim() || 'export';
}

ipcMain.handle('export:resolvePath', async (_e, { folder, fileName, ext }) => {
  const p = path.join(folder, `${sanitizeName(fileName)}${ext}`);
  return { path: p, exists: fs.existsSync(p) };
});

ipcMain.handle('export:start', async (e, { project, outPath, assets }) => {
  if (currentJob) throw new Error('An export is already running.');
  const job = createJob();
  currentJob = job;
  try {
    const res = await exporter.exportProject(project, outPath, {
      job,
      assets: assets || {},
      onProgress: (p) => { if (!e.sender.isDestroyed()) e.sender.send('export:progress', p); },
    });
    exportsDone.set(cache.keyOf(outPath), res.plan);
    return { outPath, verification: res.verification, plan: exporter.serializePlan(res.plan) };
  } catch (err) {
    if (err.cancelled) return { cancelled: true };
    throw err;
  } finally {
    currentJob = null;
  }
});

ipcMain.handle('export:cancel', () => { if (currentJob) currentJob.cancel(); });

ipcMain.handle('audio:saveDialog', async (_e, { name, ext }) => {
  const folder = app.getPath('music') || app.getPath('videos');
  const r = await dialog.showSaveDialog(win, {
    title: 'Save extracted audio',
    defaultPath: path.join(folder, `${sanitizeName(name)}${ext}`),
    filters: ext === '.mkv'
      ? [{ name: 'Matroska', extensions: ['mkv'] }]
      : [{ name: 'MPEG-4 audio', extensions: ['m4a'] }],
  });
  return r.canceled ? null : r.filePath;
});

ipcMain.handle('audio:extract', async (e, { project, clipId, outPath, assets }) => {
  if (currentJob) throw new Error('An export is already running.');
  const job = createJob();
  currentJob = job;
  const send = (p) => { if (!e.sender.isDestroyed()) e.sender.send('audio:progress', p); };
  try {
    if (clipId) {
      const clip = (project.clips || []).find((c) => c.id === clipId);
      if (!clip || clip.kind === 'image') throw new Error('Choose a video clip that has audio.');
      send({ fraction: 0.2, detail: 'Copying audio…' });
      const res = await exporter.extractClipAudio(clip.path, clip.in, clip.out, outPath, { job });
      send({ fraction: 1, detail: 'Audio extracted.' });
      return res;
    }
    return await exporter.extractTimelineAudio(project, outPath, { job, assets: assets || {}, onProgress: send });
  } catch (err) {
    if (err.cancelled) return { cancelled: true };
    throw err;
  } finally {
    currentJob = null;
  }
});

ipcMain.handle('export:deepVerify', async (e, outPath) => {
  const plan = exportsDone.get(cache.keyOf(outPath));
  if (!plan) throw new Error('Unknown export.');
  const job = createJob();
  currentJob = job;
  try {
    return await exporter.deepVerify(plan, outPath, {
      job,
      onProgress: (p) => { if (!e.sender.isDestroyed()) e.sender.send('verify:progress', p); },
    });
  } catch (err) {
    if (err.cancelled) return { cancelled: true };
    throw err;
  } finally {
    currentJob = null;
  }
});

ipcMain.handle('shell:showItem', (_e, p) => shell.showItemInFolder(p));

// ---- projects ----------------------------------------------------------------------------------

const autosavePath = () => path.join(app.getPath('userData'), 'autosave.lsproj');

async function writeAtomic(p, text) {
  const tmp = `${p}.tmp`;
  await fsp.writeFile(tmp, text, 'utf8');
  await fsp.rename(tmp, p);
}

ipcMain.handle('project:autosave', async (_e, json) => {
  if (SELFTEST) return null;
  await fsp.mkdir(app.getPath('userData'), { recursive: true });
  await writeAtomic(autosavePath(), json);
  return autosavePath();
});

ipcMain.handle('project:loadAutosave', async () => {
  if (SELFTEST) return null;
  try { return await fsp.readFile(autosavePath(), 'utf8'); } catch { /* first launch under the new name */ }
  try {
    return await fsp.readFile(path.join(app.getPath('appData'), 'Lossless Studio', 'autosave.lsproj'), 'utf8');
  } catch { return null; }
});

ipcMain.handle('project:saveDialog', async (_e, name) => {
  const r = await dialog.showSaveDialog(win, {
    title: 'Save project',
    defaultPath: path.join(app.getPath('documents'), `${sanitizeName(name)}.lsproj`),
    filters: [{ name: 'Noctur Cut project', extensions: ['lsproj'] }],
  });
  return r.canceled ? null : r.filePath;
});

ipcMain.handle('project:write', async (_e, { filePath, json }) => {
  if (!/\.lsproj$/i.test(filePath)) throw new Error('Project files must use the .lsproj extension.');
  await writeAtomic(filePath, json);
  return filePath;
});

ipcMain.handle('project:open', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Open project',
    properties: ['openFile'],
    filters: [{ name: 'Noctur Cut project', extensions: ['lsproj', 'json'] }],
  });
  if (r.canceled) return null;
  return { filePath: r.filePaths[0], json: await fsp.readFile(r.filePaths[0], 'utf8') };
});

// ---- preview self-test -------------------------------------------------------------------------

ipcMain.handle('selftest:shot', async (e, name) => {
  if (!UITEST) return null;
  const img = await BrowserWindow.fromWebContents(e.sender).webContents.capturePage();
  await fsp.mkdir(UITEST_OUT, { recursive: true });
  const file = path.join(UITEST_OUT, `${name}.png`);
  await fsp.writeFile(file, img.toPNG());
  return file;
});

ipcMain.handle('selftest:report', (_e, report) => {
  console.log(`${UITEST ? 'UI' : 'PREVIEW'} SELFTEST REPORT\n${JSON.stringify(report, null, 2)}`);
  setTimeout(() => app.exit(report && report.pass ? 0 : 1), 200);
});
