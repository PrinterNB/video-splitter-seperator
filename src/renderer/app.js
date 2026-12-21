/* global Timeline, WaveformPeaks, formatTimecode, parseTimecode */

const state = {
  file: null,          // { path, name, duration, width, height, hasAudio, fps, audioInfo }
  sections: [],        // { id, name, start, end, mode, format }
  selectedId: null,
  playhead: 0,
  playing: false,
  peaks: null,         // WaveformPeaks
  decodeReqId: 0,
  nextSectionNum: 1,
  scrubbing: false,    // true while the user is dragging the playhead (audio blip)
  projectPath: null,   // path of the loaded/saved .vsplit project, if any
  dirty: false,        // unsaved changes since last save/load
};

const $ = (id) => document.getElementById(id);
const video = $('preview-video');

let timeline = null;
let scrubPauseTimer = null;
let lastScrubSeek = 0;

// ---------------------------------------------------------------- init

window.addEventListener('DOMContentLoaded', () => {
  timeline = new Timeline($('timeline'), {
    getState: () => ({
      duration: state.file ? state.file.duration : 0,
      sections: state.sections,
      selectedId: state.selectedId,
      playhead: state.playhead,
      peaks: state.peaks,
      hasAudio: state.file ? state.file.hasAudio : false,
    }),
    onScrub: (t, immediate) => scrubTo(t, immediate),
    onScrubEnd: () => endScrub(),
    onSectionUpdate: (id, patch) => updateSection(id, patch, { fromTimeline: true }),
    onSelect: (id) => { state.selectedId = id; renderSections(); updateSelectBar(); timeline.requestDraw(); },
    onPlayheadSet: (t) => { state.playhead = t; },
  });

  bindToolbar();
  bindSidebar();
  bindKeyboard();
  bindVideo();
  bindAudioEvents();

  // Double-clicked / opened-with .vsplit file (open-file / second-instance)
  window.api.onProjectOpenRequest((p) => openProject(p));
});

// ---------------------------------------------------------------- open video

async function openVideo() {
  const filePath = await window.api.openVideo();
  if (!filePath) return;
  await loadVideo(filePath);
}

async function loadVideo(filePath) {
  let info;
  try {
    info = await window.api.probe(filePath);
  } catch (err) {
    alert(err.message || 'Could not open this file.');
    return;
  }

  // File fingerprint for project files (media-changed detection)
  const stat = await window.api.fileStat(filePath);
  if (stat) { info.size = stat.size; info.mtimeMs = stat.mtimeMs; }

  // reset
  stopPlayback();
  state.file = info;
  state.sections = [];
  state.selectedId = null;
  state.playhead = 0;
  state.peaks = null;
  state.nextSectionNum = 1;
  state.projectPath = null;
  state.dirty = true; // a freshly loaded video is an unsaved project
  updateTitle();
  video.pause();
  video.removeAttribute('src');
  video.load();

  $('empty-state').classList.add('hidden');
  $('main').classList.remove('hidden');
  $('transport').classList.remove('hidden');
  $('zoom-controls').classList.remove('hidden');
  $('file-info').classList.remove('hidden');
  $('file-name').textContent = info.name;
  $('file-name').title = info.path;
  const res = info.width && info.height ? `${info.width}×${info.height}` : 'audio';
  const fps = info.fps ? ` · ${info.fps.toFixed(2)} fps` : '';
  $('file-meta').textContent = `${formatTimecode(info.duration)} · ${res}${fps}`;
  $('duration-display').textContent = formatTimecode(info.duration);
  $('preview-wrap').classList.toggle('hidden', !info.width);
  $('preview-error').classList.add('hidden');

  video.src = window.api.toMediaUrl(info.path);
  video.load();

  timeline.fitAll();
  renderSections();
  updateSelectBar();
  updateTimeDisplay();

  if (info.hasAudio) startAudioDecode(info);
  timeline.requestDraw();
}

// ---------------------------------------------------------------- waveform decode

function startAudioDecode(info) {
  const peaks = new WaveformPeaks(info.duration);
  state.peaks = peaks;
  const reqId = ++state.decodeReqId;
  state.decodeReqId = reqId;
  $('decode-status').classList.remove('hidden');
  $('decode-text').textContent = 'Decoding audio…';
  window.api.decodeAudio(info.path, info.duration);
}

