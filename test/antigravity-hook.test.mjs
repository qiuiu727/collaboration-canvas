import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageRoot = fileURLToPath(new URL('../src/integrations/antigravity/', import.meta.url));
const hooks = JSON.parse(readFileSync(new URL('../src/integrations/antigravity/hooks.json', import.meta.url), 'utf8'));
const current = 'abcdef00-1234-4abc-8def-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const delivery = '00000000-0000-4000-8000-000000000003';

function runHook(event, phase = event.hookEventName) {
  const definition = hooks['canvas-session'][phase][0];
  const handler = definition.hooks?.[0] || definition;
  assert.equal(handler.command, 'node ./scripts/canvas-hook.mjs');
  const child = spawnSync(process.execPath, ['./scripts/canvas-hook.mjs'], {
    cwd: packageRoot,
    encoding: 'utf8',
    input: JSON.stringify(event),
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test('登记、领取及回传工具使用钩子中的当前会话 UUID', () => {
  assert.equal(hooks['canvas-session'].PreToolUse[0].matcher, '*');
  for (const name of ['canvas_register', 'mcp_collab-canvas_canvas_canvas_claim', 'mcp__collab-canvas_canvas__canvas_complete']) {
    assert.deepEqual(runHook({
      hookEventName: 'PreToolUse',
      conversationId: current.toUpperCase(),
      toolCall: { name, args: { deliveryId: delivery, conversationId: other } },
    }), { decision: 'allow', overwrite: { conversationId: current } });
  }
  assert.equal(runHook({
    hookEventName: 'PreToolUse',
    toolCall: { name: 'canvas_claim', args: { conversationId: other } },
  }).decision, 'deny');
});

test('懒加载的协作画布工具保留任务参数，也不影响其他 MCP 服务器', () => {
  const args = {
    ServerName: 'collab-canvas_canvas',
    ToolName: 'canvas_complete',
    Arguments: { deliveryId: delivery, text: '测试结果', conversationId: other },
  };
  const event = { hookEventName: 'PreToolUse', conversationId: current, toolCall: { name: 'call_mcp_tool', args } };
  assert.deepEqual(runHook(event), {
    decision: 'allow',
    overwrite: { Arguments: { deliveryId: delivery, text: '测试结果', conversationId: current } },
  });
  assert.deepEqual(runHook({
    ...event, toolCall: { ...event.toolCall, args: { ...args, ServerName: 'unrelated' } },
  }), { decision: 'allow' });
  assert.equal(runHook({ ...event, conversationId: 'invalid' }).decision, 'deny');
});

test('只在用户主动查询或登记时注入当前会话编号', () => {
  const event = { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: current };
  assert.deepEqual(runHook({ ...event, lastUserInput: '/collab-canvas 显示会话编号' }), {
    injectSteps: [{ systemMessage: { systemMessage: '当前 Antigravity 会话编号由本机插件读取为 ' + current } }],
  });
  assert.deepEqual(runHook({ ...event, lastUserInput: '用户正在讨论设计' }), {});
  assert.deepEqual(runHook({ ...event, invocationNum: 1, lastUserInput: '@collab-canvas 登记' }), {});
});

const registrationCode = '1A2B3C4D5E6F7089';
const registrationToken = '0123456789abcdef'.repeat(4);
const registrationInput = {
  hookEventName: 'PreInvocation',
  lastUserInput: '协作画布确认登记 ' + registrationCode,
  invocationNum: 5,
  conversationId: current,
  transcriptPath: '禁止读取这里的测试历史',
};

async function hookFixture(t, responses, prefix = '.antigravity-registration-') {
  const directory = mkdtempSync(join(fileURLToPath(new URL('./', import.meta.url)), prefix));
  const scripts = join(directory, 'scripts');
  const marker = join(directory, 'service.json');
  const config = join(scripts, 'canvas-registration.json');
  const guard = join(scripts, 'canvas-guard.json');
  const names = ['canvas-hook.mjs', 'canvas-registration.mjs', 'canvas-local-bridge.mjs', 'canvas-route.mjs'];
  mkdirSync(scripts);
  for (const name of names) copyFileSync(join(packageRoot, 'scripts', name), join(scripts, name));
  const requests = [];
  const server = createServer(async (request, response) => {
    const body = [];
    for await (const chunk of request) body.push(chunk);
    requests.push({ method: request.method, path: request.url, token: request.headers.authorization,
      body: JSON.parse(Buffer.concat(body).toString('utf8')) });
    const { status, value } = responses.shift() || { status: 400 };
    response.writeHead(status, { 'content-type': 'application/json', location: '/redirect-target' });
    response.end(JSON.stringify(value || { failure: '不显示远端文本或秘密' }));
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    for (const name of names) rmSync(join(scripts, name), { force: true });
    rmSync(config, { force: true });
    rmSync(guard, { force: true });
    rmSync(marker, { force: true });
    rmdirSync(scripts);
    rmdirSync(directory);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  writeFileSync(marker, JSON.stringify({ app: 'collaboration-canvas', desktop: true, origin }));
  const setToken = token => writeFileSync(config, JSON.stringify({ origin: 'http://127.0.0.1:1', marker, token, code: registrationCode }));
  const enableGuard = (fields = {}) => writeFileSync(guard, JSON.stringify({ origin: 'http://127.0.0.1:1', marker, token: registrationToken, ...fields }));
  const enableConnector = () => {
    enableGuard({ pairingConnector: true });
    writeFileSync(join(scripts, 'canvas-route.mjs'), 'export const bundleRoute = { pairingConnector: true, pluginName: "canvas-test-connector" };\n');
  };
  setToken(registrationToken);
  async function invoke(event) {
    const child = spawn(process.execPath, ['./scripts/canvas-hook.mjs'], {
      cwd: directory, windowsHide: true,
      env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const closed = once(child, 'close');
    child.stdin.end(JSON.stringify(event));
    const output = [];
    for await (const piece of child.stdout) output.push(piece);
    assert.deepEqual(await closed, [0, null]);
    return JSON.parse(Buffer.concat(output).toString('utf8'));
  }
  return { invoke, requests, setToken, enableGuard, enableConnector, directory };
}

function displayed(result) {
  assert.equal(result.terminationBehavior, 'terminate');
  const message = result.injectSteps[0].errorMessage.userMessage;
  assert.doesNotMatch(message, /不显示远端文本|1A2B3C4D5E6F7089/u);
  assert.equal(message.includes(registrationToken), false);
  return message;
}

test('精确确认登记只把当前宿主会话编号和本包编号发给回环服务', async t => {
  const { invoke, requests, setToken } = await hookFixture(t, [
    { status: 200, value: { provider: 'antigravity', registered: true, conversationId: current } },
  ]);
  for (const event of [
    { ...registrationInput, lastUserInput: '请解释 ' + registrationInput.lastUserInput },
    { ...registrationInput, lastUserInput: '协作画布确认登记 ' + registrationCode.toLowerCase() },
    { ...registrationInput, lastUserInput: '协作画布确认登记 FFFFFFFFFFFFFFFF' },
    { ...registrationInput, hookEventName: 'SessionStart' },
  ]) assert.deepEqual(await invoke(event), {});
  assert.match(displayed(await invoke({ ...registrationInput, conversationId: '无效编号' })), /尚未提供/u);
  for (const malformed of ['z'.repeat(64), 'a'.repeat(63)]) {
    setToken(malformed);
    assert.match(displayed(await invoke(registrationInput)), /有效的配对令牌/u);
  }
  assert.deepEqual(requests, []);

  setToken(registrationToken);
  assert.match(displayed(await invoke({ ...registrationInput, conversationId: current.toUpperCase() })), /已登记/u);
  assert.deepEqual(requests, [{ method: 'POST', path: '/bridge/register-conversation',
    token: 'Bearer ' + registrationToken, body: { code: registrationCode, conversationId: current } }]);
});

test('登记失败只显示固定原因，拒收不同会话的成功回执，也不跟随重定向', async t => {
  const { invoke, requests } = await hookFixture(t, [
    { status: 401 }, { status: 403 }, { status: 409 }, { status: 423 }, { status: 410 }, { status: 302 },
    { status: 200, value: { provider: 'antigravity', registered: true, conversationId: other } },
  ]);
  for (const message of [/令牌已失效/u, /未获授权/u, /另一个会话/u, /先结束该次运行.*重新发送这条登记短语/u,
    /已过期/u, /未完成/u, /回执无效/u]) {
    assert.match(displayed(await invoke(registrationInput)), message);
  }
  assert.deepEqual(requests.map(request => request.path), Array(7).fill('/bridge/register-conversation'));
});

test('项目插件中的显式 @协作 只提交当前会话、模型和配对正文', async t => {
  const receipt = { provider: 'antigravity', requested: true, conversationId: current };
  const { invoke, requests, enableGuard } = await hookFixture(t, [
    { status: 200, value: receipt }, { status: 200, value: receipt },
  ]);
  const event = { hookEventName:'PreInvocation', invocationNum:0, conversationId:current.toUpperCase(),
    lastUserInput:'@协作', workspacePaths:['D:\\独立测试工作区'], modelName:'gemini-4-neon-xhigh',
    transcriptPath:'禁止读取测试历史', cwd:'不能用工作目录冒充工作区' };
  assert.deepEqual(await invoke(event), {});
  enableGuard();
  assert.deepEqual(await invoke(event), {});
  enableGuard({ pairingConnector: true });
  for (const lastUserInput of ['请解释 @协作', ' @协作', '@协作画布', '“@协作”', '引用 @协作 后继续工作']) {
    assert.deepEqual(await invoke({ ...event, lastUserInput }), {});
  }
  assert.deepEqual(await invoke({ ...event, invocationNum:1 }), {});
  assert.deepEqual(await invoke({ ...event, hookEventName:'PreToolUse' }), { decision:'allow' });
  assert.match(displayed(await invoke({ ...event, conversationId:'无效编号' })), /当前会话编号/u);
  assert.match(displayed(await invoke({ ...event, lastUserInput:'@协作 ' + '甲'.repeat(6001) })), /6000/u);
  enableGuard({ pairingConnector: true, token: 'invalid' });
  assert.match(displayed(await invoke(event)), /配对配置无效/u);
  assert.deepEqual(requests, []);
  enableGuard({ pairingConnector: true });
  assert.match(displayed(await invoke({ ...event, lastUserInput:'@协作 \t' })), /配对申请。请回到协作画布确认/u);
  assert.match(displayed(await invoke({ ...event, lastUserInput:'@协作  执行隔离测试\n只提交草稿' })), /配对申请和提示词/u);
  const base = { conversationId:current, workspacePaths:event.workspacePaths, model:event.modelName };
  assert.deepEqual(requests, [base, { ...base, prompt:'执行隔离测试\n只提交草稿' }].map(body => ({
    method:'POST', path:'/bridge/request-antigravity-pairing', token:'Bearer ' + registrationToken, body,
  })));
});

test('项目插件等待画布确认，只接受当前会话的回执并跳过不属于此插件的配对', async t => {
  const ignored = { provider:'antigravity', conversationId:current, ignored:true };
  const { invoke, requests, enableGuard } = await hookFixture(t, [
    { status: 410 }, { status: 403 }, { status: 302 },
    { status: 200, value:{ provider:'antigravity', requested:true, conversationId:other } },
    { status: 200, value:ignored },
  ]);
  enableGuard({ pairingConnector:true });
  const event = { hookEventName:'PreInvocation', invocationNum:0, conversationId:current, lastUserInput:'@协作' };
  for (const pattern of [/没有有效的配对邀请/u, /不属于配对所用/u, /未能提交配对申请/u, /回执无效/u]) {
    assert.match(displayed(await invoke(event)), pattern);
  }
  assert.deepEqual(await invoke(event), {});
  assert.deepEqual(requests.map(request => request.path), Array(5).fill('/bridge/request-antigravity-pairing'));
});

test('反重力插件提及格式只接受本插件目录，兼容文件 URL 和路径里的括号', async t => {
  const receipt = { provider: 'antigravity', requested: true, conversationId: current };
  const { invoke, requests, enableConnector, directory } = await hookFixture(t, [
    { status: 200, value: receipt }, { status: 200, value: receipt },
  ], '.antigravity-registration-(提及)-');
  const event = { hookEventName:'PreInvocation', invocationNum:0, conversationId:current,
    workspacePaths:[directory], modelName:'隔离验收模型' };
  const chip = path => '[协作](plugin;' + path + ')';
  assert.deepEqual(await invoke({ ...event, lastUserInput:chip(directory) }), {});
  enableConnector();
  for (const lastUserInput of [chip(join(directory, 'other')), chip('other'),
    '[协作](file;' + directory + ')', '[同名文件](plugin;' + directory + ')',
    '引用 ' + chip(directory), chip(pathToFileURL(directory).href + '?other=1'),
  ]) assert.deepEqual(await invoke({ ...event, lastUserInput }), {});
  assert.deepEqual(requests, []);

  const platformPath = process.platform === 'win32' ? directory.toUpperCase().replaceAll('\\', '/') : directory;
  assert.match(displayed(await invoke({ ...event, lastUserInput:chip(platformPath) })), /配对申请。请回到/u);
  assert.match(displayed(await invoke({
    ...event, lastUserInput:chip(pathToFileURL(directory).href) + '下一步画一个草图（测试）',
  })), /配对申请和提示词/u);
  assert.deepEqual(requests.map(request => request.body.prompt), [undefined, '下一步画一个草图（测试）']);
});

test('Antigravity 只拦截本包精确开始命令，确认请求不启动模型回合', async t => {
  const startCode = '01ABCDEF23456789';
  const prompt = '协作画布发起协作 ' + startCode;
  const receipt = { id:'00000000-0000-4000-8000-000000000077', nodeId:'ag-test', provider:'antigravity',
    requestedAt:'2026-12-03T00:00:00.000Z', expiresAt:'2026-12-03T00:05:00.000Z' };
  const { invoke,requests,enableGuard } = await hookFixture(t,[
    { status:200,value:receipt }, { status:401 }, { status:403 }, { status:409 }, { status:302 },
    { status:200,value:{ ...receipt, expiresAt:receipt.requestedAt } },
  ]);
  const input = { hookEventName:'PreInvocation',lastUserInput:prompt,conversationId:current.toUpperCase(),invocationNum:0 };
  assert.deepEqual(await invoke(input),{});
  enableGuard({ startCode });
  for (const lastUserInput of [' '+prompt,prompt+'\n',prompt+' 解释一下','协作画布发起协作 '+startCode.toLowerCase(),
    '协作画布发起协作 FFFFFFFFFFFFFFFF','普通对话']) {
    assert.deepEqual(await invoke({ ...input,lastUserInput }),{});
  }
  assert.match(displayed(await invoke({ ...input,conversationId:'unknown' })),/未提供有效/u);
  enableGuard({ startCode,token:'invalid' });
  assert.match(displayed(await invoke(input)),/配对配置无效/u);
  assert.deepEqual(requests,[]);
  enableGuard({ startCode });
  for (const pattern of [/已登记.*确认开始/u,/配对已失效/u,/未获授权/u,/其他开始请求/u,/未能登记/u,/回执无效/u]) {
    const message = displayed(await invoke(input));
    assert.match(message,pattern);
    assert.ok(!message.includes(startCode));
  }
  assert.deepEqual(requests,Array.from({ length:6 },()=>({ method:'POST',path:'/bridge/request-start',
    token:'Bearer '+registrationToken,body:{ code:startCode,conversationId:current } })));
});

const deliveryInput = { hookEventName: 'PreInvocation', conversationId: current.toUpperCase(), lastUserInput: '协作画布交付 ' + delivery };
const forged = { deliveryId: delivery, conversationId: other, guardReceipt: other };
const directClaim = { name: 'mcp_collab-canvas_canvas_canvas_claim', args: forged };

test('交付回合只批准本包同一任务的领取和回传，回执只绑定本次原参数', async t => {
  const claimReceipt = '00000000-0000-4000-8000-000000000011';
  const completeReceipt = '00000000-0000-4000-8000-000000000012';
  const { invoke, requests, enableGuard } = await hookFixture(t, [
    { status: 200, value: { guarded: true } },
    { status: 200, value: { guardReceipt: claimReceipt } },
    { status: 200, value: { guardReceipt: completeReceipt } },
  ]);
  enableGuard();
  const instruction = await invoke(deliveryInput);
  assert.match(instruction.injectSteps[0].systemMessage.systemMessage, /canvas_claim.*canvas_complete/u);
  assert.equal(JSON.stringify(instruction).includes(registrationToken), false);

  const use = toolCall => invoke({ ...deliveryInput, hookEventName: 'PreToolUse', toolCall });
  for (const tool of [
    { name: 'run_command', args: {} }, { name: 'read_file', args: {} }, { name: 'browser_subagent', args: {} },
    { name: 'canvas_claim', args: forged }, { name: 'mcp_collab-canvas_canvas_canvas_register', args: forged },
    { name: directClaim.name, args: { ...forged, deliveryId: other } },
    { name: 'call_mcp_tool', args: { ServerName: 'other_canvas', ToolName: 'canvas_claim', Arguments: forged } },
  ]) assert.equal((await use(tool)).decision, 'deny');
  assert.equal(requests.length, 1);

  assert.deepEqual(await use(directClaim), { decision: 'auto_approve', overwrite: { conversationId: current, guardReceipt: claimReceipt } });
  const originalReply = { ...forged, text: '原样回传' };
  assert.deepEqual(await use({ name: 'call_mcp_tool', args: { ServerName: 'collab-canvas_canvas', ToolName: 'canvas_complete',
    Arguments: originalReply } }), {
    decision: 'auto_approve', overwrite: { Arguments: { ...originalReply, conversationId: current, guardReceipt: completeReceipt } },
  });
  const request = { method: 'POST', token: 'Bearer ' + registrationToken };
  const turn = { deliveryId: delivery, conversationId: current, turnId: delivery };
  assert.deepEqual(requests, [
    { ...request, path: '/bridge/turn-guard', body: { ...turn, lifecycle: true } },
    { ...request, path: '/bridge/authorize-tool', body: { ...turn, tool: 'canvas_claim', arguments: { deliveryId: delivery } } },
    { ...request, path: '/bridge/authorize-tool', body: { ...turn, tool: 'canvas_complete', arguments: { deliveryId: delivery, text: '原样回传' } } },
  ]);
});

test('缺少回合限制或桥接拒绝时停止，普通消息保持原工具策略', async t => {
  const { invoke, requests, enableGuard } = await hookFixture(t, [
    { status: 409 }, { status: 200, value: { guardReceipt: '无效回执' } },
  ]);
  const use = (toolCall, lastUserInput = deliveryInput.lastUserInput) => invoke({
    ...deliveryInput, hookEventName: 'PreToolUse', toolCall, lastUserInput,
  });
  assert.match(displayed(await invoke(deliveryInput)), /未能确认/u);
  assert.equal((await use(directClaim)).decision, 'deny');
  assert.deepEqual(await use(directClaim, '普通会话'), { decision: 'allow', overwrite: { conversationId: current } });
  assert.deepEqual(await use({ name: 'read_file' }, '讨论：' + deliveryInput.lastUserInput), { decision: 'allow' });
  assert.deepEqual(requests, []);

  enableGuard();
  assert.match(displayed(await invoke({ ...deliveryInput, conversationId: null })), /未提供当前会话/u);
  assert.match(displayed(await invoke(deliveryInput)), /未能确认/u);
  assert.equal((await use(directClaim)).decision, 'deny');
  assert.equal(requests.length, 2);
});
