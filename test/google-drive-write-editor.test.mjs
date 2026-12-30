import assert from 'node:assert/strict';
import test from 'node:test';
import { createWriteEditor } from '../src/integrations/google-drive/write-editor.mjs';

const root = 'linked-folder';
const path = 'authorized-file';
const mimeType = 'text/plain';
const bom = Buffer.from([0xef, 0xbb, 0xbf]);
const initialETag = 'W/"opaque+Na%2F-"';
const approvalId = 'official-approval';

function fixture({ original = '原文\n', permit = false, ancestors = [] } = {}) {
  const relativePath = [...ancestors,path].join('/');
  const stamp = (version = '4') => JSON.stringify(ancestors.map(id => [id,version,'2026-12-02T01:02:03Z']));
  const state = { clock: 1000, bytes: Buffer.from(original), version: '28', etag: initialETag,
    parentId: ancestors.at(-1) ?? root, ancestorsRevision: ancestors.length ? stamp() : undefined,
    mimeType, readOnly: false, canEdit: true, calls: [], hold: undefined, discarded: [] };
  const hooks = {};
  const approval = { id: approvalId, expiresAt: 61_000, tool: 'upload_file_revision', message: '确认上传',
    question: '允许这一次保存？', options: ['allow-once', 'deny', 'cancel'] };
  function apply(data) {
    state.bytes = Buffer.from(data.base64Content, 'base64');
    state.etag = '"applied-opaque"';
    state.version = '29';
    return { status: 'complete', revision: { id: 'revision-29', fileEtag: state.etag } };
  }
  const inspect = async (rootId, relative) => {
    state.calls.push('inspect');
    assert.deepEqual([rootId, relative], [root, relativePath]);
    await hooks.inspect?.();
    return { id: path, mimeType: state.mimeType, parents: [state.parentId], version: state.version,
      name: '草图.txt', canModifyContent: state.canEdit, readOnly: state.readOnly, trashed: false,
      isAppAuthorized: true, ancestorsRevision: state.ancestorsRevision };
  };
  const read = async (rootId, relative) => {
    state.calls.push('read');
    assert.deepEqual([rootId, relative], [root, relativePath]);
    await hooks.read?.();
    return { bytes: state.bytes, revision: state.version };
  };
  const mcp = {
    async metadata(fileId) {
      state.calls.push('metadata');
      assert.equal(fileId, path);
      return await hooks.metadata?.() ?? { id: fileId, parentId: state.parentId, etag: state.etag, mimeType: state.mimeType,
        readOnly: state.readOnly, trashed: false, capabilities: { canEdit: state.canEdit } };
    },
    async upload(data) {
      state.calls.push({ upload: data });
      const response = await hooks.upload?.(data, apply);
      if (response !== undefined) return response;
      if (!permit) return apply(data);
      state.hold = data;
      return { status: 'approval-required', approval };
    },
    async respond(args) {
      state.calls.push({ respond: args });
      assert.equal(args.approvalId, approvalId);
      const response = await hooks.respond?.(args, apply);
      if (response !== undefined) return response;
      if (args.decision === 'allow-once') return apply(state.hold);
      return { status: args.decision === 'deny' ? 'denied' : 'cancelled' };
    },
    discard(id) { state.discarded.push(id); },
  };
  return { editor: createWriteEditor({ inspect, read, mcp, now: () => state.clock }), state, hooks, approval, relativePath, stamp };
}

test('保存按原 UTF-8 BOM、换行、MIME 和 ETag 写回同一个文件，重读验证', async () => {
  const { editor, state } = fixture({ original: Buffer.concat([bom, Buffer.from('原文\r\n排版\r\n')]) });
  const { text, editToken } = await editor.open(root, path);
  assert.equal(text, '原文\n排版\n');
  assert.deepEqual(state.calls, ['inspect', 'metadata', 'read', 'metadata', 'inspect']);
  const expected = Buffer.concat([bom, Buffer.from('新稿\r\n第二行\r\n')]);
  assert.deepEqual(await editor.save(root, path, { editToken, text: '新稿\n第二行\n' }), { status: 'saved', verified: true });
  assert.deepEqual(state.bytes, expected);
  assert.deepEqual(state.calls.find(call => call.upload).upload, {
    fileId: path, contentMimeType: mimeType, etag: initialETag, base64Content: expected.toString('base64'),
  });
  assert.deepEqual(state.calls.slice(5).filter(call => typeof call === 'string'),
    ['inspect', 'metadata', 'inspect', 'inspect', 'metadata', 'read', 'metadata', 'inspect']);
  await assert.rejects(editor.save(root, path, { editToken, text: '旧会话重试' }), { status: 409 });
});

