import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.mjs';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const clientId = '123456789-abcdefghijklmnopqrstuvwx.apps.googleusercontent.com';
const clientSecret = 'fixture-google-client-secret';
const refreshToken = 'fixture-google-refresh-token';
const fixtures = { installed: { client_id: clientId, client_secret: clientSecret } };
const desktopToken = 'isolated-drive-test-' + randomBytes(16).toString('hex');

function fakeEncryption() {
  const key = randomBytes(32);
  return {
    available: async () => true,
    async encrypt(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
    },
    async decrypt(value) {
      const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      decipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

const file = {
  id: 'hello-id', name: '已有文件.md', mimeType: 'text/markdown', parents: ['folder-id'],
  capabilities: { canDownload: true }, isAppAuthorized: true, size: '18', version: '17', trashed: false,
};
const folder = {
  id: 'folder-id', name: '项目已授权目录', mimeType: 'application/vnd.google-apps.folder',
  isAppAuthorized: true, trashed: false, capabilities: { canListChildren: true, canAddChildren: true },
};
const nestedFolder = { ...folder, id: 'nested-id', name: '子目录', parents: [folder.id], version: '4' };

function fixtureTransport() {
  let place;
  let principal = 'fixture-permission-id';
  let exchanges = 0;
  let refreshes = 0;
  let scopeMismatch = false;
  let omitRefreshToken = false;
  let cloudFile = { ...file, capabilities: { ...file.capabilities, canModifyContent: true } };
  let nested = { ...nestedFolder };
  let cloudBytes = Buffer.from('只按需预览');
  let writeMode = 'approval';
  let approvalSent;
  const writes = [];
  const created = new Map();
  const creates = [];
  let reserved = 0;
  let hideNewFile = false;
  let loseCreate = false;
  const json = (value, status = 200) => Response.json(value, { status });
  return {
    get place() { return place; },
    get exchanges() { return exchanges; },
    get refreshes() { return refreshes; },
    get cloudBytes() { return cloudBytes; },
    get writes() { return writes; },
    get creates() { return creates; },
    get reserved() { return reserved; },
    loseNextCreate() { loseCreate = true; hideNewFile = true; },
    setPrincipal(value) { principal = value; },
    useMode(value) { writeMode = value; },
    nestFile(authorized) { cloudFile = { ...cloudFile, parents: [nested.id], isAppAuthorized: authorized }; },
    moveNestedFolder(parentId) {
      nested = { ...nested, parents: [parentId], version: String(Number(nested.version) + 1) };
    },
    changeRemote(value) {
      cloudBytes = Buffer.from(value);
      cloudFile = { ...cloudFile, version: String(Number(cloudFile.version) + 1) };
    },
    changePrincipal() { principal = 'another-permission-id'; },
    returnExtraScope() { scopeMismatch = true; },
    omitRefreshToken() { omitRefreshToken = true; },
    openBrowser: async value => { place = new URL(value); },
    async fetcher(value, options) {
      const url = new URL(value);
      assert.equal(options.redirect, 'error');
      if (url.origin === 'https://oauth2.googleapis.com') {
        assert.equal(url.pathname, '/token');
        const body = new URLSearchParams(options.body);
        assert.equal(body.get('client_id'), clientId);
        assert.equal(body.get('client_secret'), clientSecret);
        if (body.get('grant_type') === 'authorization_code') {
          assert.equal(body.get('code'), 'fixture-code');
          assert.equal(body.get('redirect_uri'), place.searchParams.get('redirect_uri'));
          assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), place.searchParams.get('code_challenge'));
          exchanges++;
        } else {
          assert.equal(body.get('grant_type'), 'refresh_token');
          assert.equal(body.get('refresh_token'), refreshToken);
          refreshes++;
        }
        return json({
          access_token: 'fixture-drive-access-token', token_type: 'Bearer',
          ...(omitRefreshToken ? {} : { refresh_token: refreshToken }),
          expires_in: 3600, scope: 'https://www.googleapis.com/auth/drive.file' + (scopeMismatch ? ' https://www.googleapis.com/auth/drive' : ''),
        });
      }
      assert.equal(new Headers(options.headers).get('authorization'), 'Bearer fixture-drive-access-token');
      if (url.origin === 'https://drivemcp.googleapis.com') {
        assert.equal(url.pathname, '/mcp/v1');
        assert.equal(options.method, 'POST');
        assert.equal(new Headers(options.headers).get('mcp-protocol-version'), '2026-07-28');
        const request = JSON.parse(options.body);
        const { id, params } = request;
        const respond = result => json({ jsonrpc: '2.0', id, result });
        const etag = 'opaque-tag-' + cloudFile.version;
        if (params.name === 'get_file_metadata') {
          assert.deepEqual(params.arguments, { fileId: file.id, excludeContentSnippets: true });
          return respond({ resultType:'complete', structuredContent: {
            id:file.id, title:file.name, mimeType:file.mimeType, parentId:cloudFile.parents[0],
            etag, capabilities:{canEdit:true},
          } });
        }
        assert.equal(params.name, 'upload_file_revision');
        assert.equal(params.arguments.etag, etag);
        assert.equal(params.arguments.contentMimeType, file.mimeType);
        assert.equal(params.arguments.fileId, file.id);
        writes.push(params);
        if (writeMode === 'approval' && !params.requestState) {
          approvalSent = params.arguments;
          return respond({ resultType:'input_required', requestState:'fixture-opaque-approval',
            inputRequests:{approval_choice:{method:'elicitation/create',params:{
              mode:'form',message:'确认编辑文件。',requestedSchema:{
                type:'object',required:['approval_choice'],properties:{
                  approval_choice:{type:'string',title:'允许此次保存？',
                    enum:['ALLOW_ONCE','ALLOW_TOOL_ALWAYS','DENY_ONCE'],enumNames:['仅此一次','永久','拒绝']},
                },
              },
            }}},
          });
        }
        if (writeMode === 'approval') {
          assert.equal(params.requestState, 'fixture-opaque-approval');
          assert.deepEqual(params.arguments, approvalSent);
          assert.deepEqual(params.inputResponses.approval_choice, { action:'accept',content:{approval_choice:'ALLOW_ONCE'} });
        }
        cloudBytes = Buffer.from(params.arguments.base64Content, 'base64');
        cloudFile = { ...cloudFile, version: String(Number(cloudFile.version) + 1) };
        if (writeMode === 'lose-reply') throw new Error('模拟内容提交后丢失响应');
        return respond({ resultType:'complete', structuredContent:{
          id:'revision-' + cloudFile.version,fileEtag:'opaque-tag-' + cloudFile.version,mimeType:file.mimeType,
        } });
      }
      assert.equal(url.origin, 'https://www.googleapis.com');
      if (url.pathname === '/drive/v3/about') {
        assert.equal(url.searchParams.get('fields'), 'user(permissionId)');
        return json({ user: { permissionId: principal } });
      }
      if (url.pathname === '/drive/v3/files/folder-id') return json(folder);
      if (url.pathname === '/drive/v3/files/nested-id') return json(nested);
      if (url.pathname === '/drive/v3/files/branch-id') return json({ ...nestedFolder, id:'branch-id' });
      if (url.pathname === '/drive/v3/files/generateIds') {
        assert.equal(url.searchParams.get('space'), 'drive');
        return json({ ids: ['reserved-created-' + ++reserved], space: 'drive' });
      }
      if (url.pathname === '/upload/drive/v3/files') {
        assert.equal(options.method, 'POST');
        assert.equal(url.searchParams.get('supportsAllDrives'), 'true');
        const fence = new Headers(options.headers).get('content-type').split('boundary=')[1];
        const [, metaPart, mediaPart] = Buffer.from(options.body).toString('utf8').split('--' + fence);
        const payload = part => part.slice(part.indexOf('\r\n\r\n') + 4, -2);
        const meta = JSON.parse(payload(metaPart));
        const bytes = Buffer.from(payload(mediaPart));
        assert.deepEqual(meta.parents, [folder.id]);
        creates.push({ meta, text:bytes.toString() });
        if (created.has(meta.id)) {
          hideNewFile = false;
          return new Response(null, { status:409 });
        }
        created.set(meta.id, { meta:{ ...meta, isAppAuthorized:true, version:'1', trashed:false,
          sha256Checksum:createHash('sha256').update(bytes).digest('hex'), size:String(bytes.length) }, bytes });
        if (loseCreate) {
          loseCreate = false;
          throw new Error('模拟 Google 已创建但响应丢失');
        }
        return json({id:meta.id});
      }
      if (url.pathname.startsWith('/drive/v3/files/reserved-created-')) {
        const item = hideNewFile ? undefined : created.get(url.pathname.split('/').at(-1));
        if (!item) return new Response(null, {status:404});
        return url.searchParams.get('alt') === 'media' ? new Response(item.bytes) : json(item.meta);
      }
      if (url.pathname === '/drive/v3/files/hello-id') {
        return url.searchParams.get('alt') === 'media' ? new Response(cloudBytes) : json(cloudFile);
      }
      if (url.pathname === '/drive/v3/files/docs-id') return json({ ...cloudFile, id:'docs-id', mimeType:'application/vnd.google-apps.document' });
      if (url.pathname === '/drive/v3/files/docs-id/export') return new Response('原来格式不动');
      if (url.pathname === '/drive/v3/files') {
        assert.match(url.searchParams.get('q'), /'folder-id' in parents/);
        return json({ files: [file] });
      }
      if (url.pathname === '/drive/v3/files/outside-id') return json({ ...file, id: 'outside-id', parents: ['other-folder'], name: '项目之外.md' });
      assert.fail('Unexpected endpoint ' + url.origin + url.pathname);
    },
  };
}

function call(service, route, { method = 'GET', body, native = true, expected = 200 } = {}) {
  const headers = { 'X-Canvas-Client': '1' };
  if (native) headers['X-Canvas-Desktop'] = desktopToken;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(service.origin + route, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async response => {
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    assert.doesNotMatch(JSON.stringify(result), /fixture-(google-client-secret|google-refresh-token|drive-access-token|permission-id|code|opaque-approval)/);
    return result;
  });
}

async function until(check) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await check();
    if (result) return result;
    await sleep(15);
  }
  assert.fail('等待隔离授权结果超时');
}

