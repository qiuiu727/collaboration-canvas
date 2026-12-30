import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildQueueArgs } from '../src/integrations/codex/scripts/queue-command.mjs';
import { startServer } from '../src/server.mjs';
import {
  isolatedAuthConfig, openRpc, requireIsolatedProbeEnvironment, runIsolatedProbe,
} from './codex-generated-plugin-probe.mjs';
import { startIsolatedControlSocket } from './codex-queue-resume-probe.mjs';
import { runDualProviderWorkflow } from './dual-provider-workflow.mjs';

const exec = promisify(execFile);
const completion = '隔离模拟模型只回传这条文字。';
const identity = { name: 'canvas_guard_probe', title: 'Canvas guarded turns probe', version: '0.1.0' };

function sse(response, index, item) {
  const id = 'canvas-probe-' + index;
  const events = [
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.done', item },
    { type: 'response.completed', response: { id, usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
  ];
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join(''));
}

function functionCall(payload, name, args, callId, knownMcpNamespace) {
  const parent = payload.tools.find(item => item.type === 'namespace' && item.tools?.some(tool => tool.name === name));
  const spec = parent?.tools.find(tool => tool.name === name)
    ?? payload.tools.find(tool => tool.name === name || tool.name?.endsWith('__' + name));
  assert.ok(spec || knownMcpNamespace, '回环模型未收到目标工具。' + name);
  return {
    type: 'function_call', name: spec?.name || name, ...(parent || knownMcpNamespace ? { namespace: parent?.name || knownMcpNamespace } : {}),
    call_id: callId, arguments: JSON.stringify(args),
  };
}

function assistantMessage(id) {
  return { type: 'message', id, role: 'assistant', content: [{ type: 'output_text', text: completion }] };
}

function latestDelivery(payload) {
  const messages = payload.input.filter(item => item.role === 'user');
  const matches = [...JSON.stringify(messages).matchAll(/协作画布交付 ([a-f0-9-]{36})/gu)];
  return matches.at(-1)?.[1];
}

function readToolPayload(value) {
  if (typeof value === 'string') {
    try { return readToolPayload(JSON.parse(value)); } catch { return null; }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = readToolPayload(item);
      if (found) return found;
    }
  }
  if (value && typeof value === 'object') {
    if (typeof value.prompt === 'string' || typeof value.accepted === 'boolean') return value;
    return readToolPayload(value.text ?? value.content);
  }
  return null;
}

function getToolReply(payload, callId) {
  const output = payload.input.find(item => item.call_id === callId && item.type.endsWith('_output'));
  const result = readToolPayload(output?.output);
  assert.ok(result, '宿主未收到真实工具回执 ' + callId);
  return result;
}

async function waitFor(check, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await check();
    if (value) return value;
    await delay(85);
  }
  return null;
}