function bindAudioEvents() {
  window.api.onAudioEvent((data) => {
    // data shapes: {reqId, buffer} | {reqId, fraction} | {reqId} (done) | {reqId, message}
    if (data.reqId !== state.decodeReqId) return;
    if (data.buffer) {
      const bytes = new Uint8Array(data.buffer.buffer || data.buffer, data.buffer.byteOffset || 0, data.buffer.byteLength);
      if (bytes.byteOffset % 2 !== 0) {
        const aligned = new Uint8Array(bytes.length);
        aligned.set(bytes);
        state.peaks.push(new Int16Array(aligned.buffer));
      } else {
        state.peaks.push(new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length >> 1));
      }
      timeline.requestDraw();
    } else if (data.fraction !== undefined) {
      $('decode-text').textContent = `Decoding audio… ${Math.round(data.fraction * 100)}%`;
    } else if (data.message) {
      $('decode-text').textContent = `Audio decode failed: ${String(data.message).split('\n').slice(-1)[0].slice(0, 120)}`;
      setTimeout(() => $('decode-status').classList.add('hidden'), 4000);
    } else {
      // done
      state.peaks.finalize();
      $('decode-status').classList.add('hidden');
      timeline.requestDraw();
    }
  });
}

// ---------------------------------------------------------------- playback & scrubbing

function bindVideo() {
  video.addEventListener('error', () => {
    if (state.file && state.file.width) $('preview-error').classList.remove('hidden');
  });
  video.addEventListener('play', () => {
    if (state.scrubbing) return; // scrub audio blip, not real playback
    state.playing = true; updatePlayBtn(); startPlayLoop();
  });
  video.addEventListener('pause', () => { state.playing = false; updatePlayBtn(); });
  video.addEventListener('ended', () => { state.playing = false; updatePlayBtn(); });
}

function togglePlay() {
  if (!state.file) return;
  if (state.playing) {
    video.pause();
  } else {
    if (state.playhead >= state.file.duration - 0.05) state.playhead = 0;
    video.currentTime = state.playhead;
    const p = video.play();
    if (p) p.catch(() => { /* format not playable in Chromium; waveform/export still fine */ });
  }
}

let playLoopRaf = null;
function startPlayLoop() {
  if (playLoopRaf) return;
  const tick = () => {
    if (!state.playing) { playLoopRaf = null; return; }
    if (state.scrubbing) { playLoopRaf = requestAnimationFrame(tick); return; }
    state.playhead = video.currentTime;
    updateTimeDisplay();
    timeline.requestDraw();
    playLoopRaf = requestAnimationFrame(tick);
  };
  playLoopRaf = requestAnimationFrame(tick);
}

function stopPlayback() {
  video.pause();
  state.playing = false;
  updatePlayBtn();
}

function updatePlayBtn() {
  $('play-btn').textContent = state.playing ? '❚❚' : '▶';
}

function updateTimeDisplay() {
  $('time-display').textContent = formatTimecode(state.playhead, true);
}

function scrubTo(t, immediate) {
  if (!state.file) return;
  state.scrubbing = true;
  clearTimeout(scrubPauseTimer);
  state.playhead = Math.min(Math.max(0, t), state.file.duration);
  updateTimeDisplay();
  timeline.requestDraw();

  // audio blip: throttled seek + play, pause shortly after scrub stops
  const now = performance.now();
  if (immediate || now - lastScrubSeek > 120) {
    lastScrubSeek = now;
    try {
      video.currentTime = state.playhead;
      const p = video.play();
      if (p) p.catch(() => {});
    } catch (_) { /* not seekable */ }
  }
}

function endScrub() {
  clearTimeout(scrubPauseTimer);
  scrubPauseTimer = setTimeout(() => {
    state.scrubbing = false;
    video.pause();
    state.playing = false;
    updatePlayBtn();
  }, 250);
}

function setPlayhead(t, { seek = true } = {}) {
  if (!state.file) return;
  state.playhead = Math.min(Math.max(0, t), state.file.duration);
  if (seek && !state.playing) {
    try { video.currentTime = state.playhead; } catch (_) {}
  }
  updateTimeDisplay();
  timeline.requestDraw();
}

// ---------------------------------------------------------------- toolbar

function bindToolbar() {
  $('open-btn').addEventListener('click', openVideo);
  $('empty-open-btn').addEventListener('click', openVideo);
  $('open-project-btn').addEventListener('click', () => openProject());
  $('save-project-btn').addEventListener('click', saveProject);
  $('play-btn').addEventListener('click', togglePlay);
  $('zoom-in-btn').addEventListener('click', () => timeline.zoomIn());
  $('zoom-out-btn').addEventListener('click', () => timeline.zoomOut());
  $('zoom-fit-btn').addEventListener('click', () => timeline.fitAll());
  $('zoom-slider').addEventListener('input', (e) => {
    timeline.setSpan(timeline._sliderToSpan(Number(e.target.value)));
  });
}

