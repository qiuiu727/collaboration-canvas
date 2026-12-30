import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createDesktopIntegration } from '../src/integrations/bridge/desktop-integration.mjs';
import { createPluginBridge } from '../src/integrations/bridge/plugin-bridge.mjs';

const queueHelp = 'Usage: codex queue [OPTIONS] --thread <THREAD> --message <TEXT>\n      --resume  恢复会话\n';
const windowsOnly = { skip: process.platform !== 'win32' };

async function fixture(t) {
  const parent = await realpath(fileURLToPath(new URL('./', import.meta.url)));
  const directory = await mkdtemp(join(parent, '.canvas-codex-rebind-'));
  t.after(async () => {
    const target = await realpath(directory);
    assert.equal(dirname(target), parent);
    assert.ok(basename(target).startsWith('.canvas-codex-rebind-'));
    await rm(target, { recursive: true });
  });
  return directory;
}

async function mockExecutable(directory, name) {
  const file = join(directory, name, 'codex.exe');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, '隔离测试占位文件，不执行。', 'utf8');
  return realpath(file);
}

async function waitFor(check) {
  for (let i = 0; i < 150; i += 1) {
    const result = check();
    if (result) return result;
    await delay(10);
  }
  assert.fail('等待隔离连接自检超时。');
}

async function tool(integration, authorization, name, args) {
  const response = integration.rpc(authorization, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  });
  assert.equal(response.result.isError, false, JSON.stringify(response.result.content));
  return JSON.parse(response.result.content[0].text);
}

async function pairing(integration, executable) {
  const node = { id: 'codex', type: 'session', provider: 'codex' };
  const project = { id: randomUUID(), nodes: [node] };
  const conversationId = randomUUID();
  const exported = await integration.prepare(project, { nodeId: node.id, conversationId, executable });
  const guardFile = join(exported.directory, 'plugins', exported.pluginName, 'scripts', 'canvas-guard.json');
  const guard = await readFile(guardFile, 'utf8');
  const authorization = 'Bearer ' + JSON.parse(guard).token;
  assert.deepEqual(await tool(integration, authorization, 'canvas_register', { conversationId }),
    { provider: 'codex', conversationId, registered: true });
  return { project, node, authorization, conversationId, exported, guardFile, guard };
}

