const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, realpath, rm, stat } = require('node:fs/promises');
const { createServer } = require('node:http');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function waitFor(check) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await delay(15);
  }
  assert.fail('等待独立窗口的关闭状态超时。');
}

async function nativeFixture(candidate, trigger) {
  const { app, BrowserWindow, dialog } = require('electron');
  const { closeOwnedServiceAfterWindows, protectOwnedWindowClose } = require('../src/desktop/window-close.cjs');
  const scratch = await realpath(candidate);
  assert.equal(path.dirname(scratch), await realpath(__dirname));
  assert.match(path.basename(scratch), /^\.electron-close-[a-z0-9]{6}$/iu);
  app.setName('协作画布退出隔离验收');
  app.setPath('userData', scratch);
  const timeline = [];
  const checks = [];
  const choices = [];
  let ownedCloseCount = 0;
  let complete = false;
  let releasedDataLock = false;
  let failed = false;
  const watchdog = setTimeout(() => {
    failed = true;
    console.error('独立关闭验收未在规定时间内退出。');
    app.exit(1);
  }, 20000);
  const server = createServer((request, response) => {
    if (request.url.startsWith('/close-check?')) {
      checks.push(saved => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(saved)));
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`
      <!doctype html>
      <meta charset="utf-8">
      <button>测试画布</button>
      <script>
        let dirty = true;
        let closeChecks = 0;
        window.addEventListener('beforeunload', event => {
          if (!dirty) return;
          event.preventDefault();
          event.returnValue = '';
        });
        window.canvasDesktop.onCloseRequested(async () => {
          const saved = await fetch('/close-check?attempt=' + ++closeChecks).then(response => response.json());
          if (saved) dirty = false;
          return saved;
        });
      </script>`);
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const { startServer } = await import('../src/server.mjs');
    const canvasOptions = { port: 0, dataDirectory: path.join(scratch, 'canvas-data') };
    const owned = await startServer(canvasOptions);
    await assert.rejects(startServer(canvasOptions), { status: 409 });
    dialog.showMessageBox = async (_parent, options) => {
      assert.equal(options.buttons[options.defaultId], '继续编辑');
      assert.equal(options.cancelId, options.defaultId);
      const choice = Promise.withResolvers();
      choices.push(choice);
      return choice.promise;
    };
    closeOwnedServiceAfterWindows(() => ({
      async close() {
        ownedCloseCount += 1;
        assert.equal(BrowserWindow.getAllWindows().length, 0);
        timeline.push('service');
        await owned.close();
        const reopened = await startServer(canvasOptions);
        await reopened.close();
        releasedDataLock = true;
        await new Promise(resolve => server.close(resolve));
      },
    }));
    app.on('window-all-closed', () => app.quit());
    app.once('quit', () => {
      clearTimeout(watchdog);
      if (failed) return;
      assert.ok(complete);
      assert.equal(ownedCloseCount, 1);
      assert.deepEqual(timeline, ['window', 'service']);
      assert.ok(releasedDataLock);
      console.log(JSON.stringify({ trigger, promptCount: choices.length, saveHandshakeCount: checks.length,
        closedWindowBeforeService: true, releasedDataLock }));
    });
    await app.whenReady();
    const window = new BrowserWindow({
      show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false,
        backgroundThrottling: false, preload: path.join(__dirname, '../src/desktop/preload.cjs') },
    });
    window.once('closed', () => timeline.push('window'));
    protectOwnedWindowClose(window, origin);
    await window.loadURL(origin + '/');
    await window.webContents.executeJavaScript("document.querySelector('button').click()", true);
    const exit = trigger === 'app.quit' ? () => app.quit() : () => window.close();
    exit();
    await waitFor(() => checks.length === 1);
    exit();
    assert.equal(ownedCloseCount, 0);
    assert.equal(checks.length, 1);
    assert.equal(choices.length, 0);
    if (trigger === 'timeout') {
      await delay(9200);
      exit();
      await waitFor(() => checks.length === 2);
      checks[0](false);
      await delay(60);
      assert.equal(choices.length, 0, '上一轮迟到的保存结果不应触发提示。');
      assert.equal(ownedCloseCount, 0);
      complete = true;
      checks[1](true);
      return;
    }
    checks[0](false);
    await waitFor(() => choices.length === 1);
    exit();
    assert.equal(ownedCloseCount, 0);
    assert.equal(checks.length, 1);
    choices[0].resolve({ response: 0 });
    await delay(30);
    assert.equal(window.isDestroyed(), false);
    assert.equal(ownedCloseCount, 0);
    exit();
    await waitFor(() => checks.length === 2);
    complete = true;
    checks[1](trigger === 'app.quit');
    if (trigger === 'window.close') {
      await waitFor(() => choices.length === 2);
      choices[1].resolve({ response: 1 });
    }
  } catch (error) {
    clearTimeout(watchdog);
    failed = true;
    console.error(error.message);
    server.closeAllConnections();
    app.exit(1);
  }
}

async function run(electron) {
  assert.ok(path.isAbsolute(electron) && (await stat(electron)).isFile(), '需要已有 Electron Windows 可执行文件。');
  for (const trigger of ['window.close', 'app.quit', 'timeout']) {
    const scratch = await mkdtemp(path.join(__dirname, '.electron-close-'));
    try {
      const child = spawn(electron, [__filename, '--inside-close-test', scratch, trigger], { windowsHide: true, stdio: 'inherit' });
      const [code] = await once(child, 'close');
      assert.equal(code, 0, '独立窗口关闭验收失败。');
    } finally {
      const verified = await realpath(scratch);
      assert.equal(path.dirname(verified), await realpath(__dirname));
      assert.match(path.basename(verified), /^\.electron-close-[a-z0-9]{6}$/iu);
      await rm(verified, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
}

if (process.versions.electron && process.argv[2] === '--inside-close-test') {
  void nativeFixture(process.argv[3], process.argv[4]);
} else if (!process.versions.electron) {
  run(process.argv[2]).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
