import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { pollOnce, validateConfiguration } from '../src/integrations/antigravity/sidecars/canvas-wake/worker.mjs';

const conversationId = '00000000-0000-4000-8000-000000000001';
const deliveryId = '00000000-0000-4000-8000-000000000002';
const consumerId = '00000000-0000-4000-8000-000000000007';
const anotherConsumer = '00000000-0000-4000-8000-000000000008';
const wakeIds = [
  '00000000-0000-4000-8000-000000000003',
  '00000000-0000-4000-8000-000000000004',
];
const config = validateConfiguration({ origin: 'http://127.0.0.1:40500', conversationId, token: 'synthetic-sidecar-token-only' });

test('真实 Sidecar 进程等待有效文件，被拒后等待新配对再访问本机服务', { timeout: 15000 }, async () => {
  const parent = fileURLToPath(new URL('./', import.meta.url));
  const fixture = await mkdtemp(join(parent, '.canvas-sidecar-start-'));
  const data = join(fixture, 'data');
  const configuration = join(data, 'canvas-wake.json');
  const requests = [];
  const repairedToken = 'new-synthetic-sidecar-token';
  const server = createServer((request, response) => {
    requests.push([request.method, request.url, request.headers.authorization]);
    request.resume();
    const accepted = request.headers.authorization === 'Bearer ' + repairedToken;
    response.writeHead(accepted ? 204 : 401).end();
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const isolatedConfiguration = { ...config, origin: 'http://127.0.0.1:' + server.address().port };
  const worker = new URL('../src/integrations/antigravity/sidecars/canvas-wake/worker.mjs', import.meta.url);
  const entry = `import { runSidecar } from ${JSON.stringify(worker.href)};
    const controller = new AbortController();
    process.stdin.once('data', () => controller.abort());
    await runSidecar(controller.signal);
    process.stdin.pause();`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:canvas_|antigravity_|node_options$)/iu.test(key)));
  env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = data;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', entry],
    { env, cwd: fixture, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  const finished = once(child, 'close');
  const stderr = child.stderr.setEncoding('utf8');
  let logs = '';
  stderr.on('data', chunk => { logs += chunk; });
  try {
    const [chunk] = await once(stderr, 'data', { signal: AbortSignal.timeout(5000) });
    assert.match(chunk, /等待有效的 canvas-wake\.json/u);
    assert.deepEqual(requests, []);
    await mkdir(data);
    await writeFile(configuration, '{', 'utf8');
    await delay(2150);
    assert.deepEqual(requests, []);
    const rejected = once(server, 'request', { signal: AbortSignal.timeout(5000) });
    await writeFile(configuration, JSON.stringify(isolatedConfiguration), 'utf8');
    await rejected;
    await delay(2150);
    assert.deepEqual(requests, [['POST', '/bridge/wake', 'Bearer ' + config.token]]);
    assert.equal(child.exitCode, null);
    const accepted = once(server, 'request', { signal: AbortSignal.timeout(5000) });
    await writeFile(configuration, JSON.stringify({ ...isolatedConfiguration, token: repairedToken }), 'utf8');
    await accepted;
    assert.deepEqual(requests, [
      ['POST', '/bridge/wake', 'Bearer ' + config.token],
      ['POST', '/bridge/wake', 'Bearer ' + repairedToken],
    ]);
    assert.equal((logs.match(/等待有效的 canvas-wake\.json/gu) || []).length, 1);
    assert.match(logs, /配对未通过/u);
    assert.ok(!logs.includes(config.token));
    assert.ok(!logs.includes(repairedToken));
  } finally {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.end('stop\n');
        assert.deepEqual(await finished, [0, null]);
      }
    } finally {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(configuration, { force: true });
      await rmdir(data).catch(error => { if (error.code !== 'ENOENT') throw error; });
      await rmdir(fixture);
    }
  }
});

