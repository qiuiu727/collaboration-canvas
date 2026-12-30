const { app, BrowserWindow, dialog, safeStorage, session, shell } = require('electron');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { pathToFileURL } = require('node:url');
const { codexPluginUrl } = require('./codex-plugin-link.cjs');
const { closeOwnedServiceAfterWindows, protectOwnedWindowClose } = require('./window-close.cjs');

const appName = '协作画布';
const defaultPort = 47624;
const dataFolder = '数据';
let dataDirectory;
let window;
let ownedService;

function identifyPath(value) {
  if (typeof value !== 'string' || !value) return '';
  const absolute = path.resolve(value);
  try {
    return fs.realpathSync.native(absolute).toLowerCase();
  } catch {
    return absolute.toLowerCase();
  }
}

function isWorkspace(candidate) {
  if (!fs.existsSync(path.join(candidate, '项目简介.md'))) return false;
  return fs.existsSync(path.join(candidate, '启动协作画布.ps1'))
    || fs.existsSync(path.join(candidate, 'src', 'server.mjs'));
}

function findWorkspace(exeDirectory) {
  if (!app.isPackaged) return path.resolve(__dirname, '..', '..');
  if (isWorkspace(exeDirectory)) return exeDirectory;
  const delivery = path.basename(exeDirectory) === '运行版' ? path.dirname(exeDirectory) : exeDirectory;
  if (path.basename(delivery) === '交付') {
    const parent = path.dirname(delivery);
    if (isWorkspace(parent) || (delivery === exeDirectory && fs.existsSync(path.join(parent, dataFolder, 'projects')))) {
      return parent;
    }
  }
  return null;
}

function localJson(port, route, headers) {
  return new Promise(resolve => {
    const request = http.get({ host: '127.0.0.1', port, path: route, headers, timeout: 700 }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        resolve(null);
        return;
      }
      const chunks = [];
      let length = 0;
      response.on('data', chunk => {
        length += chunk.length;
        if (length > 8 * 1024 * 1024) request.destroy();
        else chunks.push(chunk);
      });
      response.on('error', () => resolve(null));
      response.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          resolve(null);
        }
      });
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(null));
  });
}

async function matchesLegacyStore(port, root, health) {
  if (!root || identifyPath(health.directory) !== identifyPath(root)) return false;
  if (identifyPath(dataDirectory) !== identifyPath(path.join(root, dataFolder))) return false;
  let files;
  try {
    files = fs.readdirSync(path.join(dataDirectory, 'projects'), { withFileTypes: true });
  } catch {
    return false;
  }
  const knownIds = files.filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(entry => path.basename(entry.name, '.json')).sort();
  if (!knownIds.length) return false;
  const remote = await localJson(port, '/api/projects', { 'X-Canvas-Client': '1' });
  return Array.isArray(remote) && JSON.stringify(knownIds) === JSON.stringify(remote.map(project => project.id).sort());
}

function knownServicePort() {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDirectory, '.canvas-service.json'), 'utf8')).port;
  } catch {
    return null;
  }
}

async function findWebServices(port, root) {
  const matches = [];
  for (const candidate of new Set([knownServicePort(), port, root && defaultPort])) {
    if (!Number.isInteger(candidate) || candidate < 1024 || candidate > 65535) continue;
    const health = await localJson(candidate, '/api/health');
    if (health?.app !== 'collaboration-canvas' || health.desktop === true) continue;
    const verified = health.dataDirectory
      ? identifyPath(health.dataDirectory) === identifyPath(dataDirectory)
      : await matchesLegacyStore(candidate, root, health);
    if (verified) matches.push({
      port: candidate,
      origin: 'http://127.0.0.1:' + candidate,
      supported: health.realRunsOnly === true,
    });
  }
  return matches;
}

async function assertLegacyIdle(services) {
  const headers = { 'X-Canvas-Client': '1' };
  const unverifiable = () => new Error('无法确认旧版协作状态，请检查旧版窗口。');
  for (const { port } of services) {
    const health = await localJson(port, '/api/health');
    if (health?.app !== 'collaboration-canvas' || health.desktop === true || health.realRunsOnly === true) continue;
    const projects = await localJson(port, '/api/projects', headers);
    if (!Array.isArray(projects)) throw unverifiable();
    for (const project of projects) {
      const route = '/api/projects/' + encodeURIComponent(project.id) + '/runs';
      const runs = await localJson(port, route, headers);
      if (!Array.isArray(runs)) throw unverifiable();
      for (const active of runs.filter(run => ['running', 'paused'].includes(run.status))) {
        const run = await localJson(port, route + '/' + encodeURIComponent(active.id), headers);
        if (!run) throw unverifiable();
        if (['running', 'paused'].includes(run.status)) {
          throw Object.assign(new Error('旧版协作仍有运行中或暂停的任务。请在旧版结束该次运行后继续。'), { status: 409 });
        }
      }
    }
  }
}