test('原程序缺失时仍可换绑，保留现有配对和插件，清除旧自检并用新程序唤醒', windowsOnly, async t => {
  const directory = await fixture(t);
  const original = await mockExecutable(directory, 'old');
  const replacement = await mockExecutable(directory, 'new');
  const wakes = [];
  const options = {
    dataDirectory: directory, origin: 'http://127.0.0.1:41001',
    async executeCodex(executable, args) {
      assert.ok([original, replacement].includes(executable));
      if (args[0] === '--version') return { stdout: 'codex-cli 0.173.0', stderr: '' };
      if (args[1] === '--help') return { stdout: queueHelp, stderr: '' };
      wakes.push({ executable, args });
      return { stdout: 'Queued message fixture', stderr: '' };
    },
  };
  let integration = createDesktopIntegration(options);
  try {
    const { project, node, authorization, conversationId, exported, guardFile, guard } = await pairing(integration, original);
    const [oldConnection] = integration.list(project.id);
    const registry = async () => JSON.parse(await readFile(join(directory, '.canvas-plugin-connections.json'), 'utf8'));
    const { records: [oldRecord] } = await registry();

    async function sendProbe(expectedExecutable) {
      const count = wakes.length;
      integration.probe(project, node.id);
      const { executable, args } = await waitFor(() => wakes[count]);
      assert.equal(executable, expectedExecutable);
      assert.deepEqual(args.slice(0, 4), ['queue', '--thread', conversationId, '--message']);
      assert.ok(args[4].includes(oldRecord.mcpServerName));
      assert.equal(args[5], '--resume');
      const deliveryId = /^协作画布交付 ([a-z0-9-]{36})\n/u.exec(args[4])?.[1];
      const scope = { deliveryId, conversationId, turnId: randomUUID() };
      integration.guardTurn(authorization, scope);
      const checked = (name, payload) => integration.authorizeTool(authorization, {
        ...scope, tool: name, arguments: payload,
      }).guardReceipt;
      const claim = await tool(integration, authorization, 'canvas_claim', {
        deliveryId, conversationId, guardReceipt: checked('canvas_claim', { deliveryId }),
      });
      const text = /CANVAS-CHECK-[A-F0-9]{16}$/u.exec(claim.prompt)?.[0];
      assert.ok(text);
      assert.deepEqual(await tool(integration, authorization, 'canvas_complete', {
        deliveryId, text, conversationId, guardReceipt: checked('canvas_complete', { deliveryId, text }),
      }), { accepted: true });
      await waitFor(() => integration.list(project.id)[0].probe?.status === 'passed');
    }

    await sendProbe(original);
    await unlink(original);
    assert.equal(integration.list(project.id)[0].providerAvailable, false);
    const rebound = await integration.rebindCodex(project, { nodeId: node.id, executable: replacement });
    assert.equal(rebound.providerAvailable, true);
    assert.equal(rebound.conversationId, conversationId);
    assert.equal(rebound.pluginSeen, true);
    assert.equal(rebound.guardRequired, oldConnection.guardRequired);
    assert.equal(rebound.directory, exported.directory);
    assert.deepEqual(rebound.evidence, {});
    assert.equal(rebound.probe, undefined);
    assert.ok(!JSON.stringify(rebound).includes('codex.exe') && !JSON.stringify(rebound).includes(authorization.slice(7)));
    const { records: [saved], codexPaths } = await registry();
    assert.equal(saved.executable, replacement);
    assert.equal(codexPaths[conversationId], replacement);
    assert.equal(saved.bundle, oldRecord.bundle);
    assert.equal(saved.pluginHash, oldRecord.pluginHash);
    assert.equal(saved.mcpServerName, oldRecord.mcpServerName);
    assert.equal(await readFile(guardFile, 'utf8'), guard);

    integration.close();
    integration = createDesktopIntegration(options);
    assert.deepEqual(integration.list(project.id)[0], rebound);
    await sendProbe(replacement);
  } finally {
    integration.close();
  }
});

test('手工换绑拒绝相对路径、目录、Store 图形启动器及未支持恢复的程序', windowsOnly, async t => {
  const directory = await fixture(t);
  const original = await mockExecutable(directory, 'previous');
  const unsupported = await mockExecutable(directory, 'without-resume');
  const launcher = await mockExecutable(directory, 'WindowsApps/OpenAI.Codex_2.0.0_x64__example/app');
  const fakeDirectory = join(directory, 'codex.exe');
  await mkdir(fakeDirectory);
  const calls = [];
  const integration = createDesktopIntegration({
    dataDirectory: directory, origin: 'http://127.0.0.1:41001',
    async executeCodex(executable, args) {
      assert.notEqual(executable, launcher);
      calls.push(executable);
      if (args[0] === '--version') return { stdout: '', stderr: '' };
      return { stdout: executable === unsupported ? queueHelp.replace('--resume', '--other') : queueHelp, stderr: '' };
    },
  });
  try {
    const { project, node } = await pairing(integration, original);
    const before = integration.list(project.id);
    const selection = executable => integration.rebindCodex(project, { nodeId: node.id, executable });
    const initialCalls = calls.length;
    await assert.rejects(() => selection('codex.exe'), { status: 400 });
    await assert.rejects(() => selection(fakeDirectory), { status: 404 });
    await assert.rejects(() => selection(launcher), /桌面启动器/u);
    await assert.rejects(() => selection(unsupported), /queue --resume/u);
    assert.deepEqual(calls.slice(initialCalls), [unsupported]);
    assert.deepEqual(integration.list(project.id), before);
  } finally {
    integration.close();
  }
});

