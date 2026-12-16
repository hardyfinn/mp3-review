'use strict';
// MP3 Review for Android. The native side (LibraryPlugin.java) lists folders, reads tags,
// sends files to Android's bin and keeps playback alive with the screen off.

const Cap = window.Capacitor;
const Lib = Cap.Plugins.Library;
const fileUrl = (p) => Cap.convertFileSrc(p);

// ---------- Saved state (survives closing the app) ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem('mr.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('mr.' + k, JSON.stringify(v)); } catch {} },
};
// marks: path -> 'keep' | 'del' (all folders). folderStats: folderPath -> {total, reviewed, del}
let marks = store.get('marks', {});
let folderStats = store.get('folderStats', {});
let binInfo = store.get('binInfo', {}); // path -> {title, artist, folder}
let lastFolder = store.get('lastFolder', null);
function saveMarks() { store.set('marks', marks); store.set('binInfo', binInfo); }

// ---------- Runtime state ----------
let root = null;          // Music folder path
let folders = [];         // [{name, path}]
let folder = null;        // current {name, path}
let tracks = [];          // {num, path, name, disc, artist, title, duration, bitrate, el}
let discs = [];
let current = null;
let filter = 'all';
let sortKey = 'num';
let sortDir = 1;
let lastSkip = 30;
const SKIM_PLAY = 4;
const skim = { on: false, segStart: 0, segs: [] };
const undoStack = [];
let loadToken = 0, peaks = null, peakDur = 0, blobUrl = null, audioCtx = null;
let curBuf = null;        // decoded audio of the current track (used by the extract page)
const EXTRACT_RE = /\(\d+m\d+s–\d+m\d+s\)( [+−-][\d.]+st)?( \d+)?\.wav$/i;

const $ = (id) => document.getElementById(id);
const audio = $('audio');
const canvas = $('wave');
const c2d = canvas.getContext('2d');

// ---------- Helpers ----------
function fmt(t) { if (!isFinite(t) || t < 0) t = 0; const m = Math.floor(t / 60), s = Math.floor(t % 60); return m + ':' + String(s).padStart(2, '0'); }
const statusOf = (t) => marks[t.path] || 'todo';
let toastTimer = 0, countdown = null;
function toast(msg, ms = 2200) {
  cancelCountdown();
  $('toastText').textContent = msg; $('toastBtn').classList.add('hidden');
  $('toast').classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.add('hidden'), ms);
}
function show(id) {
  for (const s of ['accessScreen', 'folderScreen', 'reviewScreen', 'extractScreen']) $(s).classList.toggle('hidden', s !== id);
  if (id === 'reviewScreen') requestAnimationFrame(drawWave);
}
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

// ---------- Start up ----------
async function boot() {
  const a = await Lib.hasAccess();
  root = a.musicRoot;
  $('rootName').textContent = root.split('/').pop() || 'Music';
  if (!a.granted) { show('accessScreen'); return; }
  try { await Lib.askNotifications(); } catch {}
  await loadFolders();
  show('folderScreen');
  if (typeof migrateExtracts === 'function') migrateExtracts();
  showLastCrash();
}
// If the app crashed (or the bin refused) last time, show the details once so they can be copied and sent.
async function showLastCrash() {
  let t = '';
  try { t = (await Lib.lastCrash()).text || ''; } catch {}
  if (!t) return;
  const box = document.createElement('div');
  box.className = 'crashBox';
  box.innerHTML = '<h3>The app hit a problem last time</h3><p>Tap Copy and paste this to Claude.</p><pre></pre><div><button class="cCopy">Copy</button><button class="cClose">Close</button></div>';
  box.querySelector('pre').textContent = t;
  box.querySelector('.cCopy').onclick = async () => {
    try { await navigator.clipboard.writeText(t); toast('Copied'); }
    catch { const r = document.createRange(); r.selectNodeContents(box.querySelector('pre')); const s = getSelection(); s.removeAllRanges(); s.addRange(r); toast('Selected. Use Copy from the menu.'); }
  };
  box.querySelector('.cClose').onclick = () => box.remove();
  document.body.appendChild(box);
}
$('grantBtn').onclick = async () => {
  const r = await Lib.requestAccess();
  if (r.granted) boot(); else toast('Access is still off. Turn on "Allow access to manage all files".', 4000);
};
document.addEventListener('visibilitychange', async () => {
  if (!document.hidden && !$('accessScreen').classList.contains('hidden')) {
    const a = await Lib.hasAccess(); if (a.granted) boot();
  }
});

