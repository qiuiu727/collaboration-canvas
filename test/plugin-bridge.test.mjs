import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '../src/runtime.mjs';
import { wireWorkflow } from './fixtures/workflow-wiring.mjs';
import { createPluginBridge } from '../src/integrations/bridge/plugin-bridge.mjs';
import { handlePluginRpc } from '../src/integrations/bridge/bridge-http.mjs';
import { diagnoseDeliveryTimeout } from '../src/integrations/bridge/delivery-timeout.mjs';
import { summarizeQueueResult } from '../src/integrations/codex/scripts/queue-command.mjs';

function authorize(value) {
  return 'Bearer ' + value;
}

function descriptor(provider, nodeId) {
  return { projectId: 'demo', nodeId, provider, conversationId: randomUUID() };
}

function envelope(pair, prompt = '完整派发提示词\r\n保留原文') {
  return {
    id: randomUUID(), kind: 'dispatch',
    projectId: pair.projectId, runId: randomUUID(), prompt,
    from: { id: 'origin', title: '上游', provider: 'codex' },
    to: { id: pair.nodeId, title: pair.nodeId, provider: pair.provider },
    context: { scope: '仅讨论，文件只读。' },
  };
}

test('只能从具备回合检查且已完成登记的本机会话排队发起协作', () => {
  const owner = descriptor('codex','requester');
  const another = descriptor('antigravity','another');
  const identities = [];
  const bridge = createPluginBridge({ wakeCodex:() => assert.fail('启动请求不得唤醒宿主') });
  const pair = bridge.pair({ ...owner, conversationId:null, guardRequired:true });
  const auth = authorize(pair.token);
  const body = { code:pair.startCode, conversationId:owner.conversationId };
  const gate = identity => identities.push(identity);
  assert.match(pair.startCode,/^[A-F0-9]{16}$/u);
  assert.equal(bridge.list(owner.projectId)[0].startCommand,undefined);
  assert.throws(() => bridge.requestStart(auth,body,gate),{status:409});
  bridge.confirmRegistration(auth,{code:pair.registrationCode,conversationId:owner.conversationId});
  assert.equal(bridge.list(owner.projectId)[0].startCommand,'协作画布发起协作 ' + pair.startCode);

  const agent = bridge.pair({ ...another, guardRequired:true });
  const agentAuth = authorize(agent.token);
  const agentBody = { code:agent.startCode,conversationId:another.conversationId };
  assert.throws(() => bridge.requestStart(agentAuth,agentBody,gate),{status:409});
  bridge.register(agentAuth,another);
  assert.throws(() => bridge.requestStart(authorize(agent.wakeToken),agentBody,gate),{status:401});
  assert.throws(() => bridge.requestStart(auth,{...body,conversationId:another.conversationId},gate),{status:403});
  assert.throws(() => bridge.requestStart(auth,{...body,code:body.code + '\n'},gate),{status:403});
  assert.throws(() => bridge.requestStart(auth,{...body,conversationId:'无效编号'},gate),{status:400});
  assert.throws(() => bridge.requestStart(auth,body),/缺少画布启动请求校验/u);
  assert.deepEqual(identities,[]);
  assert.throws(() => bridge.requestStart(auth,body,() => {
    throw Object.assign(new Error('项目正在运行'),{status:409});
  }),{status:409});
  assert.equal(bridge.pendingStart(owner.projectId),null);

  const accepted = bridge.requestStart(auth,body,gate);
  assert.deepEqual(Object.keys(accepted).sort(),['expiresAt','id','nodeId','provider','requestedAt']);
  assert.equal(accepted.nodeId,owner.nodeId);
  assert.equal(accepted.provider,owner.provider);
  assert.equal(Date.parse(accepted.expiresAt) - Date.parse(accepted.requestedAt),5 * 60 * 1000);
  assert.deepEqual(identities,[{projectId:owner.projectId,nodeId:owner.nodeId,provider:owner.provider}]);
  assert.deepEqual(bridge.pendingStart(owner.projectId),accepted);
  assert.deepEqual(bridge.requestStart(auth,body,gate),accepted);
  assert.throws(() => bridge.requestStart(agentAuth,agentBody,gate),{status:409});
  assert.equal(bridge.dismissStart(owner.projectId,randomUUID()),false);
  assert.deepEqual(bridge.pendingStart(owner.projectId),accepted);
  assert.equal(bridge.dismissStart(owner.projectId,accepted.id),true);
  assert.equal(bridge.dismissStart(owner.projectId,accepted.id),false);
  assert.equal(bridge.pendingStart(owner.projectId),null);
  assert.equal(bridge.requestStart(agentAuth,agentBody,gate).provider,'antigravity');
});

test('项目释放一次撤销所有凭据并允许同一会话重新配对', () => {
  let failSave = false;
  let persisted;
  const bridge = createPluginBridge({ onChange(records) {
    if (failSave) throw new Error('隔离配对持久化失败');
    persisted = structuredClone(records);
  } });
  const old = descriptor('codex', 'old-codex');
  const pair = bridge.pair({ ...old, guardRequired:true });
  const auth = authorize(pair.token);
  bridge.register(auth,old);
  bridge.requestStart(auth,{code:pair.startCode,conversationId:old.conversationId},() => {});
  const invitation = bridge.pair({ ...descriptor('antigravity','invitation'), conversationId:null, guardRequired:true, roster:true });
  const other = { ...descriptor('codex','keep'), projectId:'keep-project' };
  bridge.pair(other);

  failSave = true;
  assert.throws(() => bridge.releaseProject(old.projectId), /隔离配对持久化失败/u);
  assert.equal(bridge.pluginInfo(auth).registered,true);
  assert.ok(bridge.pendingStart(old.projectId));

  failSave = false;
  bridge.releaseProject(old.projectId);
  assert.deepEqual(bridge.list(old.projectId),[]);
  assert.equal(bridge.pendingStart(old.projectId),null);
  assert.throws(() => bridge.pluginInfo(auth), {status:401});
  assert.throws(() => bridge.pluginInfo(authorize(invitation.token)), {status:401});
  assert.throws(() => bridge.pollWake(authorize(invitation.wakeToken),{}), {status:401});
  assert.deepEqual(persisted.map(item=>item.projectId),[other.projectId]);
  const next = { ...old, projectId:'new-project' };
  const replacement = bridge.pair(next);
  assert.equal(bridge.register(authorize(replacement.token),next).registered,true);
});

