import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/server.mjs';
import { createStore, maximumNodeText } from '../src/store.mjs';
import { createDesktopIntegration } from '../src/integrations/bridge/desktop-integration.mjs';
import { createCodexPairing } from '../src/integrations/bridge/codex-pairing.mjs';
import { createPluginBridge } from '../src/integrations/bridge/plugin-bridge.mjs';
import { handlePluginRpc } from '../src/integrations/bridge/bridge-http.mjs';

test('Codex 共享插件只让用户批准的原生会话凭同一交付证明收发', async () => {
  let instant = Date.now();
  const now = () => instant;
  const token = randomBytes(32).toString('hex');
  const auth = 'Bearer ' + token;
  const getCodexConnectorHash = () => createHash('sha256').update(token).digest('hex');
  let saved;
  const woke = Promise.withResolvers();
  const bridge = createPluginBridge({ now,getCodexConnectorHash,onChange:records => { saved=structuredClone(records); },
    wakeCodex:(conversationId,deliveryId) => woke.resolve({conversationId,deliveryId}),
  });
  const pairing = createCodexPairing({ bridge,now });
  const setup = { pluginName:'canvas-codex-bridge',marketplaceName:'canvas-local-abcdef0123456789',
    bundle:'codex-'+randomUUID(),mcpServerName:'canvas_bridge_abcdef0123456789',startCode:'ABCDEF0123456789',
    directory:'fixture',executable:'fixture-codex' };
  const first = { conversationId:randomUUID(),model:'gpt-6.1-sol' };
  const second = { conversationId:randomUUID() };
  const checkProject = id => assert.ok(['first','second'].includes(id));
  const call = (name, args) => handlePluginRpc(bridge,auth,{
    jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args},
  }).result;
  const listed = handlePluginRpc(bridge,auth,{jsonrpc:'2.0',id:1,method:'tools/list'}).result.tools;
  assert.deepEqual(listed.map(tool=>tool.name),['canvas_claim','canvas_complete']);
  assert.throws(() => call('canvas_register',first),{status:401});
  assert.throws(() => pairing.request(auth,first,checkProject),{status:410});
  const invitation = pairing.start('first',setup);
  assert.equal(invitation.mentionLabel,'协作');
  assert.throws(() => pairing.start('second',setup),{status:409});
  assert.throws(() => pairing.request('Bearer invalid',first,checkProject),{status:401});
  assert.deepEqual(pairing.request(auth,first,checkProject),{requested:true,provider:'codex',conversationId:first.conversationId});
  const [pending] = pairing.state('first').pairingRequests;
  assert.equal(pending.model,first.model);
  assert.equal(pending.conversationId,undefined);
  assert.deepEqual(pairing.state('second').pairingRequests,[]);
  assert.equal(call('canvas_claim',{...first,deliveryId:randomUUID(),guardReceipt:randomUUID()}).isError,true);
  assert.deepEqual(bridge.list('first'),[]);
  pairing.request(auth,{...first,model:'伪改重复申请的模型'},checkProject);
  assert.deepEqual(pairing.state('first').pairingRequests,[pending]);
  assert.throws(() => pairing.request(auth,second,checkProject),{status:409});
  assert.throws(() => pairing.decide('second',pending.id,true),{status:410});
  assert.deepEqual(pairing.decide('first',pending.id,true),{approved:true,nodeId:invitation.nodeId});
  assert.equal(bridge.list('first')[0].model,first.model);

  pairing.start('second',setup);
  assert.throws(() => pairing.request(auth,first,checkProject),{status:409});
  pairing.request(auth,second,checkProject);
  const [denied] = pairing.state('second').pairingRequests;
  assert.deepEqual(pairing.decide('second',denied.id,false),{approved:false});
  assert.throws(() => pairing.decide('second',denied.id,true),{status:410});
  assert.deepEqual(bridge.list('second'),[]);
  pairing.start('second',setup);
  pairing.request(auth,second,checkProject);
  const [expired] = pairing.state('second').pairingRequests;
  instant += 5 * 60_000;
  assert.throws(() => pairing.decide('second',expired.id,true),{status:410});
  pairing.request(auth,second,checkProject);
  const [approvedSecond] = pairing.state('second').pairingRequests;
  pairing.decide('second',approvedSecond.id,true);

  const deliveryId = randomUUID();
  const turn = { ...first,deliveryId,turnId:randomUUID() };
  const send = bridge.transport('codex').deliver({ id:deliveryId,projectId:'first',mode:'real',kind:'dispatch',
    to:{ id:invitation.nodeId,provider:'codex' },prompt:'保留原样的仅讨论任务。',
  });
  assert.deepEqual(await woke.promise,{conversationId:first.conversationId,deliveryId});
  assert.throws(() => bridge.guardTurn(auth,{...turn,conversationId:second.conversationId}),{status:403});
  assert.equal(call('canvas_claim',{...first,deliveryId,guardReceipt:randomUUID()}).isError,true);
  assert.deepEqual(bridge.guardTurn(auth,turn),{guarded:true});
  const { guardReceipt } = bridge.authorizeTool(auth,{...turn,tool:'canvas_claim',arguments:{deliveryId}});
  assert.equal(call('canvas_claim',{...second,deliveryId,guardReceipt}).isError,true);
  assert.equal(JSON.parse(call('canvas_claim',{...first,deliveryId,guardReceipt}).content[0].text).prompt,'保留原样的仅讨论任务。');
  assert.equal(call('canvas_claim',{...first,deliveryId,guardReceipt}).isError,true);
  const text = '现有会话提交的回执。';
  const { guardReceipt:complete } = bridge.authorizeTool(auth,{...turn,tool:'canvas_complete',arguments:{deliveryId,text}});
  assert.equal(call('canvas_complete',{...first,deliveryId,text:'擅自改写',guardReceipt:complete}).isError,true);
  assert.equal(call('canvas_complete',{...first,deliveryId,text,guardReceipt:complete}).isError,false);
  assert.deepEqual(await send,{text});
  assert.equal(call('canvas_complete',{...first,deliveryId,text,guardReceipt:complete}).isError,false);

  const reopened = createPluginBridge({ savedPairs:saved,getCodexConnectorHash });
  assert.equal(reopened.list('first')[0].conversationId,first.conversationId);
  assert.equal(reopened.list('second')[0].conversationId,second.conversationId);
  assert.throws(() => reopened.complete(auth,{...first,deliveryId,text,guardReceipt:complete}),{status:403});
});


