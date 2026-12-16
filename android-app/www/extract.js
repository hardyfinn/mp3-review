'use strict';
// Save extract page, two steps:
//  1. MARK: the track plays from where you were; tap MARK START then MARK END (snapped to beat + zero crossing).
//  2. EDIT: END (left, coral) and START (right, green) side by side, each centred on its edge and showing
//     the audio outside the extract dimmed. Drag / tap / nudge an edge, loop it, Check join, Save a 16-bit WAV.
// Uses globals from app.js: Lib, $, audio, current, curBuf, audioCtx, toast, show, fmt, drawWave, stopSkim.

const X = {
  buf: null, sr: 44100, dur: 0, mono: null, peaksHi: null, norm: 1,
  start: 0, end: 0, fadedStart: false, fadedEnd: false,
  snap: true, bpm: 0, beat0: 0, period: 0,
  mode: 'mark',                         // 'mark' | 'edit'
  // mark step
  mSrc: null, mT0: 0, mFrom: 0, mPos: 0, mPlaying: false, mStart: null, mSpan: 12,
  // edit step
  span: 3,                              // seconds shown in each edge window
  src: null, playT0: 0, playing: false,
  join: false, lead: 2, joinTimer: 0, joinNext: 0, joinPass: null,
  wasPlaying: false, resumeAt: 0,
  semi: 0,                              // pitch in semitones (varispeed: speed and pitch together)
};
const GAP = 0.3;          // silence between Check join passes
const ZC_WIN = 0.005;     // look this far either side for a zero crossing
const COL = { a: '#5fb3ff', aDim: '#3b4a5e', y: '#f0b429', st: '#4cc38a', stDim: 'rgba(76,195,138,.62)', en: '#ff7f6e', enDim: 'rgba(255,127,110,.62)' };
const xc = { mark: $('xMarkWave'), ov: $('xOv'), end: $('xEndWave'), start: $('xStartWave') };

function fmtMs(t) {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60), s = t - m * 60;
  return m + ':' + (s < 10 ? '0' : '') + s.toFixed(2);
}
function ctx() { audioCtx = audioCtx || new AudioContext({ sampleRate: 44100 }); if (audioCtx.state === 'suspended') audioCtx.resume(); return audioCtx; }
const isOpen = () => !$('extractScreen').classList.contains('hidden');

// ---------- Open / close ----------
$('extractBtn').onclick = () => openExtract();
// brk = {start, end} opens straight into fine-tune with that drum break looped, snapped to whole bars.
async function openExtract(brk) {
  if (!current) return;
  if (!curBuf) { toast('Wait for the waveform to load first'); return; }
  X.wasPlaying = !audio.paused; X.resumeAt = audio.currentTime;
  audio.pause();
  if (typeof stopSkim === 'function') stopSkim();
  X.buf = curBuf; X.sr = curBuf.sampleRate; X.dur = curBuf.duration;
  prepMono();
  detectBeats();
  setSemi(0);
  X.snap = false;          // Hardy: snap to beats starts off; tap the button to turn it on
  X.start = 0; X.end = Math.min(X.dur, 8);
  $('xTitle').textContent = current.title || current.name;
  updateSnapBtn();
  try { await Lib.setLandscape({ on: true }); } catch {}
  show('extractScreen');
  if (brk && brk.end > brk.start) openOnBreak(brk); else enterMark(X.resumeAt);
}
function openOnBreak(brk) {
  let s = brk.start, e = brk.end;
  const loc = localBeat(s, e);
  if (loc) {
    s = loc.first;
    // breaks are nearly always 1, 2, 4 or 8 bars, and the finder tends to trim the edges a little
    const bar = 4 * loc.period, raw = (e - s) / bar;
    const bars = [1, 2, 4, 8, 16].reduce((p, q) => (Math.abs(Math.log2(q / raw)) < Math.abs(Math.log2(p / raw)) ? q : p), 1);
    e = Math.min(X.dur, s + bars * bar);
    e = loc.onsetNear(e, 0.06);
    X.brkBars = bars; X.brkBpm = 60 / loc.period;
    // use the break's own tempo for the beat nudges and the header
    X.period = loc.period; X.bpm = X.brkBpm; X.beat0 = s; updateSnapBtn();
  } else if (X.period) {
    s = nearestBeat(s);
    const bar = 4 * X.period, bars = Math.max(1, Math.round((e - s) / bar));
    e = Math.min(X.dur, s + bars * bar);
    X.brkBars = bars; X.brkBpm = X.bpm;
  } else X.brkBars = 0;
  stopMarkPlay(); X.mStart = null;
  X.start = edge(s, 'start'); X.end = edge(e, 'end');
  enterEdit();
  toast(X.brkBars ? `Break: ${X.brkBars} bar${X.brkBars === 1 ? '' : 's'} at ${Math.round(X.brkBpm)} BPM` : 'Break looped', 2500);
}
async function closeExtract() {
  stopMarkPlay(); stopPreview(); stopJoin();
  try { await Lib.setLandscape({ on: false }); } catch {}
  show('reviewScreen');
  setTimeout(drawWave, 300);
  if (X.wasPlaying) { audio.currentTime = X.resumeAt; audio.play().catch(() => {}); }
}
$('xBack').onclick = closeExtract;
window.addEventListener('resize', () => { if (isOpen()) drawAll(); });

