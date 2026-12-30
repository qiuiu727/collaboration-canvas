import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { handlePluginRpc } from '../src/integrations/bridge/bridge-http.mjs';
import { createPluginBridge } from '../src/integrations/bridge/plugin-bridge.mjs';

const pluginRoot = fileURLToPath(new URL('./', import.meta.url));
const entryPoint = fileURLToPath(new URL('../src/integrations/bridge/canvas-mcp.mjs', import.meta.url));
const codex = process.argv[2];

function openRpc(executable, args, options, mcp = false) {
  const child = spawn(executable, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const exit = once(child, 'close');
  void exit.catch(() => {});
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 0;
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-1200); });
  const failPending = error => {
    for (const wait of pending.values()) wait.reject(error);
  };
  child.on('error', failPending);
  child.stdin.on('error', failPending);
  child.on('close', () => failPending(new Error('隔离子进程已退出。' + stderr)));
  lines.on('line', line => {
    const value = JSON.parse(line);
    const wait = pending.get(value.id);
    if (!wait) return;
    if (value.error) wait.reject(Object.assign(new Error(value.error.message), { code: value.error.code }));
    else wait.resolve(value.result);
  });

  function send(message) {
    child.stdin.write(JSON.stringify(mcp ? { jsonrpc: '2.0', ...message } : message) + '\n');
  }

  function request(method, params) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(method + ' 超过 12 秒。' + stderr));
      }, 12000);
      const finish = callback => result => {
        clearTimeout(timeout);
        pending.delete(id);
        callback(result);
      };
      pending.set(id, { resolve: finish(resolve), reject: finish(reject) });
      send({ id, method, params });
    });
  }

  return {
    request,
    notify: (method, params) => send({ method, params }),
    async close() {
      child.stdin.end();
      try { await exit; }
      finally { lines.close(); }
    }
  };
}

function toolValue(result, expectedError = false) {
  assert.equal(Boolean(result.isError), expectedError, JSON.stringify(result.content));
  const response = result.content.find(item => item.type === 'text');
  return JSON.parse(response.text);
}

