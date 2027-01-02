const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('petBridge', {
  setIgnore: (ignore) => ipcRenderer.send('pet:ignore', Boolean(ignore)),
  drag: (x, y) => ipcRenderer.send('pet:drag', { x: Math.round(x), y: Math.round(y) }),
  interaction: (type, detail) => ipcRenderer.send('pet:interaction', { type, detail }),
  quit: () => ipcRenderer.send('pet:quit'),
  onCommand: (callback) => {
    const listener = (_event, command) => callback(command)
    ipcRenderer.on('pet:command', listener)
    return () => ipcRenderer.removeListener('pet:command', listener)
  },
})