function setMode(m) {
  X.mode = m;
  const mark = m === 'mark';
  $('xMark').classList.toggle('hidden', !mark); $('xMarkCtrl').classList.toggle('hidden', !mark);
  $('xEdit').classList.toggle('hidden', mark); $('xEditCtrl').classList.toggle('hidden', mark);
  setTimeout(drawAll, 60); setTimeout(drawAll, 400);
  updateReadout();
}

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

// Tempo and first hit measured inside a drum break only (clean drums give a much steadier reading
// than the whole track). Returns {period, first, onsetNear(t, win)} or null.
function localBeat(a, b) {
  const m = X.mono, sr = X.sr, hop = 256, fps = sr / hop;
  const i0 = Math.max(0, Math.floor((a - 0.5) * sr)), i1 = Math.min(m.length, Math.floor((b + 0.5) * sr));
  const n = Math.floor((i1 - i0) / hop);
  if (n < fps * 2) return null;
  const env = new Float32Array(n); let prev = 0;
  for (let j = 0; j < n; j++) {
    let e = 0; const o = i0 + j * hop;
    for (let i = 0; i < hop; i++) { const v = m[o + i]; e += v * v; }
    e = Math.sqrt(e / hop); env[j] = Math.max(0, e - prev); prev = e;
  }
  const ac = (lag) => { let s = 0; for (let j = 0; j + lag < n; j++) s += env[j] * env[j + lag]; return s / (n - lag); };
  const minLag = Math.floor(fps * 60 / 180), maxLag = Math.ceil(fps * 60 / 70);
  let best = 0, bestLag = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = 60 * fps / lag;
    // a bar-length lag supports the beat too; nudge towards 90-150 BPM
    const s = (ac(lag) + 0.5 * ac(lag * 2) + 0.5 * ac(lag * 4)) * (1 - 0.25 * Math.min(1, Math.abs(Math.log2(bpm / 120))));
    if (s > best) { best = s; bestLag = lag; }
  }
  if (!bestLag) return null;
  const y1 = ac(bestLag - 1), y2 = ac(bestLag), y3 = ac(bestLag + 1), d = (y1 - y3) / (2 * (y1 - 2 * y2 + y3) || 1);
  const period = (bestLag + (isFinite(d) && Math.abs(d) < 1 ? d : 0)) / fps;
  const tOf = (j) => (i0 + j * hop) / sr;
  const onsetNear = (t, win) => {
    const c = Math.round((t * sr - i0) / hop), w = Math.max(1, Math.round(win * fps));
    let bj = -1, bv = 0;
    for (let j = Math.max(0, c - w); j <= Math.min(n - 1, c + w); j++) if (env[j] > bv) { bv = env[j]; bj = j; }
    return bj < 0 ? t : tOf(bj);
  };
  // first hit: strongest onset near the detected start
  return { period, first: onsetNear(a, 0.3), onsetNear };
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

