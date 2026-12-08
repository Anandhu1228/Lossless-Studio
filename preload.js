'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const listen = (channel) => (cb) => {
  const handler = (_e, data) => cb(data);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('api', {
  appInfo: () => ipcRenderer.invoke('app:info'),
  openMediaDialog: () => ipcRenderer.invoke('dialog:openMedia'),
  chooseFolder: (defaultPath) => ipcRenderer.invoke('dialog:chooseFolder', defaultPath),
  pathForFile: (file) => webUtils.getPathForFile(file),

  probe: (p) => ipcRenderer.invoke('media:probe', p),
  keyframes: (p) => ipcRenderer.invoke('media:keyframes', p),
  thumbnails: (p) => ipcRenderer.invoke('media:thumbnails', p),
  waveform: (p) => ipcRenderer.invoke('media:waveform', p),

  planExport: (project) => ipcRenderer.invoke('export:plan', project),
  resolveExportPath: (args) => ipcRenderer.invoke('export:resolvePath', args),
  startExport: (project, outPath, assets) => ipcRenderer.invoke('export:start', { project, outPath, assets }),
  cancelExport: () => ipcRenderer.invoke('export:cancel'),
  deepVerify: (outPath) => ipcRenderer.invoke('export:deepVerify', outPath),
  onExportProgress: listen('export:progress'),
  onVerifyProgress: listen('verify:progress'),
  showItem: (p) => ipcRenderer.invoke('shell:showItem', p),

  saveAudioDialog: (name, ext) => ipcRenderer.invoke('audio:saveDialog', { name, ext }),
  extractAudio: (args) => ipcRenderer.invoke('audio:extract', args),
  onAudioProgress: listen('audio:progress'),

  autosave: (json) => ipcRenderer.invoke('project:autosave', json),
  loadAutosave: () => ipcRenderer.invoke('project:loadAutosave'),
  saveProjectDialog: (name) => ipcRenderer.invoke('project:saveDialog', name),
  writeProject: (filePath, json) => ipcRenderer.invoke('project:write', { filePath, json }),
  openProject: () => ipcRenderer.invoke('project:open'),

  selftestReport: (report) => ipcRenderer.invoke('selftest:report', report),
  selftestShot: (name) => ipcRenderer.invoke('selftest:shot', name),
});
