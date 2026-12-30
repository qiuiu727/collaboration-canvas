import assert from 'node:assert/strict';
import test from 'node:test';
import { createDriveWriteMcp } from '../src/integrations/google-drive/write-mcp.mjs';

const url = 'https://drivemcp.googleapis.com/mcp/v1';
const accessToken = 'isolated.dummy-token';
const fileId = 'exampleFile_42';
const contentMimeType = 'text/plain';
const etag = ' W/"opaque+旧" ';
const requestState = ' { "elicitationId": "fixture", "requestBinding": "exact%2BoPaQuE" } ';
const base64Content = Buffer.from('\uFEFF修改后\r\n', 'utf8').toString('base64');
const upload = { accessToken, fileId, contentMimeType, etag, base64Content };

function response(call, result) {
  return Response.json({ jsonrpc: '2.0', id: call.id, result });
}

function completedFile(fields = {}) {
  return { resultType: 'complete', structuredContent: {
    id: fileId, etag, mimeType: contentMimeType, title: '示例.txt', parentId: 'folder01',
    capabilities: { canEdit: true }, readOnly: false, trashed: false, ...fields,
  } };
}

function completedRevision() {
  return { resultType: 'complete', content: [{ type: 'text', text: JSON.stringify({
    id: 'next-revision', fileEtag: 'next+,version', mimeType: contentMimeType, modifiedTime: '2026-12-03T10:00:00Z',
  }) }] };
}

function inputRequired() {
  return { resultType: 'input_required', requestState, inputRequests: {
    approval_choice: {
      method: 'elicitation/create',
      params: {
        mode: 'form', message: '原位保存 **示例.txt**',
        requestedSchema: { type: 'object', required: ['approval_choice'], properties: {
          approval_choice: {
            type: 'string', title: '是否仅允许本次操作？',
            enum: ['ALLOW_AUDIENCE_ALWAYS', 'ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'],
            enumNames: ['总是允许范围', '允许一次', '总是允许工具', '不允许'],
          },
        } },
      },
    },
  } };
}

function stub(t, ...steps) {
  const calls = [];
  const client = createDriveWriteMcp({ clientVersion: '9.8.7', async fetcher(actual, options) {
    assert.equal(actual, url);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer ' + accessToken);
    assert.equal(options.headers['MCP-Protocol-Version'], '2026-07-28');
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.equal(options.headers.Accept, 'application/json, text/event-stream');
    const call = JSON.parse(options.body);
    calls.push(call);
    assert.equal(call.jsonrpc, '2.0');
    assert.equal(call.method, 'tools/call');
    assert.deepEqual(call.params._meta, {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: '协作画布', version: '9.8.7' },
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
    });
    const step = steps.shift();
    assert.ok(step, '测试期间发送了多余的 Google 请求');
    return step(call);
  } });
  t.after(() => client.close());
  return { client, calls };
}

test('固定端点读取元数据并保留原样版本，不输出附带文件内容', async t => {
  const { client, calls } = stub(t, call => response(call, completedFile({ contentSnippet: '不应返回' })));
  assert.deepEqual(await client.getFileMetadata({ accessToken, fileId }), { status: 'complete', file: {
    id: fileId, etag, mimeType: contentMimeType, title: '示例.txt', parentId: 'folder01',
    canEdit: true, readOnly: false, trashed: false,
  } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.name, 'get_file_metadata');
  assert.deepEqual(calls[0].params.arguments, { fileId, excludeContentSnippets: true });
});

test('从保持开启的 SSE 流读取完整事件并忽略其他调用', async t => {
  let cancelled = false;
  const { client } = stub(t, call => {
    const payload = JSON.stringify({ jsonrpc: '2.0', id: call.id, result: completedFile() });
    const wrong = JSON.stringify({ jsonrpc: '2.0', id: 'unrelated', result: completedFile({ etag: 'wrong' }) });
    const firstComma = payload.indexOf(',') + 1;
    const messages = ': heartbeat\r\n\r\ndata: ' + wrong + '\r\n\r\nevent: message\r\ndata: '
      + payload.slice(0, firstComma) + '\r\ndata: ' + payload.slice(firstComma) + '\r\n\r\n';
    const octets = Buffer.from(messages, 'utf8');
    return new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < octets.length; i += 3) controller.enqueue(octets.slice(i, i + 3));
      },
      cancel() { cancelled = true; },
    }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  });
  const result = await client.getFileMetadata({ accessToken, fileId });
  assert.equal(result.file.etag, etag);
  assert.equal(cancelled, true);
});

