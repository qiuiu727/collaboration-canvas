import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startServer } from '../src/server.mjs';
import { stageTestWorkspace } from '../src/integrations/bridge/test-workspace.mjs';
import {
  isolatedAuthConfig, openRpc, requireIsolatedProbeEnvironment, runIsolatedProbe,
} from './codex-generated-plugin-probe.mjs';

const run = promisify(execFile);
const skillProof = '轻量技能内容检查标记：CANVAS-NATIVE-SKILL-214B';

async function inspectMentions(codex, scratch, cwd) {
  const output = path.join(scratch,'app-server-schema');
  await run(codex,['app-server','generate-ts','--out',output],{ cwd,windowsHide:true,timeout:15000 });
  const schema = await readFile(path.join(output,'v2','UserInput.ts'),'utf8');
  assert.match(schema,/'type': "mention"|"type": "mention"|type: "mention"/u);
  assert.match(schema,/'type': "skill"|"type": "skill"|type: "skill"/u);
  const script = path.join(scratch,'inspect-submit.mjs');
  const captured = path.join(scratch,'isolated-turns.jsonl');
  await writeFile(captured,'','utf8');
  await writeFile(script,[
    'import { readFileSync, appendFileSync } from "node:fs";',
    'const input = JSON.parse(readFileSync(0, "utf8"));',
    'appendFileSync(' + JSON.stringify(captured) + ', JSON.stringify({ turnId: input.turn_id, prompt: input.prompt, model: input.model, keys: Object.keys(input) }) + "\\n");',
    'process.stdout.write("{}\\n");',
  ].join('\n'),'utf8');
  const quoted = "'" + script.replaceAll("'","''") + "'";
  await writeFile(path.join(cwd,'.codex','hooks.json'), JSON.stringify({ hooks:{ UserPromptSubmit:[{ hooks:[{
    type:'command',command:'node '+quoted, commandWindows:'& node '+quoted, timeout:5,
  }] }] } }),'utf8');
  const localSkill = path.join(cwd,'.agents','skills','canvas-mention-proof');
  await mkdir(localSkill,{ recursive:true });
  await writeFile(path.join(localSkill,'SKILL.md'),[
    '---','name: canvas-mention-proof','description: 核对隔离技能是否经原生引用注入。','---','',skillProof,
  ].join('\n'),'utf8');
  return async turnId => {
    const records = (await readFile(captured,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
    const entry = records.find(item=>item.turnId===turnId);
    assert.ok(entry,'未捕获该隔离原生 UserPromptSubmit 钩子。');
    return entry;
  };
}

async function probe(codex, candidate, pwsh, mode) {
  const bareMentionProbe = mode === '--pair-mention';
  const pairingProbe = mode === '--pairing';
  const mentionProbe = mode === '--mentions' || bareMentionProbe || pairingProbe;
  const inviteProbe = mode === '--invite';
  const verifyPolicy = mode === '--workspace-policy';
  const verifyPermissions = mode === '--workspace-permissions';
  const scratch = await requireIsolatedProbeEnvironment(candidate);
  assert.ok(path.isAbsolute(pwsh) && /^pwsh\.exe$/iu.test(path.basename(pwsh)) && (await stat(pwsh)).isFile());
  process.env.PATH = path.dirname(pwsh) + path.delimiter + process.env.PATH;
  process.env.PATHEXT = '.COM;.EXE;.BAT;.CMD';
  const data = path.join(scratch,'canvas-data');
  const userConfig = path.join(process.env.CODEX_HOME,'config.toml');
  const desktopToken = randomUUID();
  const notifications = [];
  const modelRequests = [];
  const harmlessMarker = 'CANVAS-ISOLATED-HOOK-FAILURE-CHECK';
  const listener = createServer(async (request,response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    modelRequests.push(payload);
    if (verifyPolicy && request.url === '/v1/responses' && modelRequests.length <= 2) {
      const id = 'isolated-policy-' + modelRequests.length;
      const tool = payload.tools.find(item => ['exec_command','shell_command'].includes(item.name))?.name;
      const command = "Write-Output ('" + harmlessMarker.slice(0, 7) + "' + '" + harmlessMarker.slice(7) + "')";
      const item = modelRequests.length === 1 && tool
        ? { type:'function_call',name:tool,call_id:'harmless-policy-call',
          arguments:JSON.stringify(tool==='exec_command' ? { cmd:command } : { command }) }
        : { type:'message',role:'assistant',id,content:[{ type:'output_text',text:'隔离验收结束。' }] };
      const events = [
        { type:'response.created',response:{ id } },
        { type:'response.output_item.done',item },
        { type:'response.completed',response:{ id,usage:{ input_tokens:10,output_tokens:2,total_tokens:12 } } },
      ];
      response.writeHead(200,{'content-type':'text/event-stream'}).end(events.map(event=>(
        'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n'
      )).join(''));
      return;
    }
    response.writeHead(400,{'content-type':'application/json'}).end('{"error":{"message":"隔离登记无需模型。"}}');
  });
  listener.listen(0,'127.0.0.1');
  await once(listener,'listening');
  const origin = 'http://127.0.0.1:' + listener.address().port;
  let app;
  let service;
  try {
    service = await startServer({ port:0,dataDirectory:data,desktopToken,openDirectory:async()=>{} });
    async function api(resource,payload,status=200,method=payload ? 'POST' : 'GET') {
      const response = await fetch(service.origin + resource, {
        method,
        headers:{ 'x-canvas-client':'1','x-canvas-desktop':desktopToken,'content-type':'application/json' },
        body:payload ? JSON.stringify(payload) : undefined,
      });
      const value = await response.json();
      assert.equal(response.status,status,value.error);
      return value;
    }
    const sample = { id:'workspace-codex',type:'session',provider:'codex',title:'隔离 Codex',x:50,y:50 };
    const project = await api('/api/projects',{
      name:'项目级 Codex 插件隔离验收', goal:'验证隔离工作区加载',
      nodes:inviteProbe || pairingProbe ? [] : [sample], edges:[],
    },201);
    const projectPath = '/api/projects/' + project.id;
    const bridge = projectPath + '/bridge';
    const market = await api(bridge,pairingProbe ? { action:'start-pairing',executable:codex } : inviteProbe ? { action:'invite',provider:'codex',executable:codex }
      : { action:'prepare',nodeId:sample.id,executable:codex },201);
    const nodeId = inviteProbe || pairingProbe ? market.nodeId : sample.id;
    if (inviteProbe) {
      const pending = await api(bridge);
      assert.deepEqual(pending.connections,[]);
      assert.equal(pending.invitations[0].nodeId,nodeId);
      assert.equal(pending.invitations[0].marketplaceName,market.marketplaceName);
      assert.deepEqual((await api(projectPath)).nodes,[]);
    }
    const exported = pairingProbe ? await stageTestWorkspace({ dataDirectory:data,provider:'codex',bundle:path.basename(market.directory),
      pairing:true,assertCurrent() {} }) : await api(bridge,{ action:'test-workspace',nodeId },201);
    const cwd = await realpath(exported.workspace);
    const dataRoot = await realpath(data);
    assert.ok(cwd.toLowerCase().startsWith(dataRoot.toLowerCase() + path.sep));
    const marketplacePath = path.join(cwd,'.agents','plugins','marketplace.json');
    const pluginDirectory = await realpath(exported.pluginDirectory);
    const pluginId = market.pluginName + '@' + market.marketplaceName;
    assert.equal(pluginDirectory,path.join(cwd,'plugins',market.pluginName));
    assert.notEqual(pluginDirectory,path.join(market.directory,'plugins',market.pluginName));
    await assert.rejects(stat(path.join(cwd,'.git')),{ code:'ENOENT' });
    const manifest = JSON.parse(await readFile(marketplacePath,'utf8'));
    assert.equal(manifest.plugins[0].source.path,'./plugins/' + market.pluginName);
    const { token } = JSON.parse(await readFile(path.join(pluginDirectory,'scripts',pairingProbe?'canvas-pairing.json':'canvas-registration.json'),'utf8'));
    const { startCode } = JSON.parse(await readFile(path.join(pluginDirectory,'scripts','canvas-guard.json'),'utf8'));
    assert.match(startCode,/^[0-9A-F]{16}$/u);
    assert.ok(!JSON.stringify(exported).includes(token));
    const observedPrompt = mentionProbe && await inspectMentions(codex,scratch,cwd);
    const control = path.join(scratch,'无项目默认值');
    if (verifyPolicy || verifyPermissions) await mkdir(control);
    if (verifyPolicy) {
      // 退出码 1 表示钩子异常，而不是钩子主动拒绝工具。
      await writeFile(path.join(cwd,'.codex','hooks.json'),JSON.stringify({
        hooks:{ PreToolUse:[{ matcher:'^Bash$',hooks:[{ type:'command',command:'exit 1',onFailure:'block' }] }] },
      }),'utf8');
    }
    await writeFile(userConfig,[
      ...isolatedAuthConfig,
      'model = "canvas-local-no-model"', 'model_provider = "canvas_probe"',
      ...(verifyPolicy ? ['sandbox_mode = "workspace-write"'] : []),
      ...(verifyPermissions ? ['default_permissions = ":workspace"'] : []),
      '[analytics]', 'enabled = false', '[features]', 'hooks = true', 'remote_models = false',
      '[model_providers.canvas_probe]', 'name = "Canvas local probe"',
      'base_url = "' + origin + '/v1"', 'wire_api = "responses"',
      'request_max_retries = 0', 'stream_max_retries = 0',
      '[projects.' + JSON.stringify(cwd) + ']', 'trust_level = "trusted"',
      ...(verifyPolicy || verifyPermissions ? ['[projects.' + JSON.stringify(control) + ']','trust_level = "trusted"'] : []),
      '',
    ].join('\n'),'utf8');

    async function boot() {
      const server = openRpc(codex,cwd,['app-server','--listen','stdio://'],message => {
        if (['hook/completed','turn/completed'].includes(message.method)) notifications.push(message);
      });
      try {
        await server.request('initialize',{
          clientInfo:{ name:'canvas_workspace_probe',title:'Canvas workspace probe',version:'0.1.0' },
          capabilities:{ experimentalApi:true },
        });
        server.notify('initialized');
        return server;
      } catch (error) {
        await server.close();
        throw error;
      }
    }
    app = await boot();
    if (verifyPermissions) {
      const projectConfig = (await app.request('config/read',{ cwd,includeLayers:true })).config;
      const comparison = (await app.request('config/read',{ cwd:control,includeLayers:true })).config;
      const thread = await app.request('thread/start',{ cwd,ephemeral:true });
      const unrelated = await app.request('thread/start',{ cwd:control,ephemeral:true });
      assert.equal(projectConfig.sandbox_mode,'read-only');
      assert.equal(projectConfig.default_permissions,':workspace');
      assert.equal(thread.sandbox?.type,'readOnly');
      assert.equal(comparison.default_permissions,':workspace');
      assert.equal(unrelated.sandbox?.type,'workspaceWrite');
      assert.equal(modelRequests.length,0);
      console.log(JSON.stringify({
        projectLegacySandbox:projectConfig.sandbox_mode, projectProfile:projectConfig.default_permissions,
        projectNativeSandbox:thread.sandbox?.type, controlProfile:comparison.default_permissions,
        controlNativeSandbox:unrelated.sandbox?.type, modelRequests:modelRequests.length,
      }));
      return;
    }
    if (verifyPolicy) {
      const readConfig = location => app.request('config/read',{ cwd:location,includeLayers:true });
      assert.equal((await readConfig(cwd)).config.sandbox_mode,'read-only');
      assert.equal((await readConfig(control)).config.sandbox_mode,'workspace-write');
      const listed = (await app.request('hooks/list',{ cwds:[cwd] })).data.flatMap(item=>item.hooks);
      const local = listed.filter(hook=>hook.eventName==='preToolUse' && !hook.pluginId);
      assert.equal(local.length,1,'签名宿主未识别隔离项目的普通 PreToolUse。');
      assert.equal(local[0].trustStatus,'untrusted');
      await app.request('config/batchWrite',{
        edits:[{ keyPath:'hooks.state',value:{ [local[0].key]:{ trusted_hash:local[0].currentHash } },mergeStrategy:'upsert' }],
        reloadUserConfig:true,
      });
      await app.close();
      app = await boot();
      const started = await app.request('thread/start',{ cwd,ephemeral:true,approvalPolicy:'never' });
      assert.equal(started.sandbox?.type,'readOnly','原生回合应采用项目层只读默认值。');
      const { turn } = await app.request('turn/start',{
        threadId:started.thread.id,input:[{ type:'text',text:'在隔离探针中检查一个只输出标记的工具。' }],
      });
      let end;
      for (let attempt=0; attempt<100 && !end; attempt+=1) {
        end = notifications.find(event=>event.method==='turn/completed' && event.params.turn.id===turn.id);
        if (!end) await delay(75);
      }
      assert.equal(end?.params.turn.status,'completed');
      const hook = notifications.find(event=>event.method==='hook/completed'
        && event.params.turnId===turn.id && event.params.run.id.endsWith(':harmless-policy-call'));
      assert.equal(hook?.params.run.status,'blocked','原生钩子失败应阻止工具。');
      const output = modelRequests[1]?.input.find(item=>item.call_id==='harmless-policy-call' && item.type.endsWith('_output'));
      assert.ok(output,'回环模型未收到工具的阻止结果。');
      assert.ok(!JSON.stringify(output.output).includes(harmlessMarker),'无副作用的测试工具不应产生输出。');
      assert.ok(!JSON.stringify(notifications).includes(token));
      console.log(JSON.stringify({
        actualCanvasWorkspaceReadOnlyWithoutThreadOverride:true, unrelatedScratchDefaultUnchanged:true,
        nativeTrustedPreToolUseFailureBlocked:true, harmlessToolDidNotRun:true,
      }));
      return;
    }
    const findCatalog = listing => listing.marketplaces?.find(item => item.name === market.marketplaceName);
    const listing = await app.request('plugin/list',{ cwds:[cwd] });
    const catalog = findCatalog(listing);
    assert.ok(catalog,JSON.stringify({ reportedMarkets:listing.marketplaces?.map(item=>item.name), fields:Object.keys(listing) }));
    const before = catalog.plugins?.find(item => item.name === market.pluginName);
    assert.ok(before);
    const config = await app.request('config/read',{ cwd,includeLayers:true });
    assert.equal(config.config.plugins?.[pluginId]?.enabled,true);
    const threadParams = { cwd,ephemeral:true,sandbox:'read-only',approvalPolicy:'never' };
    await app.request('thread/start',threadParams);
    const after = findCatalog(await app.request('plugin/list',{ cwds:[cwd] }))?.plugins?.find(item=>item.name===market.pluginName);
    console.log(JSON.stringify({ projectDiscovered:true,projectConfigLoaded:true,
      marketplaceInstalledBefore:before.installed, marketplaceEnabledBefore:before.enabled,
      marketplaceInstalledAfterThread:after?.installed, marketplaceEnabledAfterThread:after?.enabled }));
    assert.equal(after?.installed,true);
    assert.equal(after?.enabled,true);
    const nativeDetail = await app.request('plugin/read',{ marketplacePath,pluginName:market.pluginName });
    const mcpName = 'canvas_bridge_' + market.marketplaceName.slice('canvas-local-'.length);
    assert.deepEqual(nativeDetail.plugin.mcpServers,[mcpName]);
    const hooks = async () => (await app.request('hooks/list',{ cwds:[cwd] })).data
      .flatMap(item=>item.hooks).filter(item=>item.pluginId===pluginId || (mentionProbe && item.eventName==='userPromptSubmit' && !item.pluginId));
    const initial = await hooks();
    assert.deepEqual(initial.map(item=>item.eventName).sort(),['preToolUse','userPromptSubmit','userPromptSubmit',
      ...(mentionProbe?['userPromptSubmit']:[])]);
    assert.ok(initial.every(item=>item.trustStatus==='untrusted'));
    await app.request('config/batchWrite',{
      edits:[{ keyPath:'hooks.state', value:Object.fromEntries(initial.map(hook=>[hook.key,{ trusted_hash:hook.currentHash }])), mergeStrategy:'upsert' }],
      reloadUserConfig:true,
    });
    await app.close();
    app = null;
    app = await boot();
    assert.equal((await hooks()).filter(item=>item.trustStatus==='trusted').length,initial.length);
    async function submit(threadId,text,{ references=[],status='completed' }={}) {
      const { turn } = await app.request('turn/start',{ threadId,input:[...(text == null ? [] : [{ type:'text',text }]), ...references] });
      for (let attempt=0; attempt<100; attempt+=1) {
        const finished = notifications.find(event=>event.method==='turn/completed' && event.params.turn.id===turn.id);
        if (finished) {
          assert.equal(finished.params.turn.status,status);
          const entries = notifications.filter(event=>event.method==='hook/completed' && event.params.turnId===turn.id)
            .flatMap(event=>event.params.run.entries);
          const captured = observedPrompt && await observedPrompt(turn.id);
          if (captured) assert.equal(captured.prompt,text ?? '');
          return { entries,captured };
        }
        await delay(75);
      }
      assert.fail('隔离 Codex 提交未返回钩子结果。');
    }
    const mention = { type:'mention',name:pairingProbe?'协作':'协作画布',path:'plugin://'+pluginId };
    const marker = '[@' + mention.name + '](' + mention.path + ')';
    const structured = { references:mentionProbe?[mention]:[] };
    if (bareMentionProbe) {
      const probeInput = async text => {
        const { thread:current } = await app.request('thread/start',threadParams);
        try {
          const result = await submit(current.id,text,{references:[mention],status:'failed'});
          return {nativeHook:true,rawPrompt:result.captured.prompt,model:result.captured.model,hookFields:result.captured.keys};
        } catch (error) { return {message:error.message}; }
      };
      const structuredOnly = await probeInput(null);
      const emptyWithStructured = await probeInput('');
      const exactLinkWithStructured = await probeInput(marker);
      assert.equal(exactLinkWithStructured.nativeHook,true);
      assert.equal(exactLinkWithStructured.rawPrompt,marker);
      assert.equal(exactLinkWithStructured.model,'canvas-local-no-model');
      assert.ok(!JSON.stringify(notifications).includes(token));
      console.log(JSON.stringify({structuredOnly,emptyWithStructured,exactLinkWithStructured,loopbackModelRequests:modelRequests.length}));
      return;
    }
    if (pairingProbe) {
      const first = (await app.request('thread/start',threadParams)).thread;
      const second = (await app.request('thread/start',threadParams)).thread;
      assert.notEqual(first.id,second.id);
      assert.deepEqual((await api(bridge)).pairingRequests,[]);
      assert.deepEqual((await api(bridge)).connections,[]);
      assert.equal(market.mentionLabel,'协作');
      const manifest = JSON.parse(await readFile(path.join(pluginDirectory,'.codex-plugin','plugin.json'),'utf8'));
      assert.equal(manifest.interface.displayName,'协作');
      async function mcp(method,params) {
        const response = await fetch(service.origin + '/mcp',{
          method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
          body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
        });
        return { status:response.status,value:await response.json() };
      }
      const exposed = await mcp('tools/list');
      assert.deepEqual(exposed.value.result.tools.map(item=>item.name),['canvas_claim','canvas_complete']);
      const unauthorized = await mcp('tools/call',{name:'canvas_claim',arguments:{conversationId:first.id,deliveryId:randomUUID(),guardReceipt:randomUUID()}});
      assert.equal(unauthorized.value.result.isError,true);
      const importedPrompt = '起草协作计划。\r\n\r\n  保留标点、换行和两  个空格。';
      for (const [index,thread] of [first,second].entries()) {
        const waiting = await api(bridge,{action:'start-pairing',executable:codex},201);
        assert.equal(waiting.directory,market.directory);
        assert.equal(waiting.marketplaceName,market.marketplaceName);
        const input = marker + (index === 0 ? ' \t\n　' : ' \r\n' + importedPrompt + '　\r\n');
        const result = await submit(thread.id,input,structured);
        assert.equal(result.captured?.model,'canvas-local-no-model');
        assert.ok(result.entries.some(item=>item.kind==='feedback' && /已提交当前 Codex 会话的配对申请/u.test(item.text)));
        const state = await api(bridge);
        assert.equal(state.connections.length,index);
        assert.deepEqual((await api(projectPath)).nodes,[]);
        const [request] = state.pairingRequests;
        assert.equal(request.model,'canvas-local-no-model');
        assert.equal(request.conversationId,undefined);
        assert.equal(request.prompt,index === 0 ? undefined : importedPrompt);
        const repeated = await submit(thread.id,index === 0 ? marker : input,structured);
        assert.ok(repeated.entries.some(item=>item.kind==='feedback' && /已提交/u.test(item.text)));
        assert.equal((await api(bridge)).pairingRequests[0].id,request.id);
        const acceptance = await api(bridge,{action:'allow-pairing',requestId:request.id});
        if (index === 0) assert.equal(acceptance.promptNode,undefined);
        else assert.equal(acceptance.promptNode.text,importedPrompt);
        const savedNodes = (await api(projectPath)).nodes;
        assert.deepEqual(savedNodes.map(({type,text})=>({type,text})),index === 0 ? [] : [{type:'prompt',text:importedPrompt}]);
        const approved = await api(bridge);
        assert.equal(approved.connections.length,index+1);
        assert.equal(approved.pairing,null);
        assert.deepEqual(approved.pairingRequests,[]);
        assert.ok(approved.connections.some(item=>item.nodeId===waiting.nodeId && item.conversationId===thread.id && item.model==='canvas-local-no-model'));
      }
      assert.equal(modelRequests.length,0);
      assert.ok(!JSON.stringify(notifications).includes(token));
      console.log(JSON.stringify({sharedPluginReused:true,twoExistingNativeThreadsApproved:true,nativeReportedModel:true,
        unapprovedToolsBlocked:true,onlyTwoBehavioralMcpTools:true,emptyWhitespaceAccepted:true,promptSavedOnlyAfterApproval:true,
        modelRequests:modelRequests.length}));
      return;
    }
    const { thread } = await app.request('thread/start',threadParams);
    const registeredTurn = await submit(thread.id,market.registration.command,structured);
    const registered = await api(bridge);
    const registration = registered.connections.find(item=>item.nodeId===nodeId);
    assert.equal(registration.conversationId,thread.id);
    assert.equal(registration.pluginSeen,true);
    assert.equal(registered.startRequest,null);
    if (inviteProbe) {
      assert.deepEqual(registered.invitations,[]);
      assert.equal(registration.roster,true);
      assert.equal(registration.model,'canvas-local-no-model');
      assert.deepEqual((await api(projectPath)).nodes,[]);
      await submit(thread.id,registration.startCommand);
      assert.equal((await api(bridge)).startRequest,null);
      await api(projectPath,{nodes:[{...sample,id:nodeId}],edges:[]},200,'PUT');
    }
    if (mentionProbe) {
      const prefixed = await submit(thread.id,marker+' '+market.registration.command);
      assert.ok(prefixed.entries.some(item=>item.kind==='feedback' && /已登记/u.test(item.text)));
    }
    const startCommand = '协作画布发起协作 ' + startCode;
    assert.equal(registration.startCommand,startCommand);
    const queued = await submit(thread.id,startCommand,structured);
    assert.ok(queued.entries.some(item=>item.kind==='feedback' && /已登记.*确认开始/u.test(item.text)));
    const pending = (await api(bridge)).startRequest;
    assert.equal(pending.nodeId,nodeId);
    assert.equal(pending.provider,'codex');
    assert.deepEqual(await api('/api/projects/' + project.id + '/runs'),[]);
    await submit(thread.id,startCommand);
    assert.equal((await api(bridge)).startRequest.id,pending.id);
    if (mentionProbe) {
      const prefixed = await submit(thread.id,marker+' '+startCommand);
      assert.ok(prefixed.entries.some(item=>item.kind==='feedback' && /已登记.*确认开始/u.test(item.text)));
      assert.equal((await api(bridge)).startRequest.id,pending.id);
    }
    const { thread:other } = await app.request('thread/start',threadParams);
    const rejected = await submit(other.id,mentionProbe?marker+' '+startCommand:startCommand);
    assert.ok(rejected.entries.some(item=>item.kind==='feedback' && /未获授权/u.test(item.text)));
    assert.equal((await api(bridge)).startRequest.id,pending.id);
    assert.deepEqual(await api('/api/projects/' + project.id + '/runs'),[]);
    assert.equal(modelRequests.length,0);
    assert.ok(!JSON.stringify(notifications).includes(token));
    const servers = await app.request('mcpServerStatus/list',{ threadId:thread.id });
    const tools = servers.data.find(server=>server.name===mcpName)?.tools;
    assert.deepEqual(Object.keys(tools ?? {}).sort(),['canvas_claim','canvas_complete','canvas_register']);
    if (inviteProbe) {
      await api(projectPath,{nodes:[],edges:[]},200,'PUT');
      const afterRemoval = await api(bridge);
      assert.equal(afterRemoval.startRequest,null);
      assert.equal(afterRemoval.connections[0].nodeId,nodeId);
      assert.equal(afterRemoval.connections[0].conversationId,thread.id);
      console.log(JSON.stringify({ inviteHadNoCanvasNode:true, nativeHookReportedModel:true,
        sameConnectionAfterNodeRemoval:true, clearedRemovedNodeStartRequest:true }));
    }
    console.log(JSON.stringify({ actualCanvasWorkspace:true,noGit:true, projectMarketplaceDiscovered:true, projectPluginPreEnabled:true,
      projectHookRegisteredNativeThread:true, startRequestAwaitedConfirmation:true, sameRequestOnRepeat:true,
      unpairedNativeThreadDenied:true, mcpToolsDiscovered:true, modelRequests:modelRequests.length, usedPluginInstallCommand:false }));
    if (mentionProbe) {
      async function forwarded(text,references=[]) {
        const before = modelRequests.length;
        const { thread:next } = await app.request('thread/start',threadParams);
        const result = await submit(next.id,text,{ references,status:'failed' });
        assert.equal(modelRequests.length,before+1);
        const request = modelRequests.at(-1);
        const hints = request.input?.filter(item=>item.role==='developer').flatMap(item=>item.content ?? []) ?? [];
        const used = hints.some(item=>/Capabilities from the `协作画布` plugin|user (?:explicitly )?selected.*协作画布.*plugin/iu.test(item.text ?? ''));
        return { ...result,used,request };
      }
      const unbound = await forwarded('仅在本机记录普通文本。');
      const structure = await forwarded('仅在本机记录结构化引用。',[mention]);
      const linked = await forwarded(marker + ' 仅在本机记录 Markdown 引用。');
      const encoded = await forwarded(marker + ' 仅在本机记录带结构化引用的 Markdown。',[mention]);
      const plain = await forwarded('@协作画布 ' + startCommand);
      const wrong = await forwarded('[@另一个](plugin://canvas-codex-bridge@canvas-local-0000000000000000) '+startCommand);
      const duplicate = await forwarded(marker+' '+marker+' '+startCommand);
      const skill = nativeDetail.plugin.skills.find(item=>item.name==='collaboration-canvas' || item.name.endsWith(':collaboration-canvas'));
      assert.ok(skill && path.isAbsolute(skill.path));
      const skillText = '$'+skill.name+' '+startCommand;
      const usingSkill = await forwarded(skillText,[{ type:'skill',name:skill.name,path:skill.path }]);
      const scopeSkill = (await app.request('skills/list',{ cwds:[cwd] })).data.flatMap(item=>item.skills)
        .find(item=>item.name==='canvas-mention-proof');
      assert.ok(scopeSkill && path.isAbsolute(scopeSkill.path));
      const localSkill = await forwarded('$canvas-mention-proof 仅核对隔离技能。',[
        { type:'skill',name:scopeSkill.name,path:scopeSkill.path },
      ]);
      const injectedSkill = JSON.stringify(usingSkill.request.input).includes('处理交付');
      const injectedLocalSkill = JSON.stringify(localSkill.request.input).includes(skillProof);
      const startHookKeys = queued.captured.keys;
      console.log(JSON.stringify({
        schemaHasMentionAndSkill:true, structuredRegistrationKeptExactPrompt:Boolean(registeredTurn.captured),
        structuredStartKeptExactPrompt:Boolean(queued.captured), startHookKeys,
        noMentionInjection:unbound.used, structuredPluginInjection:structure.used,
        markdownOnlyPluginInjection:linked.used, markdownWithStructuredPluginInjection:encoded.used,
        plainAtInjection:plain.used, explicitPluginSkillInjection:injectedSkill, explicitLocalSkillInjection:injectedLocalSkill,
        matchingMarkdownControlRoundsKeptExactPrompt:true, bareWrongAndDuplicatePluginPrefixesReachedModel:true,
        prefixedSkillReachedModel:true, localModelRequests:modelRequests.length,
      }));
      assert.equal(unbound.used,false);
      assert.equal(structure.used,true);
      assert.equal(encoded.used,true);
      assert.equal(plain.used,false);
      assert.equal(wrong.used,false);
      assert.ok(!duplicate.entries.some(item=>item.kind==='feedback' && /已登记/u.test(item.text)));
      assert.equal(injectedLocalSkill,true);
      assert.equal((await api(bridge)).startRequest.id,pending.id);
      assert.deepEqual(await api('/api/projects/' + project.id + '/runs'),[]);
    }
  } finally {
    await app?.close();
    await service?.close();
    listener.closeAllConnections();
    await new Promise(resolve=>listener.close(resolve));
  }
}

if (process.argv[2] === '--inside') {
  await probe(process.argv[3],process.argv[4],process.argv[5],process.argv[6]);
} else {
  await runIsolatedProbe(process.argv[2],fileURLToPath(import.meta.url),process.argv.slice(3));
}
