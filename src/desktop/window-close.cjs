const { app, dialog, ipcMain } = require('electron');

function protectOwnedWindowClose(window, origin) {
  const contents = window.webContents;
  let phase = 'idle';
  let nextRequest = 0;
  let pendingRequest = null;
  let timer;

  window.on('close', event => {
    if (phase === 'waiting' || phase === 'confirming') event.preventDefault();
    else if (phase === 'idle') phase = 'checking';
  });

  contents.on('will-prevent-unload', event => {
    if (phase === 'discarding') {
      phase = 'checking';
      event.preventDefault();
      return;
    }
    if (phase !== 'checking') return;
    phase = 'waiting';
    pendingRequest = ++nextRequest;
    // 超时后允许再次尝试关闭，但迟到的旧回执不会打开对话框。
    timer = setTimeout(() => {
      pendingRequest = null;
      phase = 'idle';
    }, 9000);
    try {
      contents.send('canvas:close-requested', pendingRequest);
    } catch {
      clearTimeout(timer);
      pendingRequest = null;
      phase = 'idle';
    }
  });

  async function onResult(event, request, saved, ...extra) {
    const frame = event.senderFrame;
    if (event.sender !== contents || !frame || frame !== contents.mainFrame
        || !frame.url.startsWith(origin + '/') || typeof saved !== 'boolean' || extra.length
        || phase !== 'waiting' || request !== pendingRequest) return;
    clearTimeout(timer);
    pendingRequest = null;
    if (saved) {
      phase = 'idle';
      window.close();
      return;
    }
    phase = 'confirming';
    try {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        title: '协作画布',
        message: '画布仍有未保存的修改。',
        detail: '可以继续编辑并重试保存，也可以放弃这次未保存的修改。',
        buttons: ['继续编辑', '不保存并关闭'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (window.isDestroyed()) return;
      phase = response === 1 ? 'discarding' : 'idle';
      if (phase === 'discarding') window.close();
    } catch (error) {
      phase = 'idle';
      console.error('无法显示画布关闭提示。', error?.code || error?.name || 'Error');
    }
  }

  ipcMain.on('canvas:close-result', onResult);
  window.once('closed', () => {
    clearTimeout(timer);
    ipcMain.removeListener('canvas:close-result', onResult);
  });
}

function closeOwnedServiceAfterWindows(getService) {
  let closing = false;
  app.on('will-quit', event => {
    const service = getService();
    if (!service || closing) return;
    event.preventDefault();
    closing = true;
    Promise.resolve().then(() => service.close()).catch(console.error).finally(() => app.quit());
  });
}

module.exports = { closeOwnedServiceAfterWindows, protectOwnedWindowClose };
