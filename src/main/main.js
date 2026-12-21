const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fsp = require('fs').promises;
const { spawn, execFile } = require('child_process');
const { runExports, cancelCurrentExport } = require('./exporter');

// Single-instance so double-clicking a .vsplit on Windows routes to the
// running app via 'second-instance' instead of opening a second window.
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

// Inside a packaged app the binaries live in app.asar.unpacked (see asarUnpack
// in package.json), but the packages resolve paths from __dirname inside the
// asar. Rewriting the prefix points require() results at the real files.
function unpacked(p) {
  return String(p).includes('app.asar')
    ? String(p).replace('app.asar', 'app.asar.unpacked')
    : p;
}
const ffmpegPath = unpacked(require('ffmpeg-static'));
const ffprobeStatic = { path: unpacked(require('ffprobe-static').path) };

let mainWindow = null;
let decodeProc = null;
let decodeReqId = 0;

const VIDEO_EXTENSIONS = [
  'mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'wmv', 'flv', 'f4v',
  'mpg', 'mpeg', 'ts', 'm2ts', 'mts', '3gp', 'ogv', 'divx', 'vob', 'rm'
];
const AUDIO_EXTENSIONS = ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'oga', 'opus', 'wma', 'aiff', 'aif', 'm4b'];

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 980,
    minHeight: 620,
    backgroundColor: '#16181d',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 14, y: 15 },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.webContents.on('did-finish-load', trySendProjectOpen);
}

// ---------- Project file open requests (double-click / open-with) ----------

let pendingProjectFile = null;

function trySendProjectOpen() {
  if (pendingProjectFile && mainWindow && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send('project:open-request', pendingProjectFile);
    pendingProjectFile = null;
  }
}

app.on('open-file', (event, filePath) => {
  event.preventDefault();
  if (String(filePath).endsWith('.vsplit')) {
    pendingProjectFile = filePath;
    trySendProjectOpen();
  }
});

app.on('second-instance', (_event, argv) => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
  const file = argv.find((a) => String(a).endsWith('.vsplit'));
  if (file) {
    pendingProjectFile = file;
    trySendProjectOpen();
  }
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ---------- Video open dialog ----------

ipcMain.handle('dialog:open-video', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Open a video or audio file',
    properties: ['openFile'],
    filters: [
      { name: 'Media', extensions: [...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS] },
      { name: 'All Files', extensions: ['*'] },
    ],
  });
  if (res.canceled || res.filePaths.length === 0) return null;
  return res.filePaths[0];
});

// ---------- ffprobe ----------

function probeFile(filePath) {
  return new Promise((resolve, reject) => {
    execFile(
      ffprobeStatic.path,
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`Could not read file: ${(stderr || err.message).split('\n').slice(-3).join(' ').trim()}`));
          return;
        }
        try {
          const info = JSON.parse(stdout);
          const streams = info.streams || [];
          const video = streams.find((s) => s.codec_type === 'video');
          const audio = streams.find((s) => s.codec_type === 'audio');
          const duration = parseFloat(
            (info.format && info.format.duration) ||
            (video && video.duration) ||
            (audio && audio.duration) || '0'
          );
          if (!duration || !isFinite(duration) || duration <= 0) {
            reject(new Error('Could not determine the duration of this file.'));
            return;
          }
          let fps = null;
          if (video && video.r_frame_rate && video.r_frame_rate.includes('/')) {
            const [num, den] = video.r_frame_rate.split('/').map(Number);
            if (den > 0) fps = num / den;
          }
          resolve({
            path: filePath,
            name: path.basename(filePath),
            duration,
            width: video ? video.width : null,
            height: video ? video.height : null,
            hasAudio: !!audio,
            fps,
            // Source audio characteristics — used to pick a lossless export
            // format that preserves the original bit depth/channels.
            audioInfo: audio ? {
              sampleRate: audio.sample_rate ? parseInt(audio.sample_rate, 10) : null,
              channels: audio.channels || null,
              sampleFmt: audio.sample_fmt || null,
              bits: audio.bits_per_raw_sample ? parseInt(audio.bits_per_raw_sample, 10) : null,
              codec: audio.codec_name || null,
            } : null,
          });
        } catch (e) {
          reject(new Error('Could not parse media information.'));
        }
      }
    );
  });
}

