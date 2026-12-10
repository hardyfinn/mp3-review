'use strict';
// Save extract page: landscape waveform, drag-select, beat snap, zero-crossing edges,
// preview / loop, Check join, save a 16-bit WAV next to the original.
// Uses globals from app.js: Lib, $, audio, current, curBuf, audioCtx, folder, toast, show, fmt.

const X = {
  buf: null, sr: 44100, dur: 0,
  mono: null,            // Float32Array (L+R)/2, for drawing and zero crossings
  peaksHi: null,         // per-128-sample max abs, for fast zoomed drawing
  start: 0, end: 0,      // seconds (already snapped)
  fadedStart: false, fadedEnd: false,
  viewA: 0, viewB: 0,    // visible range in the main view (seconds)
  snap: true, bpm: 0, beat0: 0, period: 0,
  loop: true, src: null, playT0: 0, playFrom: 0, playing: false,
  join: false, lead: 2, joinTimer: 0, joinNext: 0, joinPass: null,
  wasPlaying: false, resumeAt: 0,
};
const GAP = 0.3;          // silence between Check join passes
const ZC_WIN = 0.005;     // look this far either side for a zero crossing

const xc = { wave: $('xWave'), ov: $('xOv'), join: $('xJoinWave') };

function fmtMs(t) {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60), s = t - m * 60;
  return m + ':' + (s < 10 ? '0' : '') + s.toFixed(2);
}

// ---------- Open / close ----------
$('extractBtn').onclick = openExtract;
async function openExtract() {
  if (!current) return;
  if (!curBuf) { toast('Wait for the waveform to load first'); return; }
  X.wasPlaying = !audio.paused; X.resumeAt = audio.currentTime;
  audio.pause();
  if (typeof stopSkim === 'function') stopSkim();
  X.buf = curBuf; X.sr = curBuf.sampleRate; X.dur = curBuf.duration;
  prepMono();
  detectBeats();
  // default selection: 8 beats (or 8 s) from where you were listening
  const len = X.period ? X.period * 8 : 8;
  let s = Math.min(Math.max(0, X.resumeAt), Math.max(0, X.dur - len));
  X.start = edge(s, 'start'); X.end = edge(Math.min(X.dur, s + len), 'end');
  const span = Math.min(X.dur, Math.max(20, (X.end - X.start) * 2.2));
  setView((X.start + X.end) / 2 - span / 2, span);
  $('xTitle').textContent = current.title || current.name;
  $('xSub').textContent = [current.artist, current.name, fmt(X.dur), X.bpm ? Math.round(X.bpm) + ' BPM' : ''].filter(Boolean).join(' · ');
  setJoin(false);
  updateSnapBtn();
  try { await Lib.setLandscape({ on: true }); } catch {}
  show('extractScreen');
  setTimeout(() => { drawAll(); }, 250);
  setTimeout(() => { drawAll(); }, 700);
  updateReadout();
}
async function closeExtract() {
  stopPreview(); stopJoin();
  try { await Lib.setLandscape({ on: false }); } catch {}
  show('reviewScreen');
  setTimeout(drawWave, 300);
  if (X.wasPlaying) { audio.currentTime = X.resumeAt; audio.play().catch(() => {}); }
}
$('xBack').onclick = closeExtract;
window.addEventListener('resize', () => { if (!$('extractScreen').classList.contains('hidden')) drawAll(); });

// ---------- Analysis ----------
function prepMono() {
  const b = X.buf, n = b.length;
  const L = b.getChannelData(0), R = b.numberOfChannels > 1 ? b.getChannelData(1) : L;
  const m = new Float32Array(n);
  for (let i = 0; i < n; i++) m[i] = (L[i] + R[i]) * 0.5;
  X.mono = m;
  const hop = 128, k = Math.ceil(n / hop), pk = new Float32Array(k);
  for (let j = 0; j < k; j++) {
    let mx = 0; const e = Math.min(n, (j + 1) * hop);
    for (let i = j * hop; i < e; i++) { const v = L[i] < 0 ? -L[i] : L[i], w = R[i] < 0 ? -R[i] : R[i]; if (v > mx) mx = v; if (w > mx) mx = w; }
    pk[j] = mx;
  }
  let max = 0; for (const v of pk) if (v > max) max = v;
  X.norm = max > 0 ? 1 / max : 1;
  X.peaksHi = pk;
}