async function callback(location, extra = {}) {
  const redirect = new URL(location.searchParams.get('redirect_uri'));
  assert.equal(redirect.hostname, '127.0.0.1');
  redirect.search = new URLSearchParams({
    state: location.searchParams.get('state'), code: 'fixture-code',
    picked_file_ids: folder.id, ...extra,
  });
  return fetch(redirect);
}

test('桌面项目 Drive 仅从官方 Picker 回调建立独立授权，重开后按需刷新，可解除绑定和清除', async t => {
  const dataDirectory = await mkdtemp(join(projectRoot, 'isolated', 'ui-drive-'));
  let service;
  t.after(async () => {
    await service?.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });

  const transport = fixtureTransport();
  const config = {
    port: 0, dataDirectory, desktopToken,
    googleDrive: {
      crypto: fakeEncryption(), selectClient: async () => fixtures,
      fetcher: transport.fetcher, openBrowser: transport.openBrowser,
    },
  };
  service = await startServer(config);
  const project = await call(service, '/api/projects', { method: 'POST', body: { name: '隔离 Drive 项目' }, expected: 201 });
  const second = await call(service, '/api/projects', { method: 'POST', body: { name: '另一个测试项目' }, expected: 201 });
  const root = '/api/projects/' + project.id + '/files/google/';
  const root2 = '/api/projects/' + second.id + '/files/google/';
  const state = () => call(service, root + 'status');
  const post = (action, body = {}, expected = 200) => call(service, root + action, { method: 'POST', body, expected });
  const statusIs = desired => until(async () => {
    const current = await state();
    return current.status === desired ? current : false;
  });
  assert.deepEqual(await state(), { available: true, configured: false, status: 'unconfigured', folder: null, writeEnabled: false });
  assert.equal(transport.place, undefined);
  await call(service, root + 'status', { native: false, expected: 403 });
  await post('authorize', { client: fixtures }, 400);
  await post('authorize', {}, 409);
  assert.equal((await post('authorize', { selectClient: true }, 202)).status, 'pending');
  const location = await until(() => transport.place);
  assert.equal(location.origin, 'https://accounts.google.com');
  assert.equal(location.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.file');
  assert.equal(location.searchParams.get('trigger_onepick'), 'true');
  assert.equal(location.searchParams.get('allow_folder_selection'), 'true');
  assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
  assert.equal((await callback(location, { state: 'bad-state' })).ok, false);
  assert.equal(transport.exchanges, 0);
  assert.equal((await callback(location)).ok, true);

  const bound = await statusIs('connected');
  assert.deepEqual(bound.folder, { id: folder.id, name: folder.name });
  assert.equal(transport.exchanges, 1);
  assert.equal((await call(service, root2 + 'status')).status, 'unconfigured');
  const protectedFile = join(dataDirectory, 'google-drive', project.id + '.json');
  const encrypted = await readFile(protectedFile, 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(encrypted)).sort(), ['protected', 'version']);
  [clientSecret, refreshToken, folder.name, 'fixture-drive-access-token', 'fixture-permission-id'].forEach(clear => {
    assert.equal(encrypted.includes(clear), false);
  });
  assert.equal((await readFile(join(dataDirectory, 'projects', project.id + '.json'), 'utf8')).includes(folder.id), false);
  const listing = await call(service, root + 'list');
  assert.deepEqual(listing.entries, [{ name: file.name, path: file.id, directory: false, editable: false, previewable: true }]);
  assert.equal((await call(service, root + 'read?path=' + file.id)).text, '只按需预览');
  await call(service, root + 'read?path=outside-id', { expected: 404 });
  await call(service, root + 'write', { method: 'PUT', body: {}, expected: 405 });

  assert.equal((await post('authorize', { purpose: 'files' }, 202)).status, 'pending');
  const sameGrantPicker = await until(() => transport.place !== location && transport.place);
  assert.equal(sameGrantPicker.searchParams.get('allow_multiple'), 'true');
  assert.equal(sameGrantPicker.searchParams.get('mimetypes'), null);
  transport.omitRefreshToken();
  await callback(sameGrantPicker, { picked_file_ids: file.id });
  assert.equal((await statusIs('connected')).folder.id, folder.id);
  const sameGrant = await readFile(protectedFile, 'utf8');

  assert.equal((await post('authorize', { purpose: 'files' }, 202)).status, 'pending');
  const extraPicker = await until(() => transport.place !== sameGrantPicker && transport.place);
  transport.changePrincipal();
  await callback(extraPicker, { picked_file_ids: file.id });
  assert.match((await statusIs('error')).message, /同一个 Google 账号/);
  assert.equal((await state()).folder.id, folder.id);
  assert.equal(await readFile(protectedFile, 'utf8'), sameGrant);

  assert.equal((await post('authorize', {}, 202)).status, 'pending');
  const extraScopePicker = await until(() => transport.place !== extraPicker && transport.place);
  transport.returnExtraScope();
  await callback(extraScopePicker);
  assert.equal((await statusIs('error')).folder.id, folder.id);
  assert.equal(await readFile(protectedFile, 'utf8'), sameGrant);

  assert.equal((await post('authorize', {}, 202)).status, 'pending');
  const cancelledPicker = await until(() => transport.place !== extraScopePicker && transport.place);
  await post('cancel');
  assert.equal((await statusIs('connected')).folder.id, folder.id);
  await assert.rejects(() => callback(cancelledPicker));
  assert.equal(transport.exchanges, 4);

  await service.close();
  const reloadedTransport = fixtureTransport();
  service = await startServer({ ...config, googleDrive: {
    ...config.googleDrive, fetcher: reloadedTransport.fetcher, openBrowser: reloadedTransport.openBrowser,
  } });
  assert.equal((await state()).folder.id, folder.id);
  assert.equal(reloadedTransport.refreshes, 0);
  await Promise.all([call(service, root + 'list'), call(service, root + 'list')]);
  assert.equal(reloadedTransport.refreshes, 1);
  assert.equal((await post('disconnect')).status, 'idle');
  await call(service, root + 'list', { expected: 409 });
  assert.equal((await post('forget')).status, 'unconfigured');
  await assert.rejects(readFile(protectedFile), { code: 'ENOENT' });

  await service.close();
  service = await startServer({ port: 0, dataDirectory });
  assert.deepEqual(await call(service, root + 'status', { native: false }),
    { available: false, configured: false, status: 'unconfigured', folder: null, writeEnabled: false });
  await call(service, root + 'authorize', { method: 'POST', expected: 409, body: {}, native: false });
});