// ---------------------------------------------------------------- sections

function addSection() {
  if (!state.file) return;
  const dur = state.file.duration;
  const len = Math.min(10, dur);
  let start = Math.min(state.playhead, Math.max(0, dur - len));
  const section = {
    id: newSectionId(),
    name: `Section ${state.nextSectionNum++}`,
    start,
    end: start + len,
    mode: 'video',
    format: 'mp4',
  };
  state.sections.push(section);
  state.selectedId = section.id;
  markDirty();
  renderSections();
  updateSelectBar();
  timeline.requestDraw();
  // scroll the new card into view and focus its name
  const card = document.querySelector(`[data-section-id="${section.id}"] .section-name-input`);
  if (card) { card.scrollIntoView({ block: 'nearest' }); card.focus(); card.select(); }
}

function updateSection(id, patch, opts = {}) {
  const s = state.sections.find((x) => x.id === id);
  if (!s) return;
  if (patch.start !== undefined) s.start = Math.max(0, patch.start);
  if (patch.end !== undefined) s.end = Math.min(state.file.duration, patch.end);
  if (patch.mode) {
    s.mode = patch.mode;
    s.format = s.mode === 'audio' ? 'flac' : 'mp4';
  }
  if (patch.format) s.format = patch.format;
  if (s.end <= s.start) s.end = Math.min(state.file.duration, s.start + 0.05);
  markDirty();
  renderSections();
  timeline.requestDraw();
}

function deleteSection(id) {
  state.sections = state.sections.filter((s) => s.id !== id);
  if (state.selectedId === id) state.selectedId = null;
  markDirty();
  renderSections();
  updateSelectBar();
  timeline.requestDraw();
}

function selectSection(id) {
  state.selectedId = id;
  renderSections();
  updateSelectBar();
  timeline.requestDraw();
}

function renderSections() {
  const list = $('sections-list');
  list.innerHTML = '';
  $('section-count').classList.toggle('hidden', state.sections.length === 0);
  $('section-count').textContent = String(state.sections.length);
  $('export-btn').disabled = state.sections.length === 0;
  $('export-btn').textContent = state.sections.length
    ? `Export ${state.sections.length} Section${state.sections.length > 1 ? 's' : ''}…`
    : 'Export';

  if (state.sections.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sections-empty';
    empty.innerHTML = 'No sections yet.<br />Load a video, then press <b>＋ Add Section</b>.';
    list.appendChild(empty);
    return;
  }

  for (const s of state.sections) {
    const card = document.createElement('div');
    card.className = 'section-card' + (s.id === state.selectedId ? ' selected' : '');
    card.dataset.sectionId = s.id;

    // top row: color dot, name, delete
    const top = document.createElement('div');
    top.className = 'section-card-top';
    const dot = document.createElement('span');
    dot.className = 'section-color';
    const nameInput = document.createElement('input');
    nameInput.className = 'section-name-input';
    nameInput.value = s.name;
    nameInput.maxLength = 80;
    nameInput.addEventListener('input', () => { s.name = nameInput.value; markDirty(); timeline.requestDraw(); });
    nameInput.addEventListener('pointerdown', (e) => e.stopPropagation());
    const del = document.createElement('button');
    del.className = 'section-delete';
    del.title = 'Delete section';
    del.textContent = '✕';
    del.addEventListener('click', (e) => { e.stopPropagation(); deleteSection(s.id); });
    top.append(dot, nameInput, del);

    // times row
    const times = document.createElement('div');
    times.className = 'section-times';
    const startInput = makeTimecodeInput(s.start, (v) => updateSection(s.id, { start: v }));
    const endInput = makeTimecodeInput(s.end, (v) => updateSection(s.id, { end: v }));
    const arrow = document.createElement('span');
    arrow.className = 'arrow';
    arrow.textContent = '→';
    const durLabel = document.createElement('span');
    durLabel.className = 'section-duration';
    durLabel.textContent = formatTimecode(s.end - s.start, true);
    times.append(startInput, arrow, endInput, durLabel);

    // options row
    const opts = document.createElement('div');
    opts.className = 'section-options';
    const modeSel = document.createElement('select');
    modeSel.className = 'section-select';
    for (const [val, label] of [['video', 'Video + Audio'], ['audio', 'Audio only']]) {
      const o = document.createElement('option');
      o.value = val; o.textContent = label;
      modeSel.appendChild(o);
    }
    modeSel.value = s.mode;
    modeSel.addEventListener('change', () => updateSection(s.id, { mode: modeSel.value }));
    modeSel.addEventListener('pointerdown', (e) => e.stopPropagation());

    const fmtSel = document.createElement('select');
    fmtSel.className = 'section-select';
    const fmtOptions = s.mode === 'audio'
      ? [['flac', 'FLAC — lossless'], ['wav', 'WAV — lossless'], ['alac', 'ALAC (M4A) — lossless'],
         ['m4a', 'AAC (M4A)'], ['mp3', 'MP3']]
      : [['mp4', 'MP4'], ['mov', 'MOV'], ['webm', 'WebM']];
    for (const [val, label] of fmtOptions) {
      const o = document.createElement('option');
      o.value = val; o.textContent = label;
      fmtSel.appendChild(o);
    }
    fmtSel.value = s.format;
    fmtSel.addEventListener('change', () => updateSection(s.id, { format: fmtSel.value }));
    fmtSel.addEventListener('pointerdown', (e) => e.stopPropagation());

    opts.append(modeSel, fmtSel);

    card.append(top, times, opts);
    card.addEventListener('click', (e) => {
      // Clicks on the card's own controls must not bubble up and trigger a
      // re-render — that would destroy the select/input mid-interaction
      // (open dropdowns snap shut, text fields lose focus).
      if (e.target.closest('input, select, button')) return;
      selectSection(s.id);
    });
    // double-click card: jump playhead to section start
    card.addEventListener('dblclick', () => setPlayhead(s.start));
    list.appendChild(card);
  }
}