// Tempo + beat phase from an onset envelope (energy rise per ~11.6 ms frame).
function detectBeats() {
  const m = X.mono, sr = X.sr, hop = 512, n = Math.floor(m.length / hop);
  const env = new Float32Array(n);
  let prev = 0;
  for (let j = 0; j < n; j++) {
    let e = 0; const o = j * hop;
    for (let i = 0; i < hop; i++) { const v = m[o + i]; e += v * v; }
    e = Math.sqrt(e / hop);
    env[j] = Math.max(0, e - prev); prev = e;
  }
  const fps = sr / hop;
  const minLag = Math.floor(fps * 60 / 180), maxLag = Math.ceil(fps * 60 / 70);
  let best = 0, bestLag = 0;
  const N = Math.min(n, Math.floor(fps * 90)); // first 90 s is plenty
  const off = Math.max(0, Math.floor((n - N) / 2));
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0;
    for (let j = off; j < off + N - lag; j++) s += env[j] * env[j + lag];
    // gentle preference for 90-150 BPM so we don't land on half or double time
    const bpm = 60 * fps / lag;
    const w = 1 - 0.25 * Math.min(1, Math.abs(Math.log2(bpm / 120)));
    s *= w;
    if (s > best) { best = s; bestLag = lag; }
  }
  if (!bestLag) { X.bpm = 0; X.period = 0; X.snap = false; return; }
  // refine with parabolic interpolation
  const ac = (lag) => { let s = 0; for (let j = off; j < off + N - lag; j++) s += env[j] * env[j + lag]; return s; };
  const a = ac(bestLag - 1), b = ac(bestLag), c = ac(bestLag + 1);
  const d = (a - c) / (2 * (a - 2 * b + c) || 1);
  const lag = bestLag + (isFinite(d) && Math.abs(d) < 1 ? d : 0);
  X.period = lag / fps;
  X.bpm = 60 / X.period;
  // phase: offset that lines the grid up with the strongest onsets
  const P = Math.round(lag), steps = 64;
  let bp = 0, bestPhase = 0;
  for (let k = 0; k < steps; k++) {
    const ph = (k / steps) * lag;
    let s = 0;
    for (let t = ph; t < n; t += lag) { const j = Math.round(t); if (j < n) s += env[j] + 0.5 * (env[j - 1] || 0) + 0.5 * (env[j + 1] || 0); }
    if (s > bp) { bp = s; bestPhase = ph; }
  }
  X.beat0 = (bestPhase * hop) / sr;
  void P;
}
function nearestBeat(t) {
  if (!X.period) return t;
  const k = Math.round((t - X.beat0) / X.period);
  return Math.min(X.dur, Math.max(0, X.beat0 + k * X.period));
}

