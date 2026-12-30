import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDesktopIntegration } from '../src/integrations/bridge/desktop-integration.mjs';

async function fixture(t) {
  const parent = await realpath(fileURLToPath(new URL('./', import.meta.url)));
  const dataDirectory = await mkdtemp(path.join(parent, '.canvas-plugin-workspace-'));
  const executable = path.join(dataDirectory, 'codex.exe');
  await writeFile(executable, '');
  const integration = createDesktopIntegration({
    dataDirectory, origin: 'http://127.0.0.1:41001',
    async executeCodex(selected, args) {
      assert.equal(selected, executable);
      assert.ok(args[0] === 'queue' || args[0] === '--version');
      return { stdout: args[0] === 'queue'
        ? 'Usage: codex queue [OPTIONS] --thread <THREAD> --message <TEXT>\n      --resume  恢复会话\n'
        : 'codex-cli 0.173.0', stderr: '' };
    },
  });
  t.after(async () => {
    integration.close();
    const target = await realpath(dataDirectory);
    assert.equal(path.dirname(target), parent);
    assert.ok(path.basename(target).startsWith('.canvas-plugin-workspace-'));
    await rm(target, { recursive: true });
  });
  const nodeId = 'antigravity';
  const project = { id: randomUUID(), nodes: [
    { id: nodeId, type: 'session', provider: 'antigravity' },
    { id: 'codex', type: 'session', provider: 'codex' },
  ] };
  return { dataDirectory, integration, project, nodeId, executable };
}

test('待登记反重力配对生成两个独立工作区，复制当前项目插件和原登记凭据', async t => {
  const { dataDirectory, integration, project, nodeId } = await fixture(t);
  await assert.rejects(() => integration.createTestWorkspace(project, nodeId), { status: 409 });
  await assert.rejects(() => integration.createTestWorkspace(project, '无此节点'), { status: 404 });
  const exported = await integration.prepare(project, { nodeId });
  const one = await integration.createTestWorkspace(project, nodeId);
  const two = await integration.createTestWorkspace(project, nodeId);
  assert.deepEqual(Object.keys(one).sort(), ['pluginDirectory', 'workspace']);
  assert.notEqual(one.workspace, two.workspace);
  assert.equal(path.dirname(one.workspace), path.join(dataDirectory, '反重力测试工作区'));
  assert.equal(one.pluginDirectory, path.join(one.workspace, '.agents', 'plugins', exported.pluginName));
  assert.deepEqual((await readdir(one.workspace)).sort(), ['.agents', '.gitignore']);
  assert.equal(await readFile(path.join(one.workspace, '.gitignore'), 'utf8'), '/.agents/plugins/\n');
  assert.deepEqual((await readdir(one.pluginDirectory)).sort(),
    ['hooks.json', 'mcp_config.json', 'plugin.json', 'rules', 'scripts', 'skills']);
  assert.deepEqual((await readdir(path.join(one.pluginDirectory, 'scripts'))).sort(),
    ['canvas-guard.json', 'canvas-hook.mjs', 'canvas-local-bridge.mjs', 'canvas-mcp.mjs',
      'canvas-registration.json', 'canvas-registration.mjs', 'canvas-route.mjs']);
  for (const name of ['plugin.json', 'mcp_config.json', 'hooks.json', 'scripts/canvas-registration.json', 'scripts/canvas-guard.json']) {
    assert.deepEqual(await readFile(path.join(one.pluginDirectory, name)), await readFile(path.join(exported.directory, name)));
  }
  assert.ok((await readdir(exported.directory)).includes('canvas-wake.json'));
  assert.ok((await readdir(exported.directory)).includes('sidecars'));
  assert.equal(integration.list(project.id)[0].conversationId, null);
});

test('Codex 工作区只启用当前本地市场的插件，保留原生钩子运行依赖', { skip: process.platform !== 'win32' }, async t => {
  const { dataDirectory, integration, project, executable } = await fixture(t);
  const nodeId = 'codex';
  await assert.rejects(() => integration.createTestWorkspace(project, nodeId), { status: 409 });
  const exported = await integration.prepare(project, { nodeId, executable });
  const result = await integration.createTestWorkspace(project, nodeId);
  assert.deepEqual(Object.keys(result).sort(), ['pluginDirectory', 'workspace']);
  const { workspace, pluginDirectory } = result;
  assert.equal(path.dirname(workspace), path.join(dataDirectory, 'Codex测试工作区'));
  assert.equal(pluginDirectory, path.join(workspace, 'plugins', exported.pluginName));
  assert.match(exported.marketplaceName, /^canvas-local-[a-f0-9]{16}$/u);
  const pluginKey = exported.pluginName + '@' + exported.marketplaceName;
  assert.equal(await readFile(path.join(workspace, '.codex', 'config.toml'), 'utf8'),
    'sandbox_mode = "read-only"\n\n[plugins."' + pluginKey + '"]\nenabled = true\n');
  const marketFile = '.agents/plugins/marketplace.json';
  assert.deepEqual(await readFile(path.join(workspace, marketFile)), await readFile(path.join(exported.directory, marketFile)));
  for (const name of ['.codex-plugin/plugin.json', 'assets/canvas.png', '.mcp.json', 'mcp.json', 'hooks/hooks.json',
    'scripts/canvas-guard.mjs', 'scripts/queue-command.mjs', 'scripts/canvas-registration.json', 'skills/collaboration-canvas/SKILL.md']) {
    assert.deepEqual(await readFile(path.join(pluginDirectory, name)),
      await readFile(path.join(exported.directory, 'plugins', exported.pluginName, name)));
  }
  assert.equal(await readFile(path.join(workspace, '.gitignore'), 'utf8'), '/plugins/\n');
  assert.deepEqual((await readdir(workspace)).sort(), ['.agents', '.codex', '.gitignore', 'plugins']);
  assert.ok(!(await readdir(path.join(pluginDirectory, 'scripts'))).includes('marketplace.mjs'));
  assert.equal(integration.list(project.id).find(item => item.nodeId === nodeId).conversationId, null);
});