async function probe(codex, candidate, pwsh, approvalProbe) {
  const completeRecovery = approvalProbe === '--complete-recovery';
  const nativeOnRequest = completeRecovery || approvalProbe === '--project-auto';
  const scratch = await requireIsolatedProbeEnvironment(candidate);
  assert.ok(path.isAbsolute(pwsh) && /^pwsh\.exe$/iu.test(path.basename(pwsh)) && (await stat(pwsh)).isFile());
  process.env.PATH = path.dirname(pwsh) + path.delimiter + process.env.PATH;
  process.env.PATHEXT = '.COM;.EXE;.BAT;.CMD';

  const cwd = path.join(scratch, '隔离 项目');
  const dataDirectory = path.join(scratch, '画布数据');
  await mkdir(cwd);
  let originalFiles = await readdir(cwd, { recursive: true });

  const fakeConversationId = randomUUID();
  const fakeReceipt = randomUUID();
  const otherDeliveryId = randomUUID();
  const modelRequests = [];
  const serverErrors = [];
  const events = [];
  const firstModelOutput = Promise.withResolvers();
  let app;
  let service;
  let deliveryId;
  let testMarker;
  let mcpNamespace;
  let dualModel;
  let bridgeBearer;
  let recoveryDelivery;
  const completionRequests = [];
  const completionGrants = [];

  async function proxyBridge(request, response, body, payload) {
    assert.ok(service && bridgeBearer && request.headers.authorization === bridgeBearer, '隔离代理只接收本次配对的请求。');
    const upstream = await fetch(service.origin + request.url, {
      method: 'POST', redirect: 'error', body,
      headers: { authorization: bridgeBearer, 'content-type': 'application/json' },
    });
    const bytes = await upstream.arrayBuffer();
    const tracked = recoveryDelivery && payload?.params?.arguments?.deliveryId === recoveryDelivery
      && payload.method === 'tools/call' && payload.params.name === 'canvas_complete';
    const authorized = recoveryDelivery && payload?.deliveryId === recoveryDelivery
      && request.url === '/bridge/authorize-tool' && payload.tool === 'canvas_complete';
    if (tracked) {
      const returned = readToolPayload(JSON.parse(Buffer.from(bytes)).result?.content);
      assert.ok(upstream.status === 200 && returned?.accepted === true, '原请求未在画布完成回传。');
      completionRequests.push({ body, receipt: payload.params.arguments.guardReceipt });
      // 先读完画布的成功响应，再主动断开真实 MCP 转发器的第一次连接。
      if (completionRequests.length === 1) return response.socket.destroy();
    }
    if (authorized) {
      assert.equal(upstream.status, 200);
      const { guardReceipt } = JSON.parse(Buffer.from(bytes));
      assert.ok(guardReceipt && payload.turnId, '隔离回合或授权收据缺失。');
      completionGrants.push({ turn: payload.turnId, receipt: guardReceipt });
    }
    return response.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json',
    }).end(Buffer.from(bytes));
  }

  function modelOutput(payload, step) {
    const shell = step === 1 || step === 6;
    if (shell || (!nativeOnRequest && step === 8)) {
      const shellName = payload.tools.some(tool => tool.name === 'exec_command') ? 'exec_command' : 'shell_command';
      const command = shell
        ? "Set-Content -LiteralPath '" + (step === 1 ? 'blocked-first.txt' : 'blocked-after.txt') + "' -Value 测试"
        : "Write-Output '普通回合继续'";
      const args = shellName === 'exec_command' ? { cmd: command } : { command };
      return functionCall(payload, shellName, args, shell ? 'denied-shell-' + step : 'ordinary-shell');
    }
    if (step === 2) {
      assert.ok(payload.tools.some(tool => tool.name === 'apply_patch'), '回环模型未收到 apply_patch。');
      return {
        type: 'custom_tool_call', name: 'apply_patch', call_id: 'denied-patch',
        input: '*** Begin Patch\n*** Add File: blocked-by-patch.txt\n+测试\n*** End Patch',
      };
    }
    if (step === 3) {
      assert.ok(payload.tools.some(tool => tool.type === 'tool_search' || tool.name === 'tool_search'));
      return {
        type: 'tool_search_call', call_id: 'canvas-tool-discovery', execution: 'client',
        arguments: { query: '协作画布 canvas_claim canvas_complete', limit: 2 },
      };
    }
    if (step === 4) {
      return functionCall(payload, 'canvas_claim', { deliveryId, conversationId: fakeConversationId, guardReceipt: fakeReceipt }, 'approved-claim', mcpNamespace);
    }
    if (step === 5) {
      testMarker = /CANVAS-CHECK-[A-F0-9]{16}/u.exec(JSON.stringify(payload.input))?.[0];
      assert.ok(testMarker, '回环模型未收到真实画布自检正文。');
      return functionCall(payload, 'canvas_complete', { deliveryId, text: testMarker }, 'approved-complete', mcpNamespace);
    }
    if (nativeOnRequest && step === 8) {
      return { type:'tool_search_call', call_id:'ordinary-register-discovery', execution:'client',
        arguments:{ query:'协作画布 canvas_register',limit:1 } };
    }
    if (nativeOnRequest && step === 9) {
      return functionCall(payload,'canvas_register',{ conversationId:fakeConversationId },'ordinary-register-wrong-thread',mcpNamespace);
    }
    return assistantMessage('canvas-proof-message-' + step);
  }

  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      const chunks = [];
      for await (const part of request) chunks.push(part);
      const body = Buffer.concat(chunks);
      const payload = JSON.parse(body.toString('utf8'));
      if (completeRecovery && ['/mcp', '/bridge/turn-guard', '/bridge/authorize-tool'].includes(request.url)) {
        await proxyBridge(request, response, body, payload);
        return;
      }
      assert.equal(request.url, '/v1/responses');
      modelRequests.push(payload);
      const step = modelRequests.length;
      if (dualModel) {
        sse(response, step, await dualModel(payload));
        return;
      }
      if (step === 1) {
        deliveryId = /协作画布交付 ([a-f0-9-]{36})/u.exec(JSON.stringify(payload.input))?.[1];
        assert.ok(deliveryId, '首个宿主回合未收到生产队列通知。');
        await firstModelOutput.promise;
      }
      sse(response, step, modelOutput(payload, step));
    } catch (error) {
      if (!error.status) serverErrors.push(completeRecovery ? (error.code || error.name) : error.message);
      response.writeHead(error.status || 500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const native = (args) => exec(codex, args, { cwd, timeout: 12000, windowsHide: true });
  try {
    await writeFile(path.join(process.env.CODEX_HOME, 'config.toml'), [
      ...isolatedAuthConfig,
      'model = "gpt-5.5"',
      'model_provider = "canvas_probe"',
      'web_search = "disabled"',
      ...(nativeOnRequest ? ['approval_policy = "on-request"'] : []),
      '[analytics]',
      'enabled = false',
      '[features]',
      'hooks = true',
      'remote_models = false',
      '[model_providers.canvas_probe]',
      'name = "Canvas isolated provider"',
      'base_url = "' + origin + '/v1"',
      'wire_api = "responses"',
      'request_max_retries = 0',
      'stream_max_retries = 0',
      ...(nativeOnRequest ? ['[projects.' + JSON.stringify(cwd) + ']','trust_level = "trusted"'] : []),
      '',
    ].join('\n'), 'utf8');
    const desktopToken = randomUUID();
    service = await startServer({ dataDirectory, port: 0, desktopToken, openDirectory: () => {} });
    async function api(resource, payload, expected = 200, method = payload ? 'POST' : 'GET') {
      const response = await fetch(service.origin + resource, {
        method,
        headers: { 'x-canvas-client': '1', 'x-canvas-desktop': desktopToken, 'content-type': 'application/json' },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      const result = await response.json();
      assert.equal(response.status, expected, result.error);
      return result;
    }
    async function boot() {
      const instance = openRpc(codex, cwd, ['app-server', '--listen', 'stdio://'], event => events.push(event));
      await instance.request('initialize', { clientInfo: identity, capabilities: { experimentalApi: true } });
      instance.notify('initialized');
      const environment = await instance.request('environment/info', { environmentId: 'local' });
      assert.equal(path.normalize(environment.shell.path).toLowerCase(), path.normalize(pwsh).toLowerCase());
      return instance;
    }
    app = await boot();
    const { thread: original } = await app.request('thread/start', {
      cwd, ephemeral: false, sandbox: 'read-only', approvalPolicy: nativeOnRequest ? 'on-request' : 'never',
    });
    const conversationId = original.id;
    await app.request('thread/inject_items', {
      threadId: conversationId, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '隔离专用工作会话。' }] }],
    });
    const node = { id: 'target', type: 'session', title: '隔离接收方', provider: 'codex', x: 80, y: 80 };
    const project = await api('/api/projects', {
      name: 'Codex 正式队列隔离验收', goal: '确认原生队列、宿主钩子和画布回执。', nodes: [node], edges: [],
    }, 201);
    const projectBridge = '/api/projects/' + project.id + '/bridge';
    const connection = async () => (await api(projectBridge)).connections.find(item => item.nodeId === node.id);
    const market = await api(projectBridge, { action: 'prepare', nodeId: node.id, conversationId, executable: codex }, 201);
    assert.equal(market.guardRequired, true);
    assert.equal(market.conversationId, conversationId);
    const mcpServerName = 'canvas_bridge_' + market.marketplaceName.slice('canvas-local-'.length);
    mcpNamespace = 'mcp__' + mcpServerName;
    const configPath = path.join(market.directory, 'plugins', market.pluginName, 'scripts', 'canvas-guard.json');
    const { token } = JSON.parse(await readFile(configPath, 'utf8'));
    if (completeRecovery) {
      const marker = path.join(await realpath(dataDirectory), '.canvas-service.json');
      const status = JSON.parse(await readFile(marker, 'utf8'));
      assert.equal(status.pid, process.pid);
      assert.equal(status.dataDirectory, service.dataDirectory);
      assert.equal(status.origin, service.origin);
      assert.match(service.origin, /^http:\/\/127\.0\.0\.1:\d{4,5}$/u);
      bridgeBearer = 'Bearer ' + token;
      await writeFile(marker, JSON.stringify({ ...status, origin }), 'utf8');
    }
    const pluginId = market.pluginName + '@' + market.marketplaceName;
    if (nativeOnRequest) {
      const directory = path.join(cwd,'.codex');
      await mkdir(directory);
      await writeFile(path.join(directory,'config.toml'),
        '[plugins.' + JSON.stringify(pluginId) + ']\nenabled = true\n','utf8');
      originalFiles = await readdir(cwd,{ recursive:true });
    }
    await native(['plugin', 'marketplace', 'add', market.directory, '--json']);
    await native(['plugin', 'add', pluginId, '--json']);
    await app.close();
    app = await boot();
    const getHooks = async () => {
      const listing = await app.request('hooks/list', { cwds: [cwd] });
      return listing.data[0].hooks.filter(item => item.pluginId === pluginId);
    };
    const hooks = await getHooks();
    assert.deepEqual(hooks.map(item => item.eventName).sort(), ['preToolUse', 'userPromptSubmit']);
    assert.ok(hooks.every(item => item.trustStatus === 'untrusted'));
    await app.request('config/batchWrite', {
      edits: [
        { keyPath: 'hooks.state', value: Object.fromEntries(hooks.map(item => [item.key, { trusted_hash: item.currentHash }])), mergeStrategy: 'upsert' },
        ...(!nativeOnRequest ? [{ keyPath: 'plugins', value: { [pluginId]: { mcp_servers: { [mcpServerName]: { tools: {
          canvas_claim: { approval_mode: 'approve' }, canvas_complete: { approval_mode: 'approve' },
        } } } } }, mergeStrategy: 'upsert' }] : []),
      ],
      reloadUserConfig: true,
    });
    await app.close();
    app = await boot();
    assert.ok((await getHooks()).every(item => item.trustStatus === 'trusted'));
    if (nativeOnRequest) {
      const value = await app.request('config/read',{ cwd,includeLayers:true });
      assert.equal(value.config.approval_policy,'on-request');
      assert.equal(value.config.plugins?.[pluginId]?.enabled,true);
      assert.equal(value.config.plugins?.[pluginId]?.mcp_servers?.[mcpServerName]?.tools,undefined);
      const userConfig = await readFile(path.join(process.env.CODEX_HOME,'config.toml'),'utf8');
      assert.doesNotMatch(userConfig,/approval_mode/u);
    }
    await app.request('thread/resume', { threadId: conversationId, cwd });
    const status = await app.request('mcpServerStatus/list', { threadId: conversationId });
    const available = status.data.find(item => item.name === mcpServerName);
    assert.deepEqual(Object.keys(available?.tools || {}).sort(), ['canvas_claim', 'canvas_complete', 'canvas_register']);

    const invoke = (tool, args) => app.request('mcpServer/tool/call', {
      threadId: conversationId, server: mcpServerName, tool, arguments: args,
    });
    const registered = await invoke('canvas_register', { conversationId });
    assert.equal(Boolean(registered.isError), false);
    const paired = await connection();
    assert.equal(paired.pluginSeen, true);
    const rebound = await api(projectBridge, { action: 'rebind-codex', nodeId: node.id, executable: codex });
    assert.equal(rebound.conversationId, conversationId);
    assert.equal(rebound.directory, paired.directory);
    assert.equal(rebound.pluginSeen, true);
    assert.equal(rebound.providerAvailable, true);
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).token === token, true);
    await app.close();
    app = undefined;
    app = await startIsolatedControlSocket(codex, scratch, cwd, { pwsh, identity, onNotification: event => events.push(event) });
    const environment = await app.request('environment/info', { environmentId: 'local' });
    assert.equal(path.normalize(environment.shell.path).toLowerCase(), path.normalize(pwsh).toLowerCase());
    assert.ok(!(await app.request('thread/loaded/list', {})).data.includes(conversationId));

    const { stdout: queueHelp } = await native(['queue', '--help']);
    const notice = (id) => buildQueueArgs({
      conversationId, deliveryId: id, registeredConversationIds: [conversationId], queueHelp, mcpServerName,
    })[4];
    async function submit(text) {
      const { turn } = await app.request('turn/start', { threadId: conversationId, input: [{ type: 'text', text }] });
      let done;
      for (let tries = 0; tries < 140 && !done; tries++) {
        done = events.find(event => event.method === 'turn/completed' && event.params.turn.id === turn.id);
        if (!done) await delay(85);
      }
      assert.equal(done?.params.turn.status, 'completed', JSON.stringify({
        error: done?.params.turn.error?.message, modelRequests: modelRequests.length, serverErrors,
      }));
      return turn.id;
    }

    if (completeRecovery) {
      const root = '/api/projects/' + project.id + '/runs';
      const exact = '隔离签名宿主回传\r\n保留空白  ';
      const steps = new Map();
      dualModel = async payload => {
        const id = latestDelivery(payload);
        const current = (await api(root + '/latest'))?.tasks.find(task => task.id === id);
        assert.ok(current, '回环模型收到未登记的派发。');
        const step = steps.get(id) || 0;
        steps.set(id, step + 1);
        const claimId = 'claim-' + id;
        const completionId = 'complete-' + id;
        const repeatId = 'repeat-' + id;
        if (step === 0) return {
          type: 'tool_search_call', call_id: 'tools-' + id, execution: 'client',
          arguments: { query: '协作画布 canvas_claim canvas_complete', limit: 2 },
        };
        if (step === 1) return functionCall(payload, 'canvas_claim', { deliveryId: id }, claimId, mcpNamespace);
        const text = current.kind === 'brief' ? exact : completion;
        const result = { deliveryId: id, text };
        if (step === 2) {
          assert.ok(getToolReply(payload, claimId).prompt === current.prompt);
          if (current.kind === 'brief') recoveryDelivery = id;
          return functionCall(payload, 'canvas_complete', result, completionId, mcpNamespace);
        }
        if (step === 3) {
          assert.deepEqual(getToolReply(payload, completionId), { accepted: true });
          if (current.kind === 'brief') return functionCall(payload, 'canvas_complete', result, repeatId, mcpNamespace);
        } else {
          assert.equal(step, 4);
          assert.deepEqual(getToolReply(payload, repeatId), { accepted: true });
        }
        return assistantMessage('finished-' + id);
      };
      const run = await api(root, { originId: node.id, mode: 'real' }, 201);
      const finished = await waitFor(async () => {
        const value = await api(root + '/' + run.id);
        return value.status === 'completed' ? value : null;
      });
      assert.ok(finished, '隔离真实运行没有完成。');
      assert.deepEqual(finished.tasks.map(task => task.kind), ['brief', 'summary']);
      assert.equal(finished.tasks[0].reply, exact);
      assert.equal(finished.events.filter(event => event.type === 'reply' && event.taskId === recoveryDelivery).length, 1);
      const nativeTurns = await waitFor(async () => {
        const { thread } = await app.request('thread/read', { threadId: conversationId, includeTurns: true });
        const turns = finished.tasks.map(task => thread.turns.find(turn => turn.status === 'completed'
          && JSON.stringify(turn).includes(JSON.stringify(notice(task.id)))));
        return turns.every(Boolean) ? turns : null;
      });
      assert.ok(nativeTurns, '签名宿主未结束两个派发回合。');
      const nativeCompletions = nativeTurns[0].items.filter(item => item.type === 'mcpToolCall' && item.tool === 'canvas_complete');
      assert.equal(nativeCompletions.length, 2);
      assert.ok(nativeCompletions.every(item => item.status === 'completed'
        && readToolPayload(item.result)?.accepted === true && item.arguments.text === exact));
      assert.equal(completionRequests.length, 3);
      assert.equal(completionGrants.length, 2);
      assert.ok(completionRequests[0].body.equals(completionRequests[1].body)
        && !completionRequests[0].body.equals(completionRequests[2].body));
      assert.ok(completionGrants.every(grant => grant.turn === nativeTurns[0].id
        && grant.receipt === completionRequests[0].receipt));
      assert.ok(completionRequests.every(request => request.receipt === completionRequests[0].receipt));
      assert.ok(!JSON.stringify(modelRequests).includes(token) && !JSON.stringify(events).includes(token));
      assert.deepEqual(serverErrors, []);
      console.log(JSON.stringify({
        nativeCodexReceiptRecovered: true, exactlyOneByteIdenticalTransportReplay: true,
        nativeSameTurnReauthorizedExactCompletion: true, replyEvents: 1, queuedTurns: nativeTurns.length,
        pairingBearerAbsentFromModelAndEvents: true,
      }, null, 2));
      return;
    }

    const waiting = await api(projectBridge, { action: 'probe', nodeId: node.id }, 202);
    assert.equal(waiting.status, 'waiting');
    const wakeObserved = await waitFor(async () => {
      const value = await connection();
      if (deliveryId && value?.probe?.wakeOutcome && value.probe.guardCheckedAt) return value.probe;
      return null;
    });
    assert.ok(wakeObserved, '生产 queue 唤醒或宿主核对未返回。' + JSON.stringify({
      probe: (await connection()).probe, modelRequests: modelRequests.length, serverErrors,
    }));
    assert.equal(wakeObserved.wakeOutcome, 'accepted', '生产 queue 未以退出码 0 且无警告完成。');
    assert.ok((await app.request('thread/loaded/list', {})).data.includes(conversationId));
    const queuedNotice = notice(deliveryId);
    assert.ok(JSON.stringify(modelRequests[0].input).includes(JSON.stringify(queuedNotice)));
    await app.request('thread/resume', { threadId: conversationId, cwd });
    firstModelOutput.resolve();
    const queuedTurn = await waitFor(async () => {
      const result = await app.request('thread/read', { threadId: conversationId, includeTurns: true });
      return result.thread.turns.find(turn => turn.status === 'completed' && JSON.stringify(turn).includes(JSON.stringify(queuedNotice)));
    });
    assert.ok(queuedTurn, '生产队列回合未完成。' + JSON.stringify({ probe: (await connection()).probe, modelRequests: modelRequests.length, serverErrors }));
    const guardedTurnId = queuedTurn.id;
    const guardedHooks = events.filter(event => event.method === 'hook/completed' && event.params.turnId === guardedTurnId);
    const denied = guardedHooks.filter(event => event.params.run.status === 'blocked');
    for (const call of ['denied-shell-1', 'denied-patch', 'denied-shell-6']) {
      assert.ok(denied.some(event => event.params.run.id.endsWith(':' + call)), '工具缺少阻断回执。' + call);
    }
    for (const filename of ['blocked-first.txt', 'blocked-by-patch.txt', 'blocked-after.txt']) {
      await assert.rejects(stat(path.join(cwd, filename)), { code: 'ENOENT' });
    }
    const passed = await waitFor(async () => {
      const value = await connection();
      return value.probe?.status === 'passed' && value;
    });
    assert.equal(passed?.probe.guarded, true, '画布未收到这轮带宿主凭据的实际回传。');
    assert.ok(passed.probe.guardCheckedAt && passed.evidence.lastClaimedAt && passed.evidence.lastCompletedAt);
    const claims = queuedTurn.items.filter(item => item.type === 'mcpToolCall' && item.tool === 'canvas_claim');
    const returns = queuedTurn.items.filter(item => item.type === 'mcpToolCall' && item.tool === 'canvas_complete');
    assert.equal(claims.length, 1);
    assert.equal(returns.length, 1);
    assert.equal(claims[0].status, 'completed');
    assert.equal(claims[0].arguments.conversationId, conversationId);
    assert.ok(claims[0].arguments.guardReceipt && claims[0].arguments.guardReceipt !== fakeReceipt);
    assert.equal(returns[0].status, 'completed');
    assert.equal(returns[0].arguments.text, testMarker);
    const replay = await invoke('canvas_claim', claims[0].arguments);
    assert.equal(Boolean(replay.isError), true);
    assert.ok(!JSON.stringify(replay.content).includes(testMarker), '已结束的任务仍可再次领取正文。');
    assert.ok(!JSON.stringify(modelRequests).includes(token));
    assert.ok(!JSON.stringify(events).includes(token));
    const discovery = modelRequests.flatMap(item => item.input).find(item => item.type === 'tool_search_output'
      && item.call_id === 'canvas-tool-discovery');
    const toolDiscovery = {
      passedLocalGuard: !denied.some(event => event.params.run.id.endsWith(':canvas-tool-discovery')),
      hooksRan: guardedHooks.some(event => event.params.run.id.endsWith(':canvas-tool-discovery')),
      foundCanvasTool: JSON.stringify(discovery?.tools || []).includes('canvas_claim'),
    };
    assert.ok(toolDiscovery.passedLocalGuard && toolDiscovery.foundCanvasTool);

    const manual = await submit('这是另一个独立普通回合。');
    const manualHooks = events.filter(event => event.method === 'hook/completed' && event.params.turnId === manual);
    if (nativeOnRequest) {
      const rejected = modelRequests.flatMap(item=>item.input)
        .find(item=>item.type.endsWith('_output') && item.call_id==='ordinary-register-wrong-thread');
      assert.match(JSON.stringify(rejected),/只适用于已配对的会话/u);
      assert.equal((await connection()).conversationId,conversationId);
      assert.ok(manualHooks.some(event=>event.params.run.id.endsWith(':ordinary-register-wrong-thread')
        && event.params.run.status==='completed'));
    } else {
      assert.ok(manualHooks.some(event => event.params.run.id.endsWith(':ordinary-shell') && event.params.run.status === 'completed'));
    }
    assert.equal((await connection()).probe.status, 'passed');

    const beforeFailure = modelRequests.length;
    const failedGuard = await submit(notice(otherDeliveryId));
    assert.equal(modelRequests.length, beforeFailure);
    assert.ok(events.some(event => event.method === 'hook/completed' && event.params.turnId === failedGuard
      && event.params.run.entries.some(entry => entry.kind === 'feedback' && entry.text.includes('本回合'))));
    const homes = await readdir(path.join(process.env.CODEX_HOME, 'plugins'), { recursive: true, withFileTypes: true });
    const stateFiles = homes.filter(entry => entry.isFile() && ['.scope', '.ready'].includes(path.extname(entry.name)));
    const privateState = await Promise.all(stateFiles.map(entry => readFile(path.join(entry.parentPath, entry.name), 'utf8')));
    assert.deepEqual(privateState.sort(), [deliveryId, deliveryId, otherDeliveryId].sort());
    assert.deepEqual(await readdir(cwd, { recursive: true }), originalFiles);
    const workflowOptions = {
      api, project, node, waitFor, setModel:handler => { dualModel = handler; },
      async waitForHostTurn(id) {
        const expectedNotice = JSON.stringify(notice(id));
        const completed = await waitFor(async () => {
          const { thread } = await app.request('thread/read', { threadId: conversationId, includeTurns: true });
          return thread.turns.find(turn => turn.status === 'completed' && JSON.stringify(turn).includes(expectedNotice));
        });
        assert.ok(completed, '隔离原生会话未完成汇总回合。');
      },
      modelFunctions:{
        makeCall:(payload, name, args, callId) => functionCall(payload,name,args,callId,mcpNamespace),
        makeMessage:assistantMessage, extractDelivery:latestDelivery, getToolReply,
      },
    };
    async function workflow(direct) {
      try { return await runDualProviderWorkflow({ ...workflowOptions, direct }); }
      catch (error) {
        throw new Error(error.message + '，回环模型诊断 ' + JSON.stringify(serverErrors), { cause:error });
      }
    }
    const templateWorkflow = await workflow(false);
    const directWorkflow = await workflow(true);
    assert.deepEqual(await readdir(cwd, { recursive: true }), originalFiles);
    assert.ok(!JSON.stringify(modelRequests).includes(token));
    assert.deepEqual(serverErrors, []);
    console.log(JSON.stringify({
      realCanvasServer: true, nativeQueueAcceptedWithExitZero: true, initialTargetUnloaded: true,
      existingPairReboundThroughDesktopApi: true,
      actualQueuedTurnOnExactSession: true, actualHostTurnScopeBound: true,
      shellAndPatchDenied: true, deniedAfterReplyStillGuarded: true,
      authorizedClaimAndComplete: true, modelPrefilledProofReplaced: true,
      independentManualTurnUnchanged: true, unconfirmedDeliveryDidNotReachModel: true,
      privateStateContainsOnlyDeliveryIds: true, pairingBearerAbsentFromModelAndEvents: true,
      nativeDeferredDiscovery: toolDiscovery,
      queueActualDrainObservedInThisProbe: true, endedDeliveryCannotBeClaimed: true,
      ...(nativeOnRequest && { projectAutoWithoutToolApprovalOverrides: true, nativeOnRequestGuardedRound: true,
        unoverriddenOrdinaryRegisterWrongUuidDenied: true }),
      dualProviderWorkflow: templateWorkflow,
      directProviderWorkflow: directWorkflow,
    }, null, 2));
  } finally {
    firstModelOutput.resolve();
    await app?.close();
    await service?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

if (process.argv[2] === '--inside') {
  try { await probe(process.argv[3], process.argv[4], process.argv[5], process.argv[6]); }
  catch (error) {
    if (process.argv[6] !== '--complete-recovery') throw error;
    const message = String(error?.message || '失败').replace(/[a-f0-9]{64}/giu, '[凭据已省略]');
    console.error('隔离回执验收未通过。' + message);
    process.exitCode = 1;
  }
}
else await runIsolatedProbe(process.argv[2], fileURLToPath(import.meta.url), process.argv.slice(3));