// Move t to the nearest upward zero crossing (both ends use upward, so the join matches),
// choosing the one where both channels are closest to zero. Returns {t, faded}.
function zeroCross(t) {
  const sr = X.sr, m = X.mono, b = X.buf;
  const L = b.getChannelData(0), R = b.numberOfChannels > 1 ? b.getChannelData(1) : L;
  const c = Math.round(t * sr), w = Math.round(ZC_WIN * sr);
  let best = -1, bestScore = Infinity;
  for (let i = Math.max(1, c - w); i <= Math.min(m.length - 1, c + w); i++) {
    if (m[i - 1] < 0 && m[i] >= 0) {
      const score = Math.abs(L[i]) + Math.abs(R[i]) + Math.abs(i - c) / w * 0.02;
      if (score < bestScore) { bestScore = score; best = i; }
    }
  }
  if (best < 0 || bestScore > 0.08) return { t: Math.min(X.dur, Math.max(0, t)), faded: true };
  return { t: best / sr, faded: false };
}
function edge(t, which) {
  const base = X.snap ? nearestBeat(t) : t;
  const z = zeroCross(base);
  if (which === 'start') X.fadedStart = z.faded; else X.fadedEnd = z.faded;
  return z.t;
}
function setStart(t) { X.start = edge(Math.min(t, X.end - 0.05), 'start'); afterEdit(); }
function setEnd(t) { X.end = edge(Math.max(t, X.start + 0.05), 'end'); afterEdit(); }
function afterEdit() {
  if (X.end <= X.start) X.end = Math.min(X.dur, X.start + 0.05);
  updateReadout(); drawAll();
  if (X.playing && !X.join) restartPreview();
}

// ---------- View ----------
function setView(a, span) {
  span = Math.min(X.dur, Math.max(0.05, span));
  a = Math.min(Math.max(0, a), Math.max(0, X.dur - span));
  X.viewA = a; X.viewB = a + span;
}
function zoom(f, centre) {
  const c = centre ?? (X.viewA + X.viewB) / 2;
  const span = (X.viewB - X.viewA) * f;
  setView(c - (c - X.viewA) * f, span);
  drawAll();
}
$('xZoomIn').onclick = () => zoom(0.5, (X.start + X.end) / 2 >= X.viewA && (X.start + X.end) / 2 <= X.viewB ? (X.start + X.end) / 2 : undefined);
$('xZoomOut').onclick = () => zoom(2);
function updateSnapBtn() {
  $('xSnap').classList.toggle('on', X.snap);
  $('xSnap').textContent = X.period ? (X.snap ? `Snap to beats · ${Math.round(X.bpm)} BPM` : 'Snap off') : 'No beat found';
}
$('xSnap').onclick = () => {
  if (!X.period) { toast('No steady beat found in this track'); return; }
  X.snap = !X.snap; updateSnapBtn();
  if (X.snap) { X.start = edge(X.start, 'start'); X.end = edge(X.end, 'end'); }
  updateReadout(); drawAll();
};
function updateReadout() {
  $('xStart').textContent = fmtMs(X.start) + (X.fadedStart ? '*' : '');
  $('xEnd').textContent = fmtMs(X.end) + (X.fadedEnd ? '*' : '');
  const len = X.end - X.start;
  $('xLen').textContent = len.toFixed(2) + ' s';
  const beats = X.period ? len / X.period : 0;
  $('xBeats').textContent = X.period ? (Math.abs(beats - Math.round(beats)) < 0.05 ? Math.round(beats) + ' beats' : beats.toFixed(1) + ' beats') : '';
  if (X.fadedStart || X.fadedEnd) $('xBeats').textContent += ' · *faded';
}

