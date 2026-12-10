'use strict';
// Extract library: every saved extract lives in Music/ZZ Extracts (Hardy 2026-12-10).
// Uses globals from app.js: Lib, $, root, store, toast, fmt, fileUrl, folders, folder, tracks, openFolder,
// select, audio, current, collator, curBuf.

const XDIR_NAME = 'ZZ Extracts';
const xdir = () => root + '/' + XDIR_NAME;
let xrec = store.get('extracts', {});           // path -> { src, srcDir, artist, title, start, semi, savedAt }
const saveXrec = () => store.set('extracts', xrec);
const L = { files: [], filter: 'all', sort: 'new', open: null, playing: null, el: new Audio(), peaks: {}, raf: 0 };
L.el.loop = true;
L.el.addEventListener('pause', () => { L.playing = null; renderLib(); });

function noteExtract(path, info) { xrec[path] = info; saveXrec(); refreshLib(); }

async function refreshLib() {
  try {
    const r = await Lib.scanFolder({ path: xdir() });
    L.files = r.files.filter((f) => !f.disc && /\.wav$/i.test(f.name));
  } catch { L.files = []; }
  for (const id of ['libPill', 'libPill2']) $(id).textContent = '✂ ' + L.files.length;
  if (!$('libSheet').classList.contains('hidden')) renderLib();
}

// One-off: move extracts saved next to their tracks (before 1.4.0) into ZZ Extracts.
async function migrateExtracts() {
  if (!store.get('extractsMoved', false)) {
    try {
      const r = await Lib.findExtracts({ root, skip: XDIR_NAME });
      let n = 0;
      for (const f of r.files) {
        try {
          const m = await Lib.moveFile({ from: f.path, toDir: xdir() });
          xrec[m.path] = { ...(xrec[f.path] || {}), srcDir: f.dir, savedAt: f.modified };
          delete xrec[f.path]; n++;
        } catch {}
      }
      saveXrec(); store.set('extractsMoved', true);
      if (n) toast(`Moved ${n} earlier extract${n > 1 ? 's' : ''} into ${XDIR_NAME}`, 4000);
    } catch {}
  }
  refreshLib();
}

// ---------- Screen ----------
function openLib() {
  if (!audio.paused) audio.pause();
  $('libSheet').classList.remove('hidden');
  refreshLib().then(renderLib);
  renderLib();
}
function closeLib() { L.el.pause(); L.open = null; $('libSheet').classList.add('hidden'); }
$('libPill').onclick = openLib;
$('libPill2').onclick = openLib;
$('libClose').onclick = closeLib;
document.querySelectorAll('#libSeg button').forEach((b) => b.addEventListener('click', () => {
  L.filter = b.dataset.f;
  document.querySelectorAll('#libSeg button').forEach((x) => x.classList.toggle('s', x === b));
  renderLib();
}));
const SORTS = { new: 'newest first', old: 'oldest first', az: 'A to Z' };
$('libSort').onclick = () => { L.sort = L.sort === 'new' ? 'old' : L.sort === 'old' ? 'az' : 'new'; $('libSort').textContent = 'Sort: ' + SORTS[L.sort]; renderLib(); };

const savedAt = (f) => (xrec[f.path] && xrec[f.path].savedAt) || f.modified || 0;
const secsOf = (f) => Math.max(0, (f.size - 44) / (44100 * 4)); // 16-bit stereo; close enough for a label
function dayLabel(ms) {
  const d = new Date(ms), now = new Date();
  const k = (x) => x.getFullYear() + '-' + x.getMonth() + '-' + x.getDate();
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (k(d) === k(now)) return 'TODAY';
  if (k(d) === k(y)) return 'YESTERDAY';
  return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }).toUpperCase();
}
function inThisFolder(f) {
  if (!folder) return false;
  const r = xrec[f.path] || {}, p = folder.path + '/';
  return (r.src && r.src.startsWith(p)) || (r.srcDir && (r.srcDir === folder.path || r.srcDir.startsWith(p)));
}
function libRows() {
  let list = L.files.slice();
  if (L.filter === 'folder') list = list.filter(inThisFolder);
  if (L.sort === 'az') list.sort((a, b) => collator.compare(a.name, b.name));
  else list.sort((a, b) => (savedAt(b) - savedAt(a)) * (L.sort === 'new' ? 1 : -1));
  return list;
}

