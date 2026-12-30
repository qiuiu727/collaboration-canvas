import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createDriveCreateRemote, validateNewDriveText } from '../src/integrations/google-drive/create-remote.mjs';

const root = 'picker-folder';
const selectedFile = 'reserved-1';
const draft = { id: selectedFile, name: '设计稿.md', text: '\uFEFF开头\r\n第二行\n' };
const rootPath = '/drive/v3/files/' + root;
const filePath = '/drive/v3/files/' + selectedFile;
const uploadPath = '/upload/drive/v3/files';

function createStatus(status) {
  return { id: draft.id, name: draft.name, path: draft.id, status };
}

function fakeDrive({ shared = false } = {}) {
  const state = { root: { id: root, mimeType: 'application/vnd.google-apps.folder', trashed: false,
    isAppAuthorized: true, capabilities: { canAddChildren: true }, ...(shared && { driveId: 'shared-drive' }) },
  calls: [], uploaded: undefined, bytes: undefined, hideFileOnce: false, offlineVerify: false };
  const hooks = {};

  function store(metadata, bytes) {
    state.uploaded = { ...metadata, size: String(bytes.length), version: '2', trashed: false, isAppAuthorized: true,
      ...(shared && { driveId: 'shared-drive' }), sha256Checksum: createHash('sha256').update(bytes).digest('hex') };
    state.bytes = bytes;
  }

  const fetcher = async (url, request) => {
    assert.equal(url.origin, 'https://www.googleapis.com');
    assert.equal(request.redirect, 'error');
    assert.ok(request.signal instanceof AbortSignal);
    assert.ok(['GET', 'POST'].includes(request.method));
    assert.equal(request.headers.Authorization, 'Bearer synthetic-user');
    state.calls.push({ method: request.method, path: url.pathname, alt: url.searchParams.get('alt') });
    if (url.pathname === '/drive/v3/files/generateIds') {
      assert.equal(request.method, 'GET');
      assert.deepEqual(Object.fromEntries(url.searchParams), { count: '1', space: 'drive', type: 'files' });
      return Response.json({ ids: [selectedFile], space: 'drive' });
    }
    assert.equal(url.searchParams.get('supportsAllDrives'), 'true');
    if (url.pathname === rootPath) {
      assert.equal(request.method, 'GET');
      await hooks.root?.();
      return Response.json(state.root);
    }
    if (url.pathname === filePath) {
      assert.equal(request.method, 'GET');
      if (state.offlineVerify) return new Response('private provider detail', { status: 503 });
      if (state.hideFileOnce || !state.uploaded) {
        state.hideFileOnce = false;
        return new Response(null, { status: 404 });
      }
      if (url.searchParams.get('alt') === 'media') {
        await hooks.media?.();
        return new Response(state.bytes);
      }
      return Response.json(state.uploaded);
    }
    assert.equal(url.pathname, uploadPath);
    assert.equal(url.searchParams.get('uploadType'), 'multipart');
    assert.equal(request.method, 'POST');
    const boundary = request.headers['Content-Type'].match(/^multipart\/related; boundary=(\w+)$/u)[1];
    const separator = '--' + boundary;
    const [, first, second, end, extra] = request.body.toString('utf8').split(separator);
    assert.equal(end, '--\r\n');
    assert.equal(extra, undefined);
    assert.ok(first.startsWith('\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'));
    const metadata = JSON.parse(first.split('\r\n\r\n')[1]);
    assert.deepEqual(metadata, { id: selectedFile, name: draft.name, mimeType: 'text/plain', parents: [root] });
    const lead = '\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n';
    assert.ok(second.startsWith(lead));
    const bytes = Buffer.from(second.slice(lead.length, -2));
    if (state.uploaded) return new Response(null, { status: 409 });
    store(metadata, bytes);
    return await hooks.uploaded?.() ?? Response.json({ id: selectedFile }, { status: 201 });
  };
  const client = () => createDriveCreateRemote({ fetcher, getAccessToken: async () => 'synthetic-user' });
  const writes = () => state.calls.filter(call => call.method === 'POST').length;
  return { state, hooks, store, client, writes };
}

test('使用当前所选共享目录预留编号，以单父目录和原样 UTF-8 字节创建', async () => {
  const { client, state, writes } = fakeDrive({ shared: true });
  const transport = client();
  assert.equal(await transport.reserve(root), selectedFile);
  assert.deepEqual(await transport.create(root, draft), createStatus('created'));
  assert.deepEqual(state.bytes, Buffer.from(draft.text));
  assert.equal(writes(), 1);
  const post = state.calls.findIndex(call => call.method === 'POST');
  assert.equal(state.calls[post - 1].path, rootPath);
  assert.equal(state.calls[post + 1].path, rootPath);
  assert.deepEqual(state.calls.slice(-4).map(call => [call.path, call.alt]), [
    [filePath, null], [filePath, 'media'], [filePath, null], [rootPath, null],
  ]);
});