test('带 UTF-8 参数的普通文本和 JSON 保留 MIME、BOM、原换行及条件写入', async () => {
  for (const [mime, previous, draft] of [
    ['text/plain; charset=UTF-8', '原文\r\n尾行\r\n', '新稿\n尾行\n'],
    ['application/json; charset=UTF-8', '{\r\n  "文档":1\r\n}\r\n', '{\n  "文档":2\n}\n'],
    ['text/plain; title="example; charset=literal"; CHARSET="UTF-8"', '原文\r\n', '新稿\n'],
  ]) {
    const { editor, state } = fixture({ original: Buffer.concat([bom, Buffer.from(previous)]) });
    state.mimeType = mime;
    const { text, editToken, mimeType: openedMime } = await editor.open(root, path);
    assert.equal(openedMime, mime);
    assert.equal(text, previous.replaceAll('\r\n', '\n'));
    const bytes = Buffer.concat([bom, Buffer.from(draft.replaceAll('\n', '\r\n'))]);
    assert.deepEqual(await editor.save(root, path, { editToken, text: draft }), { status: 'saved', verified: true });
    assert.deepEqual(state.calls.find(call => call.upload).upload, {
      fileId: path, contentMimeType: mime, etag: initialETag, base64Content: bytes.toString('base64'),
    });
    assert.deepEqual(state.bytes, bytes);
  }
});

test('合法 MIME 的写回条件比较完整参数，畸形声明或非 UTF-8 字节仍打不开编辑', async () => {
  const { editor, state } = fixture();
  state.mimeType = 'text/plain; charset=UTF-8';
  const opened = await editor.open(root, path);
  state.mimeType = 'text/plain; charset=utf-8';
  assert.deepEqual(await editor.save(root, path, { editToken: opened.editToken, text: '本机草稿' }), { status: 'conflict' });
  for (const mime of [
    'text/plain; charset=UTF-8; CHARSET=UTF-8',
    'text/plain; charset=UTF-8; charset=windows-1252',
    'text/plain; charset="UTF-8',
    'text/plain; charset=',
    'text/plain; charset =UTF-8',
    'text/plain; charset=iso-8859-1',
  ]) {
    state.mimeType = mime;
    await assert.rejects(editor.open(root, path), { status: 415 });
  }
  state.mimeType = 'application/json; charset=UTF-8';
  state.bytes = Buffer.from([0xff]);
  await assert.rejects(editor.open(root, path), { status: 415 });
  assert.equal(state.calls.some(call => call.upload), false);
});

test('在读取中变化的 ETag、父目录、原生 Docs 或只读标记不会产生编辑令牌', async () => {
  const { editor, hooks, state } = fixture();
  let reads = 0;
  hooks.read = async () => { reads += 1; state.etag = 'changed while reading'; };
  await assert.rejects(editor.open(root, path), { status: 409 });
  assert.equal(reads, 1);
  await assert.rejects(editor.open(root, 'nested//' + path), { status: 400 });
  hooks.read = undefined;
  state.parentId = 'another-folder';
  await assert.rejects(editor.open(root, path), { status: 404 });
  state.parentId = root;
  state.mimeType = 'application/vnd.google-apps.document';
  await assert.rejects(editor.open(root, path), { status: 415 });
  state.mimeType = mimeType;
  hooks.metadata = async () => ({ id: path, mimeType, parentId: root, readOnly: true, etag: initialETag });
  await assert.rejects(editor.open(root, path), { status: 403 });
  hooks.metadata = async () => ({ id: path, mimeType, parentId: 'wrong-parent', readOnly: false, etag: initialETag });
  await assert.rejects(editor.open(root, path), { status: 409 });
  assert.equal(state.calls.some(call => call.upload), false);
});