// ---------- Folder screen ----------
async function loadFolders() {
  const r = await Lib.listFolders({ root });
  folders = r.folders.filter((f) => f.name.toLowerCase() !== 'zz extracts'); // the extracts folder is never reviewed
  if (r.rootHasAudio) folders.unshift({ name: '(loose files in ' + ($('rootName').textContent) + ')', path: root, loose: true });
  renderFolders();
}
function folderState(f) {
  const s = folderStats[f.path];
  if (!s) return { cls: '', ic: '📁', sub: 'not started' };
  const left = s.total - s.reviewed;
  if (left <= 0) return { cls: 'done', ic: '✓', sub: 'reviewed' + (s.del ? ` · ${s.del} to bin` : '') };
  return { cls: 'part', ic: '◐', sub: `${left} of ${s.total} left` + (s.del ? ` · ${s.del} to bin` : '') };
}
function renderFolders() {
  const list = $('folderList'); list.innerHTML = '';
  const done = folders.filter((f) => { const s = folderStats[f.path]; return s && s.reviewed >= s.total; }).length;
  $('folderSummary').textContent = `${folders.length} folders · ${done} reviewed · A to Z`;
  const carry = lastFolder && folders.find((f) => f.path === lastFolder);
  $('carryOn').classList.toggle('hidden', !carry);
  if (carry) { $('carryName').textContent = '▶ ' + carry.name; $('carryOn').onclick = () => openFolder(carry); }
  const frag = document.createDocumentFragment();
  for (const f of folders) {
    const st = folderState(f);
    const row = document.createElement('div');
    row.className = 'fr ' + st.cls + (carry && f === carry ? ' next' : '');
    row.innerHTML = '<div class="ic"></div><div class="nm"><span></span><small></small></div>';
    row.querySelector('.ic').textContent = carry && f === carry ? '▶' : st.ic;
    row.querySelector('.nm span').textContent = f.name;
    row.querySelector('small').textContent = st.sub;
    row.onclick = () => openFolder(f);
    frag.appendChild(row);
  }
  if (!folders.length) { const e = document.createElement('div'); e.className = 'empty'; e.textContent = 'No folders found in ' + root; frag.appendChild(e); }
  list.appendChild(frag);
  updateBinCounts();
  if (carry) requestAnimationFrame(() => list.children[folders.indexOf(carry)]?.scrollIntoView({ block: 'center' }));
}
function goFolders() {
  stopSkim(true); stopAudio(); current = null; tracks = []; folder = null;
  cancelCountdown();
  renderFolders(); show('folderScreen');
}
$('foldersBtn').onclick = goFolders;
$('clearBtn').onclick = goFolders;

// ---------- Opening a folder ----------
async function openFolder(f, auto = false) {
  cancelCountdown();
  stopSkim(true); stopAudio();
  folder = f; lastFolder = f.path; store.set('lastFolder', f.path);
  $('folderName').textContent = '📁 ' + f.name;
  $('list').innerHTML = '<div class="empty">Loading…</div>';
  show('reviewScreen');
  let r;
  try {
    if (f.loose) {
      const all = await Lib.scanFolder({ path: f.path });
      r = { files: all.files.filter((x) => !x.disc), discs: [] };
    } else r = await Lib.scanFolder({ path: f.path });
  } catch { r = { files: [], discs: [] }; }
  if (folder !== f) return; // another folder was opened meanwhile
  r.files = r.files.filter((x) => !EXTRACT_RE.test(x.name)); // saved extracts are not reviewed
  tracks = r.files.map((x, i) => ({ ...x, num: i + 1, artist: '', title: '', duration: 0, bitrate: 0, el: null }));
  discs = r.discs;
  current = null; undoStack.length = 0;
  sortKey = 'num'; sortDir = 1; filter = 'all';
  syncHeadButtons();
  renderList(); updateStats();
  if (!tracks.length) {
    $('list').innerHTML = '<div class="empty">No music files in this folder.</div>'; updateNow();
    if (auto) { skipped.push(f.name); goNextFolder(); return; }  // moving on by itself: skip empty folders without stopping
    showSkipEmpty(f);
    return;
  }
  if (auto && skipped.length) { toast(`Skipped ${skipped.length === 1 ? 'empty folder ' + skipped[0] : skipped.length + ' empty folders'}`, 3000); }
  skipped = [];
  const first = tracks.find((t) => statusOf(t) === 'todo') || tracks[0];
  select(first);
  loadMeta(tracks.slice());
}
async function loadMeta(list) {
  // current track first, then the rest
  let i = 0;
  const work = async () => {
    while (i < list.length) {
      const t = list[i++];
      if (!tracks.includes(t)) return;
      const m = await Lib.meta({ path: t.path });
      Object.assign(t, { artist: m.artist, title: m.title, duration: m.duration || t.duration, bitrate: m.bitrate });
      updateRow(t);
      if (t === current) updateNow();
      resortSoon();
    }
  };
  await Promise.all([work(), work(), work()]);
}

