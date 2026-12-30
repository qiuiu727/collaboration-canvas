import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const original = '  先产出范围草案。\r\n保留原文中的空行和空格。  ';
const template = '综合目标和下游分工，只生成将实际发出的设计任务提示词。';
const downstreamRole = '反重力只做两套纸面布局。';
const question = '首页是否纳入账户设置？';
const answer = '账户设置留到下一版，本轮只验收首页。';
const proposal = '方案 A 为列表，方案 B 为卡片。';
const summary = '汇总完成：下一步用同一首页的两套布局评审。';
const phases = ['brief', 'compose', 'dispatch', 'question', 'answer', 'return', 'summary'];

function jsonFile(file) {
  return readFile(file, 'utf8').then(JSON.parse);
}

async function runNode(file, directory, input, extraEnv = {}) {
  const child = spawn(process.execPath, [file], {
    cwd: directory, env: { ...process.env, ...extraEnv }, windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'], timeout: 7000,
  });
  const closed = once(child, 'close');
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', value => stdout.push(value));
  child.stderr.on('data', value => stderr.push(value));
  child.stdin.end(JSON.stringify(input) + '\n');
  const [exit, signal] = await closed;
  assert.equal(exit, 0, String(signal || Buffer.concat(stderr)));
  return JSON.parse(Buffer.concat(stdout).toString('utf8'));
}