const testCodexSetup = {
  pluginName: 'canvas-codex-bridge', marketplaceName: 'canvas-local-abcdef0123456789',
  bundle: 'codex-' + randomUUID(), mcpServerName: 'canvas_bridge_abcdef0123456789', startCode: 'ABCDEF0123456789',
  directory: 'fixture', executable: 'fixture-codex',
};

test('同一会话可补充申请正文，旧确认和拒绝不会保存提示词', () => {
  let instant = Date.now();
  const now = () => instant;
  const token = randomBytes(32).toString('hex');
  const auth = 'Bearer ' + token;
  const getCodexConnectorHash = () => createHash('sha256').update(token).digest('hex');
  let diskFails = false;
  let saved = [];
  const bridge = createPluginBridge({ now, getCodexConnectorHash, onChange(records) {
    if (diskFails) throw new Error('本机连接写盘失败');
    saved = structuredClone(records);
  } });
  const pairing = createCodexPairing({ bridge, now });
  const first = { conversationId: randomUUID(), model: 'gpt-6.2-sol' };
  const submit = (value) => pairing.request(auth, value, id => assert.equal(id, 'project'));
  const pending = () => pairing.state('project').pairingRequests[0];

  pairing.start('project', testCodexSetup);
  assert.throws(() => submit({ ...first, prompt: 42 }), { status: 400 });
  assert.throws(() => submit({ ...first, prompt: '甲'.repeat(maximumNodeText + 1) }), { status: 400 });
  assert.equal(pending(), undefined);
  submit({ ...first, prompt: '  \t\n' });
  const empty = pending();
  assert.equal(empty.prompt, undefined);
  instant += 1000;
  const firstPrompt = '请整理接口\n\n  保持缩进 <div>。';
  submit({ ...first, prompt: ' \t' + firstPrompt + '\n' });
  const withPrompt = pending();
  assert.equal(withPrompt.prompt, firstPrompt);
  assert.notEqual(withPrompt.id, empty.id);
  assert.ok(Date.parse(withPrompt.expiresAt) > Date.parse(empty.expiresAt));
  assert.throws(() => pairing.decide('project', empty.id, true), { status: 410 });
  assert.throws(() => submit({ conversationId: randomUUID(), prompt: '别的会话' }), { status: 409 });
  submit({ ...first, prompt: firstPrompt });
  submit(first);
  assert.deepEqual(pending(), withPrompt);
  assert.deepEqual(bridge.pendingPromptImports('project'), []);
  assert.deepEqual(saved, []);
  assert.deepEqual(pairing.decide('project', withPrompt.id, false), { approved: false });
  assert.deepEqual(bridge.pendingPromptImports(), []);
  assert.deepEqual(saved, []);

  pairing.start('project', testCodexSetup);
  submit({ ...first, prompt: firstPrompt });
  const interrupted = pending();
  const latestPrompt = '用这段正文替换之前的正文';
  submit({ ...first, prompt: latestPrompt });
  const latest = pending();
  assert.notEqual(latest.id, interrupted.id);
  assert.equal(latest.prompt, latestPrompt);
  assert.throws(() => pairing.decide('project', interrupted.id, true), { status: 410 });
  assert.throws(() => pairing.decide('project', latest.id, true, () => { throw new Error('画布已满'); }), /画布已满/);
  assert.deepEqual(pending(), latest);
  diskFails = true;
  assert.throws(() => pairing.decide('project', latest.id, true), /连接写盘失败/);
  assert.deepEqual(bridge.list('project'), []);
  assert.deepEqual(pending(), latest);
  diskFails = false;
  const approved = pairing.decide('project', latest.id, true);
  assert.equal(approved.promptNodeId, latest.id);
  assert.deepEqual(saved[0].promptImport, { id: latest.id, text: latestPrompt });
  assert.deepEqual(bridge.pendingPromptImports('project'),
    [{ nodeId: approved.nodeId, projectId: 'project', id: latest.id, text: latestPrompt }]);
  assert.throws(() => pairing.decide('project', latest.id, true), { status: 410 });
});

