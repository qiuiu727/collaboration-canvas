import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore, operationError } from '../src/store.mjs';
import { startServer } from '../src/server.mjs';
import { chooseOrigin, workflowConnectionProblem, workflowInputProblem, workflowParticipants } from '../src/ui/origin.mjs';
import { wireWorkflow, workflowWiring } from './fixtures/workflow-wiring.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'canvas-workflow-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, store:createStore(directory) };
}

const session = id => ({ id, type:'session', provider:'codex', title:id, x:0, y:0, inputs:['in', 'loop'], outputs:['out'] });
const prompt = id => ({ id, type:'prompt', title:id, x:0, y:0, inputs:[], outputs:['out'] });
const flow = (id, from, to, fields = {}) => ({ id, from, to, fromPort:'out', toPort:'in', ...fields });
const control = (id, kind, from, to, fields = {}) => ({ id, kind, from, to, ...fields });

test('撤销会话配对写入失败时恢复画布，失败的删除可以重试', t => {
  const { directory, store } = fixture(t);
  const lead = session('lead');
  const alias = { ...session('lead-alias'), sessionId: lead.id };
  const other = { ...session('other'), provider:'antigravity', sessionId: lead.id };
  const project = store.create({
    name:'删除会话失败恢复', nodes:[lead, alias, other], edges:[flow('task', lead.id, other.id)],
  });
  const path = join(directory, 'projects', project.id + '.json');
  const original = readFileSync(path, 'utf8');
  const connection = { provider:lead.provider, nodeId:lead.id };
  assert.throws(() => store.removeSession(project.id, connection, () => {
    assert.deepEqual(store.get(project.id).nodes.map(node => node.id), [other.id]);
    throw new Error('隔离配对表写入失败');
  }), /配对表写入失败/u);
  assert.deepEqual(store.get(project.id), project);
  assert.equal(readFileSync(path, 'utf8'), original);
  const retried = store.removeSession(project.id, connection, () => {});
  assert.deepEqual(retried.nodes.map(node => node.id), [other.id]);
  assert.deepEqual(retried.edges, []);
  assert.equal(Object.hasOwn(retried, 'retiredSessions'), false);
});

test('旧目标迁移到左侧输入，模式切换和总控删除保持配置一致', t => {
  const { directory, store } = fixture(t);
  const older = {
    id:'old', name:'旧项目', mode:'real', goal:'原始输入', updatedAt:'2026-12-04T00:00:00.000Z',
    nodes:[{ ...prompt('objective'), type:'goal', text:'原目标' },session('lead'),session('worker')],
    edges:[flow('task', 'objective', 'lead')],
  };
  const path = join(directory, 'projects', 'old.json');
  const snapshot = JSON.stringify(older);
  writeFileSync(path, snapshot);
  const migrated = store.get(older.id);
  assert.equal(migrated.workflowMode, 'single');
  assert.equal(migrated.workflowPrompt, '原始输入');
  assert.equal(migrated.nodes[0].text, '原始输入');
  assert.deepEqual(migrated.workflowConnections,{ single:{},goal:{} });
  assert.equal(readFileSync(path, 'utf8'), snapshot);

  const controllerLink = control('control', 'control-out', 'lead', 'worker');
  const configured = store.save({
    id:older.id, workflowMode:'goal', goal:'顶部目标', workflowPrompt:'左侧提示词',
    goalCriteria:'符合验收条件', controllerId:'lead',
    edges:[...older.edges, controllerLink],
  });
  assert.equal(configured.nodes[0].text, '顶部目标');
  assert.deepEqual(configured.edges[1], controllerLink);
  const toggled = store.save({ id:older.id, workflowMode:'single', workflowPrompt:'新的左侧输入' });
  assert.equal(toggled.goal, '顶部目标');
  assert.equal(toggled.nodes[0].text, '新的左侧输入');
  assert.deepEqual(toggled.edges[1], controllerLink);
  assert.equal(toggled.goalCriteria, '符合验收条件');
  assert.equal(store.get(older.id).controllerId, 'lead');

  const withoutController = store.save({
    id:older.id, workflowMode:'goal', nodes:toggled.nodes.filter(node => node.id !== 'lead'),edges:[],
  });
  assert.equal(withoutController.controllerId, '');
  assert.match(workflowInputProblem(withoutController), /总控会话/u);
  assert.equal(withoutController.workflowPrompt, '新的左侧输入');
});

