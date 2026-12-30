import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer as createTcpServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { buildQueueArgs } from '../src/integrations/codex/scripts/queue-command.mjs';
import { isolatedAuthConfig, openRpc, requireIsolatedProbeEnvironment, runIsolatedProbe } from './codex-generated-plugin-probe.mjs';

const exec = promisify(execFile);
const clientInfo = { name: 'canvas_queue_probe', title: 'Canvas queue probe', version: '0.1.0' };
const baseParams = { sandbox: 'read-only', approvalPolicy: 'never' };

async function initialize(app, identity = clientInfo) {
  await app.request('initialize', { clientInfo: identity, capabilities: { experimentalApi: true } });
  app.notify('initialized');
}

async function observe(check, attempts = 45) {
  for (let index = 0; index < attempts; index++) {
    const result = await check();
    if (result) return result;
    await delay(110);
  }
  return null;
}

async function connectControlSocket(codex, cwd, socket, onNotification) {
  let adapter;
  let adapterExit;
  let tunnel;
  const server = createTcpServer(connection => {
    server.close();
    tunnel = connection;
    adapter = spawn(codex, ['app-server', 'proxy', '--sock', socket], {
      cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    adapterExit = once(adapter, 'close');
    void adapterExit.catch(() => {});
    adapter.on('error', () => tunnel.destroy());
    adapter.stdin.on('error', () => tunnel.destroy());
    tunnel.on('error', () => adapter.stdin.end());
    tunnel.pipe(adapter.stdin);
    adapter.stdout.pipe(tunnel);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const websocket = new WebSocket('ws://127.0.0.1:' + server.address().port + '/rpc');
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('隔离 WebSocket 握手超时。')), 3500);
      websocket.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
      websocket.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('隔离 WebSocket 握手失败。')); }, { once: true });
    });
  } catch (error) {
    if (server.listening) server.close();
    tunnel?.destroy();
    adapter?.stdin.end();
    await adapterExit;
    throw error;
  }
  const pending = new Map();
  let requestId = 0;
  websocket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const complete = pending.get(message.id);
    if (complete) complete(message);
    else if (message.method && message.id === undefined) onNotification(message);
  });
  return {
    notify: (method, params) => websocket.send(JSON.stringify({ method, params })),
    request(method, params) {
      const id = ++requestId;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error(method + ' 在隔离套接字上没有响应。'));
        }, 12000);
        pending.set(id, message => {
          clearTimeout(timeout);
          pending.delete(id);
          if (message.error) reject(new Error(message.error.code + ' ' + message.error.message));
          else resolve(message.result);
        });
        websocket.send(JSON.stringify({ id, method, params }));
      });
    },
    async close() {
      websocket.close();
      tunnel.destroy();
      adapter.stdin.end();
      await adapterExit;
    },
  };
}