test('Codex 工作区拒绝手工配对和与当前本地市场不符的清单', { skip: process.platform !== 'win32' }, async t => {
  const { dataDirectory, integration, project, executable } = await fixture(t);
  const nodeId = 'codex';
  await integration.prepare(project, { nodeId, executable, conversationId: randomUUID() });
  await assert.rejects(() => integration.createTestWorkspace(project, nodeId), { status: 409 });
  const exported = await integration.prepare(project, { nodeId, executable });
  const marketFile = path.join(exported.directory, '.agents', 'plugins', 'marketplace.json');
  const original = await readFile(marketFile, 'utf8');
  const market = JSON.parse(original);
  market.plugins[0].source.path = '../outside';
  await writeFile(marketFile, JSON.stringify(market));
  await assert.rejects(() => integration.createTestWorkspace(project, nodeId), /本地市场的结构不匹配/u);
  await writeFile(marketFile, original);
  const manifestFile = path.join(exported.directory, 'plugins', exported.pluginName, '.codex-plugin', 'plugin.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  manifest.name = 'other';
  await writeFile(manifestFile, JSON.stringify(manifest));
  await assert.rejects(() => integration.createTestWorkspace(project, nodeId), /插件名不匹配/u);
  assert.ok(!(await readdir(dataDirectory)).includes('Codex测试工作区'));
});

test('手工指定 UUID 的配对不能装进新工作区，异步复制期间绑定也不会发布', async t => {
  const { dataDirectory, integration, project, nodeId } = await fixture(t);
  await integration.prepare(project, { nodeId, conversationId: randomUUID() });
  await assert.rejects(() => integration.createTestWorkspace(project, nodeId), { status: 409 });
  const automatic = await integration.prepare(project, { nodeId });
  const registration = JSON.parse(await readFile(path.join(automatic.directory, 'scripts/canvas-registration.json'), 'utf8'));
  let checks = 0;
  await assert.rejects(() => integration.createTestWorkspace(project, nodeId, () => {
    checks += 1;
    if (checks === 2) {
      integration.confirmRegistration('Bearer ' + registration.token, { code: registration.code, conversationId: randomUUID() });
    }
    return project;
  }), /已指定会话/u);
  assert.equal(checks, 2);
  assert.deepEqual(await readdir(path.join(dataDirectory, '反重力测试工作区')), []);
  assert.ok(integration.list(project.id)[0].conversationId);
});

test('同时创建同一节点时拒绝第二次，当前项目节点移除后撤销未发布工作区', async t => {
  const { dataDirectory, integration, project, nodeId } = await fixture(t);
  await integration.prepare(project, { nodeId });
  let checks = 0;
  const creating = integration.createTestWorkspace(project, nodeId, () => {
    checks += 1;
    return checks === 2 ? { ...project, nodes: [] } : project;
  });
  const stale = assert.rejects(creating, { status: 404 });
  await assert.rejects(() => integration.createTestWorkspace(project, nodeId), { status: 409 });
  await stale;
  assert.deepEqual(await readdir(path.join(dataDirectory, '反重力测试工作区')), []);
});

test('拒绝配对包重解析目录、指向其他目录的工作区及硬链接凭据', async t => {
  const { dataDirectory, integration, project, nodeId } = await fixture(t);
  const { directory } = await integration.prepare(project, { nodeId });
  const outside = path.join(dataDirectory, '测试哨兵目录');
  await mkdir(outside);
  const sentinel = path.join(outside, '哨兵.txt');
  await writeFile(sentinel, '保持原样', 'utf8');

  const rules = path.join(directory, 'rules');
  const spareRules = path.join(directory, 'rules-original');
  await rename(rules, spareRules);
  await symlink(outside, rules, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await assert.rejects(() => integration.createTestWorkspace(project, nodeId), { status: 409 });
  } finally {
    await unlink(rules);
    await rename(spareRules, rules);
  }

  const workspaces = path.join(dataDirectory, '反重力测试工作区');
  await symlink(outside, workspaces, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await assert.rejects(() => integration.createTestWorkspace(project, nodeId), { status: 409 });
    assert.deepEqual(await readdir(outside), ['哨兵.txt']);
  } finally {
    await unlink(workspaces);
  }

  const config = path.join(directory, 'scripts', 'canvas-guard.json');
  const spareConfig = config + '.original';
  await rename(config, spareConfig);
  await link(sentinel, config);
  try {
    await assert.rejects(() => integration.createTestWorkspace(project, nodeId), /链接数量异常/u);
    assert.equal(await readFile(sentinel, 'utf8'), '保持原样');
    assert.deepEqual(await readdir(workspaces), []);
  } finally {
    await unlink(config);
    await rename(spareConfig, config);
  }
});
