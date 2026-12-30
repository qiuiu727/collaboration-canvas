import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.mjs';
import { wireWorkflow } from './fixtures/workflow-wiring.mjs';

test('独立程序插件配对、自检、真实运行及删除会话后的重新配对', async t => {
  const markerDir = fileURLToPath(new URL('./', import.meta.url));
  const dataDirectory = await mkdtemp(path.join(markerDir, 'bridge-smoke-'));
  const desktopToken = randomUUID();
  let service;
  t.after(async () => {
    await service?.close();
    await rm(dataDirectory, { force: true, recursive: true });
  });
  const opened = [];
  const codexPath = String.raw`C:\Canvas Fixture\codex.exe`;
  let selected;
  let pickerCalls = 0;
  const options = {
    port: 0, desktopToken, dataDirectory, delayMs: 10, openDirectory: async directory => opened.push(directory),
    pickCodexExecutable: async () => { pickerCalls++; return selected; },
  };
  service = await startServer(options);
  async function json(url, { payload, authorization, status = 200, method, desktop = true, origin } = {}) {
    const response = await fetch(service.origin + url, {
      method: method ?? (payload === undefined ? 'GET' : 'POST'),
      headers: {
        ...(desktop ? { 'x-canvas-client':'1', 'x-canvas-desktop':desktopToken } : {}),
        ...(authorization ? { authorization: 'Bearer ' + authorization } : {}),
        ...(origin ? { origin } : {}),
        ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const text = await response.text();
    assert.equal(response.status,status,text);
    return text ? JSON.parse(text) : null;
  }
  const original = '  按原文回答。\r\n保留换行与缩进。  ';
  const project = await json('/api/projects', {
    status: 201,
    payload: wireWorkflow({
      name:'插件隔离验收', goal:'验证本机桥接', workflowPrompt:'',
      nodes: [
        {id:'prompt',type:'prompt',title:'原文',text:original,x:25,y:140},
        {id:'ag',type:'session',provider:'antigravity',title:'敏感的自定义节点名',text:'做方案',x:336,y:140},
        {id:'codex',type:'session',provider:'codex',title:'Codex',text:'自检备用',x:640,y:140},
      ],
      edges:[{id:'raw',from:'prompt',to:'ag'}],
    },'ag'),
  });
  const projectPath = '/api/projects/' + project.id;
  const pickCodex = { action:'pick-codex', nodeId:'codex' };
  assert.equal((await json(projectPath + '/bridge')).canPickCodex,true);
  await json(projectPath + '/bridge', { payload:pickCodex, desktop:false, status:403 });
  await json(projectPath + '/bridge', { payload:{...pickCodex,nodeId:'ag'},status:404 });
  assert.equal(pickerCalls,0);
  assert.deepEqual(await json(projectPath + '/bridge', { payload:pickCodex }),{executable:null});
  selected = 'codex.exe';
  await json(projectPath + '/bridge', { payload:pickCodex,status:400 });
  selected = codexPath;
  assert.deepEqual(await json(projectPath + '/bridge', { payload:pickCodex }),{executable:codexPath});
  assert.equal(pickerCalls,3);
  await json(projectPath + '/bridge', {payload:{action:'rebind-codex',nodeId:'codex',executable:42},status:400});
  const conversationId = randomUUID();
  await json(projectPath + '/bridge', { payload:{action:'identity-setup',nodeId:'prompt'},status:404 });
  const exportIdentity = () => json(projectPath + '/bridge', { payload:{action:'identity-setup',nodeId:'ag'} });
  const [identity, identityAgain] = await Promise.all([exportIdentity(), exportIdentity()]);
  assert.deepEqual(identity, identityAgain);
  assert.equal(path.basename(identity.directory), 'collab-canvas-identity');
  assert.equal(JSON.parse(await readFile(path.join(identity.directory, 'plugin.json'), 'utf8')).name, 'collab-canvas-identity');
  assert.match(await readFile(path.join(identity.directory, 'hooks.json'), 'utf8'), /PreInvocation/);
  assert.deepEqual((await json(projectPath + '/bridge')).connections, []);
  await json(projectPath + '/runs',{payload:{mode:'real',originId:'ag'},status:409});
  const exported = await json(projectPath + '/bridge',{
    status:201,
    payload:{action:'prepare',nodeId:'ag',conversationId},
  });
  const plugin = JSON.parse(await readFile(path.join(exported.directory,'mcp_config.json'),'utf8'));
  const token = Object.values(plugin.mcpServers)[0].env.CANVAS_BRIDGE_TOKEN;
  const sidecar = JSON.parse(await readFile(path.join(exported.directory,'canvas-wake.json'),'utf8'));
  const guardConfig = JSON.parse(await readFile(path.join(exported.directory,'scripts/canvas-guard.json'),'utf8'));
  assert.equal(exported.guardRequired,true);
  assert.ok(guardConfig.token === token);
  const rpc = (method, params, authorization = token) => json('/mcp', { desktop:false, authorization,
    payload:{jsonrpc:'2.0', id:4, method, params},
  }).then(response => response.result);
  async function tool(name,args,authorization = token) {
    return JSON.parse((await rpc('tools/call',{name,arguments:args},authorization)).content[0].text);
  }
  const turn = job => ({ conversationId:job.conversationId, deliveryId:job.deliveryId, turnId:job.deliveryId });
  const arm = (job, authorization = token, status = 200) => json('/bridge/turn-guard', {
    desktop:false, authorization,payload:turn(job),status,
  });
  async function authorizeTool(name, args, authorization = token) {
    const { deliveryId, text, question } = args;
    const { guardReceipt } = await json('/bridge/authorize-tool', { desktop:false,authorization,
      payload:{...turn(args),tool:name,arguments:{deliveryId,text,question}},
    });
    return { ...args, guardReceipt };
  }
  async function guardedTool(name, args, authorization = token) {
    return tool(name,await authorizeTool(name,args,authorization),authorization);
  }
  const initialization = await rpc('initialize',{protocolVersion:'2025-11-25'});
  assert.equal(initialization.serverInfo.name,'collaboration-canvas');
  assert.equal((await tool('canvas_register',{conversationId})).registered,true);
  const wake = (status=200) => json('/bridge/wake',{payload:{conversationId},desktop:false,authorization:sidecar.token,status});
  const consumerId = randomUUID();
  const wakeV2 = (status=200, consumer=consumerId) => json('/bridge/wake',{
    payload:{conversationId,protocol:2,consumerId:consumer},desktop:false,authorization:sidecar.token,status,
  });
  const confirmWake = (offer, { consumer=consumerId, authorization=sidecar.token, status=200 }={}) => json('/bridge/wake-start',{
    payload:{...offer,consumerId:consumer},desktop:false,authorization,status,
  });
  await wake(204);
  const paths = await json(projectPath + '/bridge');
  assert.equal(paths.connections[0].directory, await realpath(exported.directory));
  assert.equal(paths.startRequest, null);
  assert.match(guardConfig.startCode, /^[A-F0-9]{16}$/u);
  assert.equal(paths.connections[0].startCommand, '协作画布发起协作 ' + guardConfig.startCode);
  const startRequest = parameters => json('/bridge/request-start', {
    desktop:false, authorization:token, payload:{ code:guardConfig.startCode, conversationId }, ...parameters,
  });
  const dismiss = requestId => json(projectPath + '/bridge', { payload:{ action:'dismiss-start', requestId } });
  await startRequest({ origin:'http://127.0.0.1:1025', status:403 });
  await startRequest({ authorization:sidecar.token, status:401 });
  await startRequest({ payload:{ code:guardConfig.startCode, conversationId, mode:'real' }, status:400 });
  await json('/bridge/request-start', { authorization:token, desktop:false, status:405 });
  const firstRequest = await startRequest();
  assert.deepEqual(await startRequest(), firstRequest);
  assert.deepEqual((await json(projectPath + '/bridge')).startRequest, firstRequest);
  assert.equal(firstRequest.nodeId, 'ag');
  assert.equal(firstRequest.provider, 'antigravity');
  assert.equal((await json(projectPath + '/runs')).length, 0);
  await json(projectPath + '/bridge', {
    desktop:false, authorization:token, payload:{ action:'dismiss-start', requestId:firstRequest.id }, status:403,
  });
  assert.deepEqual(await dismiss(firstRequest.id), { dismissed:true });
  const secondRequest = await startRequest();
  assert.notEqual(secondRequest.id, firstRequest.id);
  assert.deepEqual(await dismiss(firstRequest.id), { dismissed:false });
  assert.equal((await json(projectPath + '/bridge')).startRequest.id, secondRequest.id);
  const openedAgain = await json(projectPath + '/bridge', { payload:{action:'open-setup',nodeId:'ag'} });
  assert.equal(openedAgain.directory, paths.connections[0].directory);
  assert.deepEqual(opened, [identity.directory, identity.directory, paths.connections[0].directory]);

  const status = async () => (await json(projectPath + '/bridge')).connections[0];
  const probe = await json(projectPath + '/bridge', { payload:{ action:'probe', nodeId:'ag' }, status:202 });
  assert.equal(probe.status,'waiting');
  await json(projectPath + '/runs',{payload:{mode:'real',originId:'ag'},status:409});
  assert.equal((await json(projectPath + '/bridge')).startRequest.id, secondRequest.id);
  await json(projectPath + '/bridge', { payload:{action:'probe',nodeId:'ag'},status:409 });
  const check = await wakeV2();
  assert.deepEqual(Object.keys(check).sort(), ['conversationId','deliveryId','wakeId']);
  assert.deepEqual(await wakeV2(),check);
  assert.equal((await status()).sidecarProtocol,2);
  assert.equal((await status()).probe.wakeConfirmedAt,undefined);
  await wake(204);
  await arm(check,token,404);
  await confirmWake(check,{authorization:token,status:401});
  assert.deepEqual(await confirmWake(check),{started:true});
  const confirmedProbe = (await status()).probe;
  assert.match(confirmedProbe.wakeConfirmedAt,/^\d{4}-/u);
  assert.match(confirmedProbe.message,/Sidecar 已确认.*等待命令结果/u);
  assert.equal(confirmedProbe.wakeOutcome,undefined);
  assert.equal(confirmedProbe.guardCheckedAt,undefined);
  const otherConsumer = randomUUID();
  await wakeV2(204,otherConsumer);
  await confirmWake(check,{consumer:otherConsumer,status:409});
  assert.deepEqual(await wakeV2(),check);
  assert.deepEqual(await confirmWake(check),{started:true});
  assert.equal((await status()).probe.wakeConfirmedAt,confirmedProbe.wakeConfirmedAt);
  assert.match((await tool('canvas_claim', { deliveryId:check.deliveryId })).error,/当前 Antigravity 会话/);
  assert.match((await tool('canvas_claim', { ...check, conversationId:randomUUID() })).error,/当前 Antigravity 会话/);
  assert.match((await tool('canvas_claim',check)).error,/宿主钩子证明/);
  await arm(check,sidecar.token,401);
  assert.deepEqual(await arm(check),{guarded:true});
  const checkedProbe = (await status()).probe;
  assert.match(checkedProbe.guardCheckedAt,/^\d{4}-/u);
  assert.match(checkedProbe.message,/已核对.*等待会话领取/);
  await json('/bridge/wake-report',{desktop:false,authorization:sidecar.token,payload:{...check,consumerId,outcome:'accepted'}});
  await wakeV2(204);
  assert.equal((await status()).probe.wakeOutcome,'accepted');
  assert.equal((await status()).probe.message,checkedProbe.message);
  assert.equal((await status()).probe.wakeConfirmedAt,confirmedProbe.wakeConfirmedAt);
  const probeClaim = await authorizeTool('canvas_claim',check);
  const beforeProbeClaim = (await status()).probe;
  assert.match(beforeProbeClaim.claimToolCheckedAt,/^\d{4}-/u);
  assert.equal(beforeProbeClaim.status,'waiting');
  assert.equal(beforeProbeClaim.claimedAt,undefined);
  assert.equal(JSON.stringify(beforeProbeClaim).includes(probeClaim.guardReceipt),false);
  const checkTask = await tool('canvas_claim',probeClaim);
  assert.equal(checkTask.kind,'probe');
  assert.doesNotMatch(JSON.stringify(checkTask),/插件隔离验收|敏感的自定义节点名|做方案|保留换行与缩进/);
  assert.equal((await status()).probe.status,'claimed');
  const marker = checkTask.prompt.match(/CANVAS-CHECK-[A-F0-9]{16}$/u)[0];
  const probeComplete = await authorizeTool('canvas_complete',{...check,text:marker});
  const beforeProbeComplete = (await status()).probe;
  assert.match(beforeProbeComplete.completeToolCheckedAt,/^\d{4}-/u);
  assert.equal(beforeProbeComplete.status,'claimed');
  assert.equal(JSON.stringify(beforeProbeComplete).includes(probeComplete.guardReceipt),false);
  assert.deepEqual(await tool('canvas_complete',probeComplete),{accepted:true});
  assert.equal((await status()).probe.status,'passed');
  assert.equal((await status()).probe.guarded,true);

  await json(projectPath + '/bridge', { payload:{ action:'probe', nodeId:'ag' }, status:202 });
  const cancelled = await wakeV2();
  await json(projectPath + '/bridge', { payload:{ action:'cancel-probe', nodeId:'ag' } });
  assert.equal((await status()).probe.status,'cancelled');
  assert.match((await tool('canvas_claim',cancelled)).error,/已取消/);
  await confirmWake(cancelled,{status:404});
  await arm(cancelled,token,404);

  const active = await json(projectPath + '/runs',{payload:{mode:'real',originId:'ag'},status:201});
  assert.equal((await json(projectPath + '/bridge')).startRequest, null);
  await startRequest({ status:409 });
  await json(projectPath + '/bridge',{payload:{action:'rebind-codex',nodeId:'codex',executable:codexPath},status:409});
  await json(projectPath + '/bridge', { payload:{action:'probe',nodeId:'ag'},status:409 });
  const first = await wake();
  await arm(first);
  const toClaim = await authorizeTool('canvas_claim',first);
  const pendingClaim = await json(projectPath + '/runs/' + active.id);
  assert.equal(pendingClaim.tasks[0].status,'dispatched');
  assert.match(pendingClaim.tasks[0].claimToolCheckedAt,/^\d{4}-/u);
  assert.equal(pendingClaim.tasks[0].receivedAt,null);
  assert.equal(JSON.stringify(pendingClaim).includes(toClaim.guardReceipt),false);
  assert.equal(pendingClaim.events.at(-1).type,'claim-tool');
  const claimed = await tool('canvas_claim',toClaim);
  assert.equal(claimed.prompt,original);
  assert.match(claimed.context.scope,/项目文件只读/);
  const inFlight = await json(projectPath + '/runs/' + active.id);
  assert.equal(inFlight.tasks[0].status,'received');
  assert.match(inFlight.tasks[0].guardCheckedAt,/^\d{4}-/u);
  assert.deepEqual(inFlight.events.filter(event => event.taskId === first.deliveryId).map(event => event.type),['dispatch','guard','claim-tool','receive']);
  const toComplete = await authorizeTool('canvas_complete',{...first,text:'已按原样收到'});
  const pendingReply = await json(projectPath + '/runs/' + active.id);
  assert.equal(pendingReply.tasks[0].status,'received');
  assert.equal(pendingReply.tasks[0].reply,null);
  assert.match(pendingReply.tasks[0].completeToolCheckedAt,/^\d{4}-/u);
  assert.equal(JSON.stringify(pendingReply).includes(toComplete.guardReceipt),false);
  assert.equal(pendingReply.events.at(-1).type,'complete-tool');
  assert.deepEqual(await tool('canvas_complete',toComplete),{accepted:true});
  const acknowledged = await authorizeTool('canvas_complete',{...first,text:'已按原样收到'});
  assert.deepEqual(acknowledged,toComplete);
  assert.deepEqual(await tool('canvas_complete',acknowledged),{accepted:true});
  assert.match((await tool('canvas_claim',toClaim)).error,/任务不存在/u);
  const savedReply = await json(projectPath + '/runs/' + active.id);
  assert.equal(savedReply.events.filter(event => event.taskId === first.deliveryId && event.type === 'reply').length,1);
  assert.equal(savedReply.events.filter(event => event.taskId === first.deliveryId && event.type === 'complete-tool').length,1);
  const finale = await wake();
  await arm(finale);
  assert.equal((await guardedTool('canvas_claim',finale)).kind,'summary');
  await guardedTool('canvas_complete',{...finale,text:'搭桥验收完成'});
  const history = await json(projectPath + '/runs/' + active.id);
  assert.equal(history.status,'completed');
  assert.equal(history.summary,null);
  assert.equal(history.tasks.at(-1).reply,'搭桥验收完成');
  const canonicalNode = project.nodes.find(node => node.id === 'ag');
  const alias = { ...canonicalNode, id:'ag-alias', sessionId:canonicalNode.id, title:'替身旧名称', text:'备用分工' };
  const otherPlacement = { ...alias, id:'ag-other-alias', text:'核对分工' };
  const bridgePath = projectPath + '/bridge';
  const rename = { action:'rename-session', nodeId:'ag', title:'  Alice 的会话  ' };
  await json(bridgePath, { payload:rename, desktop:false, authorization:token, status:403 });
  await json(bridgePath, { payload:{ ...rename, title:' ' }, status:400 });
  const added = await json(projectPath,{ method:'PUT', payload:wireWorkflow({ nodes:[alias,otherPlacement], edges:[] }, alias.id) });
  assert.deepEqual(added.nodes.map(({ id,sessionId }) => ({ id,sessionId })),
    [{ id:'ag-alias',sessionId:'ag' },{ id:'ag-other-alias',sessionId:'ag' }]);
  await json(bridgePath,{ payload:{ action:'prepare',nodeId:alias.id,conversationId:randomUUID() }, status:409 });
  assert.deepEqual(await json(bridgePath, { payload:rename }),{ nodeId:'ag', title:'Alice 的会话' });
  assert.equal((await json(bridgePath)).connections.length,1);
  assert.deepEqual((await json(projectPath)).nodes.map(node => [node.title,node.text]),
    [['Alice 的会话','备用分工'],['Alice 的会话','核对分工']]);
  await startRequest();
  const aliased = await json(projectPath + '/runs', { payload:{mode:'real',originId:alias.id},status:201 });
  assert.equal((await json(bridgePath)).startRequest,null);
  assert.deepEqual(aliased.origin,{id:alias.id,provider:'antigravity',title:'Alice 的会话',sessionId:'ag'});
  assert.equal(aliased.awaitingInput,true);
  await wake(204);
  const aliasInput = '  请按当前别名分工执行。  ';
  const submitted = await json(projectPath + '/runs/' + aliased.id + '/input', {
    payload:{ text:aliasInput, requestId:randomUUID() },status:202,
  });
  assert.equal(submitted.initialInput.text,aliasInput);
  const aliasDelivery = await wake();
  await arm(aliasDelivery);
  const aliasClaim = await guardedTool('canvas_claim',aliasDelivery);
  assert.deepEqual(aliasClaim.to,aliased.origin);
  assert.equal(aliasClaim.prompt,aliasInput);
  await json(bridgePath,{payload:{action:'disconnect',nodeId:'ag'},status:409});
  await guardedTool('canvas_complete',{...aliasDelivery,text:'已按别名分工执行'});
  const aliasOutput = await wake();
  await arm(aliasOutput);
  await guardedTool('canvas_claim',aliasOutput);
  await guardedTool('canvas_complete',{...aliasOutput,text:'别名执行完成'});
  assert.equal((await json(projectPath + '/runs/' + aliased.id)).status,'completed');
  await json(projectPath,{ method:'PUT', payload:{
    nodes:project.nodes,edges:project.edges,workflowConnections:project.workflowConnections,
  } });
  await startRequest();
  await json(projectPath + '/bridge', { payload:{ action:'probe', nodeId:'ag' }, status:202 });
  const stopping = await wakeV2();
  assert.deepEqual(await confirmWake(stopping),{started:true});
  const stoppingConfirmedAt = (await status()).probe.wakeConfirmedAt;
  assert.equal((await status()).probe.status,'waiting');
  await service.close();
  service = await startServer(options);
  const connections = await json(projectPath + '/bridge');
  assert.equal(connections.startRequest, null);
  assert.equal(connections.connections[0].pluginSeen,true);
  assert.equal(connections.connections[0].title,'Alice 的会话');
  assert.equal(connections.connections[0].sidecarSeen,false);
  assert.equal(connections.connections[0].sidecarProtocol,undefined);
  assert.equal(connections.connections[0].probe.status,'cancelled');
  assert.equal(connections.connections[0].probe.wakeConfirmedAt,stoppingConfirmedAt);
  assert.match(connections.connections[0].evidence.lastCompletedAt,/^\d{4}-/u);
  assert.equal(connections.connections[0].directory, paths.connections[0].directory);
  await wake(204);
  assert.equal((await json(projectPath + '/bridge')).connections[0].sidecarSeen,true);
  assert.equal((await status()).sidecarProtocol,1);
  assert.match((await tool('canvas_claim',stopping)).error,/已取消/);
  const activeAfterRestart = await json(projectPath + '/runs', { payload:{mode:'real',originId:'ag'}, status:201 });
  const firstAfterRestart = await wake();
  const saved = await json(projectPath);
  let replacement = { ...saved.nodes.find(node => node.id === 'ag'), id:'replacement' };
  await json(projectPath, { method:'PUT', payload:wireWorkflow({
    nodes:[saved.nodes.find(node => node.id === 'prompt'), replacement],
    edges:[{id:'new-raw',from:'prompt',to:replacement.id}],
  },replacement.id) });
  const blocked = await json(projectPath + '/bridge', { payload:{action:'prepare',nodeId:replacement.id,conversationId}, status:409 });
  assert.match(blocked.error, /结束当前真实运行/);
  await json(projectPath + '/bridge', {payload:{action:'disconnect',nodeId:'ag'},status:409});
  await arm(firstAfterRestart);
  assert.equal((await guardedTool('canvas_claim',firstAfterRestart)).prompt,original);
  await guardedTool('canvas_complete',{...firstAfterRestart,text:'运行期间继续使用原会话'});
  const finalAfterRestart = await wake();
  await arm(finalAfterRestart);
  assert.equal((await guardedTool('canvas_claim',finalAfterRestart)).kind,'summary');
  await guardedTool('canvas_complete',{...finalAfterRestart,text:'保留运行快照直到结束'});
  assert.equal((await json(projectPath + '/runs/' + activeAfterRestart.id)).status,'completed');
  assert.deepEqual((await json(bridgePath)).connections.map(item => item.nodeId), ['ag']);
  assert.deepEqual(await json(bridgePath, { payload:rename }), { nodeId:'ag', title:'Alice 的会话' });
  await json(bridgePath, { payload:{action:'probe',nodeId:'ag'}, status:202 });
  await json(bridgePath, { payload:{action:'cancel-probe',nodeId:'ag'} });
  const removedLegacy = await json(bridgePath, { payload:{action:'disconnect',nodeId:'ag'} });
  assert.deepEqual(removedLegacy.project.nodes.map(node => node.id), ['prompt','replacement']);
  assert.deepEqual((await json(projectPath + '/bridge')).connections,[]);
  await json('/mcp',{desktop:false,authorization:token,status:401,payload:{jsonrpc:'2.0',id:3,method:'tools/list'}});
  await wake(401);
  const rebound = await json(projectPath + '/bridge', { payload:{action:'prepare',nodeId:replacement.id,conversationId}, status:201 });
  assert.equal(rebound.conversationId, conversationId);
  assert.equal((await json(projectPath + '/bridge')).connections[0].nodeId, replacement.id);
  const reboundConfig = JSON.parse(await readFile(path.join(rebound.directory,'mcp_config.json'),'utf8'));
  const reboundToken = Object.values(reboundConfig.mcpServers)[0].env.CANVAS_BRIDGE_TOKEN;
  assert.equal((await tool('canvas_register',{conversationId},reboundToken)).registered,true);
  await json(projectPath + '/bridge', { payload:{...rename,nodeId:replacement.id} });
  const deleted = await json(projectPath + '/bridge', { payload:{action:'disconnect',nodeId:replacement.id} });
  assert.deepEqual(deleted.project.nodes.map(node => node.id), ['prompt']);
  assert.deepEqual((await json(projectPath)).nodes, deleted.project.nodes);
  assert.deepEqual((await json(projectPath + '/bridge')).connections,[]);
  await json('/mcp',{desktop:false,authorization:reboundToken,status:401,payload:{jsonrpc:'2.0',id:3,method:'tools/list'}});

  replacement = { ...replacement,id:'fresh-after-disconnect' };
  await json(projectPath, { method:'PUT', payload:wireWorkflow({nodes:[replacement],edges:[]},replacement.id) });
  const pendingPair = await json(projectPath + '/bridge', { payload:{action:'prepare',nodeId:replacement.id},status:201 });
  assert.equal(pendingPair.conversationId,null);
  assert.match(pendingPair.registration.command,/^协作画布确认登记 [A-F0-9]{16}$/u);
  const proof = JSON.parse(await readFile(path.join(pendingPair.directory,'scripts/canvas-registration.json'),'utf8'));
  const dynamicSidecar = JSON.parse(await readFile(path.join(pendingPair.directory,'canvas-wake.json'),'utf8'));
  assert.equal(Object.hasOwn(dynamicSidecar,'conversationId'),false);
  assert.equal(pendingPair.registration.command,'协作画布确认登记 ' + proof.code);
  assert.equal(JSON.stringify(pendingPair).includes(proof.token),false);
  await service.close();
  service = await startServer(options);
  assert.deepEqual((await status()).registration,pendingPair.registration);
  const dynamicWake = (expected = 200) => json('/bridge/wake', {
    desktop:false, authorization:dynamicSidecar.token,payload:{},status:expected,
  });
  const register = (authorization,binding,expected = 200) => json('/bridge/register-conversation', {
    desktop:false,authorization,payload:binding,status:expected,
  });
  const binding = { code:proof.code,conversationId };
  await dynamicWake(204);
  await register(dynamicSidecar.token,binding,401);
  await register(proof.token,{...binding,code:'0000000000000000'},403);
  assert.deepEqual(await register(proof.token,binding),{provider:'antigravity',conversationId,registered:true});
  assert.equal((await status()).registration,undefined);
  assert.equal((await status()).conversationId,conversationId);
  await json(projectPath + '/bridge',{payload:{action:'probe',nodeId:replacement.id},status:202});
  const dynamicJob = await dynamicWake();
  assert.equal(dynamicJob.conversationId,conversationId);
  await arm(dynamicJob,proof.token);
  const dynamicClaim = await guardedTool('canvas_claim',dynamicJob,proof.token);
  await guardedTool('canvas_complete',{...dynamicJob,text:dynamicClaim.prompt.split('\n').at(-1)},proof.token);
  assert.equal((await status()).probe.status,'passed');
  assert.equal((await status()).probe.guarded,true);

  const multi = await json('/api/projects', { status:201,payload:{ name:'多反重力插件验收',goal:'验证导出独立',nodes:[
    { ...replacement,id:'multi-a' }, { ...replacement,id:'multi-b' },
  ] } });
  const packages = await Promise.all(multi.nodes.filter(node => node.type === 'session').map(node => json('/api/projects/' + multi.id + '/bridge',{
    payload:{action:'prepare',nodeId:node.id},status:201,
  })));
  assert.equal(packages.length,2);
  for (const key of ['pluginName','mcpServerName','sidecarName','sidecarId']) assert.notEqual(packages[0][key],packages[1][key]);
  for (const bundle of packages) {
    const readJson = file => readFile(path.join(bundle.directory,file),'utf8').then(JSON.parse);
    assert.equal((await readJson('plugin.json')).name,bundle.pluginName);
    const { mcpServers } = await readJson('mcp_config.json');
    assert.equal(bundle.pluginName + '_' + Object.keys(mcpServers)[0],bundle.mcpServerName);
    assert.equal((await readJson('canvas-wake.json')).mcpServerName,bundle.mcpServerName);
    assert.equal(bundle.sidecarId,bundle.pluginName + '/' + bundle.sidecarName);
    assert.equal((await readJson('sidecars/' + bundle.sidecarName + '/sidecar.json')).command,'node');
  }

  const waiting = { ...replacement, id:'waiting-registration', x:650 };
  await json(projectPath, { method:'PUT', payload:{nodes:[replacement, waiting],edges:[]} });
  const waitingPack = await json(projectPath + '/bridge', {
    payload:{action:'prepare',nodeId:waiting.id},status:201,
  });
  const waitingProof = JSON.parse(await readFile(path.join(waitingPack.directory,'scripts/canvas-registration.json'),'utf8'));
  const waitingBinding = {code:waitingProof.code,conversationId:randomUUID()};
  await json(projectPath + '/runs',{payload:{mode:'real',originId:replacement.id},status:201});
  const locked = await register(waitingProof.token,waitingBinding,423);
  assert.match(locked.error,/结束当前真实运行/);
  const pending = (await json(projectPath + '/bridge')).connections.find(pair => pair.nodeId === waiting.id);
  assert.equal(pending.conversationId,null);
  await json(projectPath + '/runs/command',{payload:{action:'stop'}});
  assert.deepEqual(await register(waitingProof.token,waitingBinding),{
    provider:'antigravity',conversationId:waitingBinding.conversationId,registered:true,
  });
});