test('配对编号随配对保留，启动请求按项目隔离并在五分钟后失效', () => {
  let current = Date.now();
  let stored;
  const now = () => current;
  const owner = descriptor('codex','saved');
  const otherProject = { ...descriptor('codex','saved'), projectId:'other' };
  const bridge = createPluginBridge({ now,onChange:records => { stored = structuredClone(records); } });
  const gate = () => {};
  const { token, startCode } = bridge.pair({ ...owner, guardRequired:true });
  const auth = authorize(token);
  bridge.register(auth,owner);
  const body = { code:startCode,conversationId:owner.conversationId };
  const first = bridge.requestStart(auth,body,gate);
  const other = bridge.pair({ ...otherProject, guardRequired:true });
  const otherAuth = authorize(other.token);
  const otherBody = { code:other.startCode,conversationId:otherProject.conversationId };
  bridge.register(otherAuth,otherProject);
  const separate = bridge.requestStart(otherAuth,otherBody,gate);
  assert.equal(bridge.dismissStart(otherProject.projectId,first.id),false);
  assert.deepEqual(bridge.pendingStart(otherProject.projectId),separate);
  assert.equal(stored.find(record => record.projectId === owner.projectId).startCode,startCode);
  assert.ok(!JSON.stringify(stored).includes(first.id));

  const restored = createPluginBridge({ savedPairs:stored,now });
  assert.equal(restored.pendingStart(owner.projectId),null);
  assert.equal(restored.list(owner.projectId)[0].startCommand,'协作画布发起协作 ' + startCode);
  const newRequest = restored.requestStart(auth,body,gate);
  current = Date.parse(newRequest.expiresAt);
  assert.equal(restored.pendingStart(owner.projectId),null);
  assert.notEqual(restored.requestStart(auth,body,gate).id,newRequest.id);
  restored.close();
  assert.equal(restored.pendingStart(owner.projectId),null);

  stored = stored.map(({startCode:unused,...record}) => record);
  const legacy = createPluginBridge({ savedPairs:stored,now });
  assert.equal(legacy.register(auth,owner).registered,true);
  assert.equal(legacy.list(owner.projectId)[0].startCommand,undefined);
  assert.throws(() => legacy.requestStart(auth,body,gate),{status:409});
});

test('换绑、删除和移除节点使当前启动请求失效，持久化失败保持原配对', () => {
  let failSave = false;
  const owner = descriptor('codex','replace');
  const bridge = createPluginBridge({ onChange() { if (failSave) throw new Error('隔离存储失败'); } });
  const bind = () => bridge.pair({ ...owner, guardRequired:true });
  const request = pair => {
    const auth = authorize(pair.token);
    bridge.register(auth,owner);
    return bridge.requestStart(auth,{code:pair.startCode,conversationId:owner.conversationId},() => {});
  };
  const original = bind();
  const first = request(original);
  failSave = true;
  assert.throws(bind,/隔离存储失败/u);
  assert.throws(() => bridge.disconnect(owner.projectId,owner.nodeId),/隔离存储失败/u);
  assert.deepEqual(bridge.pendingStart(owner.projectId),first);
  failSave = false;
  const replacement = bind();
  assert.equal(bridge.pendingStart(owner.projectId),null);
  assert.throws(() => request(original),{status:401});
  assert.notEqual(request(replacement).id,first.id);
  bridge.disconnect(owner.projectId,owner.nodeId);
  assert.equal(bridge.pendingStart(owner.projectId),null);
  request(bind());
  bridge.reconcileProject({ id:owner.projectId,nodes:[] });
  assert.equal(bridge.pendingStart(owner.projectId),null);
});

test('Codex 没有共享宿主时已入队的请求保留为待恢复', () => {
  const stdout = 'Queued message 12345678\r\n';
  const warning = 'Warning: message was queued, but could not resume thread: start a local daemon or specify a server with --remote\r\n';
  assert.deepEqual(summarizeQueueResult(stdout,warning),{outcome:'uncertain',detail:'queued-not-resumed'});
  assert.deepEqual(summarizeQueueResult('',warning),{outcome:'uncertain'});
  assert.deepEqual(summarizeQueueResult(stdout,''),{outcome:'accepted'});
  const progress = { wakeOutcome:'uncertain',wakeDetail:'queued-not-resumed' };
  const options = { provider:'codex',requireGuard:true };
  const timeout = diagnoseDeliveryTimeout(progress,options);
  assert.equal(timeout.stage,'guard');
  assert.match(timeout.message,/已进入 Codex 队列.*尚未恢复/);
  assert.equal(diagnoseDeliveryTimeout({...progress,guardCheckedAt:'已核对'},options).stage,'claim');
});