test('换绑核验过程中拒绝重复请求，提交前再次检查自检、项目锁与连接身份', windowsOnly, async t => {
  const directory = await fixture(t);
  const original = await mockExecutable(directory, 'original');
  const updated = await mockExecutable(directory, 'updated');
  let waitForHelp;
  let releaseHelp;
  const integration = createDesktopIntegration({
    dataDirectory: directory, origin: 'http://127.0.0.1:41001',
    async executeCodex(executable, args) {
      if (args[0] === '--version') return { stdout: '', stderr: '' };
      if (executable === updated) {
        waitForHelp.resolve();
        await releaseHelp.promise;
      }
      return { stdout: queueHelp, stderr: '' };
    },
  });
  try {
    const { project, node } = await pairing(integration, original);
    const inputs = { nodeId: node.id, executable: updated };
    const startCheck = () => {
      waitForHelp = Promise.withResolvers();
      releaseHelp = Promise.withResolvers();
      return integration.rebindCodex(project, inputs);
    };
    const blockedByProbe = startCheck();
    await waitForHelp.promise;
    await assert.rejects(() => integration.rebindCodex(project, inputs), /正在修改/u);
    integration.probe(project, node.id);
    releaseHelp.resolve();
    await assert.rejects(blockedByProbe, /正在运行的任务或连接自检/u);
    integration.cancelProbe(project.id, node.id);
    await waitFor(() => integration.list(project.id)[0].probe?.status === 'cancelled');

    await assert.rejects(() => integration.rebindCodex(project, inputs, () => {
      throw Object.assign(new Error('项目运行期间禁止更换'), { status: 409 });
    }), /项目运行期间/u);

    const disconnected = startCheck();
    await waitForHelp.promise;
    integration.disconnect(project.id, node.id);
    releaseHelp.resolve();
    await assert.rejects(disconnected, /配对已变化/u);
    assert.deepEqual(integration.list(project.id), []);
  } finally {
    integration.close();
  }
});

test('换绑保存失败时保留内存中的旧程序及旧证据', () => {
  let fail = false;
  let saved;
  const bridge = createPluginBridge({
    async wakeCodex() {},
    onChange(records) {
      if (fail) throw new Error('模拟持久化失败');
      saved = structuredClone(records);
    },
  });
  const owner = { projectId: 'project', nodeId: 'codex', provider: 'codex', conversationId: randomUUID() };
  const mcpServerName = 'canvas_bridge_1234567890abcdef';
  const setup = bridge.preparePair({ ...owner, bundle: 'example-bundle' });
  setup.activate({ mcpServerName, executable: 'old-program' });
  const authorization = 'Bearer ' + setup.token;
  assert.throws(() => bridge.prepareCodexRebind(owner.projectId, owner.nodeId), /配对登记/u);
  bridge.register(authorization, owner);
  const historical = { ...saved[0], evidence: { lastGuardCheckedAt: '以前已核对' }, probe: { status: 'passed' } };
  const replacement = createPluginBridge({ savedPairs: [historical],
    async wakeCodex() {},
    onChange(records) {
      if (fail) throw new Error('模拟持久化失败');
      saved = structuredClone(records);
    },
  });
  const rebind = replacement.prepareCodexRebind(owner.projectId, owner.nodeId);
  fail = true;
  assert.throws(() => rebind('rejected-program'), /模拟持久化失败/u);
  assert.equal(replacement.assertIdle(owner.projectId, owner.nodeId, owner.provider).executable, 'old-program');
  assert.deepEqual(replacement.list(owner.projectId)[0].probe, { status: 'passed' });
  assert.deepEqual(replacement.list(owner.projectId)[0].evidence, historical.evidence);
  assert.deepEqual(replacement.pluginInfo(authorization), { provider: 'codex', conversationId: owner.conversationId, registered: true });
  fail = false;
  rebind('updated-program');
  assert.equal(saved[0].executable, 'updated-program');
  assert.equal(saved[0].pluginHash, historical.pluginHash);
  assert.equal(saved[0].mcpServerName, mcpServerName);
});
