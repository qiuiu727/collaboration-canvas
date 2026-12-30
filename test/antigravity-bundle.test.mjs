import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { startServer } from '../src/server.mjs';
import { prepareAntigravityBundle } from '../src/integrations/antigravity/bundle.mjs';

const antigravityTemplate = fileURLToPath(new URL('../src/integrations/antigravity/', import.meta.url));

async function invokeHook(directory, event) {
  const child = spawn(process.execPath, ['scripts/canvas-hook.mjs'], { cwd: directory, windowsHide: true });
  const exit = once(child, 'close');
  child.stdin.end(JSON.stringify(event));
  const output = [];
  for await (const chunk of child.stdout) output.push(chunk);
  assert.deepEqual(await exit, [0, null]);
  return JSON.parse(Buffer.concat(output).toString('utf8'));
}

test('共享反重力插件在提及菜单使用协作名称并且只提供领取和回传工具', async t => {
  const parent = await realpath(fileURLToPath(new URL('./', import.meta.url)));
  const directory = await mkdtemp(join(parent, '.antigravity-connector-'));
  t.after(async () => {
    const target = await realpath(directory);
    assert.equal(dirname(target), parent);
    assert.ok(basename(target).startsWith('.antigravity-connector-'));
    await rm(target, { recursive: true });
  });
  await cp(antigravityTemplate, directory, { recursive:true });
  const names = await prepareAntigravityBundle(directory, { bundleId:'antigravity-' + randomUUID(), pairingConnector:true });
  const read = file => readFile(join(directory, file), 'utf8');
  const manifest = JSON.parse(await read('plugin.json'));
  assert.equal(manifest.displayName, '协作');
  assert.equal(manifest.name, names.pluginName);
  assert.deepEqual(manifest.suggestedPrompts, ['@协作']);
  const [mcp] = Object.values(JSON.parse(await read('mcp_config.json')).mcpServers);
  assert.deepEqual(mcp.enabledTools, ['canvas_claim', 'canvas_complete']);
  assert.deepEqual(Object.keys(mcp.tools), mcp.enabledTools);
  const guide = await read('README.md');
  assert.match(guide, /发送 `@协作`/u);
  assert.match(guide, /点击「同意」/u);
  assert.doesNotMatch(guide, /确认登记|确认编号/u);
  const event = { hookEventName:'PreToolUse', conversationId:randomUUID(), lastUserInput:'普通消息',
    toolCall:{ name:'mcp_' + names.mcpServerName + '_canvas_register', args:{} } };
  assert.equal((await invokeHook(directory, event)).decision, 'deny');
});

