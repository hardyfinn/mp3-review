const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  pathForFile: (f) => webUtils.getPathForFile(f),
  scan: (paths) => ipcRenderer.invoke('scan', paths),
  meta: (file) => ipcRenderer.invoke('meta', file),
  read: (file) => ipcRenderer.invoke('read', file),
  confirmTrash: (n) => ipcRenderer.invoke('confirm-trash', n),
  confirmClear: (n) => ipcRenderer.invoke('confirm-clear', n),
  trash: (files) => ipcRenderer.invoke('trash', files),
  reveal: (file) => ipcRenderer.invoke('reveal', file),
});