test('暂时断线后 Sidecar 重读配对文件，同一交付仅在新配对可另行唤醒', { timeout: 16000 }, async () => {
  const parent = fileURLToPath(new URL('./', import.meta.url));
  const fixture = await mkdtemp(join(parent, '.canvas-sidecar-reconnect-'));
  const configuration = join(fixture, 'canvas-wake.json');
  const originalMarker = join(fixture, 'original-marker.json');
  const movedMarker = join(fixture, 'moved-marker.json');
  const newToken = 'another-synthetic-sidecar-token';
  const initialReport = Promise.withResolvers();
  const temporarilyRefused = Promise.withResolvers();
  const rotatedReport = Promise.withResolvers();
  const calls = [];
  const offer = { conversationId,deliveryId,wakeId:wakeIds[0] };
  let stage = 'initial';
  let offered = false;
  const server = createServer(async (request,response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const authorization = request.headers.authorization;
    calls.push({ route:request.url,authorization,body });
    if (request.url === '/bridge/wake') {
      if (stage === 'rotate' && authorization === 'Bearer ' + config.token) {
        temporarilyRefused.resolve();
        return response.writeHead(503).end();
      }
      if (offered) return response.writeHead(204).end();
      offered = true;
      return response.writeHead(200).end(JSON.stringify(offer));
    }
    if (request.url === '/bridge/wake-start') return response.writeHead(200).end('{"started":true}');
    if (request.url === '/bridge/wake-report') {
      if (stage === 'initial') initialReport.resolve();
      if (stage === 'rotate') rotatedReport.resolve();
      return response.writeHead(204).end();
    }
    response.writeHead(404).end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const initial = { ...config,origin,marker:originalMarker };
  await writeFile(originalMarker,JSON.stringify({ app:'collaboration-canvas',desktop:true,origin }));
  await writeFile(configuration,JSON.stringify(initial));
  const worker = new URL('../src/integrations/antigravity/sidecars/canvas-wake/worker.mjs', import.meta.url);
  const native = process.platform === 'win32' ? join(fixture,'language_server.exe') : null;
  const command = native || 'agentapi';
  const commandArgs = [
    ...(native ? ['agentapi', 'send-message', '--as-user'] : ['send-message']),
    conversationId, '协作画布交付 ' + deliveryId,
  ];
  const entry = `import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    childProcess.spawn = (name, args, options) => {
      assert.equal(name, ${JSON.stringify(command)});
      assert.deepEqual(args, ${JSON.stringify(commandArgs)});
      assert.equal(options.shell, false);
      assert.equal(options.env.CANVAS_ANTIGRAVITY_AGENTAPI, undefined);
      assert.equal(options.env.ELECTRON_RUN_AS_NODE, undefined);
      const fake = new EventEmitter();
      queueMicrotask(() => { fake.emit('spawn'); fake.emit('close',0); });
      return fake;
    };
    syncBuiltinESMExports();
    const { runSidecar } = await import(${JSON.stringify(worker.href)});
    const controller = new AbortController();
    process.stdin.once('data', () => controller.abort());
    await runSidecar(controller.signal);
    process.stdin.pause();`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:canvas_|antigravity_|node_options$)/iu.test(key)));
  const child = spawn(process.execPath,['--input-type=module','--eval',entry],{
    env:{...env,ANTIGRAVITY_EXECUTABLE_DATA_DIR:fixture,...(native && {CANVAS_ANTIGRAVITY_AGENTAPI:native})},
    cwd:fixture,windowsHide:true,stdio:['pipe','ignore','pipe'],
  });
  const finished = once(child,'close');
  const stderr = child.stderr.setEncoding('utf8');
  function observed(deferred) {
    return Promise.race([deferred.promise, once(AbortSignal.timeout(5500),'abort').then(() => assert.fail('未收到隔离回执。'))]);
  }
  try {
    await observed(initialReport);
    const unavailable = once(stderr,'data',{signal:AbortSignal.timeout(5000)});
    await rename(originalMarker,movedMarker);
    assert.match((await unavailable)[0],/temporary-error/u);
    stage = 'reconnected';
    offered = false;
    const repeated = once(stderr,'data',{signal:AbortSignal.timeout(6000)});
    await writeFile(configuration,JSON.stringify({...initial,marker:movedMarker}));
    assert.match((await repeated)[0],/duplicate/u);
    assert.equal(calls.filter(call => call.route === '/bridge/wake-start').length,1);
    assert.equal(calls.filter(call => call.route === '/bridge/wake-report').length,1);

    stage = 'rotate';
    offered = false;
    await observed(temporarilyRefused);
    await writeFile(configuration,JSON.stringify({...initial,marker:movedMarker,token:newToken}));
    await observed(rotatedReport);
    const reports = calls.filter(call => call.route === '/bridge/wake-report');
    assert.deepEqual(reports.map(call => [call.authorization,call.body.deliveryId,call.body.outcome]),[
      ['Bearer ' + config.token,deliveryId,'accepted'],
      ['Bearer ' + newToken,deliveryId,'accepted'],
    ]);
    assert.equal(reports[1].body.consumerId,reports[0].body.consumerId);
  } finally {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.end('stop\n');
        assert.deepEqual(await finished,[0,null]);
      }
    } finally {
      server.closeAllConnections();
      await new Promise((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
      for (const file of [originalMarker,movedMarker,configuration]) await rm(file,{force:true});
      await rmdir(fixture);
    }
  }
});

