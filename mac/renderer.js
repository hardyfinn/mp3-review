'use strict';
const bridge = window.api;

// ---------- State ----------
let tracks = [];          // { id, path, name, artist, title, duration, bitrate, status: 'todo'|'keep'|'del', el }
let nextId = 1;
let current = null;       // track object
let filter = 'all';
let sortKey = 'num';      // 'num' (drop order) | 'del' | 'artist' | 'title' | 'dur'
let sortDir = 1;
let lastSkip = 20;        // seconds, used by A (skim)
const SKIM_PLAY = 4;      // seconds heard per skim step
const skim = { on: false, segStart: 0, segs: [] };
const undoStack = [];     // { track, prev }
let loadToken = 0;
let peaks = null;         // Float32Array of max abs per bucket
let peakDur = 0;
let blobUrl = null;
let audioCtx = null;

const $ = (id) => document.getElementById(id);
const audio = $('audio');
const listEl = $('list');
const emptyEl = $('empty');
const canvas = $('wave');
const ctx2d = canvas.getContext('2d');

// ---------- Helpers ----------
function fmt(t) {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60), s = Math.floor(t % 60);
  return m + ':' + String(s).padStart(2, '0');
}
function baseName(p) { return p.split(/[\\/]/).pop(); }
function toast(msg, ms = 2500) {
  const t = $('toast');
  t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
function textCmp(a, b) {
  // empty values always sort to the bottom
  if (!a && b) return 1;
  if (a && !b) return -1;
  return collator.compare(a || '', b || '');
}
const STATUS_RANK = { del: 0, todo: 1, keep: 2 };
function sorted() {
  if (sortKey === 'num') return sortDir === 1 ? tracks : tracks.slice().reverse();
  const out = tracks.slice();
  out.sort((a, b) => {
    let c = 0;
    if (sortKey === 'artist') {
      if (!a.artist !== !b.artist) return a.artist ? -1 : 1;   // blanks stay at bottom either way
      c = textCmp(a.artist, b.artist) * sortDir;
      return c || collator.compare(a.title || a.name, b.title || b.name) || a.num - b.num;
    }
    if (sortKey === 'title') {
      c = collator.compare(a.title || a.name, b.title || b.name);
      return c * sortDir || a.num - b.num;
    }
    if (sortKey === 'dur') c = (a.duration || 0) - (b.duration || 0);
    if (sortKey === 'del') c = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    return c * sortDir || a.num - b.num;
  });
  return out;
}
function visible() {
  const all = sorted();
  if (filter === 'todo') return all.filter((t) => t.status === 'todo' || t === current);
  if (filter === 'del') return all.filter((t) => t.status === 'del' || t === current);
  return all;
}

// ---------- List rendering ----------
function makeRow(t) {
  const row = document.createElement('div');
  row.className = 'row';
  row.innerHTML = '<input type="checkbox" tabindex="-1"><span class="r-num"></span><span class="r-artist"></span><span class="r-title"></span><span class="r-dur"></span>';
  const cb = row.firstChild;
  cb.addEventListener('click', (e) => {
    e.stopPropagation();
    setStatus(t, cb.checked ? 'del' : 'keep', true);
    cb.blur();
  });
  row.addEventListener('click', () => select(t));
  row.addEventListener('dblclick', () => bridge.reveal(t.path));
  t.el = row;
  updateRow(t);
  return row;
}
function updateRow(t) {
  const r = t.el; if (!r) return;
  r.classList.toggle('keep', t.status === 'keep');
  r.classList.toggle('del', t.status === 'del');
  r.classList.toggle('current', t === current);
  r.children[0].checked = t.status === 'del';
  r.children[1].textContent = t.num;
  r.children[2].textContent = t.artist || '';
  r.children[3].textContent = t.title || t.name;
  r.children[3].title = t.path;
  r.children[4].textContent = t.duration ? fmt(t.duration) : '';
}
function renderList() {
  tracks.forEach((t, i) => { t.num = i + 1; });
  const vis = visible();
  listEl.querySelectorAll('.row').forEach((r) => r.remove());
  const frag = document.createDocumentFragment();
  vis.forEach((t, i) => { frag.appendChild(t.el || makeRow(t)); });
  listEl.appendChild(frag);
  tracks.forEach(updateRow);
  emptyEl.classList.toggle('hidden', tracks.length > 0);
  updateCounts();
  updateSortHeads();
}
let resortTimer = 0;
function resortSoon() {
  // metadata arrives in the background; re-sort a little later rather than on every file
  if (sortKey === 'num') return;
  clearTimeout(resortTimer);
  resortTimer = setTimeout(() => { renderList(); scrollIntoView(current); }, 400);
}
function updateSortHeads() {
  document.querySelectorAll('.cols [data-sort]').forEach((h) => {
    const on = h.dataset.sort === sortKey;
    h.classList.toggle('sorted', on);
    h.dataset.arrow = on ? (sortDir === 1 ? '▲' : '▼') : '';
  });
}
document.querySelector('.cols').addEventListener('click', (e) => {
  const h = e.target.closest('[data-sort]'); if (!h) return;
  const k = h.dataset.sort;
  if (k === sortKey) sortDir = -sortDir; else { sortKey = k; sortDir = 1; }
  renderList();
  scrollIntoView(current);
});
function updateCounts() {
  const n = tracks.length;
  const k = tracks.filter((t) => t.status === 'keep').length;
  const d = tracks.filter((t) => t.status === 'del').length;
  $('counts').innerHTML = n
    ? `<b>${n}</b> tracks · <span class="k">${k} keep</span> · <span class="d">${d} delete</span> · ${n - k - d} to go`
    : 'No files';
  const tb = $('trashBtn');
  tb.disabled = d === 0;
  tb.textContent = d ? `Move ${d} queued file${d === 1 ? '' : 's'} to Trash` : 'Move queued files to Trash';
  $('clearBtn').disabled = n === 0;
}
function scrollIntoView(t) {
  if (t && t.el && t.el.isConnected) t.el.scrollIntoView({ block: 'nearest' });
}

// ---------- Adding files ----------
async function addPaths(paths) {
  if (!paths.length) return;
  const found = await bridge.scan(paths);
  const have = new Set(tracks.map((t) => t.path));
  const fresh = [];
  for (const f of found) {
    if (have.has(f.path)) continue;
    have.add(f.path);
    const name = baseName(f.path);
    fresh.push({ id: nextId++, path: f.path, name, artist: '', title: '', duration: 0, bitrate: 0, status: 'todo', el: null });
  }
  if (!fresh.length) { toast(found.length ? 'Those files are already in the list' : 'No audio files found'); return; }
  const wasEmpty = tracks.length === 0;
  tracks.push(...fresh);
  renderList();
  toast(`Added ${fresh.length} file${fresh.length === 1 ? '' : 's'}`);
  if (wasEmpty || !current) select(fresh[0]);
  loadMeta(fresh);
}
async function loadMeta(list) {
  let i = 0;
  const worker = async () => {
    while (i < list.length) {
      const t = list[i++];
      if (!tracks.includes(t)) continue;
      const m = await bridge.meta(t.path);
      Object.assign(t, { artist: m.artist, title: m.title, duration: m.duration || t.duration, bitrate: m.bitrate });
      updateRow(t);
      if (t === current) updateNow();
      resortSoon();
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

// ---------- Drag and drop ----------
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('dropOverlay').classList.remove('hidden'); });
window.addEventListener('dragleave', (e) => { e.preventDefault(); if (--dragDepth <= 0) { dragDepth = 0; $('dropOverlay').classList.add('hidden'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; $('dropOverlay').classList.add('hidden');
  const paths = [];
  for (const f of e.dataTransfer.files) {
    const p = bridge.pathForFile(f);
    if (p) paths.push(p);
  }
  addPaths(paths);
});

// ---------- Playback ----------
async function select(t, { autoplay = true } = {}) {
  if (!t) return;
  stopSkim(true);
  const prev = current;
  current = t;
  if (prev) updateRow(prev);
  updateRow(t);
  scrollIntoView(t);
  updateNow();

  const token = ++loadToken;
  peaks = null; peakDur = 0;
  $('waveMsg').textContent = 'Loading…';
  drawWave();
  let res;
  try { res = await bridge.read(t.path); }
  catch (err) { if (token === loadToken) { $('waveMsg').textContent = 'Could not open this file'; } return; }
  if (token !== loadToken) return;

  const bytes = res.data; // Uint8Array
  if (blobUrl) URL.revokeObjectURL(blobUrl);
  blobUrl = URL.createObjectURL(new Blob([bytes], { type: res.mime }));
  audio.src = blobUrl;
  audio.currentTime = 0;
  if (autoplay) audio.play().catch(() => {});

  // Waveform
  try {
    audioCtx = audioCtx || new AudioContext();
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const buf = await audioCtx.decodeAudioData(ab);
    if (token !== loadToken) return;
    peaks = computePeaks(buf, 3000);
    peakDur = buf.duration;
    if (!t.duration) { t.duration = buf.duration; updateRow(t); }
    $('waveMsg').textContent = '';
  } catch {
    if (token === loadToken) $('waveMsg').textContent = 'No waveform for this file';
  }
  drawWave();
}
function computePeaks(buf, buckets) {
  const chans = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
  const len = buf.length;
  const out = new Float32Array(buckets);
  const per = len / buckets;
  for (let b = 0; b < buckets; b++) {
    const s = Math.floor(b * per), e = Math.min(len, Math.floor((b + 1) * per));
    let mx = 0;
    for (const ch of chans) {
      for (let i = s; i < e; i += 2) { const v = ch[i] < 0 ? -ch[i] : ch[i]; if (v > mx) mx = v; }
    }
    out[b] = mx;
  }
  let max = 0; for (const v of out) if (v > max) max = v;
  if (max > 0) for (let i = 0; i < out.length; i++) out[i] /= max;
  return out;
}
function seekTo(t) {
  if (!current || !isFinite(audio.duration)) return;
  const end = Math.max(0, audio.duration - 0.25);
  if (skim.on) closeSeg();
  audio.currentTime = Math.min(end, Math.max(0, t));
  if (skim.on) skim.segStart = audio.currentTime;
  if (audio.paused) audio.play().catch(() => {});
  drawWave();
}
function seekBy(sec) { if (current) seekTo(audio.currentTime + sec); }
function restartTrack() {
  if (!current) return;
  stopSkim();
  seekTo(0);
}

// ---------- Skim (A) ----------
function closeSeg() {
  const a = skim.segStart, b = audio.currentTime;
  if (b > a) skim.segs.push([a, b]);
}
function startSkim() {
  if (!current || !isFinite(audio.duration)) return;
  skim.on = true;
  skim.segs = [];
  skim.segStart = audio.currentTime;
  if (audio.paused) audio.play().catch(() => {});
  updateSkimBadge(); drawWave();
}
function stopSkim(clearMarks = false) {
  if (skim.on) closeSeg();
  skim.on = false;
  if (clearMarks) skim.segs = [];
  updateSkimBadge(); drawWave();
}
function skimTick() {
  if (!skim.on || audio.paused || !isFinite(audio.duration)) return;
  const now = audio.currentTime;
  if (now - skim.segStart < SKIM_PLAY) return;
  const next = now + lastSkip;
  if (next >= audio.duration - 0.25) { stopSkim(); toast('Skim reached the end of the track'); return; }
  closeSeg();
  audio.currentTime = next;
  skim.segStart = next;
}
setInterval(skimTick, 40);
function updateSkimBadge() {
  const b = $('skimBadge');
  b.classList.toggle('hidden', !skim.on);
  b.textContent = `SKIM ${lastSkip}s`;
  $('skimLen').textContent = lastSkip + ' s';
}
function togglePlay() {
  if (!current) return;
  if (audio.paused) audio.play().catch(() => {}); else audio.pause();
}
function stopAudio() {
  loadToken++;
  audio.pause(); audio.removeAttribute('src'); audio.load();
  if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; }
  peaks = null; peakDur = 0;
}

// ---------- Marking ----------
function setStatus(t, status, viaCheckbox = false) {
  if (!t || t.status === status) { if (t) updateRow(t); return; }
  undoStack.push({ track: t, prev: t.status });
  if (undoStack.length > 500) undoStack.shift();
  t.status = status;
  updateRow(t);
  updateCounts();
  if (t === current) updateNow();
  if (!viaCheckbox && filter !== 'all') { /* row may vanish from filtered view after we move on */ }
}
function neighbour(dir) {
  const vis = visible();
  if (!vis.length) return null;
  const i = current ? vis.indexOf(current) : -1;
  const j = i + dir;
  return j >= 0 && j < vis.length ? vis[j] : null;
}
function markAndNext(status) {
  if (!current) return;
  setStatus(current, status);
  const next = neighbour(1);
  if (next) { select(next); if (filter !== 'all') renderList(); }
  else { stopSkim(); audio.pause(); toast('End of list'); if (filter !== 'all') renderList(); }
}
function undo() {
  const u = undoStack.pop();
  if (!u) { toast('Nothing to undo'); return; }
  if (!tracks.includes(u.track)) { undo(); return; }
  u.track.status = u.prev;
  if (filter !== 'all') renderList();
  updateRow(u.track); updateCounts();
  toast(`Undid: ${u.track.title || u.track.name}`);
  if (u.track !== current) select(u.track); else updateNow();
}

// ---------- Now playing ----------
function updateNow() {
  const t = current;
  if (!t) {
    $('nowTitle').textContent = tracks.length ? 'Pick a track' : 'Drop files or folders anywhere';
    $('nowArtist').innerHTML = '&nbsp;'; $('nowFile').innerHTML = '&nbsp;';
    $('nowStatus').classList.add('hidden'); $('nowInfo').innerHTML = '&nbsp;';
    $('nowTime').textContent = '0:00 / 0:00';
    return;
  }
  $('nowTitle').textContent = t.title || t.name;
  $('nowArtist').textContent = t.artist || '(no artist tag)';
  const nf = $('nowFile'); nf.textContent = '';
  const fn = document.createElement('span'); fn.className = 'fn'; fn.textContent = t.name;
  const dir = document.createElement('span'); dir.className = 'dir'; dir.textContent = '  ' + t.path.slice(0, t.path.length - t.name.length);
  nf.append(fn, dir); nf.title = t.path;
  const b = $('nowStatus');
  b.classList.remove('hidden', 'keep', 'del', 'todo');
  b.classList.add(t.status);
  b.textContent = t.status === 'keep' ? 'KEEP' : t.status === 'del' ? 'QUEUED FOR DELETE' : 'UNREVIEWED';
  const idx = tracks.indexOf(t) + 1;
  const ext = t.name.split('.').pop().toUpperCase();
  $('nowInfo').textContent = `${idx} of ${tracks.length} · ${ext}` + (t.bitrate ? ` · ${Math.round(t.bitrate / 1000)} kbps` : '');
  updateTime();
}
function updateTime() {
  const d = isFinite(audio.duration) ? audio.duration : (current ? current.duration : 0);
  $('nowTime').textContent = `${fmt(audio.currentTime)} / ${fmt(d)}`;
}

// ---------- Waveform ----------
let hoverX = -1;
function drawWave() {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  }
  const c = ctx2d;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  const dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : peakDur;
  const top = 6, bottom = h - 18, mid = (top + bottom) / 2, half = (bottom - top) / 2;

  // time grid
  if (dur > 0) {
    c.font = '10px -apple-system, sans-serif';
    c.textBaseline = 'top';
    const step = dur > 600 ? 60 : dur > 240 ? 30 : 10;
    for (let s = step; s < dur; s += step) {
      const x = Math.round((s / dur) * w) + 0.5;
      c.strokeStyle = s % 60 === 0 ? '#2e3240' : '#1f222b';
      c.beginPath(); c.moveTo(x, top); c.lineTo(x, bottom); c.stroke();
      if (s % (step * (dur > 240 ? 1 : 3)) === 0 || step >= 30) {
        c.fillStyle = '#6b6e78'; c.fillText(fmt(s), x + 3, bottom + 4);
      }
    }
  }
  // centre line
  c.strokeStyle = '#2a2d36'; c.beginPath(); c.moveTo(0, mid + 0.5); c.lineTo(w, mid + 0.5); c.stroke();

  const pos = dur > 0 ? audio.currentTime / dur : 0;
  const playX = pos * w;
  if (peaks) {
    const n = peaks.length;
    for (let x = 0; x < w; x++) {
      const a = Math.floor((x / w) * n), b = Math.max(a + 1, Math.floor(((x + 1) / w) * n));
      let mx = 0; for (let i = a; i < b && i < n; i++) if (peaks[i] > mx) mx = peaks[i];
      const hh = Math.max(1, mx * half);
      c.fillStyle = x < playX ? '#5fb3ff' : '#3b4a5e';
      c.fillRect(x, mid - hh, 1, hh * 2);
    }
  }
  if (dur > 0 && (skim.segs.length || skim.on)) {
    c.fillStyle = '#f0b429';
    const segs = skim.on ? skim.segs.concat([[skim.segStart, audio.currentTime]]) : skim.segs;
    for (const [a, b] of segs) {
      const x0 = (a / dur) * w, x1 = Math.max(x0 + 2, (b / dur) * w);
      c.fillRect(x0, bottom + 1, x1 - x0, 3);
    }
  }
  if (hoverX >= 0 && dur > 0) {
    c.fillStyle = 'rgba(255,255,255,.25)'; c.fillRect(hoverX, top, 1, bottom - top);
    c.fillStyle = '#cfd1d8'; c.font = '11px -apple-system, sans-serif'; c.textBaseline = 'top';
    c.fillText(fmt((hoverX / w) * dur), Math.min(hoverX + 4, w - 34), top + 2);
  }
  if (current && dur > 0) {
    c.fillStyle = '#ffffff'; c.fillRect(Math.round(playX), top - 4, 2, bottom - top + 8);
  }
}
canvas.addEventListener('mousemove', (e) => { hoverX = e.offsetX; drawWave(); });
canvas.addEventListener('mouseleave', () => { hoverX = -1; drawWave(); });
canvas.addEventListener('mousedown', (e) => {
  if (!current || !isFinite(audio.duration)) return;
  seekTo((e.offsetX / canvas.clientWidth) * audio.duration);
});
window.addEventListener('resize', drawWave);

let raf = 0;
function loop() { drawWave(); updateTime(); raf = audio.paused ? 0 : requestAnimationFrame(loop); }
audio.addEventListener('play', () => { if (!raf) raf = requestAnimationFrame(loop); });
audio.addEventListener('pause', () => { drawWave(); updateTime(); });
audio.addEventListener('seeked', () => { drawWave(); updateTime(); });
audio.addEventListener('loadedmetadata', () => {
  if (current && !current.duration) { current.duration = audio.duration; updateRow(current); }
  updateTime(); drawWave();
});
audio.addEventListener('error', () => { if (current && audio.src) $('waveMsg').textContent = 'This file will not play'; });

// ---------- Keys ----------
const STEPS = [5, 10, 20, 30, 40, 50];
const FWD = {}, BACK = {};
['Digit', 'Numpad'].forEach((p) => STEPS.forEach((s, i) => { FWD[p + (i + 1)] = s; }));
['KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN'].forEach((k, i) => { FWD[k] = STEPS[i]; });
['KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY'].forEach((k, i) => { BACK[k] = STEPS[i]; });

window.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.shiftKey) return; // Shift does nothing (back skips live on Q W E R T Y)
  let handled = true;
  if (FWD[e.code]) { lastSkip = FWD[e.code]; updateSkimBadge(); seekBy(FWD[e.code]); }
  else if (BACK[e.code]) { lastSkip = BACK[e.code]; updateSkimBadge(); seekBy(-BACK[e.code]); }
  else switch (e.code) {
    case 'KeyD': markAndNext('del'); break;
    case 'KeyK': markAndNext('keep'); break;
    case 'KeyU': undo(); break;
    case 'KeyA': if (skim.on) stopSkim(); else startSkim(); break;
    case 'Escape': restartTrack(); break;
    case 'Space': togglePlay(); break;
    case 'ArrowRight': seekBy(5); break;
    case 'ArrowLeft': seekBy(-5); break;
    case 'ArrowDown': { const n = neighbour(1); if (n) select(n); break; }
    case 'ArrowUp': { const p = neighbour(-1); if (p) select(p); break; }
    default: handled = false;
  }
  if (handled) e.preventDefault();
});