function makeTimecodeInput(seconds, onCommit) {
  const input = document.createElement('input');
  input.className = 'timecode-input';
  input.value = formatTimecode(seconds, true);
  const commit = () => {
    const v = parseTimecode(input.value);
    if (v === null) {
      input.classList.add('invalid');
      return;
    }
    input.classList.remove('invalid');
    onCommit(v);
  };
  input.addEventListener('change', commit);
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { commit(); input.blur(); }
  });
  input.addEventListener('pointerdown', (e) => e.stopPropagation());
  return input;
}

function updateSelectBar() {
  const bar = $('select-bar');
  const s = state.sections.find((x) => x.id === state.selectedId);
  if (!s) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  $('select-name').textContent = s.name;
}

function bindSidebar() {
  $('add-section-btn').addEventListener('click', addSection);
  $('set-start-btn').addEventListener('click', setStartAtPlayhead);
  $('set-end-btn').addEventListener('click', setEndAtPlayhead);
  $('export-btn').addEventListener('click', startExportFlow);
}

function setStartAtPlayhead() {
  const s = state.sections.find((x) => x.id === state.selectedId);
  if (!s) return;
  updateSection(s.id, { start: Math.min(state.playhead, s.end - 0.05) });
}
function setEndAtPlayhead() {
  const s = state.sections.find((x) => x.id === state.selectedId);
  if (!s) return;
  updateSection(s.id, { end: Math.max(state.playhead, s.start + 0.05) });
}

// ---------------------------------------------------------------- keyboard

function bindKeyboard() {
  window.addEventListener('keydown', (e) => {
    const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement && document.activeElement.tagName);
    if (typing) return;

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      if (e.shiftKey) openProject();
      else openVideo();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveProject();
      return;
    }
    if (!state.file) return;

    switch (e.key) {
      case ' ':
        e.preventDefault();
        togglePlay();
        break;
      case 'i': case 'I':
        setStartAtPlayhead();
        break;
      case 'o': case 'O':
        if (!e.metaKey && !e.ctrlKey) setEndAtPlayhead();
        break;
      case '+': case '=':
        timeline.zoomIn();
        break;
      case '-': case '_':
        timeline.zoomOut();
        break;
      case '0':
        timeline.fitAll();
        break;
      case 'ArrowLeft': {
        e.preventDefault();
        const step = e.shiftKey && state.file.fps ? 1 / state.file.fps : 1;
        setPlayhead(state.playhead - step);
        break;
      }
      case 'ArrowRight': {
        e.preventDefault();
        const step = e.shiftKey && state.file.fps ? 1 / state.file.fps : 1;
        setPlayhead(state.playhead + step);
        break;
      }
      case 'n': case 'N':
        if (!e.metaKey && !e.ctrlKey) addSection();
        break;
      default:
        break;
    }
  });
}