// ---------- Step 1: mark ----------
function enterMark(from) {
  stopPreview(); stopJoin(); setJoin(false);
  X.mStart = null;
  setMode('mark');
  updateMarkUi();
  startMarkPlay(Math.max(0, Math.min(X.dur - 0.05, from)));
}
function markPos() {
  if (!X.mPlaying || !audioCtx) return X.mPos;
  return Math.min(X.dur, X.mFrom + (audioCtx.currentTime - X.mT0) * rate());
}
function startMarkPlay(from) {
  stopMarkPlay();
  const c = ctx(), src = c.createBufferSource();
  src.buffer = X.buf; src.playbackRate.value = rate(); src.connect(c.destination);
  src.start(0, from);
  src.onended = () => { if (X.mSrc === src) { X.mPos = X.dur; X.mSrc = null; X.mPlaying = false; updateMarkUi(); drawMark(); } };
  X.mSrc = src; X.mT0 = c.currentTime; X.mFrom = from; X.mPos = from; X.mPlaying = true;
  updateMarkUi(); animateMark();
}
function stopMarkPlay() {
  if (X.mSrc) { X.mPos = markPos(); try { X.mSrc.onended = null; X.mSrc.stop(); } catch {} X.mSrc = null; }
  X.mPlaying = false;
  updateMarkUi();
}
function animateMark() { if (!X.mPlaying || X.mode !== 'mark' || !isOpen()) return; drawMark(); requestAnimationFrame(animateMark); }
function seekMark(t) {
  t = Math.max(0, Math.min(X.dur - 0.05, t));
  if (X.mPlaying) startMarkPlay(t); else { X.mPos = t; drawMark(); }
}
$('xMPlay').onclick = () => { if (X.mPlaying) { stopMarkPlay(); drawMark(); } else startMarkPlay(X.mPos >= X.dur - 0.05 ? (X.mStart ?? 0) : X.mPos); };
$('xBack5').onclick = () => seekMark(markPos() - 5);
$('xFwd5').onclick = () => seekMark(markPos() + 5);
$('xClear').onclick = () => { X.mStart = null; updateMarkUi(); drawMark(); };
function updateMarkUi() {
  const b = $('xMarkBtn');
  const haveStart = X.mStart != null;
  b.textContent = haveStart ? '● MARK END' : '● MARK START';
  b.classList.toggle('st', !haveStart);
  $('xMPlay').textContent = X.mPlaying ? '⏸ Pause' : '▶ Play';
  $('xHint').innerHTML = haveStart
    ? `Start set at <b>${fmtMs(X.mStart)}</b>. Tap again where it should end.<br>↺ clears it.`
    : 'Tap <b>MARK START</b> as the bit you want begins.' + (X.snap ? '<br>Taps snap to the nearest beat.' : '<br>Taps snap to a zero crossing.');
  $('xSub').textContent = [current && current.artist, fmt(X.dur), X.bpm ? Math.round(X.bpm) + ' BPM' : ''].filter(Boolean).join(' · ');
}
// Tap timing: the mark fires on finger DOWN (not lift), and lands TAP_OFF earlier to make up for
// reaction + touch latency (Hardy found taps ~0.1 s late). Adjustable on screen, remembered.
let tapOff = store.get('tapOffMs', 50);
function showTapOff() { $('xTapVal').textContent = `−${tapOff} ms`; }
showTapOff();
$('xTapDn').onclick = () => { tapOff = Math.max(0, tapOff - 10); store.set('tapOffMs', tapOff); showTapOff(); };
$('xTapUp').onclick = () => { tapOff = Math.min(300, tapOff + 10); store.set('tapOffMs', tapOff); showTapOff(); };
$('xMarkBtn').addEventListener('pointerdown', (e) => { e.preventDefault(); doMark(); });
function doMark() {
  // what you hear now left the speaker outputLatency ago
  const lat = X.mPlaying && audioCtx ? (audioCtx.outputLatency || audioCtx.baseLatency || 0) * rate() : 0;
  const t = Math.max(0, markPos() - lat - (X.mPlaying ? (tapOff / 1000) * rate() : 0));
  if (X.mStart == null) {
    X.mStart = edge(t, 'start');
    updateMarkUi(); drawMark();
    return;
  }
  let e = edge(t, 'end');
  if (e <= X.mStart + 0.05) {
    // landed on (or before) the start: take the next beat, or at least 50 ms
    e = edge(X.period && X.snap ? X.mStart + X.period : Math.max(t, X.mStart + 0.05), 'end');
    if (e <= X.mStart + 0.05) { toast('End must be after the start'); return; }
  }
  stopMarkPlay();
  X.start = X.mStart; X.end = e;
  edge(X.start, 'start'); // refresh the faded flag for the start
  enterEdit();
}
$('xRemark').onclick = () => enterMark(X.start - 2);