test('获得明确许可前不续发，许可严格按原参数和受众重放一次', async t => {
  const { client, calls } = stub(t, call => response(call, inputRequired()), call => response(call, completedRevision()));
  const waiting = await client.uploadFileRevision(upload);
  assert.equal(calls.length, 1);
  assert.equal(waiting.status, 'approval-required');
  assert.equal(waiting.approval.tool, 'upload_file_revision');
  assert.equal(waiting.approval.question, '是否仅允许本次操作？');
  assert.ok(waiting.approval.expiresAt > Date.now());
  assert.deepEqual(waiting.approval.options, [{ value: 'allow-once', label: '允许一次' }, { value: 'deny', label: '不允许' }]);
  assert.equal(JSON.stringify(waiting).includes('exact%2BoPaQuE'), false);
  assert.equal(JSON.stringify(waiting).includes(accessToken), false);
  assert.equal(calls[0].params.requestState, undefined);
  const permit = { accessToken, approvalId: waiting.approval.id, decision: 'allow-once' };
  await assert.rejects(() => client.respondToApproval({ ...permit, accessToken: 'different' }), { status: 410 });
  await assert.rejects(() => client.respondToApproval({ ...permit, decision: 'ALLOW_TOOL_ALWAYS' }), { status: 400 });
  const [approved, duplicate] = await Promise.allSettled([client.respondToApproval(permit),
    client.respondToApproval(permit)]);
  assert.equal(duplicate.reason.status, 410);
  assert.deepEqual(approved.value, { status: 'complete', revision: {
    id: 'next-revision', fileEtag: 'next+,version', mimeType: contentMimeType, modifiedTime: '2026-12-03T10:00:00Z',
  } });
  assert.equal(calls.length, 2);
  const initial = calls[0].params;
  const replay = calls[1].params;
  assert.notEqual(calls[0].id, calls[1].id);
  assert.equal(initial.name, replay.name);
  assert.deepEqual(initial.arguments, { fileId, contentMimeType, etag, base64Content });
  assert.deepEqual(replay.arguments, initial.arguments);
  assert.equal(replay.requestState, requestState);
  assert.deepEqual(replay.inputResponses, { approval_choice: {
    action: 'accept', content: { approval_choice: 'ALLOW_ONCE' },
  } });
});

test('元数据也能等待用户允许，并返回正确的权限标记', async t => {
  const { client } = stub(t, call => response(call, inputRequired()), call => {
    assert.equal(call.params.name, 'get_file_metadata');
    return response(call, completedFile({ readOnly: true, trashed: true, capabilities: { canEdit: false } }));
  });
  const waiting = await client.getFileMetadata({ accessToken, fileId });
  const result = await client.respondToApproval({ accessToken, approvalId: waiting.approval.id, decision: 'allow-once' });
  assert.equal(result.file.readOnly, true);
  assert.equal(result.file.trashed, true);
  assert.equal(result.file.canEdit, false);
});

test('明确拒绝和取消在服务端终止原操作', async t => {
  const deniedResult = { resultType: 'complete', isError: true, content: [{ type: 'text', text: '用户拒绝本次操作' }] };
  const { client, calls } = stub(t, call => response(call, inputRequired()), call => response(call, deniedResult),
    call => response(call, inputRequired()), call => response(call, deniedResult));
  const refused = await client.uploadFileRevision(upload);
  assert.deepEqual(await client.respondToApproval({
    accessToken, approvalId: refused.approval.id, decision: 'deny',
  }), { status: 'denied' });
  assert.deepEqual(calls[1].params.inputResponses, {
    approval_choice: { action: 'accept', content: { approval_choice: 'DENY_ONCE' } },
  });
  const cancelled = await client.uploadFileRevision(upload);
  assert.deepEqual(await client.respondToApproval({
    accessToken, approvalId: cancelled.approval.id, decision: 'cancel',
  }), { status: 'cancelled' });
  assert.deepEqual(calls[3].params.inputResponses, { approval_choice: { action: 'cancel' } });
});

test('未知表单、永久许可选项以及 URL 确认不能替代一次性许可', async t => {
  const asUrl = inputRequired();
  asUrl.inputRequests.approval_choice.params.mode = 'url';
  asUrl.inputRequests.approval_choice.params.url = 'https://untrusted.invalid/request';
  const onlyPersistent = inputRequired();
  const field = onlyPersistent.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice;
  field.enum = ['ALLOW_TOOL_ALWAYS', 'DENY_ONCE'];
  field.enumNames = ['总是允许', '不允许'];
  const unknown = inputRequired();
  unknown.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice.enum[0] = 'ALLOW_OTHER';
  const { client, calls } = stub(t, ...[asUrl, onlyPersistent, unknown].map(result => call => response(call, result)));
  for (let i = 0; i < 3; i += 1) await assert.rejects(() => client.uploadFileRevision(upload), { code: 'drive-mcp-approval' });
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => !call.params.inputResponses));
});

