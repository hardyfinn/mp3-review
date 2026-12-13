'use strict';
// Drum-break finder. A break is a stretch where the bass and pitched instruments drop away
// (harmonic energy 70-3000 Hz falls 6 dB or more below the track's usual level, relative to the drums)
// while the track stays loud. Harmonic/percussive split by median filtering (HPSS).
// The analysis runs in a Web Worker so the review screen never stalls.

const BREAK_SR = 11025;          // analysis rate (44.1 kHz / 4)
const BREAK_VERSION = 1;         // bump when the method changes so cached results are redone

// Pure function: also used by the node test. mono = Float32Array at BREAK_SR.
function findBreaksCore(mono, sr) {
  const N = 1024, HOP = 512, BINS = N / 2 + 1, KT = 9, KF = 17, HT = KT >> 1, HF = KF >> 1;
  const frames = Math.max(0, Math.floor((mono.length - N) / HOP) + 1);
  if (frames < 50) return [];
  // --- magnitude spectrogram (radix-2 FFT, Hann window) ---
  const win = new Float32Array(N); for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  const rev = new Uint32Array(N); for (let i = 0, b = Math.log2(N); i < N; i++) { let r = 0; for (let j = 0; j < b; j++) r |= ((i >> j) & 1) << (b - 1 - j); rev[i] = r; }
  const cosT = new Float32Array(N / 2), sinT = new Float32Array(N / 2);
  for (let i = 0; i < N / 2; i++) { cosT[i] = Math.cos(2 * Math.PI * i / N); sinT[i] = -Math.sin(2 * Math.PI * i / N); }
  const S = new Float32Array(frames * BINS);   // [frame][bin]
  const re = new Float32Array(N), im = new Float32Array(N);
  for (let f = 0; f < frames; f++) {
    const o = f * HOP;
    for (let i = 0; i < N; i++) { re[rev[i]] = mono[o + i] * win[i]; im[rev[i]] = 0; }
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1, step = N / size;
      for (let s = 0; s < N; s += size) for (let j = 0; j < half; j++) {
        const a = s + j, b = a + half, c = cosT[j * step], d = sinT[j * step];
        const tr = re[b] * c - im[b] * d, ti = re[b] * d + im[b] * c;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
    const row = f * BINS;
    for (let k = 0; k < BINS; k++) S[row + k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
  }
  // --- median filters: harmonic = along time, percussive = along frequency ---
  const buf = new Float32Array(Math.max(KT, KF));
  const med = (n) => { // insertion sort of buf[0..n)
    for (let i = 1; i < n; i++) { const v = buf[i]; let j = i - 1; while (j >= 0 && buf[j] > v) { buf[j + 1] = buf[j]; j--; } buf[j + 1] = v; }
    return buf[n >> 1];
  };
  const binHz = sr / N, lo = Math.ceil(70 / binHz), hi = Math.floor(3000 / binHz);
  const he = new Float32Array(frames), pe = new Float32Array(frames), tot = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    const row = f * BINS;
    for (let k = 0; k < BINS; k++) {
      const s = S[row + k];
      // harmonic estimate
      let n = 0;
      for (let g = f - HT; g <= f + HT; g++) if (g >= 0 && g < frames) buf[n++] = S[g * BINS + k];
      const H = med(n);
      n = 0;
      for (let q = k - HF; q <= k + HF; q++) if (q >= 0 && q < BINS) buf[n++] = S[row + q];
      const P = med(n);
      const s2 = s * s;
      tot[f] += s2;
      if (H > 2 * P) { if (k >= lo && k <= hi) he[f] += s2; }   // margin 2 on harmonic, as in the test
      else if (P > H) pe[f] += s2;
    }
  }
  // --- smooth 1 s, ratio + loudness, smooth ratio 2 s ---
  const fps = sr / HOP;
  const smooth = (x, w) => {
    const out = new Float32Array(x.length), h = w >> 1; let acc = 0;
    const pre = new Float64Array(x.length + 1); for (let i = 0; i < x.length; i++) pre[i + 1] = pre[i] + x[i];
    for (let i = 0; i < x.length; i++) { const a = Math.max(0, i - h), b = Math.min(x.length, i - h + w); out[i] = (pre[b] - pre[a]) / w; }
    void acc; return out;
  };
  const w1 = Math.round(fps), hs = smooth(he, w1), ps = smooth(pe, w1), ts = smooth(tot, w1);
  const median = (x) => { const a = Array.from(x).sort((p, q) => p - q); return a[a.length >> 1]; };
  const tMed = median(ts) || 1e-9;
  const ratio = new Float32Array(frames), loud = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    ratio[f] = 10 * Math.log10((hs[f] + 1e-9) / (ps[f] + 1e-9));
    loud[f] = 10 * Math.log10(ts[f] / tMed + 1e-9);
  }
  const rs = smooth(ratio, Math.round(fps * 2));
  const thr = median(rs) - 6;
  // --- segments ---
  let segs = [];
  for (let f = 0; f < frames;) {
    if (rs[f] < thr && loud[f] > -10) {
      let g = f; while (g < frames && rs[g] < thr && loud[g] > -10) g++;
      segs.push([f / fps, (g - 1) / fps]);
      f = g;
    } else f++;
  }
  // join pieces less than 1 s apart, then keep those at least 1.5 s long
  const joined = [];
  for (const s of segs) {
    const last = joined[joined.length - 1];
    if (last && s[0] - last[1] < 1) last[1] = s[1]; else joined.push(s.slice());
  }
  return joined.filter((s) => s[1] - s[0] >= 1.5).map(([a, b]) => ({ start: +a.toFixed(2), end: +b.toFixed(2) }));
}

