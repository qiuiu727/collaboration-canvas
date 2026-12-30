import { createHash, randomUUID } from 'node:crypto';
import { linkSync, renameSync } from 'node:fs';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { antigravityLayout, directoryPaths, readPackageFile, sameNode, verifyPath } from '../bridge/test-workspace.mjs';
import { validateConfiguration } from './sidecars/canvas-wake/worker.mjs';

const bundles = '插件配置';
const bundlePattern = /^antigravity-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const configLimit = 2n * 1024n * 1024n;
const workerPath = new URL('./sidecars/canvas-wake/worker.mjs', import.meta.url);
const manifestPath = new URL('./sidecars/canvas-wake/sidecar.json', import.meta.url);
// 0.7.3 的程序只调用宿主提供的命令脚本。仅允许迁移原样的旧程序。
const legacyWorkerHash = '6d0d7ea4cb8d84838aa1f2932cc30d63e9f20b39b7cfc0e3b4b443d5477f3b72';
const installError = (message, status = 409) => Object.assign(new Error(message), { status });
const object = value => value != null && typeof value === 'object' && !Array.isArray(value);

function localPath(candidate) {
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate) || candidate.includes('\0')) {
    throw installError('请选择本机磁盘上的普通目录。');
  }
  const { root } = path.parse(candidate);
  const relative = candidate.slice(root.length);
  if (relative.split(/[\\/]/u).some(part => part === '.' || part === '..')
    || (process.platform === 'win32' && (!/^[a-z]:[\\/]$/iu.test(root) || relative.includes(':')))) {
    throw installError('请选择本机磁盘上的普通目录。');
  }
  const normalized = path.normalize(candidate);
  return normalized === root ? root : normalized.replace(/[\\/]$/u, '');
}