test('MCP 省略默认的布尔字段时，仍必须明确确认编辑能力', async () => {
  const { editor, hooks, state } = fixture();
  const file = { id: path, parentId: root, mimeType, etag: initialETag };
  hooks.metadata = async () => file;
  await assert.rejects(editor.open(root, path), { status: 403 });
  file.capabilities = { canEdit: true };
  assert.equal(typeof (await editor.open(root, path)).editToken, 'string');
  file.trashed = true;
  await assert.rejects(editor.open(root, path), { status: 409 });
  file.trashed = null;
  file.readOnly = true;
  await assert.rejects(editor.open(root, path), { status: 403 });
  file.readOnly = false;
  state.canEdit = false;
  await assert.rejects(editor.open(root, path), { status: 403 });
});

test('另一文件、另一绑定、被替换或已过期的令牌，以及并发保存均不能重放', async () => {
  const { editor, state, hooks } = fixture();
  const old = await editor.open(root, path);
  const { editToken } = await editor.open(root, path);
  const text = '新草稿';
  await assert.rejects(editor.save(root, path, { editToken: old.editToken, text }), { status: 409 });
  await assert.rejects(editor.save(root, 'other-file', { editToken, text }), { status: 409 });
  await assert.rejects(editor.save('other-root', path, { editToken, text }), { status: 409 });
  let resume;
  hooks.inspect = () => new Promise(resolve => { resume = resolve; });
  const authorized = editor.save(root, path, { editToken, text });
  await assert.rejects(editor.save(root, path, { editToken, text }), { status: 409 });
  editor.clear();
  hooks.inspect = undefined;
  resume();
  assert.deepEqual(await authorized, { status: 'conflict' });
  const fresh = await editor.open(root, path);
  state.clock += 30 * 60 * 1000;
  await assert.rejects(editor.save(root, path, { editToken: fresh.editToken, text }), { status: 409 });
  assert.equal(state.calls.some(call => call.upload), false);
});

test('REST 在最后重核时发现文件已移出，或 MCP 原子拒绝过期 ETag，均保留冲突', async () => {
  const changed = fixture();
  const starting = await changed.editor.open(root, path);
  let validations = 0;
  changed.hooks.inspect = async () => { if (++validations === 2) changed.state.parentId = 'moved'; };
  assert.deepEqual(await changed.editor.save(root, path, { editToken: starting.editToken, text: '草稿' }), { status: 'conflict' });
  assert.equal(changed.state.calls.some(call => call.upload), false);

  const stale = fixture();
  const fresh = await stale.editor.open(root, path);
  stale.hooks.upload = async () => { throw Object.assign(new Error('provider details'), { status: 412 }); };
  assert.deepEqual(await stale.editor.save(root, path, { editToken: fresh.editToken, text: '草稿' }), { status: 'conflict' });
  assert.equal(stale.state.calls.filter(call => call.upload).length, 1);
});

test('未收到明确写入结果时，仅重读核对，后续手动核对也不会发送第二次写入', async () => {
  const { editor, state, hooks } = fixture();
  const { editToken } = await editor.open(root, path);
  let committed;
  hooks.upload = async (payload, apply) => {
    committed = () => apply(payload);
    throw new Error('丢失响应');
  };
  assert.deepEqual(await editor.save(root, path, { editToken, text: '已发送草稿' }), { status: 'uncertain' });
  await assert.rejects(editor.open(root, path), { status: 409 });
  await assert.rejects(editor.save(root, path, { editToken, text: '另一稿' }), { status: 409 });
  assert.deepEqual(await editor.resolve(root, path, { editToken }), { status: 'uncertain' });
  committed();
  assert.deepEqual(await editor.resolve(root, path, { editToken }), { status: 'saved', verified: true });
  assert.equal(state.calls.filter(call => call.upload).length, 1);
});