// ---------- Sorting and list ----------
function discRank(t) { return t.disc ? discs.indexOf(t.disc.split('/')[0]) + 1 : 0; }
function sorted() {
  const out = tracks.slice();
  out.sort((a, b) => {
    // discs (CD1, CD2...) never mix: everything on one disc comes before the next
    const d = discRank(a) - discRank(b);
    if (d) return d;
    let c = 0;
    if (sortKey === 'artist') {
      if (!a.artist !== !b.artist) return a.artist ? -1 : 1;
      c = collator.compare(a.artist, b.artist) * sortDir;
      return c || collator.compare(a.title || a.name, b.title || b.name) || a.num - b.num;
    }
    if (sortKey === 'title') c = collator.compare(a.title || a.name, b.title || b.name);
    else if (sortKey === 'dur') c = (a.duration || 0) - (b.duration || 0);
    else c = a.num - b.num;
    return c * sortDir || a.num - b.num;
  });
  return out;
}
function visible() {
  const all = sorted();
  if (filter === 'todo') return all.filter((t) => statusOf(t) === 'todo' || t === current);
  if (filter === 'del') return all.filter((t) => statusOf(t) === 'del' || t === current);
  return all;
}
function makeRow(t) {
  const wrap = document.createElement('div');
  wrap.className = 'swipe';
  wrap.innerHTML = '<div class="under l">✕ Delete</div><div class="under r">✓ Keep</div><div class="row"><div class="cb"></div><div class="tt"><b></b><span></span></div><em class="brk hidden"></em><div class="du"></div></div>';
  const row = wrap.querySelector('.row');
  row.querySelector('.cb').addEventListener('click', (e) => {
    e.stopPropagation();
    setStatus(t, statusOf(t) === 'del' ? 'keep' : 'del');
  });
  row.addEventListener('click', () => { if (!row._swiped) select(t); });
  attachSwipe(wrap, row, t);
  t.el = wrap;
  updateRow(t);
  return wrap;
}
function attachSwipe(wrap, row, t) {
  let x0 = 0, y0 = 0, dx = 0, active = false, horiz = null;
  row.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; dx = 0; active = true; horiz = null; row._swiped = false; }, { passive: true });
  row.addEventListener('touchmove', (e) => {
    if (!active) return;
    const mx = e.touches[0].clientX - x0, my = e.touches[0].clientY - y0;
    if (horiz === null && (Math.abs(mx) > 10 || Math.abs(my) > 10)) horiz = Math.abs(mx) > Math.abs(my);
    if (!horiz) return;
    dx = mx;
    row.classList.add('dragging');
    row.style.transform = `translateX(${dx}px)`;
    wrap.querySelector('.under.l').style.opacity = dx < 0 ? 1 : 0;
    wrap.querySelector('.under.r').style.opacity = dx > 0 ? 1 : 0;
  }, { passive: true });
  const end = () => {
    if (!active) return; active = false;
    row.classList.remove('dragging');
    row.style.transform = '';
    if (horiz && Math.abs(dx) > 90) {
      row._swiped = true;
      setStatus(t, dx < 0 ? 'del' : 'keep');
      if (navigator.vibrate) navigator.vibrate(15);
      setTimeout(() => { row._swiped = false; }, 300);
    }
  };
  row.addEventListener('touchend', end);
  row.addEventListener('touchcancel', end);
}
function updateRow(t) {
  if (!t.el) return;
  const row = t.el.querySelector('.row');
  const st = statusOf(t);
  row.classList.toggle('keep', st === 'keep');
  row.classList.toggle('del', st === 'del');
  row.classList.toggle('cur', t === current);
  row.querySelector('b').textContent = t.title || t.name;
  row.querySelector('.tt span').textContent = t.artist || t.name;
  row.querySelector('.du').textContent = t.bad ? "can't play" : t.duration ? fmt(t.duration) : '';
  row.classList.toggle('bad', !!t.bad);
  const nb = t.breaks ?? (typeof knownBreaks === 'function' ? knownBreaks(t) : 0), bk = row.querySelector('.brk');
  bk.textContent = 'BRK ' + nb; bk.classList.toggle('hidden', !nb);
}
function renderList() {
  const list = $('list');
  list.innerHTML = '';
  const vis = visible();
  const frag = document.createDocumentFragment();
  let lastDisc = null;
  const showDiscs = discs.length > 0;
  for (const t of vis) {
    if (showDiscs) {
      const d = t.disc ? t.disc.split('/')[0] : '';
      if (d !== lastDisc) {
        const h = document.createElement('div'); h.className = 'disc';
        h.textContent = d || 'MAIN FOLDER';
        frag.appendChild(h); lastDisc = d;
      }
    }
    frag.appendChild(t.el || makeRow(t));
  }
  list.appendChild(frag);
  tracks.forEach(updateRow);
  updateStats();
}
let resortTimer = 0;
function resortSoon() {
  if (sortKey === 'num') return;
  clearTimeout(resortTimer);
  resortTimer = setTimeout(() => { renderList(); scrollToCurrent(); }, 500);
}
function scrollToCurrent() { if (current && current.el && current.el.isConnected) current.el.scrollIntoView({ block: 'nearest' }); }
function syncHeadButtons() {
  document.querySelectorAll('.lh [data-sort]').forEach((b) => {
    const on = b.dataset.sort === sortKey;
    b.classList.toggle('on', on);
    b.textContent = b.dataset.sort === 'num' ? '#' : b.dataset.sort.replace('dur', 'time').toUpperCase();
    if (on && b.dataset.sort !== 'num') b.textContent += sortDir === 1 ? ' ▲' : ' ▼';
  });
  document.querySelectorAll('.lh [data-f]').forEach((b) => b.classList.toggle('on', b.dataset.f === filter));
}
document.querySelector('.lh').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.sort) {
    const k = b.dataset.sort;
    if (k === sortKey && k !== 'num') sortDir = -sortDir; else { sortKey = k; sortDir = 1; }
  } else if (b.dataset.f) filter = b.dataset.f;
  syncHeadButtons(); renderList(); scrollToCurrent();
});

