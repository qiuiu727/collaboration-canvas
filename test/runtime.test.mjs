import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { createScriptedAdapters, scriptedCanvas } from './fixtures/scripted-workflow.mjs';
import { wireWorkflow } from './fixtures/workflow-wiring.mjs';
import { createPluginBridge } from '../src/integrations/bridge/plugin-bridge.mjs';
import { chooseOrigin, createRuntime } from '../src/runtime.mjs';
import { startServer } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';

const testPath = fileURLToPath(new URL('./', import.meta.url));

test('发起会话只由显式工作流输入指定，已有提示词、目标和起点参数不会自动接线', () => {
  const node = (id,type,inputs=[]) => ({ id,type,inputs,x:0,y:0 });
  const nodes = [
    node('downstream','session'), node('isolated','session'), node('goal-root','session'),
    node('prompt-root','session'), node('goal','goal'), node('raw','prompt'), node('generate','prompt',['in']),
  ];
  const edge = (from,to) => ({ from,to });
  const project = { nodes,edges:[
    edge('goal','goal-root'), edge('raw','prompt-root'), edge('prompt-root','generate'), edge('generate','downstream'),
  ] };
  assert.equal(chooseOrigin(project),null);
  assert.equal(chooseOrigin(project,'downstream'),null);
  const configured = wireWorkflow(project,'downstream');
  assert.equal(chooseOrigin(configured),'downstream');
  assert.equal(chooseOrigin(configured,'goal-root'),null);
  assert.equal(chooseOrigin({ ...configured,nodes:[...configured.nodes].reverse() }),'downstream');
  assert.equal(chooseOrigin({ ...configured,workflowMode:'goal',controllerId:'downstream' }),null);
});

function fixture(t, data = {}, customize) {
  const directory = mkdtempSync(join(testPath, '.runtime-'));
  t.after(() => {
    const absolute = resolve(directory);
    assert.ok(absolute.startsWith(resolve(testPath) + sep + '.runtime-'));
    rmSync(absolute, { recursive: true, force: true });
  });
  const store = createStore(directory);
  const { inputNodeId = data.controllerId ?? 'codex', outputNodeId = inputNodeId, ...fields } = data;
  const seed = store.create({ ...scriptedCanvas(), workflowPrompt:'', ...fields });
  const project = store.save(wireWorkflow(seed, inputNodeId, outputNodeId));
  const requests = [];
  const scripted = createScriptedAdapters();
  const adapters = Object.fromEntries(Object.entries(scripted).map(([provider, adapter]) => [
    provider,
    {
      deliver(envelope, options) {
        requests.push(structuredClone(envelope));
        const send = () => adapter.deliver(envelope, options);
        return customize ? customize(envelope, options, send) : send();
      },
    },
  ]));
  const runtime = createRuntime({ store, adapters });
  return { directory, store, project, requests, runtime };
}

async function until(read, predicate, maximum = 3000) {
  const end = Date.now() + maximum;
  while (Date.now() < end) {
    const state = read();
    if (predicate(state)) return state;
    await wait(8);
  }
  assert.fail('等待状态超时，当前状态：' + JSON.stringify(read()));
}

test('Windows 短暂占用文件时项目和运行快照仍能原子落盘', { skip: process.platform !== 'win32' }, async t => {
  const { directory, store, project } = fixture(t);
  const run = store.saveRun({ id: 'sample-run', projectId: project.id, status: 'paused' });
  const targets = [
    { path: join(directory, 'projects', project.id + '.json'),
      save: () => store.save({ ...project, name: '原子保存验证' }), key: 'name', value: '原子保存验证' },
    { path: join(directory, 'runs', project.id, run.id + '.json'),
      save: () => store.saveRun({ ...run, status: 'running' }), key: 'status', value: 'running' },
  ];
  for (const { path, save, key, value } of targets) {
    const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const script = new URL('data:text/javascript,' + encodeURIComponent(`
      import { closeSync, openSync } from 'node:fs';
      import { parentPort, workerData } from 'node:worker_threads';
      import { setTimeout as wait } from 'node:timers/promises';
      const file = openSync(workerData.path, 'r');
      parentPort.postMessage('已占用');
      Atomics.wait(workerData.signal, 0, 0);
      await wait(45);
      closeSync(file);
    `));
    const worker = new Worker(script, { workerData: { path, signal } });
    try {
      await once(worker, 'message');
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
      assert.equal(save()[key], value);
      assert.equal(JSON.parse(readFileSync(path, 'utf8'))[key], value);
      assert.equal(readdirSync(dirname(path)).some(name => name.endsWith('.tmp')), false);
    } finally {
      await worker.terminate();
    }
  }
});

test('隔离单次真实流程保存派发提示词和交接记录', async t => {
  const { directory, store, project, requests, runtime } = fixture(t, { workflowPrompt:'', outputNodeId:'antigravity' });
  project.nodes.find(node => node.id === 'antigravity').text = '设计雏形并检查首次使用路径';
  const updated = store.save({ ...project, context: '保留首次进入时的目标与操作路径。',
    directory: 'D:\\我的项目', cloudSync: true });
  const started = runtime.start(updated, 'codex');
  const result = await until(() => runtime.get(project.id), run => run.status === 'completed');
  assert.deepEqual(result.tasks.map(task => task.kind), ['brief', 'compose', 'dispatch', 'question', 'answer', 'return', 'summary']);
  assert.deepEqual(result.tasks.map(task => [task.from.id, task.to.id]), [
    ['prompt', 'codex'], ['canvas', 'codex'], ['codex', 'antigravity'], ['antigravity', 'codex'],
    ['codex', 'antigravity'], ['antigravity', 'codex'], ['canvas', 'antigravity'],
  ]);
  assert.equal(result.outputId,'antigravity');
  for (const [index, request] of requests.entries()) {
    assert.equal(request.id, result.tasks[index].id);
    assert.equal(request.prompt, result.tasks[index].prompt);
    assert.ok(result.tasks[index].reply);
    assert.deepEqual(result.events.filter(event => event.taskId === request.id).slice(0, 4).map(event => event.type), [
      'dispatch', 'receive', 'processing', 'reply',
    ]);
  }
  assert.match(requests[1].prompt, /设计雏形并检查首次使用路径/);
  assert.equal(requests[0].prompt, updated.nodes.find(node => node.id === 'prompt').text);
  assert.match(requests[1].prompt, /分别设计列表式与卡片式首页/);
  assert.equal(requests[2].prompt, result.tasks[1].reply);
  assert.match(requests[2].prompt, /保留首次进入时的目标与操作路径/);
  assert.match(requests[2].prompt, /分别设计列表式与卡片式首页/);
  assert.match(requests[2].prompt, /项目文件只读/);
  assert.match(requests[3].prompt, /优先覆盖哪个使用场景/);
  assert.equal(result.summary, null);
  assert.match(result.tasks.at(-1).reply, /方案 A/);
  assert.match(requests.at(-1).prompt, /交接记录/u);

  const reopened = createStore(directory);
  const newRuntime = createRuntime({ store: reopened });
  assert.equal(reopened.get(project.id).directory, 'D:\\我的项目');
  assert.equal(reopened.get(project.id).cloudSync, true);
  assert.deepEqual(reopened.get(project.id).nodes, updated.nodes);
  assert.deepEqual(newRuntime.getRun(project.id, started.id), result);
});

test('单次模式空输入先等待，提交原文后才开始向起点和下游派发', async t => {
  const { store, project, requests, runtime } = fixture(t,{
    workflowPrompt:'', outputNodeId:'antigravity', timeoutSeconds:1,
  });
  const waitingProject = store.save({
    ...project,
    nodes:project.nodes.filter(node => node.id !== 'prompt'),
    edges:project.edges.filter(edge => edge.from !== 'prompt'),
  });
  try {
    const started = runtime.start(waitingProject, 'codex');
    assert.equal(started.status,'running');
    assert.equal(started.awaitingInput,true);
    assert.deepEqual(started.tasks,[]);
    await wait(1100);
    const waiting = runtime.get(project.id);
    assert.equal(waiting.status,'running');
    assert.equal(waiting.awaitingInput,true);
    assert.deepEqual(waiting.tasks,[]);
    assert.equal(requests.length,0);
    assert.throws(() => runtime.submitInput(project.id,started.id,{ text:' \n ',requestId:'empty-input' }),{status:400});
    assert.throws(() => runtime.addGuidance(project.id,started.id,{ text:'尚未开始时的引导',requestId:'early-guidance' }),{status:409});

    const input = { text:'  7\n保留原输入  ',requestId:'initial-input' };
    const accepted = runtime.submitInput(project.id,started.id,input);
    assert.equal(accepted.initialInput.id,input.requestId);
    assert.equal(accepted.initialInput.text,input.text);
    assert.notEqual(accepted.awaitingInput,true);
    const result = await until(() => runtime.get(project.id), run => run.status === 'completed');
    assert.deepEqual(requests.slice(0,3).map(task => [task.kind,task.to.id]),[
      ['brief','codex'], ['compose','codex'], ['dispatch','antigravity'],
    ]);
    assert.equal(requests[0].prompt,input.text);
    assert.equal(requests[2].prompt,result.tasks[1].reply);
    assert.equal(store.get(project.id).workflowPrompt,'');
    assert.deepEqual(store.getRun(project.id,started.id).initialInput,result.initialInput);
    assert.deepEqual(runtime.submitInput(project.id,started.id,input),result);
    assert.throws(() => runtime.submitInput(project.id,started.id,{...input,text:'新值'}),{status:409});
    assert.throws(() => runtime.submitInput(project.id,started.id,{...input,requestId:'second-input'}),{status:409});
    assert.equal(requests.filter(task => task.kind === 'brief').length,1);
  } finally {
    runtime.close();
  }
});

test('单次模式指定等待时，已有输入不会抢先发出，暂停与停止仍生效', async t => {
  const { store, project, requests, runtime } = fixture(t,{ workflowPrompt:'保留的项目输入' });
  try {
    const started = runtime.start(project,'codex',{waitForInput:true});
    assert.equal(started.awaitingInput,true);
    assert.equal(runtime.command(project.id,'pause').status,'paused');
    const input = { text:'这一轮手动发送的新输入',requestId:'new-input' };
    const accepted = runtime.submitInput(project.id,started.id,input);
    assert.equal(accepted.status,'paused');
    assert.equal(accepted.initialInput.text,input.text);
    assert.equal(runtime.submitInput(project.id,started.id,input).initialInput.id,input.requestId);
    const guidance = runtime.addGuidance(project.id,started.id,{
      text:'补充本轮检查要求',requestId:'paused-after-initial',targetId:'codex',
    });
    assert.equal(guidance.guidance[0].status,'queued');
    await wait(60);
    assert.equal(requests.length,0);
    runtime.command(project.id,'resume');
    const finished = await until(() => runtime.get(project.id), run => run.status === 'completed');
    assert.equal(requests[0].kind,'brief');
    assert.equal(requests[0].prompt,input.text);
    assert.equal(finished.guidance[0].status,'applied');
    assert.equal(store.get(project.id).workflowPrompt,'保留的项目输入');

    const another = runtime.start(project,'codex',{waitForInput:true});
    assert.equal(runtime.command(project.id,'stop').status,'stopped');
    assert.throws(() => runtime.submitInput(project.id,another.id,input),{status:409});
    assert.deepEqual(runtime.get(project.id).tasks,[]);
  } finally {
    runtime.close();
  }
});

