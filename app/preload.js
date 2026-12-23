const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('app', {
  do: (name, data) => ipcRenderer.send('do', name, data),
  on: (name, handler) => ipcRenderer.on(name, (_, data) => handler(data)),
});
