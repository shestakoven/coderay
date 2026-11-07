// The only door between the page and the app shell: the state of the update and the restart button, and the question before quitting.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('coderayDesktop', {
  update: {
    get: () => ipcRenderer.invoke('update:get'),
    onChange: (listener) => {
      const forward = (_event, state) => listener(state);
      ipcRenderer.on('update:state', forward);
      return () => ipcRenderer.removeListener('update:state', forward);
    },
    restart: () => ipcRenderer.invoke('update:restart'),
  },
  onQuitRequest: (handler) => {
    const forward = () => handler();
    ipcRenderer.on('quit:request', forward);
    return () => ipcRenderer.removeListener('quit:request', forward);
  },
  answerQuit: (titles) => ipcRenderer.send('quit:answer', titles),
  reportBusy: (titles) => ipcRenderer.send('quit:busy', titles),
});