test('旧画布按序补端口，显式端口预留，读取不写回', t => {
  const { directory, store, project } = fixture(t);
  const path = join(directory, 'projects', project.id + '.json');
  const legacy = JSON.parse(readFileSync(path, 'utf8'));
  legacy.updatedAt = '2026-11-01T00:00:00.000Z';
  legacy.mode = 'demo';
  legacy.driveDemoFolder = 'prototype';
  for (const node of legacy.nodes) {
    delete node.inputs;
    delete node.outputs;
  }
  for (const edge of legacy.edges) {
    delete edge.fromPort;
    delete edge.toPort;
  }
  legacy.edges.find(edge => edge.id === 'prompt-codex').toPort = 'in';
  const before = JSON.stringify(legacy);
  writeFileSync(path, before, 'utf8');

  const loaded = store.get(project.id);
  assert.equal(loaded.updatedAt, legacy.updatedAt);
  assert.equal(loaded.mode, 'real');
  assert.equal(loaded.driveDemoFolder, undefined);
  assert.deepEqual(loaded.nodes.find(node => node.id === 'codex').inputs, ['in', 'in-2']);
  assert.deepEqual(loaded.nodes.find(node => node.id === 'prompt').inputs, []);
  assert.deepEqual(loaded.nodes.find(node => node.id === 'prompt').outputs, ['out']);
  assert.deepEqual(loaded.edges.map(edge => [edge.id, edge.fromPort, edge.toPort]), [
    ['goal-codex', 'out', 'in-2'], ['prompt-codex', 'out', 'in'], ['codex-antigravity', 'out', 'in'],
  ]);
  assert.deepEqual(store.list()[0], loaded);
  assert.equal(readFileSync(path, 'utf8'), before);
  const saved = store.save({ id: project.id });
  assert.deepEqual(saved.edges, loaded.edges);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).edges, loaded.edges);
});

test('端口校验阻止占用输入、重复节点对和失效出入口', t => {
  const source = { id: 'extra-source', type: 'prompt', x: 50, y: 35, text: '附加材料', outputs: ['left', 'right'] };
  const { store, project } = fixture(t);
  const draft = {
    ...project,
    nodes: [...project.nodes, source],
    edges: [...project.edges, { id: 'extra-wire', from: source.id, to: 'antigravity', fromPort: 'left', toPort: 'in' }],
  };
  assert.throws(() => store.save(draft), /输入端口只能连接一个来源/);
  draft.edges.at(-1).fromPort = 'missing';
  assert.throws(() => store.save(draft), /输出端口不存在/);
  draft.edges.at(-1).fromPort = 'right';
  draft.edges.at(-1).toPort = 'missing';
  assert.throws(() => store.save(draft), /输入端口不存在/);
  draft.nodes.find(node => node.id === 'antigravity').inputs.push('release');
  draft.edges.at(-1).toPort = 'release';
  assert.equal(store.save(draft).edges.at(-1).fromPort, 'right');
  draft.edges.push({ id: 'same-pair', from: source.id, to: 'antigravity', fromPort: 'left' });
  assert.throws(() => store.save(draft), /连线重复/);
  draft.edges.pop();
  source.outputs = ['right', 'right'];
  assert.throws(() => store.save(draft), /输出端口标识无效或重复/);
});

test('无输入口的多个提示词按连接顺序原样投递', async t => {
  const { store, project, requests, runtime } = fixture(t, { workflowPrompt:'' });
  const initialPrompt = project.nodes.find(node => node.id === 'prompt');
  initialPrompt.text = '  原始输入第一行  \r\n第二行\n';
  const extra = { id: 'raw-extra', type: 'prompt', x: 10, y: 80, text: '\n\t独立的原话，不套模板  ' };
  const draft = store.save({
    ...project,
    nodes: [...project.nodes.map(node => node.id === 'codex' ? { ...node, inputs:[...node.inputs, 'extra'] } : node), extra],
    edges: [...project.edges, { id: 'extra-to-origin', from: extra.id, to: 'codex', toPort:'extra' }],
  });
  runtime.start(draft, 'codex');
  const run = await until(() => runtime.get(project.id), value => value.status === 'completed');
  assert.deepEqual(requests.slice(0, 2).map(request => [request.kind, request.from.id, request.prompt]), [
    ['brief', 'prompt', initialPrompt.text], ['prompt', extra.id, extra.text],
  ]);
  assert.deepEqual(run.tasks.slice(0,2).map(task => task.edgeId), [
    project.edges.find(edge => edge.from === initialPrompt.id && edge.to === 'codex').id, 'extra-to-origin',
  ]);
  const compose = requests[2];
  assert.equal(compose.kind, 'compose');
  assert.equal(compose.context.template, undefined);
  assert.ok(compose.context.promptNotes.includes(initialPrompt.text));
  assert.ok(compose.context.promptNotes.includes(extra.text));
  assert.match(requests[0].context.scope, /项目文件只读/);
});

test('同一提示词的多路上游分别生成并原样转交下游', async t => {
  const template = '  {{完整示例}}' + '\n细节'.repeat(800) + '\n 结尾  ';
  const { store, project, requests, runtime } = fixture(t, { maxRounds: 35 }, async (envelope, _options, send) => {
    const response = await send();
    if (envelope.kind === 'dispatch' && ['review-a', 'review-b'].includes(envelope.to.id)) {
      return { text: '上游成果 ' + envelope.to.id };
    }
    if (envelope.kind === 'compose') return { text: '\n  ' + response.text + '\t  ' };
    return response;
  });
  const session = (id, title, role) => ({ id, type: 'session', provider: 'codex', x: 20, y: 30, title, text: role });
  const source = project.nodes.find(node => node.id === 'codex');
  const templateNode = { id: 'generator', type: 'prompt', x: 35, y: 35, title: '任务模板', text: template, inputs: ['first', 'second', 'spare'] };
  const draft = store.save({
    ...project,
    workflowPrompt:'分别收集上游 A 和 B 的材料。',
    nodes: [source, session('review-a', '上游 A', '资料 A'), session('review-b', '上游 B', '资料 B'), templateNode,
      session('executor', '目标会话', '核查交付与范围')],
    edges: [
      { id: 'e1', from: source.id, to: 'review-a' },
      { id: 'e2', from: source.id, to: 'review-b' },
      { id: 'e3', from: 'review-a', to: templateNode.id, toPort: 'first' },
      { id: 'e4', from: 'review-b', to: templateNode.id, toPort: 'second' },
      { id: 'e5', from: templateNode.id, to: 'executor' },
    ],
  });
  runtime.start(draft, source.id);
  const done = await until(() => runtime.get(project.id), run => run.status === 'completed');
  const composed = done.tasks.filter(task => task.kind === 'compose' && task.context.downstream.id === 'executor');
  const dispatched = requests.filter(task => task.kind === 'dispatch' && task.to.id === 'executor');
  assert.deepEqual(composed.map(task => task.to.id), ['review-a', 'review-b']);
  assert.deepEqual(dispatched.map(task => task.from.id), ['review-a', 'review-b']);
  assert.deepEqual(done.tasks.filter(task=>task.viaNodeId===templateNode.id).map(task=>task.kind),
    ['compose','dispatch','question','answer','return','compose','dispatch','question','answer','return']);
  assert.deepEqual(done.tasks.filter(task => task.kind === 'dispatch' && task.to.id === 'executor')
    .map(task => task.edgeIds), [['e3','e5'],['e4','e5']]);
  assert.ok(requests.every(task=>!Object.hasOwn(task,'viaNodeId') && !Object.hasOwn(task,'edgeIds')));
  composed.forEach((task, index) => {
    assert.equal(task.context.template, template);
    assert.equal(task.context.downstream.role, '核查交付与范围');
    assert.ok(task.prompt.includes(template));
    assert.match(task.previous, /上游成果 review-/);
    assert.equal(dispatched[index].prompt, task.reply);
    assert.match(dispatched[index].context.scope, /项目文件只读/);
  });
  assert.notEqual(dispatched[0].prompt, dispatched[1].prompt);
});

test('真实模式的两个直连下游各自接收上游按分工生成的原样提示词', async t => {
  const { store, project } = fixture(t, { mode: 'real', maxRounds: 18 });
  const goal = '通过资料与视觉两个方向评审设计';
  const context = '必要摘要：只保留现有项目入口和用户操作路径。';
  const raw = '  项目原始约束\r\n复用入口结构  ';
  const extraRaw = '\n下游视觉专用材料\t';
  const targets = [
    { id: 'evidence', type:'session', provider:'codex', title:'材料校对', text:'只对照术语与出处', x: 100, y: 100 },
    { id: 'wireframe', type:'session', provider:'antigravity', title:'草图设计', text:'只设计两张低保真页面', x: 150, y: 150, inputs: ['in', 'material'] },
  ];
  const source = { ...project.nodes.find(node => node.id==='codex'), text:'按不同下游分工拆解工作' };
  const input = { ...project.nodes.find(node => node.type==='prompt'), text: raw };
  const material = { ...input, id:'visual-material', text:extraRaw };
  const configured = store.save({ ...project, goal, workflowPrompt:goal, context, nodes:[source,input,material,...targets], edges:[
    { id:'seed', from:input.id, to:source.id },
    { id:'to-evidence', from:source.id, to:targets[0].id },
    { id:'to-visual', from:source.id, to:targets[1].id, toPort:'in' },
    { id:'add-material', from:material.id, to:targets[1].id, toPort:'material' },
  ] });
  const prompts = { evidence:'\r\n  核对引文及关键词。\t ', wireframe:'  单独画首页与详情。\r\n保持原始导航  \n' };
  const observed = [];
  const gate = Promise.withResolvers();
  const activeDispatches = new Map(targets.map(node=>[node.id,Promise.withResolvers()]));
  const adapter = { async deliver(envelope,options) {
    observed.push(envelope);
    if (envelope.kind === 'compose') {
      if (envelope.context.downstream.id === 'evidence') await gate.promise;
      return { text: prompts[envelope.context.downstream.id] };
    }
    if (envelope.kind === 'brief') return { text: '明确资料和草图区分，不交叉。' };
    if (envelope.kind === 'dispatch') {
      options.onReceived();
      options.onProcessing();
      await activeDispatches.get(envelope.to.id).promise;
    }
    return { text: '本轮已完成。' };
  } };
  const runtime = createRuntime({ store, adapters:{ codex:adapter, antigravity:adapter } });
  runtime.start(configured,source.id);
  t.after(()=>runtime.close());
  await until(() => runtime.get(project.id), run => run.tasks.some(task=>task.kind==='compose' && task.context.downstream.id==='evidence'));
  store.save({ ...configured, workflowPrompt:'运行中修改的目标',
    nodes:configured.nodes.map(node => node.id===targets[1].id ? { ...node, text:'运行中修改的分工' } : node),
  });
  gate.resolve();
  const read = () => runtime.get(project.id);
  const both = await until(read, run => run.activeTaskIds.length===2 &&
    run.activeTaskIds.every(id=>run.tasks.some(task=>task.id===id && task.kind==='dispatch' && task.status==='processing')));
  const active = both.tasks.filter(task=>both.activeTaskIds.includes(task.id));
  assert.deepEqual(active.map(task=>task.to.id).sort(),['evidence','wireframe']);
  assert.deepEqual(store.getRun(project.id,both.id).activeTaskIds,both.activeTaskIds);
  assert.ok(both.activeTaskIds.includes(both.activeTaskId));
  runtime.command(project.id,'pause');
  activeDispatches.get('evidence').resolve();
  const paused = await until(read,run=>run.activeTaskIds.length===1);
  assert.equal(paused.status,'paused');
  assert.equal(paused.tasks.find(task=>task.id===paused.activeTaskIds[0]).to.id,'wireframe');
  assert.ok(!observed.some(task=>task.kind==='return'));
  activeDispatches.get('wireframe').resolve();
  await until(read,run=>run.activeTaskIds.length===0);
  assert.ok(!observed.some(task=>task.kind==='return'));
  runtime.command(project.id,'resume');
  const completed = await until(() => runtime.get(project.id), run => run.status === 'completed');
  assert.deepEqual(completed.tasks.map(task=>task.kind).sort(), ['brief','compose','compose','dispatch','dispatch','prompt','prompt','return','return','summary']);
  assert.deepEqual(completed.tasks.map(task=>task.round),Array.from({ length:10 },(_,index)=>index+1));
  assert.equal(observed[0].prompt,goal);
  assert.deepEqual(observed.filter(task=>task.kind==='prompt').map(task=>task.prompt),[raw,extraRaw]);
  const composed = observed.filter(task=>task.kind==='compose');
  const dispatched = observed.filter(task=>task.kind==='dispatch');
  for (const [index,target] of targets.entries()) {
    const task = composed[index];
    assert.equal(task.from.id,'canvas');
    assert.equal(task.to.id,source.id);
    assert.equal(task.context.template,undefined);
    assert.doesNotMatch(task.prompt,/完整提示词模板|运行中修改的/u);
    assert.equal(task.context.goal,goal);
    assert.equal(task.context.projectSummary,context);
    assert.equal(task.context.downstream.title,target.title);
    assert.equal(task.context.downstream.role,target.text);
    for (const text of [goal,context,raw,target.title,target.text,'明确资料和草图区分，不交叉。']) assert.ok(task.prompt.includes(text));
    assert.equal(dispatched[index].from.id,source.id);
    assert.equal(dispatched[index].to.id,target.id);
    assert.equal(dispatched[index].prompt,prompts[target.id]);
    assert.equal(completed.tasks.find(entry=>entry.id===dispatched[index].id).prompt,prompts[target.id]);
  }
  assert.ok(!composed[0].prompt.includes(extraRaw));
  assert.ok(composed[1].prompt.includes(extraRaw));
  assert.notEqual(dispatched[0].prompt,dispatched[1].prompt);
  assert.deepEqual(completed.activeTaskIds,[]);
});

