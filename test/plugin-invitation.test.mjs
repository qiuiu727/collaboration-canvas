import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.mjs';

test('从已存在的宿主会话登记后才加入项目会话，放入和移出画布不改变配对', async t => {
  const root = fileURLToPath(new URL('./', import.meta.url));
  const dataDirectory = await mkdtemp(path.join(root, 'bridge-invite-'));
  const desktopToken = randomUUID();
  const options = {
    port: 0, dataDirectory, desktopToken, openDirectory: () => {},
    pickCodexExecutable: async () => String.raw`D:\测试\codex.exe`,
  };
  let service;
  t.after(async () => {
    await service?.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  async function json(route, { payload, method, status = 200, authorization } = {}) {
    const response = await fetch(service.origin + route, {
      method: method || (payload ? 'POST' : 'GET'),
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
  service = await startServer(options);
  const project = await json('/api/projects', { payload: { name: '会话邀请隔离测试' }, status: 201 });
  const projectRoute = '/api/projects/' + project.id;
  const bridgeRoute = projectRoute + '/bridge';
  const act = (action, fields, status) => json(bridgeRoute, { payload: { action, ...fields }, status });
  assert.equal(project.nodes.filter(node => node.type === 'session').length, 0);
  assert.deepEqual(await act('pick-codex'), { executable: String.raw`D:\测试\codex.exe` });
  await act('invite', { provider: 'antigravity', nodeId: 'prebuilt' }, 400);
  const one = await act('invite', { provider: 'antigravity' }, 201);
  const two = await act('invite', { provider: 'antigravity' }, 201);
  const before = await json(bridgeRoute);
  assert.deepEqual(before.connections, []);
  assert.equal(before.invitations.length, 2);
  assert.notEqual(one.nodeId, two.nodeId);
  assert.notEqual(one.pluginName, two.pluginName);
  assert.deepEqual((await json(projectRoute)).nodes, project.nodes);
  const { token, code } = JSON.parse(await readFile(path.join(one.directory, 'scripts/canvas-registration.json'), 'utf8'));
  assert.ok(!JSON.stringify(before).includes(token));
  assert.deepEqual(await act('open-setup', { nodeId: one.nodeId }), { directory: one.directory });
  const { workspace, pluginDirectory } = await act('test-workspace', { nodeId: one.nodeId }, 201);
  assert.ok(workspace.startsWith(dataDirectory + path.sep));
  assert.ok(pluginDirectory.includes(one.pluginName));
  await service.close();
  service = await startServer(options);
  assert.deepEqual((await json(bridgeRoute)).invitations,
    before.invitations.map(item => item.nodeId === one.nodeId ? { ...item, workspace } : item));

  const conversationId = randomUUID();
  const modelName = 'gemini-fixture-123';
  const binding = { code, conversationId };
  await json('/bridge/register-conversation', { authorization: token, payload: { ...binding, code: code + '0' }, status: 403 });
  assert.deepEqual((await json(bridgeRoute)).connections, []);
  const hook = spawn(process.execPath, [path.join(pluginDirectory, 'scripts/canvas-hook.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let output = '';
  hook.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  hook.stdin.end(JSON.stringify({
    hookEventName: 'PreInvocation', invocationNum: 0, conversationId, modelName,
    lastUserInput: one.registration.command, title: '不能当成宿主标题的未知输入字段',
  }));
  assert.deepEqual(await once(hook, 'close'), [0, null]);
  assert.equal(JSON.parse(output).terminationBehavior, 'terminate');
  let registered = await json(bridgeRoute);
  assert.deepEqual(registered.invitations.map(item => item.nodeId), [two.nodeId]);
  const [connection] = registered.connections;
  assert.equal(connection.nodeId, one.nodeId);
  assert.equal(connection.conversationId, conversationId);
  assert.equal(connection.roster, true);
  assert.equal(connection.model, modelName);
  assert.equal(connection.title, undefined);
  assert.equal(connection.registration, undefined);
  assert.ok(!JSON.stringify(registered).includes(token));
  assert.deepEqual((await json(projectRoute)).nodes, project.nodes);
  await act('test-workspace', { nodeId: one.nodeId }, 409);
  await json(projectRoute + '/runs', { payload: { mode: 'real', originId: one.nodeId }, status: 400 });

  const { token: otherToken, code: otherCode } = JSON.parse(await readFile(path.join(two.directory, 'scripts/canvas-registration.json'), 'utf8'));
  await json('/bridge/register-conversation', { authorization: otherToken, payload: { code: otherCode, conversationId }, status: 409 });
  await json('/bridge/register-conversation', {
    authorization: otherToken, payload: { code: otherCode, conversationId: randomUUID(), model: '无效\n户主字段' },
  });
  assert.equal((await json(bridgeRoute)).connections.find(item => item.nodeId === two.nodeId).model, undefined);

  const placed = { id: one.nodeId, type: 'session', provider: 'antigravity', title: '反重力', text: '整理方案', x: 20, y: 30 };
  await json(projectRoute, { method: 'PUT', payload: { nodes: [...project.nodes, placed], edges: [] } });
  await act('prepare', { nodeId: one.nodeId }, 409);
  await json(projectRoute, { method: 'PUT', payload: { nodes: project.nodes, edges: [] } });
  await service.close();
  service = await startServer(options);
  registered = await json(bridgeRoute);
  assert.deepEqual(registered.connections.find(item => item.nodeId === one.nodeId), connection);
  assert.deepEqual((await json(projectRoute)).nodes, project.nodes);
  const alias = { ...placed, id: 'alias', sessionId: one.nodeId };
  const survivor = { ...placed, id: 'survivor', sessionId: two.nodeId, inputs: ['in', 'spare'] };
  const prompt = { id: 'prompt', type: 'prompt', x: 10, y: 40, text: '继续保留提示词', inputs: [] };
  const branchTarget = { ...prompt, id: 'branch-target' };
  const branchPort = randomUUID();
  const keep = { id: 'keep', from: prompt.id, to: survivor.id, fromPort: 'out', toPort: 'spare' };
  const graph = {
    nodes: [placed, alias, survivor, prompt, branchTarget],
    edges: [
      keep,
      { id: 'base', from: survivor.id, to: alias.id, branchPorts: [branchPort] },
      { id: 'branch', from: survivor.id, to: branchTarget.id, branchOf: 'base', branchPortId: branchPort, condition: '条件成立' },
      { id: 'control', from: placed.id, to: survivor.id, kind: 'control-out' },
    ],
    controllerId: placed.id,
    workflowConnections: {
      single: { input: { nodeId: survivor.id, portId: 'in' }, output: { nodeId: alias.id, portId: 'out' } },
      goal: { input: { nodeId: placed.id, portId: 'in' }, output: { nodeId: placed.id, portId: 'out' } },
    },
  };
  const savedGraph = await json(projectRoute, { method: 'PUT', payload: graph });
  const registry = path.join(dataDirectory, '.canvas-plugin-connections.json');
  const beforeDisconnect = await readFile(registry);
  const removed = await act('disconnect', { nodeId: one.nodeId });
  assert.equal(removed.disconnected, true);
  assert.equal(Object.hasOwn(removed.project, 'retiredSessions'), false);
  assert.deepEqual(removed.project.nodes.map(node => node.id), [survivor.id, prompt.id, branchTarget.id]);
  assert.deepEqual(removed.project.edges, [keep]);
  assert.equal(removed.project.controllerId, '');
  assert.deepEqual(removed.project.workflowConnections, { single: { input: graph.workflowConnections.single.input }, goal: {} });
  assert.equal((await json(bridgeRoute)).connections.some(item => item.nodeId === one.nodeId), false);
  assert.equal((await json(bridgeRoute)).connections.some(item => item.nodeId === two.nodeId), true);
  await json('/bridge/register-conversation', { authorization: token, payload: binding, status: 401 });
  assert.deepEqual((await act('disconnect', { nodeId: one.nodeId })).project, removed.project);
  const stale = await json(projectRoute, { method: 'PUT', payload: { ...savedGraph, retiredSessions: [] } });
  assert.deepEqual(stale.nodes, removed.project.nodes);
  assert.deepEqual(stale.edges, removed.project.edges);
  assert.deepEqual(stale.workflowConnections, removed.project.workflowConnections);

  // 恢复删除前的配对表，模拟进程在写完画布后、撤销配对落盘前退出。
  await service.close();
  await writeFile(registry, beforeDisconnect);
  service = await startServer(options);
  const recovered = await json(projectRoute);
  assert.deepEqual(recovered.nodes, removed.project.nodes);
  assert.deepEqual(recovered.edges, removed.project.edges);
  assert.deepEqual((await json(bridgeRoute)).connections.map(item => item.nodeId), [two.nodeId]);
  await json('/bridge/register-conversation', { authorization: token, payload: binding, status: 401 });
});