test('派发前 Sidecar 离线可在恢复后重试同一轮，已经完成的上游轮次不再派活', async () => {
  let current = Date.now();
  let saved;
  let codexAuth;
  const source = descriptor('codex','source');
  const target = descriptor('antigravity','target');
  const composed = '恢复后仅派发一次的完整提示词。';
  const codexRounds = [];
  const bridge = createPluginBridge({ now:() => current, async wakeCodex(conversationId,deliveryId) {
    const turn = { conversationId,deliveryId,turnId:randomUUID() };
    bridge.guardTurn(codexAuth,turn);
    const claim = bridge.authorizeTool(codexAuth,{ ...turn,tool:'canvas_claim',arguments:{deliveryId} });
    const taken = bridge.claim(codexAuth,{ ...turn,...claim });
    codexRounds.push(taken.kind);
    const text = taken.kind === 'compose' ? composed : '已完成本轮。';
    const proof = bridge.authorizeTool(codexAuth,{ ...turn,tool:'canvas_complete',arguments:{deliveryId,text} });
    bridge.complete(codexAuth,{ ...turn,...proof,text });
    if (taken.kind === 'compose') current += 12001;
  } });
  codexAuth = authorize(bridge.pair({ ...source,guardRequired:true }).token);
  bridge.register(codexAuth,source);
  const ag = bridge.pair({ ...target,guardRequired:true });
  const targetAuth = authorize(ag.token);
  const wakeAuth = authorize(ag.wakeToken);
  bridge.register(targetAuth,target);
  const worker = { conversationId:target.conversationId,protocol:2,consumerId:randomUUID() };
  assert.equal(bridge.pollWake(wakeAuth,worker),null);
  bridge.assertIdle(target.projectId,target.nodeId,target.provider,{requireGuard:true});

  const runtime = createRuntime({
    store:{ recoverRuns() {}, saveRun(run) { saved = structuredClone(run); } },
    adapters:{ codex:bridge.transport('codex'),antigravity:bridge.transport('antigravity') },
  });
  const project = wireWorkflow({ id:source.projectId,name:'隔离重试测试',goal:'串联两端',context:'',mode:'real',maxRounds:10,timeoutSeconds:10,
    nodes:[
      { id:source.nodeId,type:'session',provider:source.provider,title:'Codex',text:'统筹',inputs:['in'],outputs:['out'] },
      { id:target.nodeId,type:'session',provider:target.provider,title:'反重力',text:'讨论',inputs:['in'],outputs:['out'] },
    ],
    edges:[{ id:'send',from:source.nodeId,to:target.nodeId }],
  },source.nodeId);
  runtime.start(project,source.nodeId);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saved.status,'failed');
  assert.equal(saved.retryable,true);
  const failed = saved.tasks.at(-1);
  assert.equal(failed.kind,'dispatch');
  assert.equal(failed.attempts,1);
  assert.equal(failed.error,'请先连接反重力项目的 Sidecar。');
  assert.equal(failed.wakeOutcome,undefined);
  assert.deepEqual(codexRounds,['brief','compose']);

  assert.equal(bridge.pollWake(wakeAuth,worker),null);
  runtime.command(project.id,'retry');
  await new Promise(resolve => setImmediate(resolve));
  const offer = bridge.pollWake(wakeAuth,worker);
  assert.equal(offer?.deliveryId,failed.id);
  const lease = { ...offer,consumerId:worker.consumerId };
  bridge.startWake(wakeAuth,lease);
  bridge.wakeReport(wakeAuth,{ ...lease,outcome:'accepted' });
  const turn = { conversationId:target.conversationId,deliveryId:offer.deliveryId,turnId:offer.deliveryId };
  bridge.guardTurn(targetAuth,turn);
  const receipt = bridge.authorizeTool(targetAuth,{ ...turn,tool:'canvas_claim',arguments:{deliveryId:offer.deliveryId} });
  assert.equal(bridge.claim(targetAuth,{ ...turn,...receipt }).prompt,composed);
  const reply = { deliveryId:offer.deliveryId,text:'已讨论并回传。' };
  const proof = bridge.authorizeTool(targetAuth,{ ...turn,tool:'canvas_complete',arguments:reply });
  bridge.complete(targetAuth,{ ...turn,...reply,...proof });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saved.status,'completed');
  assert.deepEqual(codexRounds,['brief','compose','return','summary']);
  assert.deepEqual(saved.tasks.filter(task => task.kind === 'dispatch').map(task => [task.id,task.attempts]),[[failed.id,2]]);
  assert.equal(bridge.pollWake(wakeAuth,worker),null);
});

test('选中的 Codex 程序在派发前失效时仍明确尚未送达', () => {
  let available = true;
  const bridge = createPluginBridge({ checkCodex:() => available,wakeCodex:() => assert.fail('失效路径不得开始唤醒') });
  const owner = descriptor('codex','stale-path');
  const auth = authorize(bridge.pair({ ...owner,guardRequired:true }).token);
  bridge.register(auth,owner);
  bridge.assertIdle(owner.projectId,owner.nodeId,owner.provider,{requireGuard:true});
  available = false;
  assert.throws(() => bridge.transport('codex').deliver({ ...envelope(owner),mode:'real' }),{
    status:409, delivery:'not-sent', message:'本机 Codex 唤醒程序不可用，请在连接设置更换程序后重新自检。',
  });
});