test('相关生成提示词未接上游时报错，非会话来源也不会直接发送模板', t => {
  const { store, project, runtime } = fixture(t);
  const prompt = project.nodes.find(node => node.id === 'prompt');
  prompt.inputs = ['configured'];
  const stale = store.save(project);
  assert.throws(() => runtime.start(stale, 'codex'), /提示词「提示词」的输入口未连接/);
  assert.equal(runtime.get(project.id), null);
  const invalid = store.save({
    ...stale,
    edges: [...stale.edges, { id: 'goal-to-prompt', from: 'goal', to: prompt.id, toPort: 'configured' }],
  });
  assert.throws(() => runtime.start(invalid, 'codex'), /提示词「提示词」的输入须连接上游会话/);
});

test('可从反重力会话发起，汇总只走配置的输入会话出边', async t => {
  const { store, project, runtime } = fixture(t);
  const updated = store.save(wireWorkflow({
    ...project,
    workflowPrompt:'由反重力发起本次协作。',
    edges: [{ id: 'from-ag', from: 'antigravity', to: 'codex' }],
  }, 'antigravity'));
  runtime.start(updated, 'antigravity');
  const result = await until(() => runtime.get(project.id), run => run.status === 'completed');
  assert.equal(result.originId, 'antigravity');
  assert.equal(result.tasks[1].kind, 'compose');
  assert.equal(result.tasks[1].to.id, 'antigravity');
  assert.equal(result.tasks[2].from.id, 'antigravity');
  assert.equal(result.tasks[2].to.id, 'codex');
  assert.equal(result.tasks[3].to.id, 'antigravity');
  assert.equal(result.tasks.at(-1).to.id, 'antigravity');
  assert.throws(
    () => store.save({ ...updated, edges: [...updated.edges, { id: 'cycle', from: 'codex', to: 'antigravity' }] }),
    /不能构成循环/,
  );
});

test('多分支按箭头派发，回复沿直接上游返回', async t => {
  const { store, project, runtime } = fixture(t, { maxRounds: 30 });
  const extra = { id: 'extra', type: 'session', provider: 'codex', title: '方案评审', text: '检查交互', x: 50, y: 20 };
  const nested = { id: 'nested', type: 'session', provider: 'antigravity', title: '视觉补充', text: '检查结构', x: 750, y: 750 };
  const updated = store.save({
    ...project,
    nodes: [...project.nodes, extra, nested],
    edges: [...project.edges, { id: 'e1', from: 'codex', to: 'extra' }, { id: 'e2', from: 'extra', to: 'nested' }],
  });
  runtime.start(updated, 'codex');
  const result = await until(() => runtime.get(project.id), run => run.status === 'completed');
  assert.deepEqual(
    result.tasks.filter(task => task.kind === 'dispatch').map(task => [task.from.id, task.to.id]),
    [['codex', 'antigravity'], ['codex', 'extra'], ['extra', 'nested']],
  );
  assert.deepEqual(
    result.tasks.filter(task => task.kind === 'return').map(task => [task.from.id, task.to.id]),
    [['antigravity', 'codex'], ['nested', 'extra'], ['extra', 'codex']],
  );
});

test('下游多次回问沿原路传递，取得最终答复后才回传，并受轮次限制', async t => {
  for (const maxRounds of [12, 6]) {
    const { project, requests, runtime } = fixture(t, { maxRounds }, (envelope, options, send) => {
      if (envelope.kind === 'dispatch') return { text: '首轮待确定范围', question: '首页是否有访客入口？' };
      if (envelope.kind === 'question') return { text: envelope.previous.includes('访客入口') ? '保留访客入口。' : '暂缓账户设置。' };
      if (envelope.kind === 'answer') return envelope.previous.includes('访客入口')
        ? { text: '仍需确认设置范围', question: '本轮包括账户设置吗？' }
        : { text: '两项范围已确认，已完成访问流程草案。' };
      return send();
    });
    runtime.start(project, 'codex');
    const result = await until(() => runtime.get(project.id), run => ['completed', 'failed'].includes(run.status));
    const expected = ['brief','compose','dispatch','question','answer','question','answer','return','summary'];
    assert.deepEqual(result.tasks.map(task => task.kind), expected.slice(0, maxRounds));
    const questions = requests.filter(task => task.kind === 'question');
    assert.deepEqual(questions.map(task => [task.from.id, task.to.id]), [['antigravity','codex'],['antigravity','codex']]);
    assert.match(questions[1].prompt, /本轮包括账户设置吗？/u);
    if (maxRounds === 12) {
      assert.equal(result.status, 'completed');
      const returned = requests.find(task => task.kind === 'return');
      assert.match(returned.previous, /已完成访问流程草案/u);
      assert.doesNotMatch(returned.previous, /仍需确认设置范围/u);
    } else {
      assert.equal(result.status, 'failed');
      assert.match(result.error, /轮次上限/u);
      assert.equal(requests.length, maxRounds);
    }
  }
});

test('暂停阻止下一次派发，继续后可停止且不会再派发', async t => {
  const { project, runtime, requests } = fixture(t);
  runtime.start(project, 'codex');
  await until(() => runtime.get(project.id), run => run.tasks[0]?.status === 'processing');
  runtime.command(project.id, 'pause');
  await wait(80);
  assert.equal(runtime.get(project.id).status, 'paused');
  assert.equal(requests.length, 1);
  runtime.command(project.id, 'resume');
  await until(() => runtime.get(project.id), run => run.tasks.length >= 2);
  runtime.command(project.id, 'stop');
  const count = requests.length;
  await wait(80);
  assert.equal(runtime.get(project.id).status, 'stopped');
  assert.equal(requests.length, count);
  assert.throws(() => runtime.command(project.id, 'resume'), /无法执行/);
});

test('停止记录写盘失败时，真实桥立即撤销已发提议与任务领取', t => {
  const { store, project } = fixture(t, {
    mode:'real',inputNodeId:'antigravity',workflowPrompt:'启动后测试立即停止。',
  });
  const bridge = createPluginBridge();
  const nodeId = 'antigravity';
  const conversationId = randomUUID();
  const consumerId = randomUUID();
  const { token,wakeToken } = bridge.pair({ projectId:project.id,nodeId,provider:'antigravity',conversationId,guardRequired:true });
  const auth = 'Bearer ' + token;
  const wakeAuth = 'Bearer ' + wakeToken;
  bridge.register(auth,{ conversationId });
  const poll = () => bridge.pollWake(wakeAuth,{ conversationId,consumerId,protocol:2 });
  assert.equal(poll(),null);

  const finalized = [];
  const observedDuringSave = [];
  const diskError = Object.assign(new Error('隔离存储空间耗尽'),{ code:'ENOSPC' });
  const runtime = createRuntime({
    store:{ ...store,saveRun(run) {
      if (run.status === 'stopped') {
        observedDuringSave.push(poll());
        throw diskError;
      }
      return store.saveRun(run);
    } },
    adapters:{ antigravity:bridge.transport('antigravity') },
    onRealRunFinished:id=>finalized.push(id),
  });
  const active = runtime.start(project,nodeId);
  const offer = poll();
  assert.ok(offer);
  assert.throws(()=>runtime.command(project.id,'stop'),error=>error===diskError);
  assert.equal(runtime.get(project.id).status,'stopped');
  assert.deepEqual(observedDuringSave,[null]);
  assert.deepEqual(finalized,[project.id]);
  assert.equal(poll(),null);
  assert.throws(()=>bridge.startWake(wakeAuth,{ ...offer,consumerId }),{ status:404 });
  const identity = { deliveryId:offer.deliveryId,conversationId,turnId:offer.deliveryId };
  assert.throws(()=>bridge.guardTurn(auth,identity),{ status:404 });
  assert.throws(()=>bridge.claim(auth,identity),{ status:404 });
  assert.equal(store.getRun(project.id,active.id).status,'running');
});

