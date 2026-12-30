import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startServer } from '../src/server.mjs';

async function fixture(t, { initialInvite = true } = {}) {
  const parent = await fs.realpath(fileURLToPath(new URL('./', import.meta.url)));
  const root = await fs.mkdtemp(path.join(parent, '.antigravity-ui-'));
  const dataDirectory = path.join(root, '画布');
  const antigravityHome = path.join(root, '反重力用户目录');
  const workspace = path.join(root, '选中的工作区');
  await Promise.all([fs.mkdir(antigravityHome), fs.mkdir(workspace)]);
  const appDirectory = path.join(antigravityHome, 'AppData', 'Local', 'Programs', 'antigravity');
  const nativeApp = path.join(appDirectory, 'Antigravity.exe');
  const nativeApi = path.join(appDirectory, 'resources', 'bin', 'language_server.exe');
  await fs.mkdir(path.dirname(nativeApi), { recursive: true });
  await Promise.all([fs.writeFile(nativeApp, ''), fs.writeFile(nativeApi, '')]);
  const desktopToken = randomUUID();
  let selected;
  let picks = 0;
  let opened = 0;
  let explorers = 0;
  let service;
  const open = () => startServer({
    port: 0, dataDirectory, desktopToken, antigravityHome,
    async pickDirectory() { picks++; return typeof selected === 'function' ? selected() : selected; },
    async openDirectory() { explorers++; },
    async openAntigravity() { opened++; },
  });
  t.after(async () => {
    await service?.close();
    const original = await fs.realpath(root);
    assert.equal(path.dirname(original), parent);
    assert.match(path.basename(original), /^\.antigravity-ui-/u);
    await fs.rm(original, { recursive: true });
  });
  service = await open();
  async function send(route, payload, status = 200, authorization) {
    const response = await fetch(service.origin + route, {
      method: payload ? 'POST' : 'GET',
      headers: {
        ...(authorization ? { authorization: 'Bearer ' + authorization } : {
          'x-canvas-client': '1', 'x-canvas-desktop': desktopToken,
        }),
        ...(payload && { 'content-type': 'application/json' }),
      },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    const text = await response.text();
    assert.equal(response.status, status, text);
    return text ? JSON.parse(text) : null;
  }
  const project = await send('/api/projects', { name: '反重力图形配对' }, 201);
  const route = '/api/projects/' + project.id + '/bridge';
  const invite = initialInvite ? await send(route, { action: 'invite', provider: 'antigravity' }, 201) : undefined;
  const action = (name, status = 200, fields = invite ? { nodeId: invite.nodeId } : {}) =>
    send(route, { action: name, ...fields }, status);
  const configDirectory = path.join(antigravityHome, '.gemini', 'config');
  const configFile = path.join(configDirectory, 'config.json');
  const sidecarDirectory = invite && path.join(configDirectory, 'sidecars', invite.sidecarName);
  const wakeFile = invite && path.join(antigravityHome, '.gemini', 'antigravity', 'sidecar_data', invite.sidecarName, 'data', 'canvas-wake.json');
  const getBridge = () => send(route);
  return {
    root, dataDirectory, workspace, route, configDirectory, configFile, sidecarDirectory, wakeFile, invite, action, getBridge, send,
    nativeApp, nativeApi, picks: () => picks,
    opened: () => opened, explorers: () => explorers,
    select(next = workspace) { selected = next; },
    async restart(beforeOpen) { await service.close(); await beforeOpen?.(); service = await open(); },
  };
}

test('反重力审批后可在心跳前提交自检，多个会话复用唤醒并逐个核对回执', async t => {
  const f = await fixture(t, { initialInvite:false });
  const start = () => f.action('start-antigravity-pairing',201);
  await f.action('start-antigravity-pairing',409);
  f.select();
  await f.action('antigravity-set-workspace');
  const first = await start();
  const plugins = path.join(f.workspace,'.agents','plugins');
  const directory = path.join(plugins,first.pluginName);
  const read = filename => fs.readFile(path.join(directory,filename),'utf8').then(JSON.parse);
  const binding = await read('scripts/canvas-guard.json');
  assert.equal(binding.pairingConnector,true);
  assert.equal((await read('plugin.json')).displayName,'协作');
  assert.equal(first.token,undefined);
  assert.equal(first.mentionLabel,'协作');
  const comment = '  帮我比较两种布局  ';
  const firstConversation = randomUUID();
  const rejectedConversation = randomUUID();
  const request = '/bridge/request-antigravity-pairing';
  const identity = (conversationId, workspace = f.workspace) => ({
    conversationId,model:'Gemini · 隔离验收',workspacePaths:[workspace],
  });
  async function invoke(event) {
    const child = spawn(process.execPath,['scripts/canvas-hook.mjs'],{cwd:directory,windowsHide:true});
    const exited = once(child,'close');
    child.stdin.end(JSON.stringify(event));
    const parts=[];
    for await (const chunk of child.stdout) parts.push(chunk);
    assert.deepEqual(await exited,[0,null]);
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  }
  await f.send(request,identity(firstConversation),401,'0'.repeat(64));
  await f.send(request,identity(firstConversation,f.root),403,binding.token);
  assert.deepEqual((await f.getBridge()).connections,[]);
  const blocked = await invoke({hookEventName:'PreInvocation',invocationNum:0,
    lastUserInput:'[协作](plugin;' + directory + ') ' + comment,...identity(firstConversation)});
  assert.equal(blocked.terminationBehavior,'terminate');
  assert.match(blocked.injectSteps[0].errorMessage.userMessage,/已提交/u);
  const pending = await f.getBridge();
  assert.deepEqual(pending.connections,[]);
  assert.equal(pending.antigravityPairingRequests[0].prompt,comment.trim());
  await f.send(request,identity(rejectedConversation),409,binding.token);
  const action = (name, requestId, status = 200) => f.action(name,status,{requestId});
  const approval = await action('allow-antigravity-pairing',pending.antigravityPairingRequests[0].id);
  assert.equal(approval.approved,true);
  assert.equal(approval.promptNode.text,comment.trim());
  const firstConnection = (await f.getBridge()).connections[0];
  assert.equal(firstConnection.conversationId,firstConversation);
  assert.equal(firstConnection.sidecarInstalled,true);
  assert.equal(firstConnection.sidecarSeen,false);
  assert.equal(f.opened(),0);
  const installedConfiguration = await fs.readFile(f.configFile, 'utf8');
  await f.send(request,identity(rejectedConversation),410,binding.token);

  await f.restart();
  assert.equal((await start()).pluginName,first.pluginName);
  await f.send(request,identity(rejectedConversation),200,binding.token);
  const rejected = (await f.getBridge()).antigravityPairingRequests[0];
  assert.deepEqual(await action('deny-antigravity-pairing',rejected.id),{approved:false});
  assert.equal((await f.getBridge()).connections.length,1);
  const secondConversation = randomUUID();
  await start();
  await f.send(request,identity(secondConversation),200,binding.token);
  const secondRequest = (await f.getBridge()).antigravityPairingRequests[0];
  const second = await action('allow-antigravity-pairing',secondRequest.id);
  assert.deepEqual(await fs.readdir(plugins),[first.pluginName]);
  const lists = (await f.getBridge()).connections;
  assert.deepEqual(lists.map(item => item.conversationId),[firstConversation,secondConversation]);
  assert.ok(lists.every(item => item.sharedAntigravity && item.sidecarInstalled && item.pluginName === first.pluginName));
  assert.equal(await fs.readFile(f.configFile,'utf8'),installedConfiguration);
  assert.deepEqual(await fs.readdir(path.join(f.configDirectory,'sidecars')),[firstConnection.sidecarName]);

  const otherWorkspace = path.join(f.root,'其他项目');
  await fs.mkdir(otherWorkspace);
  const otherProject = await f.send('/api/projects',{name:'其他项目'},201);
  const otherRoute = '/api/projects/' + otherProject.id + '/bridge';
  f.select(otherWorkspace);
  await f.send(otherRoute,{action:'antigravity-set-workspace'});
  const other = await f.send(otherRoute,{action:'start-antigravity-pairing'},201);
  assert.notEqual(other.pluginName,first.pluginName);
  const otherPlugin = path.join(otherWorkspace,'.agents','plugins',other.pluginName);
  const otherBinding = JSON.parse(await fs.readFile(path.join(otherPlugin,'scripts/canvas-guard.json'),'utf8'));
  const registry = JSON.parse(await fs.readFile(path.join(f.dataDirectory,'.canvas-plugin-connections.json'),'utf8'));
  const otherBundle = registry.antigravityConnectors.find(item => item.workspace === otherWorkspace).bundle;
  const otherWake = JSON.parse(await fs.readFile(path.join(f.dataDirectory,'插件配置',otherBundle,'canvas-wake.json'),'utf8'));
  const ignored = await f.send(request,identity(randomUUID()),200,binding.token);
  assert.equal(ignored.ignored,true);
  assert.deepEqual((await f.send(otherRoute)).antigravityPairingRequests,[]);
  assert.deepEqual(await f.send(otherRoute,{action:'cancel-antigravity-pairing'}),{cancelled:true});

  const [firstPair] = lists;
  const { sidecarName } = firstPair;
  const wakeDirectory = path.join(f.configDirectory,'sidecars',sidecarName);
  const worker = await import(pathToFileURL(path.join(wakeDirectory,'worker.mjs')));
  const stateFile = path.join(f.root,'反重力用户目录','.gemini','antigravity','sidecar_data',sidecarName,'data','canvas-wake.json');
  const wakeConfig = JSON.parse(await fs.readFile(stateFile,'utf8'));
  assert.notEqual(wakeConfig.token,binding.token);
  assert.equal(wakeConfig.conversationId,undefined);
  const history = new Map();
  const targets = [];
  const wake = () => worker.pollOnce(worker.validateConfiguration(wakeConfig),history,{
    send:async (...target) => { targets.push(target); return 'accepted'; },
  });
  assert.ok((await f.getBridge()).connections.every(item => !item.sidecarSeen));
  assert.deepEqual(targets,[]);
  const mcp = (name, args, token = binding.token) => f.send('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},200,token)
    .then(result => JSON.parse(result.result.content[0].text));
  for (const [index, pair] of lists.entries()) {
    const probe = await f.action('probe',202,{nodeId:pair.nodeId});
    assert.equal(probe.status,'waiting');
    if (index === 0) {
      assert.equal(probe.wakeConfirmedAt,undefined);
      assert.deepEqual(targets,[]);
      assert.ok((await f.getBridge()).connections.every(item => !item.sidecarSeen));
    }
    assert.equal(await wake(),'accepted');
    assert.ok((await f.getBridge()).connections.every(item => item.sidecarSeen));
    const [conversationId,deliveryId,mcpName] = targets.at(-1);
    assert.equal(conversationId,pair.conversationId);
    await f.send('/bridge/wake-start',{conversationId,deliveryId,wakeId:randomUUID(),consumerId:randomUUID()},403,otherWake.token);
    const lastUserInput = worker.buildWakeNotice(deliveryId,mcpName);
    const event = { conversationId,lastUserInput };
    const turn = await invoke({...event,hookEventName:'PreInvocation',invocationNum:0});
    assert.match(turn.injectSteps[0].systemMessage.systemMessage,/canvas_claim/u);
    const check = (operation,args) => invoke({...event,hookEventName:'PreToolUse',toolCall:{name:'mcp_' + mcpName + '_' + operation,args}});
    const claim = await check('canvas_claim',{deliveryId});
    assert.equal(claim.decision,'auto_approve');
    const rival = lists[1-index].conversationId;
    assert.equal((await mcp('canvas_claim',{deliveryId,...claim.overwrite,conversationId:rival})).prompt,undefined);
    assert.equal((await mcp('canvas_claim',{deliveryId,...claim.overwrite},otherBinding.token)).prompt,undefined);
    const task = await mcp('canvas_claim',{deliveryId,...claim.overwrite});
    const text = task.prompt.match(/CANVAS-CHECK-[A-F0-9]{16}$/u)[0];
    const complete = await check('canvas_complete',{deliveryId,text});
    assert.equal(complete.decision,'auto_approve');
    assert.deepEqual(await mcp('canvas_complete',{deliveryId,text,...complete.overwrite}),{accepted:true});
  }
  assert.deepEqual((await f.getBridge()).connections.map(item => item.probe.status),['passed','passed']);
  const result = await f.action('disconnect',200,{nodeId:second.nodeId});
  assert.equal(result.disconnected,true);
  assert.equal((await f.getBridge()).connections.length,1);
});

test('自动唤醒准备失败仍可审批反重力会话，修复配置后可重试', async t => {
  const f = await fixture(t, { initialInvite:false });
  f.select();
  await f.action('antigravity-set-workspace');
  const pairing = await f.action('start-antigravity-pairing',201);
  const original = '{无效设置';
  await fs.mkdir(f.configDirectory,{recursive:true});
  await fs.writeFile(f.configFile,original);
  const bindingFile = path.join(f.workspace,'.agents','plugins',pairing.pluginName,'scripts','canvas-guard.json');
  const { token } = JSON.parse(await fs.readFile(bindingFile,'utf8'));
  const conversationId = randomUUID();
  const prompt = '已获同意的提示词';
  await f.send('/bridge/request-antigravity-pairing',{
    conversationId,workspacePaths:[f.workspace],model:'Gemini · 隔离验收',prompt,
  },200,token);
  const request = (await f.getBridge()).antigravityPairingRequests[0];
  const approval = await f.action('allow-antigravity-pairing',200,{requestId:request.id});
  assert.equal(approval.approved,true);
  assert.equal(approval.promptNode.text,prompt);

  const approved = await f.getBridge();
  assert.deepEqual(approved.antigravityPairingRequests,[]);
  assert.equal(approved.connections.length,1);
  const connection = approved.connections[0];
  assert.equal(connection.nodeId,approval.nodeId);
  assert.equal(connection.conversationId,conversationId);
  assert.equal(connection.pluginSeen,true);
  assert.equal(connection.sidecarSeen,false);
  assert.notEqual(connection.sidecarInstalled,true);
  assert.match(connection.sidecarSetupError,/未改动/u);
  assert.equal(await fs.readFile(f.configFile,'utf8'),original);
  assert.equal(f.opened(),0);
  await f.action('probe',409,{nodeId:approval.nodeId});

  await fs.writeFile(f.configFile,'{}');
  await f.action('antigravity-sidecar',200,{nodeId:approval.nodeId});
  const [repaired] = (await f.getBridge()).connections;
  assert.equal(repaired.nodeId,approval.nodeId);
  assert.equal(repaired.conversationId,conversationId);
  assert.equal(repaired.sidecarInstalled,true);
  assert.equal(repaired.sidecarSeen,false);
  assert.equal(repaired.sidecarSetupError,undefined);
  assert.equal((await f.action('probe',202,{nodeId:approval.nodeId})).status,'waiting');
  await f.action('cancel-probe',200,{nodeId:approval.nodeId});
  const stateFile = path.join(f.root,'反重力用户目录','.gemini','antigravity','sidecar_data',repaired.sidecarName,'data','canvas-wake.json');
  const wake = JSON.parse(await fs.readFile(stateFile,'utf8'));
  await f.send('/bridge/wake',{protocol:2,consumerId:randomUUID()},204,wake.token);
  const [cancelled] = (await f.getBridge()).connections;
  assert.equal(cancelled.probe.status,'cancelled');
  assert.equal(cancelled.sidecarSeen,true);
});

test('可先保存项目工作区，设置本身不生成配对，后续邀请沿用且更换工作区后仍按项目隔离', async t => {
  const f = await fixture(t, { initialInvite: false });
  const set = () => f.action('antigravity-set-workspace');
  assert.deepEqual(await set(), { canceled: true });
  await f.action('antigravity-set-workspace', 400, { workspace: f.workspace });
  await f.action('antigravity-set-workspace', 400, { nodeId: randomUUID() });
  assert.equal(f.picks(), 1);
  f.select();
  assert.deepEqual(await set(), { workspace: f.workspace });
  assert.deepEqual((await f.getBridge()).invitations, []);
  assert.deepEqual((await f.getBridge()).connections, []);
  assert.deepEqual(await fs.readdir(f.workspace), []);
  await assert.rejects(fs.stat(path.join(f.dataDirectory, '插件配置')), { code: 'ENOENT' });
  await f.restart();
  assert.equal((await f.getBridge()).antigravityWorkspace, f.workspace);
  f.select(null);
  assert.deepEqual(await set(), { canceled: true });
  assert.equal((await f.getBridge()).antigravityWorkspace, f.workspace);

  const first = await f.send(f.route, { action: 'invite', provider: 'antigravity' }, 201);
  assert.deepEqual(await f.action('antigravity-use-workspace', 200, { nodeId: first.nodeId }), {
    workspace: f.workspace, pluginName: first.pluginName,
  });
  const replacement = path.join(f.root, '新的项目工作区');
  await fs.mkdir(replacement);
  f.select(replacement);
  assert.deepEqual(await set(), { workspace: replacement });
  assert.deepEqual(await fs.readdir(replacement), []);
  assert.equal((await f.getBridge()).invitations[0].workspace, f.workspace);
  await f.action('disconnect', 200, { nodeId: first.nodeId });
  await f.restart();
  assert.equal((await f.getBridge()).antigravityWorkspace, replacement);
  const other = await f.send('/api/projects', { name: '另一份项目设置' }, 201);
  const otherRoute = '/api/projects/' + other.id + '/bridge';
  assert.equal((await f.send(otherRoute)).antigravityWorkspace, undefined);
  f.select(f.workspace);
  await f.send(otherRoute, { action: 'antigravity-set-workspace' });
  assert.equal((await f.send(otherRoute)).antigravityWorkspace, f.workspace);
  assert.equal((await f.getBridge()).antigravityWorkspace, replacement);
  const second = await f.send(f.route, { action: 'invite', provider: 'antigravity' }, 201);
  const pickCount = f.picks();
  assert.deepEqual(await f.action('antigravity-use-workspace', 200, { nodeId: second.nodeId }), {
    workspace: replacement, pluginName: second.pluginName,
  });
  assert.equal(f.picks(), pickCount);
});

test('项目工作区拒绝联接、移走的目录及并发选择，保留有效设置', async t => {
  const f = await fixture(t, { initialInvite: false });
  const set = status => f.action('antigravity-set-workspace', status);
  f.select();
  await set();
  const link = path.join(f.root, '转发到实际目录的联接');
  await fs.symlink(f.workspace, link, 'junction');
  f.select(link);
  assert.match((await set(409)).error, /链接或联接/u);
  f.select(path.join(f.root, '已移走的目录'));
  assert.match((await set(409)).error, /无法访问/u);
  assert.equal((await f.getBridge()).antigravityWorkspace, f.workspace);

  const replacement = path.join(f.root, '新位置');
  await fs.mkdir(replacement);
  const entered = Promise.withResolvers();
  const picked = Promise.withResolvers();
  f.select(() => {
    entered.resolve();
    return picked.promise;
  });
  const saving = set();
  try {
    await entered.promise;
    assert.match((await set(409)).error, /正在选择本项目/u);
    assert.equal((await f.getBridge()).antigravityWorkspace, f.workspace);
  } finally {
    picked.resolve(replacement);
    await saving;
  }
  assert.equal((await f.getBridge()).antigravityWorkspace, replacement);
  assert.deepEqual(await fs.readdir(replacement), []);
});

test('按项目保留手动选择的反重力工作区，断开和重开后沿用，其他项目独立', async t => {
  const f = await fixture(t);
  assert.equal((await f.getBridge()).antigravityWorkspace, undefined);
  assert.match((await f.action('antigravity-use-workspace', 409)).error, /请先选择一次/u);
  assert.equal(f.picks(), 0);
  f.select();
  await f.action('antigravity-workspace');
  assert.equal((await f.getBridge()).antigravityWorkspace, f.workspace);
  await f.action('disconnect');
  await f.restart();
  assert.deepEqual((await f.getBridge()).invitations, []);
  assert.equal((await f.getBridge()).antigravityWorkspace, f.workspace);

  const another = await f.send('/api/projects', { name: '另一个反重力项目' }, 201);
  const anotherRoute = '/api/projects/' + another.id + '/bridge';
  const otherInvite = await f.send(anotherRoute, { action: 'invite', provider: 'antigravity' }, 201);
  assert.equal((await f.send(anotherRoute)).antigravityWorkspace, undefined);
  await f.send(anotherRoute, { action: 'antigravity-use-workspace', nodeId: otherInvite.nodeId }, 409);
  const otherWorkspace = path.join(f.root, '另一个工作区');
  await fs.mkdir(otherWorkspace);
  f.select(otherWorkspace);
  await f.send(anotherRoute, { action: 'antigravity-workspace', nodeId: otherInvite.nodeId });
  assert.equal((await f.send(anotherRoute)).antigravityWorkspace, otherWorkspace);
  assert.equal((await f.getBridge()).antigravityWorkspace, f.workspace);

  const next = await f.send(f.route, { action: 'invite', provider: 'antigravity' }, 201);
  assert.notEqual(next.pluginName, f.invite.pluginName);
  const picks = f.picks();
  assert.deepEqual(await f.action('antigravity-use-workspace', 200, { nodeId: next.nodeId }), {
    workspace: f.workspace, pluginName: next.pluginName,
  });
  assert.equal(f.picks(), picks);
  const saved = (await f.getBridge()).invitations.find(item => item.nodeId === next.nodeId);
  assert.equal(saved.workspace, f.workspace);
  assert.equal(saved.sidecarInstalled, undefined);
  const installed = JSON.parse(await fs.readFile(path.join(f.workspace, '.agents', 'plugins', next.pluginName, 'plugin.json'), 'utf8'));
  assert.equal(installed.name, next.pluginName);
  await assert.rejects(fs.stat(path.join(otherWorkspace, '.agents', 'plugins', next.pluginName)), { code:'ENOENT' });
});

test('从旧配对沿用唯一的真实工作区，隔离工作区不参与判断，目录移走后可重新选择', async t => {
  const f = await fixture(t);
  f.select();
  await f.action('antigravity-workspace');
  const isolated = await f.send(f.route, { action: 'invite', provider: 'antigravity' }, 201);
  const separate = await f.action('test-workspace', 201, { nodeId: isolated.nodeId });
  assert.notEqual(separate.workspace, f.workspace);
  assert.equal((await f.getBridge()).antigravityWorkspace, f.workspace);

  await f.restart(async () => {
    const registry = path.join(f.dataDirectory, '.canvas-plugin-connections.json');
    const saved = JSON.parse(await fs.readFile(registry, 'utf8'));
    delete saved.antigravityWorkspaces;
    await fs.writeFile(registry, JSON.stringify(saved));
  });
  assert.equal((await f.getBridge()).antigravityWorkspace, f.workspace);
  await f.action('disconnect');
  await f.restart();
  assert.equal((await f.getBridge()).antigravityWorkspace, f.workspace);
  const next = await f.send(f.route, { action: 'invite', provider: 'antigravity' }, 201);
  const moved = path.join(f.root, '已移走的工作区');
  await fs.rename(f.workspace, moved);
  assert.match((await f.action('antigravity-use-workspace', 409, { nodeId: next.nodeId })).error, /无法沿用.*重新选择/u);
  assert.equal((await f.getBridge()).invitations.find(item => item.nodeId === next.nodeId).workspace, undefined);
  f.select(moved);
  await f.action('antigravity-workspace', 200, { nodeId: next.nodeId });
  assert.equal((await f.getBridge()).antigravityWorkspace, moved);
});

test('图形配对安装仅写入所选工作区和本次 Sidecar，重开保留安装状态但在线信号须重新取得', async t => {
  const f = await fixture(t);
  const exported = f.invite;
  assert.equal(f.explorers(), 0);
  assert.deepEqual(await f.action('antigravity-workspace'), { canceled: true });
  assert.deepEqual(await fs.readdir(f.workspace), []);
  await fs.writeFile(path.join(f.workspace, '原项目文件.txt'), '保留');
  f.select();
  await f.action('antigravity-workspace', 400, { nodeId: exported.nodeId, directory: f.workspace });
  await f.action('antigravity-workspace', 404, { nodeId: 'wrong-pair' });
  const pluginDirectory = path.join(f.workspace, '.agents', 'plugins', exported.pluginName);
  const install = { workspace: f.workspace, pluginName: exported.pluginName };
  assert.deepEqual(await f.action('antigravity-workspace'), install);
  assert.deepEqual(await f.action('antigravity-workspace'), install);
  assert.equal(await fs.readFile(path.join(f.workspace, '原项目文件.txt'), 'utf8'), '保留');
  assert.deepEqual((await fs.readdir(pluginDirectory)).sort(), ['hooks.json', 'mcp_config.json', 'plugin.json', 'rules', 'scripts', 'skills']);
  assert.equal(JSON.parse(await fs.readFile(path.join(pluginDirectory, 'plugin.json'), 'utf8')).name, exported.pluginName);
  await assert.rejects(fs.stat(f.configDirectory), { code: 'ENOENT' });
  assert.equal((await f.getBridge()).invitations[0].workspace, f.workspace);

  await fs.mkdir(f.configDirectory, { recursive: true });
  const existing = { user: { configured: true }, sidecars: { another: { enabled: true }, [exported.sidecarName]: { enabled: false, extra: '保留' } } };
  await fs.writeFile(f.configFile, '\uFEFF' + JSON.stringify(existing));
  const installed = { installed: true, sidecarName: exported.sidecarName };
  assert.deepEqual(await f.action('antigravity-sidecar'), installed);
  const written = await fs.readFile(f.configFile, 'utf8');
  existing.sidecars[exported.sidecarName].enabled = true;
  assert.deepEqual(JSON.parse(written), existing);
  assert.deepEqual((await fs.readdir(f.sidecarDirectory)).sort(), ['sidecar.json', 'worker.mjs']);
  assert.deepEqual(await fs.readFile(f.wakeFile), await fs.readFile(path.join(exported.directory, 'canvas-wake.json')));
  const sidecarManifest = JSON.parse(await fs.readFile(path.join(f.sidecarDirectory, 'sidecar.json'), 'utf8'));
  if (process.platform === 'win32') {
    assert.equal(sidecarManifest.command, f.nativeApp);
    assert.equal(sidecarManifest.env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(sidecarManifest.env.CANVAS_ANTIGRAVITY_AGENTAPI, f.nativeApi);
  } else {
    assert.equal(sidecarManifest.command, 'node');
  }
  assert.deepEqual(await f.action('antigravity-sidecar'), installed);
  assert.equal(await fs.readFile(f.configFile, 'utf8'), written);
  assert.deepEqual((await fs.readdir(f.configDirectory)).sort(), ['config.json', 'sidecars']);

  const { token } = JSON.parse(await fs.readFile(f.wakeFile, 'utf8'));
  let state = (await f.getBridge()).invitations[0];
  assert.equal(state.sidecarInstalled, true);
  assert.equal(state.sidecarSeen, false);
  assert.ok(!JSON.stringify(state).includes(token));
  await f.send('/bridge/wake', { protocol: 2, consumerId: randomUUID() }, 204, token);
  state = (await f.getBridge()).invitations[0];
  assert.equal(state.sidecarSeen, true);
  assert.equal(state.pluginSeen, false);
  assert.deepEqual(await f.action('open-antigravity', 200, {}), { opened: true });
  assert.equal(f.opened(), 1);
  await f.restart();
  state = (await f.getBridge()).invitations[0];
  assert.equal(state.workspace, f.workspace);
  assert.equal(state.sidecarInstalled, true);
  assert.equal(state.sidecarSeen, false);
  assert.deepEqual(await f.action('antigravity-sidecar'), installed);
});

test('图形配对拒绝联接目录和同名插件，不修改目标已有文件', async t => {
  const f = await fixture(t);
  const outside = path.join(f.root, '不应写入');
  await fs.mkdir(outside);
  f.select();
  const agents = path.join(f.workspace, '.agents');
  await fs.symlink(outside, agents, 'junction');
  assert.match((await f.action('antigravity-workspace', 409)).error, /链接|联接/u);
  assert.deepEqual(await fs.readdir(outside), []);
  await fs.unlink(agents);
  const target = path.join(agents, 'plugins', f.invite.pluginName);
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(target, 'plugin.json'), '外部插件');
  assert.match((await f.action('antigravity-workspace', 409)).error, /不会覆盖/u);
  assert.equal(await fs.readFile(path.join(target, 'plugin.json'), 'utf8'), '外部插件');
  assert.equal((await f.getBridge()).invitations[0].workspace, undefined);
});

test('图形启用拒绝损坏的设置、兼容方式重复启用和已变更的 Sidecar 程序', async t => {
  const f = await fixture(t);
  const original = '{无效设置';
  await fs.mkdir(f.configDirectory, { recursive: true });
  await fs.writeFile(f.configFile, original);
  assert.match((await f.action('antigravity-sidecar', 409)).error, /未改动/u);
  assert.equal(await fs.readFile(f.configFile, 'utf8'), original);
  await assert.rejects(fs.stat(f.wakeFile), { code: 'ENOENT' });
  const legacy = JSON.stringify({ sidecars: { [f.invite.sidecarId]: { enabled: true } } });
  await fs.writeFile(f.configFile, legacy);
  assert.match((await f.action('antigravity-sidecar', 409)).error, /避免重复唤醒/u);
  assert.equal(await fs.readFile(f.configFile, 'utf8'), legacy);
  await assert.rejects(fs.stat(f.sidecarDirectory), { code: 'ENOENT' });
  await fs.writeFile(f.configFile, '{}');
  const source = path.join(f.invite.directory, 'sidecars', f.invite.sidecarName, 'worker.mjs');
  await fs.appendFile(source, '\n// 被外部更改。\n');
  assert.match((await f.action('antigravity-sidecar', 409)).error, /与当前画布版本不符/u);
  assert.equal(await fs.readFile(f.configFile, 'utf8'), '{}');
  assert.equal((await f.getBridge()).invitations[0].sidecarInstalled, undefined);
});

test('首次图形启用只创建所需设置，重试拒绝覆盖不同的唤醒数据', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.action('antigravity-sidecar'), { installed: true, sidecarName: f.invite.sidecarName });
  const config = await fs.readFile(f.configFile, 'utf8');
  assert.deepEqual(JSON.parse(config), { sidecars: { [f.invite.sidecarName]: { enabled: true } } });
  assert.deepEqual((await fs.readdir(f.configDirectory)).sort(), ['config.json', 'sidecars']);
  await fs.writeFile(f.wakeFile, '该位置已有不同的配置');
  assert.match((await f.action('antigravity-sidecar', 409)).error, /不会覆盖/u);
  assert.equal(await fs.readFile(f.wakeFile, 'utf8'), '该位置已有不同的配置');
  assert.equal(await fs.readFile(f.configFile, 'utf8'), config);
});

test('重新启用原配对时安全迁移旧启动清单，并保留会话和配置', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  f.select();
  await f.action('antigravity-workspace');
  const pluginDirectory = path.join(f.workspace, '.agents', 'plugins', f.invite.pluginName);
  const registration = JSON.parse(await fs.readFile(path.join(pluginDirectory, 'scripts', 'canvas-registration.json'), 'utf8'));
  const conversationId = randomUUID();
  await f.send('/bridge/register-conversation', { code: registration.code, conversationId }, 200, registration.token);
  await f.action('antigravity-sidecar');
  const wake = await fs.readFile(f.wakeFile);
  const config = await fs.readFile(f.configFile);
  const installed = path.join(f.sidecarDirectory, 'sidecar.json');
  const legacy = await fs.readFile(path.join(f.invite.directory, 'sidecars', f.invite.sidecarName, 'sidecar.json'));
  await fs.writeFile(installed, legacy);
  await f.action('antigravity-sidecar');
  const repaired = JSON.parse(await fs.readFile(installed, 'utf8'));
  assert.equal(repaired.command, f.nativeApp);
  assert.equal(repaired.env.CANVAS_ANTIGRAVITY_AGENTAPI, f.nativeApi);
  assert.deepEqual(await fs.readFile(f.wakeFile), wake);
  assert.deepEqual(await fs.readFile(f.configFile), config);
  assert.equal((await f.getBridge()).connections[0].conversationId, conversationId);
  const unknown = Buffer.from('{"command":"其他程序"}\n');
  await fs.writeFile(installed, unknown);
  assert.match((await f.action('antigravity-sidecar', 409)).error, /不会覆盖/u);
  assert.deepEqual(await fs.readFile(installed), unknown);
});