function renderLib() {
  const list = $('libList'); list.innerHTML = '';
  const rows = libRows();
  const total = L.files.reduce((s, f) => s + secsOf(f), 0);
  $('libSum').textContent = `${L.files.length} saved · ${fmt(total)} in total · in ${XDIR_NAME}`;
  if (!rows.length) {
    list.innerHTML = `<div class="empty">${L.filter === 'folder' ? 'No extracts from this folder yet.' : 'No extracts yet. Use ✂ on a track to make one.'}</div>`;
    return;
  }
  const frag = document.createDocumentFragment();
  let lastDay = null;
  for (const f of rows) {
    if (L.sort !== 'az') {
      const d = dayLabel(savedAt(f));
      if (d !== lastDay) { const g = document.createElement('div'); g.className = 'lgrp'; g.textContent = d; frag.appendChild(g); lastDay = d; }
    }
    const r = xrec[f.path] || {};
    const open = L.open === f.path, playing = L.playing === f.path;
    const row = document.createElement('div');
    row.className = 'lrow' + (open ? ' open' : '');
    const pitch = (f.name.match(/\) ([+−-][\d.]+st)/) || [])[1];
    const when = savedAt(f) ? new Date(savedAt(f)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    const from = r.srcDir ? r.srcDir.split('/').slice(-1)[0] : '';
    row.innerHTML = `<button class="lpb${playing ? ' on' : ''}">${playing ? '■' : '▶'}</button><div class="tt"><b></b><small></small></div><div class="du">${secsOf(f).toFixed(1)} s${pitch ? `<br><span class="ltag">${pitch}</span>` : ''}</div>`;
    row.querySelector('b').textContent = f.name.replace(/\.wav$/i, '');
    row.querySelector('small').textContent = [from, when].filter(Boolean).join(' · ');
    row.querySelector('.lpb').onclick = (e) => { e.stopPropagation(); togglePlay(f); };
    row.onclick = () => { L.open = open ? null : f.path; renderLib(); };
    frag.appendChild(row);
    if (open) {
      const wv = document.createElement('div'); wv.className = 'lwv';
      wv.innerHTML = '<canvas></canvas>';
      frag.appendChild(wv);
      const acts = document.createElement('div'); acts.className = 'lacts';
      acts.innerHTML = '<button data-a="rename">Rename</button><button data-a="goto">Go to track</button><button data-a="share">Share</button><button data-a="del" class="del">Delete</button>';
      acts.querySelector('[data-a=rename]').onclick = () => renameExtract(f);
      acts.querySelector('[data-a=goto]').onclick = () => gotoSource(f);
      acts.querySelector('[data-a=share]').onclick = () => Lib.share({ path: f.path }).catch((e) => toast(e.message || 'Could not share'));
      acts.querySelector('[data-a=del]').onclick = () => deleteExtract(f);
      frag.appendChild(acts);
      drawLibWave(f, wv.querySelector('canvas'));
    }
  }
  list.appendChild(frag);
}