function drawMark() {
  const p = prepCanvas(xc.mark); if (!p) return;
  const { c, w, h } = p, top = 4, bot = h - 16;
  const pos = markPos(), a = pos - X.mSpan / 2, b = pos + X.mSpan / 2;
  const tx = (t) => ((t - a) / (b - a)) * w;
  beatGrid(c, a, b, w, top, bot, tx);
  if (X.mStart != null) {
    const xs = tx(X.mStart), xe = tx(Math.max(X.mStart, pos));
    c.fillStyle = 'rgba(76,195,138,.14)'; c.fillRect(xs, 0, xe - xs, h);
  }
  drawRange(c, a, b, 0, w, top, bot - top, (t) => (t < 0 || t > X.dur ? '#202228' : COL.a));
  timeLabels(c, a, b, w, h, tx);
  if (X.mStart != null) {
    const x = Math.round(tx(X.mStart));
    if (x > -40 && x < w + 40) {
      c.fillStyle = COL.st; c.fillRect(x - 1, 0, 3, h);
      label(c, x + 4, 4, 'START ' + fmtMs(X.mStart) + (X.fadedStart ? '*' : ''), COL.st, '#06210f', 'left');
    }
  }
  c.fillStyle = '#fff'; c.fillRect(Math.round(w / 2) - 1, 0, 3, h);
  c.font = '11px sans-serif'; c.textAlign = 'left'; c.textBaseline = 'top'; c.fillText(fmtMs(pos) + (X.mPlaying ? ' ▶' : ' ❚❚'), w / 2 + 6, 26);
}
// tap or drag the scrolling waveform to move the play position
(function () {
  const cv = xc.mark; let x0 = null, p0 = 0, was = false;
  const down = (x) => { x0 = x; p0 = markPos(); was = X.mPlaying; if (was) stopMarkPlay(); };
  const move = (x) => { if (x0 == null) return; const w = cv.clientWidth; X.mPos = Math.max(0, Math.min(X.dur - 0.05, p0 - ((x - x0) / w) * X.mSpan)); drawMark(); };
  const up = (x) => {
    if (x0 == null) return;
    if (Math.abs(x - x0) < 8) { const w = cv.clientWidth; X.mPos = Math.max(0, Math.min(X.dur - 0.05, p0 + ((x - w / 2 - cv.getBoundingClientRect().left) / w) * X.mSpan)); }
    x0 = null;
    if (was) startMarkPlay(X.mPos); else drawMark();
  };
  cv.addEventListener('touchstart', (e) => { e.preventDefault(); down(e.touches[0].clientX); }, { passive: false });
  cv.addEventListener('touchmove', (e) => { e.preventDefault(); move(e.touches[0].clientX); }, { passive: false });
  cv.addEventListener('touchend', (e) => { e.preventDefault(); up(e.changedTouches[0].clientX); }, { passive: false });
  let md = false;
  cv.addEventListener('mousedown', (e) => { md = true; down(e.clientX); });
  window.addEventListener('mousemove', (e) => { if (md) move(e.clientX); });
  window.addEventListener('mouseup', (e) => { if (md) { md = false; up(e.clientX); } });
})();

// ---------- Step 2: fine-tune ----------
function enterEdit() {
  // window wide enough to see a couple of beats either side of each edge
  X.span = Math.min(X.dur, X.period ? X.period * 4 : 3);
  setMode('edit');
  startPreview();   // Hardy: the loop plays straight away after marking
}
function setStart(t) { X.start = edge(Math.max(0, Math.min(t, X.end - 0.05)), 'start'); afterEdit(); }
function setEnd(t) { X.end = edge(Math.min(X.dur, Math.max(t, X.start + 0.05)), 'end'); afterEdit(); }
function afterEdit() {
  if (X.end <= X.start) X.end = Math.min(X.dur, X.start + 0.05);
  updateReadout(); drawAll();
  if (X.playing && !X.join) startPreview();
}
function zoom(f) {
  if (X.mode === 'mark') X.mSpan = Math.min(60, Math.max(2, X.mSpan * f));
  else X.span = Math.min(Math.max(0.02, X.span * f), Math.max(0.02, X.dur));
  drawAll();
}
$('xZoomIn').onclick = () => zoom(0.5);
$('xZoomOut').onclick = () => zoom(2);
function updateSnapBtn() {
  $('xSnap').classList.toggle('on', X.snap);
  $('xSnap').textContent = X.period ? (X.snap ? `Snap to beats · ${Math.round(X.bpm * rate())} BPM` : `Snap to beats: off · ${Math.round(X.bpm * rate())} BPM`) : 'No beat found';
}
$('xSnap').onclick = () => {
  if (!X.period) { toast('No steady beat found in this track'); return; }
  X.snap = !X.snap; updateSnapBtn();
  if (X.mode === 'mark') { updateMarkUi(); drawMark(); return; }
  if (X.snap) { X.start = edge(X.start, 'start'); X.end = edge(X.end, 'end'); }
  afterEdit();
};
function updateReadout() {
  if (X.mode === 'mark') { updateMarkUi(); return; }
  const len = X.end - X.start, beats = X.period ? len / X.period : 0;
  const bt = X.period ? (Math.abs(beats - Math.round(beats)) < 0.05 ? Math.round(beats) + ' beats' : beats.toFixed(1) + ' beats') : '';
  $('xSub').textContent = [current && current.artist, fmtMs(X.start) + ' → ' + fmtMs(X.end), len.toFixed(2) + ' s', bt, (X.fadedStart || X.fadedEnd) ? '*faded edge' : ''].filter(Boolean).join(' · ');
}