test('后台超时和派发记录均写不下来时，保留内存失败原因并退出等待', async t => {
  const log = t.mock.method(console,'error',()=>{});
  const diskError = Object.assign(new Error('隔离运行记录无法写入'),{ code:'ENOSPC' });
  const timeout = fixture(t,{
    mode:'real',timeoutSeconds:1,inputNodeId:'antigravity',workflowPrompt:'测试运行中的超时。',
  });
  const timedAdapter = { deliver(_envelope, { signal }) {
    assert.equal(signal.aborted,false);
    return new Promise(resolve=>signal.addEventListener('abort',resolve,{ once:true }));
  } };
  const timedDone = [];
  const timer = createRuntime({
    store:{ ...timeout.store,saveRun(run) {
      if (run.status==='failed') throw diskError;
      return timeout.store.saveRun(run);
    } },
    adapters:{ antigravity:timedAdapter },
    onRealRunFinished:id=>timedDone.push(id),
  });
  timer.start(timeout.project,'antigravity');
  await until(()=>timer.get(timeout.project.id),run=>run.status==='failed');
  assert.match(timer.get(timeout.project.id).error,/超时/u);
  assert.deepEqual(timedDone,[timeout.project.id]);

  const drive = fixture(t);
  const failedDrive = createRuntime({ store:{ ...drive.store,saveRun(run) {
    if (run.tasks.length) throw diskError;
    return drive.store.saveRun(run);
  } } });
  failedDrive.start(drive.project,'codex');
  await until(()=>failedDrive.get(drive.project.id),run=>run.status==='failed');
  assert.equal(failedDrive.get(drive.project.id).error,diskError.message);
  assert.deepEqual(log.mock.calls.map(call=>call.arguments),Array.from({ length:2 },()=>['无法保存运行记录。','ENOSPC']));
});

test('汇总完成后写盘失败，仍能在当前运行读取汇总并记录写盘原因', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const { store, project } = fixture(t);
  const diskError = Object.assign(new Error('隔离运行记录无法写入'), { code: 'ENOSPC' });
  const runtime = createRuntime({
    store: { ...store, saveRun(run) {
      if (run.status === 'completed') throw diskError;
      return store.saveRun(run);
    } },
    adapters: createScriptedAdapters(),
  });
  const active = runtime.start(project, 'codex');
  const completed = await until(() => runtime.get(project.id), run => run.status === 'completed');
  assert.equal(completed.error, null);
  assert.ok(completed.tasks.at(-1).reply);
  assert.equal(completed.summary, null);
  assert.equal(completed.events.at(-1).type, 'completed');
  assert.equal(store.getRun(project.id, active.id).status, 'running');
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [['无法保存运行记录。', 'ENOSPC']]);
});

test('服务移除演示运行和文件入口，旧记录不占用真实成品', async t => {
  const { directory, store, project } = fixture(t);
  const historical = {
    projectId: project.id, status:'completed', tasks:[], events:[],
  };
  store.saveRun({ ...historical, id:'real-result', mode:'real', startedAt:'2026-11-01T00:00:00.000Z', summary:'真实成品正文' });
  store.saveRun({ ...historical, id:'retired-run', mode:'demo', startedAt:'2026-11-02T00:00:00.000Z', summary:'旧样本' });
  const service = await startServer({ port:0, dataDirectory:directory });
  try {
    const headers = { 'X-Canvas-Client':'1', 'Content-Type':'application/json' };
    const request = async (path, status, body) => {
      const response = await fetch(service.origin + path, {
        headers, ...(body && { method:'POST', body:JSON.stringify(body) }),
      });
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    };
    const route = '/api/projects/' + project.id;
    await request('/api/projects',400,{ name:'旧参数', template:'demo' });
    await request(route+'/runs',400,{ mode:'demo', originId:'codex' });
    await request(route+'/files/drive/bind',404,{ enabled:true });
    await request(route+'/runs',409,{ originId:'codex' });
    const fresh = await request('/api/projects',201,{ name:'真实项目' });
    assert.equal(fresh.mode,'real');
    assert.deepEqual(fresh.nodes,[]);
    assert.deepEqual(fresh.edges,[]);
    assert.equal((await request(route+'/runs/latest',200)).summary,'真实成品正文');
    assert.deepEqual((await request(route+'/runs',200)).map(run=>run.mode), ['demo','real']);
    assert.equal((await request(route+'/runs/retired-run',200)).summary,'旧样本');
  } finally {
    await service.close();
  }
});

test('删项目受运行与保存保护，保留外部文件，删除最后一个后重开仍为空', async t => {
  const { directory, store, project } = fixture(t);
  const folder = join(directory, 'bound-project-files');
  mkdirSync(folder);
  const externalFile = join(folder, '保留.txt');
  writeFileSync(externalFile, '保留用户文件。', 'utf8');
  const saved = store.save({ id:project.id, directory:folder });
  const historical = store.saveRun({ id:'finished', projectId:project.id, mode:'real', status:'completed',
    startedAt:'2026-11-01T00:00:00.000Z', summary:'归档成品' });
  assert.throws(() => store.remove(project.id, () => { throw new Error('隔离配对持久化失败'); }), /隔离配对持久化失败/u);
  assert.deepEqual(store.get(project.id), saved);
  assert.deepEqual(readdirSync(join(directory, 'deleted-projects')), []);

  const other = store.create({ name:'仍保留的项目' });
  const pickerOpened = Promise.withResolvers();
  const closePicker = Promise.withResolvers();
  const revoked = [];
  const desktopToken = 'fixture-project-deletion';
  let service = await startServer({
    port:0, dataDirectory:directory, desktopToken,
    pickDirectory() { pickerOpened.resolve(); return closePicker.promise; },
    createIntegration: () => ({
      transports:{ codex:{ deliver: () => new Promise(() => {}) } },
      pendingPromptImports:() => [],
      requireParticipants() {},
      reconcileProject() {},
      pendingStart:() => null,
      releaseProject(id) { revoked.push(id); },
      close() {},
    }),
  });
  const headers = { 'X-Canvas-Client':'1', 'X-Canvas-Desktop':desktopToken, 'Content-Type':'application/json' };
  async function request(path, method, status, values) {
    const response = await fetch(service.origin + path, {
      method, headers, ...(values && { body:JSON.stringify(values) }),
    });
    const result = await response.json();
    assert.equal(response.status,status,JSON.stringify(result));
    return result;
  }

  try {
    const route = '/api/projects/' + project.id;
    const binding = request(route+'/files/local/bind','POST',200,{ pick:true });
    await pickerOpened.promise;
    assert.match((await request(route,'DELETE',409)).error, /保存或设置/u);
    closePicker.resolve(null);
    assert.equal((await binding).directory,folder);

    await request(route+'/runs','POST',201,{ originId:'codex' });
    assert.match((await request(route,'DELETE',409)).error, /结束当前项目的运行/u);
    await request(route+'/runs/command','POST',200,{ action:'pause' });
    await request(route,'DELETE',409);
    await request(route+'/runs/command','POST',200,{ action:'stop' });

    const deleted = await request(route,'DELETE',200);
    assert.equal(deleted.deletedId,project.id);
    assert.equal(deleted.selectedProjectId,other.id);
    assert.deepEqual(deleted.projects,[other]);
    assert.deepEqual(revoked,[project.id]);
    assert.equal(store.get(project.id),null);
    assert.deepEqual(store.getRun(project.id,historical.id),historical);
    assert.equal(readFileSync(externalFile,'utf8'),'保留用户文件。');
    const [archive] = readdirSync(join(directory,'deleted-projects'));
    assert.deepEqual(JSON.parse(readFileSync(join(directory,'deleted-projects',archive),'utf8')),saved);
    await request(route,'PUT',404,{ goal:'不可重新创建' });
    await request(route,'DELETE',404);

    const last = await request('/api/projects/'+other.id,'DELETE',200);
    assert.deepEqual(last,{ deletedId:other.id, projects:[], selectedProjectId:null });
    assert.deepEqual(await request('/api/projects','GET',200),[]);
    assert.equal(readdirSync(join(directory,'deleted-projects')).length,2);

    await service.close();
    service = await startServer({ port:0, dataDirectory:directory, pickDirectory:() => folder });
    assert.deepEqual(await request('/api/projects','GET',200),[]);
    const explicit = await request('/api/projects','POST',201,{ name:'手动添加的项目' });
    const bound = await request('/api/projects/'+explicit.id+'/files/local/bind','POST',200,{ pick:true });
    const renamed = await request('/api/projects/'+explicit.id,'PUT',200,{ name:'已重命名项目' });
    assert.equal(renamed.name,'已重命名项目');
    assert.equal(renamed.directory,bound.directory);
    assert.equal(renamed.directory,folder);
    assert.equal(readFileSync(externalFile,'utf8'),'保留用户文件。');
  } finally {
    closePicker.resolve(null);
    await service.close();
  }
});

test('第一轮在暂停期间收齐答复后，HTTP 继续会派发下一轮', async t => {
  const { directory, store, project } = fixture(t);
  const desktopToken = 'fixture-desktop-pause';
  const service = await startServer({
    port: 0, dataDirectory: directory, desktopToken,
    openCodexPlugin() {},
    createIntegration: () => ({
      updatePairingPlugin() { throw Object.assign(new Error('无法读取 Codex 已安装插件。'), { status:502 }); },
      transports: createScriptedAdapters({ delayMs: 65 }),
      pendingPromptImports: () => [],
      requireParticipants() {},
      pendingStart: () => null,
      reconcileProject() {},
      close() {},
    }),
  });
  const headers = { 'X-Canvas-Client': '1', 'X-Canvas-Desktop': desktopToken, 'Content-Type': 'application/json' };
  const route = service.origin + '/api/projects/' + project.id + '/runs';
  async function post(path, data, expectedStatus) {
    const response = await fetch(route + path, { method: 'POST', headers, body: JSON.stringify(data) });
    assert.equal(response.status, expectedStatus);
    return response.json();
  }
  let started;
  try {
    const update = await fetch(service.origin + '/api/projects/' + project.id + '/bridge', {
      method:'POST', headers, body:JSON.stringify({ action:'update-pairing-plugin' }),
    });
    assert.equal(update.status,502);
    assert.equal((await update.json()).error,'无法读取 Codex 已安装插件。');
    started = await post('', { originId: 'codex' }, 201);
    const read = () => store.getRun(project.id, started.id);
    await post('/command', { action: 'pause' }, 200);
    const paused = await until(read, run => run.tasks[0]?.status === 'replied');
    assert.equal(paused.status, 'paused');
    assert.equal(paused.tasks.length, 1);
    await post('/command', { action: 'resume' }, 200);
    const result = await until(read, run => run.status === 'completed');
    assert.equal(result.tasks.length, 7);
    assert.equal(result.tasks[1].kind, 'compose');
    assert.equal(result.tasks[2].prompt, result.tasks[1].reply);
  } finally {
    if (started && ['running', 'paused'].includes(store.getRun(project.id, started.id)?.status)) {
      await post('/command', { action: 'stop' }, 200);
    }
    await service.close();
  }
});