// ---------- Counts ----------
function binPaths() { return Object.keys(marks).filter((p) => marks[p] === 'del'); }
function updateStats() {
  if (folder) {
    const n = tracks.length;
    const reviewed = tracks.filter((t) => statusOf(t) !== 'todo').length;
    const del = tracks.filter((t) => statusOf(t) === 'del').length;
    if (n) { folderStats[folder.path] = { total: n, reviewed, del }; store.set('folderStats', folderStats); }
    const idx = folders.findIndex((f) => f.path === folder.path) + 1;
    $('folderInfo').textContent = `Folder ${idx} of ${folders.length} · ${n} tracks · ${n - reviewed} to go`;
  }
  updateBinCounts();
}
function updateBinCounts() {
  const n = binPaths().length;
  $('binPill').textContent = 'Bin ' + n; $('binPill2').textContent = 'Bin ' + n;
  for (const id of ['trashBtn', 'binTrashBtn']) { $(id).textContent = `Move ${n} to bin`; $(id).disabled = n === 0; }
}

// ---------- Playback ----------
async function select(t) {
  if (!t) return;
  cancelCountdown();
  stopSkim(true);
  const prev = current; current = t;
  if (prev) updateRow(prev);
  updateRow(t); scrollToCurrent(); updateNow();
  const token = ++loadToken;
  peaks = null; peakDur = 0; curBuf = null; $('waveMsg').textContent = 'Loading…';
  if (typeof clearBreaksNow === 'function') clearBreaksNow();
  drawWave();
  let buf;
  try {
    const res = await fetch(fileUrl(t.path));
    if (!res.ok) throw new Error(res.status);
    buf = await res.arrayBuffer();
  } catch { if (token === loadToken) { $('waveMsg').textContent = 'Could not open this file'; markBad(t); } return; }
  if (token !== loadToken) return;
  if (blobUrl) URL.revokeObjectURL(blobUrl);
  blobUrl = URL.createObjectURL(new Blob([buf]));
  audio.src = blobUrl; audio.currentTime = 0;
  audio.play().catch(() => {});
  try {
    audioCtx = audioCtx || new AudioContext({ sampleRate: 44100 });
    const decoded = await audioCtx.decodeAudioData(buf.slice(0));
    if (token !== loadToken) return;
    peaks = computePeaks(decoded, 1600); peakDur = decoded.duration; curBuf = decoded;
    if (!t.duration) { t.duration = decoded.duration; updateRow(t); }
    $('waveMsg').textContent = '';
    if (typeof scanBreaks === 'function') scanBreaks(t, decoded);
  } catch { if (token === loadToken) $('waveMsg').textContent = 'No waveform for this file'; }
  drawWave();
}
function computePeaks(buf, n) {
  const chans = []; for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
  const len = buf.length, out = new Float32Array(n), per = len / n;
  for (let b = 0; b < n; b++) {
    const s = Math.floor(b * per), e = Math.min(len, Math.floor((b + 1) * per));
    let mx = 0;
    for (const ch of chans) for (let i = s; i < e; i += 4) { const v = ch[i] < 0 ? -ch[i] : ch[i]; if (v > mx) mx = v; }
    out[b] = mx;
  }
  let max = 0; for (const v of out) if (v > max) max = v;
  if (max > 0) for (let i = 0; i < n; i++) out[i] /= max;
  return out;
}
function stopAudio() {
  loadToken++;
  audio.pause(); audio.removeAttribute('src'); audio.load();
  if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; }
  peaks = null; peakDur = 0; curBuf = null;
  if (typeof clearBreaksNow === 'function') clearBreaksNow();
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
const seekBy = (s) => current && seekTo(audio.currentTime + s);
document.querySelectorAll('[data-skip]').forEach((b) => b.addEventListener('click', () => {
  const s = Number(b.dataset.skip);
  lastSkip = Math.abs(s); updateSkimBadge();
  seekBy(s);
}));
$('startBtn').onclick = () => { stopSkim(); seekTo(0); };
$('playBtn').onclick = () => { if (!current) return; if (audio.paused) audio.play().catch(() => {}); else audio.pause(); };
let keepOffTimer = 0;
const ICON = {"play": "<svg viewBox=\"0 0 24 24\" width=\"26\" height=\"26\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M7 4.5l13 7.5-13 7.5z\" fill=\"currentColor\"/></svg>", "pause": "<svg viewBox=\"0 0 24 24\" width=\"26\" height=\"26\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"6\" y=\"4.5\" width=\"4\" height=\"15\" rx=\"1\" fill=\"currentColor\" stroke=\"none\"/><rect x=\"14\" y=\"4.5\" width=\"4\" height=\"15\" rx=\"1\" fill=\"currentColor\" stroke=\"none\"/></svg>", "skim": "<svg viewBox=\"0 0 25 24\" width=\"26\" height=\"26\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M2 8l5 4-5 4z\" fill=\"currentColor\"/><path d=\"M10 8l5 4-5 4z\" fill=\"currentColor\"/><path d=\"M18 8l5 4-5 4z\" fill=\"currentColor\"/><path d=\"M7.5 19.5h1M15.5 19.5h1\" stroke-width=\"2.5\"/></svg>"};
audio.addEventListener('play', () => { $('playBtn').innerHTML = ICON.pause; $('playBtn').setAttribute('aria-label', 'Pause'); clearTimeout(keepOffTimer); Lib.keepAlive({ on: true, text: current ? (current.title || current.name) : 'Reviewing' }).catch(() => {}); sendMediaState(); loop(); });
audio.addEventListener('pause', () => {
  $('playBtn').innerHTML = ICON.play; $('playBtn').setAttribute('aria-label', 'Play');
  clearTimeout(keepOffTimer);
  // stay alive a while when paused, so a headphone tap can start it again with the screen off
  keepOffTimer = setTimeout(() => { if (audio.paused) Lib.keepAlive({ on: false }).catch(() => {}); }, 10 * 60 * 1000);
  sendMediaState();
  drawWave(); updateTime();
});
audio.addEventListener('seeked', () => { drawWave(); updateTime(); });
audio.addEventListener('loadedmetadata', () => { if (current && !current.duration) { current.duration = audio.duration; updateRow(current); } updateTime(); });
let raf = 0;
function loop() { cancelAnimationFrame(raf); const f = () => { drawWave(); updateTime(); if (!audio.paused) raf = requestAnimationFrame(f); }; raf = requestAnimationFrame(f); }

