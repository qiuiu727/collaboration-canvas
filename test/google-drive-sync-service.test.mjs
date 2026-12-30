import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';
import { headVersions } from '../src/integrations/google-drive/sync-model.mjs';

const isolated = fileURLToPath(new URL('../isolated/', import.meta.url)).replace(/[\\/]$/u, '');
const desktopToken = 'sync-isolated-' + randomBytes(16).toString('hex');
const scope = 'https://www.googleapis.com/auth/drive.appdata';
const client = { installed: { client_id: '1234567890-abcdef.apps.googleusercontent.com', client_secret: 'fixture-client-secret' } };

function fixtureCrypto() {
  const key = randomBytes(32);
  return {
    available: async () => true,
    async encrypt(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const content = Buffer.concat([cipher.update(value), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), content]);
    },
    async decrypt(value) {
      const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      decipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString();
    },
  };
}

function fixtureDrive() {
  const snapshots = new Map();
  const urls = [];
  const puts = [];
  let serial = 0;
  let networkCalls = 0;
  let failAfterCreate = false;
  function capture(metadata, text) {
    snapshots.set(metadata.id, { metadata: { ...metadata, spaces: ['appDataFolder'], trashed: false }, text });
  }
  return {
    snapshots, urls, puts,
    calls: () => networkCalls,
    loseNextResponse: () => { failAfterCreate = true; },
    openBrowser: async url => { urls.push(new URL(url)); },
    seed(key, id, value) {
      const text = JSON.stringify(value);
      const appProperties = { format: 'canvas-project-v1', key, sha: createHash('sha256').update(text).digest('hex') };
      value.parents.forEach((parent, index) => { appProperties['p' + index] = parent; });
      capture({ id, appProperties, mimeType: 'application/json' }, text);
    },
    async fetcher(address, options) {
      networkCalls++;
      const url = new URL(address);
      assert.equal(options.redirect, 'error');
      if (url.origin === 'https://oauth2.googleapis.com') {
        assert.equal(url.pathname, '/token');
        const payload = new URLSearchParams(options.body);
        if (payload.get('grant_type') === 'authorization_code') {
          const challenge = createHash('sha256').update(payload.get('code_verifier')).digest('base64url');
          assert.equal(challenge, urls.at(-1).searchParams.get('code_challenge'));
        } else {
          assert.equal(payload.get('grant_type'), 'refresh_token');
          assert.equal(payload.get('refresh_token'), 'fixture-sync-refresh');
        }
        return Response.json({ token_type: 'Bearer', access_token: 'fixture-sync-token', expires_in: 3600,
          refresh_token: 'fixture-sync-refresh', scope });
      }
      assert.equal(url.origin, 'https://www.googleapis.com');
      assert.equal(new Headers(options.headers).get('authorization'), 'Bearer fixture-sync-token');
      if (url.pathname === '/drive/v3/about') return Response.json({ user: { permissionId: 'fixture-sync-account' } });
      if (url.pathname === '/drive/v3/files/generateIds') {
        assert.equal(url.searchParams.get('space'), 'appDataFolder');
        return Response.json({ space: 'appDataFolder', ids: ['reserved-' + ++serial] });
      }
      if (url.pathname === '/upload/drive/v3/files') {
        assert.equal(options.method, 'POST');
        const marker = new Headers(options.headers).get('content-type').split('boundary=')[1];
        const [, metadataPart, contentPart] = Buffer.from(options.body).toString('utf8').split('--' + marker);
        const payload = segment => segment.slice(segment.indexOf('\r\n\r\n') + 4, -2);
        const metadata = JSON.parse(payload(metadataPart));
        const text = payload(contentPart);
        assert.deepEqual(metadata.parents, ['appDataFolder']);
        assert.equal(createHash('sha256').update(text).digest('hex'), metadata.appProperties.sha);
        puts.push({ id: metadata.id, text });
        if (snapshots.has(metadata.id)) return new Response(null, { status: 409 });
        capture(metadata, text);
        if (failAfterCreate) {
          failAfterCreate = false;
          throw new Error('模拟上传已落盘但响应断开');
        }
        return Response.json({ id: metadata.id });
      }
      assert.equal(options.method, 'GET');
      if (url.pathname === '/drive/v3/files') {
        assert.equal(url.searchParams.get('spaces'), 'appDataFolder');
        const key = /key='key' and value='([a-f0-9]+)'/u.exec(url.searchParams.get('q'))[1];
        return Response.json({ files: [...snapshots.values()].filter(item => item.metadata.appProperties.key === key)
          .map(item => item.metadata) });
      }
      const found = snapshots.get(url.pathname.split('/').at(-1));
      if (!found) return new Response(null, { status: 404 });
      return url.searchParams.get('alt') === 'media' ? new Response(found.text) : Response.json(found.metadata);
    },
  };
}