test('确认未送达的任务使用同一个标识重试，已接收和未知状态拒绝重试', async t => {
  let first = true;
  const retry = fixture(t, {}, (envelope, options, send) => {
    if (envelope.kind === 'dispatch' && first) {
      first = false;
      throw Object.assign(new Error('发送前暂时不可用'), { delivery: 'not-sent' });
    }
    return send();
  });
  retry.runtime.start(retry.project, 'codex');
  const failed = await until(() => retry.runtime.get(retry.project.id), run => run.status === 'failed');
  assert.equal(failed.retryable, true);
  retry.runtime.command(retry.project.id, 'retry');
  const result = await until(() => retry.runtime.get(retry.project.id), run => run.status === 'completed');
  const retried = result.tasks.find(task => task.id === failed.activeTaskId);
  const copies = retry.requests.filter(request => request.kind === 'dispatch');
  assert.equal(copies.length, 2);
  assert.deepEqual(copies[0], copies[1]);
  assert.equal(retried.attempts, 2);
  assert.deepEqual(result.events.filter(event => event.taskId === retried.id).map(event => event.type),
    ['dispatch', 'failed', 'retry', 'receive', 'processing', 'reply']);

  for (const acknowledged of [true, false]) {
    const unsafe = fixture(t, {}, (_envelope, options) => {
      if (acknowledged) {
        options.onReceived();
        throw Object.assign(new Error('已接收后出错'), { delivery: 'not-sent' });
      }
      throw new Error('送达情况不明');
    });
    unsafe.runtime.start(unsafe.project, 'codex');
    const unsafeRun = await until(() => unsafe.runtime.get(unsafe.project.id), run => run.status === 'failed');
    assert.equal(unsafeRun.retryable, false);
    assert.throws(() => unsafe.runtime.command(unsafe.project.id, 'retry'), /无法执行/);
  }
});

function parallelFixture(t, dispatch, maxRounds = 18) {
  const { store,project } = fixture(t,{ mode:'real',maxRounds });
  const [origin,left] = ['codex','antigravity'].map(id=>project.nodes.find(node=>node.id===id));
  const right = { ...left,id:'second-leaf',title:'另一个反重力会话' };
  const configured = store.save({ ...project,workflowPrompt:'比较两个会话的交付结果。',nodes:[origin,left,right],edges:[
    { id:'left',from:origin.id,to:left.id },
    { id:'right',from:origin.id,to:right.id },
  ] });
  const requests = [];
  const receivers = new Set();
  const adapter = { async deliver(envelope,options) {
    assert.ok(!receivers.has(envelope.to.id),'同一个会话不能同时收到两轮请求。');
    receivers.add(envelope.to.id);
    requests.push(envelope);
    try {
      return envelope.kind==='dispatch' ? await dispatch(envelope,options) : { text:'测试结果 · '+envelope.kind };
    } finally {
      receivers.delete(envelope.to.id);
    }
  } };
  const runtime = createRuntime({ store,adapters:{ codex:adapter,antigravity:adapter } });
  t.after(()=>runtime.close());
  return { runtime,configured,requests,left:left.id,right:right.id,read:()=>runtime.get(project.id) };
}

test('并行分支等待已送达回执后，只按原编号重试确认未送达的一轮', async t => {
  const first = Promise.withResolvers();
  const other = Promise.withResolvers();
  const seen = new Map();
  const f = parallelFixture(t,(envelope,options)=>{
    const attempts=(seen.get(envelope.to.id)||0)+1;
    seen.set(envelope.to.id,attempts);
    if (envelope.to.id===f.left && attempts===1) return first.promise;
    options.onReceived();
    options.onProcessing();
    return envelope.to.id===f.right ? other.promise : { text:'重试后完成' };
  });
  f.runtime.start(f.configured);
  const parallel = await until(f.read,run=>run.activeTaskIds.length===2 &&
    run.activeTaskIds.every(id=>run.tasks.find(task=>task.id===id).kind==='dispatch'));
  const stoppedBeforeSending = parallel.tasks.find(task=>task.kind==='dispatch' && task.to.id===f.left);
  const delivered = parallel.tasks.find(task=>task.kind==='dispatch' && task.to.id===f.right);
  first.reject(Object.assign(new Error('测试明确未送达'),{ delivery:'not-sent' }));
  const draining = await until(f.read,run=>run.retryTaskIds.length===1);
  assert.equal(draining.status,'running');
  assert.equal(draining.retryable,false);
  assert.deepEqual(draining.activeTaskIds,[delivered.id]);
  assert.throws(()=>f.runtime.command(f.configured.id,'retry'),/无法执行/u);
  other.resolve({ text:'已送达分支的答复' });
  const parked = await until(f.read,run=>run.retryable);
  assert.deepEqual(parked.retryTaskIds,[stoppedBeforeSending.id]);
  assert.deepEqual(parked.activeTaskIds,[]);
  assert.equal(parked.activeTaskId,stoppedBeforeSending.id);
  assert.equal(parked.tasks.find(task=>task.id===delivered.id).reply,'已送达分支的答复');
  assert.ok(!f.requests.some(request=>request.kind==='return'));

  f.runtime.command(f.configured.id,'retry');
  const completed = await until(f.read,run=>run.status==='completed');
  const originalAndRetry = f.requests.filter(request=>request.id===stoppedBeforeSending.id);
  assert.equal(originalAndRetry.length,2);
  assert.deepEqual(originalAndRetry[0],originalAndRetry[1]);
  assert.equal(f.requests.filter(request=>request.id===delivered.id).length,1);
  assert.equal(completed.tasks.find(task=>task.id===stoppedBeforeSending.id).attempts,2);
  assert.deepEqual(completed.retryTaskIds,[]);
});

test('一次停止撤销两条实际派发，全局轮次限制也不会多发', async t => {
  for (const limit of [18,3]) {
    const signals = [];
    const f = parallelFixture(t,(_envelope,options)=>{
      signals.push(options.signal);
      return new Promise(resolve=>options.signal.addEventListener('abort',()=>resolve({ text:'迟到回执' }),{ once:true }));
    },limit);
    f.runtime.start(f.configured);
    if (limit===18) {
      await until(f.read,run=>run.activeTaskIds.length===2 &&
        run.activeTaskIds.every(id=>run.tasks.find(task=>task.id===id).kind==='dispatch'));
      f.runtime.command(f.configured.id,'stop');
    }
    const finished = await until(f.read,run=>run.status===(limit===18?'stopped':'failed'));
    assert.deepEqual(finished.activeTaskIds,[]);
    assert.equal(signals.length,limit===18?2:1);
    assert.ok(signals.every(signal=>signal.aborted));
    assert.equal(finished.tasks.length,limit===18?5:limit);
    assert.deepEqual(finished.tasks.map(task=>task.round),Array.from({ length:finished.tasks.length },(_,index)=>index+1));
    assert.equal(f.requests.length,finished.tasks.length);
    assert.ok(finished.tasks.filter(task=>task.kind==='dispatch').every(task=>task.reply===null));
  }
});

test('真实桥同时向不同的 Codex 与反重力会话开放各自的提示词', async t => {
  const { store,project } = fixture(t,{ mode:'real',maxRounds:18 });
  const origin = project.nodes.find(node=>node.id==='codex');
  const antigravity = project.nodes.find(node=>node.id==='antigravity');
  const anotherCodex = { ...origin,id:'second-codex',title:'下游 Codex' };
  const configured = store.save({ ...project,workflowPrompt:'分别验证两个接收方的派发。',nodes:[origin,antigravity,anotherCodex],edges:[
    { id:'ag',from:origin.id,to:antigravity.id },
    { id:'codex',from:origin.id,to:anotherCodex.id },
  ] });
  const notices = new Map();
  const sourceConversation = randomUUID();
  let source;
  const exact = id => '  仅供 ' + id + ' 的独立正文\r\n保留格式  ';
  const bridge = createPluginBridge({ async wakeCodex(conversationId,deliveryId) {
    const turn = { conversationId,deliveryId,turnId:randomUUID() };
    if (conversationId !== sourceConversation) {
      notices.set(deliveryId,turn);
      return;
    }
    const task = claim(source.auth,turn);
    reply(source.auth,turn,task.kind==='compose' ? exact(task.context.downstream.id) : '上游已处理。');
  } });
  function pair(node,conversationId = randomUUID()) {
    const { token,wakeToken } = bridge.pair({ projectId:project.id,nodeId:node.id,provider:node.provider,conversationId,guardRequired:true });
    const auth = 'Bearer ' + token;
    bridge.register(auth,{ conversationId });
    return { auth,wakeAuth:'Bearer ' + wakeToken,conversationId };
  }
  function claim(auth,turn) {
    bridge.guardTurn(auth,turn);
    const proof = bridge.authorizeTool(auth,{ ...turn,tool:'canvas_claim',arguments:{ deliveryId:turn.deliveryId } });
    return bridge.claim(auth,{ ...turn,...proof });
  }
  function reply(auth,turn,text) {
    const proof = bridge.authorizeTool(auth,{ ...turn,tool:'canvas_complete',arguments:{ deliveryId:turn.deliveryId,text } });
    return bridge.complete(auth,{ ...turn,...proof,text });
  }
  source = pair(origin,sourceConversation);
  const left = pair(antigravity);
  const right = pair(anotherCodex);
  const worker = { conversationId:left.conversationId,consumerId:randomUUID(),protocol:2 };
  assert.equal(bridge.pollWake(left.wakeAuth,worker),null);
  const runtime = createRuntime({ store, adapters:{
    codex:bridge.transport('codex'),antigravity:bridge.transport('antigravity'),
  } });
  t.after(()=>runtime.close());
  runtime.start(configured);
  const run = await until(()=>runtime.get(project.id),value=>value.activeTaskIds.length===2 && notices.size===1);
  const offer = bridge.pollWake(left.wakeAuth,worker);
  bridge.startWake(left.wakeAuth,{ ...offer,consumerId:worker.consumerId });
  const agTurn = { deliveryId:offer.deliveryId,conversationId:left.conversationId,turnId:offer.deliveryId };
  const codexTurn = [...notices.values()][0];
  assert.equal(codexTurn.conversationId,right.conversationId);
  assert.deepEqual([...run.activeTaskIds].sort(),[agTurn.deliveryId,codexTurn.deliveryId].sort());
  assert.equal(claim(right.auth,codexTurn).prompt,exact(anotherCodex.id));
  assert.equal(claim(left.auth,agTurn).prompt,exact(antigravity.id));
  assert.deepEqual(reply(left.auth,agTurn,'反重力结果'),{ accepted:true });
  assert.deepEqual(reply(right.auth,codexTurn,'下游 Codex 结果'),{ accepted:true });
  const completed = await until(()=>runtime.get(project.id),value=>value.status==='completed');
  assert.equal(completed.tasks.find(task=>task.id===agTurn.deliveryId).reply,'反重力结果');
  assert.equal(completed.tasks.find(task=>task.id===codexTurn.deliveryId).reply,'下游 Codex 结果');
  assert.equal(completed.events.filter(event=>event.type==='reply' &&
    [agTurn.deliveryId,codexTurn.deliveryId].includes(event.taskId)).length,2);
});