test('目标回合确认先于 CLI 返回时保留两个证据，超时归因到领取', async () => {
  const owner = descriptor('codex','target');
  const pendingWake = Promise.withResolvers();
  let deliveryId;
  const bridge = createPluginBridge({ timeoutMs:250, wakeCodex: async (_id, taskId) => {
    deliveryId = taskId;
    return pendingWake.promise;
  } });
  const auth = authorize(bridge.pair({ ...owner, guardRequired:true }).token);
  bridge.register(auth, owner);
  bridge.probe(owner.projectId, { id:owner.nodeId, provider:owner.provider });
  await Promise.resolve();
  const scope = { deliveryId, conversationId:owner.conversationId, turnId:randomUUID() };
  bridge.guardTurn(auth, scope);
  const guarded = bridge.list(owner.projectId)[0].probe;
  assert.match(guarded.message,/已核对.*等待会话领取/);
  assert.match(guarded.guardCheckedAt,/^\d{4}-/u);
  pendingWake.resolve({ outcome:'accepted' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bridge.list(owner.projectId)[0].probe.wakeOutcome,'accepted');
  assert.equal(bridge.list(owner.projectId)[0].probe.message,guarded.message);
  await wait(300);
  const result = bridge.list(owner.projectId)[0].probe;
  assert.equal(result.status,'timed-out');
  assert.equal(result.timeoutStage,'claim');
  assert.equal(result.guardCheckedAt,guarded.guardCheckedAt);
  assert.match(result.message,/已核对.*尚未领取/);
  assert.throws(() => bridge.guardTurn(auth,scope),{status:404});
});

test('协作回合证明保护原文，单次收据绑定工具与内容，取消后无法重开', async () => {
  let current = Date.now();
  let saved;
  let writes = 0;
  let received = 0;
  const checks = [];
  const checked = (kind, timestamp) => checks.push([kind,timestamp]);
  const bridge = createPluginBridge({ now:() => current, wakeCodex:async () => {}, onChange:records => {
    saved = records;
    writes += 1;
  } });
  const owner = descriptor('codex','target');
  const other = descriptor('codex','other');
  const auth = authorize(bridge.pair({ ...owner,guardRequired:true }).token);
  const legacy = authorize(bridge.pair(other).token);
  bridge.register(auth,owner);
  bridge.register(legacy,other);
  assert.throws(() => bridge.transport('codex').deliver({...envelope(other),mode:'real'}),/更新配对包/);
  const assignment = { ...envelope(owner), mode:'real' };
  const pending = bridge.transport('codex').deliver(assignment,{ onToolChecked:checked,onReceived:() => { received += 1; } });
  const { conversationId } = owner;
  const deliveryId = assignment.id;
  const turnId = randomUUID();
  const guard = { deliveryId,conversationId,turnId };
  const claim = proof => bridge.claim(auth,{deliveryId,conversationId,guardReceipt:proof});
  const authorizeCall = (tool, arguments_) => bridge.authorizeTool(auth,{...guard,tool,arguments:arguments_}).guardReceipt;
  assert.throws(() => bridge.guardTurn(auth,guard),{status:404});
  await Promise.resolve();
  assert.throws(() => claim(),/宿主钩子证明/);
  assert.throws(() => bridge.guardTurn(legacy,guard),{status:409});
  assert.throws(() => bridge.guardTurn(auth,{...guard,conversationId:other.conversationId}),{status:403});
  assert.throws(() => authorizeCall('canvas_claim',{deliveryId}),/尚未启用/);
  assert.deepEqual(bridge.guardTurn(auth,guard), {guarded:true});
  assert.deepEqual(bridge.guardTurn(auth,guard), {guarded:true});
  assert.throws(() => bridge.guardTurn(auth,{...guard,turnId:randomUUID()}),{status:409});
  assert.throws(() => authorizeCall('write_file',{deliveryId}),{status:403});
  assert.throws(() => authorizeCall('canvas_claim',{deliveryId,toolSummary:'领取任务'}),{status:403});
  assert.throws(() => authorizeCall('canvas_complete',{deliveryId,text:'未领取'}),{status:409});
  assert.deepEqual(checks,[]);
  const claimCheckedAt = new Date(current).toISOString();
  const expired = authorizeCall('canvas_claim',{deliveryId});
  current += 60000;
  assert.throws(() => claim(expired),{status:403});
  const active = authorizeCall('canvas_claim',{deliveryId});
  assert.equal(claim(active).prompt,assignment.prompt);
  assert.throws(() => claim(active),{status:403});
  const repeatedClaim = authorizeCall('canvas_claim',{deliveryId});
  assert.notEqual(repeatedClaim,active);
  assert.equal(claim(repeatedClaim).prompt,assignment.prompt);
  assert.equal(received,1);
  assert.deepEqual(checks,[['claim',claimCheckedAt]]);

  const result = { text:'  保留正文\r\n以及回问  ',question:'选哪个方案？' };
  assert.throws(() => authorizeCall('canvas_complete',{deliveryId,text:' '}),{status:400});
  assert.deepEqual(checks,[['claim',claimCheckedAt]]);
  const completeCheckedAt = new Date(current).toISOString();
  const guardReceipt = authorizeCall('canvas_complete',{deliveryId,...result});
  authorizeCall('canvas_complete',{deliveryId,...result});
  const complete = { deliveryId,conversationId,guardReceipt,...result };
  assert.throws(() => bridge.complete(auth,{...complete,question:'换掉回问'}),{status:403});
  assert.deepEqual(bridge.complete(auth,complete),{accepted:true});
  const savedCount = writes;
  const same = { ...guard,tool:'canvas_complete',arguments:{deliveryId,...result} };
  assert.deepEqual(bridge.authorizeTool(auth,same),{guardReceipt});
  assert.deepEqual(bridge.complete(auth,complete),{accepted:true});
  assert.throws(() => bridge.authorizeTool(auth,{...same,conversationId:other.conversationId}),{status:403});
  assert.throws(() => bridge.authorizeTool(auth,{...same,turnId:randomUUID()}),{status:403});
  assert.throws(() => bridge.authorizeTool(auth,{...same,deliveryId:randomUUID()}),{status:404});
  assert.throws(() => bridge.authorizeTool(auth,{...same,arguments:{...same.arguments,text:result.text.trim()}}),{status:409});
  assert.throws(() => bridge.authorizeTool(auth,{...same,arguments:{deliveryId,text:result.text}}),{status:409});
  assert.throws(() => bridge.authorizeTool(auth,{...same,arguments:{...same.arguments,guardReceipt}}),{status:403});
  assert.throws(() => authorizeCall('canvas_claim',{deliveryId}),{status:404});
  assert.throws(() => claim(repeatedClaim),{status:404});
  assert.throws(() => bridge.complete(auth,{...complete,guardReceipt:randomUUID()}),{status:403});
  assert.equal(writes,savedCount);
  assert.deepEqual(await pending,result);
  assert.throws(() => bridge.guardTurn(auth,guard),{status:404});
  assert.deepEqual(checks,[['claim',claimCheckedAt],['complete',completeCheckedAt]]);
  assert.equal(JSON.stringify(saved).includes(guardReceipt),false);
  assert.equal(JSON.stringify(saved).includes(result.question),false);

  const reopened = createPluginBridge({ savedPairs:saved,now:() => current });
  assert.throws(() => reopened.authorizeTool(auth,same),{status:404});
  assert.throws(() => reopened.complete(auth,complete),{status:404});
  current += 59999;
  assert.deepEqual(bridge.authorizeTool(auth,same),{guardReceipt});
  assert.deepEqual(bridge.complete(auth,complete),{accepted:true});
  current += 1;
  assert.throws(() => bridge.authorizeTool(auth,same),{status:403});
  assert.throws(() => bridge.complete(auth,complete),{status:403});
  assert.equal(writes,savedCount);
  const second = descriptor('codex','second-pair');
  const secondAuth = authorize(bridge.pair({...second,guardRequired:true}).token);
  bridge.register(secondAuth,second);
  assert.throws(() => bridge.authorizeTool(secondAuth,{...same,conversationId:second.conversationId}),{status:404});

  const stop = new AbortController();
  const stoppedAssignment = {...assignment,id:randomUUID()};
  const stoppedGuard = {...guard,deliveryId:stoppedAssignment.id};
  const stopped = bridge.transport('codex').deliver(stoppedAssignment,{signal:stop.signal,onToolChecked:checked});
  await Promise.resolve();
  bridge.guardTurn(auth,stoppedGuard);
  stop.abort(new Error('已停止'));
  await assert.rejects(stopped,/已停止/);
  assert.throws(() => bridge.guardTurn(auth,stoppedGuard),{status:404});
  assert.throws(() => bridge.authorizeTool(auth,{...stoppedGuard,tool:'canvas_complete',arguments:{deliveryId:stoppedGuard.deliveryId,text:'已停止'}}),
    {status:404});
  assert.equal(checks.length,2);
});

test('自检公开两次工具核对时间而不暴露收据、标记或宿主审批结论', async () => {
  let current = Date.now();
  let records;
  let deliveryId;
  const owner = descriptor('codex','tool-check');
  const bridge = createPluginBridge({ timeoutMs:250, now:() => current, onChange:value => { records = structuredClone(value); },
    wakeCodex:async (_conversationId,id) => { deliveryId = id; } });
  const auth = authorize(bridge.pair({ ...owner,guardRequired:true }).token);
  bridge.register(auth,owner);
  const probe = () => bridge.list(owner.projectId)[0].probe;
  bridge.probe(owner.projectId,{ id:owner.nodeId,provider:owner.provider });
  await Promise.resolve();
  const turn = { deliveryId,conversationId:owner.conversationId,turnId:randomUUID() };
  bridge.guardTurn(auth,turn);
  assert.equal(probe().claimToolCheckedAt,undefined);
  const first = bridge.authorizeTool(auth,{ ...turn,tool:'canvas_claim',arguments:{deliveryId} });
  const claimToolCheckedAt = new Date(current).toISOString();
  assert.equal(probe().claimToolCheckedAt,claimToolCheckedAt);
  assert.equal(probe().claimedAt,undefined);
  assert.equal(probe().status,'waiting');
  assert.match(diagnoseDeliveryTimeout(probe(),{ provider:owner.provider,requireGuard:true }).message,/已核对领取工具，尚未收到领取/u);
  const { prompt } = bridge.claim(auth,{ ...turn,...first });
  const marker = prompt.split('\n').at(-1);
  assert.equal(probe().status,'claimed');
  current += 1000;
  const second = bridge.authorizeTool(auth,{ ...turn,tool:'canvas_complete',arguments:{deliveryId,text:marker} });
  const completeToolCheckedAt = new Date(current).toISOString();
  assert.equal(probe().completeToolCheckedAt,completeToolCheckedAt);
  assert.equal(probe().status,'claimed');
  assert.match(probe().message,/已核对回传工具，等待实际回传/u);
  assert.equal(records[0].probe.completeToolCheckedAt,completeToolCheckedAt);

  const restarted = createPluginBridge({ savedPairs:records });
  const reopenedProbe = restarted.list(owner.projectId)[0].probe;
  assert.equal(reopenedProbe.status,'cancelled');
  assert.equal(reopenedProbe.claimToolCheckedAt,claimToolCheckedAt);
  assert.equal(reopenedProbe.completeToolCheckedAt,completeToolCheckedAt);
  assert.throws(() => restarted.complete(auth,{ ...turn,...second,text:marker }),{status:404});
  await wait(300);
  assert.equal(probe().timeoutStage,'reply');
  assert.match(probe().message,/已核对回传工具，尚未收到回传/u);
  const publicEvidence = JSON.stringify(bridge.list(owner.projectId));
  for (const privateValue of [first.guardReceipt,second.guardReceipt,marker]) {
    assert.equal(publicEvidence.includes(privateValue),false);
    assert.equal(JSON.stringify(records).includes(privateValue),false);
  }
});

test('登记短语需对应本机包，重启、重试与不同会话冲突均保留配对约束', () => {
  const first = descriptor('codex','first');
  const second = descriptor('codex','second');
  let records;
  let current = Date.now();
  let refuseWrite = false;
  const options = { now: () => current, onChange: value => {
    if (refuseWrite) throw new Error('无法写入存储');
    records = value;
  } };
  const bridge = createPluginBridge(options);
  const a = bridge.pair({ ...first, conversationId:null });
  const b = bridge.pair({ ...second, conversationId:null });
  const authA = authorize(a.token);
  const authB = authorize(b.token);
  const serialize = JSON.stringify(bridge.list(first.projectId));
  assert.equal(serialize.includes(a.token),false);
  assert.equal(serialize.includes(b.token),false);
  assert.throws(() => bridge.register(authA,first), /确认短语/);
  assert.throws(() => bridge.assertReady(first.projectId,first.nodeId,first.provider), { status:409 });
  const reopened = createPluginBridge({ ...options, savedPairs:records });
  const proof = { code:a.registrationCode, conversationId:first.conversationId };
  assert.throws(() => reopened.confirmRegistration(authB,proof),{ status:403 });
  refuseWrite = true;
  assert.throws(() => reopened.confirmRegistration(authA,proof), /无法写入存储/);
  assert.equal(reopened.pluginInfo(authA).conversationId,null);
  refuseWrite = false;
  const confirmed = { provider:'codex',conversationId:first.conversationId,registered:true };
  assert.deepEqual(reopened.confirmRegistration(authA,proof),confirmed);
  assert.deepEqual(reopened.confirmRegistration(authA,proof),confirmed);
  assert.throws(() => reopened.confirmRegistration(authA,{...proof,conversationId:second.conversationId}),{status:403});
  assert.throws(() => reopened.confirmRegistration(authB,{...proof,code:b.registrationCode}),{status:409});
  const beforeExpiry = reopened.list(first.projectId).find(item => item.nodeId === second.nodeId).registration;
  current = Date.parse(beforeExpiry.expiresAt);
  assert.equal(reopened.list(first.projectId).find(item => item.nodeId === second.nodeId).registration.expired,true);
  assert.throws(() => reopened.confirmRegistration(authB,{code:b.registrationCode,conversationId:second.conversationId}),{status:410});
  assert.equal(reopened.list(first.projectId).find(item => item.nodeId === first.nodeId).registration,undefined);
});

test('Codex 唤醒只接收会话编号与任务编号，授权连接领取原文并提交回执', async () => {
  const sent = [];
  let current = Date.now();
  const bridge = createPluginBridge({ now:() => current,wakeCodex: async (...args) => sent.push(args.slice(0, 2)) });
  const owner = descriptor('codex','owner');
  const other = descriptor('codex','other');
  const a = authorize(bridge.pair(owner).token);
  const b = authorize(bridge.pair(other).token);
  assert.equal(bridge.pluginInfo(a).registered, false);
  assert.throws(() => bridge.register(a, { conversationId: other.conversationId }), { status: 403 });
  bridge.register(a, owner);
  bridge.register(b, other);
  const notice = [];
  const assignment = envelope(owner);
  const result = bridge.transport('codex').deliver(assignment, {
    onReceived: () => notice.push('receive'),
    onProcessing: () => notice.push('process'),
  });
  await Promise.resolve();
  assert.deepEqual(sent, [[owner.conversationId, assignment.id]]);
  assert.throws(() => bridge.claim(b, { deliveryId: assignment.id }), { status: 404 });
  const first = bridge.claim(a, { deliveryId: assignment.id });
  const repeat = bridge.claim(a, { deliveryId: assignment.id });
  assert.equal(first.prompt, assignment.prompt);
  assert.deepEqual(first, repeat);
  assert.deepEqual(notice, ['receive']);
  const payload = { deliveryId: assignment.id, text: '已完成', question: '范围？' };
  assert.deepEqual(bridge.complete(a, payload), { accepted: true });
  current += 60001;
  assert.deepEqual(bridge.complete(a, payload), { accepted: true });
  assert.throws(() => bridge.complete(a, { ...payload, text: '另一个结果' }), { status: 409 });
  assert.deepEqual(await result, { text: '已完成', question: '范围？' });
});

test('反重力 Sidecar 每个编号只拿到一次唤醒，取消后拒绝迟到的领取与回执', async () => {
  const bridge = createPluginBridge();
  const ag = descriptor('antigravity','ag');
  const { token, wakeToken } = bridge.pair(ag);
  const auth = authorize(token);
  const wakeAuth = authorize(wakeToken);
  bridge.register(auth, ag);
  assert.throws(() => bridge.pollWake(auth, ag), { status: 401 });
  assert.equal(bridge.pollWake(wakeAuth, ag), null);
  assert.equal(bridge.list(ag.projectId)[0].sidecarProtocol, 1);
  const assignment = envelope(ag);
  const controller = new AbortController();
  const confirmations = [];
  const pending = bridge.transport('antigravity').deliver(assignment, {
    signal: controller.signal, onWakeConfirmed: timestamp => confirmations.push(timestamp),
  });
  const wake = bridge.pollWake(wakeAuth, ag);
  assert.equal(wake.deliveryId, assignment.id);
  assert.equal(wake.conversationId, ag.conversationId);
  assert.match(wake.wakeId, /^[0-9a-f-]{36}$/u);
  assert.equal(bridge.pollWake(wakeAuth, ag), null);
  assert.deepEqual(confirmations, []);
  controller.abort(new Error('已停止'));
  await assert.rejects(pending, /已停止/);
  assert.throws(() => bridge.claim(auth, { deliveryId: assignment.id }), { status: 404 });
  assert.throws(() => bridge.complete(auth, { deliveryId: assignment.id, text: '迟到' }), { status: 404 });
});

test('反重力唤醒提议可重取，确认开跑和结果回执只绑定胜出的实例', async () => {
  let current = Date.now();
  const bridge = createPluginBridge({ now: () => current });
  const ag = descriptor('antigravity','ag');
  const { token, wakeToken } = bridge.pair({ ...ag, guardRequired:true });
  const auth = authorize(token);
  const wakeAuth = authorize(wakeToken);
  const conversationId = ag.conversationId;
  bridge.register(auth, ag);
  const consumerId = randomUUID();
  const other = randomUUID();
  const poll = (consumer = consumerId) => bridge.pollWake(wakeAuth, { protocol:2, conversationId, consumerId:consumer });
  assert.throws(() => poll('wrong-id'), { status:400 });
  assert.throws(() => bridge.pollWake(wakeAuth, { protocol:'2', consumerId, conversationId }), { status:400 });
  assert.throws(() => bridge.pollWake(wakeAuth, { consumerId, conversationId }), { status:400 });
  assert.equal(poll(), null);
  const assignment = envelope(ag);
  const outcomes = [];
  const confirmations = [];
  const pending = bridge.transport('antigravity').deliver(assignment, {
    onWake: outcome => outcomes.push(outcome), onWakeConfirmed: timestamp => confirmations.push(timestamp),
  });
  const offer = poll();
  assert.deepEqual(Object.keys(offer).sort(), ['conversationId','deliveryId','wakeId']);
  assert.deepEqual(poll(), offer);
  assert.deepEqual(poll(other), offer);
  assert.equal(bridge.pollWake(wakeAuth, { conversationId }), null);
  assert.equal(bridge.list(ag.projectId)[0].sidecarProtocol, 2);
  const turn = { conversationId, deliveryId:offer.deliveryId, turnId:offer.deliveryId };
  const winning = { ...offer, consumerId };
  const losing = { ...offer, consumerId:other };
  assert.throws(() => bridge.guardTurn(auth, turn), { status:404 });
  assert.throws(() => bridge.startWake(auth, winning), { status:401 });
  assert.throws(() => bridge.startWake(wakeAuth, { ...winning, wakeId:'bad' }), { status:400 });
  assert.throws(() => bridge.startWake(wakeAuth, { ...winning, deliveryId:randomUUID() }), { status:404 });
  assert.throws(() => bridge.wakeReport(wakeAuth, { ...winning, outcome:'unavailable' }), { status:409 });
  assert.deepEqual(confirmations, []);
  assert.deepEqual(bridge.startWake(wakeAuth, winning), { started:true });
  const confirmedAt = new Date(current).toISOString();
  assert.deepEqual(confirmations, [confirmedAt]);
  assert.deepEqual(outcomes, []);
  current += 100;
  assert.equal(poll(other), null);
  assert.deepEqual(poll(), offer);
  assert.throws(() => bridge.startWake(wakeAuth, losing), { status:409 });
  assert.deepEqual(bridge.startWake(wakeAuth, winning), { started:true });
  assert.deepEqual(confirmations, [confirmedAt]);
  assert.throws(() => bridge.wakeReport(wakeAuth, { ...offer, outcome:'unavailable' }), { status:400 });
  assert.throws(() => bridge.wakeReport(wakeAuth, { ...losing, outcome:'unavailable' }), { status:409 });
  assert.deepEqual(bridge.wakeReport(wakeAuth, { ...winning, outcome:'uncertain' }), { accepted:true });
  assert.deepEqual(bridge.wakeReport(wakeAuth, { ...winning, outcome:'uncertain' }), { accepted:true });
  assert.deepEqual(outcomes, ['uncertain']);
  assert.equal(poll(), null);
  assert.deepEqual(bridge.guardTurn(auth, turn), { guarded:true });
  const claim = { deliveryId:offer.deliveryId, toolSummary:'领取画布自检任务' };
  assert.throws(() => bridge.authorizeTool(auth, {
    ...turn, tool:'canvas_claim', arguments:{ ...claim, toolSummary:{ text:'无效摘要' } },
  }), { status:403 });
  assert.throws(() => bridge.authorizeTool(auth, {
    ...turn, tool:'canvas_claim', arguments:{ ...claim, extra:'未声明参数' },
  }), { status:403 });
  const proof = bridge.authorizeTool(auth, { ...turn, tool:'canvas_claim', arguments:claim });
  assert.equal(bridge.claim(auth, { ...turn, ...proof }).prompt, assignment.prompt);
  const reply = { deliveryId:offer.deliveryId, text:'有效回执' };
  const completion = bridge.authorizeTool(auth, {
    ...turn, tool:'canvas_complete', arguments:{ ...reply, toolSummary:'回传自检结果' },
  });
  assert.deepEqual(bridge.complete(auth, { ...turn, ...reply, ...completion }), { accepted:true });
  assert.deepEqual(bridge.authorizeTool(auth,{
    ...turn, tool:'canvas_complete', arguments:{ ...reply, toolSummary:'再次回传自检结果' },
  }),completion);
  const lifecycle = { ...turn,lifecycle:true };
  const finished = { guarded:true,stage:'completed',fresh:false };
  assert.deepEqual(bridge.guardTurn(auth,lifecycle),finished);
  current += 60001;
  assert.throws(() => bridge.authorizeTool(auth,{ ...turn,tool:'canvas_complete',arguments:reply }),{status:403});
  assert.deepEqual(bridge.guardTurn(auth,lifecycle),finished);
  assert.deepEqual(await pending, { text:'有效回执' });
});

test('在线窗口显示已观察的 Sidecar 协议，不把旧进程或无效请求当作新版', () => {
  let current = Date.now();
  const bridge = createPluginBridge({ now: () => current });
  const ag = descriptor('antigravity', 'ag');
  const { token, wakeToken } = bridge.pair(ag);
  const auth = authorize(token);
  const wakeAuth = authorize(wakeToken);
  bridge.register(auth, ag);
  const connection = () => bridge.list(ag.projectId)[0];
  assert.equal(connection().sidecarSeen, false);
  assert.equal(connection().sidecarProtocol, undefined);
  assert.throws(() => bridge.pollWake(wakeAuth, { protocol:2, conversationId:ag.conversationId, consumerId:'无效' }), { status:400 });
  assert.equal(connection().sidecarProtocol, undefined);
  bridge.pollWake(wakeAuth, ag);
  assert.equal(connection().sidecarProtocol, 1);
  bridge.pollWake(wakeAuth, { protocol:2, conversationId:ag.conversationId, consumerId:randomUUID() });
  assert.equal(connection().sidecarProtocol, 2);
  current += 5000;
  bridge.pollWake(wakeAuth, ag);
  assert.equal(connection().sidecarProtocol, 2);
  current += 7000;
  assert.equal(connection().sidecarProtocol, 1);
  assert.equal(connection().sidecarSeen, true);
  current += 5000;
  assert.equal(connection().sidecarProtocol, undefined);
  assert.equal(connection().sidecarSeen, false);
});

test('已得到 Sidecar 确认但未返回宿主结果时，自检超时归因到命令阶段', async () => {
  const bridge = createPluginBridge({ timeoutMs: 200 });
  const ag = descriptor('antigravity', 'ag');
  const { token, wakeToken } = bridge.pair({ ...ag, guardRequired: true });
  bridge.register(authorize(token), ag);
  const wakeAuth = authorize(wakeToken);
  const consumerId = randomUUID();
  const poll = () => bridge.pollWake(wakeAuth, { protocol: 2, conversationId: ag.conversationId, consumerId });
  assert.equal(poll(), null);
  bridge.probe(ag.projectId, { id: ag.nodeId, provider: ag.provider });
  bridge.startWake(wakeAuth, { ...poll(), consumerId });
  const { probe: confirmed } = bridge.list(ag.projectId)[0];
  assert.match(confirmed.wakeConfirmedAt, /^\d{4}-/u);
  assert.equal(confirmed.wakeOutcome, undefined);
  await wait(250);
  const { probe: timedOut } = bridge.list(ag.projectId)[0];
  assert.equal(timedOut.status, 'timed-out');
  assert.equal(timedOut.timeoutStage, 'command');
  assert.match(timedOut.message, /尚未收到宿主唤醒结果/u);
  assert.equal(timedOut.wakeConfirmedAt, confirmed.wakeConfirmedAt);
});

test('停止时未确认的提议失效，只有明确未唤醒才使用新唤醒编号重试', async () => {
  const bridge = createPluginBridge();
  const ag = descriptor('antigravity','ag');
  const { token, wakeToken } = bridge.pair(ag);
  const auth = authorize(token);
  const wakeAuth = authorize(wakeToken);
  const conversationId = ag.conversationId;
  bridge.register(auth, ag);
  const consumerId = randomUUID();
  const poll = () => bridge.pollWake(wakeAuth, { protocol:2, conversationId, consumerId });
  assert.equal(poll(), null);
  const assignment = envelope(ag);
  const controller = new AbortController();
  const pending = bridge.transport('antigravity').deliver(assignment, { signal:controller.signal });
  const stopped = assert.rejects(pending, /已停止/u);
  const offer = { ...poll(), consumerId };
  assert.throws(() => bridge.claim(auth, offer), { status:404 });
  controller.abort(new Error('已停止'));
  await stopped;
  assert.throws(() => bridge.startWake(wakeAuth, offer), { status:404 });
  assert.equal(poll(), null);
  const first = bridge.transport('antigravity').deliver(assignment);
  const firstFailed = assert.rejects(first, { delivery:'not-sent' });
  const launched = { ...poll(), consumerId };
  bridge.startWake(wakeAuth, launched);
  bridge.wakeReport(wakeAuth, { ...launched, outcome:'unavailable' });
  await firstFailed;
  const secondController = new AbortController();
  const second = bridge.transport('antigravity').deliver(assignment, { signal:secondController.signal });
  const secondStopped = assert.rejects(second, /再次停止/u);
  const retry = { ...poll(), consumerId };
  assert.notEqual(retry.wakeId, launched.wakeId);
  assert.throws(() => bridge.startWake(wakeAuth, launched), { status:404 });
  assert.throws(() => bridge.wakeReport(wakeAuth, { ...launched, outcome:'unavailable' }), { status:404 });
  bridge.startWake(wakeAuth, retry);
  secondController.abort(new Error('再次停止'));
  await secondStopped;
  assert.throws(() => bridge.startWake(wakeAuth, retry), { status:404 });
  assert.throws(() => bridge.wakeReport(wakeAuth, { ...retry, outcome:'accepted' }), { status:404 });
  assert.throws(() => bridge.claim(auth, retry), { status:404 });
});

test('迟到的 Sidecar 报告不能中断重试，未知送达时仍接受迟到领取', async () => {
  const bridge = createPluginBridge();
  const ag = descriptor('antigravity','ag');
  const { token, wakeToken } = bridge.pair(ag);
  const auth = authorize(token);
  const wakeAuth = authorize(wakeToken);
  bridge.register(auth, ag);
  bridge.pollWake(wakeAuth, ag);
  const assignment = envelope(ag);
  const first = bridge.transport('antigravity').deliver(assignment, {});
  const oldWake = bridge.pollWake(wakeAuth, ag);
  bridge.wakeReport(wakeAuth, { ...oldWake, outcome: 'unavailable' });
  await assert.rejects(first, { delivery: 'not-sent' });

  const state = [];
  const retry = bridge.transport('antigravity').deliver(assignment, { onWake: status => state.push(status) });
  const wake = bridge.pollWake(wakeAuth, ag);
  assert.notEqual(wake.wakeId, oldWake.wakeId);
  assert.throws(() => bridge.wakeReport(wakeAuth, { ...oldWake, outcome: 'unavailable' }), { status: 404 });
  bridge.wakeReport(wakeAuth, { ...wake, outcome: 'uncertain' });
  assert.deepEqual(state, ['uncertain']);
  assert.equal(bridge.claim(auth, wake).prompt, assignment.prompt);
  bridge.complete(auth, { ...wake, text: '迟到的正常回复' });
  assert.deepEqual(await retry, { text: '迟到的正常回复' });
});

test('没有尝试编号的旧 Sidecar 失败回执不开放重试', async () => {
  const bridge = createPluginBridge();
  const ag = descriptor('antigravity','ag');
  const { token, wakeToken } = bridge.pair(ag);
  const auth = authorize(token);
  const wakeAuth = authorize(wakeToken);
  bridge.register(auth, ag);
  bridge.pollWake(wakeAuth, ag);
  const assignment = envelope(ag);
  const pending = bridge.transport('antigravity').deliver(assignment);
  const { deliveryId, conversationId } = bridge.pollWake(wakeAuth, ag);
  bridge.wakeFailed(wakeAuth, { deliveryId, conversationId, code: 'unavailable' });
  await assert.rejects(pending, error => error.delivery === undefined && /重新生成/.test(error.message));
});

test('Codex 队列结果未确认时不拒收后续真实领取', async () => {
  const bridge = createPluginBridge({ wakeCodex: async () => { throw new Error('唤醒结果未确认'); } });
  const owner = descriptor('codex','owner');
  const auth = authorize(bridge.pair(owner).token);
  bridge.register(auth, owner);
  const assignment = envelope(owner);
  const seen = [];
  const first = bridge.transport('codex').deliver(assignment, { onWake: state => seen.push(state) });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, ['uncertain']);
  assert.equal(bridge.claim(auth, { deliveryId: assignment.id }).prompt, assignment.prompt);
  bridge.complete(auth, { deliveryId: assignment.id, text: '队列里的正常回复' });
  assert.deepEqual(await first, { text: '队列里的正常回复' });
});

