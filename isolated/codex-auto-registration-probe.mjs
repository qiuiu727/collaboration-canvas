import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startServer } from '../src/server.mjs';
import {
  isolatedAuthConfig, openRpc, requireIsolatedProbeEnvironment, runIsolatedProbe,
} from './codex-generated-plugin-probe.mjs';

const exec = promisify(execFile);

async function probe(codex, candidate, pwsh) {
  const scratch = await requireIsolatedProbeEnvironment(candidate);
  assert.ok(path.isAbsolute(pwsh) && /^pwsh\.exe$/iu.test(path.basename(pwsh)) && (await stat(pwsh)).isFile());
  const version = await exec(pwsh, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { timeout: 6000, windowsHide: true });
  assert.equal(version.stdout.trim(), '7');
  process.env.PATH = path.dirname(pwsh) + path.delimiter + process.env.PATH;
  process.env.PATHEXT = '.COM;.EXE;.BAT;.CMD';

  const cwd = path.join(scratch, 'work space');
  const data = path.join(scratch, '本机画布');
  await Promise.all([cwd, data].map(directory => mkdir(directory)));

  let modelRequests = 0;
  const listener = createServer((request, response) => {
    if (request.url?.startsWith('/v1/')) modelRequests++;
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end('{"error":{"message":"隔离模型端点不生成内容。"}}');
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const origin = 'http://127.0.0.1:' + listener.address().port;
  const events = [];
  let app;
  let service;
  try {
    await writeFile(path.join(process.env.CODEX_HOME, 'config.toml'), [
      ...isolatedAuthConfig,
      'model = "canvas-local-no-model"',
      'model_provider = "canvas_probe"',
      '[analytics]',
      'enabled = false',
      '[features]',
      'hooks = true',
      'remote_models = false',
      '[model_providers.canvas_probe]',
      'name = "Canvas local probe"',
      'base_url = "' + origin + '/v1"',
      'wire_api = "responses"',
      'request_max_retries = 0',
      'stream_max_retries = 0',
      '',
    ].join('\n'), 'utf8');

    const desktopToken = randomUUID();
    const opened = [];
    service = await startServer({ dataDirectory: data, port: 0, desktopToken, openDirectory: directory => opened.push(directory) });
    const api = async (resource, payload, expected = 200) => {
      const response = await fetch(service.origin + resource, {
        method: payload ? 'POST' : 'GET',
        headers: { 'x-canvas-client': '1', 'x-canvas-desktop': desktopToken, 'content-type': 'application/json' },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      const value = await response.json();
      assert.equal(response.status, expected, value.error);
      return value;
    };
    const nodeId = 'codex-hook';
    const project = await api('/api/projects', {
      name: 'Codex 自动登记隔离验证',
      goal: '核对厂商钩子与本机协作画布',
      nodes: [{ id: nodeId, type: 'session', provider: 'codex', title: '隔离 Codex', x: 55, y: 55 }],
      edges: [],
    }, 201);
    const projectBridge = '/api/projects/' + project.id + '/bridge';
    const connection = async () => (await api(projectBridge)).connections.find(item => item.nodeId === nodeId);
    const market = await api(projectBridge, { action: 'prepare', nodeId, executable: codex }, 201);
    assert.equal(market.conversationId, null);
    assert.deepEqual(opened, [market.directory]);
    const { command: prompt } = market.registration;
    assert.match(prompt, /^协作画布确认登记 [0-9A-F]{16}$/u);
    const pluginDirectory = path.join(market.directory, 'plugins', market.pluginName);
    const marketplacePath = path.join(market.directory, '.agents', 'plugins', 'marketplace.json');
    const mcpServerName = 'canvas_bridge_' + market.marketplaceName.slice('canvas-local-'.length);
    await assert.rejects(stat(path.join(pluginDirectory, 'plugin.json')), { code: 'ENOENT' });
    assert.ok((await readFile(path.join(market.directory, '如何安装.md'), 'utf8')).includes(prompt));
    const { token } = JSON.parse(await readFile(path.join(pluginDirectory, 'scripts', 'canvas-registration.json'), 'utf8'));
    assert.ok(!JSON.stringify(market).includes(token), '桌面表单响应不得附带插件凭据。');

    const callCli = args => exec(codex, args, { cwd, timeout: 14000, windowsHide: true });
    const pluginId = market.pluginName + '@' + market.marketplaceName;
    await callCli(['plugin', 'marketplace', 'add', market.directory, '--json']);
    await callCli(['plugin', 'add', pluginId, '--json']);

    async function boot() {
      const server = openRpc(codex, cwd, ['app-server', '--listen', 'stdio://'], message => {
        if (['hook/completed', 'turn/completed', 'mcpServer/startupStatus/updated'].includes(message.method)) events.push(message);
      });
      await server.request('initialize', {
        clientInfo: { name: 'canvas_auto_register_probe', title: 'Canvas auto register probe', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      });
      server.notify('initialized');
      return server;
    }
    app = await boot();
    await app.request('plugin/install', { marketplacePath, pluginName: market.pluginName });
    const plugin = await app.request('plugin/read', { marketplacePath, pluginName: market.pluginName });
    assert.equal(plugin.plugin.summary.installed, true);
    assert.equal(plugin.plugin.summary.enabled, true);
    assert.deepEqual(plugin.plugin.mcpServers, [mcpServerName]);
    const getHooks = async () => {
      const listing = await app.request('hooks/list', { cwds: [cwd] });
      const owned = listing.data.flatMap(item => item.hooks).filter(item => item.pluginId === pluginId);
      assert.deepEqual(owned.map(hook => hook.eventName).sort(), ['preToolUse', 'userPromptSubmit', 'userPromptSubmit']);
      return owned;
    };
    const initial = await getHooks();
    assert.ok(initial.every(hook => hook.trustStatus === 'untrusted'));
    await app.request('config/batchWrite', {
      edits: [{ keyPath: 'hooks.state', value: Object.fromEntries(initial.map(hook => [hook.key, { trusted_hash: hook.currentHash }])), mergeStrategy: 'upsert' }],
      reloadUserConfig: true,
    });
    await app.close();
    app = await boot();
    assert.ok((await getHooks()).every(hook => hook.trustStatus === 'trusted'));
    const environment = await app.request('environment/info', { environmentId: 'local' });
    assert.equal(path.normalize(environment.shell.path).toLowerCase(), path.normalize(pwsh).toLowerCase());

    const createThread = async () => {
      const { thread } = await app.request('thread/start', { cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' });
      return thread.id;
    };
    async function submit(threadId, text) {
      const { turn } = await app.request('turn/start', { threadId, input: [{ type: 'text', text }] });
      for (let index = 0; index < 100; index++) {
        const done = events.find(event => event.method === 'turn/completed' && event.params.turn.id === turn.id);
        if (done) {
          const hooks = events.filter(event => event.method === 'hook/completed' && event.params.turnId === turn.id);
          assert.ok(hooks.length, '实测会话没有执行已信任的插件钩子。');
          return { status: done.params.turn.status, entries: hooks.flatMap(hook => hook.params.run.entries) };
        }
        await delay(75);
      }
      assert.fail('隔离登记轮次未完成。');
    }

    const session = await createThread();
    await app.request('config/mcpServer/reload');
    const mcp = await app.request('mcpServerStatus/list', { threadId: session });
    const activeTools = mcp.data.find(server => server.name === mcpServerName)?.tools;
    assert.deepEqual(Object.keys(activeTools || {}).sort(), ['canvas_claim', 'canvas_complete', 'canvas_register'],
      JSON.stringify({ discoveredNames: mcp.data.map(server => server.name), startup: events.filter(event => event.method.startsWith('mcpServer/')) }));
    const first = await submit(session, prompt);
    assert.equal(first.status, 'completed');
    assert.ok(first.entries.some(entry => entry.kind === 'feedback' && entry.text.includes('已登记')));
    assert.equal((await connection()).conversationId, session);
    assert.equal((await connection()).pluginSeen, true);
    assert.equal(modelRequests, 0);
    const reply = await app.request('mcpServer/tool/call', {
      threadId: session, server: mcpServerName, tool: 'canvas_register', arguments: { conversationId: session },
    });
    assert.equal(reply.isError, false);
    assert.deepEqual(JSON.parse(reply.content[0].text), { provider: 'codex', conversationId: session, registered: true });

    const other = await createThread();
    const conflict = await submit(other, prompt);
    assert.equal(conflict.status, 'completed');
    assert.ok(conflict.entries.some(entry => entry.kind === 'feedback' && entry.text.includes('不匹配')));
    assert.equal((await connection()).conversationId, session);
    assert.equal(modelRequests, 0);

    const ordinary = await submit(session, prompt + ' 后继续执行其他操作');
    assert.deepEqual(ordinary.entries, []);
    assert.equal((await connection()).conversationId, session);
    assert.equal(modelRequests, 1);
    assert.ok(!JSON.stringify(events).includes(token), '配对凭据不得出现在 Codex 事件。');
    console.log(JSON.stringify({
      installedWindowsCodex: true,
      initialTrust: initial[0].trustStatus,
      trustedInIsolatedAppServer: true,
      actualCanvasGeneratedAndRegisteredPackage: true,
      sameInstalledPackageMcpToolsInvoked: true,
      exactHostConversationIdReceived: true,
      registrationAndConflictNeverReachedModel: true,
      partialMatchDidNotRegister: true,
      pairingTokenAbsentFromCodexEvents: true,
    }, null, 2));
  } finally {
    await app?.close();
    await service?.close();
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
  }
}

if (process.argv[2] === '--inside') {
  await probe(process.argv[3], process.argv[4], process.argv[5]);
} else {
  await runIsolatedProbe(process.argv[2], fileURLToPath(import.meta.url), [process.argv[3]]);
}
