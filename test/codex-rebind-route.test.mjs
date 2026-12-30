import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { wireWorkflow } from './fixtures/workflow-wiring.mjs';

const queueHelp = 'Usage: codex queue [OPTIONS] --thread <THREAD> --message <TEXT>\n      --resume  恢复会话\n';

async function until(check) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const result = await check();
    if (result) return result;
    await delay(15);
  }
  assert.fail('等待隔离派发状态超时。');
}

test('待重试的 Codex 节点可更换原配对程序，运行开始后拒绝迟到的浏览和换绑', {
  skip: process.platform !== 'win32', timeout: 12000,
}, async t => {
  const parent = await realpath(fileURLToPath(new URL('./', import.meta.url)));
  const scratch = await mkdtemp(join(parent, '.canvas-codex-rebind-route-'));
  const [original, replacement, alternate] = await Promise.all(['original','replacement','alternate'].map(async name => {
    const file = join(scratch,name,'codex.exe');
    await mkdir(dirname(file));
    await writeFile(file,'仅用于路径检查的隔离文件。');
    return realpath(file);
  }));
  const desktopToken = randomUUID();
  const pickStarted = Promise.withResolvers();
  const pickResult = Promise.withResolvers();
  const alternateChecked = Promise.withResolvers();
  const alternateResult = Promise.withResolvers();
  const wakes = [];
  let selected = null;
  let delayPicker = false;
  let service;

  // 此测试进程只替换命令执行，实际走桌面 HTTP、配对和本机交付。
  const originalExec = childProcess.execFile;
  function fixtureExec() { assert.fail('隔离测试不启动本机 Codex 程序。'); }
  fixtureExec[promisify.custom] = async (executable,args) => {
    assert.ok([original,replacement,alternate].includes(executable));
    if (args[0] === '--version') return { stdout:'codex-cli 0.173.0',stderr:'' };
    assert.equal(args[0],'queue');
    if (args[1] === '--help') {
      if (executable === alternate) {
        alternateChecked.resolve();
        await alternateResult.promise;
      }
      return { stdout:queueHelp,stderr:'' };
    }
    if (executable === original) {
      await unlink(original);
      throw Object.assign(new Error('隔离程序已失效。'),{ code:'ENOENT' });
    }
    assert.equal(executable,replacement);
    const deliveryId = /^协作画布交付 ([a-f0-9-]{36})\n/u.exec(args[4])?.[1];
    assert.ok(deliveryId);
    wakes.push({ deliveryId,conversationId:args[2] });
    return { stdout:'Queued message fixture',stderr:'' };
  };
  t.after(async () => {
    pickResult.resolve(null);
    alternateResult.resolve();
    try { await service?.close(); }
    finally {
      childProcess.execFile = originalExec;
      syncBuiltinESMExports();
      const target = await realpath(scratch);
      assert.equal(dirname(target),parent);
      assert.match(basename(target),/^\.canvas-codex-rebind-route-/u);
      await rm(target,{ recursive:true });
    }
  });
  childProcess.execFile = fixtureExec;
  syncBuiltinESMExports();
  const { startServer } = await import('../src/server.mjs');
  service = await startServer({
    dataDirectory:scratch,port:0,desktopToken,openDirectory:() => {},
    async pickCodexExecutable() {
      if (!delayPicker) return selected;
      pickStarted.resolve();
      return pickResult.promise;
    },
  });
  async function api(route,payload,status = 200,bearer) {
    const headers = bearer ? { authorization:'Bearer ' + bearer } : {
      'x-canvas-client':'1','x-canvas-desktop':desktopToken,
    };
    if (payload !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(service.origin + route,{
      method:payload === undefined ? 'GET' : 'POST',headers,
      body:payload === undefined ? undefined : JSON.stringify(payload),
    });
    const result = await response.json();
    assert.equal(response.status,status,result.error);
    return result;
  }

  const node = id => ({ id,type:'session',provider:'codex',title:id,text:'隔离测试',x:50,y:50 });
  const { id } = await api('/api/projects',wireWorkflow({
    name:'路径恢复',goal:'在原轮次重试',nodes:[node('target'),node('other')],edges:[],
  },'target'),201);
  const root = '/api/projects/' + id;
  const bridge = (payload,status) => api(root + '/bridge',payload,status);
  const pick = (nodeId = 'target',status) => bridge({ action:'pick-codex',nodeId },status);
  const rebind = (executable,nodeId = 'target',status) => bridge({ action:'rebind-codex',nodeId,executable },status);
  const command = action => api(root + '/runs/command',{action});
  const latest = () => api(root + '/runs/latest');
  const conversationId = randomUUID();
  const exported = await bridge({ action:'prepare',nodeId:'target',conversationId,executable:original },201);
  const guardFile = join(exported.directory,'plugins',exported.pluginName,'scripts','canvas-guard.json');
  const guard = await readFile(guardFile,'utf8');
  const { token } = JSON.parse(guard);
  async function tool(name,args) {
    const { result } = await api('/mcp',{ jsonrpc:'2.0',id:1,method:'tools/call',params:{ name,arguments:args } },200,token);
    assert.equal(result.isError,false);
    return JSON.parse(result.content[0].text);
  }
  await tool('canvas_register',{conversationId});
  const initiated = await api(root + '/runs',{ originId:'target',mode:'real' },201);
  const failure = await until(async () => {
    const run = await latest();
    return run.status === 'failed' && run;
  });
  assert.equal(failure.retryable,true);
  assert.deepEqual(wakes,[]);
  await pick('other',409);
  await rebind(replacement,'other',409);
  await bridge({action:'disconnect',nodeId:'target'},409);
  await bridge({action:'prepare',nodeId:'target',conversationId,executable:replacement},409);
  assert.deepEqual(await pick(),{executable:null});
  await rebind('codex.exe','target',400);
  selected = replacement;
  assert.deepEqual(await pick(),{executable:replacement});
  const rebound = await rebind(replacement);
  assert.equal(rebound.conversationId,conversationId);
  assert.equal(rebound.directory,exported.directory);
  assert.equal(await readFile(guardFile,'utf8'),guard);
  assert.equal((await latest()).retryable,true);
  assert.deepEqual(wakes,[]);

  delayPicker = true;
  const latePick = pick('target',409);
  const lateRebind = rebind(alternate,'target',409);
  await Promise.all([pickStarted.promise,alternateChecked.promise]);
  await command('retry');
  const wake = await until(() => wakes[0]);
  assert.deepEqual(wake,{ deliveryId:failure.activeTaskId,conversationId });
  pickResult.resolve(replacement);
  alternateResult.resolve();
  await Promise.all([latePick,lateRebind]);

  async function finishDelivery(deliveryId) {
    const turn = { deliveryId,conversationId,turnId:randomUUID() };
    await api('/bridge/turn-guard',turn,200,token);
    async function checked(name,args) {
      const proof = await api('/bridge/authorize-tool',{...turn,tool:name,arguments:args},200,token);
      return tool(name,{...args,conversationId,...proof});
    }
    const claimed = await checked('canvas_claim',{deliveryId});
    assert.equal(claimed.deliveryId,deliveryId);
    assert.deepEqual(await checked('canvas_complete',{deliveryId,text:'隔离回传。'}),{accepted:true});
  }
  await finishDelivery(wake.deliveryId);
  const summary = await until(() => wakes[1]);
  await finishDelivery(summary.deliveryId);
  const outcome = await latest();
  assert.equal(outcome.status,'completed');
  assert.equal(outcome.id,initiated.id);
  assert.equal(outcome.tasks[0].attempts,2);
  assert.equal(outcome.tasks[0].id,failure.activeTaskId);
  assert.deepEqual(wakes.map(item => item.deliveryId),outcome.tasks.map(task => task.id));
});