// ---------- Drawing ----------
function prepCanvas(cv) {
  const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return null;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const c = cv.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, w, h);
  return { c, w, h };
}
// draw range [a,b] seconds into x0..x0+w
function drawRange(c, a, b, x0, w, top, h, colourFn) {
  const sr = X.sr, mid = top + h / 2, half = h / 2 - 2;
  const spp = ((b - a) * sr) / w; // samples per pixel
  const L = X.buf.getChannelData(0), R = X.buf.numberOfChannels > 1 ? X.buf.getChannelData(1) : L;
  for (let x = 0; x < w; x++) {
    const s0 = Math.floor(a * sr + x * spp), s1 = Math.max(s0 + 1, Math.floor(a * sr + (x + 1) * spp));
    let mx = 0;
    if (spp > 256) {
      const j0 = Math.floor(s0 / 128), j1 = Math.ceil(s1 / 128);
      for (let j = j0; j < j1 && j < X.peaksHi.length; j++) if (X.peaksHi[j] > mx) mx = X.peaksHi[j];
    } else {
      for (let i = s0; i < s1 && i < L.length; i++) { const v = Math.abs(L[i]), u = Math.abs(R[i]); if (v > mx) mx = v; if (u > mx) mx = u; }
    }
    const hh = Math.max(1, mx * X.norm * half);
    c.fillStyle = colourFn((a + (x + 0.5) * spp / sr));
    c.fillRect(x0 + x, mid - hh, 1, hh * 2);
  }
  // fine zoom: draw the actual line so zero crossings are visible
  if (spp < 8) {
    c.strokeStyle = 'rgba(255,255,255,.55)'; c.lineWidth = 1; c.beginPath();
    for (let x = 0; x <= w; x++) {
      const i = Math.floor(a * sr + x * spp);
      const v = ((L[i] || 0) + (R[i] || 0)) * 0.5 * X.norm;
      const y = mid - v * half;
      if (x) c.lineTo(x0 + x, y); else c.moveTo(x0 + x, y);
    }
    c.stroke();
  }
}
function drawAll() { if (X.join) drawJoin(); else { drawMain(); drawOverview(); } }
function tToX(t, w) { return ((t - X.viewA) / (X.viewB - X.viewA)) * w; }
function drawMain() {
  const p = prepCanvas(xc.wave); if (!p) return;
  const { c, w, h } = p, top = 4, bot = h - 16;
  // beat grid
  if (X.snap && X.period) {
    const k0 = Math.ceil((X.viewA - X.beat0) / X.period), k1 = Math.floor((X.viewB - X.beat0) / X.period);
    if (k1 - k0 < w / 4) for (let k = k0; k <= k1; k++) {
      const x = Math.round(tToX(X.beat0 + k * X.period, w)) + 0.5;
      c.strokeStyle = k % 4 === 0 ? '#4a5060' : '#262a35'; c.beginPath(); c.moveTo(x, top); c.lineTo(x, bot); c.stroke();
    }
  }
  // selection
  const xs = tToX(X.start, w), xe = tToX(X.end, w);
  c.fillStyle = 'rgba(240,180,41,.14)'; c.fillRect(xs, 0, xe - xs, h);
  drawRange(c, X.viewA, X.viewB, 0, w, top, bot - top, (t) => (t >= X.start && t <= X.end ? '#5fb3ff' : '#3b4a5e'));
  // handles
  for (const x of [xs, xe]) {
    if (x < -20 || x > w + 20) continue;
    c.fillStyle = '#f0b429'; c.fillRect(Math.round(x) - 1, 0, 3, h);
    c.beginPath(); c.roundRect ? c.roundRect(x - 14, h / 2 - 22, 28, 44, 6) : c.rect(x - 14, h / 2 - 22, 28, 44); c.fill();
    c.fillStyle = '#1d1500'; c.font = 'bold 12px sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText('◀▶', x, h / 2);
  }
  // time labels
  const span = X.viewB - X.viewA;
  const step = [0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10, 15, 30, 60].find((s) => span / s <= 10) || 60;
  c.fillStyle = '#6b6e78'; c.font = '10px sans-serif'; c.textAlign = 'left'; c.textBaseline = 'bottom';
  for (let t = Math.ceil(X.viewA / step) * step; t < X.viewB; t += step) {
    const x = tToX(t, w); c.fillText(step < 1 ? fmtMs(t) : fmt(t), x + 3, h - 2);
  }
  // playhead
  if (X.playing && !X.join) {
    const pos = previewPos();
    if (pos != null) { c.fillStyle = '#fff'; c.fillRect(Math.round(tToX(pos, w)), 0, 2, h); }
  }
}
function drawOverview() {
  const p = prepCanvas(xc.ov); if (!p) return;
  const { c, w, h } = p;
  drawRange(c, 0, X.dur, 0, w, 0, h, (t) => (t >= X.start && t <= X.end ? '#f0b429' : '#3b4a5e'));
  const a = (X.viewA / X.dur) * w, b = (X.viewB / X.dur) * w;
  c.strokeStyle = '#5fb3ff'; c.lineWidth = 2; c.strokeRect(a + 1, 1, Math.max(3, b - a - 2), h - 2);
}