// ---------- Skim ----------
function closeSeg() { const a = skim.segStart, b = audio.currentTime; if (b > a) skim.segs.push([a, b]); }
function startSkim() {
  if (!current || !isFinite(audio.duration)) return;
  skim.on = true; skim.segs = []; skim.segStart = audio.currentTime;
  if (audio.paused) audio.play().catch(() => {});
  updateSkimBadge(); drawWave();
}
function stopSkim(clear = false) {
  if (skim.on) closeSeg();
  skim.on = false; if (clear) skim.segs = [];
  updateSkimBadge(); drawWave();
}
setInterval(() => {
  if (!skim.on || audio.paused || !isFinite(audio.duration)) return;
  const now = audio.currentTime;
  if (now - skim.segStart < SKIM_PLAY) return;
  const next = now + lastSkip;
  if (next >= audio.duration - 0.25) { stopSkim(); toast('Skim reached the end of the track'); return; }
  closeSeg(); audio.currentTime = next; skim.segStart = next;
}, 40);
function updateSkimBadge() {
  $('skimBadge').classList.toggle('hidden', !skim.on);
  $('skimBadge').textContent = `SKIM ${lastSkip}s`;
  $('skimBtn').classList.toggle('on', skim.on);
  $('skimBtn').innerHTML = ICON.skim + (skim.on ? `<b>${lastSkip}s</b>` : '');
}
$('skimBtn').onclick = () => (skim.on ? stopSkim() : startSkim());