test('同一待办后续拒绝重新发起许可，主动丢弃和关闭后不能再继续', async t => {
  const { client, calls } = stub(t, ...Array.from({ length: 4 }, () => call => response(call, inputRequired())));
  const first = await client.uploadFileRevision(upload);
  const permit = { accessToken, approvalId: first.approval.id, decision: 'allow-once' };
  await assert.rejects(() => client.respondToApproval(permit), { code: 'drive-mcp-approval' });
  await assert.rejects(() => client.respondToApproval(permit), { status: 410 });
  const second = await client.uploadFileRevision(upload);
  assert.equal(client.discardApproval(second.approval.id), true);
  assert.equal(client.discardApproval(second.approval.id), false);
  await assert.rejects(() => client.respondToApproval({ ...permit, approvalId: second.approval.id }), { status: 410 });
  const third = await client.uploadFileRevision(upload);
  client.close();
  await assert.rejects(() => client.respondToApproval({ ...permit, approvalId: third.approval.id }), { status: 410 });
  await assert.rejects(() => client.uploadFileRevision(upload), { code: 'drive-mcp-closed' });
  assert.equal(calls.length, 4);
});

test('HTTP 和工具层版本冲突均报告 409，连接丢失后的写入不重发', async t => {
  const { client, calls } = stub(t, () => Response.json({ error: {
    code: 400, status: 'FAILED_PRECONDITION', message: 'fixture-provider-private-details',
  } }, { status: 400 }), call => response(call, {
    resultType: 'complete', isError: true, _meta: { 'google.com/error': { status: 'FAILED_PRECONDITION' } },
  }), () => new Response(null, { status: 412 }), () => { throw new Error('fixture-network-token'); });
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(() => client.uploadFileRevision(upload), error => {
      assert.equal(error.status, 409);
      assert.equal(error.code, 'drive-version-conflict');
      assert.doesNotMatch(error.message, /fixture-provider/u);
      return true;
    });
  }
  await assert.rejects(() => client.uploadFileRevision(upload), error => {
    assert.equal(error.code, 'drive-write-unconfirmed');
    assert.doesNotMatch(error.message, /fixture-network-token/u);
    return true;
  });
  assert.equal(calls.length, 4);
});

test('管理员禁止和无效 OAuth 状态保留明确原因', async t => {
  const { client, calls } = stub(t, call => response(call, { resultType: 'complete', isError: true, _meta: {
    'google.com/error': { status: 'FAILED_PRECONDITION', details: [{ reason: 'AdminPolicyBlock' }] },
  } }), () => new Response(null, { status: 401 }));
  await assert.rejects(() => client.uploadFileRevision(upload), { status: 403, code: 'drive-mcp-policy' });
  await assert.rejects(() => client.getFileMetadata({ accessToken, fileId }), { status: 401, code: 'drive-mcp-auth' });
  assert.equal(calls.length, 2);
});

test('必须提供原始版本和合法原位内容，禁止文档 MIME、替代 URL、以及提前取消的写入', async t => {
  const { client, calls } = stub(t);
  await assert.rejects(() => client.uploadFileRevision({ ...upload, etag: '' }), { status: 409 });
  await assert.rejects(() => client.uploadFileRevision({ ...upload, fileId: 'https://example.invalid' }), { status: 400 });
  await assert.rejects(() => client.uploadFileRevision({ ...upload, contentMimeType: 'application/vnd.google-apps.document' }), { status: 415 });
  await assert.rejects(() => client.uploadFileRevision({ ...upload, base64Content: '++' }), { status: 400 });
  await assert.rejects(() => client.uploadFileRevision({ ...upload, base64Content: '/w==' }), { status: 400 });
  await assert.rejects(() => client.uploadFileRevision({ ...upload, signal: AbortSignal.abort() }), { status: 499 });
  assert.equal(calls.length, 0);
});

test('空文本可以保存，错误响应不能误报写入完成或启动重试', async t => {
  const { client, calls } = stub(t, call => {
    assert.equal(call.params.arguments.base64Content, '');
    return response(call, completedRevision());
  }, call => response({ ...call, id: 'unrelated' }, completedRevision()),
  () => new Response(null, { status: 302, headers: { location: 'https://untrusted.invalid/' } }),
  call => response(call, { resultType: 'complete', structuredContent: { id: 'no-version' } }));
  const saved = await client.uploadFileRevision({ ...upload, base64Content: '' });
  assert.equal(saved.status, 'complete');
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(() => client.uploadFileRevision(upload), { code: 'drive-write-unconfirmed' });
  }
  assert.equal(calls.length, 4);
});
