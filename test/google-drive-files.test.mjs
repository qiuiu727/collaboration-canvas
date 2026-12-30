import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDriveFiles, pathIds } from '../src/integrations/google-drive/files.mjs';

const folderType = 'application/vnd.google-apps.folder';
const docType = 'application/vnd.google-apps.document';
const shortcutType = 'application/vnd.google-apps.shortcut';
const root = { id: 'picked-folder', name: '已选文件夹' };

function item(id, details = {}) {
  return { id, name: id, mimeType: 'text/plain', parents: [root.id], trashed: false, isAppAuthorized: true, version: '17', ...details };
}

function folder(details = {}) {
  return item(root.id, { name: root.name, mimeType: folderType, parents: ['another-parent'], ...details });
}

function harness(handle, getAccessToken = async () => 'test-access') {
  const calls = [];
  const adapter = createDriveFiles({ getAccessToken, fetcher: async (url, options) => {
    assert.equal(url.origin, 'https://www.googleapis.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.match(options.headers.Authorization, /^Bearer /u);
    assert.ok(options.signal instanceof AbortSignal);
    const call = { path: url.pathname, query: Object.fromEntries(url.searchParams), authorization: options.headers.Authorization };
    calls.push(call);
    return handle(call);
  } });
  return { adapter, calls };
}

const json = (data, status = 200) => Response.json(data, { status });
const files = '/drive/v3/files';
const get = id => files + '/' + id;

test('分页列出所选共享文件夹中已授权的后裔，重名使用不同 Drive ID', async () => {
  const raw = [
    [item('doc-a', { name: '设计 & 说明.md' }), item('sub', { name: '子目录', mimeType: folderType }),
      item('unapproved', { isAppAuthorized: false }), item('old', { trashed: true }),
      item('link', { mimeType: shortcutType, shortcutDetails: { targetId: 'outside' } })],
    [item('doc-b', { name: '设计 & 说明.md' }), item('outside', { parents: ['bad-parent'] }),
      item('large', { size: String(384 * 1024 + 1) }), item('locked', { capabilities: { canDownload: false } }),
      item('binary', { mimeType: 'image/png' })],
  ];
  const { adapter, calls } = harness(call => {
    if (call.path === get(root.id)) return json(folder({ driveId: 'shared-1' }));
    assert.equal(call.path, files);
    assert.equal(call.query.q, "'picked-folder' in parents and trashed = false");
    assert.equal(call.query.corpora, 'drive');
    assert.equal(call.query.driveId, 'shared-1');
    assert.equal(call.query.includeItemsFromAllDrives, 'true');
    assert.equal(call.query.supportsAllDrives, 'true');
    assert.match(call.query.fields, /isAppAuthorized/u);
    if (!call.query.pageToken) return json({ files: raw[0], nextPageToken: 'cursor-next' });
    assert.equal(call.query.pageToken, 'cursor-next');
    return json({ files: raw[1] });
  });
  assert.deepEqual(await adapter.folder(root.id), root);
  const view = await adapter.list(root, '');
  assert.equal(view.truncated, false);
  assert.equal(view.relative, '');
  assert.deepEqual(view.entries.filter(entry => entry.directory).map(entry => entry.path), ['sub']);
  assert.deepEqual(view.entries.filter(entry => entry.previewable).map(entry => [entry.name, entry.path]),
    [['设计 & 说明.md', 'doc-a'], ['设计 & 说明.md', 'doc-b']]);
  assert.equal(view.entries.every(entry => !entry.editable), true);
  assert.equal(view.entries.length, 6);
  assert.equal(calls.filter(call => call.path === files).length, 2);
  assert.equal(calls.some(call => /outside|shortcut/u.test(call.path)), false);
  assert.equal(adapter.write, undefined);
});

test('目录游标无效时丢弃旧列表并从同一目录重新读取一次', async () => {
  let firstPages = 0;
  const { adapter, calls } = harness(call => {
    if (call.path === get(root.id)) return json(folder());
    if (call.query.pageToken === 'expired') return json({ error: { message: '远程错误正文' } }, 400);
    firstPages += 1;
    if (firstPages === 1) return json({ files: [item('old')], nextPageToken: 'expired' });
    return json({ files: [item('new')], incompleteSearch: true });
  });
  const view = await adapter.list(root, '');
  assert.deepEqual(view.entries.map(entry => entry.path), ['new']);
  assert.equal(view.truncated, true);
  assert.equal(calls.filter(call => call.path === files).length, 3);
  assert.ok(calls.filter(call => call.path === files).every(call => call.query.corpora === 'user' && call.query.q.includes(root.id)));
});

test('嵌套普通文件用 media 读取，Google 文档按 text/plain 导出并保持只读', async () => {
  const nested = item('sub', { mimeType: folderType });
  const blob = item('blob-1', { parents: [nested.id], name: '题目.txt', mimeType: 'application/octet-stream' });
  const doc = item('doc-1', { parents: [nested.id], mimeType: docType, size: '9000000' });
  const { adapter, calls } = harness(call => {
    if (call.path === get(root.id)) return json(folder());
    if (call.path === get(nested.id)) return json(nested);
    if (call.path === get(blob.id)) {
      if (call.query.alt !== 'media') return json(blob);
      assert.equal(call.query.supportsAllDrives, 'true');
      return new Response('\uFEFF你好\r\n第二行 ');
    }
    if (call.path === get(doc.id)) {
      assert.equal(call.query.alt, undefined);
      return json(doc);
    }
    assert.equal(call.path, get(doc.id) + '/export');
    assert.deepEqual(call.query, { mimeType: 'text/plain' });
    return new Response('原生文档纯文本');
  });
  assert.deepEqual(await adapter.read(root, nested.id + '/' + blob.id), { text: '你好\r\n第二行 ', revision: blob.version, editable: false });
  assert.deepEqual(await adapter.read(root, nested.id + '/' + doc.id), { text: '原生文档纯文本', revision: doc.version, editable: false });
  assert.equal(calls.filter(call => call.query.alt === 'media').length, 1);
  assert.equal(calls.filter(call => call.path.endsWith('/export')).length, 1);
  assert.equal(calls.filter(call => call.path === get(nested.id)).length, 4);
});

test('按 MIME 主类型预览文本，写回预检保留完整声明并拒绝歧义字符集', async () => {
  const mimeTypes = new Map([
    ['plain', 'text/plain; charset=UTF-8'],
    ['json', 'application/json; charset="UTF-8"'],
    ['duplicate', 'text/plain; charset=UTF-8; Charset=UTF-8'],
    ['conflicting', 'text/plain; charset=UTF-8; CHARSET=iso-8859-1'],
    ['malformed', 'text/plain; charset="UTF-8'],
    ['other', 'text/plain; charset=iso-8859-1'],
  ]);
  const { adapter } = harness(call => {
    if (call.path === get(root.id)) return json(folder());
    if (call.query.alt === 'media') return new Response('\uFEFF原文\r\n');
    const id = call.path.split('/').at(-1);
    assert.ok(mimeTypes.has(id));
    return json(item(id, { mimeType: mimeTypes.get(id), capabilities: { canModifyContent: true } }));
  });
  for (const [id, mimeType] of mimeTypes) {
    assert.equal((await adapter.read(root, id)).text, '原文\r\n');
    if (id === 'plain' || id === 'json') assert.equal((await adapter.inspectWrite(root, id)).mimeType, mimeType);
    else await assert.rejects(adapter.inspectWrite(root, id), { status: 415 });
  }
});

test('嵌套写回预检逐级检查单独授权的真实父目录并返回中间目录版本', async () => {
  const modifiedTime = '2026-12-01T15:02:00Z';
  let upper = item('upper', { mimeType: folderType, version: '9', modifiedTime });
  let lower = item('lower', { mimeType: folderType, parents: [upper.id], version: undefined });
  let leaf = item('leaf', { parents: [lower.id], capabilities: { canModifyContent: true } });
  const direct = item('direct', { capabilities: { canModifyContent: true } });
  const { adapter, calls } = harness(call => {
    assert.equal(call.query.alt, undefined);
    const entries = [folder(), upper, lower, leaf, direct];
    const match = entries.find(entry => get(entry.id) === call.path);
    assert.ok(match, call.path);
    return json(match);
  });
  const nestedPath = 'upper/lower/leaf';
  assert.deepEqual(pathIds(nestedPath, root.id), ['upper', 'lower', 'leaf']);
  assert.deepEqual(await adapter.inspectWrite(root, nestedPath), {
    id: leaf.id, name: leaf.name, parents: [lower.id], mimeType: 'text/plain', canModifyContent: true,
    version: leaf.version, size: undefined, ancestorsRevision: JSON.stringify([[upper.id, '9', modifiedTime], [lower.id, null, null]]),
  });
  assert.equal((await adapter.inspectWrite(root, 'direct')).ancestorsRevision, '');
  const initialCalls = calls.length;
  for (const invalid of ['', 'upper/./leaf', 'upper/upper/leaf', root.id + '/leaf']) {
    await assert.rejects(adapter.inspectWrite(root, invalid), { status: 400 });
  }
  assert.equal(calls.length, initialCalls);
  const resolved = upper;
  upper = { ...upper, isAppAuthorized: false };
  await assert.rejects(adapter.inspectWrite(root, nestedPath), { status: 403 });
  upper = { ...resolved, mimeType: shortcutType };
  await assert.rejects(adapter.inspectWrite(root, nestedPath), { status: 415 });
  upper = resolved;
  lower = { ...lower, parents: [upper.id, 'outside'] };
  await assert.rejects(adapter.inspectWrite(root, nestedPath), { status: 404 });
  lower = { ...lower, parents: [upper.id] };
  leaf = { ...leaf, isAppAuthorized: false };
  await assert.rejects(adapter.inspectWrite(root, nestedPath), { status: 403 });
  leaf = { ...leaf, isAppAuthorized: true, mimeType: docType };
  await assert.rejects(adapter.inspectWrite(root, nestedPath), { status: 415 });
});

test('不读被移出、回收、未授权和快捷方式目标的文件内容', async () => {
  const { adapter, calls } = harness(call => {
    if (call.path === get(root.id)) return json(folder());
    if (call.path === get('moved')) return json(item('moved', { parents: ['outside'] }));
    if (call.path === get('trashed')) return json(item('trashed', { trashed: true }));
    if (call.path === get('hidden')) return json(item('hidden', { isAppAuthorized: false }));
    if (call.path === get('shortcut')) return json(item('shortcut', { mimeType: shortcutType, shortcutDetails: { targetId: 'outside' } }));
    assert.fail('不应请求目标内容或快捷方式的真实对象');
  });
  for (const [id, status] of [['moved', 404], ['trashed', 404], ['hidden', 403], ['shortcut', 415]]) {
    await assert.rejects(adapter.read(root, id), { status });
  }
  const previousRequests = calls.length;
  for (const invalid of ['sub/../outside', 'sub//outside', 'K', '', root.id + '/outside']) {
    await assert.rejects(adapter.read(root, invalid), { status: 400 });
  }
  assert.equal(calls.length, previousRequests);
  assert.ok(calls.every(call => !call.query.alt && !call.path.endsWith('/export')));
});

test('放弃读取期间被移动或改动的结果', async () => {
  let moved = false;
  let data = item('text-a', { parents: ['sub'] });
  let ancestor = item('sub', { mimeType: folderType });
  const { adapter } = harness(call => {
    if (call.path === get(root.id)) return json(folder());
    if (call.path === get('sub')) return json(ancestor);
    if (!call.query.alt) return json(data);
    if (moved) ancestor = { ...ancestor, parents: ['external'] };
    else data = { ...data, version: '18' };
    return new Response('不可返回的读取结果');
  });
  await assert.rejects(adapter.read(root, 'sub/text-a'), { status: 409 });
  moved = true;
  await assert.rejects(adapter.read(root, 'sub/text-a'), { status: 404 });
});

test('子文件夹在分页查询时移出已授权根，则不返回列表', async () => {
  let linked = item('sub', { mimeType: folderType });
  const { adapter } = harness(call => {
    if (call.path === get(root.id)) return json(folder());
    if (call.path === get('sub')) return json(linked);
    assert.equal(call.query.q, "'sub' in parents and trashed = false");
    linked = { ...linked, parents: ['outside'] };
    return json({ files: [item('nested', { parents: ['sub'] })] });
  });
  await assert.rejects(adapter.list(root, 'sub'), { status: 404 });
});

test('仅在遇到 401 时刷新一次，错误输出不转发供应商正文', async () => {
  const refreshes = [];
  let expiredAgain = false;
  const { adapter, calls } = harness(call => {
    if (call.authorization === 'Bearer expired' || expiredAgain && call.path === get('child')) {
      return json({ message: 'remote-response-token' }, 401);
    }
    return json(call.path === get(root.id) ? folder() : item('child'));
  }, async options => {
    refreshes.push(options?.forceRefresh === true);
    return options?.forceRefresh ? 'valid' : 'expired';
  });
  assert.deepEqual(await adapter.folder(root.id), root);
  assert.deepEqual(refreshes, [false, true]);
  expiredAgain = true;
  await assert.rejects(adapter.read(root, 'child'), error => error.status === 401 && !error.message.includes('remote-response-token'));
  assert.deepEqual(refreshes, [false, true, false, true]);
  assert.equal(calls.at(-1).authorization, 'Bearer valid');
});

test('超长预检、实际流大小和非法 UTF-8 或 NUL 都会拒绝预览', async () => {
  const limit = 384 * 1024;
  const { adapter, calls } = harness(call => {
    if (call.path === get(root.id)) return json(folder());
    const id = call.path.split('/').at(-1);
    if (!call.query.alt) return json(item(id, id === 'big' ? { size: String(limit + 1) } : {}));
    if (id === 'header') return new Response(new Uint8Array(1), { headers: { 'content-length': String(limit + 1) } });
    if (id === 'stream') return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.alloc(limit));
      controller.enqueue(Buffer.from('多一个字节'));
      controller.close();
    } }));
    if (id === 'binary') return new Response(Uint8Array.of(0xFF));
    return new Response('文字\0模拟二进制');
  });
  for (const id of ['big', 'header', 'stream']) await assert.rejects(adapter.read(root, id), { status: 413 });
  for (const id of ['binary', 'nul']) await assert.rejects(adapter.read(root, id), { status: 415 });
  assert.ok(!calls.some(call => call.path === get('big') && call.query.alt));
});