// ---------- Files that won't play: mark them and move on ----------
function markBad(t) {
  if (!t || t.bad) return;
  t.bad = true; updateRow(t);
  if (t !== current) return;
  toast(`Can't play ${t.title || t.name}, skipping it`, 2500);
  const vis = sorted(), i = vis.indexOf(t);
  const next = vis.slice(i + 1).find((x) => !x.bad && statusOf(x) === 'todo') || vis.find((x) => !x.bad && statusOf(x) === 'todo');
  if (next) { select(next); return; }
  goNextFolder();  // nothing playable left here
}
audio.addEventListener('error', () => { if (current && audio.getAttribute('src')) markBad(current); });

// ---------- Marking ----------
function setStatus(t, status) {
  const prev = statusOf(t);
  if (prev === status) return;
  undoStack.push({ t, prev }); if (undoStack.length > 300) undoStack.shift();
  applyStatus(t, status);
}
function applyStatus(t, status) {
  if (status === 'todo') delete marks[t.path]; else marks[t.path] = status;
  if (status === 'del') binInfo[t.path] = { title: t.title || t.name, artist: t.artist, folder: folder ? folder.name : '' };
  else delete binInfo[t.path];
  saveMarks();
  updateRow(t); updateStats();
  if (t === current) updateNow();
  if (filter !== 'all') renderList();
}
function neighbour(dir) {
  const vis = sorted();
  const i = current ? vis.indexOf(current) : -1;
  const j = i + dir;
  return j >= 0 && j < vis.length ? vis[j] : null;
}
function markAndNext(status) {
  if (!current) return;
  setStatus(current, status);
  const next = neighbour(1);
  if (next) { select(next); return; }
  // Hardy: marking the last track always moves on; skipped tracks stay unreviewed (folder shows ◐)
  stopSkim();
  goNextFolder();
}
$('keepBtn').onclick = () => markAndNext('keep');

// ---------- Headphone buttons (swipe forward = Keep, back = Delete, tap = play/pause) ----------
function sendMediaState() {
  const t = current;
  Lib.mediaState({ playing: !audio.paused, title: t ? (t.title || t.name) : 'MP3 Review', artist: t ? (t.artist || '') : '' }).catch(() => {});
}
function beep(n) {
  // one high beep = keep, two low beeps = delete; mixed over the music so you know which one landed
  try {
    audioCtx = audioCtx || new AudioContext({ sampleRate: 44100 });
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const f = n === 1 ? 1320 : 520, t0 = audioCtx.currentTime + 0.02;
    for (let i = 0; i < n; i++) {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain(), a = t0 + i * 0.16;
      o.frequency.value = f; o.type = 'sine';
      g.gain.setValueAtTime(0, a); g.gain.linearRampToValueAtTime(0.3, a + 0.005);
      g.gain.setValueAtTime(0.3, a + 0.08); g.gain.linearRampToValueAtTime(0, a + 0.1);
      o.connect(g); g.connect(audioCtx.destination); o.start(a); o.stop(a + 0.12);
    }
  } catch {}
}
function onMediaButton(action) {
  const extractOpen = !$('extractScreen').classList.contains('hidden');
  if (action === 'next' || action === 'previous') {
    if (extractOpen || !current || $('reviewScreen').classList.contains('hidden')) return;
    const keep = action === 'next';
    beep(keep ? 1 : 2);
    markAndNext(keep ? 'keep' : 'del');
    return;
  }
  if (extractOpen) { $('xPlay').click(); return; }
  if (!current) return;
  if (action === 'play') audio.play().catch(() => {});
  else if (action === 'pause') audio.pause();
  else if (audio.paused) audio.play().catch(() => {}); else audio.pause();
}
try { Lib.addListener('mediaButton', (e) => onMediaButton(e.action)); } catch {}
$('delBtn').onclick = () => markAndNext('del');
$('undoBtn').onclick = () => {
  const u = undoStack.pop();
  if (!u) { toast('Nothing to undo'); return; }
  applyStatus(u.t, u.prev);
  toast('Undid: ' + (u.t.title || u.t.name));
  if (u.t !== current) select(u.t);
};

