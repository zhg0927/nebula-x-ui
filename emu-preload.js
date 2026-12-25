const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('emuApi', {
  close: () => ipcRenderer.send('emu:close'),
  exitGame: () => ipcRenderer.send('emu:close'),
  syncBindings: (bindings) => ipcRenderer.send('emu:sync-bindings', bindings),
  onBindingsChanged: (cb) => ipcRenderer.on('emu:bindings-changed', (_, payload) => cb(payload))
});