// ---------------------------------------------------------------- project files

function updateTitle() {
  const base = 'Video Splitter';
  if (!state.projectPath) {
    document.title = state.dirty && state.file ? `${base} — unsaved` : base;
    return;
  }
  const name = state.projectPath.split(/[\\/]/).pop().replace(/\.vsplit$/i, '');
  document.title = `${name}${state.dirty ? ' •' : ''} — ${base}`;
}

function markDirty() {
  if (!state.dirty) { state.dirty = true; updateTitle(); }
}

async function saveProject() {
  if (!state.file) {
    alert('Load a video before saving a project.');
    return;
  }
  let target = state.projectPath;
  if (!target) {
    const defaultName = state.file.name.replace(/\.[^.]+$/, '') || 'project';
    target = await window.api.projectSaveDialog(defaultName);
    if (!target) return;
  }
  let appVersion = '';
  try { appVersion = await window.api.getAppVersion(); } catch (_) { /* non-fatal */ }
  const data = {
    format: 'video-splitter-project',
    version: 1,
    appVersion,
    savedAt: new Date().toISOString(),
    source: {
      path: state.file.path,
      name: state.file.name,
      duration: state.file.duration,
      size: state.file.size || null,
      mtimeMs: state.file.mtimeMs || null,
    },
    sections: state.sections.map((s) => ({
      name: s.name, start: s.start, end: s.end, mode: s.mode, format: s.format,
    })),
    playhead: state.playhead,
  };
  const res = await window.api.projectSave(target, data);
  if (res.ok) {
    state.projectPath = target;
    state.dirty = false;
    updateTitle();
  } else {
    alert('Could not save the project:\n' + res.error);
  }
}

async function openProject(fromPath) {
  let filePath = fromPath;
  if (!filePath) {
    filePath = await window.api.projectOpenDialog();
    if (!filePath) return;
  }

  let proj;
  try {
    const res = await window.api.projectRead(filePath);
    if (!res.ok) throw new Error(res.error);
    proj = JSON.parse(res.content);
  } catch (e) {
    alert('Could not open this project file:\n' + (e.message || e));
    return;
  }
  if (!proj || proj.format !== 'video-splitter-project') {
    alert('That file is not a Video Splitter project.');
    return;
  }

  // Resolve the source media (real editors go "media offline" when it's gone)
  let srcPath = proj.source && proj.source.path;
  let stat = srcPath ? await window.api.fileStat(srcPath) : null;
  if (!stat) {
    alert(`The source video for this project is not at its saved location:\n${srcPath || '(none)'}\n\nPlease locate the file.`);
    const picked = await window.api.openVideo();
    if (!picked) return;
    srcPath = picked;
    stat = await window.api.fileStat(srcPath);
  } else if (proj.source && proj.source.size != null &&
             (stat.size !== proj.source.size ||
              Math.abs(stat.mtimeMs - (proj.source.mtimeMs || 0)) > 2000)) {
    const keep = confirm(
      'The source video has changed since this project was saved.\n' +
      'Section times may no longer line up.\n\nContinue loading anyway?'
    );
    if (!keep) return;
  }

  await loadVideo(srcPath);
  if (!state.file) return; // load failed

  state.sections = (Array.isArray(proj.sections) ? proj.sections : []).map((s) => ({
    id: newSectionId(),
    name: typeof s.name === 'string' && s.name ? s.name : 'Section',
    start: Math.max(0, Number(s.start) || 0),
    end: Math.max(0.05, Number(s.end) || 0),
    mode: s.mode === 'audio' ? 'audio' : 'video',
    format: typeof s.format === 'string' ? s.format : (s.mode === 'audio' ? 'flac' : 'mp4'),
  }));
  state.nextSectionNum = state.sections.length + 1;
  state.selectedId = null;
  state.projectPath = filePath;
  state.dirty = false;
  if (typeof proj.playhead === 'number' && isFinite(proj.playhead)) {
    setPlayhead(Math.min(proj.playhead, state.file.duration));
  }
  renderSections();
  updateSelectBar();
  updateTitle();
  timeline.requestDraw();
}

function newSectionId() {
  return 'sec-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
}

// ---------------------------------------------------------------- export

let exportUnsub = null;