function showWindow(origin, desktopToken) {
  // 复用旧版服务时使用标准窗口框架，避免窗口按钮遮住旧版页面。
  const useOverlay = process.platform === 'win32' && Boolean(desktopToken);
  window = new BrowserWindow({
    title: appName,
    width: 1600,
    height: 950,
    useContentSize: true,
    minWidth: 820,
    minHeight: 620,
    icon: path.join(__dirname, 'assets', 'canvas.ico'),
    backgroundColor: '#10141c',
    ...(useOverlay ? {
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#181b23', symbolColor: '#e6e9f3', height: 48 },
    } : {}),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
      ...(desktopToken && { preload: path.join(__dirname, 'preload.cjs') }),
    },
  });
  window.removeMenu();
  window.once('ready-to-show', () => window?.show());
  window.on('closed', () => { window = null; });
  const contents = window.webContents;
  if (desktopToken) protectOwnedWindowClose(window, origin);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-redirect', event => event.preventDefault());
  const browserSession = session.defaultSession;
  const allowedUrl = value => typeof value === 'string' && value.startsWith(origin + '/');
  const clipboardWrite = new Set(['clipboard-sanitized-write', 'clipboard-write']);
  browserSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !allowedUrl(details.url) }));
  if (desktopToken) {
    browserSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const requestHeaders = details.requestHeaders;
      if (details.webContentsId === contents.id && allowedUrl(details.url)) {
        requestHeaders['X-Canvas-Desktop'] = desktopToken;
      }
      callback({ requestHeaders });
    });
  }
  browserSession.setPermissionCheckHandler((requester, permission, requestingOrigin) => {
    return requester?.id === contents.id && requestingOrigin === origin && clipboardWrite.has(permission);
  });
  browserSession.setPermissionRequestHandler((requester, permission, callback, details) => {
    callback(requester.id === contents.id && allowedUrl(details.requestingUrl) && clipboardWrite.has(permission));
  });
  browserSession.on('will-download', event => event.preventDefault());
  return window.loadURL(origin + '/');
}

async function selectOpenPath(options) {
  const { canceled, filePaths } = window && !window.isDestroyed()
    ? await dialog.showOpenDialog(window, options)
    : await dialog.showOpenDialog(options);
  return canceled ? null : filePaths[0];
}

async function selectFolder() {
  return await selectOpenPath({ title: '选择项目目录', properties: ['openDirectory', 'dontAddToRecent'] }) || '';
}

function selectCodexExecutable() {
  return selectOpenPath({
    title: '选择 Codex 命令行程序 codex.exe',
    properties: ['openFile', 'dontAddToRecent'],
    filters: [{ name: 'Windows 可执行文件', extensions: ['exe'] }],
  });
}

async function showFolder(location) {
  const message = await shell.openPath(location);
  if (message) throw Object.assign(new Error('Windows 无法打开所选目录。'), { status: 409 });
}

async function openCodexPlugin(descriptor) {
  const url = await codexPluginUrl(dataDirectory, descriptor);
  try {
    await shell.openExternal(url);
  } catch {
    throw Object.assign(new Error('Windows 无法打开 Codex 插件页面，请在 Codex 中手动打开配对插件。'), { status: 409 });
  }
}

async function selectGoogleClient() {
  const selected = await selectOpenPath({
    title: '导入 Google 桌面应用的 OAuth 客户端配置',
    properties: ['openFile', 'dontAddToRecent'],
    filters: [{ name: 'OAuth 客户端 JSON', extensions: ['json'] }],
  });
  if (!selected) return null;
  const file = await fs.promises.open(selected, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw Object.assign(new Error('请选择桌面应用的 OAuth 配置文件。'), { status: 400 });
    const { size } = stat;
    if (size > 32768) throw Object.assign(new Error('OAuth 客户端配置超过 32 KiB。'), { status: 413 });
    const buffer = Buffer.alloc(size + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== size) throw Object.assign(new Error('配置在导入期间变化，请重试。'), { status: 409 });
    return buffer.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '');
  } finally {
    await file.close();
  }
}

