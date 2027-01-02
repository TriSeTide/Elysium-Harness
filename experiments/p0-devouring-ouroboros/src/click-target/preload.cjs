const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('p0Target', {
  logClick: (payload) => ipcRenderer.send('target:click', payload),
})
