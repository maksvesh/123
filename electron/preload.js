const { contextBridge, ipcRenderer } = require('electron');

// Небольшой мост к главному процессу: только обновление приложения
contextBridge.exposeInMainWorld('ranvikDesktop', {
  downloadUpdate: (url, build) => ipcRenderer.invoke('update:download', { url, build }),
  applyUpdate: () => ipcRenderer.invoke('update:apply'),
  onProgress: (cb) => {
    const listener = (_e, pct) => cb(pct);
    ipcRenderer.on('update:progress', listener);
    return () => ipcRenderer.removeListener('update:progress', listener);
  },
});