function openGoogleAuthorization(value) {
  const url = new URL(value);
  if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth'
    || url.username || url.password || url.hash) {
    throw new Error('Google 授权地址无效。');
  }
  return shell.openExternal(url.href);
}

async function launch(options, legacyWorkspace) {
  app.setAccessibilitySupportEnabled(true);
  const requestedPort = options.port === undefined ? defaultPort : Number(options.port);
  if (!Number.isInteger(requestedPort) || (requestedPort !== 0 && (requestedPort < 1024 || requestedPort > 65535))) {
    throw new Error('启动端口无效。');
  }
  const existing = await findWebServices(requestedPort, legacyWorkspace);
  const legacy = existing.filter(service => !service.supported);
  await assertLegacyIdle(legacy);
  const reusable = existing.find(service => service.supported);
  if (reusable && legacy.length === 0) return showWindow(reusable.origin);
  const { startServer } = await import(pathToFileURL(path.join(__dirname, '..', 'server.mjs')).href);
  const desktopToken = randomBytes(32).toString('hex');
  const config = {
    port: legacy.some(service => service.port === requestedPort) ? 0 : requestedPort,
    dataDirectory,
    version: app.getVersion(),
    desktopToken,
    pickDirectory: selectFolder,
    pickCodexExecutable: selectCodexExecutable,
    openDirectory: showFolder,
    openCodexPlugin,
    googleDrive: {
      selectClient: selectGoogleClient,
      openBrowser: openGoogleAuthorization,
      crypto: {
        available: () => safeStorage.isAsyncEncryptionAvailable(),
        encrypt: value => safeStorage.encryptStringAsync(value),
        decrypt: async value => {
          const { result, isTemporarilyUnavailable } = await safeStorage.decryptStringAsync(value);
          if (isTemporarilyUnavailable) throw new Error('Windows 加密存储暂不可用。');
          return result;
        },
      },
    },
    preserveLegacyRuns: legacy.length > 0,
    beforeStartRun: legacy.length ? () => assertLegacyIdle(legacy) : undefined,
  };
  try {
    ownedService = await startServer(config);
  } catch (error) {
    if (error.status === 409 && !legacy.length) {
      const concurrentlyStarted = await findWebServices(requestedPort, legacyWorkspace);
      const compatible = concurrentlyStarted.find(service => service.supported);
      if (compatible && concurrentlyStarted.every(service => service.supported)) return showWindow(compatible.origin);
    }
    if (error.code !== 'EADDRINUSE' || options.port !== undefined) throw error;
    ownedService = await startServer({ ...config, port: 0 });
  }
  return showWindow(ownedService.origin, desktopToken);
}

function fail(error) {
  const reason = error.code === 'EACCES' || error.code === 'EPERM'
    ? '无法写入协作画布的数据目录。\n' + (dataDirectory || '') + '\n请把程序放在可写目录，或通过 --data-dir 指定位置。'
    : error.message;
  dialog.showErrorBox(appName + '启动失败', reason);
  app.quit();
}

function main() {
  const { values: options } = parseArgs({
    args: process.argv.slice(app.isPackaged ? 1 : 2),
    strict: false,
    options: { port: { type: 'string' }, 'data-dir': { type: 'string' } },
  });
  const explicitDirectory = options['data-dir'];
  if (explicitDirectory !== undefined && !path.isAbsolute(explicitDirectory)) throw new Error('--data-dir 需要 Windows 绝对路径。');
  const exeDirectory = path.dirname(app.getPath('exe'));
  const workspace = findWorkspace(exeDirectory);
  dataDirectory = path.resolve(explicitDirectory ?? (workspace ? path.join(workspace, dataFolder) : path.join(exeDirectory, '协作画布数据')));
  const explicitParent = path.dirname(dataDirectory);
  const legacyWorkspace = explicitDirectory
    ? (path.basename(dataDirectory) === dataFolder && isWorkspace(explicitParent) ? explicitParent : null)
    : workspace;
  const profileDirectory = path.join(dataDirectory, '桌面窗口');
  fs.mkdirSync(profileDirectory, { recursive: true });
  app.setName(appName);
  app.setPath('userData', profileDirectory);
  app.setAppUserModelId('Local.CollaborationCanvas');
  app.commandLine.appendSwitch('no-proxy-server');
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on('window-all-closed', () => app.quit());
  closeOwnedServiceAfterWindows(() => ownedService);
  app.whenReady().then(() => launch(options, legacyWorkspace)).catch(fail);
}

try {
  main();
} catch (error) {
  fail(error);
}
