const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
// See unpacked() in main.js — packaged apps keep binaries outside the asar.
const rawFfmpeg = String(require('ffmpeg-static'));
const ffmpegPath = rawFfmpeg.includes('app.asar')
  ? rawFfmpeg.replace('app.asar', 'app.asar.unpacked')
  : rawFfmpeg;

let currentProc = null;
let cancelled = false;

function cancelCurrentExport() {
  cancelled = true;
  if (currentProc) currentProc.kill('SIGKILL');
}

function sanitizeName(name) {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || 'section';
}

function uniquePath(dir, base, ext) {
  let p = path.join(dir, base + ext);
  let i = 2;
  while (fs.existsSync(p)) {
    p = path.join(dir, `${base} (${i})${ext}`);
    i += 1;
  }
  return p;
}

// ffmpeg's out_time= is HH:MM:SS.microseconds
function parseOutTime(s) {
  const m = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(s);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + parseFloat(m[3]);
}

function buildArgs(section, input, out) {
  const dur = Math.max(0.01, section.end - section.start);
  const args = [
    '-hide_banner',
    '-nostdin',
    '-nostats',
    '-progress', 'pipe:1',
    '-ss', String(section.start),
    '-i', input,
    '-t', String(dur),
  ];

  if (section.mode === 'audio') {
    args.push('-vn');
    if (section.format === 'mp3') {
      args.push('-c:a', 'libmp3lame', '-q:a', '2');
    } else if (section.format === 'wav') {
      args.push('-c:a', 'pcm_s16le');
    } else {
      // m4a / default
      args.push('-c:a', 'aac', '-b:a', '192k');
    }
  } else {
    if (section.format === 'webm') {
      args.push('-c:v', 'libvpx-vp9', '-crf', '30', '-b:v', '0', '-c:a', 'libopus', '-b:a', '160k');
    } else {
      // mp4 / mov — frame-accurate re-encode with libx264
      args.push(
        '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '192k'
      );
      if (section.format === 'mov') args.push('-f', 'mov');
    }
    if (section.format === 'mp4') args.push('-movflags', '+faststart');
  }

  args.push('-y', out);
  return args;
}

function runOne(section, input, out, emit) {
  return new Promise((resolve) => {
    const dur = Math.max(0.01, section.end - section.start);
    const args = buildArgs(section, input, out);
    let stderrTail = '';
    let settled = false;

    const proc = spawn(ffmpegPath, args);
    currentProc = proc;

    proc.stdout.on('data', (d) => {
      const text = d.toString();
      for (const line of text.split('\n')) {
        if (line.startsWith('out_time=')) {
          const t = parseOutTime(line.slice('out_time='.length));
          if (t !== null) {
            emit({ type: 'progress', name: section.name, fraction: Math.min(1, t / dur) });
          }
        }
      }
    });
    proc.stderr.on('data', (d) => {
      stderrTail = (stderrTail + d.toString()).slice(-4000);
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (currentProc === proc) currentProc = null;
      resolve(result);
    };

    proc.on('error', (err) => finish({ status: 'failed', error: err.message }));
    proc.on('close', (code, signal) => {
      try {
        if (cancelled && (signal || code !== 0)) {
          finish({ status: 'cancelled' });
        } else if (code === 0) {
          finish({ status: 'done', out });
        } else {
          const tail = stderrTail.split('\n').filter(Boolean).slice(-4).join(' ');
          finish({ status: 'failed', error: tail || `ffmpeg exited with code ${code}` });
        }
      } catch (e) {
        finish({ status: 'failed', error: e.message });
      }
    });
  });
}

/**
 * payload: { input, sections: [{ id, name, mode, format, start, end }], outDir }
 * emit(ev): progress events forwarded to the renderer.
 * Returns { results: [{ id, name, out, status, error }], cancelled }
 */
async function runExports(payload, emit) {
  cancelled = false;
  const { input, sections, outDir } = payload;
  fs.mkdirSync(outDir, { recursive: true });
  const results = [];

  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    if (cancelled) {
      results.push({ id: section.id, name: section.name, status: 'cancelled' });
      continue;
    }
    const ext = '.' + section.format;
    const out = uniquePath(outDir, sanitizeName(section.name), ext);
    emit({ type: 'section-start', index: i, total: sections.length, name: section.name, out });
    const res = await runOne(section, input, out, emit);
    results.push({ id: section.id, name: section.name, ...res });
    emit({ type: 'section-done', index: i, total: sections.length, name: section.name, status: res.status });
  }

  return { results, cancelled };
}

module.exports = { runExports, cancelCurrentExport };