// ---------- Play ----------
function togglePlay(f) {
  if (L.playing === f.path) { L.el.pause(); return; }
  if (!audio.paused) audio.pause();
  L.el.src = fileUrl(f.path); L.el.currentTime = 0;
  L.el.play().then(() => { L.playing = f.path; L.open = f.path; renderLib(); animLib(); }).catch(() => toast("Can't play this file"));
}
function animLib() {
  cancelAnimationFrame(L.raf);
  const step = () => {
    const cv = document.querySelector('.lwv canvas');
    if (cv && L.playing && L.playing === L.open) drawLibWave(L.files.find((x) => x.path === L.open), cv);
    if (L.playing) L.raf = requestAnimationFrame(step);
  };
  L.raf = requestAnimationFrame(step);
}
async function drawLibWave(f, cv) {
  if (!f) return;
  let pk = L.peaks[f.path];
  if (!pk) {
    L.peaks[f.path] = 'loading';
    try {
      const buf = await (await fetch(fileUrl(f.path))).arrayBuffer();
      const ac = audioCtx || (audioCtx = new AudioContext({ sampleRate: 44100 }));
      const d = await ac.decodeAudioData(buf);
      L.peaks[f.path] = computePeaks(d, 400);
    } catch { L.peaks[f.path] = null; return; }
    pk = L.peaks[f.path];
  }
  if (pk === 'loading' || !pk) return;
  const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  if (!w) return;
  cv.width = w * dpr; cv.height = h * dpr;
  const c = cv.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0);
  const pos = L.playing === f.path && L.el.duration ? L.el.currentTime / L.el.duration : -1;
  for (let x = 0; x < w; x++) {
    const v = pk[Math.floor((x / w) * pk.length)] || 0, a = Math.max(1, v * (h / 2 - 2));
    c.fillStyle = pos >= 0 && x / w <= pos ? '#5fb3ff' : '#3b4a5e';
    c.fillRect(x, h / 2 - a, 1, a * 2);
  }
  if (pos >= 0) { c.fillStyle = '#fff'; c.fillRect(Math.round(pos * w), 0, 2, h); }
}

// ---------- Actions ----------
function renameExtract(f) {
  const box = $('renameBox'), inp = $('renameIn');
  inp.value = f.name.replace(/\.wav$/i, '');
  box.classList.remove('hidden'); setTimeout(() => { inp.focus(); inp.select(); }, 50);
  $('renameCancel').onclick = () => box.classList.add('hidden');
  $('renameOk').onclick = async () => {
    const name = inp.value.trim(); if (!name) return;
    box.classList.add('hidden');
    try {
      if (L.playing === f.path) L.el.pause();
      const r = await Lib.renameFile({ path: f.path, name });
      if (xrec[f.path]) { xrec[r.path] = xrec[f.path]; delete xrec[f.path]; saveXrec(); }
      if (L.peaks[f.path]) { L.peaks[r.path] = L.peaks[f.path]; delete L.peaks[f.path]; }
      L.open = r.path;
      await refreshLib(); renderLib();
      toast('Renamed to ' + r.name);
    } catch (e) { toast('Could not rename: ' + (e.message || e), 4000); }
  };
}

async function deleteExtract(f) {
  if (L.playing === f.path) L.el.pause();
  try {
    const r = await Lib.trash({ paths: [f.path] });
    if (r.confirmed && r.done.includes(f.path)) {
      delete xrec[f.path]; saveXrec(); L.open = null;
      await refreshLib(); renderLib();
      toast('Moved to the phone\'s bin');
    }
  } catch (e) { toast('Could not delete: ' + (e.message || e), 4000); }
}

// Open the track the extract came from, at the extract's start.
async function gotoSource(f) {
  const r = xrec[f.path] || {};
  const stem = f.name.replace(/\.wav$/i, '');
  const m = stem.match(/^(.*) \((\d+)m(\d+)s–/);
  const start = r.start ?? (m ? Number(m[2]) * 60 + Number(m[3]) : 0);
  const dir = r.src ? r.src.slice(0, r.src.lastIndexOf('/')) : r.srcDir;
  const fo = dir && folders.find((x) => dir === x.path || dir.startsWith(x.path + '/'));
  if (!fo) { toast("Don't know which folder this came from"); return; }
  closeLib();
  if (!folder || folder.path !== fo.path) await openFolder(fo);
  const label = m ? m[1] : stem;
  const find = () => (r.src && tracks.find((x) => x.path === r.src)) ||
    tracks.find((x) => (x.title && (label === x.title || label.endsWith(' - ' + x.title))) || label === x.name.replace(/\.[^.]+$/, ''));
  let t = find();
  for (let i = 0; !t && i < 30; i++) { await new Promise((ok) => setTimeout(ok, 100)); t = find(); } // titles load a moment after the folder
  if (!t) { toast('Could not find the original track in ' + fo.name); return; }
  if (t !== current) await select(t);
  const seek = () => { audio.currentTime = Math.min(start, (audio.duration || start + 1) - 0.5); audio.play().catch(() => {}); };
  if (isFinite(audio.duration) && audio.duration > 0) seek(); else audio.addEventListener('loadedmetadata', seek, { once: true });
}