test('重启后使用配对包的 MCP 服务名唤醒 Codex', async () => {
  const owner = descriptor('codex','owner');
  const name = 'canvas_bridge_0123456789abcdef';
  let records;
  const bridge = createPluginBridge({ onChange: value => { records = value; } });
  const prepared = bridge.preparePair(owner);
  assert.throws(() => prepared.activate({ mcpServerName:'无效服务名' }), /MCP 服务名无效/);
  prepared.activate({ mcpServerName:name });
  const auth = authorize(prepared.token);
  bridge.register(auth, owner);
  const seen = [];
  const reopened = createPluginBridge({ savedPairs:records,
    wakeCodex: async (conversationId, deliveryId, { mcpServerName }) => seen.push({ conversationId, deliveryId, mcpServerName }),
  });
  const assignment = envelope(owner);
  const result = reopened.transport('codex').deliver(assignment);
  await Promise.resolve();
  assert.deepEqual(seen, [{ conversationId:owner.conversationId, deliveryId:assignment.id, mcpServerName:name }]);
  reopened.claim(auth, { deliveryId:assignment.id });
  reopened.complete(auth, { deliveryId:assignment.id, text:'已领任务' });
  assert.deepEqual(await result, { text:'已领任务' });
});

test('实际标准输入输出使用配对令牌完成 MCP 注册、领取和回传', async t => {
  const bridge = createPluginBridge({ wakeCodex: async () => {} });
  const owner = descriptor('codex','owner');
  const token = bridge.pair(owner).token;
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/mcp');
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const result = handlePluginRpc(bridge, request.headers.authorization, JSON.parse(Buffer.concat(chunks).toString('utf8')));
      response.writeHead(result ? 200 : 202, { 'content-type': 'application/json' });
      response.end(result ? JSON.stringify(result) : undefined);
    } catch (error) {
      response.writeHead(error.status || 500).end();
    }
  });
  server.listen(0,'127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const client = spawn(process.execPath, [fileURLToPath(new URL('../src/integrations/bridge/canvas-mcp.mjs',import.meta.url))], {
    env: { ...process.env, CANVAS_BRIDGE_URL: 'http://127.0.0.1:' + server.address().port, CANVAS_BRIDGE_TOKEN: token },
    stdio: ['pipe','pipe','pipe'], windowsHide: true,
  });
  const exit = once(client,'close');
  const lines = createInterface({ input:client.stdout });
  t.after(async () => { client.stdin.end(); await exit; lines.close(); });
  async function rpc(id, method, params) {
    const ready = once(lines,'line', { signal: AbortSignal.timeout(3000) });
    client.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const [line] = await ready;
    const result = JSON.parse(line);
    assert.equal(result.id, id);
    assert.equal(result.error, undefined);
    return result.result;
  }
  function tool(id, name, args) {
    return rpc(id, 'tools/call', { name, arguments: args }).then(result => JSON.parse(result.content[0].text));
  }
  assert.equal((await rpc(1, 'initialize', { protocolVersion: '2025-11-25' })).serverInfo.name, 'collaboration-canvas');
  assert.deepEqual((await rpc(2, 'tools/list', {})).tools.map(tool => tool.name), ['canvas_register','canvas_claim','canvas_complete']);
  assert.equal((await tool(3,'canvas_register',owner)).registered, true);
  const assignment = envelope(owner);
  const pending = bridge.transport('codex').deliver(assignment, {});
  assert.equal((await tool(4,'canvas_claim',{ deliveryId: assignment.id })).prompt, assignment.prompt);
  assert.deepEqual(await tool(5,'canvas_complete',{ deliveryId: assignment.id,text: '真实 MCP 回执' }),{ accepted: true });
  assert.deepEqual(await pending, { text: '真实 MCP 回执' });
});