test('总控连线使用独立通道，只允许带条件的回环', t => {
  const { store } = fixture(t);
  const nodes = [session('lead'),session('worker'),session('other'),prompt('note')];
  const forward = flow('forward', 'lead', 'worker');
  const backward = flow('backward', 'worker', 'lead', { condition:'  方案需要重做  ' });
  const visual = [
    control('send', 'control-out', 'lead', 'worker', { fromPort:'out', toPort:'in' }),
    control('return', 'control-in', 'worker', 'lead'),
    control('note', 'control-in', 'note', 'lead'),
    control('send-other', 'control-out', 'lead', 'other'),
    control('return-other', 'control-in', 'other', 'lead'),
  ];
  const project = store.create(wireWorkflow(wireWorkflow({
    workflowMode:'goal', goal:'设计可验收的界面', goalCriteria:'提交交互规格', controllerId:'lead',
    nodes, edges:[forward,backward,...visual,flow('self', 'worker', 'worker', { toPort:'loop', condition:'先自检一次' })],
  },'lead'), 'lead','worker','single'));
  assert.equal(project.edges[1].condition, '方案需要重做');
  assert.deepEqual(project.edges[2], control('send', 'control-out', 'lead', 'worker'));
  assert.equal(project.edges.at(-1).toPort, 'loop');
  assert.equal(chooseOrigin(project, 'worker'), null);
  assert.equal(chooseOrigin(project), 'lead');
  assert.deepEqual(workflowParticipants(project).map(node => node.id), ['lead','worker','other']);
  assert.deepEqual(workflowParticipants({ ...project, workflowMode:'single' }).map(node => node.id), ['lead','worker']);

  const replace = edges => store.save({ id:project.id, edges });
  assert.throws(() => replace([forward,{...backward, condition:undefined}]), /无条件连线不能构成循环/u);
  assert.throws(() => replace([forward,flow('duplicate', 'other', 'worker')]), /一个输入端口/u);
  assert.throws(() => replace([control('mistake', 'control-out', 'worker', 'lead')]), /已选总控/u);
  assert.throws(() => replace([flow('raw', 'note', 'worker', { condition:'不存在前一个会话' })]), /分支须由会话批阅/u);
  assert.throws(() => replace([{ ...backward, condition:' ' }]), /请填写分支条件/u);
  assert.deepEqual(store.get(project.id).edges, project.edges);

  const branch = flow('branch', 'note', 'worker', { condition:'设计需要调整' });
  store.save({
    id:project.id,
    nodes:nodes.map(node => node.id === 'note' ? { ...node, inputs:['in'] } : node),
    edges:[flow('to-template', 'lead', 'note'),branch],
  });
  assert.deepEqual(replace([branch]).edges, [branch]);
});

test('条件可达会话参与检查且发起会话不会跳过首条条件', () => {
  const project = wireWorkflow({
    nodes:[session('middle'), session('end'), session('start')],
    edges:[flow('first','start','middle',{ condition:'输入符合规范' }),flow('second','middle','end')],
  },'start','end');
  assert.equal(chooseOrigin(project), 'start');
  assert.deepEqual(workflowParticipants(project).map(node => node.id), ['start','middle','end']);
  assert.equal(chooseOrigin({ ...project, edges:[...project.edges,flow('return','end','start',{ condition:'需要返工' })] }, 'start'), 'start');
});

test('线上的空分支端口可保存，支线必须使用原端口且不同支线不能占用同一端口', t => {
  const { store } = fixture(t);
  const port = randomUUID();
  const spare = randomUUID();
  const base = flow('base','lead','worker',{ branchPorts:[port,spare] });
  const branch = flow('branch','lead','lead',{ branchOf:base.id,branchPortId:port,toPort:'loop' });
  const project = store.create({ nodes:[session('lead'),session('worker'),session('other')],edges:[base] });
  assert.deepEqual(store.get(project.id).edges,[base]);
  const replace = edges => store.save({ id:project.id,edges });
  assert.deepEqual(replace([branch,base]).edges,[branch,base]);
  assert.deepEqual(replace([{...branch,condition:' '},base]).edges,[branch,base]);
  assert.throws(() => replace([branch]),/有效分支端口/u);
  assert.throws(() => replace([{...branch,from:'other'},base]),/有效分支端口/u);
  assert.throws(() => replace([{...branch,branchPortId:randomUUID()},base]),/有效分支端口/u);
  assert.throws(() => replace([{...branch,branchPorts:[spare]},base]),/已有分支不能/u);
  assert.throws(() => replace([branch,base,{...branch,id:'other-branch',to:'other'}]),/连线重复/u);
  assert.deepEqual(store.get(project.id).edges,[branch,base]);
});