// ---------- Next folder ----------
// Straight on to the next folder A to Z (Hardy: no countdown). Empty or unplayable folders are skipped.
let skipped = [];
function goNextFolder() {
  const i = folders.findIndex((f) => f.path === (folder && folder.path));
  const next = folders[i + 1];
  if (!next) { stopSkim(); audio.pause(); toast(skipped.length ? 'That was the last folder (the ones after it were empty).' : 'That was the last folder.', 4000); skipped = []; return; }
  openFolder(next, true);
}
const scheduleNextFolder = goNextFolder;
// Empty folder opened by hand: offer a button to the next folder that has music (looks ahead to name it).
async function hasMusic(f) {
  try {
    const r = await Lib.scanFolder({ path: f.path });
    return r.files.some((x) => (!f.loose || !x.disc) && !EXTRACT_RE.test(x.name));
  } catch { return false; }
}
async function showSkipEmpty(f) {
  const box = document.createElement('div'); box.className = 'skipEmpty';
  const btn = document.createElement('button'); btn.className = 'skipBtn'; btn.textContent = 'Skip to next folder ▸'; btn.disabled = true;
  const note = document.createElement('div'); note.className = 'skipNote'; note.textContent = 'Looking for the next folder with music…';
  box.append(btn, note); $('list').appendChild(box);
  const i = folders.findIndex((x) => x.path === f.path);
  let target = null, passed = 0;
  for (let j = i + 1; j < folders.length; j++) {
    if (folder !== f) return;                      // moved on meanwhile
    if (await hasMusic(folders[j])) { target = folders[j]; break; }
    passed++;
  }
  if (folder !== f) return;
  if (!target) { btn.remove(); note.textContent = 'No folders with music after this one.'; return; }
  btn.disabled = false;
  btn.innerHTML = '';
  btn.append('Skip to next folder ▸ ', Object.assign(document.createElement('b'), { textContent: target.name }));
  note.textContent = passed ? `Passes over ${passed} more empty folder${passed === 1 ? '' : 's'}.` : '';
  btn.onclick = () => openFolder(target);
}
function cancelCountdown() {
  if (countdown) { clearInterval(countdown); countdown = null; $('toast').classList.add('hidden'); }
}
$('toastBtn').onclick = () => { cancelCountdown(); toast('Stopped. Tap Folders to pick the next one.'); };

// ---------- Now playing ----------
function updateNow() {
  const t = current;
  sendMediaState();
  if (!t) { $('nowTitle').innerHTML = '&nbsp;'; $('nowArtist').innerHTML = '&nbsp;'; $('nowFile').innerHTML = '&nbsp;'; return; }
  $('nowTitle').textContent = t.title || t.name;
  $('nowArtist').textContent = t.artist || '(no artist tag)';
  $('nowFile').textContent = (t.disc ? t.disc + '/' : '') + t.name + (t.bitrate ? ` · ${Math.round(t.bitrate / 1000)} kbps` : '');
  const st = statusOf(t), b = $('nowStatus');
  b.className = 'b ' + (st === 'keep' ? 'k' : st === 'del' ? 'x' : 'u');
  b.textContent = st === 'keep' ? 'KEEP' : st === 'del' ? 'QUEUED FOR BIN' : 'UNREVIEWED';
  updateTime();
}
function updateTime() {
  $('tNow').textContent = fmt(audio.currentTime);
  $('tDur').textContent = fmt(isFinite(audio.duration) ? audio.duration : current ? current.duration : 0);
}

// ---------- Waveform ----------
function drawWave() {
  const dpr = window.devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w) return;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
  const c = c2d; c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, w, h);
  const dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : peakDur;
  const top = 4, bottom = h - 8, mid = (top + bottom) / 2, half = (bottom - top) / 2;
  if (dur > 0) {
    for (let s = 60; s < dur; s += 60) { const x = Math.round((s / dur) * w) + 0.5; c.strokeStyle = '#262a35'; c.beginPath(); c.moveTo(x, top); c.lineTo(x, bottom); c.stroke(); }
  }
  const playX = dur > 0 ? (audio.currentTime / dur) * w : 0;
  const brks = dur > 0 && typeof currentBreaks === 'function' ? currentBreaks() : [];
  for (const b of brks) {
    const x0 = (b.start / dur) * w, bw = Math.max(3, ((b.end - b.start) / dur) * w);
    c.fillStyle = 'rgba(181,140,255,.16)'; c.fillRect(x0, 0, bw, h);
  }
  if (peaks) {
    const n = peaks.length;
    for (let x = 0; x < w; x++) {
      const a = Math.floor((x / w) * n), b = Math.max(a + 1, Math.floor(((x + 1) / w) * n));
      let mx = 0; for (let i = a; i < b && i < n; i++) if (peaks[i] > mx) mx = peaks[i];
      const hh = Math.max(1, mx * half);
      const inBrk = brks.length && brks.some((b) => x >= (b.start / dur) * w && x <= (b.end / dur) * w);
      c.fillStyle = inBrk ? (x < playX ? '#c9a8ff' : '#7d62b3') : x < playX ? '#5fb3ff' : '#3b4a5e';
      c.fillRect(x, mid - hh, 1, hh * 2);
    }
  }
  if (dur > 0 && (skim.segs.length || skim.on)) {
    c.fillStyle = '#f0b429';
    const segs = skim.on ? skim.segs.concat([[skim.segStart, audio.currentTime]]) : skim.segs;
    for (const [a, b] of segs) { const x0 = (a / dur) * w; c.fillRect(x0, bottom + 2, Math.max(2, (b / dur) * w - x0), 4); }
  }
  // break tabs on top: tap one to open Extract with that break looped
  for (const b of brks) {
    const x0 = (b.start / dur) * w, bw = Math.max(3, ((b.end - b.start) / dur) * w);
    const tw = Math.max(bw, 40), tx = Math.min(w - tw, x0 + bw / 2 - tw / 2);
    c.fillStyle = '#b58cff'; c.fillRect(tx, 0, tw, BRK_TAB);
    c.fillStyle = '#14101f'; c.font = '600 12px system-ui, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText('BRK ▸', tx + tw / 2, BRK_TAB / 2 + 1);
    b._tab = [tx / w, (tx + tw) / w];
  }
  if (current && dur > 0) { c.fillStyle = '#fff'; c.fillRect(Math.round(playX), 0, 2, h); }
}
const BRK_TAB = 20;
canvas.addEventListener('click', (e) => {
  if (!current || !isFinite(audio.duration)) return;
  const r = canvas.getBoundingClientRect(), fx = (e.clientX - r.left) / r.width;
  // a tap on a break's tab (top 40% of the waveform) opens Extract with that break looped
  if (e.clientY - r.top < Math.max(BRK_TAB + 8, r.height * 0.4) && typeof currentBreaks === 'function') {
    const b = currentBreaks().find((x) => x._tab && fx >= x._tab[0] - 0.01 && fx <= x._tab[1] + 0.01);
    if (b) { openExtract({ start: b.start, end: b.end }); return; }
  }
  seekTo(fx * audio.duration);
});
window.addEventListener('resize', drawWave);