// ---------- Touch on the main waveform ----------
(function () {
  const cv = xc.wave;
  let mode = null, x0 = 0, t0 = 0, pinch = null, viewAtStart = null;
  const tAt = (clientX) => { const r = cv.getBoundingClientRect(); return X.viewA + ((clientX - r.left) / r.width) * (X.viewB - X.viewA); };
  const xOf = (t) => { const r = cv.getBoundingClientRect(); return r.left + tToX(t, r.width); };
  cv.addEventListener('touchstart', (e) => {
    e.preventDefault();
    if (e.touches.length === 2) {
      const [a, b] = e.touches;
      pinch = { d: Math.abs(a.clientX - b.clientX) || 1, c: tAt((a.clientX + b.clientX) / 2) };
      viewAtStart = [X.viewA, X.viewB]; mode = 'pinch'; return;
    }
    const x = e.touches[0].clientX; x0 = x; t0 = tAt(x);
    if (Math.abs(x - xOf(X.start)) < 28) mode = 'start';
    else if (Math.abs(x - xOf(X.end)) < 28) mode = 'end';
    else mode = 'new';
  }, { passive: false });
  cv.addEventListener('touchmove', (e) => {
    e.preventDefault();
    if (mode === 'pinch' && e.touches.length === 2) {
      const [a, b] = e.touches; const d = Math.abs(a.clientX - b.clientX) || 1;
      const f = pinch.d / d; const span0 = viewAtStart[1] - viewAtStart[0];
      const c = pinch.c; const span = span0 * f;
      setView(c - (c - viewAtStart[0]) * f, span); drawAll(); return;
    }
    const t = tAt(e.touches[0].clientX);
    if (mode === 'start') { X.start = Math.min(t, X.end - 0.05); X.fadedStart = false; }
    else if (mode === 'end') { X.end = Math.max(t, X.start + 0.05); X.fadedEnd = false; }
    else if (mode === 'new' && Math.abs(e.touches[0].clientX - x0) > 8) { X.start = Math.min(t0, t); X.end = Math.max(t0, t); mode = 'newdrag'; }
    else if (mode === 'newdrag') { X.start = Math.min(t0, t); X.end = Math.max(t0, t); }
    updateReadout(); drawAll();
  }, { passive: false });
  cv.addEventListener('touchend', (e) => {
    e.preventDefault();
    if (mode === 'start') setStart(X.start);
    else if (mode === 'end') setEnd(X.end);
    else if (mode === 'newdrag') { const a = X.start, b = X.end; X.start = edge(a, 'start'); X.end = edge(b, 'end'); afterEdit(); }
    else if (mode === 'new') {
      // a tap: move the nearer edge there
      if (Math.abs(t0 - X.start) < Math.abs(t0 - X.end)) setStart(t0); else setEnd(t0);
    }
    if (e.touches.length === 0) mode = null;
  }, { passive: false });
  // mouse (for testing on a computer)
  let down = false;
  cv.addEventListener('mousedown', (e) => { down = true; cv.dispatchEvent(new TouchEvent('touchstart', { touches: [new Touch({ identifier: 1, target: cv, clientX: e.clientX, clientY: e.clientY })], cancelable: true })); });
  window.addEventListener('mousemove', (e) => { if (down) cv.dispatchEvent(new TouchEvent('touchmove', { touches: [new Touch({ identifier: 1, target: cv, clientX: e.clientX, clientY: e.clientY })], cancelable: true })); });
  window.addEventListener('mouseup', () => { if (down) { down = false; cv.dispatchEvent(new TouchEvent('touchend', { touches: [], cancelable: true })); } });
})();
// overview: tap or drag to move the view
(function () {
  const cv = xc.ov;
  const move = (clientX) => { const r = cv.getBoundingClientRect(); const t = ((clientX - r.left) / r.width) * X.dur; const span = X.viewB - X.viewA; setView(t - span / 2, span); drawAll(); };
  cv.addEventListener('touchstart', (e) => { e.preventDefault(); move(e.touches[0].clientX); }, { passive: false });
  cv.addEventListener('touchmove', (e) => { e.preventDefault(); move(e.touches[0].clientX); }, { passive: false });
  cv.addEventListener('click', (e) => move(e.clientX));
})();

