const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const mm = require('music-metadata');
const { aiffToWav } = require('./aiff');

const AUDIO_EXT = new Set(['.mp3', '.wav', '.aif', '.aiff', '.flac', '.m4a', '.aac', '.ogg', '.opus']);

let win;

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 560,
    backgroundColor: '#15161a',
    title: 'MP3 Review',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, 'index.html'));
}

async function walk(p, out) {
  let st;
  try { st = await fsp.stat(p); } catch { return; }
  if (st.isDirectory()) {
    let entries;
    try { entries = await fsp.readdir(p, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      await walk(path.join(p, e.name), out);
    }
  } else if (st.isFile() && AUDIO_EXT.has(path.extname(p).toLowerCase())) {
    out.push({ path: p, size: st.size });
  }
}

ipcMain.handle('scan', async (_e, paths) => {
  const out = [];
  for (const p of paths) await walk(p, out);
  return out;
});

ipcMain.handle('meta', async (_e, file) => {
  try {
    const m = await mm.parseFile(file, { skipCovers: true, duration: false });
    return {
      artist: m.common.artist || m.common.albumartist || '',
      title: m.common.title || '',
      album: m.common.album || '',
      duration: m.format.duration || 0,
      bitrate: m.format.bitrate || 0,
    };
  } catch {
    return { artist: '', title: '', album: '', duration: 0, bitrate: 0 };
  }
});

ipcMain.handle('read', async (_e, file) => {
  const buf = await fsp.readFile(file);
  const ext = path.extname(file).toLowerCase();
  if (ext === '.aif' || ext === '.aiff') {
    const wav = aiffToWav(buf);
    return { data: wav, mime: 'audio/wav' };
  }
  const mime = {
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac',
    '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
  }[ext] || 'application/octet-stream';
  return { data: buf, mime };
});

ipcMain.handle('confirm-trash', async (_e, count) => {
  const r = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Move to Trash', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: `Move ${count} file${count === 1 ? '' : 's'} to the Trash?`,
    detail: 'You can put them back from the Trash in Finder.',
  });
  return r.response === 0;
});

ipcMain.handle('confirm-clear', async (_e, queued) => {
  const r = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['Clear list', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: 'Clear the list?',
    detail: `${queued} file${queued === 1 ? ' is' : 's are'} still queued for deletion. Nothing will be deleted.`,
  });
  return r.response === 0;
});

ipcMain.handle('trash', async (_e, files) => {
  const done = [];
  const failed = [];
  for (const f of files) {
    try { await shell.trashItem(f); done.push(f); }
    catch (err) { failed.push({ path: f, error: String(err.message || err) }); }
  }
  return { done, failed };
});

ipcMain.handle('reveal', (_e, file) => shell.showItemInFolder(file));

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
