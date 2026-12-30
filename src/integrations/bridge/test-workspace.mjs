import { createHash, randomUUID } from 'node:crypto';
import { constants, renameSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { codexIconPath } from '../codex/scripts/marketplace.mjs';

const bundlePattern = /^(codex|antigravity)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const codexPlugin = 'canvas-codex-bridge';
const codexMarketplace = '.agents/plugins/marketplace.json';
export const antigravityTestWorkspaceName = '反重力测试工作区';

function workspaceError(message, status = 409) {
  return Object.assign(new Error(message), { status });
}

export function sameNode(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

export async function verifyPath(candidate, type) {
  const info = await fs.lstat(candidate, { bigint: true });
  if (info.isSymbolicLink() || !(type === 'directory' ? info.isDirectory() : info.isFile())
    || path.relative(candidate, await fs.realpath(candidate))) {
    throw workspaceError('配对包和安装目标必须是本机的普通文件或目录，不能是链接或联接。');
  }
  return info;
}

export async function readPackageFile(file, expected, maxSize = 256n * 1024n) {
  if (expected.nlink !== 1n || expected.size > maxSize) {
    throw workspaceError('配对包文件大小或链接数量异常，请重新生成配对包。');
  }
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || !sameNode(expected, info) || expected.size !== info.size) {
      throw workspaceError('配对包文件在复制前已变化，请重新生成配对包。');
    }
    const bytes = Buffer.alloc(Number(info.size) + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== Number(info.size)) throw workspaceError('配对包文件在复制时已变化，请重新生成配对包。');
    return bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export function antigravityLayout(bundle) {
  const suffix = createHash('sha256').update(bundle).digest('hex').slice(0, 16);
  const pluginName = 'canvas-' + suffix;
  const pluginRelative = '.agents/plugins/' + pluginName;
  return {
    pluginName, pluginRelative, parentName: antigravityTestWorkspaceName,
    files: new Map([
      'plugin.json', 'hooks.json', 'mcp_config.json',
      'rules/' + pluginName + '.md', 'skills/' + pluginName + '/SKILL.md',
      ...['canvas-mcp.mjs', 'canvas-hook.mjs', 'canvas-registration.mjs', 'canvas-local-bridge.mjs',
        'canvas-route.mjs', 'canvas-guard.json', 'canvas-registration.json'].map(name => 'scripts/' + name),
    ].map(name => [name, pluginRelative + '/' + name])),
    manifest: 'plugin.json',
    extras: { '.gitignore': '/.agents/plugins/\n' },
  };
}

function codexLayout(pairing) {
  const pluginRelative = 'plugins/' + codexPlugin;
  return {
    pluginName: codexPlugin, pluginRelative, parentName: 'Codex测试工作区',
    files: new Map([
      [codexMarketplace, codexMarketplace],
      ...[
        '.codex-plugin/plugin.json', '.mcp.json', 'mcp.json', 'hooks/hooks.json',
        'skills/collaboration-canvas/SKILL.md',
        ...['canvas-mcp.mjs', 'canvas-hook-io.mjs', 'canvas-guard.mjs', 'canvas-register.mjs',
          'queue-command.mjs', 'canvas-guard.json', pairing ? 'canvas-pairing.json' : 'canvas-registration.json'].map(name => 'scripts/' + name),
      ].map(name => [pluginRelative + '/' + name, pluginRelative + '/' + name]),
    ]),
    manifest: pluginRelative + '/.codex-plugin/plugin.json',
    extras: { '.gitignore': '/plugins/\n' },
  };
}

export function directoryPaths(files) {
  const directories = new Set();
  function add(name) {
    if (name === '.' || directories.has(name)) return;
    add(path.posix.dirname(name));
    directories.add(name);
  }
  for (const file of files) add(path.posix.dirname(file));
  return [...directories];
}

export async function stageTestWorkspace({ dataDirectory, provider, bundle, assertCurrent, pairing = false }) {
  if (!path.isAbsolute(dataDirectory) || bundlePattern.exec(bundle)?.[1] !== provider) {
    throw workspaceError('没有找到当前会话的自动配对包。');
  }
  const layout = provider === 'codex' ? codexLayout(pairing) : antigravityLayout(bundle);

  const written = [];
  const created = [];
  let stage;
  let originalStage;
  try {
    const root = await fs.realpath(dataDirectory);
    const dataInfo = await fs.lstat(dataDirectory);
    if (!dataInfo.isDirectory() || dataInfo.isSymbolicLink()) {
      throw workspaceError('画布数据目录必须是普通本机目录。');
    }
    const bundles = path.join(root, '插件配置');
    const source = path.join(bundles, bundle);
    const parent = path.join(root, layout.parentName);
    const sourceDirs = [root, bundles, source, ...directoryPaths(layout.files.keys()).map(name => path.join(source, name))];
    await Promise.all(sourceDirs.map(name => verifyPath(name, 'directory')));
    const sourceEntries = await Promise.all([...layout.files.keys()].map(async name => {
      const file = path.join(source, name);
      return [name, { file, info: await verifyPath(file, 'file') }];
    }));
    const sourceFiles = new Map(sourceEntries);
    assertCurrent();

    async function read(name) {
      const { file, info } = sourceFiles.get(name);
      return readPackageFile(file, info);
    }
    const manifest = await read(layout.manifest);
    const manifestData = JSON.parse(manifest);
    if (manifestData?.name !== layout.pluginName) {
      throw workspaceError('当前配对包的插件名不匹配，请重新生成配对包。');
    }
    const checked = new Map([[layout.manifest, manifest]]);
    if (provider === 'codex') {
      const metadata = await read(codexMarketplace);
      const market = JSON.parse(metadata);
      const plugin = market?.plugins?.[0];
      if (typeof market?.name !== 'string' || !/^canvas-local-[a-f0-9]{16}$/u.test(market.name)
        || !Array.isArray(market.plugins) || market.plugins.length !== 1
        || plugin?.name !== codexPlugin || plugin?.source?.source !== 'local' || plugin.source.path !== './' + layout.pluginRelative) {
        throw workspaceError('当前 Codex 本地市场的结构不匹配，请重新生成配对包。');
      }
      layout.extras['.codex/config.toml'] = 'sandbox_mode = "read-only"\n\n[plugins.'
        + JSON.stringify(codexPlugin + '@' + market.name) + ']\nenabled = true\n';
      checked.set(codexMarketplace, metadata);
      const iconReference = './' + codexIconPath;
      if ([manifestData.interface?.composerIcon, manifestData.interface?.logo].includes(iconReference)) {
        const iconName = layout.pluginRelative + '/' + codexIconPath;
        const iconFile = path.join(source, iconName);
        await verifyPath(path.dirname(iconFile), 'directory');
        checked.set(iconName, await readPackageFile(iconFile, await verifyPath(iconFile, 'file')));
        layout.files.set(iconName, iconName);
      }
    }

    await fs.mkdir(parent, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    await verifyPath(parent, 'directory');

    stage = await fs.mkdtemp(path.join(parent, '.staging-'));
    originalStage = await verifyPath(stage, 'directory');
    const targets = [...layout.files.values(), ...Object.keys(layout.extras)];
    for (const name of directoryPaths(targets)) {
      const directory = path.join(stage, name);
      await fs.mkdir(directory, { mode: 0o700 });
      created.push(directory);
    }
    async function write(name, content) {
      const target = path.join(stage, name);
      const handle = await fs.open(target, 'wx', 0o600);
      written.push(target);
      try { await handle.writeFile(content); }
      finally { await handle.close(); }
    }
    for (const [sourceName, targetName] of layout.files) {
      await write(targetName, checked.get(sourceName) ?? await read(sourceName));
    }
    for (const [name, content] of Object.entries(layout.extras)) await write(name, content);

    await Promise.all([parent, stage, ...created].map(name => verifyPath(name, 'directory')));
    await Promise.all(written.map(name => verifyPath(name, 'file')));
    const workspace = path.join(parent, '测试-' + randomUUID());
    try {
      await fs.lstat(workspace);
      throw workspaceError('此测试工作区名称已被占用，请重新创建。');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    assertCurrent();
    renameSync(stage, workspace);
    stage = undefined;
    return { workspace, pluginDirectory: path.join(workspace, layout.pluginRelative) };
  } catch (error) {
    if (error.status) throw error;
    if (error.code === 'ENOENT') throw workspaceError('当前配对包文件不完整，请重新生成配对包。', 404);
    if (error instanceof SyntaxError) throw workspaceError('当前配对包的清单格式无效，请重新生成配对包。');
    throw workspaceError('无法创建测试工作区。请确认画布数据目录可写。');
  } finally {
    if (stage && originalStage) {
      // 清理本次创建的文件和空目录，避免删除其他内容。
      const remaining = await verifyPath(stage, 'directory').catch(() => null);
      if (remaining && sameNode(originalStage, remaining)) {
        for (const file of written.reverse()) {
          if (await verifyPath(file, 'file').catch(() => null)) await fs.unlink(file).catch(() => {});
        }
        for (const directory of [...created.reverse(), stage]) {
          if (await verifyPath(directory, 'directory').catch(() => null)) await fs.rmdir(directory).catch(() => {});
        }
      }
    }
  }
}