async function main() {
  assert.ok(codex && path.isAbsolute(codex) && path.basename(codex).toLowerCase() === 'codex.exe', '需要本机 Codex 原生程序的绝对路径。');
  assert.ok((await stat(codex)).isFile());
  const probeBase = await realpath(pluginRoot);
  const disposable = await mkdtemp(path.join(probeBase, 'codex-app-server-'));
  const home = path.join(disposable, 'home');
  const cwd = path.join(disposable, 'workspace');
  const roaming = path.join(disposable, 'roaming');
  const local = path.join(disposable, 'local');
  const temp = path.join(disposable, 'temp');
  await Promise.all([home,cwd,roaming,local,temp].map(item => mkdir(item)));
  const descriptor = { provider: 'codex', projectId: 'offline-probe', nodeId: 'codex-node', conversationId: randomUUID() };
  const wakeNotices = [];
  const bridge = createPluginBridge({ wakeCodex: async (conversationId, deliveryId) => wakeNotices.push({ conversationId, deliveryId }) });
  const { token } = bridge.pair(descriptor);
  const httpMethods = [];
  const listener = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url !== '/mcp') {
        response.writeHead(404).end();
        return;
      }
      let body = '';
      for await (const chunk of request) body += chunk;
      const message = JSON.parse(body);
      const result = handlePluginRpc(bridge, request.headers.authorization, message);
      httpMethods.push(message.method);
      response.writeHead(result ? 200 : 202, { 'content-type': 'application/json' }).end(result ? JSON.stringify(result) : undefined);
    } catch (error) {
      response.writeHead(error.status || 500).end();
    }
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const env = {
    SystemRoot: process.env.SystemRoot,
    SystemDrive: process.env.SystemDrive,
    ComSpec: process.env.ComSpec,
    WINDIR: process.env.WINDIR,
    USERPROFILE: disposable,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    TEMP: temp,
    TMP: temp,
    CODEX_HOME: home,
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    ALL_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost',
    CANVAS_BRIDGE_URL: 'http://127.0.0.1:' + listener.address().port,
    CANVAS_BRIDGE_TOKEN: token,
  };
  const config = [
    '[mcp_servers.canvas_bridge]',
    'command = ' + JSON.stringify(process.execPath),
    'args = [' + JSON.stringify(entryPoint) + ']',
    'env_vars = ["CANVAS_BRIDGE_URL","CANVAS_BRIDGE_TOKEN"]',
    'required = true',
    '',
  ].join('\n');
  let app;
  let rawMcp;
  const control = new AbortController();
  try {
    await writeFile(path.join(home, 'config.toml'), config, 'utf8');
    app = openRpc(codex, ['app-server', '--listen', 'stdio://', '-c', 'analytics.enabled=false', '-c', 'features.remote_models=false'], { cwd, env });
    const info = await app.request('initialize', {
      clientInfo: { name: 'canvas_bridge_probe', title: 'Canvas bridge probe', version: '0.1.0' }
    });
    app.notify('initialized');
    const { thread } = await app.request('thread/start', { cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' });
    assert.ok(thread.id && thread.ephemeral);
    const status = await app.request('mcpServerStatus/list', { threadId: thread.id });
    const serverEntry = status.data.find(item => item.name === 'canvas_bridge');
    const expectedTools = ['canvas_claim', 'canvas_complete', 'canvas_register'];
    assert.deepEqual(Object.keys(serverEntry?.tools || {}).sort(), expectedTools);

    let directRpc = true;
    let tool = (name, args) => app.request('mcpServer/tool/call', {
      threadId: thread.id, server: 'canvas_bridge', tool: name, arguments: args,
    });
    try {
      const rejected = await tool('canvas_register', { conversationId: randomUUID() });
      assert.match(toolValue(rejected, true).error, /配对|编号|会话/);
    } catch (error) {
      if (error.code !== -32601) throw error;
      directRpc = false;
      rawMcp = openRpc(process.execPath, [entryPoint], { cwd: pluginRoot, env }, true);
      await rawMcp.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'canvas-probe', version: '0.1.0' } });
      rawMcp.notify('notifications/initialized');
      const { tools } = await rawMcp.request('tools/list', {});
      assert.deepEqual(tools.map(entry => entry.name).sort(), expectedTools);
      tool = (name, args) => rawMcp.request('tools/call', { name, arguments: args });
      const rejected = await tool('canvas_register', { conversationId: randomUUID() });
      assert.match(toolValue(rejected, true).error, /配对|编号|会话/);
    }

    const registered = toolValue(await tool('canvas_register', { conversationId: descriptor.conversationId }));
    assert.equal(registered.registered, true);
    assert.equal(registered.provider, 'codex');
    const delivery = {
      id: randomUUID(),
      projectId: descriptor.projectId,
      runId: randomUUID(),
      kind: 'dispatch',
      from: { id: 'source', title: '隔离发起方', provider: 'codex' },
      to: { id: descriptor.nodeId, title: '隔离 Codex', provider: 'codex' },
      prompt: '本机验收提示词\r\n保留换行和中文原文。'
    };
    const receipts = [];
    const result = bridge.transport('codex').deliver(delivery, {
      signal: control.signal,
      onReceived: () => receipts.push('receive'),
      onProcessing: () => receipts.push('processing')
    });
    void result.catch(() => {});
    const claimed = toolValue(await tool('canvas_claim', { deliveryId: delivery.id }));
    assert.equal(claimed.prompt, delivery.prompt);
    const text = '隔离验收的 MCP 回执。';
    const question = '需确认方案范围吗？';
    const complete = toolValue(await tool('canvas_complete', { deliveryId: delivery.id, text, question }));
    assert.deepEqual(complete, { accepted: true });
    assert.deepEqual(await result, { text, question });
    assert.deepEqual(receipts, ['receive', 'processing']);
    assert.deepEqual(wakeNotices, [{ conversationId: descriptor.conversationId, deliveryId: delivery.id }]);
    assert.ok(httpMethods.includes('tools/list'));
    await app.request('thread/unsubscribe', { threadId: thread.id });

    console.log(JSON.stringify({
      platform: info.platformOs,
      appServerEphemeralThread: true,
      appServerDiscoveredTools: expectedTools,
      appServerDirectToolRpc: directRpc ? 'supported-and-verified' : 'unavailable-in-this-build',
      receiptTransport: directRpc ? 'app-server-tool-rpc' : 'same-packaged-stdio-relay',
      generatedPairRegistered: true,
      promptMatchedExactly: true,
      bridgeReceiptVerified: true,
      queuedRealSession: false,
      modelTurnSent: false,
    }, null, 2));
  } finally {
    control.abort(new Error('隔离验收结束。'));
    await rawMcp?.close();
    await app?.close();
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
    const checked = await realpath(disposable);
    assert.equal(path.dirname(checked), probeBase);
    assert.match(path.basename(checked), /^codex-app-server-[a-zA-Z0-9]{6}$/);
    await rm(checked, { recursive: true, force: true });
  }
}

await main();