// ---------- Nudges ----------
document.querySelectorAll('[data-nudge]').forEach((b) => b.addEventListener('click', () => {
  const dir = Number(b.dataset.dir), which = b.dataset.nudge;
  let step;
  if (X.join) step = 0.010;
  else step = X.snap && X.period ? X.period : 0.010;
  const cur = which === 'start' ? X.start : X.end;
  let target = cur + dir * step;
  if (X.join || !X.snap) {
    // 10 ms steps: zero-crossing search without beat snapping, and make sure we actually move
    const z = zeroCross(target);
    let t = z.t;
    if ((dir > 0 && t <= cur) || (dir < 0 && t >= cur)) t = target;
    if (which === 'start') { X.start = Math.min(t, X.end - 0.05); X.fadedStart = z.faded; }
    else { X.end = Math.max(t, X.start + 0.05); X.fadedEnd = z.faded; }
    afterEdit();
  } else {
    if (which === 'start') setStart(target); else setEnd(target);
  }
  // keep the moved edge in view
  const t = which === 'start' ? X.start : X.end;
  if (!X.join && (t < X.viewA || t > X.viewB)) { const span = X.viewB - X.viewA; setView(t - span / 2, span); drawAll(); }
}));

// ---------- Preview ----------
function ctx() { audioCtx = audioCtx || new AudioContext({ sampleRate: 44100 }); if (audioCtx.state === 'suspended') audioCtx.resume(); return audioCtx; }
function stopPreview() {
  if (X.src) { try { X.src.onended = null; X.src.stop(); } catch {} X.src = null; }
  X.playing = false; $('xPlay').textContent = '▶ Play'; drawAll();
}
function startPreview() {
  stopPreview();
  const c = ctx();
  const src = c.createBufferSource();
  src.buffer = X.buf; src.loop = X.loop; src.loopStart = X.start; src.loopEnd = X.end;
  src.connect(c.destination);
  const len = X.end - X.start;
  if (X.loop) src.start(0, X.start); else src.start(0, X.start, len);
  src.onended = () => { if (X.src === src) { X.src = null; X.playing = false; $('xPlay').textContent = '▶ Play'; drawAll(); } };
  X.src = src; X.playT0 = c.currentTime; X.playFrom = X.start; X.playing = true;
  $('xPlay').textContent = '■ Stop';
  animate();
}
function restartPreview() { if (X.playing) startPreview(); }
function previewPos() {
  if (!X.src || !audioCtx) return null;
  const el = audioCtx.currentTime - X.playT0, len = X.end - X.start;
  return X.loop ? X.start + (el % len) : Math.min(X.end, X.start + el);
}
function animate() { if (!X.playing || X.join) return; drawMain(); requestAnimationFrame(animate); }
$('xPlay').onclick = () => (X.playing && !X.join ? stopPreview() : startPreview());
$('xLoop').onclick = () => {
  X.loop = !X.loop;
  $('xLoop').classList.toggle('on', X.loop); $('xLoop').textContent = X.loop ? '⟳ Loop' : '⟳ Once';
  if (X.src) X.src.loop = X.loop;
};

