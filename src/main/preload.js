const { contextBridge, ipcRenderer } = require('electron');

// Sandboxed preload's `url` polyfill lacks pathToFileURL, so build file URLs by hand.
function toMediaUrl(filePath) {
  let p = String(filePath).replace(/\\/g, '/');
  if (!p.startsWith('/')) p = '/' + p; // e.g. C:/foo -> /C:/foo (file:///C:/foo)
  const encoded = p
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/%3A/gi, ':'))
    .join('/');
  return 'file://' + encoded;
}

contextBridge.exposeInMainWorld('api', {
  toMediaUrl,
  openVideo: () => ipcRenderer.invoke('dialog:open-video'),
  probe: (filePath) => ipcRenderer.invoke('media:probe', filePath),
  decodeAudio: (filePath, duration) => ipcRenderer.invoke('media:decode-audio', filePath, duration),
  chooseExportDir: () => ipcRenderer.invoke('dialog:choose-export-dir'),
  startExport: (payload) => ipcRenderer.invoke('export:run', payload),
  cancelExport: () => ipcRenderer.invoke('export:cancel'),
  reveal: (filePath) => ipcRenderer.invoke('shell:reveal', filePath),
  openPath: (target) => ipcRenderer.invoke('shell:open-path', target),

  // Project files
  getAppVersion: () => ipcRenderer.invoke('app:version'),
  projectSaveDialog: (defaultName) => ipcRenderer.invoke('project:save-dialog', defaultName),
  projectSave: (filePath, data) => ipcRenderer.invoke('project:save', filePath, data),
  projectOpenDialog: () => ipcRenderer.invoke('project:open-dialog'),
  projectRead: (filePath) => ipcRenderer.invoke('project:read', filePath),
  fileStat: (filePath) => ipcRenderer.invoke('file:stat', filePath),
  onProjectOpenRequest: (cb) => {
    const handler = (_e, filePath) => cb(filePath);
    ipcRenderer.on('project:open-request', handler);
    return () => ipcRenderer.removeListener('project:open-request', handler);
  },

  onAudioEvent: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('audio:chunk', handler);
    ipcRenderer.on('audio:progress', handler);
    ipcRenderer.on('audio:done', handler);
    ipcRenderer.on('audio:error', handler);
    return () => {
      ipcRenderer.removeListener('audio:chunk', handler);
      ipcRenderer.removeListener('audio:progress', handler);
      ipcRenderer.removeListener('audio:done', handler);
      ipcRenderer.removeListener('audio:error', handler);
    };
  },
  onExportEvent: (cb) => {
    const handler = (_e, ev) => cb(ev);
    ipcRenderer.on('export:event', handler);
    return () => ipcRenderer.removeListener('export:event', handler);
  },
});