import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { handlePluginRpc } from '../src/integrations/bridge/bridge-http.mjs';
import { createPluginBridge } from '../src/integrations/bridge/plugin-bridge.mjs';

async function fixture(t, provider, { guarded = true } = {}) {
  const bridge = createPluginBridge({ wakeCodex: async () => {} });
  const projectId = 'isolated-project';
  const conversationId = randomUUID();
  const consumerId = randomUUID();
  const { token, wakeToken } = bridge.pair({
    projectId, nodeId: provider, provider, conversationId, guardRequired: guarded,
  });
  const authorization = 'Bearer ' + token;
  const wakeAuthorization = 'Bearer ' + wakeToken;
  const poll = () => bridge.pollWake(wakeAuthorization, { conversationId, consumerId, protocol: 2 });
  bridge.register(authorization, { conversationId });
  if (provider === 'antigravity') poll();

  const calls = [];
  const faults = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      calls.push(body);
      const fault = faults.shift();
      if (fault === 'http-error') return response.writeHead(503).end();
      const result = handlePluginRpc(bridge, request.headers.authorization, JSON.parse(body));
      if (fault === 'reset') return response.socket.destroy();
      const json = JSON.stringify(result);
      response.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(json),
        Connection: 'close',
      });
      return response.end(fault === 'truncate' ? json.slice(0, 8) : json);
    } catch (error) {
      if (!response.headersSent) response.writeHead(error.status || 500).end();
      else response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/integrations/bridge/canvas-mcp.mjs', import.meta.url))], {
    env: {
      SystemRoot: process.env.SystemRoot,
      CANVAS_BRIDGE_URL: 'http://127.0.0.1:' + server.address().port,
      CANVAS_BRIDGE_TOKEN: token,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    child.stdin.end();
    server.closeAllConnections();
    const serverClosed = once(server, 'close');
    server.close();
    await Promise.all([closed, serverClosed]);
    lines.close();
  });

  let nextId = 0;
  async function tool(name, args) {
    const id = ++nextId;
    const arrival = once(lines, 'line', { signal: AbortSignal.timeout(8500) });
    const input = JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    child.stdin.write(input + '\n');
    const [line] = await arrival;
    const answer = JSON.parse(line);
    assert.equal(answer.id, id);
    return answer;
  }

  async function startDelivery() {
    const deliveryId = randomUUID();
    const envelope = { id: deliveryId, projectId, to: { id: provider, provider }, mode: guarded ? 'real' : 'demo', kind: 'brief', prompt: '隔离任务' };
    const delivered = [];
    const result = bridge.transport(provider).deliver(envelope, { signal: controller.signal });
    const pending = result.then(value => { delivered.push(value); return value; });
    pending.catch(() => {});
    if (provider === 'antigravity') bridge.startWake(wakeAuthorization, { ...poll(), consumerId });
    else await Promise.resolve();
    const turnId = provider === 'antigravity' ? deliveryId : randomUUID();
    const turn = { deliveryId, conversationId, turnId };
    if (guarded) bridge.guardTurn(authorization, turn);
    function args(name, business = {}) {
      const arguments_ = { deliveryId, ...business };
      return guarded
        ? { ...arguments_, conversationId, ...bridge.authorizeTool(authorization, { ...turn, tool: name, arguments: arguments_ }) }
        : arguments_;
    }
    return { args, delivered, pending };
  }

  function claimDirectly(args) { return bridge.claim(authorization, args); }
  function completeDirectly(args) { return bridge.complete(authorization, args); }
  return { calls, faults, tool, startDelivery, claimDirectly, completeDirectly };
}

const reply = { text: '隔离结果\r\n保留字节 ', question: '核对范围？' };

for (const [provider, fault] of [['codex', 'reset'], ['antigravity', 'truncate']]) {
  test(provider + ' 的完成调用丢失响应时重传同一请求，只提交一次结果', async t => {
    const f = await fixture(t, provider);
    const task = await f.startDelivery();
    f.claimDirectly(task.args('canvas_claim'));
    f.faults.push(fault);

    const response = await f.tool('canvas_complete', task.args('canvas_complete', reply));
    assert.equal(response.result?.isError, false);
    assert.deepEqual(JSON.parse(response.result.content[0].text), { accepted: true });
    assert.deepEqual(await task.pending, reply);
    assert.deepEqual(task.delivered, [reply]);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0], f.calls[1]);
  });
}

test('领取原收据的响应丢失、完整 HTTP 错误及 MCP 错误均不重传', async t => {
  const f = await fixture(t, 'codex');
  const task = await f.startDelivery();
  const claim = task.args('canvas_claim');
  f.faults.push('reset');
  assert.equal((await f.tool('canvas_claim', claim)).error?.code, -32603);
  assert.equal(f.calls.length, 1);

  const complete = task.args('canvas_complete', reply);
  f.faults.push('http-error');
  assert.equal((await f.tool('canvas_complete', complete)).error?.code, -32603);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(task.delivered, []);

  const denied = await f.tool('canvas_complete', { ...complete, text: '变更后的内容' });
  assert.equal(denied.result?.isError, true);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.completeDirectly(complete), { accepted: true });
  assert.deepEqual(await task.pending, reply);
});

test('第二次完成响应也丢失时停止重传，画布保留唯一一次已接收的回复', async t => {
  const f = await fixture(t, 'antigravity');
  const task = await f.startDelivery();
  f.claimDirectly(task.args('canvas_claim'));
  f.faults.push('reset', 'truncate');

  const response = await f.tool('canvas_complete', task.args('canvas_complete', reply));
  assert.equal(response.error?.code, -32603);
  assert.deepEqual(await task.pending, reply);
  assert.deepEqual(task.delivered, [reply]);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0], f.calls[1]);
});

test('兼容配对缺少回合收据时照常完成，但连接中断不自动重传', async t => {
  const f = await fixture(t, 'codex', { guarded: false });
  const task = await f.startDelivery();
  f.claimDirectly(task.args('canvas_claim'));
  f.faults.push('reset');

  const response = await f.tool('canvas_complete', task.args('canvas_complete', reply));
  assert.equal(response.error?.code, -32603);
  assert.deepEqual(await task.pending, reply);
  assert.equal(f.calls.length, 1);
});