if (typeof module !== 'undefined') module.exports = { findBreaksCore, BREAK_SR };

// ---------- App side (browser only) ----------
// Uses globals from app.js: store, current, updateRow, drawWave.
if (typeof window !== 'undefined') (() => {
  const breakCache = store.get('breaks', {});   // path -> {v, segs}
  let breaksNow = null;                         // segments for the current track, or null while unknown
  let worker = null, job = 0;

  function getWorker() {
    if (worker) return worker;
    const src = `${findBreaksCore.toString()}\nonmessage = (e) => { const r = findBreaksCore(e.data.mono, e.data.sr); postMessage({ id: e.data.id, segs: r }); };`;
    worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    return worker;
  }

  // Called by app.js once the current track is decoded.
  function scanBreaks(t, decoded) {
    const hit = breakCache[t.path];
    if (hit && hit.v === BREAK_VERSION) { breaksNow = hit.segs; t.breaks = hit.segs.length; updateRow(t); drawWave(); return; }
    breaksNow = null;
    const id = ++job;
    // mono at about 11 kHz: both channels averaged over each block of 4 samples
    const L = decoded.getChannelData(0), R = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : L;
    const step = Math.max(1, Math.round(decoded.sampleRate / BREAK_SR)), n = Math.floor(L.length / step);
    const mono = new Float32Array(n);
    for (let i = 0; i < n; i++) { let s = 0; const o = i * step; for (let j = 0; j < step; j++) s += L[o + j] + R[o + j]; mono[i] = s / (2 * step); }
    let w;
    try { w = getWorker(); } catch { return; }
    w.onmessage = (e) => {
      if (e.data.id !== id) return;
      breakCache[t.path] = { v: BREAK_VERSION, segs: e.data.segs };
      store.set('breaks', breakCache);
      t.breaks = e.data.segs.length;
      updateRow(t);
      if (current === t) { breaksNow = e.data.segs; drawWave(); }
    };
    w.postMessage({ id, mono, sr: decoded.sampleRate / step }, [mono.buffer]);
  }
  function clearBreaksNow() { job++; breaksNow = null; }
  function knownBreaks(t) { const h = breakCache[t.path]; return h && h.v === BREAK_VERSION ? h.segs.length : 0; }
  function currentBreaks() { return breaksNow || []; }
  function breakAt(s) { return currentBreaks().find((b) => s >= b.start && s <= b.end) || null; }
  function forgetBreaks(path) { if (breakCache[path]) { delete breakCache[path]; store.set('breaks', breakCache); } }

  Object.assign(window, { scanBreaks, clearBreaksNow, knownBreaks, currentBreaks, breakAt, forgetBreaks });
})();