test('真实 Sidecar 确认单独落盘，重试清除旧证据，迟到的确认不覆盖领取进度', async t => {
  const { directory, store, project } = fixture(t, {
    mode:'real',inputNodeId:'antigravity',workflowPrompt:'检查本轮唤醒回执。',
  });
  const attempts = [];
  const antigravity = {
    deliver(envelope, options) {
      const response = Promise.withResolvers();
      attempts.push({ envelope, options, response });
      return response.promise;
    },
  };
  const runtime = createRuntime({ store, adapters:{ antigravity } });
  const started = runtime.start(project, 'antigravity');
  const read = () => store.getRun(project.id, started.id);
  const firstAt = '2026-12-02T00:00:01.000Z';
  const secondAt = '2026-12-02T00:00:02.000Z';
  const guardAt = '2026-12-02T00:00:03.000Z';
  const receivedAt = '2026-12-02T00:00:04.000Z';
  await until(read, run => run.tasks[0]?.status === 'dispatched');
  const first = attempts[0];
  first.options.onWakeConfirmed('非法时间');
  assert.equal(read().tasks[0].wakeConfirmedAt, undefined);
  first.options.onWakeConfirmed(firstAt);
  first.options.onWakeConfirmed(secondAt);
  const confirmed = read();
  assert.equal(confirmed.tasks[0].wakeConfirmedAt, firstAt);
  assert.equal(confirmed.tasks[0].status, 'dispatched');
  assert.equal(confirmed.events.filter(event => event.type === 'wake-confirmed').length, 1);
  assert.deepEqual(confirmed.events.at(-1).actor, confirmed.tasks[0].to);
  assert.match(confirmed.events.at(-1).text, /等待宿主唤醒结果/u);
  first.response.reject(Object.assign(new Error('确认后未能启动宿主命令'), { delivery:'not-sent' }));
  await until(read, run => run.status === 'failed' && run.retryable);
  assert.equal(read().tasks[0].wakeConfirmedAt, firstAt);

  runtime.command(project.id, 'retry');
  await until(read, run => run.tasks[0].attempts === 2);
  const second = attempts[1];
  assert.equal(first.envelope.id, second.envelope.id);
  first.options.onWakeConfirmed(firstAt);
  assert.equal(read().tasks[0].wakeConfirmedAt, undefined);
  second.options.onGuard(guardAt);
  second.options.onReceived(receivedAt);
  second.options.onWakeConfirmed(secondAt);
  const received = read();
  assert.equal(received.tasks[0].wakeConfirmedAt, secondAt);
  assert.equal(received.tasks[0].guardCheckedAt, guardAt);
  assert.equal(received.tasks[0].receivedAt, receivedAt);
  assert.equal(received.tasks[0].status, 'received');
  assert.equal(received.events.at(-1).type, 'receive');
  assert.equal(received.events.filter(event => event.type === 'wake-confirmed').length, 1);

  runtime.command(project.id, 'stop');
  second.options.onWakeConfirmed(receivedAt);
  const reopened = createRuntime({ store:createStore(directory) }).get(project.id);
  assert.equal(reopened.status, 'stopped');
  assert.equal(reopened.tasks[0].wakeConfirmedAt, secondAt);
  assert.equal(reopened.events.at(-1).type, 'stopped');
});

test('已确认派发但宿主唤醒结果未知时，运行超时归入宿主命令阶段', async t => {
  const { store, project } = fixture(t, {
    mode:'real',timeoutSeconds:1,inputNodeId:'antigravity',workflowPrompt:'等待本机宿主唤醒。',
  });
  const antigravity = {
    deliver(_envelope, options) {
      options.onWakeConfirmed('2026-12-02T00:00:01.000Z');
      return new Promise(() => {});
    },
  };
  const runtime = createRuntime({ store, adapters:{ antigravity } });
  runtime.start(project, 'antigravity');
  const failed = await until(() => runtime.get(project.id), run => run.status === 'failed');
  assert.equal(failed.tasks[0].timeoutStage, 'command');
  assert.equal(failed.tasks[0].wakeOutcome, undefined);
  assert.equal(failed.retryable, false);
});

test('到达轮次和时间上限后终止流程', async t => {
  const limited = fixture(t, { maxRounds: 2 });
  limited.runtime.start(limited.project, 'codex');
  const atLimit = await until(() => limited.runtime.get(limited.project.id), run => run.status === 'failed');
  assert.equal(atLimit.tasks.length, 2);
  assert.match(atLimit.error, /轮次上限/);

  const timed = fixture(t, { timeoutSeconds: 1 }, () => new Promise(() => {}));
  timed.runtime.start(timed.project, 'codex');
  const timedOut = await until(() => timed.runtime.get(timed.project.id), run => run.status === 'failed');
  assert.match(timedOut.error, /超时/);
  assert.equal(timedOut.tasks[0].status, 'failed');
  assert.equal(timedOut.retryable, false);
});

test('关闭后重开保留历史并标记未完成运行中断', t => {
  const { directory, store, project } = fixture(t);
  store.saveRun({
    id: 'historical-active',
    projectId: project.id,
    startedAt: '2026-12-02T00:00:00.000Z',
    status: 'paused',
    retryable: false,
    activeTaskId: 'sample-task',
    tasks: [{ id: 'sample-task', status: 'received', to: { id: 'codex', title: 'Codex', provider: 'codex' } }],
    events: [],
  });
  const reopened = createRuntime({ store: createStore(directory) });
  const run = reopened.get(project.id);
  assert.equal(run.status, 'failed');
  assert.equal(run.retryable, false);
  assert.equal(run.tasks[0].status, 'failed');
  assert.match(run.events.at(-1).text, /中断/);
});

test('正常关闭中断所有活动运行，撤销待重试记录并保留已完成的历史', async t => {
  const { store, directory } = fixture(t);
  const project = name => store.create(wireWorkflow({
    name,mode:'real',timeoutSeconds:60,workflowPrompt:'检查待关闭的运行。',nodes:[
      { id:'codex',type:'session',provider:'codex',title:'Codex',text:'仅讨论',x:80,y:80 },
    ],edges:[],
  },'codex'));
  const active = project('正在运行');
  const paused = project('已经暂停');
  const retryable = project('等待重试');
  const completed = project('已经完成');
  const pending = new Map();
  const codex = {
    deliver(envelope,options) {
      if (envelope.projectId === completed.id) return {text:'历史完成答复'};
      if (envelope.projectId === retryable.id) throw Object.assign(new Error('明确未送达'),{delivery:'not-sent'});
      const response = Promise.withResolvers();
      pending.set(envelope.projectId,{options,response});
      return response.promise;
    },
  };
  const runtime = createRuntime({ store,adapters:{codex}});
  t.after(() => runtime.close());
  for (const item of [active,paused,retryable,completed]) runtime.start(item,'codex');
  runtime.command(paused.id,'pause');
  const retry = await until(() => runtime.get(retryable.id), run => run.retryable);
  const finished = await until(() => runtime.get(completed.id), run => run.status === 'completed');
  runtime.close();
  assert.throws(() => runtime.start(active,'codex'),{status:409});
  assert.throws(() => runtime.command(paused.id,'resume'),{status:409});
  for (const {options,response} of pending.values()) {
    assert.equal(options.signal.aborted,true);
    options.onWake('accepted');
    options.onReceived();
    response.resolve({text:'迟到的答复'});
  }
  runtime.close();
  await new Promise(resolve => setImmediate(resolve));

  const history = createRuntime({store:createStore(directory)});
  for (const item of [active,paused]) {
    const run = history.get(item.id);
    assert.equal(run.status,'failed');
    assert.equal(run.error,'应用已关闭，原运行中断。');
    assert.equal(run.tasks[0].reply,null);
    assert.ok(!run.tasks[0].wakeOutcome);
    assert.equal(run.events.filter(event => event.type === 'failed').length,1);
  }
  const discarded = history.get(retryable.id);
  assert.equal(discarded.status,'failed');
  assert.equal(discarded.retryable,false);
  assert.equal(discarded.error,retry.error);
  assert.deepEqual(discarded.events,retry.events);
  assert.deepEqual(history.get(completed.id),finished);
});

test('真实会话缺少真实传输时明确失败', async t => {
  const { store, project } = fixture(t, { mode: 'real' });
  const actual = createRuntime({ store });
  actual.start(project, 'codex');
  const run = await until(() => actual.get(project.id), entry => entry.status === 'failed');
  assert.equal(run.mode, 'real');
  assert.match(run.error, /未绑定/);
  assert.equal(run.events.some(event => event.type === 'receive'), false);
});

const workflowSession = (id, title = id) => ({ id, title, type: 'session', provider: 'codex', x: 0, y: 0 });

test('单次输入由上一会话选择条件分支，普通出边继续执行且不发布工作流成品', async t => {
  const { project, requests, runtime } = fixture(t, {
    workflowMode: 'single', workflowPrompt: '  核对格式并分流  ', maxRounds: 20, inputNodeId:'start',
    nodes: ['start', 'accept', 'reject', 'archive'].map(id => workflowSession(id)),
    edges: [
      { id: 'passes', from: 'start', to: 'accept', condition: '格式符合要求' },
      { id: 'fails', from: 'start', to: 'reject', condition: '缺字段' },
      { id: 'keep', from: 'start', to: 'archive' },
    ],
  }, (envelope, _options, send) => envelope.kind === 'route' ? { text: '{"edgeId":"passes"}' } : send());
  runtime.start(project, 'start');
  const run = await until(() => runtime.get(project.id), value => value.status === 'completed');
  assert.equal(run.workflowMode, 'single');
  assert.equal(run.summary, null);
  assert.equal(requests[0].prompt, '  核对格式并分流  ');
  const decision = requests.find(entry => entry.kind === 'route');
  assert.equal(decision.to.id, 'start');
  assert.match(decision.prompt, /格式符合要求/);
  assert.match(decision.prompt, /缺字段/);
  assert.deepEqual(run.tasks.filter(task => task.kind === 'dispatch').map(({ to, edgeId }) => [to.id,edgeId]).sort(),
    [['accept','passes'], ['archive','keep']]);
  assert.equal(run.events.filter(entry => entry.type === 'route-selected').length,1);
});

test('总控批阅下游分支与成果，按指定连线修订后才放出完整成品', async t => {
  const controller = workflowSession('controller', '总控');
  const worker = workflowSession('worker', '同伴');
  const required = workflowSession('required', '细则');
  const alternative = workflowSession('alternative', '备选');
  const prompt = { id:'rules', type:'prompt', title:'附加提示', text:'保留分项格式', x:0, y:0 };
  const rawPrompt = { ...prompt, id:'terminology', title:'术语说明', text:'  保留术语原文。\n' };
  const product = '  验收成品\r\n第二行保留原样。  ';
  let reviews = 0;
  const { project, requests, runtime } = fixture(t, {
    workflowMode: 'goal', controllerId: controller.id, goal: '完成格式校验说明',
    goalCriteria: '每一项说明必须给出一个例子', workflowPrompt: '需要中文版', maxRounds: 25,
    nodes: [worker, controller, required, alternative, prompt, rawPrompt],
    edges: [
      { id:'ctrl-to-worker', from:controller.id, to:worker.id, kind:'control-out' },
      { id:'worker-to-ctrl', from:worker.id, to:controller.id, kind:'control-in' },
      { id:'prompt-to-ctrl', from:prompt.id, to:controller.id, kind:'control-in' },
      { id:'terminology-to-ctrl', from:rawPrompt.id, to:controller.id },
      { id:'path-required', from:worker.id, to:required.id, condition:'需要补全细则' },
      { id:'path-alternate', from:worker.id, to:alternative.id, condition:'需要备选' },
    ],
  }, (envelope, _options, send) => {
    if (envelope.kind === 'route') return { text: '{"edgeId":"path-required"}' };
    if (envelope.kind === 'dispatch') return { text: envelope.to.id === worker.id ? '已有条目，缺少例子。' : '例子素材已收集。' };
    if (envelope.kind === 'review') {
      reviews += 1;
      if (reviews === 1) return { text: '{"decision":"revise","assignments":[{"nodeId":"worker","prompt":"为每一项补一个例子。"}]}' };
      return { text: JSON.stringify({ decision:'complete', output:product }) };
    }
    if (envelope.kind === 'revision') return { text:'已按各项补充例子。' };
    return send();
  });
  assert.throws(() => runtime.start(project, worker.id), /发起会话须与工作流输入端口所连的会话一致/u);
  const kickoff = runtime.start(project);
  assert.equal(kickoff.originId, controller.id);
  assert.equal(kickoff.summary, null);
  const run = await until(() => runtime.get(project.id), value => value.status === 'completed');
  assert.equal(run.workflowMode, 'goal');
  assert.equal(run.summary, product);
  assert.equal(reviews, 2);
  assert.ok(requests.filter(entry => entry.kind === 'route').every(entry => entry.to.id === controller.id));
  assert.equal(requests.some(entry => entry.to.id === alternative.id || entry.to.id === prompt.id),false);
  assert.match(requests[0].prompt, /完成格式校验说明/);
  assert.match(requests[0].prompt, /每一项说明必须给出一个例子/);
  assert.ok(requests.every(entry => !entry.prompt.includes(project.workflowPrompt) && !Object.hasOwn(entry.context, 'workflowPrompt')));
  assert.match(requests[0].prompt, /保留分项格式/);
  assert.equal(requests[1].kind, 'prompt');
  assert.equal(requests[1].from.id, rawPrompt.id);
  assert.equal(requests[1].prompt, rawPrompt.text);
  const revised = run.tasks.find(task => task.kind === 'revision');
  assert.equal(revised.from.id, controller.id);
  assert.equal(revised.to.id, worker.id);
  assert.equal(revised.edgeId, 'ctrl-to-worker');
  assert.equal(revised.prompt, '为每一项补一个例子。');
  assert.ok(run.tasks.some(task => task.kind === 'return' && task.edgeId === 'worker-to-ctrl'));
  assert.match(requests.at(-1).prompt, /已按各项补充例子/);
});