test('工作流端口分模式保存，移除节点、改总控或占用输入后要求重新连线', t => {
  const { store } = fixture(t);
  const project = store.create({
    controllerId:'lead',
    nodes:[session('lead'),session('worker'),session('other')],
    edges:[flow('from-lead','lead','worker')],
    workflowConnections:{
      single:workflowWiring('lead','worker','in'),
      goal:workflowWiring('lead','lead','loop'),
    },
  });
  assert.equal(workflowConnectionProblem(project),'');
  const goal = store.save({ id:project.id,workflowMode:'goal' });
  assert.deepEqual(goal.workflowConnections, project.workflowConnections);
  assert.equal(chooseOrigin(goal),'lead');
  const changed = store.save({ id:project.id,controllerId:'other' });
  assert.deepEqual(changed.workflowConnections,{ ...goal.workflowConnections,goal:{} });
  assert.match(workflowConnectionProblem(changed),/连接工作流输入和输出/u);
  const occupied = store.save({
    id:project.id,workflowMode:'single',
    edges:[...project.edges,flow('new-input','other','lead')],
  });
  assert.deepEqual(occupied.workflowConnections.single,{ output:project.workflowConnections.single.output });
  assert.match(workflowConnectionProblem(occupied),/连接工作流输入/u);
  const removed = store.save({ id:project.id,nodes:project.nodes.filter(node => node.id !== 'worker'),edges:[] });
  assert.deepEqual(removed.workflowConnections,{ single:{},goal:{} });
  assert.throws(() => store.save({ id:project.id,workflowConnections:{single:{input:'lead'}} }), /连线数据无效/u);
});

test('项目 API 保存配置并在目标模式启动前校验所有必填项', async t => {
  const { directory } = fixture(t);
  const desktopToken = 'workflow-api-fixture';
  const preflight = [];
  const service = await startServer({
    port:0, dataDirectory:directory, desktopToken,
    createIntegration: () => ({
      transports:{},
      pendingPromptImports:() => [],
      requireParticipants(project, origin) {
        preflight.push({ origin, workers:workflowParticipants(project, origin).map(node => node.id) });
        throw operationError('隔离验收已拦截派发。', 409);
      },
      reconcileProject() {},
      close() {},
    }),
  });
  try {
    async function request(path, method, status, data) {
      const response = await fetch(service.origin + path, {
        method,
        headers:{ 'X-Canvas-Client':'1', 'X-Canvas-Desktop':desktopToken, 'Content-Type':'application/json' },
        ...(data && { body:JSON.stringify(data) }),
      });
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    }
    const task = await request('/api/projects', 'POST', 201, {
      name:'目标工作流', workflowMode:'goal', nodes:[session('lead'),session('worker')],
    });
    const projectPath = '/api/projects/' + task.id;
    assert.equal(task.workflowMode, 'goal');
    assert.match((await request(projectPath + '/runs', 'POST', 400, {})).error, /总控会话、项目目标、完成标准/u);
    assert.deepEqual(preflight, []);

    const fields = {
      controllerId:'lead', goal:'建立原型', goalCriteria:'流程可以验收', workflowPrompt:'面向学生',
      edges:[control('worker-task', 'control-out', 'lead', 'worker')],
    };
    await request(projectPath, 'PUT', 200, fields);
    const read = await request(projectPath, 'GET', 200);
    for (const [key,value] of Object.entries(fields)) assert.deepEqual(read[key], value);
    assert.match((await request(projectPath + '/runs', 'POST', 400, {})).error, /连接工作流输入和输出/u);
    const goalBinding = workflowWiring('lead','lead','in');
    await request(projectPath, 'PUT', 200, { workflowConnections:{goal:{input:goalBinding.input}} });
    assert.match((await request(projectPath + '/runs', 'POST', 400, {})).error, /连接工作流输出/u);
    await request(projectPath, 'PUT', 200, { workflowConnections:{goal:goalBinding} });
    assert.deepEqual((await request(projectPath,'GET',200)).workflowConnections,{single:{},goal:goalBinding});
    assert.match((await request(projectPath + '/runs', 'POST', 400, { originId:'worker' })).error, /工作流输入端口/u);
    assert.deepEqual(preflight, []);
    await request(projectPath + '/runs', 'POST', 409, { originId:'lead' });
    assert.deepEqual(preflight, [{ origin:'lead', workers:['lead','worker'] }]);
    await request(projectPath, 'PUT', 400, { workflowMode:'unknown' });
    const port = randomUUID();
    const edges = [
      flow('main','lead','worker',{branchPorts:[port]}),
      flow('draft','lead','lead',{branchOf:'main',branchPortId:port,toPort:'loop'}),
    ];
    await request(projectPath, 'PUT', 200, { edges });
    assert.match((await request(projectPath + '/runs', 'POST', 400, {})).error, /设置.*分支条件/u);
    assert.equal(preflight.length,1);
  } finally {
    await service.close();
  }
});
