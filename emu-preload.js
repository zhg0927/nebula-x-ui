const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('emuApi', {
  close: () => ipcRenderer.send('emu:close'),
  exitGame: () => ipcRenderer.send('emu:close')
});