// ---------- Drawing helpers ----------
function prepCanvas(cv) {
  const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return null;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const c = cv.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, w, h);
  return { c, w, h };
}
function beatGrid(c, a, b, w, top, bot, tx) {
  if (!(X.snap && X.period)) return;
  const k0 = Math.ceil((a - X.beat0) / X.period), k1 = Math.floor((b - X.beat0) / X.period);
  if (k1 - k0 > w / 4) return;
  for (let k = k0; k <= k1; k++) {
    const t = X.beat0 + k * X.period; if (t < 0 || t > X.dur) continue;
    const x = Math.round(tx(t)) + 0.5;
    c.strokeStyle = k % 4 === 0 ? '#4a5060' : '#2a2e3a'; c.beginPath(); c.moveTo(x, top); c.lineTo(x, bot); c.stroke();
  }
}
function timeLabels(c, a, b, w, h, tx) {
  const span = b - a;
  const step = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60].find((s) => span / s <= 6) || 60;
  c.fillStyle = '#6b6e78'; c.font = '10px sans-serif'; c.textAlign = 'left'; c.textBaseline = 'bottom';
  for (let t = Math.ceil(Math.max(0, a) / step) * step; t < Math.min(b, X.dur); t += step) c.fillText(step < 1 ? fmtMs(t) : fmt(t), tx(t) + 3, h - 2);
}
function label(c, x, y, text, bg, fg, align) {
  c.font = 'bold 11px sans-serif'; c.textBaseline = 'top';
  const tw = c.measureText(text).width + 12;
  const x0 = align === 'center' ? x - tw / 2 : align === 'right' ? x - tw : x;
  c.fillStyle = bg; c.beginPath(); c.roundRect ? c.roundRect(x0, y, tw, 17, 4) : c.rect(x0, y, tw, 17); c.fill();
  c.fillStyle = fg; c.textAlign = 'left'; c.fillText(text, x0 + 6, y + 3);
}
function drawAll() { if (X.mode === 'mark') drawMark(); else { drawEdge('end'); drawEdge('start'); drawOverview(); } }

// One edge window: centred on the edge, inside of the extract bright, outside dimmed.
function drawEdge(which) {
  const p = prepCanvas(xc[which]); if (!p) return;
  const { c, w, h } = p, top = 22, bot = h - 16;
  const e = which === 'end' ? X.end : X.start;
  const a = e - X.span / 2, b = e + X.span / 2;
  const tx = (t) => ((t - a) / (b - a)) * w;
  const isEnd = which === 'end', col = isEnd ? COL.en : COL.st, dim = isEnd ? COL.enDim : COL.stDim;
  beatGrid(c, a, b, w, top, bot, tx);
  drawRange(c, a, b, 0, w, top, bot - top, (t) => (t < 0 || t > X.dur ? '#202228' : (isEnd ? t <= e : t >= e) ? col : dim));
  // shade the outside half
  c.fillStyle = 'rgba(11,11,13,.12)';
  if (isEnd) c.fillRect(w / 2, 0, w / 2, h); else c.fillRect(0, 0, w / 2, h);
  c.fillStyle = '#9a9ca5'; c.font = '10px sans-serif'; c.textBaseline = 'top';
  c.textAlign = 'center'; c.fillText(isEnd ? 'AFTER END (not saved)' : 'BEFORE START (not saved)', isEnd ? w * 0.75 : w * 0.25, 26);
  timeLabels(c, a, b, w, h, tx);
  // the edge itself
  c.fillStyle = col; c.fillRect(Math.round(w / 2) - 1, 0, 3, h);
  const faded = isEnd ? X.fadedEnd : X.fadedStart;
  label(c, w / 2, 3, (isEnd ? 'END ' : 'START ') + fmtMs(e) + (faded ? '*' : ''), col, isEnd ? '#2a0c07' : '#06210f', 'center');
  // other edge, if it's in this window (short extracts)
  const o = isEnd ? X.start : X.end;
  if (o > a && o < b) { c.fillStyle = isEnd ? COL.st : COL.en; c.globalAlpha = 0.6; c.fillRect(Math.round(tx(o)), top, 2, bot - top); c.globalAlpha = 1; }
  // playhead
  const ph = playheadFor(which);
  if (ph != null && ph > a && ph < b) { c.fillStyle = '#fff'; c.fillRect(Math.round(tx(ph)), 0, 2, h); }
}
function playheadFor(which) {
  if (!audioCtx) return null;
  if (X.join && X.joinPass) {
    const jp = X.joinPass, el = (audioCtx.currentTime - jp.t0) * jp.rate;
    if (el < 0 || el > jp.len - GAP * jp.rate) return null;
    if (el < jp.joinAt) return which === 'end' ? X.end - jp.lead + el : null;
    return which === 'start' ? X.start + (el - jp.joinAt) : null;
  }
  if (X.playing && X.src) {
    const pos = previewPos();
    if (pos == null) return null;
    // show it in whichever window it is closer to
    const nearEnd = Math.abs(pos - X.end) < Math.abs(pos - X.start);
    return (which === 'end') === nearEnd ? pos : null;
  }
  return null;
}
function drawOverview() {
  const p = prepCanvas(xc.ov); if (!p) return;
  const { c, w, h } = p;
  drawRange(c, 0, X.dur, 0, w, 0, h, (t) => (t >= X.start && t <= X.end ? COL.y : COL.aDim));
  const xs = (X.start / X.dur) * w, xe = (X.end / X.dur) * w;
  c.fillStyle = COL.st; c.fillRect(Math.round(xs) - 1, 0, 2, h);
  c.fillStyle = COL.en; c.fillRect(Math.round(xe), 0, 2, h);
}