test('条件回环消耗正常轮次，不会越过既有上限', async t => {
  const { project, runtime } = fixture(t, {
    workflowMode: 'single', workflowPrompt: '继续检查', maxRounds: 11, inputNodeId:'first',
    nodes: ['first','second'].map(id => workflowSession(id)),
    edges: [
      { id:'forward', from:'first', to:'second' },
      { id:'loop', from:'second', to:'first', condition:'仍待补充' },
    ],
  }, (envelope, _options, send) => {
    if (envelope.kind === 'route') return { text: '{"edgeId":"loop"}' };
    if (envelope.kind === 'dispatch') return { text:'仍待补充。' };
    return send();
  });
  runtime.start(project);
  const run = await until(() => runtime.get(project.id), value => value.status === 'failed');
  assert.equal(run.originId,'first');
  assert.equal(run.tasks.length,project.maxRounds);
  assert.match(run.error,/轮次上限/);
  assert.ok(run.tasks.filter(task => task.kind === 'dispatch' && task.edgeId === 'loop').length > 1);
  assert.equal(run.summary,null);
});

test('分支决定不能派发给候选之外的会话', async t => {
  const { project, runtime } = fixture(t, {
    workflowMode: 'single', inputNodeId:'first', workflowPrompt:'将以下内容交由符合条件的会话处理。',
    nodes: ['first','worker','unlinked'].map(id => workflowSession(id)),
    edges: [{ id:'allowed', from:'first', to:'worker', condition:'满足条件' }],
  }, (envelope, _options, send) => envelope.kind === 'route' ? { text:'{"edgeId":"unlinked"}' } : send());
  runtime.start(project);
  const run = await until(() => runtime.get(project.id), value => value.status === 'failed');
  assert.match(run.error,/分支判定无效/);
  assert.equal(run.tasks.some(task => task.kind === 'dispatch'),false);
});

test('未连接的端口和不可达的输出在派发前拦截，条件跳过输出后不会向它发送汇总', async t => {
  const { project, runtime, requests } = fixture(t, {
    inputNodeId:'start',outputNodeId:'expected',workflowPrompt:'先核对条件',
    nodes:['start','expected','orphan'].map(id => workflowSession(id)),
    edges:[{ id:'optional',from:'start',to:'expected',condition:'满足额外条件' }],
  }, (envelope, _options, send) => envelope.kind === 'route' ? { text:'{"edgeId":null}' } : send());
  assert.throws(() => runtime.start({ ...project,workflowConnections:undefined }),/连接工作流输入和输出/u);
  assert.throws(() => runtime.start(wireWorkflow(project,'start','orphan')),/输入无法到达.*orphan/u);
  assert.equal(requests.length,0);
  const started = runtime.start(project);
  assert.equal(started.outputId,'expected');
  const failed = await until(() => runtime.get(project.id), run => run.status === 'failed');
  assert.match(failed.error,/未到达输出节点.*expected/u);
  assert.deepEqual(failed.tasks.map(task => task.kind),['brief','route']);
});

test('连线分支只替代自己的主线，无匹配时走原线，空端口忽略', async t => {
  const port = randomUUID();
  const unused = randomUUID();
  const nodes = ['manager','source','primary','alternate','independent'].map(id => workflowSession(id));
  const edges = [
    { id:'manager-source', from:'manager', to:'source' },
    { id:'main', from:'source', to:'primary', branchPorts:[port,unused] },
    { id:'side', from:'source', to:'alternate', branchOf:'main', branchPortId:port, condition:'发现异常' },
    { id:'independent', from:'source', to:'independent' },
  ];
  let choice = 'side';
  const { project, requests, runtime } = fixture(t, {
    nodes, edges, maxRounds:25, inputNodeId:'source', workflowPrompt:'核对材料和分支条件。',
  }, (envelope, _options, send) => {
    if (envelope.kind === 'route') return { text:JSON.stringify({edgeId:choice}) };
    if (envelope.kind === 'dispatch') return { text:'已完成分工。' };
    return send();
  });
  const run = () => runtime.get(project.id);
  const dispatchedTo = value => value.tasks.filter(task => task.kind === 'dispatch').map(task => [task.to.id,task.edgeId]);
  assert.throws(() => runtime.start({ ...project, edges:project.edges.map(edge =>
    edge.id === 'side' ? {...edge,condition:undefined} : edge) },'source'),/设置.*分支条件/u);
  assert.equal(requests.length,0);
  runtime.start(project,'source');
  const matched = await until(run, value => value.status === 'completed');
  assert.deepEqual(dispatchedTo(matched), [['alternate','side'],['independent','independent']]);
  assert.equal(matched.tasks.find(task => task.kind === 'route').to.id,'source');
  choice = null;
  runtime.start(wireWorkflow({
    ...project, workflowMode:'goal', controllerId:'manager', goal:'核对材料', goalCriteria:'确认每项均有说明',
  },'manager'));
  const unmatched = await until(run, value => value.status === 'completed');
  assert.deepEqual(dispatchedTo(unmatched), [['source','manager-source'],['primary','main'],['independent','independent']]);
  assert.equal(unmatched.tasks.find(task => task.kind === 'route').to.id,'manager');
});

test('使用同一宿主会话的多个节点按各自分工串行派发', async t => {
  const registration = 'registered';
  const first = { ...workflowSession('first'), sessionId:registration, text:'先起草' };
  const second = { ...workflowSession('second'), sessionId:registration, text:'后核对' };
  const { project, requests, runtime } = fixture(t, {
    nodes:[workflowSession('lead'),first,second],inputNodeId:'lead',workflowPrompt:'按分工安排起草和核对。',
    edges:[{id:'first-task',from:'lead',to:first.id},{id:'second-task',from:'lead',to:second.id}],maxRounds:18,
  }, (envelope, _options, send) => envelope.kind === 'dispatch' ? {text:'完成 ' + envelope.to.id} : send());
  runtime.start(project);
  await until(() => runtime.get(project.id), value => value.status === 'completed');
  assert.deepEqual(requests.filter(task => task.kind === 'dispatch').map(task => [task.to.id,task.to.sessionId]),
    [[first.id,registration],[second.id,registration]]);
  const firstReturn = requests.findIndex(task => task.kind === 'return' && task.from.id === first.id);
  const secondCompose = requests.findIndex(task => task.kind === 'compose' && task.context.downstream.id === second.id);
  assert.ok(firstReturn >= 0 && secondCompose > firstReturn);
  assert.equal(requests[secondCompose].context.downstream.role,second.text);
});

test('目标模式拒绝不完整的完成标准，总控打回时不发布成品', async t => {
  const { project, runtime } = fixture(t, {
    workflowMode: 'goal', controllerId: 'manager', goal: '明确交付范围', goalCriteria: '每项范围可核对',
    nodes: [workflowSession('manager')], edges: [],
  }, (envelope, _options, send) => envelope.kind === 'review'
    ? { text:'{"decision":"reject","feedback":"请补充目标用户。"}' } : send());
  assert.throws(() => runtime.start({ ...project, goalCriteria:'' }), /完成标准/);
  runtime.start(project);
  const run = await until(() => runtime.get(project.id), value => value.status === 'failed');
  assert.match(run.error,/总控退回.*补充目标用户/);
  assert.equal(run.summary,null);
});

test('间接下游连入总控后既交还给上游，也沿指定输入线提交总控', async t => {
  const { project, requests, runtime } = fixture(t, {
    workflowMode: 'goal', controllerId: 'manager', goal: '确定目录结构', goalCriteria: '确认至少一个可用目录',
    workflowPrompt: '只交付目录',
    nodes: ['manager', 'coordinator', 'reviewer'].map(id => workflowSession(id)),
    edges: [
      { id:'manage', from:'manager', to:'coordinator' },
      { id:'delegate', from:'coordinator', to:'reviewer' },
      { id:'receive-review', from:'reviewer', to:'manager', kind:'control-in' },
    ],
  }, (envelope, _options, send) => envelope.kind === 'dispatch'
    ? { text: envelope.to.id === 'reviewer' ? '最终子目录建议' : '初步层级确认' } : send());
  runtime.start(project);
  const run = await until(() => runtime.get(project.id), value => value.status === 'completed');
  assert.ok(run.tasks.some(task => task.kind === 'return' && task.from.id === 'reviewer'
    && task.to.id === 'manager' && task.edgeId === 'receive-review'));
  assert.ok(run.tasks.some(task => task.kind === 'return' && task.from.id === 'reviewer' && task.to.id === 'coordinator'));
  assert.match(requests.find(item => item.kind === 'review').prompt, /最终子目录建议/u);
  assert.equal(run.summary, '隔离验收：成品已符合完成标准。\n交付正文保留两行。');
});

