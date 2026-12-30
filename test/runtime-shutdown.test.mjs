import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { wireWorkflow } from './fixtures/workflow-wiring.mjs';

test('服务关闭撤销真实唤醒，重开后旧探测与旧定时器不能改写运行历史', {
  skip: process.platform !== 'win32', timeout: 10000,
}, async t => {
  const parent = await realpath(fileURLToPath(new URL('./', import.meta.url)));
  const directory = await mkdtemp(join(parent, '.canvas-shutdown-'));
  const candidate = join(directory,'codex.exe');
  const oldExec = childProcess.execFile;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const checked = Promise.withResolvers();
  const wakes = [];
  let holdHelp = false;
  let original;
  let reopened;
  let startedAt;

  t.after(async () => {
    release.resolve();
    try {
      await reopened?.close();
      await original?.close();
      if (startedAt) await delay(Math.max(0, 1100 - (Date.now() - Date.parse(startedAt))));
    } finally {
      childProcess.execFile = oldExec;
      syncBuiltinESMExports();
      const target = await realpath(directory);
      assert.equal(dirname(target),parent);
      assert.match(basename(target),/^\.canvas-shutdown-/u);
      await rm(target,{recursive:true});
    }
  });

  // 保留实际服务和队列参数，仅阻止测试进程启动厂商程序。
  function fixtureExec() { assert.fail('测试不启动厂商程序。'); }
  fixtureExec[promisify.custom] = async (file,args) => {
    assert.equal(file,candidate);
    if (args[0] === '--version') return {stdout:'codex-cli 0.173.0',stderr:''};
    assert.equal(args[0],'queue');
    if (args[1] === '--help') {
      if (holdHelp) {
        entered.resolve();
        await release.promise;
        checked.resolve();
      }
      return {stdout:'Usage: codex queue [OPTIONS] --thread <THREAD> --message <TEXT>\n      --resume  恢复会话\n',stderr:''};
    }
    wakes.push(args);
    return {stdout:'Queued message fixture',stderr:''};
  };
  childProcess.execFile = fixtureExec;
  syncBuiltinESMExports();
  const { startServer } = await import('../src/server.mjs');
  await writeFile(candidate,'只用于验证路径的隔离文件。');
  const desktopToken = randomUUID();
  const config = { dataDirectory:directory,port:0,desktopToken,openDirectory:() => {} };
  async function api(service,route,payload,status = 200,bearer) {
    const headers = bearer ? {authorization:'Bearer ' + bearer} : {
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

  original = await startServer(config);
  const { id } = await api(original,'/api/projects',wireWorkflow({
    name:'隔离退出',goal:'核对正常关闭',timeoutSeconds:1,
    nodes:[{id:'codex',title:'隔离会话',provider:'codex',type:'session',text:'仅讨论',x:80,y:80}],edges:[],
  },'codex'),201);
  const path = '/api/projects/' + id;
  const conversationId = randomUUID();
  const exported = await api(original,path + '/bridge',{action:'prepare',nodeId:'codex',conversationId,executable:candidate},201);
  const guardFile = join(exported.directory,'plugins',exported.pluginName,'scripts','canvas-guard.json');
  const { token } = JSON.parse(await readFile(guardFile,'utf8'));
  const registered = await api(original,'/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',
    params:{name:'canvas_register',arguments:{conversationId}}},200,token);
  assert.equal(registered.result.isError,false);
  holdHelp = true;
  const active = await api(original,path + '/runs',{mode:'real',originId:'codex'},201);
  startedAt = active.startedAt;
  await entered.promise;
  const history = path + '/runs/' + active.id;
  const before = await api(original,history);
  assert.equal(before.status,'running');
  assert.deepEqual(wakes,[]);
  await original.close();

  const runFile = join(directory,'runs',id,active.id + '.json');
  const stillClosed = JSON.parse(await readFile(runFile,'utf8'));
  assert.equal(stillClosed.status,'failed');
  assert.equal(stillClosed.error,'应用已关闭，原运行中断。');
  assert.equal(stillClosed.tasks[0].prompt,before.tasks[0].prompt);
  assert.equal(stillClosed.tasks[0].status,'failed');
  assert.equal(stillClosed.retryable,false);
  reopened = await startServer(config);
  assert.deepEqual(await api(reopened,history),stillClosed);

  release.resolve();
  await checked.promise;
  await delay(1100);
  assert.deepEqual(wakes,[]);
  assert.deepEqual(await api(reopened,history),stillClosed);
  await api(reopened,path + '/runs/command',{action:'retry'},409);
  await api(reopened,'/bridge/turn-guard',{
    deliveryId:before.activeTaskId,conversationId,turnId:randomUUID(),
  },404,token);
});