export async function runDualProviderWorkflow({ api, project, node, setModel, waitFor, waitForHostTurn, modelFunctions,
  direct = false }) {
  const root = '/api/projects/' + project.id;
  const title = direct ? '反重力直连设计' : '反重力';
  const composed = direct
    ? '  直连任务：给出两套纸面布局。\r\n\r\n最后列出操作顺序。  '
    : '两套纸面布局，各给一个流程草图。\n保留简单的操作顺序。';
  const ag = { id:'antigravity', type:'session', provider:'antigravity', title, text:downstreamRole, inputs:['in'], x:640, y:80 };
  const prompt = { id:'literal', type:'prompt', title:'起始正文', text:original, x:80, y:220 };
  const relay = { id:'template', type:'prompt', title:'设计模板', text:template, inputs:['in'], outputs:['out'], x:365, y:80 };
  const route = direct ? [{id:'send',from:node.id,to:ag.id}]
    : [{id:'write',from:node.id,to:relay.id},{id:'send',from:relay.id,to:ag.id}];
  await api(root, {
    context:'传递范围只含这次布局评审。', maxRounds:10, timeoutSeconds:60,
    nodes:[{ ...node, inputs:['in'], outputs:['out'] }, prompt, ag, ...(direct ? [] : [relay])],
    edges:[{id:'raw',from:prompt.id,to:node.id},...route],
  }, 200, 'PUT');
  const bridge = root + '/bridge';
  const pairing = await api(bridge, { action:'prepare', nodeId:ag.id }, 201);
  const isolated = await api(bridge, { action:'test-workspace', nodeId:ag.id }, 201);
  const directory = isolated.pluginDirectory;
  assert.ok(path.isAbsolute(isolated.workspace));
  assert.equal(path.dirname(directory),path.join(isolated.workspace,'.agents','plugins'));
  assert.notEqual(directory,pairing.directory);
  assert.match(await readFile(path.join(isolated.workspace,'.gitignore'),'utf8'),/\.agents\/plugins\//u);
  await assert.rejects(stat(path.join(directory,'canvas-wake.json')),{ code:'ENOENT' });
  await assert.rejects(stat(path.join(directory,'sidecars')),{ code:'ENOENT' });
  const registration = await jsonFile(path.join(directory, 'scripts/canvas-registration.json'));
  assert.equal(JSON.stringify(isolated).includes(registration.token),false);
  const sidecar = await jsonFile(path.join(pairing.directory, 'canvas-wake.json'));
  const configuration = await jsonFile(path.join(directory,'mcp_config.json'));
  const mcp = Object.values(configuration.mcpServers)[0];
  assert.equal(mcp.command,'node');
  assert.equal(mcp.args.length,1);
  const manifest = await jsonFile(path.join(directory, 'hooks.json'));
  const hooks = Object.values(manifest)[0];
  const hook = (hookEventName, fields) => {
    const definition = hooks[hookEventName][0];
    const command = (definition.hooks?.[0] || definition).command;
    assert.equal(command, 'node ./scripts/canvas-hook.mjs');
    return runNode('./scripts/canvas-hook.mjs', directory, { hookEventName, conversationId:agConversationId, ...fields });
  };
  const agConversationId = randomUUID();
  const registered = await hook('PreInvocation', { invocationNum:0, lastUserInput:pairing.registration.command });
  assert.equal(registered.terminationBehavior,'terminate');
  const agPair = (await api(bridge)).connections.find(item => item.nodeId === ag.id);
  assert.equal(agPair.conversationId,agConversationId);
  assert.equal(agPair.pluginSeen,true);
  const { sidecarName } = (await import(pathToFileURL(path.join(directory,'scripts/canvas-route.mjs')).href)).bundleRoute;
  const { pollOnce, validateConfiguration, buildWakeNotice } = await import(pathToFileURL(
    path.join(pairing.directory,'sidecars',sidecarName,'worker.mjs'),
  ).href);
  const config = validateConfiguration(sidecar);
  const history = new Map();
  const agClaims = new Map();
  const wakes = [];
  let offered;
  let lostOffer;
  let lostStart;
  let startReplayed = false;
  const droppedPollResponse = new Error('故意丢弃首次唤醒轮询响应');
  async function interruptedRequests(url, options) {
    const response = await fetch(url, options);
    if (response.status === 200 && url.pathname === '/bridge/wake' && !lostOffer) {
      lostOffer = await response.json();
      throw droppedPollResponse;
    }
    if (response.status === 200 && url.pathname === '/bridge/wake-start') {
      const received = JSON.parse(options.body);
      if (!lostStart) {
        assert.deepEqual({ deliveryId:received.deliveryId,wakeId:received.wakeId,conversationId:received.conversationId },lostOffer);
        assert.deepEqual(await response.json(),{ started:true });
        const confirmed = await status();
        const waiting = confirmed.tasks.find(item => item.id === received.deliveryId);
        assert.match(waiting.wakeConfirmedAt,/^\d{4}-/u);
        assert.equal(waiting.wakeOutcome,undefined);
        assert.equal(waiting.guardCheckedAt,undefined);
        assert.deepEqual(confirmed.events.filter(event => event.taskId === waiting.id).map(event => event.type),[
          'dispatch','wake-confirmed',
        ]);
        lostStart = received;
        throw new Error('故意丢弃首次唤醒确认响应');
      }
      if (!startReplayed) {
        assert.deepEqual(received,lostStart);
        startReplayed = true;
      }
    }
    return response;
  }
  assert.equal(await pollOnce(config, history, { send:async () => assert.fail('空闲时没有任务') }), 'idle');
  const run = Promise.withResolvers();
  const status = async () => api(root + '/runs/' + (await run.promise).id);
  const task = async id => (await status()).tasks.find(item => item.id === id);

  const { makeCall, makeMessage, extractDelivery, getToolReply } = modelFunctions;
  const codexClaims = new Map();
  const turns = new Map();
  setModel(async payload => {
    const deliveryId = extractDelivery(payload);
    assert.ok(deliveryId);
    const current = await task(deliveryId);
    assert.equal(current?.to.id,node.id);
    const step = turns.get(deliveryId) || 0;
    turns.set(deliveryId,step + 1);
    const claimId = 'claim-' + deliveryId;
    const discovery = 'find-' + deliveryId;
    if (step === 0) return {
      type:'tool_search_call', call_id:discovery, execution:'client',
      arguments:{ query:'协作画布 canvas_claim canvas_complete', limit:2 },
    };
    if (step === 1) return makeCall(payload,'canvas_claim',{ deliveryId },claimId);
    if (step === 2) {
      const taken = getToolReply(payload,claimId);
      assert.equal(taken.prompt,current.prompt);
      assert.deepEqual(taken.from,current.from);
      assert.deepEqual(taken.to,current.to);
      assert.deepEqual(taken.context,current.context);
      codexClaims.set(deliveryId,taken);
      const text = { brief:'已拆分布局任务。',compose:composed,question:answer,return:'已收妥比较方案。' + proposal,summary }[taken.kind];
      assert.ok(text);
      return makeCall(payload,'canvas_complete',{ deliveryId,text },'complete-' + deliveryId);
    }
    assert.equal(step,3);
    assert.equal(getToolReply(payload,'complete-' + deliveryId).accepted,true);
    return makeMessage('canvas-dual-' + deliveryId);
  });
  try { run.resolve(await api(root + '/runs', { originId:node.id, mode:'real' }, 201)); }
  catch (error) { run.resolve({ id:'' }); throw error; }

  const work = async (conversationId, deliveryId, mcpServerName) => {
    assert.equal(conversationId,agConversationId);
    assert.ok(!wakes.includes(deliveryId));
    wakes.push(deliveryId);
    const lastUserInput = buildWakeNotice(deliveryId,mcpServerName);
    const instruction = await hook('PreInvocation',{ invocationNum:0,lastUserInput });
    assert.match(instruction.injectSteps[0].systemMessage.systemMessage,/canvas_claim/u);
    async function call(name, args) {
      const toolCall = { name:'call_mcp_tool', args:{ ServerName:mcpServerName,ToolName:name,Arguments:args } };
      const proof = await hook('PreToolUse',{ lastUserInput,toolCall });
      assert.equal(proof.decision,'auto_approve');
      const response = await runNode(mcp.args[0].replace('${PLUGIN_ROOT}',directory),directory,{
        jsonrpc:'2.0',id:1,method:'tools/call',params:{ name,arguments:proof.overwrite.Arguments },
      },mcp.env);
      assert.equal(response.result?.isError,false);
      return JSON.parse(response.result.content[0].text);
    }
    const claimed = await call('canvas_claim',{ deliveryId });
    const monitored = await task(deliveryId);
    assert.equal(claimed.prompt,monitored.prompt);
    assert.deepEqual(claimed.from,monitored.from);
    assert.deepEqual(claimed.to,monitored.to);
    agClaims.set(deliveryId,claimed);
    if (claimed.kind === 'dispatch') {
      assert.equal(claimed.prompt,composed);
      assert.equal(claimed.from.id,node.id);
      assert.equal(claimed.to.title,title);
      assert.equal((await call('canvas_complete',{ deliveryId,text:'需先确认范围。',question })).accepted,true);
    } else {
      assert.equal(claimed.kind,'answer');
      assert.ok(claimed.prompt.includes(answer));
      assert.equal((await call('canvas_complete',{ deliveryId,text:proposal })).accepted,true);
    }
  };
  const finished = await waitFor(async () => {
    const result = await status();
    if (result.status !== 'running') return result;
    const outcome = await pollOnce(config,history,{
      request:direct ? fetch : interruptedRequests, send:async (...args) => { offered = args; return 'accepted'; },
    }).catch(error => {
      if (error === droppedPollResponse) return 'poll-response-lost';
      throw error;
    });
    assert.ok(['idle','accepted','poll-response-lost','temporary-error'].includes(outcome),outcome);
    if (offered) {
      const args = offered;
      offered = null;
      await work(...args);
    }
    await delay(75);
    return null;
  },45000);
  assert.equal(finished?.status,'completed',JSON.stringify({status:finished?.status,error:finished?.error,steps:[...turns.values()]}));
  assert.deepEqual(finished.tasks.map(item => item.kind),phases);
  await waitForHostTurn(finished.tasks.at(-1).id);
  assert.deepEqual([...turns.values()],[4,4,4,4,4]);
  assert.equal(finished.tasks[0].prompt,original);
  const [, composition, dispatch, clarification, followUp, returned] = finished.tasks;
  assert.equal(composition.from.id,direct ? 'canvas' : relay.id);
  assert.equal(composition.to.id,node.id);
  assert.deepEqual(composition.context.downstream,{ id:ag.id,title,provider:ag.provider,role:downstreamRole });
  assert.ok(composition.prompt.includes(title) && composition.prompt.includes(downstreamRole));
  assert.equal(composition.prompt.includes(template),!direct);
  assert.equal(composition.reply,composed);
  assert.equal(dispatch.prompt,composition.reply);
  assert.equal(dispatch.from.id,node.id);
  assert.equal(dispatch.to.id,ag.id);
  assert.equal(clarification.from.id,ag.id);
  assert.equal(clarification.to.id,node.id);
  assert.ok(clarification.prompt.includes(question));
  assert.equal(followUp.from.id,node.id);
  assert.equal(followUp.to.id,ag.id);
  assert.ok(followUp.prompt.includes(answer));
  assert.equal(returned.from.id,ag.id);
  assert.equal(returned.to.id,node.id);
  assert.ok(returned.prompt.includes(proposal));
  assert.equal(finished.summary,summary);
  assert.equal(startReplayed,!direct);
  assert.equal(wakes.length,2);
  assert.equal(agClaims.size,2);
  assert.equal(codexClaims.size,5);
  for (const item of finished.tasks) {
    const events = finished.events.filter(event => event.taskId === item.id).map(event => event.type);
    assert.deepEqual(events.filter(type => ['dispatch','guard','claim-tool','receive','complete-tool','reply'].includes(type)),
      ['dispatch','guard','claim-tool','receive','complete-tool','reply']);
    if (item.to.id === ag.id) {
      assert.deepEqual(events.filter(type => ['dispatch','wake-confirmed','wake','guard','claim-tool','receive','complete-tool','reply'].includes(type)),[
        'dispatch','wake-confirmed','wake','guard','claim-tool','receive','complete-tool','reply',
      ]);
    }
  }
  assert.equal(JSON.stringify(finished).includes(registration.token),false);
  return {
    route:direct ? 'session-to-session' : 'via-template',
    rounds:phases, codexReceived:codexClaims.size, sidecarWakes:wakes.length,
    workspacePluginUsed:true, ...(!direct && { recoveredFromLostOfferAndStartResponse:true }), sidecarConfirmationRecordedBeforeWake:true,
    composeFromCanvas:direct, composeIncludedDownstreamRoleAndTitle:true, dispatchMatchedUpstreamReply:true,
    monitoringMatchesClaimedText:true,
  };
}