// ---------- Check join ----------
function setJoin(on) {
  X.join = on;
  $('xMain').classList.toggle('hidden', on); $('xJoin').classList.toggle('hidden', !on);
  $('xPlayGroup').classList.toggle('hidden', on); $('xJoinGroup').classList.toggle('hidden', !on);
  $('xZoomIn').classList.toggle('hidden', on); $('xZoomOut').classList.toggle('hidden', on); $('xSnap').classList.toggle('hidden', on);
}
$('xCheck').onclick = () => { stopPreview(); setJoin(true); setTimeout(() => { drawAll(); startJoin(); }, 50); };
$('xStopCheck').onclick = () => { stopJoin(); setJoin(false); setTimeout(drawAll, 50); };
document.querySelectorAll('#xLead button').forEach((b) => b.addEventListener('click', () => {
  X.lead = Number(b.dataset.l);
  document.querySelectorAll('#xLead button').forEach((x) => x.classList.toggle('s', x === b));
  document.querySelectorAll('.jl').forEach((s) => { s.textContent = X.lead; });
  drawAll();
}));
// One pass = [end-lead, end) + [start, start+lead) + 0.3 s silence. Built fresh for each pass so nudges apply next time round.
function buildPass() {
  const b = X.buf, sr = X.sr, ch = b.numberOfChannels;
  const lead = Math.min(X.lead, X.end - X.start);
  const e1 = Math.round(X.end * sr), e0 = Math.max(0, e1 - Math.round(lead * sr));
  const s0 = Math.round(X.start * sr), s1 = Math.min(b.length, s0 + Math.round(lead * sr));
  const gap = Math.round(GAP * sr);
  const out = ctx().createBuffer(ch, (e1 - e0) + (s1 - s0) + gap, sr);
  const fs = Math.round(0.0015 * sr);
  for (let c = 0; c < ch; c++) {
    const src = b.getChannelData(c), dst = out.getChannelData(c);
    dst.set(src.subarray(e0, e1), 0);
    dst.set(src.subarray(s0, s1), e1 - e0);
    // same tiny fades the saved file would get if an edge had no clean crossing
    if (X.fadedEnd) for (let i = 0; i < fs; i++) dst[e1 - e0 - 1 - i] *= i / fs;
    if (X.fadedStart) for (let i = 0; i < fs; i++) dst[e1 - e0 + i] *= i / fs;
    // soften the outer edges of the pass so the gap is quiet
    const f = Math.round(0.01 * sr);
    for (let i = 0; i < f; i++) { dst[i] *= i / f; dst[(e1 - e0) + (s1 - s0) - 1 - i] *= i / f; }
  }
  return { buf: out, joinAt: (e1 - e0) / sr, len: out.duration, lead };
}
function startJoin() {
  stopJoin();
  const c = ctx();
  X.joinNext = c.currentTime + 0.05;
  schedulePass();
}
function schedulePass() {
  const c = ctx();
  const p = buildPass();
  const src = c.createBufferSource(); src.buffer = p.buf; src.connect(c.destination);
  src.start(X.joinNext);
  X.joinPass = { src, t0: X.joinNext, ...p };
  X.joinNext += p.len;
  clearTimeout(X.joinTimer);
  X.joinTimer = setTimeout(schedulePass, Math.max(10, (X.joinNext - c.currentTime - 0.15) * 1000));
  X.playing = true;
  animateJoin();
}
function stopJoin() {
  clearTimeout(X.joinTimer); X.joinTimer = 0;
  if (X.joinPass) { try { X.joinPass.src.stop(); } catch {} X.joinPass = null; }
  X.playing = false;
}
function animateJoin() { if (!X.join || !X.joinPass) return; drawJoin(); requestAnimationFrame(animateJoin); }
function drawJoin() {
  const p = prepCanvas(xc.join); if (!p) return;
  const { c, w, h } = p, half = w / 2;
  const lead = Math.min(X.lead, X.end - X.start);
  drawRange(c, X.end - lead, X.end, 0, half, 6, h - 12, () => '#5fb3ff');
  drawRange(c, X.start, X.start + lead, half, half, 6, h - 12, () => '#5fb3ff');
  c.strokeStyle = '#2a2d36'; c.beginPath(); c.moveTo(0, h / 2 + 0.5); c.lineTo(w, h / 2 + 0.5); c.stroke();
  c.fillStyle = '#f0b429'; c.fillRect(half - 1, 0, 3, h);
  c.font = 'bold 11px sans-serif'; c.textAlign = 'center'; c.textBaseline = 'top';
  c.fillRect(half - 22, 0, 44, 16); c.fillStyle = '#1d1500'; c.fillText('JOIN', half, 2);
  // playhead
  const jp = X.joinPass;
  if (jp && audioCtx) {
    const el = audioCtx.currentTime - jp.t0;
    if (el >= 0 && el <= jp.len - GAP) {
      const x = el < jp.joinAt ? ((el / jp.lead) * half) : half + ((el - jp.joinAt) / jp.lead) * half;
      c.fillStyle = '#fff'; c.fillRect(Math.round(x), 0, 2, h);
    }
  }
}