test('批准令牌绑定原草稿、原文件和 ETag，只确认一次；拒绝不会保存', async () => {
  const { editor, state, approval } = fixture({ permit: true });
  const { editToken } = await editor.open(root, path);
  const draft = '需批准草稿';
  assert.deepEqual(await editor.save(root, path, { editToken, text: draft }), { status: 'approval-required', approval });
  const authorized = { editToken, approvalId, decision: 'allow-once' };
  await assert.rejects(editor.approve(root, 'other-file', authorized), { status: 409 });
  await assert.rejects(editor.approve(root, path, { ...authorized, approvalId: 'wrong-id' }), { status: 409 });
  await assert.rejects(editor.save(root, path, { editToken, text: '替换后的草稿' }), { status: 409 });
  const first = editor.approve(root, path, authorized);
  await assert.rejects(editor.approve(root, path, authorized), { status: 409 });
  assert.deepEqual(await first, { status: 'saved', verified: true });
  assert.equal(state.bytes.toString('utf8'), draft);
  assert.equal(state.calls.filter(call => call.respond).length, 1);

  const second = await editor.open(root, path);
  await editor.save(root, path, { editToken: second.editToken, text: '拒绝此草稿' });
  assert.deepEqual(await editor.approve(root, path, { editToken: second.editToken, approvalId, decision: 'deny' }), { status: 'denied' });
  assert.equal(state.bytes.toString('utf8'), draft);
});

test('确认前文件已变化、批准过期或解除绑定时，已等待的批准不能执行', async () => {
  for (const invalidate of ['version', 'move', 'expiry', 'clear']) {
    const { editor, state } = fixture({ permit: true });
    const { editToken } = await editor.open(root, path);
    assert.equal((await editor.save(root, path, { editToken, text: '草稿' })).status, 'approval-required');
    if (invalidate === 'version') state.etag = 'new-etag';
    if (invalidate === 'move') state.parentId = 'elsewhere';
    if (invalidate === 'expiry') state.clock = 61_000;
    if (invalidate === 'clear') editor.clear();
    const decision = editor.approve(root, path, { editToken, approvalId, decision: 'allow-once' });
    if (['expiry', 'clear'].includes(invalidate)) await assert.rejects(decision, { status: 409 });
    else assert.deepEqual(await decision, { status: 'conflict' });
    assert.equal(state.calls.some(call => call.respond), false);
    assert.deepEqual(state.discarded, [approvalId]);
  }
});

test('只读降级覆盖非法 UTF-8、混合换行和读取限额；原文未变时无写入', async () => {
  for (const [original, status] of [[Buffer.from([0xc0, 0xaf]), 415], ['a\r\nb\n', 415], ['字'.repeat(150_000), 413]]) {
    const { editor } = fixture({ original });
    await assert.rejects(editor.open(root, path), { status });
  }
  const { editor, state } = fixture({ original: '第一行\r第二行' });
  const { editToken, text } = await editor.open(root, path);
  await assert.rejects(editor.save(root, path, { editToken, text: '\ud800' }), { status: 400 });
  await assert.rejects(editor.save(root, path, { editToken, text: '字'.repeat(150_000) }), { status: 413 });
  assert.deepEqual(await editor.save(root, path, { editToken, text }), { status: 'unchanged', verified: true });
  assert.equal(state.calls.some(call => call.upload), false);
});

test('嵌套写回以完整路径校验 REST，仅向 MCP 传叶子 ID 和原 ETag', async () => {
  const { editor, state, relativePath } = fixture({ ancestors:['section','drafts'],
    original:Buffer.concat([bom,Buffer.from('旧文\r\n')]) });
  const draft = await editor.open(root, relativePath);
  assert.equal(draft.text,'旧文\n');
  await assert.rejects(editor.save(root, path, { editToken:draft.editToken, text:'草稿' }), { status:409 });
  await assert.rejects(editor.save(root, 'other/drafts/' + path, { editToken:draft.editToken, text:'草稿' }), { status:409 });
  await assert.rejects(editor.save('another-root', relativePath, { editToken:draft.editToken, text:'草稿' }), { status:409 });
  for (const invalidPath of ['', 'section//'+path, 'section/../'+path, 'section\\'+path, 'section/section/'+path, root+'/'+path]) {
    await assert.rejects(editor.open(root, invalidPath), { status:400 });
  }
  const expected = Buffer.concat([bom,Buffer.from('新稿\r\n第二行')]);
  assert.deepEqual(await editor.save(root, relativePath, { editToken:draft.editToken, text:'新稿\n第二行' }),
    { status:'saved', verified:true });
  assert.deepEqual(state.bytes,expected);
  assert.deepEqual(state.calls.find(call=>call.upload).upload, {
    fileId:path, contentMimeType:mimeType, etag:initialETag, base64Content:expected.toString('base64'),
  });
});