// ---------- Touch on the edge windows: drag to slide the audio under the edge, tap to move the edge there ----------
function edgeTouch(which) {
  const cv = xc[which];
  let x0 = null, e0 = 0, pinch = null, moved = false;
  const set = (t, final) => {
    if (which === 'end') {
      if (final) setEnd(t); else { X.end = Math.min(X.dur, Math.max(t, X.start + 0.05)); X.fadedEnd = false; updateReadout(); drawAll(); }
    } else {
      if (final) setStart(t); else { X.start = Math.max(0, Math.min(t, X.end - 0.05)); X.fadedStart = false; updateReadout(); drawAll(); }
    }
  };
  const cur = () => (which === 'end' ? X.end : X.start);
  const down = (x) => { x0 = x; e0 = cur(); moved = false; };
  const move = (x) => { if (x0 == null) return; if (Math.abs(x - x0) > 8) moved = true; if (moved) set(e0 - ((x - x0) / cv.clientWidth) * X.span, false); };
  const up = (x) => {
    if (x0 == null) return;
    if (moved) set(cur(), true);
    else { const r = cv.getBoundingClientRect(); set(e0 + ((x - r.left) / r.width - 0.5) * X.span, true); }
    x0 = null;
  };
  cv.addEventListener('touchstart', (e) => {
    e.preventDefault();
    if (e.touches.length === 2) { const [a, b] = e.touches; pinch = { d: Math.abs(a.clientX - b.clientX) || 1, s: X.span }; x0 = null; return; }
    down(e.touches[0].clientX);
  }, { passive: false });
  cv.addEventListener('touchmove', (e) => {
    e.preventDefault();
    if (pinch && e.touches.length === 2) { const [a, b] = e.touches; const d = Math.abs(a.clientX - b.clientX) || 1; X.span = Math.min(Math.max(0.02, pinch.s * pinch.d / d), X.dur); drawAll(); return; }
    move(e.touches[0].clientX);
  }, { passive: false });
  cv.addEventListener('touchend', (e) => { e.preventDefault(); if (pinch) { if (e.touches.length === 0) pinch = null; return; } up(e.changedTouches[0].clientX); }, { passive: false });
  let md = false;
  cv.addEventListener('mousedown', (e) => { md = true; down(e.clientX); });
  window.addEventListener('mousemove', (e) => { if (md) move(e.clientX); });
  window.addEventListener('mouseup', (e) => { if (md) { md = false; up(e.clientX); } });
}
edgeTouch('end'); edgeTouch('start');

// ---------- Nudges ----------
document.querySelectorAll('[data-nudge]').forEach((b) => b.addEventListener('click', () => {
  const dir = Number(b.dataset.dir), which = b.dataset.nudge, cur = which === 'start' ? X.start : X.end;
  if (b.dataset.step === 'beat') {
    const step = X.period || 0.5;
    if (X.snap && X.period) { const t = nearestBeat(cur + dir * step); which === 'start' ? setStart(t) : setEnd(t); }
    else { const z = zeroCross(cur + dir * step); apply(which, z); }
    return;
  }
  // 10 ms: zero crossing near the target, without beat snap, and make sure we actually move
  const target = cur + dir * 0.010;
  const z = zeroCross(target);
  if ((dir > 0 && z.t <= cur) || (dir < 0 && z.t >= cur)) z.t = target;
  apply(which, z);
}));
function apply(which, z) {
  if (which === 'start') { X.start = Math.max(0, Math.min(z.t, X.end - 0.05)); X.fadedStart = z.faded; }
  else { X.end = Math.min(X.dur, Math.max(z.t, X.start + 0.05)); X.fadedEnd = z.faded; }
  afterEdit();
}

// ---------- Loop preview ----------
function stopPreview() {
  if (X.src) { try { X.src.onended = null; X.src.stop(); } catch {} X.src = null; }
  X.playing = false; $('xPlay').textContent = '▶ Loop';
  if (X.mode === 'edit' && isOpen()) drawAll();
}
function startPreview() {
  if (X.src) { try { X.src.onended = null; X.src.stop(); } catch {} X.src = null; }
  const c = ctx(), src = c.createBufferSource();
  src.buffer = X.buf; src.loop = true; src.loopStart = X.start; src.loopEnd = X.end; src.playbackRate.value = rate();
  src.connect(c.destination);
  src.start(0, X.start);
  X.src = src; X.playT0 = c.currentTime; X.playing = true;
  $('xPlay').textContent = '■ Stop';
  animate();
}
function previewPos() {
  if (!X.src || !audioCtx) return null;
  const el = (audioCtx.currentTime - X.playT0) * rate(), len = X.end - X.start;
  return X.start + (el % len);
}
function animate() { if (!X.playing || X.join || !isOpen()) return; drawEdge('end'); drawEdge('start'); requestAnimationFrame(animate); }
$('xPlay').onclick = () => (X.playing && !X.join ? stopPreview() : startPreview());