export async function startIsolatedControlSocket(codex, scratch, cwd, { pwsh, identity, onNotification = () => {} } = {}) {
  await requireIsolatedProbeEnvironment(scratch, { pwsh });
  const socket = path.join(process.env.CODEX_HOME, 'app-server-control', 'app-server-control.sock');
  assert.ok(Buffer.byteLength(socket) + 1 < 108, '隔离套接字路径超过 Windows 限制。');
  const host = spawn(codex, ['app-server', '--listen', 'unix://'], {
    cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  host.stderr.setEncoding('utf8').on('data', part => { stderr = (stderr + part).slice(-1500); });
  const hostExit = once(host, 'close');
  void hostExit.catch(() => {});
  let lastError;
  let client;
  async function close() {
    try { await client?.close(); }
    finally {
      if (host.exitCode === null) host.kill();
      await hostExit;
    }
  }
  try {
    client = await observe(async () => {
      if (host.exitCode !== null) return false;
      let proxy;
      try {
        proxy = await connectControlSocket(codex, cwd, socket, onNotification);
        await initialize(proxy, identity);
        return proxy;
      } catch (error) {
        lastError = error.message;
        await proxy?.close();
        return false;
      }
    }, 8);
    assert.ok(client, '未连接隔离 App Server 控制套接字。' + stderr + (lastError || ''));
    return { ...client, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function probe(codex, candidate) {
  const scratch = await requireIsolatedProbeEnvironment(candidate);
  const cwd = path.join(scratch, 'workspace');
  const home = process.env.CODEX_HOME;
  assert.equal(process.env.CANVAS_MISSING_PROBE_KEY, undefined);
  await mkdir(cwd);
  await writeFile(path.join(home, 'config.toml'), [
    ...isolatedAuthConfig,
    'model = "canvas-isolated-no-model"',
    'model_provider = "canvas_validation"',
    '[analytics]',
    'enabled = false',
    '[features]',
    'remote_models = false',
    '[model_providers.canvas_validation]',
    'name = "Canvas offline validation"',
    'base_url = "http://127.0.0.1:1/v1"',
    'env_key = "CANVAS_MISSING_PROBE_KEY"',
    'wire_api = "responses"',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    '',
  ].join('\n'), 'utf8');

  let source;
  let proxy;
  try {
    source = openRpc(codex, cwd);
    await initialize(source);
    const { thread } = await source.request('thread/start', { cwd, ...baseParams, ephemeral: false });
    assert.equal(thread.ephemeral, false);
    const target = thread.id;
    const seed = '隔离任务队列验收会话 ' + randomUUID();
    await source.request('thread/inject_items', {
      threadId: target, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: seed }] }],
    });
    const { thread: disconnectedTarget } = await source.request('thread/start', { cwd, ...baseParams, ephemeral: false });
    await source.request('thread/inject_items', {
      threadId: disconnectedTarget.id, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '无共享宿主隔离验收。' }] }],
    });
    await source.close();
    source = undefined;

    const { stdout: help } = await exec(codex, ['queue', '--help'], { cwd, windowsHide: true, timeout: 6000 });
    const offlineArgs = buildQueueArgs({
      conversationId: disconnectedTarget.id,
      deliveryId: randomUUID(),
      registeredConversationIds: [disconnectedTarget.id],
      queueHelp: help,
    });
    const disconnected = await exec(codex, offlineArgs, { cwd, windowsHide: true, timeout: 14000 })
      .then(result => ({ exitCode: 0, ...result }))
      .catch(error => ({ exitCode: error.code, stdout: error.stdout, stderr: error.stderr }));
    const queuedOutput = /^Queued message (\S+) for thread /u.exec(disconnected.stdout?.trimStart() || '');
    const stderrPrefix = /^Warning: message was queued, but could not resume thread /mu.exec(disconnected.stderr || '')?.[0];
    assert.equal(disconnected.exitCode, 0);
    assert.ok(queuedOutput && stderrPrefix);
    assert.match(disconnected.stderr, /start a local daemon or specify a server with --remote/u);

    proxy = await startIsolatedControlSocket(codex, scratch, cwd);
    const before = await proxy.request('thread/loaded/list', {});
    assert.ok(!before.data.includes(target));
    assert.ok(!before.data.includes(disconnectedTarget.id));
    const storedOffline = await proxy.request('thread/queue/list', { threadId: disconnectedTarget.id });
    assert.ok(storedOffline.data.some(item => item.id === queuedOutput[1]
      && item.input.some(input => input.type === 'text' && input.text === offlineArgs[4])));

    const deliveryId = randomUUID();
    const mcpServerName = 'canvas_bridge_0123456789abcdef';
    const routedNotice = '协作画布交付 ' + deliveryId + '\n请使用 MCP 服务 ' + mcpServerName + ' 的 canvas_claim 领取该任务。';
    const options = {
      conversationId: target, deliveryId, registeredConversationIds: [target], queueHelp: help,
    };
    assert.deepEqual(buildQueueArgs(options), ['queue', '--thread', target, '--message', '协作画布交付 ' + deliveryId, '--resume']);
    for (const invalid of [null, '', 'canvas_bridge', 'canvas_bridge_0123456789abcdeF', mcpServerName + '\n']) {
      assert.throws(() => buildQueueArgs({ ...options, mcpServerName: invalid }), /服务名无效/u);
    }
    const args = buildQueueArgs({ ...options, mcpServerName });
    assert.deepEqual(args, ['queue', '--thread', target, '--message', routedNotice, '--resume']);
    const queued = await exec(codex, args, { cwd, windowsHide: true, timeout: 14000 });
    assert.match(queued.stdout, /queued/i);
    assert.doesNotMatch(queued.stderr, /warning|warn:/i);
    const resumed = await observe(async () => (await proxy.request('thread/loaded/list', {})).data.includes(target));
    assert.ok(resumed, '队列返回后，未观察到隔离目标会话重新加载。');
    const recorded = await observe(async () => {
      const value = await proxy.request('thread/read', { threadId: target, includeTurns: true });
      return JSON.stringify(value).includes(JSON.stringify(routedNotice));
    });
    assert.ok(recorded, '已恢复的隔离会话未原样记录包含服务名的完整派发通知。');

    console.log(JSON.stringify({
      isolatedControlSocket: true,
      initialTargetUnloaded: true,
      commandAcceptedQueue: true,
      resumeWarning: false,
      exactTargetLoadedAfterResume: true,
      exactQueuedNoticeVisibleInThread: true,
      exactPairedMcpServerInNotice: true,
      legacyNoticeAndStrictServiceNameValidated: true,
      disconnectedQueue: {
        exitCode: disconnected.exitCode, stdoutPrefix: 'Queued message', stderrPrefix: stderrPrefix.trim(),
        requestedLocalDaemonOrRemote: true, remainedQueuedUnloaded: true,
      },
      modelProvider: 'offline-missing-key',
      appServerTurnStartCalled: false,
    }, null, 2));
  } finally {
    await source?.close();
    await proxy?.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === '--inside') await probe(process.argv[3], process.argv[4]);
  else await runIsolatedProbe(process.argv[2], fileURLToPath(import.meta.url));
}
