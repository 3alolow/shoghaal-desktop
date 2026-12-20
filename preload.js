// Bridge between the web pages and the desktop shell. Only these things are exposed.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  isDesktop: true,
  // overlay: let clicks reach the characters only while the mouse is over them
  setInteractive: (on) => ipcRenderer.send('overlay:interactive', !!on),
  // open a page of the app in the main window (e.g. '/rooms')
  open: (path) => ipcRenderer.send('app:open', String(path || '/')),
  // office or home: a one-way fingerprint of the local router (no address, no location) — or null
  netId: () => ipcRenderer.invoke('net:id'),
});