test('同一画布两个反重力配对包可各自登记和完成自检而不会抢拦同一宿主中的其他包', async t => {
  const parent = await realpath(fileURLToPath(new URL('./', import.meta.url)));
  const directory = await mkdtemp(join(parent, '.antigravity-bundles-'));
  const desktopToken = randomUUID();
  let service;
  t.after(async () => {
    await service?.close();
    const target = await realpath(directory);
    assert.equal(dirname(target), parent);
    assert.ok(basename(target).startsWith('.antigravity-bundles-'));
    await rm(target, { recursive: true });
  });
  service = await startServer({ port: 0, dataDirectory: directory, desktopToken, openDirectory: async () => {} });

  async function api(route, payload, { status = 200, token } = {}) {
    const headers = token ? { authorization: 'Bearer ' + token } : { 'x-canvas-client': '1', 'x-canvas-desktop': desktopToken };
    if (payload !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(service.origin + route, { headers, method: payload === undefined ? 'GET' : 'POST',
      body: payload === undefined ? undefined : JSON.stringify(payload) });
    assert.equal(response.status, status);
    return response.json();
  }

  const nodeIds = ['ag-left', 'ag-right'];
  const project = await api('/api/projects', { name: '双配对验收',
    nodes: nodeIds.map((id, index) => ({ id, type: 'session', provider: 'antigravity', title: '反重力 ' + id, x: 40 + 320 * index, y: 55 })),
  }, { status: 201 });
  const bridge = '/api/projects/' + project.id + '/bridge';

  async function prepare(nodeId) {
    const bundle = await api(bridge, { action: 'prepare', nodeId }, { status: 201 });
    const read = file => readFile(join(bundle.directory, file), 'utf8');
    const json = file => read(file).then(JSON.parse);
    const manifest = await json('plugin.json');
    const suffix = bundle.pluginName.slice('canvas-'.length);
    assert.match(bundle.pluginName, /^canvas-[a-f0-9]{16}$/u);
    assert.equal(manifest.name, bundle.pluginName);
    assert.equal(bundle.mcpServerName, bundle.pluginName + '_c' + suffix);
    assert.equal(bundle.sidecarId, bundle.pluginName + '/' + bundle.sidecarName);
    assert.equal(bundle.sidecarName, 'canvas-wake-' + suffix);
    assert.match(await read('skills/' + bundle.pluginName + '/SKILL.md'), new RegExp('name: ' + bundle.pluginName));
    assert.ok((await read('rules/' + bundle.pluginName + '.md')).includes('@' + bundle.pluginName));
    assert.deepEqual(Object.keys(await json('hooks.json')), ['canvas-session-' + suffix]);
    const guide = await read('README.md');
    assert.match(guide, /同一个 Antigravity 桌面会话.*选为发起会话.*手动点击「开始真实协作」/u);
    assert.match(guide, /请求正文仅包含短语编号和当前会话 UUID/u);
    assert.ok(guide.includes('.agents/plugins/' + bundle.pluginName + '/'));
    assert.ok(guide.includes('`@' + bundle.pluginName + '`'));
    assert.match(guide, /同一配对只启用下列一种 Sidecar/u);
    const [, standalone, bundled] = guide.split(/### (?:首选方式|兼容方式)/u);
    const modes = [
      [standalone, bundle.sidecarName, '~/.gemini/config/sidecars/' + bundle.sidecarName + '/'],
      [bundled, bundle.sidecarId, '~/.gemini/config/plugins/' + bundle.pluginName + '/sidecars/' + bundle.sidecarName + '/'],
    ];
    for (const [instructions, id, installed] of modes) {
      assert.ok(instructions.includes('`' + installed + '`'));
      assert.ok(instructions.includes('`' + id + '` 条目的 `enabled` 设为 `true`'));
      const runtime = '~/.gemini/antigravity/sidecar_data/' + id;
      for (const relative of ['/data/canvas-wake.json', '/logs/', '/events/']) {
        assert.ok(instructions.includes('`' + runtime + relative + '`'));
      }
      assert.ok(instructions.indexOf('先放配对数据') < instructions.indexOf('再启用 Sidecar'));
    }

    const registration = await json('scripts/canvas-registration.json');
    const mcp = (await json('mcp_config.json')).mcpServers;
    assert.deepEqual(Object.keys(mcp), ['c' + suffix]);
    assert.equal(mcp['c' + suffix].env.CANVAS_BRIDGE_TOKEN, registration.token);
    const wakeConfig = await json('canvas-wake.json');
    assert.equal(wakeConfig.mcpServerName, bundle.mcpServerName);
    const worker = await import(pathToFileURL(join(bundle.directory, 'sidecars', bundle.sidecarName, 'worker.mjs')));
    const config = worker.validateConfiguration(wakeConfig);
    const history = new Map();
    const sent = [];
    const wake = () => worker.pollOnce(config, history, { send: async (...target) => { sent.push(target); return 'accepted'; } });
    const conversationId = randomUUID();
    return { ...bundle, conversationId, registration, worker, wake, sent };
  }

  const left = await prepare(nodeIds[0]);
  const right = await prepare(nodeIds[1]);
  for (const key of ['pluginName', 'directory', 'mcpServerName', 'sidecarName', 'sidecarId']) assert.notEqual(left[key], right[key]);

  async function tool(owner, name, args) {
    const response = await api('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      { token: owner.registration.token });
    return JSON.parse(response.result.content[0].text);
  }

  const pairs = [[left, right], [right, left]];
  for (const [owner, other] of pairs) {
    const registration = { hookEventName: 'PreInvocation', conversationId: owner.conversationId,
      lastUserInput: '协作画布确认登记 ' + owner.registration.code };
    assert.deepEqual(await invokeHook(other.directory, registration), {});
    const acknowledged = await invokeHook(owner.directory, registration);
    assert.match(acknowledged.injectSteps[0].errorMessage.userMessage, /已登记/u);
    assert.equal(await owner.wake(), 'idle');
  }

  for (const [nodeIndex, [owner, other]] of pairs.entries()) {
    await api(bridge, { action: 'probe', nodeId: nodeIds[nodeIndex] }, { status: 202 });
    assert.equal(await owner.wake(), 'accepted');
    assert.equal(await other.wake(), 'idle');
    const [[target, deliveryId, mcpName]] = owner.sent;
    assert.equal(target, owner.conversationId);
    assert.equal(mcpName, owner.mcpServerName);
    const lastUserInput = owner.worker.buildWakeNotice(deliveryId, mcpName);
    const event = { hookEventName: 'PreInvocation', lastUserInput, conversationId: target };
    const ownInstruction = await invokeHook(owner.directory, event);
    assert.ok(ownInstruction.injectSteps[0].systemMessage.systemMessage.includes(mcpName));
    assert.deepEqual(await invokeHook(owner.directory, { ...event, invocationNum: 1 }), {});
    assert.deepEqual(await invokeHook(other.directory, event), {});
    assert.deepEqual(await invokeHook(antigravityTemplate, event), {});
    const use = (bundle, toolCall) => invokeHook(bundle.directory, { ...event, hookEventName: 'PreToolUse', toolCall });
    assert.equal((await use(owner, { name: 'write_file', args: {} })).decision, 'deny');
    assert.deepEqual(await use(other, { name: 'write_file', args: {} }), { decision: 'allow' });
    const rival = { name: 'mcp_' + other.mcpServerName + '_canvas_claim', args: { deliveryId } };
    assert.equal((await use(owner, rival)).decision, 'deny');
    assert.deepEqual(await use(other, rival), { decision: 'allow' });
    assert.deepEqual(await invokeHook(other.directory, { ...event, lastUserInput: '协作画布交付 ' + deliveryId }), {});

    const claim = await use(owner, { name: 'mcp_' + mcpName + '_canvas_claim', args: { deliveryId } });
    assert.equal(claim.decision, 'auto_approve');
    assert.notEqual(claim.overwrite.guardReceipt, undefined);
    const task = await tool(owner, 'canvas_claim', { deliveryId, ...claim.overwrite });
    assert.equal(task.kind, 'probe');
    assert.deepEqual(await invokeHook(owner.directory, { ...event, invocationNum: 2 }), {});
    assert.equal((await tool(other, 'canvas_claim', { deliveryId, conversationId: other.conversationId,
      guardReceipt: claim.overwrite.guardReceipt })).prompt, undefined);
    const marker = task.prompt.match(/CANVAS-CHECK-[A-F0-9]{16}$/u)[0];
    const complete = await use(owner, { name: 'call_mcp_tool', args: { ServerName: mcpName.replaceAll('-', '_'),
      ToolName: 'canvas_complete', Arguments: { deliveryId, text: marker } } });
    assert.equal(complete.decision, 'auto_approve');
    assert.deepEqual(await tool(owner, 'canvas_complete', complete.overwrite.Arguments), { accepted: true });
    assert.deepEqual(await invokeHook(owner.directory, { ...event, invocationNum: 3 }), { terminationBehavior: 'terminate' });
    assert.equal((await use(owner, { name: 'mcp_' + mcpName + '_canvas_claim', args: { deliveryId } })).decision, 'deny');
    assert.equal((await use(owner, { name: 'write_file', args: {} })).decision, 'deny');
  }

  const status = await api(bridge);
  assert.deepEqual(status.connections.map(connection => connection.probe.status), ['passed', 'passed']);
});
