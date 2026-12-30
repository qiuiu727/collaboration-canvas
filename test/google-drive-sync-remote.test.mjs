import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createSyncRemote } from '../src/integrations/google-drive/sync-remote.mjs';

const key = 'canvas-78a';
const id = 'snapshot-001';
const origin = 'https://www.googleapis.com';
const space = 'appDataFolder';
const itemPath = '/drive/v3/files/' + id;
const upload = '/upload/drive/v3/files';
const date = '2026-12-03T09:32:00.000Z';
const envelope = { parents: ['snapshot-parent-A', 'snapshot-parent-B'], snapshot: { goal: '协作画布' }, date };
const serialized = JSON.stringify(envelope);
const snapshotLimit = 4.5 * 1024 * 1024;

function sha(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function metadata(itemId = id, parents = envelope.parents, bytes = serialized) {
  const appProperties = { format: 'canvas-project-v1', key, sha: sha(bytes) };
  for (const [index, parent] of parents.entries()) appProperties['p' + index] = parent;
  return { id: itemId, mimeType: 'application/json', spaces: [space], trashed: false, appProperties };
}

function remote(fetcher) {
  return createSyncRemote({ fetcher, getAccessToken: async () => 'synthetic-drive-token' });
}

test('从应用空间预留 ID，按官方 multipart/related 原样创建 UTF-8 JSON', async () => {
  const calls = [];
  const adapter = remote(async (url, request) => {
    calls.push(request.method);
    assert.equal(url.origin, origin);
    assert.equal(request.redirect, 'error');
    assert.ok(request.signal instanceof AbortSignal);
    assert.equal(request.headers.Authorization, 'Bearer synthetic-drive-token');
    if (url.pathname.endsWith('/generateIds')) {
      assert.equal(request.method, 'GET');
      assert.equal(request.body, undefined);
      assert.deepEqual(Object.fromEntries(url.searchParams), { count: '1', space, type: 'files' });
      return Response.json({ ids: [id], space });
    }
    assert.equal(url.pathname, upload);
    assert.equal(url.searchParams.get('uploadType'), 'multipart');
    assert.equal(request.method, 'POST');
    const boundary = request.headers['Content-Type'].match(/^multipart\/related; boundary=(\w+)$/u)[1];
    const parts = request.body.toString('utf8').split('--' + boundary);
    assert.deepEqual(parts.slice(3), ['--\r\n']);
    const partHeaders = '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n';
    assert.ok(parts[1].startsWith(partHeaders));
    assert.deepEqual(JSON.parse(parts[1].slice(partHeaders.length)), {
      id, name: 'canvas-project-snapshot.json', mimeType: 'application/json', parents: [space],
      appProperties: metadata().appProperties,
    });
    assert.equal(parts[2], partHeaders + serialized + '\r\n');
    return Response.json({ id }, { status: 201 });
  });
  assert.equal(await adapter.reserve(), id);
  assert.deepEqual(await adapter.put(key, id, envelope), { id, reused: false });
  assert.deepEqual(calls, ['GET', 'POST']);
});

test('同一预留 ID 的 409 仅在同一空间、项目和原始字节一致时确认复用', async () => {
  let remoteBytes = serialized;
  let item = metadata();
  const calls = [];
  const adapter = remote(async (url, { method }) => {
    calls.push([method, url.pathname, url.searchParams.get('alt')]);
    if (url.pathname === upload) return new Response('不应暴露的响应', { status: 409 });
    if (url.searchParams.get('alt') === 'media') return new Response(remoteBytes);
    return Response.json(item);
  });
  assert.deepEqual(await adapter.put(key, id, envelope), { id, reused: true });
  assert.deepEqual(calls, [['POST', upload, null], ['GET', itemPath, null], ['GET', itemPath, 'media']]);

  // 内容能解析为相同 JSON 也不能用另一个字节串确认重试成功。
  remoteBytes = serialized + '\n';
  item = metadata(id, envelope.parents, remoteBytes);
  await assert.rejects(adapter.put(key, id, envelope), { status: 409 });
  for (const other of [{ ...item, spaces: ['drive'] }, { ...item, trashed: true },
    { ...item, appProperties: { ...item.appProperties, key: 'another-project' } }]) {
    item = other;
    calls.length = 0;
    await assert.rejects(adapter.put(key, id, envelope), { status: 409 });
    assert.deepEqual(calls, [['POST', upload, null], ['GET', itemPath, null]]);
  }
});

test('列表完整分页，包括空中间页及同一祖先派生出的两个分支，仅请求索引', async () => {
  const other = 'snapshot-sibling';
  const pages = [
    { files: [metadata()], nextPageToken: 'page2' },
    { nextPageToken: 'page3' },
    { files: [metadata(other)] },
  ];
  const cursors = [];
  const adapter = remote(async (url, { method }) => {
    assert.equal(method, 'GET');
    assert.equal(url.pathname, '/drive/v3/files');
    assert.equal(url.searchParams.get('spaces'), space);
    assert.equal(url.searchParams.get('corpora'), 'user');
    assert.match(url.searchParams.get('q'), /trashed = false.*appProperties.*'canvas-78a'/u);
    assert.equal(url.searchParams.has('alt'), false);
    cursors.push(url.searchParams.get('pageToken'));
    return Response.json(pages.shift());
  });
  assert.deepEqual(await adapter.list(key), [{ id, parents: envelope.parents }, { id: other, parents: envelope.parents }]);
  assert.deepEqual(cursors, [null, 'page2', 'page3']);
});

test('部分列表、分页重复及错误父索引均显式失败', async () => {
  await assert.rejects(remote(async () => Response.json({ incompleteSearch: true })).list(key), { status: 409 });
  await assert.rejects(remote(async () => Response.json({ nextPageToken: 'same' })).list(key), { status: 409 });
  await assert.rejects(remote(async () => Response.json({ files: [metadata(), metadata()] })).list(key), { status: 409 });
  let pages = 0;
  await assert.rejects(remote(async () => Response.json({ nextPageToken: String(++pages) })).list(key), { status: 409 });
  assert.equal(pages, 8);
  const item = metadata();
  delete item.appProperties.p0;
  await assert.rejects(remote(async () => Response.json({ files: [item] })).list(key), { status: 502 });
});

test('单快照读取核对媒体摘要、索引父节点与下载大小', async () => {
  let item = metadata();
  let bytes = serialized;
  let reads = 0;
  const adapter = remote(async (url) => {
    if (!url.searchParams.has('alt')) return Response.json(item);
    reads += 1;
    assert.equal(url.searchParams.get('alt'), 'media');
    return new Response(bytes);
  });
  assert.deepEqual(await adapter.read(key, id), envelope);
  item.appProperties.p0 = 'another-parent';
  await assert.rejects(adapter.read(key, id), { status: 502 });
  item = metadata();
  bytes = serialized + '\n';
  await assert.rejects(adapter.read(key, id), { status: 409 });
  item.size = String(snapshotLimit + 1);
  await assert.rejects(adapter.read(key, id), { status: 413 });
  assert.equal(reads, 3);
  delete item.size;
  bytes = '字'.repeat(snapshotLimit / 3 + 1);
  await assert.rejects(adapter.read(key, id), { status: 413 });
});

test('限制 401 刷新次数并用固定错误，不暴露服务正文或凭据', async () => {
  const requests = [];
  const tokenCalls = [];
  const adapter = createSyncRemote({
    getAccessToken: async options => {
      tokenCalls.push(options);
      return options?.forceRefresh ? 'fresh-secret' : 'initial-secret';
    },
    fetcher: async (_url, request) => {
      requests.push(request.headers.Authorization);
      return new Response('private remote body', { status: 401 });
    },
  });
  await assert.rejects(adapter.list(key), error => error.status === 401 && !/secret|private/u.test(error.message));
  assert.deepEqual(tokenCalls, [undefined, { forceRefresh: true }]);
  assert.deepEqual(requests, ['Bearer initial-secret', 'Bearer fresh-secret']);
  await assert.rejects(remote(async () => { throw new Error('detailed network secret'); }).list(key),
    error => error.status === 502 && !error.message.includes('secret'));
});

test('在发请求前拒绝非法命名、重复或自身父节点和超限上传', async () => {
  const adapter = remote(async () => assert.fail('输入无效时不应发请求'));
  await assert.rejects(adapter.list("key' or 'leak"), { status: 400 });
  await assert.rejects(adapter.read(key, '../root'), { status: 400 });
  await assert.rejects(adapter.put(key, id, { ...envelope, parents: [id] }), { status: 400 });
  await assert.rejects(adapter.put(key, id, { ...envelope, parents: ['parent', 'parent'] }), { status: 400 });
  await assert.rejects(adapter.put(key, id, { ...envelope, snapshot: { goal: '字'.repeat(snapshotLimit / 3 + 1) } }), { status: 413 });
});

test('120 个最长会话分工含需转义字符时仍能在 multipart 上限内上传', async () => {
  const text = '\u0001'.repeat(6000);
  const roles = Array.from({ length: 120 }, (_, index) => ({ id: 'session-' + index, text }));
  const large = { ...envelope, snapshot: { goal: '协作画布', roles, progress: '未开始' } };
  assert.ok(Buffer.byteLength(JSON.stringify(large)) > 4_320_000);
  const adapter = remote(async (url, request) => {
    assert.equal(url.pathname, upload);
    assert.ok(request.body.length < 5_000_000);
    return Response.json({ id });
  });
  assert.deepEqual(await adapter.put(key, id, large), { id, reused: false });
});