test('同意后沿原文件 ID 写回原格式，冲突保留草稿，断线仅以读取结果核对', async t => {
  const dataDirectory = await mkdtemp(join(projectRoot, 'isolated', 'ui-drive-write-'));
  const transport = fixtureTransport();
  transport.changeRemote('\uFEFF原版\r\n');
  const service = await startServer({ dataDirectory, port: 0, desktopToken, googleDrive: {
    crypto: fakeEncryption(), selectClient: async () => fixtures,
    fetcher: transport.fetcher, openBrowser: transport.openBrowser,
  } });
  t.after(async () => {
    await service.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const project = await call(service, '/api/projects', { method: 'POST', body: { name: '隔离写回项目' }, expected: 201 });
  const root = '/api/projects/' + project.id + '/files/google/';
  const post = (action, body, expected = 200) => call(service, root + action, { method: 'POST', body, expected });
  const open = () => call(service, root + 'read?path=' + file.id);
  const put = (editToken, text, expected = 200) => call(service, root + 'write', {
    method: 'PUT', body: { relative: file.id, editToken, text }, expected,
  });
  await post('authorize', { selectClient: true }, 202);
  await callback(await until(() => transport.place));
  await until(async () => (await call(service, root + 'status')).status === 'connected');
  assert.equal((await open()).editable, false);
  await put('untrusted-edit-token', '不应执行', 405);
  assert.equal(transport.writes.length, 0);
  assert.equal((await post('write-mode', { enabled: true })).writeEnabled, true);

  const first = await open();
  assert.equal(first.editable, true, JSON.stringify(first));
  assert.equal(first.text, '原版\n');
  assert.doesNotMatch(JSON.stringify(first), /opaque-tag/);
  const approval = await put(first.editToken, '新版\n仍有草稿');
  assert.equal(approval.status, 'approval-required');
  assert.deepEqual(approval.approval.options.map(option => option.value), ['allow-once','deny']);
  assert.equal(transport.cloudBytes.toString(), '\uFEFF原版\r\n');
  const confirm = { relative:file.id,editToken:first.editToken,approvalId:approval.approval.id,decision:'allow-once' };
  assert.equal((await post('write-approval', confirm)).status, 'saved');
  assert.equal(transport.cloudBytes.toString(), '\uFEFF新版\r\n仍有草稿');
  assert.equal(transport.writes.length, 2);
  assert.deepEqual(transport.writes[0].arguments, transport.writes[1].arguments);

  const stale = await open();
  transport.changeRemote('\uFEFF外部保存\r\n');
  assert.equal((await put(stale.editToken, '本机未写回的版本')).status, 'conflict');
  assert.equal(transport.writes.length, 2);
  assert.equal(transport.cloudBytes.toString(), '\uFEFF外部保存\r\n');
  assert.equal((await call(service, root + 'read?path=docs-id')).editable, false);

  const recovered = await open();
  transport.useMode('lose-reply');
  const before = transport.writes.length;
  const unclear = await put(recovered.editToken, '提交后断线\n');
  assert.ok(['saved','uncertain'].includes(unclear.status));
  if (unclear.status === 'uncertain') {
    const verified = await post('write-status', {relative:file.id,editToken:recovered.editToken});
    assert.equal(verified.status, 'saved');
  }
  assert.equal(transport.writes.length, before + 1);
  assert.equal(transport.cloudBytes.toString(), '\uFEFF提交后断线\r\n');

  assert.equal((await post('write-mode', { enabled: false })).writeEnabled, false);
  await put(recovered.editToken, '不应写回', 405);
});

test('已单独授权的嵌套文本原位写回，篡改分支和批准前移动均被拒绝', async t => {
  const dataDirectory = await mkdtemp(join(projectRoot, 'isolated', 'ui-drive-nested-'));
  const transport = fixtureTransport();
  transport.nestFile(false);
  transport.changeRemote('\uFEFF子目录原文\r\n');
  const service = await startServer({ dataDirectory, port: 0, desktopToken, googleDrive: {
    crypto: fakeEncryption(), selectClient: async () => fixtures,
    fetcher: transport.fetcher, openBrowser: transport.openBrowser,
  } });
  t.after(async () => {
    await service.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const project = await call(service, '/api/projects', { method: 'POST', body: { name: '隔离子目录项目' }, expected: 201 });
  const root = '/api/projects/' + project.id + '/files/google/';
  const relative = nestedFolder.id + '/' + file.id;
  const open = (target = relative, expected = 200) =>
    call(service, root + 'read?path=' + encodeURIComponent(target), { expected });
  const post = (action, body, expected = 200) => call(service, root + action, { method: 'POST', body, expected });
  const put = (editToken, text) => call(service, root + 'write', {
    method: 'PUT', body: { relative, editToken, text },
  });
  const approve = ({ editToken }, { approval }) =>
    post('write-approval', { relative, editToken, approvalId: approval.id, decision: 'allow-once' });
  await post('authorize', { selectClient: true }, 202);
  const rootPicker = await until(() => transport.place);
  await callback(rootPicker);
  await until(async () => (await call(service, root + 'status')).status === 'connected');
  assert.equal((await post('write-mode', { enabled: true })).writeEnabled, true);
  await open(relative, 403);
  await post('authorize', { purpose: 'files' }, 202);
  const filePicker = await until(() => transport.place !== rootPicker && transport.place);
  assert.equal(filePicker.searchParams.get('allow_multiple'), 'true');
  transport.nestFile(true);
  await callback(filePicker, { picked_file_ids: nestedFolder.id + ',' + file.id });
  const connected = await until(async () => {
    const status = await call(service, root + 'status');
    return status.status === 'connected' && status;
  });
  assert.equal(connected.writeEnabled, true);
  assert.equal(connected.folder.id, folder.id);
  await open('branch-id/' + file.id, 404);
  await open(file.id, 404);
  const docs = await open(nestedFolder.id + '/docs-id');
  assert.equal(docs.editable, false);
  assert.equal(docs.text, '原来格式不动');
  assert.equal(docs.editToken, undefined);

  const original = await open();
  assert.equal(original.editable, true, JSON.stringify(original));
  assert.equal(original.text, '子目录原文\n');
  const originalApproval = await put(original.editToken, '移出后应保留草稿');
  assert.equal(originalApproval.status, 'approval-required');
  transport.moveNestedFolder('outside-parent');
  assert.equal((await approve(original, originalApproval)).status, 'conflict');
  assert.equal(transport.writes.length, 1);
  assert.equal(transport.cloudBytes.toString(), '\uFEFF子目录原文\r\n');
  await open(relative, 404);

  transport.moveNestedFolder(folder.id);
  const refreshed = await open();
  assert.equal(refreshed.editable, true);
  const approval = await put(refreshed.editToken, '改好的\n子目录内容');
  assert.equal(approval.status, 'approval-required');
  assert.equal((await approve(refreshed, approval)).status, 'saved');
  assert.equal(transport.writes.length, 3);
  assert.ok(transport.writes.every(write => write.arguments.fileId === file.id));
  assert.equal(transport.cloudBytes.toString(), '\uFEFF改好的\r\n子目录内容');
});

test('Drive 新建只在已选根目录，断线重开可恢复草稿并以同一 ID 核对', async t => {
  const dataDirectory = await mkdtemp(join(projectRoot, 'isolated', 'ui-drive-create-'));
  const transport = fixtureTransport();
  const config = { dataDirectory, port: 0, desktopToken, googleDrive: {
    crypto: fakeEncryption(), selectClient: async () => fixtures, fetcher: transport.fetcher, openBrowser: transport.openBrowser,
  } };
  let service = await startServer(config);
  t.after(async () => {
    await service.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const project = await call(service, '/api/projects', { method: 'POST', body: { name: '隔离文件新建项目' }, expected: 201 });
  const root = '/api/projects/' + project.id + '/files/google/';
  const projected = () => call(service, root + 'create');
  const post = (action, data, expected = 200) => call(service, root + action, { method: 'POST', body: data, expected });
  const create = (action, fields, expected) => post('create', { action, ...fields }, expected);
  const draft = { requestId: '11111111-2222-4444-8888-999999999999', name: '用户指定文件.md', text: '\uFEFF本机草稿\r\n第二行' };

  assert.deepEqual(await projected(), { available:false, pending:null });
  await create('start', draft, 409);
  await create('start', {...draft, parentId:'外部目录'}, 400);
  const connected = async (options, previous) => {
    await post('authorize', options, 202);
    await callback(await until(() => transport.place && transport.place !== previous && transport.place));
    await until(async () => (await call(service, root + 'status')).status === 'connected');
  };
  await connected({selectClient:true});
  assert.equal((await call(service, root + 'list')).canCreate, true);
  assert.equal((await call(service, root + 'status')).writeEnabled, false);

  transport.loseNextCreate();
  const first = await create('start', draft);
  assert.equal(first.status, 'uncertain');
  assert.equal(first.pending.text, draft.text);
  assert.equal(first.pending.canRetry, true);
  assert.equal(transport.creates.length, 1);
  const journal = await readFile(join(dataDirectory, 'google-drive-creation', project.id + '.json'), 'utf8');
  assert.doesNotMatch(journal, /本机草稿|用户指定文件|reserved-created|fixture-drive-access-token/);

  await service.close();
  service = await startServer(config);
  assert.deepEqual((await projected()).pending, first.pending);
  assert.equal((await create('start', draft)).status, 'uncertain');
  await create('start', {...draft,text:'同编号不同草稿'}, 409);
  await create('start', {...draft,requestId:'22222222-3333-4444-9999-000000000001'}, 409);
  assert.equal((await create('verify', {requestId:draft.requestId})).status, 'uncertain');
  assert.equal(transport.creates.length, 1);

  transport.setPrincipal('changed-account');
  await connected({}, transport.place);
  assert.equal((await projected()).pending.attached, false);
  await create('retry', {requestId:draft.requestId}, 409);
  assert.equal(transport.creates.length, 1);
  transport.setPrincipal('fixture-permission-id');
  await connected({}, transport.place);
  assert.equal((await projected()).pending.attached, true);

  const saved = await create('retry', {requestId:draft.requestId});
  assert.equal(saved.status, 'created');
  assert.deepEqual(saved.file, {id:'reserved-created-1',name:draft.name,path:'reserved-created-1'});
  assert.equal(saved.pending, null);
  assert.equal(transport.creates.length, 2);
  assert.deepEqual(transport.creates[0], transport.creates[1]);
  assert.deepEqual(transport.creates[0].meta.parents,[folder.id]);
  assert.equal(transport.reserved, 1);
  assert.equal((await create('verify', {requestId:draft.requestId})).status, 'created');
  assert.equal((await create('start', draft)).status, 'created');
  assert.equal(transport.creates.length, 2);

  const secondDraft = {...draft,requestId:'44444444-4444-4444-8888-222222222222',name:'另一个文档.txt'};
  transport.loseNextCreate();
  assert.equal((await create('start', secondDraft)).status, 'uncertain');
  await post('disconnect', {});
  assert.equal((await projected()).pending.attached, false);
  assert.equal((await create('discard', {requestId:secondDraft.requestId})).status, 'discarded');
  assert.equal(transport.creates.length, 3);
  await connected({}, transport.place);
  assert.equal((await create('start', secondDraft)).status, 'discarded');
  assert.equal(transport.creates.length, 3);
});