// ---------- Check join ----------
function setJoin(on) {
  X.join = on;
  $('xPlayGroup').classList.toggle('hidden', on); $('xJoinGroup').classList.toggle('hidden', !on);
}
$('xCheck').onclick = () => { stopPreview(); setJoin(true); startJoin(); };
$('xStopCheck').onclick = () => { stopJoin(); setJoin(false); drawAll(); };
document.querySelectorAll('#xLead button').forEach((b) => b.addEventListener('click', () => {
  X.lead = Number(b.dataset.l);
  document.querySelectorAll('#xLead button').forEach((x) => x.classList.toggle('s', x === b));
}));
// One pass = [end-lead, end) + [start, start+lead) + 0.3 s silence. Built fresh for each pass so nudges apply next time round.
function buildPass() {
  const b = X.buf, sr = X.sr, ch = b.numberOfChannels;
  const lead = Math.min(X.lead, X.end - X.start);
  const e1 = Math.round(X.end * sr), e0 = Math.max(0, e1 - Math.round(lead * sr));
  const s0 = Math.round(X.start * sr), s1 = Math.min(b.length, s0 + Math.round(lead * sr));
  const gap = Math.round(GAP * sr * rate());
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
  X.joinNext = ctx().currentTime + 0.05;
  schedulePass();
}
function schedulePass() {
  const c = ctx(), p = buildPass();
  const r = rate();
  const src = c.createBufferSource(); src.buffer = p.buf; src.playbackRate.value = r; src.connect(c.destination);
  src.start(X.joinNext);
  X.joinPass = { src, t0: X.joinNext, rate: r, ...p };
  X.joinNext += p.len / r;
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
function animateJoin() { if (!X.join || !X.joinPass || !isOpen()) return; drawEdge('end'); drawEdge('start'); requestAnimationFrame(animateJoin); }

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

// ---------- Pitch (varispeed) ----------
function rate() { return Math.pow(2, X.semi / 12); }
function semiText() {
  const v = Math.round(X.semi * 10) / 10;
  const t = Number.isInteger(v) ? String(Math.abs(v)) : Math.abs(v).toFixed(1);
  return (v > 0 ? '+' : v < 0 ? '−' : '') + t + 'st';
}
function setSemi(v) {
  v = Math.max(-12, Math.min(12, Math.round(v * 10) / 10));
  if (v === X.semi) return;
  const now = audioCtx ? audioCtx.currentTime : 0;
  // keep the play positions continuous across the change
  if (X.mSrc && X.mPlaying) { X.mFrom = markPos(); X.mT0 = now; }
  const pp = X.src ? previewPos() : null;
  X.semi = v;
  const r = rate();
  if (X.mSrc) X.mSrc.playbackRate.value = r;
  if (X.src && pp != null) { X.src.playbackRate.value = r; X.playT0 = now - (pp - X.start) / r; }
  // Check join picks it up on the next pass
  $('xPitchVal').textContent = X.semi ? semiText().replace('st', ' st') : '0 st';
  document.querySelector('.pgrp').classList.toggle('on', !!X.semi);
  updateSnapBtn();
}
const frac = () => Math.abs(X.semi - Math.round(X.semi)) > 1e-6;
$('xPitchUp').onclick = () => setSemi(frac() ? Math.ceil(X.semi) : X.semi + 1);
$('xPitchDn').onclick = () => setSemi(frac() ? Math.floor(X.semi) : X.semi - 1);
$('xPitchFUp').onclick = () => setSemi(X.semi + 0.1);
$('xPitchFDn').onclick = () => setSemi(X.semi - 0.1);
$('xPitchVal').onclick = () => setSemi(0);

// ---------- Normalise toggle (remembered) ----------
X.normalise = store.get('normalise', false);
function showNorm() { $('xNorm').classList.toggle('on', X.normalise); $('xNorm').textContent = X.normalise ? 'Norm ✓' : 'Norm'; }
showNorm();
$('xNorm').onclick = () => { X.normalise = !X.normalise; store.set('normalise', X.normalise); showNorm(); toast(X.normalise ? 'Normalise on: saved extracts peak at −1 dB' : 'Normalise off', 2000); };

// ---------- Save WAV ----------
function wavBytes() {
  const b = X.buf, sr = X.sr, ch = Math.min(2, b.numberOfChannels);
  const s0 = Math.round(X.start * sr), s1 = Math.round(X.end * sr), n0 = s1 - s0;
  const r = rate();
  const chans = []; for (let c = 0; c < ch; c++) chans.push(r === 1 ? b.getChannelData(c).subarray(s0, s1) : resample(b.getChannelData(c), s0, n0, r));
  const n = chans[0].length;
  // Normalise: loudest peak (after any edge fades) to −1 dBFS
  let gain = 1;
  if (X.normalise) {
    let pk = 0;
    for (const chd of chans) for (let i = 0; i < n; i++) { const a = chd[i] < 0 ? -chd[i] : chd[i]; if (a > pk) pk = a; }
    if (pk > 1e-6) gain = Math.pow(10, -1 / 20) / pk;
  }
  const data = new DataView(new ArrayBuffer(44 + n * ch * 2));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) data.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); data.setUint32(4, 36 + n * ch * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, ch, true);
  data.setUint32(24, sr, true); data.setUint32(28, sr * ch * 2, true); data.setUint16(32, ch * 2, true); data.setUint16(34, 16, true);
  str(36, 'data'); data.setUint32(40, n * ch * 2, true);
  const fs = Math.round(0.0015 * sr);
  let o = 44;
  for (let i = 0; i < n; i++) {
    let g = 1;
    if (X.fadedStart && i < fs) g = i / fs;
    if (X.fadedEnd && i >= n - fs) g = Math.min(g, (n - 1 - i) / fs);
    for (let c = 0; c < ch; c++) {
      let v = chans[c][i] * g * gain;
      // light TPDF dither for 16-bit
      v += (Math.random() - Math.random()) / 65536;
      v = Math.max(-1, Math.min(1, v));
      data.setInt16(o, v < 0 ? v * 32768 : v * 32767, true); o += 2;
    }
  }
  return new Uint8Array(data.buffer);
}
// Windowed-sinc (Lanczos, a = 8) resampler for varispeed: reads src from s0 at `rate` samples per output sample.
// When speeding up (rate > 1) the kernel is widened so it also filters out what would alias.
function resample(src, s0, n, rate) {
  const m = Math.max(1, Math.floor(n / rate)), out = new Float32Array(m);
  const A = 8, sc = Math.max(1, rate), half = Math.ceil(A * sc), len = src.length;
  const sinc = (x) => (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));
  for (let j = 0; j < m; j++) {
    const pos = s0 + j * rate, i0 = Math.floor(pos);
    let acc = 0, wsum = 0;
    for (let i = i0 - half + 1; i <= i0 + half; i++) {
      const x = (pos - i) / sc;
      if (x <= -A || x >= A) continue;
      const w = sinc(x) * sinc(x / A);
      const v = i >= 0 && i < len ? src[i] : 0;
      acc += v * w; wsum += w;
    }
    out[j] = wsum ? acc / wsum : 0;
  }
  return out;
}
// Send the file across in pieces of 768 KB (a multiple of 3, so each piece is valid base64 on its own).
async function saveChunked(bytes, dir, name, btn) {
  const { id } = await Lib.writeBegin();
  const CH = 768 * 1024;
  try {
    for (let o = 0; o < bytes.length; o += CH) {
      await Lib.writeAppend({ id, data: toBase64(bytes.subarray(o, Math.min(bytes.length, o + CH))) });
      if (btn && bytes.length > CH * 4) btn.textContent = `Saving ${Math.round(100 * Math.min(1, (o + CH) / bytes.length))}%`;
    }
    return await Lib.writeFinish({ id, dir, name });
  } catch (e) { try { await Lib.writeAbort({ id }); } catch {} throw e; }
}
function toBase64(u8) {
  let s = ''; const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  return btoa(s);
}
function tag(t) { const m = Math.floor(t / 60), s = Math.floor(t % 60); return `${m}m${String(s).padStart(2, '0')}s`; }
function extractName() {
  // all extracts share one folder, so the artist goes first: "Burial - Archangel (1m19s–1m33s).wav"
  const t = current.title || current.name.replace(/\.[^.]+$/, '');
  const base = ((current.artist ? current.artist + ' - ' : '') + t).replace(/[\\/:*?"<>|]/g, '_').trim();
  return `${base} (${tag(X.start)}–${tag(X.end)})${X.semi ? ' ' + semiText() : ''}.wav`;
}
$('xSave').onclick = async () => {
  const btn = $('xSave'); if (btn.disabled) return;
  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    const bytes = wavBytes();
    const r = await saveChunked(bytes, xdir(), extractName(), btn);
    noteExtract(r.path, { src: current.path, srcDir: current.path.slice(0, current.path.lastIndexOf('/')), artist: current.artist || '', title: current.title || '', start: X.start, semi: X.semi, savedAt: Date.now() });
    await closeExtract();
    toast(`Saved ${r.name}`, 3500);
  } catch (e) {
    toast('Could not save: ' + (e.message || e), 5000);
  } finally {
    btn.disabled = false; btn.textContent = '⤓ Save';
  }
};