async function startExportFlow() {
  if (!state.sections.length || !state.file) return;
  const outDir = await window.api.chooseExportDir();
  if (!outDir) return;

  openExportModal(state.sections.length);

  const payload = {
    input: state.file.path,
    outDir,
    audioInfo: state.file.audioInfo || null,
    sections: state.sections.map((s) => ({
      id: s.id, name: s.name || 'section', mode: s.mode, format: s.format,
      start: s.start, end: s.end,
    })),
  };

  exportUnsub = window.api.onExportEvent(handleExportEvent);
  let result;
  try {
    result = await window.api.startExport(payload);
  } catch (err) {
    result = { results: [], cancelled: false, error: err.message };
  }
  if (exportUnsub) { exportUnsub(); exportUnsub = null; }
  finishExportModal(result);
}

const jobEls = new Map();

function openExportModal(total) {
  $('export-modal').classList.remove('hidden');
  $('export-modal-title').textContent = `Exporting ${total} section${total > 1 ? 's' : ''}…`;
  $('export-overall').classList.remove('hidden');
  $('export-overall-bar').style.width = '0%';
  $('export-overall-text').textContent = '';
  $('export-results').classList.add('hidden');
  $('export-results').innerHTML = '';
  $('export-cancel-btn').classList.remove('hidden');
  $('export-close-btn').classList.add('hidden');
  const jobs = $('export-jobs');
  jobs.innerHTML = '';
  jobEls.clear();
}

function handleExportEvent(ev) {
  if (ev.type === 'section-start') {
    const el = document.createElement('div');
    el.className = 'export-job active';
    el.innerHTML = `<span class="job-name"></span><span class="job-pct"></span><span class="job-status">⏳</span>`;
    el.querySelector('.job-name').textContent = `${ev.index + 1}. ${ev.name}`;
    $('export-jobs').appendChild(el);
    jobEls.set(ev.name + ev.index, el);
    $('export-overall-text').textContent = `Section ${ev.index + 1} of ${ev.total} — ${ev.name}`;
  } else if (ev.type === 'progress') {
    // find active job element
    const active = [...jobEls.values()].find((el) => el.classList.contains('active'));
    if (active) {
      active.querySelector('.job-pct').textContent = `${Math.round(ev.fraction * 100)}%`;
      const done = [...jobEls.values()].filter((el) => !el.classList.contains('active')).length;
      const total = jobEls.size || 1;
      $('export-overall-bar').style.width = `${Math.min(100, ((done + ev.fraction) / total) * 100)}%`;
    }
  } else if (ev.type === 'section-done') {
    const active = [...jobEls.values()].find((el) => el.classList.contains('active'));
    if (active) {
      active.classList.remove('active');
      const st = active.querySelector('.job-status');
      st.textContent = ev.status === 'done' ? '✓' : ev.status === 'cancelled' ? '␘' : '✗';
      st.style.color = ev.status === 'done' ? '#34d399' : ev.status === 'cancelled' ? '#9aa1ad' : '#ef4444';
      active.querySelector('.job-pct').textContent = '';
    }
  }
}

function finishExportModal(result) {
  const results = result.results || [];
  const doneCount = results.filter((r) => r.status === 'done').length;
  $('export-modal-title').textContent = result.cancelled
    ? 'Export cancelled'
    : `Export finished — ${doneCount} of ${results.length} saved`;
  $('export-overall').classList.add('hidden');
  $('export-cancel-btn').classList.add('hidden');
  $('export-close-btn').classList.remove('hidden');

  const box = $('export-results');
  box.classList.remove('hidden');
  box.innerHTML = '';
  for (const r of results) {
    const el = document.createElement('div');
    el.className = 'export-result';
    const name = document.createElement('span');
    name.className = 'res-name';
    name.textContent = r.name;
    el.appendChild(name);
    if (r.status === 'done') {
      const reveal = document.createElement('button');
      reveal.className = 'btn btn-small';
      reveal.textContent = 'Show';
      reveal.addEventListener('click', () => window.api.reveal(r.out));
      el.appendChild(reveal);
    } else if (r.status === 'failed') {
      const err = document.createElement('span');
      err.className = 'res-error';
      err.textContent = r.error || 'failed';
      err.title = r.error || '';
      el.appendChild(err);
    } else {
      const st = document.createElement('span');
      st.className = 'res-error';
      st.style.color = 'var(--text-faint)';
      st.textContent = r.status;
      el.appendChild(st);
    }
    box.appendChild(el);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  $('export-cancel-btn').addEventListener('click', () => window.api.cancelExport());
  $('export-close-btn').addEventListener('click', () => $('export-modal').classList.add('hidden'));
});