async function optionalPath(candidate, type) {
  try { return await verifyPath(candidate, type); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function ensureFolders(root, parts) {
  let current = root;
  await verifyPath(current, 'directory');
  for (const part of parts) {
    const directory = path.join(current, part);
    try { await fs.mkdir(directory, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    await verifyPath(directory, 'directory');
    current = directory;
  }
  return current;
}

async function removeOwned(file, type, original) {
  const actual = await optionalPath(file, type).catch(() => null);
  if (actual && sameNode(actual, original)) {
    await (type === 'file' ? fs.unlink(file) : fs.rmdir(file)).catch(() => {});
  }
}

async function writeNew(file, bytes, created, mode = 0o600) {
  await verifyPath(path.dirname(file), 'directory');
  const handle = await fs.open(file, 'wx', mode);
  try {
    const info = await handle.stat({ bigint: true });
    created.push(() => removeOwned(file, 'file', info));
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
}

async function undo(created) {
  for (const cleanup of created.reverse()) await cleanup();
}

async function readChecked(file, info, limit) {
  return readPackageFile(file, info ?? await verifyPath(file, 'file'), limit);
}

async function readBundle(dataDirectory, bundle, names) {
  const parent = path.join(dataDirectory, bundles);
  const source = path.join(parent, bundle);
  for (const directory of [dataDirectory, parent, source, ...directoryPaths(names).map(name => path.join(source, name))]) {
    await verifyPath(directory, 'directory');
  }
  return new Map(await Promise.all(names.map(async name => [name, await readChecked(path.join(source, name))])));
}

function layoutFor(bundle) {
  if (!bundlePattern.test(bundle)) throw installError('找不到此反重力配对包，请重新生成。', 404);
  return antigravityLayout(bundle);
}

async function installFolder(directory, files, created, assertCurrent) {
  const existing = await optionalPath(directory, 'directory');
  if (existing) {
    for (const [name, expected] of files) {
      const target = path.join(directory, name);
      const info = await optionalPath(target, 'file');
      if (!info || !(await readChecked(target, info)).equals(expected)) {
        throw installError('安装目标已有不同内容，画布不会覆盖。请选择其他工作区或生成新的配对。');
      }
    }
    return;
  }
  await verifyPath(path.dirname(directory), 'directory');
  assertCurrent();
  await fs.mkdir(directory, { mode: 0o700 });
  const ownDirectory = await verifyPath(directory, 'directory');
  created.push(() => removeOwned(directory, 'directory', ownDirectory));
  for (const name of directoryPaths(files.keys())) {
    const target = path.join(directory, name);
    await verifyPath(path.dirname(target), 'directory');
    await fs.mkdir(target, { mode: 0o700 });
    const identity = await verifyPath(target, 'directory');
    created.push(() => removeOwned(target, 'directory', identity));
  }
  for (const [name, bytes] of files) {
    assertCurrent();
    await writeNew(path.join(directory, name), bytes, created);
  }
}

export async function validateAntigravityWorkspace(selected) {
  const workspace = localPath(selected);
  try {
    await verifyPath(workspace, 'directory');
    const agents = path.join(workspace, '.agents');
    if (await optionalPath(agents, 'directory')) await optionalPath(path.join(agents, 'plugins'), 'directory');
    return workspace;
  } catch (error) {
    if (error.status) throw error;
    throw installError('所选的反重力工作区无法访问，请重新选择。');
  }
}

export async function installAntigravityWorkspace({ dataDirectory, bundle, workspace: selected, assertCurrent, pairingConnector = false }) {
  const { pluginName, files } = layoutFor(bundle);
  const workspace = await validateAntigravityWorkspace(selected);
  const created = [];
  try {
    const names = [...files.keys()].filter(name => !pairingConnector || name !== 'scripts/canvas-registration.json');
    const bytes = await readBundle(dataDirectory, bundle, names);
    const manifest = bytes.get('plugin.json');
    bytes.delete('plugin.json');
    if (JSON.parse(manifest)?.name !== pluginName) throw installError('当前反重力插件清单无效，请重新生成配对。');
    // 最后写入清单，避免宿主加载未安装完成的插件。
    bytes.set('plugin.json', manifest);
    assertCurrent();
    const parent = await ensureFolders(workspace, ['.agents', 'plugins']);
    await installFolder(path.join(parent, pluginName), bytes, created, assertCurrent);
    assertCurrent();
    return { workspace, pluginName };
  } catch (error) {
    await undo(created);
    if (error.status) throw error;
    if (error.code === 'ENOENT' || error instanceof SyntaxError) {
      throw installError('工作区或配对包不完整，请重新选择目录或生成配对。');
    }
    throw installError('无法在所选工作区安装插件。请确认目录可写，且没有同名文件。');
  }
}

async function readConfig(file) {
  const info = await optionalPath(file, 'file');
  const bytes = info && await readChecked(file, info, configLimit);
  let config = {};
  if (bytes) {
    try { config = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, '')); }
    catch { throw installError('反重力的 config.json 无法解析，画布未改动它。请在反重力中修复后再重试。'); }
  }
  if (!object(config) || (Object.hasOwn(config, 'sidecars') && !object(config.sidecars))) {
    throw installError('反重力的 Sidecar 设置结构无法识别，画布未改动它。');
  }
  return { info, bytes, config };
}

function enableConfig(config, pluginName, sidecarName) {
  if (config.sidecars?.[pluginName + '/' + sidecarName]?.enabled === true) {
    throw installError('此配对的全局插件 Sidecar 已启用。请先在反重力中停用该实例，避免重复唤醒。');
  }
  const existing = config.sidecars?.[sidecarName];
  if (existing !== undefined && (!object(existing)
    || (existing.enabled !== undefined && typeof existing.enabled !== 'boolean'))) {
    throw installError('此配对的 Sidecar 配置与预期不符，画布不会覆盖。');
  }
  if (existing?.enabled === true) return null;
  return { ...config, sidecars: { ...config.sidecars, [sidecarName]: { ...existing, enabled: true } } };
}

async function commitConfig(file, previous, updated, assertCurrent) {
  const temporary = path.join(path.dirname(file), '.canvas-' + randomUUID() + '.tmp');
  const staged = [];
  try {
    if (updated) {
      const text = JSON.stringify(updated, null, 2) + '\n';
      await writeNew(temporary, text, staged, previous.info ? Number(previous.info.mode & 0o777n) : 0o600);
    }
    await verifyPath(path.dirname(file), 'directory');
    const current = await readConfig(file);
    if (Boolean(previous.info) !== Boolean(current.info)
      || (current.info && (!sameNode(current.info, previous.info) || !current.bytes.equals(previous.bytes)))) {
      throw installError('反重力的 config.json 刚被其他程序修改。画布没有覆盖，请重试。');
    }
    assertCurrent();
    if (updated) {
      if (previous.info) renameSync(temporary, file);
      else linkSync(temporary, file);
    }
  } finally {
    await undo(staged);
  }
}

function legacyWorker(bytes) {
  return createHash('sha256').update(bytes.toString('utf8').replace(/\r\n/gu, '\n')).digest('hex') === legacyWorkerHash;
}

function manifestBytes(manifest) {
  return Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
}

async function sidecarManifest(manifest, home) {
  if (process.platform !== 'win32') return manifestBytes(manifest);
  const local = !path.relative(home, homedir()) && process.env.LOCALAPPDATA
    || path.join(home, 'AppData', 'Local');
  const directory = path.join(localPath(local), 'Programs', 'antigravity');
  const executable = path.join(directory, 'Antigravity.exe');
  const agentApi = path.join(directory, 'resources', 'bin', 'language_server.exe');
  try {
    await Promise.all([verifyPath(executable, 'file'), verifyPath(agentApi, 'file')]);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw installError('未找到 Windows 上的反重力程序或唤醒组件。请确认反重力桌面版已完整安装。');
  }
  return manifestBytes({
    ...manifest,
    command: executable,
    env: {
      ...manifest.env,
      ELECTRON_RUN_AS_NODE: '1',
      CANVAS_ANTIGRAVITY_AGENTAPI: agentApi,
    },
  });
}

async function installOrRepairSidecar(directory, worker, manifest, originalManifest, created, assertCurrent) {
  // 先更新程序。若写入清单前遇到中断，旧清单仍可正常读取新版程序，重试可继续修复。
  const files = new Map([['worker.mjs', worker], ['sidecar.json', manifest]]);
  if (!await optionalPath(directory, 'directory')) {
    await installFolder(directory, files, created, assertCurrent);
    return;
  }
  const replacements = [];
  const staged = [];
  try {
    for (const [name, expected] of files) {
      const target = path.join(directory, name);
      const info = await optionalPath(target, 'file');
      const present = info && await readChecked(target, info);
      if (present?.equals(expected)) continue;
      if (!present || !(name === 'worker.mjs' ? legacyWorker(present) : present.equals(originalManifest))) {
        throw installError('安装目标已有不同内容，画布不会覆盖。请选择其他工作区或生成新的配对。');
      }
      const temporary = path.join(directory, '.canvas-' + randomUUID() + '.tmp');
      await writeNew(temporary, expected, staged, Number(info.mode & 0o777n));
      replacements.push({ target, temporary, info, present });
    }
    for (const { target, info, present } of replacements) {
      const current = await verifyPath(target, 'file');
      if (!sameNode(current, info) || !(await readChecked(target, current)).equals(present)) {
        throw installError('Sidecar 文件在修复期间发生改动。请重试。');
      }
    }
    assertCurrent();
    for (const { target, temporary } of replacements) renameSync(temporary, target);
  } finally {
    await undo(staged);
  }
}

export async function installAntigravitySidecar({ dataDirectory, bundle, home: selected, assertCurrent }) {
  const { pluginName } = layoutFor(bundle);
  const suffix = pluginName.slice('canvas-'.length);
  const sidecarName = 'canvas-wake-' + suffix;
  const home = localPath(selected);
  const created = [];
  try {
    await verifyPath(home, 'directory');
    const prefix = 'sidecars/' + sidecarName + '/';
    const source = await readBundle(dataDirectory, bundle, [prefix + 'worker.mjs', prefix + 'sidecar.json', 'canvas-wake.json']);
    const worker = source.get(prefix + 'worker.mjs');
    const manifest = source.get(prefix + 'sidecar.json');
    const [expectedWorker, expectedManifest] = await Promise.all([fs.readFile(workerPath), fs.readFile(manifestPath, 'utf8')]);
    const expected = { ...JSON.parse(expectedManifest), display_name: '协作画布唤醒 · ' + suffix.slice(0, 6) };
    if ((!worker.equals(expectedWorker) && !legacyWorker(worker)) || JSON.stringify(JSON.parse(manifest)) !== JSON.stringify(expected)) {
      throw installError('配对包的 Sidecar 文件与当前画布版本不符，请重新生成配对。');
    }
    const wake = source.get('canvas-wake.json');
    const binding = validateConfiguration(JSON.parse(wake));
    if (binding.marker !== path.join(dataDirectory, '.canvas-service.json') || binding.mcpServerName !== pluginName + '_c' + suffix) {
      throw installError('此 Sidecar 不属于当前画布运行实例，请重新生成配对。');
    }
    assertCurrent();
    const installedManifest = await sidecarManifest(expected, home);
    const configDirectory = await ensureFolders(home, ['.gemini', 'config']);
    const configFile = path.join(configDirectory, 'config.json');
    const previous = await readConfig(configFile);
    const updated = enableConfig(previous.config, pluginName, sidecarName);
    const parent = await ensureFolders(configDirectory, ['sidecars']);
    const data = await ensureFolders(home, ['.gemini', 'antigravity', 'sidecar_data', sidecarName, 'data']);
    const wakeFile = path.join(data, 'canvas-wake.json');
    const installedWake = await optionalPath(wakeFile, 'file');
    if (installedWake && !(await readChecked(wakeFile, installedWake)).equals(wake)) {
      throw installError('此 Sidecar 已有不同的配对数据，画布不会覆盖。请生成新的配对。');
    }
    assertCurrent();
    if (!installedWake) await writeNew(wakeFile, wake, created);
    await installOrRepairSidecar(path.join(parent, sidecarName), expectedWorker, installedManifest,
      manifestBytes(expected), created, assertCurrent);
    await commitConfig(configFile, previous, updated, assertCurrent);
    return { installed: true, sidecarName };
  } catch (error) {
    await undo(created);
    if (error.status) throw error;
    if (error.code === 'ENOENT' || error instanceof SyntaxError) {
      throw installError('Sidecar 配对包或目录不完整，请重新生成配对。');
    }
    throw installError('无法安装并启用反重力 Sidecar。请确认反重力配置目录可写。');
  }
}
