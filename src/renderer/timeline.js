/**
 * Zoomable canvas timeline: ruler, waveform, section bands, playhead.
 * All state lives in app.js; the Timeline reads via `state` getter and
 * reports user intent through callbacks.
 */
class Timeline {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} hooks
   *   getState(): { duration, sections, selectedId, playhead, peaks, hasAudio }
   *   onScrub(t)            — playhead moved by user (audio blip handled by app)
   *   onScrubEnd()
   *   onSectionUpdate(id, patch) — {start,end} changed by dragging
   *   onSelect(id|null)
   *   onPlayheadSet(t)      — click without drag
   */
  constructor(canvas, hooks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.hooks = hooks;
    this.RULER_H = 26;
    this.view = { start: 0, span: 1 }; // seconds
    this.minSpan = 0.25;
    this._raf = null;
    this._drag = null; // { mode: 'scrub'|'move'|'start'|'end', ... }
    this._lastScrubAudio = 0;
    this._hoverX = null;

    this._bindEvents();
    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(canvas.parentElement);
    this.resize();
  }

  // ---------- coordinate helpers ----------

  get width() { return this.canvas.clientWidth; }
  get height() { return this.canvas.clientHeight; }
  get pxPerSec() { return this.width / this.view.span; }

  timeToX(t) { return (t - this.view.start) * this.pxPerSec; }
  xToTime(x) { return this.view.start + x / this.pxPerSec; }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.requestDraw();
  }

  // ---------- view ----------

  fitAll() {
    const { duration } = this.hooks.getState();
    if (!duration) return;
    this.view = { start: 0, span: duration };
    this.requestDraw();
    this._syncSlider();
  }

  setSpan(span, anchorT) {
    const { duration } = this.hooks.getState();
    if (!duration) return;
    const maxSpan = duration;
    const clamped = Math.min(maxSpan, Math.max(this.minSpan, span));
    if (anchorT === undefined) anchorT = this.view.start + this.view.span / 2;
    const anchorFrac = (anchorT - this.view.start) / this.view.span;
    let start = anchorT - anchorFrac * clamped;
    start = Math.min(Math.max(0, start), Math.max(0, duration - clamped));
    this.view = { start, span: clamped };
    this.requestDraw();
    this._syncSlider();
  }

  panBy(dt) {
    const { duration } = this.hooks.getState();
    if (!duration) return;
    let start = this.view.start + dt;
    start = Math.min(Math.max(0, start), Math.max(0, duration - this.view.span));
    this.view.start = start;
    this.requestDraw();
  }

  zoomIn() { this.setSpan(this.view.span / 1.6); }
  zoomOut() { this.setSpan(this.view.span * 1.6); }

  _sliderToSpan(v) {
    const { duration } = this.hooks.getState();
    const maxSpan = duration || 1;
    return this.minSpan * Math.pow(maxSpan / this.minSpan, 1 - v / 1000);
  }
  _spanToSlider(span) {
    const { duration } = this.hooks.getState();
    const maxSpan = duration || 1;
    return 1000 * (1 - Math.log(span / this.minSpan) / Math.log(maxSpan / this.minSpan));
  }
  _syncSlider() {
    const el = document.getElementById('zoom-slider');
    if (el) el.value = String(Math.round(this._spanToSlider(this.view.span)));
  }

  // ---------- drawing ----------

  requestDraw() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = null;
      this.draw();
    });
  }

  draw() {
    const { duration, sections, selectedId, playhead, peaks, hasAudio } = this.hooks.getState();
    if (!duration) return;
    const ctx = this.ctx;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const W = this.width, H = this.height;

    // background
    ctx.fillStyle = '#16181d';
    ctx.fillRect(0, 0, W, H);

    const trackTop = this.RULER_H;
    const trackH = H - trackTop;
    const midY = trackTop + trackH / 2;

    // waveform
    if (peaks && hasAudio) {
      ctx.fillStyle = '#5b8def';
      const t0 = this.view.start;
      const t1 = this.view.start + this.view.span;
      for (let x = 0; x < W; x++) {
        const a = this.xToTime(x);
        const b = this.xToTime(x + 1);
        const p = peaks.columnPeaks(a, b);
        if (!p) continue;
        const yMin = midY - p.max * (trackH / 2 - 4);
        const yMax = midY - p.min * (trackH / 2 - 4);
        ctx.fillRect(x, yMin, 1, Math.max(1, yMax - yMin));
      }
    } else if (hasAudio === false) {
      ctx.fillStyle = '#3a3f4a';
      ctx.font = '12px -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('No audio track', W / 2, midY);
    }

    // section bands
    for (const s of sections) {
      const x0 = this.timeToX(s.start);
      const x1 = this.timeToX(s.end);
      if (x1 < -20 || x0 > W + 20) continue;
      const sel = s.id === selectedId;
      const cx0 = Math.max(0, x0), cx1 = Math.min(W, x1);
      ctx.fillStyle = sel ? 'rgba(251,191,36,0.14)' : 'rgba(52,211,153,0.13)';
      ctx.fillRect(cx0, trackTop, cx1 - cx0, trackH);
      ctx.strokeStyle = sel ? '#fbbf24' : '#34d399';
      ctx.lineWidth = sel ? 2 : 1.5;
      // edges
      if (x0 >= -2 && x0 <= W + 2) { ctx.beginPath(); ctx.moveTo(x0, trackTop); ctx.lineTo(x0, H); ctx.stroke(); }
      if (x1 >= -2 && x1 <= W + 2) { ctx.beginPath(); ctx.moveTo(x1, trackTop); ctx.lineTo(x1, H); ctx.stroke(); }
      // top bar + label
      ctx.fillStyle = sel ? '#fbbf24' : '#34d399';
      ctx.fillRect(cx0, trackTop, cx1 - cx0, 3);
      if (cx1 - cx0 > 30) {
        ctx.font = '600 10.5px -apple-system, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillStyle = sel ? '#fbbf24' : '#6ee7b7';
        const label = s.name + (s.mode === 'audio' ? ' 🎧' : '');
        ctx.save();
        ctx.beginPath();
        ctx.rect(cx0 + 4, trackTop + 6, cx1 - cx0 - 8, 14);
        ctx.clip();
        ctx.fillText(label, cx0 + 6, trackTop + 16);
        ctx.restore();
      }
    }

    // ruler
    ctx.fillStyle = '#1a1d23';
    ctx.fillRect(0, 0, W, trackTop);
    ctx.strokeStyle = '#2a2e37';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, trackTop - 0.5); ctx.lineTo(W, trackTop - 0.5); ctx.stroke();

    const steps = [0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30,
      60, 120, 300, 600, 900, 1800, 3600, 7200];
    let step = steps[steps.length - 1];
    for (const s of steps) { if (s * this.pxPerSec >= 68) { step = s; break; } }
    const firstTick = Math.ceil(this.view.start / step) * step;
    ctx.font = '10px -apple-system, sans-serif';
    ctx.textAlign = 'left';
    for (let t = firstTick; t <= this.view.start + this.view.span; t += step) {
      const x = Math.round(this.timeToX(t)) + 0.5;
      ctx.strokeStyle = '#3a3f4a';
      ctx.beginPath(); ctx.moveTo(x, trackTop - 8); ctx.lineTo(x, trackTop); ctx.stroke();
      ctx.fillStyle = '#8a919d';
      ctx.fillText(formatTimecode(t, step < 1), x + 4, trackTop - 11);
      // minor ticks
      const minor = step / 5;
      for (let mt = t + minor; mt < t + step; mt += minor) {
        const mx = Math.round(this.timeToX(mt)) + 0.5;
        ctx.strokeStyle = '#2c313a';
        ctx.beginPath(); ctx.moveTo(mx, trackTop - 4); ctx.lineTo(mx, trackTop); ctx.stroke();
      }
    }

    // playhead
    const px = this.timeToX(playhead);
    if (px >= -2 && px <= W + 2) {
      ctx.strokeStyle = '#ff5470';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, H); ctx.stroke();
      ctx.fillStyle = '#ff5470';
      ctx.beginPath();
      ctx.moveTo(px - 5, 0); ctx.lineTo(px + 5, 0); ctx.lineTo(px, 8);
      ctx.closePath(); ctx.fill();
    }

    // hover line
    if (this._hoverX !== null && !this._drag) {
      ctx.strokeStyle = 'rgba(232,234,238,0.25)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(this._hoverX + 0.5, this.RULER_H); ctx.lineTo(this._hoverX + 0.5, H); ctx.stroke();
    }
  }

  // ---------- interaction ----------

  _hitSectionEdge(x) {
    const { sections } = this.hooks.getState();
    const TOL = 7;
    // topmost-drawn first isn't critical; prefer smallest distance
    let best = null;
    for (const s of sections) {
      for (const edge of ['start', 'end']) {
        const ex = this.timeToX(s[edge]);
        if (Math.abs(ex - x) <= TOL) {
          const d = Math.abs(ex - x);
          if (!best || d < best.d) best = { id: s.id, edge, d };
        }
      }
    }
    return best;
  }

  _hitSection(x) {
    const { sections } = this.hooks.getState();
    for (const s of sections) {
      const x0 = this.timeToX(s.start), x1 = this.timeToX(s.end);
      if (x >= x0 && x <= x1) return s.id;
    }
    return null;
  }

  _bindEvents() {
    const c = this.canvas;

    c.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      c.setPointerCapture(e.pointerId);
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const t = this.xToTime(x);

      if (y < this.RULER_H) {
        this._drag = { mode: 'scrub', moved: false };
        this.hooks.onSelect(null);
        this.hooks.onScrub(t, true);
        return;
      }
      const edge = this._hitSectionEdge(x);
      if (edge) {
        const s = this.hooks.getState().sections.find((s) => s.id === edge.id);
        this._drag = { mode: edge.edge, id: edge.id, orig: { start: s.start, end: s.end } };
        this.hooks.onSelect(edge.id);
        return;
      }
      const hitId = this._hitSection(x);
      if (hitId) {
        const s = this.hooks.getState().sections.find((s) => s.id === hitId);
        this._drag = { mode: 'move', id: hitId, grabOffset: t - s.start, orig: { start: s.start, end: s.end } };
        this.hooks.onSelect(hitId);
        return;
      }
      this._drag = { mode: 'scrub', moved: false };
      this.hooks.onSelect(null);
      this.hooks.onScrub(t, true);
    });

    c.addEventListener('pointermove', (e) => {
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      this._hoverX = x;
      const t = Math.min(Math.max(0, this.xToTime(x)), this.hooks.getState().duration || 0);

      const tooltip = document.getElementById('time-tooltip');
      if (tooltip) {
        tooltip.classList.remove('hidden');
        tooltip.style.left = `${x}px`;
        tooltip.textContent = formatTimecode(t, true);
      }

      // cursor hints
      if (!this._drag) {
        if (y < this.RULER_H) c.style.cursor = 'col-resize';
        else if (this._hitSectionEdge(x)) c.style.cursor = 'ew-resize';
        else if (this._hitSection(x)) c.style.cursor = 'grab';
        else c.style.cursor = 'crosshair';
      }

      if (!this._drag) { this.requestDraw(); return; }

      const { duration } = this.hooks.getState();
      if (this._drag.mode === 'scrub') {
        this._drag.moved = true;
        this.hooks.onScrub(t, false);
      } else if (this._drag.mode === 'start' || this._drag.mode === 'end') {
        c.style.cursor = 'ew-resize';
        const o = this._drag.orig;
        if (this._drag.mode === 'start') {
          const start = Math.min(Math.max(0, t), o.end - 0.05);
          this.hooks.onSectionUpdate(this._drag.id, { start });
        } else {
          const end = Math.max(Math.min(duration, t), o.start + 0.05);
          this.hooks.onSectionUpdate(this._drag.id, { end });
        }
      } else if (this._drag.mode === 'move') {
        c.style.cursor = 'grabbing';
        const span = this._drag.orig.end - this._drag.orig.start;
        let start = t - this._drag.grabOffset;
        start = Math.min(Math.max(0, start), Math.max(0, duration - span));
        this.hooks.onSectionUpdate(this._drag.id, { start, end: start + span });
      }
      this.requestDraw();
    });

    const endDrag = (e) => {
      if (!this._drag) return;
      if (this._drag.mode === 'scrub') this.hooks.onScrubEnd();
      this._drag = null;
      this.requestDraw();
    };
    c.addEventListener('pointerup', endDrag);
    c.addEventListener('pointercancel', endDrag);

    c.addEventListener('pointerleave', () => {
      this._hoverX = null;
      const tooltip = document.getElementById('time-tooltip');
      if (tooltip) tooltip.classList.add('hidden');
      this.requestDraw();
    });

    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        // pinch / cmd+scroll: zoom around cursor
        const rect = c.getBoundingClientRect();
        const anchor = this.xToTime(e.clientX - rect.left);
        this.setSpan(this.view.span * Math.exp(e.deltaY * 0.0022), anchor);
      } else {
        this.panBy((e.deltaX + e.deltaY) / this.pxPerSec);
      }
    }, { passive: false });

    c.addEventListener('dblclick', (e) => {
      // double-click empty area: fit
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      if (!this._hitSection(x) && !this._hitSectionEdge(x)) this.fitAll();
    });
  }
}

function formatTimecode(t, withMs = false) {
  if (!isFinite(t) || t < 0) t = 0;
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  const ms = Math.round((t - Math.floor(t)) * 1000);
  let out;
  if (h > 0) out = `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  else out = `${m}:${String(s).padStart(2, '0')}`;
  if (withMs) out += `.${String(ms).padStart(3, '0').replace(/0$/, '')}`;
  return out;
}

/** Parse user timecode input: "90", "1:30", "1:30.5", "1:02:03.456" -> seconds or null */
function parseTimecode(str) {
  const s = String(str).trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  const parts = s.split(':');
  if (parts.length > 3) return null;
  let total = 0;
  for (const p of parts) {
    if (!/^\d+(\.\d+)?$/.test(p)) return null;
    total = total * 60 + parseFloat(p);
  }
  return total;
}