function response(status, value) {
  return { status, ok: status >= 200 && status < 300, json: async () => value };
}

function service(responses) {
  const calls = [];
  async function request(url, options) {
    calls.push({ path: url.pathname, body: JSON.parse(options.body) });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    assert.ok(next);
    return next;
  }
  return { request, calls };
}

function lease(wakeId, id = conversationId) {
  return response(200, { deliveryId, conversationId: id, wakeId });
}

function started() {
  return response(200, { started: true });
}

test('报告丢失后使用同一个唤醒编号重报，发送成功的任务不重复唤醒', async () => {
  const { request, calls } = service([lease(wakeIds[0]), started(), new Error('回执传输中断'), response(200), lease(wakeIds[1])]);
  const history = new Map();
  const dispatched = [];
  const send = async (...args) => {
    dispatched.push(args);
    return 'accepted';
  };
  assert.equal(await pollOnce(config, history, { request, send }), 'report-pending');
  assert.equal(await pollOnce(config, history, { request, send }), 'accepted');
  assert.equal(await pollOnce(config, history, { request, send }), 'duplicate');
  assert.deepEqual(dispatched, [[conversationId, deliveryId]]);
  const generatedConsumer = calls[0].body.consumerId;
  assert.match(generatedConsumer, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
  assert.deepEqual(calls[0], { path: '/bridge/wake', body: { conversationId, protocol: 2, consumerId: generatedConsumer } });
  assert.deepEqual(calls[1], { path: '/bridge/wake-start', body: { conversationId, deliveryId, wakeId: wakeIds[0], consumerId: generatedConsumer } });
  assert.deepEqual(calls.at(-1), calls[0]);
  const report = { conversationId, deliveryId, wakeId: wakeIds[0], consumerId: generatedConsumer, outcome: 'accepted' };
  assert.deepEqual(calls.slice(2, 4), [
    { path: '/bridge/wake-report', body: report },
    { path: '/bridge/wake-report', body: report },
  ]);
});

test('确定未启动命令时，只有新的唤醒编号可重试原任务', async () => {
  const { request, calls } = service([lease(wakeIds[0]), started(), response(200), lease(wakeIds[0]),
    lease(wakeIds[1]), started(), response(200)]);
  const history = new Map();
  const outcomes = ['unavailable', 'accepted'];
  const send = async () => outcomes.shift();
  assert.equal(await pollOnce(config, history, { request, send }), 'unavailable');
  assert.equal(await pollOnce(config, history, { request, send }), 'duplicate');
  assert.equal(await pollOnce(config, history, { request, send }), 'accepted');
  assert.deepEqual(calls.filter(call => call.path === '/bridge/wake-report').map(call => [call.body.wakeId, call.body.outcome]), [
    [wakeIds[0], 'unavailable'],
    [wakeIds[1], 'accepted'],
  ]);
});

test('提交结果不明时，报告最多三次，不执行第二次唤醒', async () => {
  const { request, calls } = service([lease(wakeIds[0]), started(), response(502), response(503), response(504), lease(wakeIds[1])]);
  const history = new Map();
  let attempts = 0;
  const send = async () => {
    attempts += 1;
    throw new Error('无法判断命令是否提交');
  };
  assert.equal(await pollOnce(config, history, { request, send }), 'report-pending');
  assert.equal(await pollOnce(config, history, { request, send }), 'report-pending');
  assert.equal(await pollOnce(config, history, { request, send }), 'report-unavailable');
  assert.equal(await pollOnce(config, history, { request, send }), 'duplicate');
  assert.equal(attempts, 1);
  assert.deepEqual(calls.filter(call => call.path === '/bridge/wake-report').map(call => call.body.outcome),
    ['uncertain', 'uncertain', 'uncertain']);
});

test('缺少新的唤醒编号或会话不匹配时不调用发送命令', async () => {
  const { request } = service([lease(undefined), lease(wakeIds[0], '00000000-0000-4000-8000-000000000006')]);
  const history = new Map();
  const send = async () => assert.fail('无效唤醒不会发送');
  assert.equal(await pollOnce(config, history, { request, send }), 'invalid-lease');
  assert.equal(await pollOnce(config, history, { request, send }), 'invalid-lease');
  assert.equal(history.size, 0);
});

test('自动登记 Sidecar 轮询不指定会话并按同一有效唤醒租约重报', async () => {
  const { origin, token } = config;
  const automatic = validateConfiguration({ origin, token });
  const actual = '12345678-1234-4567-8ABC-00000000ABCD';
  const { request, calls } = service([response(204), lease(wakeIds[0], actual), started(), new Error('回执丢失'), response(200)]);
  const history = new Map();
  const sent = [];
  const send = async (...args) => { sent.push(args); return 'accepted'; };
  assert.equal(await pollOnce(automatic, history, { request, send, consumerId }), 'idle');
  assert.equal(await pollOnce(automatic, history, { request, send, consumerId }), 'report-pending');
  assert.equal(await pollOnce(automatic, history, { request, send, consumerId }), 'accepted');
  assert.deepEqual(sent, [[actual, deliveryId]]);
  const offer = { conversationId: actual, deliveryId, wakeId: wakeIds[0], consumerId };
  const report = { ...offer, outcome: 'accepted' };
  assert.deepEqual(calls, [
    { path: '/bridge/wake', body: { protocol: 2, consumerId } },
    { path: '/bridge/wake', body: { protocol: 2, consumerId } },
    { path: '/bridge/wake-start', body: offer },
    { path: '/bridge/wake-report', body: report },
    { path: '/bridge/wake-report', body: report },
  ]);
});

test('自动登记 Sidecar 拒绝无效 UUID 和同一派发换会话', async () => {
  const { origin, token } = config;
  const automatic = validateConfiguration({ origin, token });
  assert.throws(() => validateConfiguration({ origin, token, conversationId: '' }), /UUID/u);
  const { request, calls } = service([
    lease(wakeIds[0], '其他会话'), lease(undefined),
    response(200, { conversationId, wakeId: wakeIds[0], deliveryId: '非标准标识' }),
    lease(wakeIds[0]), started(), response(200), lease(wakeIds[1], '00000000-0000-4000-8000-000000000009'),
  ]);
  const history = new Map();
  const sent = [];
  const send = async (...args) => { sent.push(args); return 'unavailable'; };
  for (let i = 0; i < 3; i += 1) assert.equal(await pollOnce(automatic, history, { request, send }), 'invalid-lease');
  assert.equal(await pollOnce(automatic, history, { request, send }), 'unavailable');
  assert.equal(await pollOnce(automatic, history, { request, send }), 'invalid-lease');
  assert.deepEqual(sent, [[conversationId, deliveryId]]);
  assert.equal(calls.filter(item => item.path === '/bridge/wake-report').length, 1);
});

test('轮询结果和启动回执先后丢失，同一工作进程重获原租约后只发送一次', async () => {
  const { request, calls } = service([
    new Error('轮询响应丢失'), lease(wakeIds[0]), new Error('启动确认响应丢失'),
    lease(wakeIds[0]), started(), response(200),
  ]);
  const history = new Map();
  const sent = [];
  const send = async (...args) => {
    assert.equal(history.get(deliveryId)?.consumerId, consumerId);
    sent.push(args);
    return 'accepted';
  };
  const options = { request, send, consumerId };
  await assert.rejects(() => pollOnce(config, history, options), /轮询响应丢失/u);
  assert.equal(await pollOnce(config, history, options), 'temporary-error');
  assert.equal(history.size, 0);
  assert.deepEqual(sent, []);
  assert.equal(await pollOnce(config, history, options), 'accepted');
  assert.deepEqual(sent, [[conversationId, deliveryId]]);
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(calls[0], calls[3]);
  assert.deepEqual(calls[2], calls[4]);
  assert.deepEqual(calls[4], {
    path: '/bridge/wake-start', body: { deliveryId, conversationId, wakeId: wakeIds[0], consumerId },
  });
});

test('只有当前消费者的明确启动确认可以触发发送', async () => {
  const senderCalls = [];
  const send = async (...args) => {
    senderCalls.push(args);
    return 'accepted';
  };
  for (const [rejected, expected] of [
    [response(404), 'start-rejected'],
    [response(409), 'start-rejected'],
    [response(403), 'unpaired'],
    [response(202, { started: true }), 'temporary-error'],
    [response(200, { started: 'true' }), 'start-rejected'],
    [{ status: 200, async json() { throw new Error('非 JSON'); } }, 'temporary-error'],
  ]) {
    const { request, calls } = service([lease(wakeIds[0]), rejected]);
    const history = new Map();
    assert.equal(await pollOnce(config, history, { request, send, consumerId: anotherConsumer }), expected);
    assert.deepEqual(calls.map(call => call.path), ['/bridge/wake', '/bridge/wake-start']);
    assert.equal(calls[1].body.consumerId, anotherConsumer);
    assert.equal(history.size, 0);
  }
  assert.deepEqual(senderCalls, []);
});

test('等待完整启动回执期间停止，即使随后收到成功 JSON 也不发送', async () => {
  const entered = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const controller = new AbortController();
  const history = new Map();
  const sent = [];
  const requests = [];
  const poll = pollOnce(config, history, {
    consumerId, signal: controller.signal,
    async request(url, options) {
      requests.push(url.pathname);
      if (url.pathname === '/bridge/wake') return lease(wakeIds[0]);
      return { status: 200, async json() {
        entered.resolve(options.signal);
        return reply.promise;
      } };
    },
    async send(...args) { sent.push(args); return 'accepted'; },
  });
  const requestSignal = await entered.promise;
  assert.deepEqual(sent, []);
  assert.equal(requestSignal.aborted, false);
  controller.abort();
  assert.equal(requestSignal.aborted, true);
  reply.resolve({ started: true });
  assert.equal(await poll, 'stopped');
  assert.equal(history.size, 0);
  assert.deepEqual(sent, []);
  assert.deepEqual(requests, ['/bridge/wake', '/bridge/wake-start']);
});

test('同一工作进程同时收到两个启动确认时仍只发送及报告一次', async () => {
  const startedTwice = Promise.withResolvers();
  const finishStarts = Promise.withResolvers();
  const history = new Map();
  const requests = [];
  let starts = 0;
  const sent = [];
  const options = {
    consumerId,
    async request(url, input) {
      const payload = JSON.parse(input.body);
      requests.push({ path: url.pathname, payload });
      if (url.pathname === '/bridge/wake') return lease(wakeIds[0]);
      if (url.pathname === '/bridge/wake-start') {
        starts += 1;
        if (starts === 2) startedTwice.resolve();
        await finishStarts.promise;
        return started();
      }
      return response(200, { accepted: true });
    },
    async send(...args) { sent.push(args); return 'accepted'; },
  };
  const first = pollOnce(config, history, options);
  const second = pollOnce(config, history, options);
  await startedTwice.promise;
  assert.deepEqual(sent, []);
  finishStarts.resolve();
  assert.deepEqual((await Promise.all([first, second])).sort(), ['accepted', 'duplicate']);
  assert.deepEqual(sent, [[conversationId, deliveryId]]);
  assert.deepEqual(requests.filter(call => call.path === '/bridge/wake-report').map(call => call.payload), [{
    deliveryId, conversationId, wakeId: wakeIds[0], consumerId, outcome: 'accepted',
  }]);
});