// ---------- Filter ----------
$('filter').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  filter = b.dataset.f;
  for (const x of $('filter').children) x.classList.toggle('on', x === b);
  b.blur();
  renderList();
  scrollIntoView(current);
});

// ---------- Buttons ----------
$('trashBtn').addEventListener('click', async (e) => {
  e.currentTarget.blur();
  const queued = tracks.filter((t) => t.status === 'del');
  if (!queued.length) return;
  if (!(await bridge.confirmTrash(queued.length))) return;
  if (current && current.status === 'del') { stopSkim(true); stopAudio(); current = null; }
  const { done, failed } = await bridge.trash(queued.map((t) => t.path));
  const gone = new Set(done);
  tracks = tracks.filter((t) => !gone.has(t.path));
  for (let i = undoStack.length - 1; i >= 0; i--) if (gone.has(undoStack[i].track.path)) undoStack.splice(i, 1);
  renderList(); updateNow(); drawWave();
  if (failed.length) toast(`Moved ${done.length} to Trash. ${failed.length} failed: ${failed[0].error}`, 6000);
  else toast(`Moved ${done.length} file${done.length === 1 ? '' : 's'} to Trash`);
});
$('clearBtn').addEventListener('click', async (e) => {
  e.currentTarget.blur();
  const queued = tracks.filter((t) => t.status === 'del').length;
  if (queued && !(await bridge.confirmClear(queued))) return;
  stopSkim(true);
  stopAudio();
  tracks.forEach((t) => { if (t.el) t.el.remove(); });
  tracks = []; current = null; undoStack.length = 0;
  $('waveMsg').textContent = '';
  renderList(); updateNow(); drawWave();
});

renderList(); updateNow(); updateSkimBadge(); drawWave();