// ---------- Save WAV ----------
function wavBytes() {
  const b = X.buf, sr = X.sr, ch = Math.min(2, b.numberOfChannels);
  const s0 = Math.round(X.start * sr), s1 = Math.round(X.end * sr), n = s1 - s0;
  const data = new DataView(new ArrayBuffer(44 + n * ch * 2));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) data.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); data.setUint32(4, 36 + n * ch * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, ch, true);
  data.setUint32(24, sr, true); data.setUint32(28, sr * ch * 2, true); data.setUint16(32, ch * 2, true); data.setUint16(34, 16, true);
  str(36, 'data'); data.setUint32(40, n * ch * 2, true);
  const chans = []; for (let c = 0; c < ch; c++) chans.push(b.getChannelData(c));
  const fs = Math.round(0.0015 * sr);
  let o = 44;
  for (let i = 0; i < n; i++) {
    let g = 1;
    if (X.fadedStart && i < fs) g = i / fs;
    if (X.fadedEnd && i >= n - fs) g = Math.min(g, (n - 1 - i) / fs);
    for (let c = 0; c < ch; c++) {
      let v = chans[c][s0 + i] * g;
      // light TPDF dither for 16-bit
      v += (Math.random() - Math.random()) / 65536;
      v = Math.max(-1, Math.min(1, v));
      data.setInt16(o, v < 0 ? v * 32768 : v * 32767, true); o += 2;
    }
  }
  return new Uint8Array(data.buffer);
}
function toBase64(u8) {
  let s = ''; const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  return btoa(s);
}
function tag(t) { const m = Math.floor(t / 60), s = Math.floor(t % 60); return `${m}m${String(s).padStart(2, '0')}s`; }
function extractName() {
  const base = (current.title || current.name.replace(/\.[^.]+$/, '')).replace(/[\\/:*?"<>|]/g, '_').trim();
  return `${base} (${tag(X.start)}–${tag(X.end)}).wav`;
}
$('xSave').onclick = async () => {
  const btn = $('xSave'); if (btn.disabled) return;
  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    const bytes = wavBytes();
    const dir = current.path.slice(0, current.path.lastIndexOf('/'));
    const r = await Lib.writeFile({ dir, name: extractName(), data: toBase64(bytes) });
    await closeExtract();
    toast(`Saved ${r.name}`, 3500);
  } catch (e) {
    toast('Could not save: ' + (e.message || e), 5000);
  } finally {
    btn.disabled = false; btn.textContent = '⤓ Save';
  }
};