test('配对后重开能补存独立提示词，并且旧回执不会重建已删除的节点', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'canvas-pairing-prompt-'));
  const desktopToken = randomUUID();
  const registry = join(directory, '.canvas-plugin-connections.json');
  const store = createStore(directory);
  const project = store.create({ name: '项目', mode: 'real', nodes: [{ id: 'other', type: 'prompt', x: 42, y: 66, text: '已有节点' }] });
  const id = randomUUID();
  const text = '多行内容\n\n  \t保留需要的空白';
  let stored;
  const bridge = createPluginBridge({ getCodexConnectorHash: () => '0'.repeat(64), onChange(records) { stored = records; } });
  bridge.approveCodexPair({ ...testCodexSetup, projectId: project.id, nodeId: randomUUID(), conversationId: randomUUID(),
    setup: testCodexSetup, promptImport: { id, text } });
  const pendingRegistry = JSON.stringify({ records: stored });
  let service;
  const start = () => startServer({ port: 0, dataDirectory: directory, desktopToken });
  const api = async (suffix = '') => {
    const response = await fetch(service.origin + '/api/projects/' + project.id + suffix, {
      headers: { 'x-canvas-client': '1', 'x-canvas-desktop': desktopToken }
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  try {
    await writeFile(registry, pendingRegistry);
    assert.deepEqual(store.get(project.id).nodes.map(node => node.id), ['other']);
    service = await start();
    const recovered = await api();
    assert.equal(recovered.nodes.length, 2);
    assert.equal(recovered.nodes[1].id, id);
    assert.equal(recovered.nodes[1].type, 'prompt');
    assert.equal(recovered.nodes[1].text, text);
    assert.notEqual(recovered.nodes[1].x, 42);
    assert.deepEqual(recovered.nodes[1].inputs, []);
    assert.deepEqual(recovered.edges, []);
    assert.deepEqual(await api('/runs'), []);
    assert.equal(JSON.parse(await readFile(registry, 'utf8')).records[0].promptImport, undefined);
    await service.close();

    store.save({ id: project.id, nodes: project.nodes });
    await writeFile(registry, pendingRegistry);
    service = await start();
    assert.deepEqual((await api()).nodes.map(node => node.id), ['other']);
    assert.equal(JSON.parse(await readFile(registry, 'utf8')).records[0].promptImport, undefined);
  } finally {
    await service?.close();
    await rm(directory, { recursive: true, force: true });
  }
});


test('协作插件更新分别核对市场、安装状态与安装后的实际结果', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'canvas-pairing-update-'));
  const executable = join(directory, 'codex.exe');
  const project = { id: randomUUID(), nodes: [] };
  const marketArgs = ['plugin', 'marketplace', 'list', '--json'];
  const commands = [];
  let registration;
  let marketOutput;
  let listError;
  let installed = [];
  let performInstall = () => {};
  let integration;
  try {
    await writeFile(executable, '隔离测试占位文件，不执行。');
    const resolvedExecutable = await realpath(executable);
    integration = createDesktopIntegration({
      dataDirectory: directory, origin: 'http://127.0.0.1:41001',
      async executeCodex(file, args, options) {
        assert.equal(file, resolvedExecutable);
        if (args[0] === 'queue') {
          return { stdout: 'Usage: codex queue [OPTIONS] --thread <THREAD> --message <TEXT>\n      --resume  恢复会话\n' };
        }
        if (args[0] === '--version') return { stdout: 'codex-cli 0.173.0' };
        assert.equal(options.cwd, directory);
        commands.push(args);
        if (args[1] === 'marketplace') {
          return { stdout: marketOutput ?? JSON.stringify({ marketplaces: registration ? [registration] : [] }) };
        }
        if (args[1] === 'list') {
          if (listError) throw listError;
          return { stdout: JSON.stringify({ installed }) };
        }
        performInstall();
        return { stdout: '安装命令带有其他输出。' };
      },
    });
    const pairing = await integration.startPairing(project, { executable });
    const marketplaceName = pairing.marketplaceName;
    const pluginId = pairing.pluginName + '@' + marketplaceName;
    const manifest = JSON.parse(await readFile(join(pairing.directory, 'plugins', pairing.pluginName, '.codex-plugin', 'plugin.json'), 'utf8'));
    const current = { pluginId, version:manifest.version, installed:true, enabled:true };
    const listArgs = ['plugin', 'list', '--marketplace', marketplaceName, '--json'];
    const addArgs = ['plugin', 'add', pluginId, '--json'];
    const update = () => integration.updatePairingPlugin(project.id);

    marketOutput = '{}';
    await assert.rejects(update(), { status:502, message:/无法读取 Codex 插件市场/u });
    marketOutput = undefined;
    await assert.rejects(update(), { status:409, message:/尚未登记/u });
    registration = { name:marketplaceName, root:join(directory, 'missing-market') };
    await assert.rejects(update(), { status:409, message:/登记的目录不可访问/u });
    registration = { name:marketplaceName, root:directory };
    await assert.rejects(update(), { status:409, message:/来源不是当前配对目录/u });
    assert.deepEqual(commands.splice(0), [marketArgs, marketArgs, marketArgs, marketArgs]);

    registration = { name:marketplaceName, root:pairing.directory };
    installed = [current];
    assert.deepEqual(await update(), { updated:false, version:manifest.version });
    assert.deepEqual(commands.splice(0), [marketArgs, listArgs]);

    installed = [{ ...current, enabled:false }];
    await assert.rejects(update(), { status:409, message:/当前已停用/u });
    assert.deepEqual(commands.splice(0), [marketArgs, listArgs]);

    installed = [];
    performInstall = () => {
      installed = [current];
      throw new Error('安装文件写入后才报错。');
    };
    assert.deepEqual(await update(), { updated:true, version:manifest.version });
    assert.deepEqual(commands.splice(0), [marketArgs, listArgs, addArgs, listArgs]);

    installed = [];
    performInstall = () => { installed = [current]; };
    assert.deepEqual(await update(), { updated:true, version:manifest.version });
    assert.deepEqual(commands.splice(0), [marketArgs, listArgs, addArgs, listArgs]);

    installed = [];
    performInstall = () => { throw new Error('安装失败。'); };
    await assert.rejects(update(), { status:502, message:/安装「协作」失败/u });
    assert.deepEqual(commands.splice(0), [marketArgs, listArgs, addArgs, listArgs]);

    performInstall = () => { listError = new Error('读回失败。'); };
    await assert.rejects(update(), { status:502, message:/无法核对结果/u });
    assert.deepEqual(commands, [marketArgs, listArgs, addArgs, listArgs]);
  } finally {
    integration?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