ipcMain.handle('media:probe', async (_event, filePath) => probeFile(filePath));

// ---------- Audio decode for waveform (ffmpeg -> s16le mono 8kHz, streamed) ----------

ipcMain.handle('media:decode-audio', async (_event, filePath, duration) => {
  // Kill any in-flight decode
  if (decodeProc) {
    decodeProc.kill('SIGKILL');
    decodeProc = null;
  }
  const reqId = ++decodeReqId;
  const totalBytes = Math.ceil(duration * 8000 * 2); // mono, 8kHz, 16-bit
  const proc = spawn(ffmpegPath, [
    '-v', 'error',
    '-i', filePath,
    '-vn',
    '-map', '0:a:0',
    '-ac', '1',
    '-ar', '8000',
    '-f', 's16le',
    'pipe:1',
  ]);
  decodeProc = proc;
  let sent = 0;
  let lastProgress = 0;

  proc.stdout.on('data', (chunk) => {
    sent += chunk.length;
    mainWindow.webContents.send('audio:chunk', { reqId, buffer: chunk });
    const now = Date.now();
    if (now - lastProgress > 200) {
      lastProgress = now;
      mainWindow.webContents.send('audio:progress', {
        reqId,
        fraction: Math.min(0.99, sent / totalBytes),
      });
    }
  });

  let stderrTail = '';
  proc.stderr.on('data', (d) => {
    stderrTail = (stderrTail + d.toString()).slice(-2000);
  });

  return new Promise((resolve) => {
    proc.on('close', (code) => {
      if (decodeProc === proc) decodeProc = null;
      if (reqId !== decodeReqId) {
        // superseded by a newer request
        resolve({ reqId, status: 'superseded' });
        return;
      }
      if (code === 0) {
        mainWindow.webContents.send('audio:done', { reqId });
        resolve({ reqId, status: 'done' });
      } else {
        mainWindow.webContents.send('audio:error', { reqId, message: stderrTail || `ffmpeg exited with code ${code}` });
        resolve({ reqId, status: 'error' });
      }
    });
    proc.on('error', (err) => {
      if (decodeProc === proc) decodeProc = null;
      mainWindow.webContents.send('audio:error', { reqId, message: err.message });
      resolve({ reqId, status: 'error' });
    });
  });
});

// ---------- Export ----------

ipcMain.handle('dialog:choose-export-dir', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a folder for the exported sections',
    buttonLabel: 'Export here',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || res.filePaths.length === 0) return null;
  return res.filePaths[0];
});

ipcMain.handle('export:run', async (_event, payload) => {
  return runExports(payload, (ev) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('export:event', ev);
    }
  });
});

ipcMain.handle('export:cancel', async () => {
  cancelCurrentExport();
});

ipcMain.handle('shell:reveal', async (_event, filePath) => {
  shell.showItemInFolder(filePath);
});

ipcMain.handle('shell:open-path', async (_event, target) => {
  await shell.openPath(target);
});

// ---------- Project files (.vsplit) ----------

ipcMain.handle('app:version', () => app.getVersion());

ipcMain.handle('project:save-dialog', async (_event, defaultName) => {
  const res = await dialog.showSaveDialog(mainWindow, {
    title: 'Save project',
    defaultPath: `${defaultName || 'project'}.vsplit`,
    filters: [{ name: 'Video Splitter Project', extensions: ['vsplit'] }],
  });
  return res.canceled ? null : res.filePath;
});

ipcMain.handle('project:save', async (_event, filePath, data) => {
  try {
    await fsp.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('project:open-dialog', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Open project',
    properties: ['openFile'],
    filters: [{ name: 'Video Splitter Project', extensions: ['vsplit'] }],
  });
  return res.canceled ? null : res.filePaths[0];
});

ipcMain.handle('project:read', async (_event, filePath) => {
  try {
    return { ok: true, content: await fsp.readFile(filePath, 'utf8') };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('file:stat', async (_event, filePath) => {
  try {
    const s = await fsp.stat(filePath);
    return { size: s.size, mtimeMs: s.mtimeMs };
  } catch (_) {
    return null;
  }
});