const { contextBridge, ipcRenderer } = require('electron');

let registered = false;
contextBridge.exposeInMainWorld('canvasDesktop', {
  onCloseRequested(check) {
    if (registered || typeof check !== 'function') return;
    registered = true;
    ipcRenderer.on('canvas:close-requested', async (_event, request) => {
      if (!Number.isSafeInteger(request) || request < 1) return;
      let saved = false;
      try { saved = await check() === true; }
      catch { /* 保存状态无法确认时，请用户选择。 */ }
      ipcRenderer.send('canvas:close-result', request, saved);
    });
  },
});
