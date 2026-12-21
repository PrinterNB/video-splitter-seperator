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

// Map a source audio sample format to the highest-fidelity WAV PCM codec, so
// lossless WAV exports keep the original bit depth / float-ness (no truncation).
function wavPcmCodecFor(audioInfo) {
  const fmt = (audioInfo && audioInfo.sampleFmt) || '';
  switch (fmt) {
    case 's16': case 's16p': return 'pcm_s16le';
    case 's24': case 's24p': case 's24le': return 'pcm_s24le';
    case 's32': case 's32le': return 'pcm_s32le';
    case 'u8': case 'u8p': return 'pcm_u8';
    case 'fltp': return 'pcm_f32le';
    case 'dblp': return 'pcm_f64le';
    default: return 'pcm_s24le'; // safe high-quality default
  }
}

// ffmpeg's out_time= is HH:MM:SS.microseconds
function parseOutTime(s) {
  const m = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(s);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + parseFloat(m[3]);
}

function buildArgs(section, input, out, audioInfo) {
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
    switch (section.format) {
      case 'flac':
        // Lossless; encoder preserves the source bit depth.
        args.push('-c:a', 'flac', '-compression_level', '8');
        break;
      case 'wav':
        // Lossless at the source's own sample format (bit depth / float).
        args.push('-c:a', wavPcmCodecFor(audioInfo));
        break;
      case 'alac':
        // Lossless Apple lossless in an .m4a container.
        args.push('-c:a', 'alac');
        break;
      case 'mp3':
        // Highest-quality VBR for compatibility when lossless isn't wanted.
        args.push('-c:a', 'libmp3lame', '-q:a', '0');
        break;
      default:
        // m4a / default — high-bitrate AAC.
        args.push('-c:a', 'aac', '-b:a', '256k');
        break;
    }
  } else {
    if (section.format === 'webm') {
      args.push('-c:v', 'libvpx-vp9', '-crf', '30', '-b:v', '0', '-c:a', 'libopus', '-b:a', '256k');
    } else {
      // mp4 / mov — frame-accurate re-encode with libx264
      args.push(
        '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '256k'
      );
      if (section.format === 'mov') args.push('-f', 'mov');
    }
    if (section.format === 'mp4') args.push('-movflags', '+faststart');
  }

  args.push('-y', out);
  return args;
}

function runOne(section, input, out, emit, audioInfo) {
  return new Promise((resolve) => {
    const dur = Math.max(0.01, section.end - section.start);
    const args = buildArgs(section, input, out, audioInfo);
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
  const { input, sections, outDir, audioInfo } = payload;
  fs.mkdirSync(outDir, { recursive: true });
  const results = [];

  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    if (cancelled) {
      results.push({ id: section.id, name: section.name, status: 'cancelled' });
      continue;
    }
    // ALAC lives in an .m4a container; ffmpeg can't infer a container from
    // a bare .alac extension.
    const ext = '.' + (section.format === 'alac' ? 'm4a' : section.format);
    const out = uniquePath(outDir, sanitizeName(section.name), ext);
    emit({ type: 'section-start', index: i, total: sections.length, name: section.name, out });
    const res = await runOne(section, input, out, emit, audioInfo);
    results.push({ id: section.id, name: section.name, ...res });
    emit({ type: 'section-done', index: i, total: sections.length, name: section.name, status: res.status });
  }

  return { results, cancelled };
}

module.exports = { runExports, cancelCurrentExport };