test('上传成功后失联，重启可按同一预留编号核验，暂时读不到的 409 不产生第二份文件', async () => {
  const { client, state, hooks, writes } = fakeDrive();
  hooks.uploaded = () => { state.offlineVerify = true; throw new Error('very private relay failure'); };
  await assert.rejects(client().create(root, draft), error => error.code === 'drive-create-uncertain' && !error.message.includes('private'));
  assert.equal(writes(), 1);
  state.offlineVerify = false;
  assert.deepEqual(await client().verify(root, draft), createStatus('recovered'));
  assert.deepEqual(await client().create(root, draft), createStatus('recovered'));
  assert.equal(writes(), 1);
  state.hideFileOnce = true;
  assert.deepEqual(await client().create(root, draft), createStatus('recovered'));
  assert.equal(writes(), 2);
  assert.equal(state.uploaded.id, selectedFile);
});

test('写后响应丢失但即时重读可恢复，不能自动重发 POST', async () => {
  const { client, hooks, writes } = fakeDrive();
  hooks.uploaded = () => { throw new Error('response gone'); };
  assert.deepEqual(await client().create(root, draft), createStatus('recovered'));
  assert.equal(writes(), 1);
});

test('现有编号不同名、移出、不同字节或核验期间变更时拒绝确认', async () => {
  const { client, hooks, state, writes } = fakeDrive();
  await client().create(root, draft);
  await assert.rejects(client().create(root, { ...draft, name: '第二稿.md' }), { code: 'drive-create-conflict' });
  const original = { ...state.uploaded };
  state.uploaded.parents = ['elsewhere'];
  state.hideFileOnce = true;
  await assert.rejects(client().create(root, draft), { code: 'drive-create-conflict' });
  state.uploaded = { ...original };
  delete state.uploaded.sha256Checksum;
  const bytes = state.bytes;
  state.bytes = Buffer.alloc(bytes.length, 'a');
  await assert.rejects(client().verify(root, draft), { code: 'drive-create-conflict' });
  state.bytes = bytes;
  hooks.media = () => { state.uploaded.version = '3'; };
  await assert.rejects(client().verify(root, draft), { code: 'drive-create-conflict' });
  assert.equal(writes(), 2);
});

test('根目录必须已授权且未回收，新建前最后一次核对应可添加文件，验证已存在文件不需写权限', async () => {
  const { client, hooks, state, writes } = fakeDrive();
  const transport = client();
  state.root.isAppAuthorized = false;
  await assert.rejects(transport.reserve(root), { status: 404 });
  state.root.isAppAuthorized = true;
  state.root.trashed = true;
  await assert.rejects(transport.verify(root, draft), { status: 404 });
  state.root.trashed = false;
  state.root.capabilities.canAddChildren = false;
  await assert.rejects(transport.reserve(root), { status: 403 });
  await assert.rejects(transport.create(root, draft), { status: 403 });
  assert.equal(writes(), 0);
  state.root.capabilities.canAddChildren = true;
  let rootReads = 0;
  hooks.root = () => { if (++rootReads === 3) state.root.capabilities.canAddChildren = false; };
  await assert.rejects(transport.create(root, draft), { status: 403 });
  assert.equal(writes(), 0);
  hooks.root = undefined;
  state.root.capabilities.canAddChildren = true;
  await transport.create(root, draft);
  state.root.capabilities.canAddChildren = false;
  assert.deepEqual(await transport.verify(root, draft), createStatus('recovered'));
});

test('验证并保留空文本和有效 Unicode 文件名，拒绝设备名、非法字符与过大草稿', async () => {
  assert.deepEqual(validateNewDriveText({ name: '任务清单 🗒.txt', text: '' }), { name: '任务清单 🗒.txt', text: '' });
  for (const name of ['.', '..', 'NUL.txt', 'cOn .txt', 'CoM¹.txt', 'LPT9.log', 'CONOUT$', 'a.', 'a ',
    'a:b', '<a>', 'a|b', 'a?b', 'a*b', 'a"b', 'a/b', 'a\\b', 'a\n', '\ud800', '无'.repeat(90)]) {
    assert.throws(() => validateNewDriveText({ name, text: 'x' }), { status: 400 });
  }
  assert.throws(() => validateNewDriveText({ name: 'a.txt', text: '\0' }), { status: 400 });
  assert.throws(() => validateNewDriveText({ name: 'a.txt', text: '\ud800' }), { status: 400 });
  assert.throws(() => validateNewDriveText({ name: 'a.txt', text: '字'.repeat(131_073) }), { status: 413 });
  const { client, state } = fakeDrive();
  await client().create(root, { ...draft, text: '' });
  assert.equal(state.bytes.length, 0);
});

test('绝不为同一 POST 刷新后重发，失败只暴露固定业务错误', async () => {
  let postAttempts = 0;
  let refresh = 0;
  const transport = createDriveCreateRemote({
    getAccessToken: async ({ forceRefresh } = {}) => { if (forceRefresh) refresh += 1; return 'synthetic-user'; },
    fetcher: async (url, request) => {
      if (request.method === 'POST') {
        postAttempts += 1;
        return new Response('private OAuth contents', { status: 401 });
      }
      if (url.pathname === rootPath) return Response.json({ id: root, mimeType: 'application/vnd.google-apps.folder',
        isAppAuthorized: true, capabilities: { canAddChildren: true } });
      return new Response(null, { status: 404 });
    },
  });
  await assert.rejects(transport.create(root, draft), error => error.status === 401 && !error.message.includes('private'));
  assert.equal(postAttempts, 1);
  assert.equal(refresh, 0);
});