test('单次模式可在模型处理中立即接收引导，默认跟随当前会话并串行安全派发', async t => {
  const workerBusy = Promise.withResolvers();
  const releaseWorker = Promise.withResolvers();
  t.after(() => releaseWorker.resolve());
  const { project, runtime, store, requests } = fixture(t, {
    maxRounds:20, outputNodeId:'antigravity',
    nodes:[...scriptedCanvas().nodes, workflowSession('unlinked')],
  }, async (envelope, options, send) => {
    if (envelope.kind === 'dispatch') {
      options.onProcessing();
      workerBusy.resolve();
      await releaseWorker.promise;
      return { text:'下游原有分工结果' };
    }
    if (envelope.kind === 'guidance') return { text:envelope.to.title + '按引导调整后回传' };
    return send();
  });
  const started = runtime.start(project);
  t.after(() => runtime.close());
  await workerBusy.promise;
  const guidance = { text:'  优先保留列表结构\n控制改动范围  ', requestId:'guidance-worker' };
  const current = () => runtime.get(project.id);
  assert.deepEqual(current().guidanceTargets.map(target => target.id),['codex','antigravity']);
  assert.equal(current().guidanceDefaultTargetId,'antigravity');
  assert.throws(() => runtime.addGuidance(project.id, started.id, { ...guidance, targetId:'unlinked' }), /参与范围/u);
  const saved = runtime.addGuidance(project.id, started.id, guidance);
  assert.equal(saved.guidance[0].status,'queued');
  assert.equal(saved.guidance[0].to.id,'antigravity');
  assert.equal(saved.guidance[0].text,guidance.text);
  assert.deepEqual(store.getRun(project.id, started.id).guidance,saved.guidance);
  assert.equal(runtime.addGuidance(project.id,started.id,guidance).guidance.length,1);
  assert.throws(() => runtime.addGuidance(project.id,started.id,{...guidance,text:'不同内容'}), /已用于/u);

  runtime.addGuidance(project.id,started.id,{text:'记录调整依据',requestId:'guidance-codex',targetId:'codex'});
  const concurrent = await until(current, run => run.guidance[1]?.status === 'applied');
  assert.equal(concurrent.status,'running');
  assert.equal(concurrent.tasks.find(task => task.kind === 'dispatch').status,'processing');
  assert.equal(concurrent.guidance[0].status,'queued');
  assert.equal(concurrent.guidance[1].to.id,'codex');
  releaseWorker.resolve();

  const complete = await until(current, run => run.status === 'completed');
  const [worker, lead] = complete.guidance;
  assert.equal(worker.status,'applied');
  assert.ok(worker.receivedAt);
  assert.ok(worker.appliedAt);
  assert.equal(lead.status,'applied');
  const task = complete.tasks.find(entry => entry.id === worker.taskId);
  assert.equal(task.guidanceId,guidance.requestId);
  assert.ok(task.prompt.includes(guidance.text));
  assert.ok(task.prompt.includes('项目文件只读'));
  assert.equal(requests.filter(entry => entry.guidanceId === guidance.requestId).length,1);
  const summary = complete.tasks.findLast(entry => entry.kind === 'summary');
  assert.match(summary.prompt,/反重力按引导调整后回传/u);
  assert.ok(summary.prompt.includes(guidance.text));
  assert.equal(runtime.addGuidance(project.id, started.id, guidance).guidance.length,2);
  assert.throws(() => runtime.addGuidance(project.id, started.id, { ...guidance, requestId:'too-late' }), /已结束/u);
});

test('目标模式启动引导单独保存，正在验收时追加引导会使总控重新验收', async t => {
  const firstReview = Promise.withResolvers();
  const releaseReview = Promise.withResolvers();
  t.after(() => releaseReview.resolve());
  let reviews = 0;
  const goalGuidance = '  优先给出最小实现\n保留验收边界  ';
  const { project, runtime, store, requests } = fixture(t, {
    workflowMode:'goal', controllerId:'manager', goal:'形成可核对目录',
    goalCriteria:'条目具有简短说明', workflowPrompt:'仅用于单次模式', goalGuidance,
    nodes:[workflowSession('manager')], edges:[], maxRounds:10,
  }, async (envelope, options, send) => {
    if (envelope.kind !== 'review') return send();
    if (++reviews > 1) return { text:'{"decision":"complete","output":"重新验收后的成品"}' };
    options.onProcessing();
    firstReview.resolve();
    await releaseReview.promise;
    return { text:'{"decision":"complete","output":"先前验收成品"}' };
  });
  t.after(() => runtime.close());
  assert.equal(store.get(project.id).goalGuidance,goalGuidance);
  const started = runtime.start(project);
  await firstReview.promise;
  assert.ok(requests[0].prompt.includes(goalGuidance));
  assert.ok(!requests[0].prompt.includes('仅用于单次模式'));
  const text = '将复现步骤纳入验收';
  const accepted = runtime.addGuidance(project.id, started.id, { text,requestId:'guidance-during-review' });
  assert.equal(accepted.guidanceDefaultTargetId,'manager');
  assert.equal(accepted.guidance[0].to.id,'manager');
  assert.equal(accepted.guidance[0].status,'queued');
  releaseReview.resolve();
  const run = await until(() => runtime.get(project.id), current => current.status === 'completed');
  assert.equal(run.summary,'重新验收后的成品');
  assert.equal(reviews,2);
  const review = requests.findLast(task => task.kind === 'review');
  assert.match(review.prompt,/已处理用户追加引导/u);
  assert.ok(review.prompt.includes(text));
  assert.deepEqual(run.tasks.map(task => task.kind),['brief','review','guidance','review']);
});

test('HTTP 运行引导接受暂停中的输入，停止会撤销且保留记录', async t => {
  const { directory, store, project } = fixture(t,{ maxRounds:12 });
  const desktopToken = 'fixture-desktop-guidance';
  const service = await startServer({
    port:0, dataDirectory:directory, desktopToken,
    createIntegration: () => ({
      transports:createScriptedAdapters({delayMs:160}),
      pendingPromptImports:() => [],
      requireParticipants() {},
      pendingStart:() => null,
      reconcileProject() {},
      close() {},
    }),
  });
  const route = service.origin + '/api/projects/' + project.id + '/runs';
  const headers = { 'X-Canvas-Client':'1', 'X-Canvas-Desktop':desktopToken, 'Content-Type':'application/json' };
  async function post(path, data, expected, overrides = headers) {
    const response = await fetch(route + path,{method:'POST',headers:overrides,body:JSON.stringify(data)});
    const result = await response.json();
    assert.equal(response.status,expected,JSON.stringify(result));
    return result;
  }
  try {
    const run = await post('',{},201);
    const path = '/' + run.id + '/guidance';
    await post('/command',{action:'pause'},200);
    const entry = {text:'暂停时仍可记下一条引导',requestId:'paused-guidance',targetId:'antigravity'};
    await post(path,entry,403,{'X-Canvas-Client':'1','Content-Type':'application/json'});
    await post(path,{...entry,action:'anything'},400);
    const queued = await post(path,entry,202);
    assert.equal(queued.guidance[0].status,'queued');
    await until(() => store.getRun(project.id, run.id), current => current.tasks[0].status === 'replied');
    assert.equal(store.getRun(project.id,run.id).tasks.length,1);
    const stopped = await post('/command',{action:'stop'},200);
    assert.equal(stopped.guidance[0].status,'stopped');
    assert.equal(stopped.tasks.length,1);
    const same = await post(path,entry,202);
    assert.equal(same.guidance.length,1);
    assert.equal(same.guidance[0].status,'stopped');
    await post(path,{...entry,requestId:'new-after-stop'},409);
  } finally {
    await service.close();
  }
});

test('HTTP 等待输入受桌面授权保护，接受一次输入并保留重试回执', async t => {
  const { directory, store, project } = fixture(t,{workflowPrompt:'旧输入'});
  const desktopToken = 'fixture-desktop-input';
  const service = await startServer({
    port:0, dataDirectory:directory, desktopToken,
    createIntegration: () => ({
      transports:createScriptedAdapters(),
      pendingPromptImports:() => [],
      requireParticipants() {},
      pendingStart:() => null,
      reconcileProject() {},
      close() {},
    }),
  });
  const route = service.origin + '/api/projects/' + project.id + '/runs';
  const headers = { 'X-Canvas-Client':'1', 'X-Canvas-Desktop':desktopToken, 'Content-Type':'application/json' };
  async function post(path, data, expected, overrides = headers) {
    const response = await fetch(route + path,{method:'POST',headers:overrides,body:JSON.stringify(data)});
    const result = await response.json();
    assert.equal(response.status,expected,JSON.stringify(result));
    return result;
  }
  try {
    await post('',{waitForInput:'yes'},400);
    const started = await post('',{waitForInput:true},201);
    assert.equal(started.awaitingInput,true);
    assert.deepEqual(started.tasks,[]);
    const path = '/' + started.id + '/input';
    const entry = {text:'输入完成后由起点处理',requestId:'start-input'};
    await post(path,entry,403,{'X-Canvas-Client':'1','Content-Type':'application/json'});
    await post(path,{...entry,targetId:'antigravity'},400);
    const accepted = await post(path,entry,202);
    assert.equal(accepted.initialInput.id,entry.requestId);
    const result = await until(() => store.getRun(project.id,started.id), run => run.status === 'completed');
    assert.equal(result.tasks[0].to.id,'codex');
    assert.equal(result.tasks[0].prompt,entry.text);
    assert.deepEqual(await post(path,entry,202),result);
    await post(path,{...entry,requestId:'late-input'},409);
  } finally {
    await service.close();
  }
});

test('已接收的引导不会改写后来派发的原文提示词或上游生成正文', async t => {
  const originBusy = Promise.withResolvers();
  const releaseOrigin = Promise.withResolvers();
  t.after(() => releaseOrigin.resolve());
  const literal = '\n  从员工入口开始。\n保留原有表格字段。  ';
  const template = scriptedCanvas();
  const { project, runtime } = fixture(t, {
    nodes:[...template.nodes, {id:'literal-worker',type:'prompt',title:'原文',text:literal,x:0,y:0}],
    edges:[...template.edges, {id:'literal-link',from:'literal-worker',to:'antigravity'}],
    maxRounds:20,
  }, async (envelope, options, send) => {
    if (envelope.kind === 'brief') {
      options.onProcessing();
      originBusy.resolve();
      await releaseOrigin.promise;
      return {text:'已梳理分工'};
    }
    if (envelope.kind === 'dispatch') return {text:'交付本轮结果'};
    return send();
  });
  const started = runtime.start(project);
  t.after(() => runtime.close());
  await originBusy.promise;
  runtime.addGuidance(project.id, started.id, {
    text:'本轮考虑便捷操作',requestId:'guide-before-literal',targetId:'antigravity',
  });
  const current = () => runtime.get(project.id);
  await until(current, run => run.guidance[0].status === 'applied');
  releaseOrigin.resolve();
  const result = await until(current, run => run.status === 'completed');
  assert.equal(result.tasks.find(task => task.from.id === 'literal-worker').prompt,literal);
  assert.equal(result.tasks.find(task => task.kind === 'dispatch').prompt,
    result.tasks.find(task => task.kind === 'compose').reply);
});

test('重开保留运行引导记录，未回传的引导标记为中断', t => {
  const { store, project } = fixture(t);
  store.saveRun({
    protocol:2,id:'guidance-interrupted',projectId:project.id,startedAt:new Date().toISOString(),
    status:'running',tasks:[],events:[],
    guidance:[
      {id:'waiting',text:'稍后处理',status:'queued'},
      {id:'received',text:'正在处理',status:'received'},
      {id:'replied',text:'已经处理',status:'applied'},
    ],
  });
  const recovered = createRuntime({ store });
  const run = recovered.getRun(project.id,'guidance-interrupted');
  assert.equal(run.status,'failed');
  assert.deepEqual(run.guidance.map(item => [item.status,item.text]),[
    ['failed','稍后处理'],['failed','正在处理'],['applied','已经处理'],
  ]);
  assert.match(run.guidance[0].error,/中断/u);
});