// ---------- Bin ----------
function openBin() {
  const list = $('binList'); list.innerHTML = '';
  const paths = binPaths().sort((a, b) => collator.compare(a, b));
  if (!paths.length) list.innerHTML = '<div class="empty">Nothing queued.</div>';
  for (const p of paths) {
    const info = binInfo[p] || { title: p.split('/').pop(), artist: '', folder: '' };
    const row = document.createElement('div');
    row.className = 'row del';
    row.innerHTML = '<div class="cb"></div><div class="tt"><b></b><span></span></div>';
    row.querySelector('b').textContent = info.title;
    row.querySelector('span').textContent = [info.artist, info.folder].filter(Boolean).join(' · ');
    row.onclick = () => {
      const on = marks[p] === 'del';
      if (on) { marks[p] = 'keep'; } else { marks[p] = 'del'; }
      row.classList.toggle('del', !on);
      saveMarks();
      const t = tracks.find((x) => x.path === p); if (t) { updateRow(t); if (t === current) updateNow(); }
      updateStats();
    };
    list.appendChild(row);
  }
  updateBinCounts();
  $('binSheet').classList.remove('hidden');
}
$('binPill').onclick = openBin;
$('binPill2').onclick = openBin;
$('binClose').onclick = () => { $('binSheet').classList.add('hidden'); if (!$('folderScreen').classList.contains('hidden')) renderFolders(); };
async function moveToBin() {
  const paths = binPaths();
  if (!paths.length) return;
  if (current && marks[current.path] === 'del') { stopSkim(true); stopAudio(); }
  let r;
  try { r = await Lib.trash({ paths }); }
  catch (e) { toast('Could not move files: ' + (e.message || e), 8000); return; }
  if (r.confirmed === false) { toast('Cancelled. Nothing was moved.'); return; }
  const gone = new Set(r.done);
  // files that were already missing count as gone too
  for (const p of paths) if (!gone.has(p)) { try { const ex = await Lib.exists({ path: p }); if (!ex.exists) gone.add(p); } catch {} }
  for (const p of gone) { delete marks[p]; delete binInfo[p]; }
  saveMarks();
  // fix folder counts
  for (const f of Object.keys(folderStats)) {
    const s = folderStats[f];
    const removed = [...gone].filter((p) => p.startsWith(f + '/')).length;
    if (removed && f !== (folder && folder.path)) { s.total -= removed; s.reviewed -= removed; s.del = Math.max(0, s.del - removed); }
  }
  store.set('folderStats', folderStats);
  if (folder) {
    tracks = tracks.filter((t) => !gone.has(t.path));
    if (current && gone.has(current.path)) current = null;
    renderList(); updateNow();
    if (!current && tracks.length) { const t = tracks.find((x) => statusOf(x) === 'todo'); if (t) select(t); }
  }
  $('binSheet').classList.contains('hidden') || openBin();
  if (!$('folderScreen').classList.contains('hidden')) renderFolders();
  const failed = r.failed ? r.failed.length : 0;
  toast(`Moved ${gone.size} file${gone.size === 1 ? '' : 's'} to the bin` + (failed ? `. ${failed} could not be moved.` : ''), 3500);
}
$('trashBtn').onclick = moveToBin;
$('binTrashBtn').onclick = moveToBin;

boot();