test('嵌套目录缺少版本、父级不匹配、验收读取期间变化或权限丢失时拒绝编辑', async () => {
  const { editor, state, hooks, relativePath, stamp } = fixture({ ancestors:['section','drafts'] });
  for (const invalid of [undefined,'','[', '[["drafts","4",null],["section","4",null]]',
    '[["section",null,null],["drafts","4",null]]', '[["section","invalid",null],["drafts","4",null]]']) {
    state.ancestorsRevision = invalid;
    await assert.rejects(editor.open(root,relativePath),{ status:409 });
  }
  assert.equal(state.calls.some(call=>call==='metadata'),false);
  state.ancestorsRevision = stamp();
  hooks.metadata = async () => ({ id:path, mimeType, parentId:root, readOnly:false, etag:initialETag });
  await assert.rejects(editor.open(root,relativePath),{ status:409 });
  hooks.metadata = undefined;
  hooks.read = () => { state.ancestorsRevision=stamp('7'); };
  await assert.rejects(editor.open(root,relativePath),{ status:409 });
  hooks.read = undefined;
  state.canEdit = false;
  await assert.rejects(editor.open(root,relativePath),{ status:403 });
});

test('首次发送前或 Google 批准期间祖先变化时拒绝写回并作废批准', async () => {
  const first = fixture({ ancestors:['section','drafts'] });
  const direct = await first.editor.open(root,first.relativePath);
  let checks = 0;
  first.hooks.inspect = () => { if (++checks===2) first.state.ancestorsRevision=first.stamp('8'); };
  assert.deepEqual(await first.editor.save(root,first.relativePath,{ editToken:direct.editToken,text:'新稿' }),{ status:'conflict' });
  assert.equal(first.state.calls.some(call=>call.upload),false);

  const held = fixture({ ancestors:['section','drafts'],permit:true });
  const pending = await held.editor.open(root,held.relativePath);
  assert.equal((await held.editor.save(root,held.relativePath,{ editToken:pending.editToken,text:'待批准' })).status,'approval-required');
  held.state.ancestorsRevision=held.stamp('32');
  assert.deepEqual(await held.editor.approve(root,held.relativePath,{ editToken:pending.editToken,approvalId,decision:'allow-once' }),
    { status:'conflict' });
  assert.deepEqual(held.state.discarded,[approvalId]);
  assert.equal(held.state.calls.some(call=>call.respond),false);
});

test('写入结果不明且祖先已经变化时保留未确认状态，即使草稿字节相同也不重发', async () => {
  const { editor,state,hooks,relativePath,stamp } = fixture({ ancestors:['section','drafts'] });
  const { editToken } = await editor.open(root,relativePath);
  hooks.upload = async (upload,apply) => {
    apply(upload);
    state.ancestorsRevision=stamp('17');
    throw new Error('应答丢失');
  };
  assert.deepEqual(await editor.save(root,relativePath,{ editToken,text:'可能已收到' }),{ status:'uncertain' });
  assert.equal(state.bytes.toString('utf8'),'可能已收到');
  assert.deepEqual(await editor.resolve(root,relativePath,{ editToken }),{ status:'uncertain' });
  await assert.rejects(editor.save(root,relativePath,{ editToken,text:'再次发送' }),{ status:409 });
  assert.equal(state.calls.filter(call=>call.upload).length,1);
  assert.equal(state.calls.filter(call=>call==='read').length,1);
});