async function until(check) {
  for (let index = 0; index < 160; ++index) {
    const result = await check();
    if (result) return result;
    await wait(15);
  }
  assert.fail('等待隔离同步操作超时');
}

test('独立的项目同步限定发送字段，保留原版上传重试并要求用户确认冲突', async t => {
  const dataDirectory = await mkdtemp(join(isolated, 'ui-cloud-sync-'));
  let server;
  t.after(async () => {
    await server?.close();
    assert.equal(dirname(dataDirectory), isolated);
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const fixture = fixtureDrive();
  const config = { dataDirectory, desktopToken, port: 0, googleDrive: {
    fetcher: fixture.fetcher, openBrowser: fixture.openBrowser, selectClient: async () => client, crypto: fixtureCrypto(),
  } };
  server = await startServer(config);

  async function call(route, method = 'GET', body, status = 200, native = true) {
    const headers = { 'X-Canvas-Client': '1', ...(native && { 'X-Canvas-Desktop': desktopToken }) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(server.origin + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    assert.doesNotMatch(JSON.stringify(value), /fixture-(client-secret|sync-token|sync-refresh|sync-account)/);
    return value;
  }

  const first = await call('/api/projects', 'POST', { name: '隔离同步项目' }, 201);
  const { scriptedCanvas } = await import('./fixtures/scripted-workflow.mjs');
  const second = await call('/api/projects', 'POST', { ...scriptedCanvas(), name: '本机副本' }, 201);
  const path = project => '/api/projects/' + project.id;
  const command = (project, options) => call(path(project) + '/sync', 'POST', options, options.action === 'authorize' ? 202 : 200);
  const status = project => call(path(project) + '/sync');
  async function authorize(project, key) {
    const expected = fixture.urls.length + 1;
    const pending = await command(project, { action: 'authorize', selectClient: true, ...(key && { key }) });
    assert.equal(pending.status, 'pending');
    const url = await until(() => fixture.urls.length === expected && fixture.urls.at(-1));
    assert.equal(url.origin, 'https://accounts.google.com');
    assert.equal(url.searchParams.get('scope'), scope);
    assert.equal(url.searchParams.get('trigger_onepick'), null);
    const redirect = new URL(url.searchParams.get('redirect_uri'));
    redirect.search = new URLSearchParams({ state: url.searchParams.get('state'), code: 'only-fixture-code' });
    assert.equal((await fetch(redirect)).status, 200);
    return until(async () => {
      const view = await status(project);
      assert.notEqual(view.status, 'error', view.message);
      return view.status === 'idle' && view.enabled && view;
    });
  }

  assert.equal((await status(first)).status, 'off');
  assert.equal(fixture.calls(), 0);
  await call(path(first) + '/sync', 'GET', undefined, 403, false);
  await call(path(first) + '/sync', 'POST', { action: 'sync', snapshot: { goal: '禁止伪造' } }, 400);
  await call(path(first), 'PUT', {
    goal: '目标甲', context: '私有摘要不能上传',
    nodes: first.nodes.map(node => node.type === 'prompt' ? { ...node, text: '实际提示词不能上传' } : node),
  });
  const fakeRun = {
    id: 'local-run', projectId: first.id, status: 'completed', maxRounds: 8,
    startedAt: '2026-12-03T00:00:00.000Z', summary: '实际汇总不能上传',
    tasks: [{ round: 1, status: 'replied', prompt: '实际派发不能上传' }],
    events: [{ message: '聊天历史不能上传' }],
  };
  createStore(dataDirectory).saveRun(fakeRun);
  const firstAccess = await authorize(first);
  assert.match(firstAccess.key, /^[a-f0-9]{32}$/u);
  assert.equal(fixture.puts.length, 0);

  fixture.loseNextResponse();
  assert.equal((await command(first, { action: 'sync' })).status, 'error');
  const journal = await readFile(join(dataDirectory, 'project-sync', first.id + '.json'), 'utf8');
  assert.doesNotMatch(journal, /目标甲|fixture|私有/u);
  await server.close();
  server = await startServer(config);
  assert.equal((await command(first, { action: 'sync' })).status, 'synced');
  assert.equal(fixture.puts.length, 2);
  assert.deepEqual(fixture.puts[0], fixture.puts[1]);
  const sent = JSON.parse(fixture.puts[0].text);
  assert.deepEqual(Object.keys(sent.snapshot), ['goal', 'roles', 'progress']);
  assert.deepEqual(sent.snapshot.progress, { status: 'completed', completedRounds: 1, maxRounds: 8 });
  assert.doesNotMatch(fixture.puts[0].text, /不能上传|local-run|fixture/);
  assert.equal((await status(second)).status, 'off');

  await authorize(second, firstAccess.key);
  let incoming = await command(second, { action: 'sync' });
  assert.equal(incoming.status, 'incoming');
  assert.equal(incoming.preview.candidates[0].goal, '目标甲');
  assert.equal((await call(path(second))).goal, second.goal);
  const candidateId = incoming.preview.candidates[0].id;
  assert.equal((await command(second, { action: 'resolve', token: incoming.preview.token, choice: 'cloud', candidateId })).status, 'synced');
  assert.equal((await call(path(second))).goal, '目标甲');
  assert.deepEqual((await status(second)).progress, sent.snapshot.progress);
  assert.deepEqual(await call(path(second) + '/runs'), []);
  assert.equal(fixture.snapshots.size, 1);

  await call(path(second), 'PUT', { goal: '本机后续目标' });
  const date = '2026-12-03T04:00:00.000Z';
  const cloudRole = { nodeId: 'missing-ag', provider: 'antigravity', text: '只在云端存在的分工' };
  fixture.seed(firstAccess.key, 'branch-a', { parents: [candidateId], date,
    snapshot: { ...sent.snapshot, goal: '云端版本一', roles: [cloudRole] } });
  fixture.seed(firstAccess.key, 'branch-b', { parents: [candidateId], date,
    snapshot: { ...sent.snapshot, goal: '云端版本二' } });
  incoming = await command(second, { action: 'sync' });
  assert.equal(incoming.status, 'conflict');
  assert.equal(incoming.preview.candidates.length, 2);
  assert.equal(incoming.preview.candidates.find(item => item.id === 'branch-a').roles[0].matched, false);
  await call(path(second), 'PUT', { goal: '更新后再确认' });
  const changed = await command(second, { action: 'resolve', token: incoming.preview.token, choice: 'cloud', candidateId: 'branch-a' });
  assert.match(changed.message, /版本已变化/);
  assert.notEqual(changed.preview.token, incoming.preview.token);
  assert.equal(fixture.snapshots.size, 3);
  const resolved = await command(second, { action: 'resolve', token: changed.preview.token, choice: 'cloud', candidateId: 'branch-a' });
  assert.equal(resolved.status, 'synced');
  const next = await call(path(second));
  assert.equal(next.goal, '云端版本一');
  assert.equal(next.nodes.some(node => node.id === cloudRole.nodeId), false);
  assert.equal(next.nodes.find(node => node.id === 'codex').text, second.nodes.find(node => node.id === 'codex').text);
  const merged = JSON.parse(fixture.puts.at(-1).text);
  assert.deepEqual(merged.parents, ['branch-a', 'branch-b']);
  assert.deepEqual(merged.snapshot.roles, [cloudRole]);
  assert.equal((await command(second, { action: 'enable', enabled: false })).status, 'off');
  const before = fixture.calls();
  await status(second);
  await call(path(second) + '/sync', 'POST', { action: 'sync' }, 409);
  assert.equal(fixture.calls(), before);
  assert.equal((await command(second, { action: 'forget' })).key, null);
  assert.equal(fixture.snapshots.size, 4);
});

test('缺失祖先、循环或不完整的版本索引均不给出可保存的云端版本', () => {
  assert.throws(() => headVersions([{ id: 'root-one', parents: ['lost'] }]), { status: 409 });
  assert.throws(() => headVersions([
    { id: 'a', parents: ['b'] }, { id: 'b', parents: ['a'] },
  ]), { status: 409 });
  assert.deepEqual(headVersions([
    { id: 'a', parents: [] }, { id: 'b', parents: ['a'] }, { id: 'c', parents: ['a'] },
    { id: 'merged', parents: ['b', 'c'] },
  ]).map(entry => entry.id), ['merged']);
});
