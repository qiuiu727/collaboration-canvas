import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  beginDrivePicker, beginDriveSync, driveAppDataScope, driveFileScope, readDesktopClient, refreshDriveToken, revokeDriveToken,
} from '../src/integrations/google-drive/oauth.mjs';

const client = { clientId: '1234-canvas-probe.apps.googleusercontent.com', clientSecret: 'fixture-client-secret' };
const authCode = '4/fixture+oauth-code';
const tokens = {
  access_token: 'fixture-access-token',
  refresh_token: 'fixture-refresh-token',
  expires_in: 3600,
  token_type: 'Bearer',
  scope: driveFileScope,
};

function authorizeCallback(authorization, values = {}) {
  const options = new URL(authorization).searchParams;
  const url = new URL(options.get('redirect_uri'));
  url.search = new URLSearchParams({
    state: options.get('state'), code: authCode, scope: driveFileScope, picked_file_ids: 'folder-1', ...values,
  }).toString();
  return url;
}

function tokenResult(value = tokens) {
  return Response.json(value);
}

function syncCallback(authorization, fields = {}) {
  const options = new URL(authorization).searchParams;
  const callback = new URL(options.get('redirect_uri'));
  callback.search = new URLSearchParams({ state: options.get('state'), ...fields }).toString();
  return callback;
}

test('元数据授权单独获取 appData 范围，不触发 Picker 并验证 PKCE', async () => {
  let opened;
  let requests = 0;
  const result = await beginDriveSync({
    client,
    openBrowser: async authorization => {
      opened = new URL(authorization);
      assert.equal(opened.origin + opened.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
      assert.deepEqual(opened.searchParams.getAll('scope'), [driveAppDataScope]);
      assert.equal(opened.searchParams.get('prompt'), 'consent');
      assert.equal(opened.searchParams.get('access_type'), 'offline');
      assert.equal(opened.searchParams.get('code_challenge_method'), 'S256');
      for (const name of ['trigger_onepick', 'allow_folder_selection', 'mimetypes', 'allow_multiple', 'file_ids', 'include_granted_scopes']) {
        assert.equal(opened.searchParams.has(name), false);
      }
      const response = await fetch(syncCallback(authorization, { code: authCode, scope: driveAppDataScope }));
      assert.equal(response.status, 200);
      assert.match(await response.text(), /元数据同步授权/u);
    },
    fetcher: async (endpoint, options) => {
      requests++;
      assert.equal(endpoint, 'https://oauth2.googleapis.com/token');
      assert.equal(options.redirect, 'error');
      assert.equal(options.body.get('redirect_uri'), opened.searchParams.get('redirect_uri'));
      assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'), opened.searchParams.get('code_challenge'));
      return tokenResult({ ...tokens, scope: driveAppDataScope });
    },
  });
  assert.equal(requests, 1);
  assert.deepEqual(Object.keys(result), ['tokens']);
  assert.equal(result.tokens.refreshToken, tokens.refresh_token);
});

test('元数据授权拒绝 Picker 数据与混合权限，向调用者报告可识别的提供方错误', async () => {
  let exchanges = 0;
  function start(fields, payload) {
    return beginDriveSync({
      client,
      openBrowser: async authorization => {
        const response = await fetch(syncCallback(authorization, fields));
        await response.text();
      },
      fetcher: async () => {
        exchanges++;
        return tokenResult(payload);
      },
    });
  }
  await assert.rejects(start({ code: authCode, scope: driveAppDataScope, picked_file_ids: 'folder-1' }), { code: 'invalid_callback' });
  await assert.rejects(start({ code: authCode, scope: driveAppDataScope + ' ' + driveFileScope }), { code: 'invalid_callback' });
  await assert.rejects(start({ error: 'admin_policy_enforced', error_description: client.clientSecret }), error =>
    error.code === 'authorization_restricted' && error.status === 403 && !error.message.includes(client.clientSecret));
  await assert.rejects(start({ error: 'invalid_scope' }), { code: 'invalid_scope', status: 400 });
  assert.equal(exchanges, 0);
  await assert.rejects(start({ code: authCode, scope: driveAppDataScope }, { ...tokens, scope: driveFileScope }), { code: 'invalid_token_response' });
  assert.equal(exchanges, 1);
});

test('读取桌面客户端配置时忽略端点覆盖并拒绝 Web 客户端', () => {
  assert.deepEqual(readDesktopClient(JSON.stringify({ installed: {
    client_id: client.clientId, client_secret: client.clientSecret, token_uri: 'https://example.invalid/token',
  } })), client);
  assert.deepEqual(readDesktopClient({ clientId: client.clientId }), { clientId: client.clientId });
  assert.throws(() => readDesktopClient({ web: { client_id: client.clientId, client_secret: client.clientSecret } }), { code: 'invalid_client' });
  assert.throws(() => readDesktopClient({ clientId: client.clientId + '\n' }), { code: 'invalid_client' });
});

test('桌面 Picker 在隔离回环验证 PKCE、状态和单项选取，再交换凭据', async () => {
  let callback;
  let opened;
  let calls = 0;
  const startedAt = Date.now();
  const result = await beginDrivePicker({
    client,
    openBrowser: async authorization => {
      opened = new URL(authorization);
      assert.equal(opened.origin + opened.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
      assert.equal(opened.searchParams.get('client_id'), client.clientId);
      assert.equal(opened.searchParams.get('scope'), driveFileScope);
      assert.equal(opened.searchParams.get('access_type'), 'offline');
      assert.equal(opened.searchParams.get('prompt'), 'consent');
      assert.equal(opened.searchParams.get('trigger_onepick'), 'true');
      assert.equal(opened.searchParams.get('allow_folder_selection'), 'true');
      assert.equal(opened.searchParams.get('mimetypes'), 'application/vnd.google-apps.folder');
      assert.equal(opened.searchParams.get('allow_multiple'), null);
      assert.equal(opened.searchParams.get('code_challenge_method'), 'S256');
      assert.ok(!authorization.includes(client.clientSecret));
      callback = authorizeCallback(authorization);
      assert.equal(callback.hostname, '127.0.0.1');
      assert.ok(Number(callback.port) > 0);
      const wrong = authorizeCallback(authorization, { state: 'incorrect-state' });
      const rejected = await fetch(wrong);
      assert.equal(rejected.status, 400);
      assert.match(await rejected.text(), /当前授权不匹配/u);
      const wrongMethod = await fetch(callback, { method: 'POST' });
      assert.equal(wrongMethod.status, 405);
      const wrongPath = await fetch(new URL('/favicon.ico', callback));
      assert.equal(wrongPath.status, 404);
      const response = await fetch(callback);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      const page = await response.text();
      assert.doesNotMatch(page, /fixture|incorrect-state/u);
      assert.match(page, /history\.replaceState/u);
    },
    fetcher: async (destination, options) => {
      calls++;
      assert.equal(destination, 'https://oauth2.googleapis.com/token');
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.equal(options.body.get('client_secret'), client.clientSecret);
      assert.equal(options.body.get('code'), authCode);
      assert.equal(options.body.get('grant_type'), 'authorization_code');
      assert.equal(options.body.get('redirect_uri'), opened.searchParams.get('redirect_uri'));
      assert.equal(options.body.get('state'), null);
      const challenge = createHash('sha256').update(options.body.get('code_verifier')).digest('base64url');
      assert.equal(challenge, opened.searchParams.get('code_challenge'));
      return tokenResult();
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(result.pickedIds, ['folder-1']);
  assert.equal(result.tokens.accessToken, tokens.access_token);
  assert.equal(result.tokens.refreshToken, tokens.refresh_token);
  assert.ok(result.tokens.expiresAt >= startedAt + 3600000 && result.tokens.expiresAt <= Date.now() + 3600000);
  await assert.rejects(fetch(callback));
});

test('追加授权可选择多个限定项目并拒绝越界或重复回调参数', async () => {
  async function select(pickedIds, mutate) {
    return beginDrivePicker({
      client, allowMultiple: true, folderOnly: false, fileIds: ['folder', 'item'],
      openBrowser: async authorization => {
        const options = new URL(authorization).searchParams;
        assert.equal(options.get('mimetypes'), null);
        assert.equal(options.get('file_ids'), 'folder,item');
        assert.equal(options.get('allow_multiple'), 'true');
        const callback = authorizeCallback(authorization, { picked_file_ids: pickedIds });
        mutate?.(callback.searchParams);
        const response = await fetch(callback);
        await response.text();
      },
      fetcher: async () => tokenResult(),
    });
  }
  assert.deepEqual((await select('item,folder')).pickedIds, ['item', 'folder']);
  await assert.rejects(select('other'), { code: 'invalid_selection' });
  await assert.rejects(select('folder,folder'), { code: 'invalid_selection' });
  await assert.rejects(select('folder', params => params.append('code', 'duplicate')), { code: 'invalid_callback' });
});

test('再次 Picker 授权可返回空刷新凭据，由上层核对既有授权', async () => {
  const result = await beginDrivePicker({
    client,
    openBrowser: async authorization => {
      const response = await fetch(authorizeCallback(authorization));
      await response.text();
    },
    fetcher: async () => tokenResult({ ...tokens, refresh_token: undefined }),
  });
  assert.equal(result.tokens.accessToken, tokens.access_token);
  assert.equal(result.tokens.refreshToken, null);
});

test('等待授权时取消、拒绝、超时或打开浏览器失败均不交换凭据', async () => {
  let requests = 0;
  const fetcher = () => { requests++; return tokenResult(); };
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const pending = beginDrivePicker({
    client, fetcher, signal: controller.signal, openBrowser: authorization => started.resolve(authorization),
  });
  const authorization = await started.promise;
  controller.abort('private test state');
  await assert.rejects(pending, { code: 'cancelled' });
  await assert.rejects(fetch(authorizeCallback(authorization)));
  await assert.rejects(beginDrivePicker({ client, fetcher, timeoutMs: 40, openBrowser: () => new Promise(() => {}) }), { code: 'timeout' });
  await assert.rejects(beginDrivePicker({ client, fetcher, openBrowser: () => { throw new Error(client.clientSecret); } }), error =>
    error.code === 'browser_failed' && !error.message.includes(client.clientSecret));
  await assert.rejects(beginDrivePicker({
    client, fetcher,
    openBrowser: async authorizationUrl => {
      const callback = authorizeCallback(authorizationUrl, { error: 'access_denied' });
      callback.searchParams.delete('code');
      callback.searchParams.delete('picked_file_ids');
      const response = await fetch(callback);
      assert.equal(response.status, 200);
    },
  }), { code: 'cancelled' });
  assert.equal(requests, 0);
});

test('刷新只使用固定 HTTPS 端点，保留未轮换的刷新凭据并报告失效授权', async () => {
  const stub = async (endpoint, options) => {
    assert.equal(endpoint, 'https://oauth2.googleapis.com/token');
    assert.equal(options.redirect, 'error');
    assert.equal(options.body.get('grant_type'), 'refresh_token');
    assert.equal(options.body.get('refresh_token'), tokens.refresh_token);
    return tokenResult({ ...tokens, refresh_token: undefined, scope: undefined });
  };
  const result = await refreshDriveToken({ client, refreshToken: tokens.refresh_token, fetcher: stub });
  assert.equal(result.refreshToken, tokens.refresh_token);
  await assert.rejects(refreshDriveToken({
    client, refreshToken: tokens.refresh_token,
    fetcher: async () => Response.json({ error: 'invalid_grant', error_description: tokens.refresh_token }, { status: 400 }),
  }), error => error.code === 'invalid_grant' && error.status === 401 && !error.message.includes(tokens.refresh_token));
  await assert.rejects(refreshDriveToken({
    client, refreshToken: tokens.refresh_token,
    fetcher: async () => tokenResult({ ...tokens, scope: driveFileScope + ' https://www.googleapis.com/auth/drive' }),
  }), { code: 'invalid_token_response' });
});

test('只为已保存的 appData 授权刷新元数据令牌', async () => {
  const options = { client, refreshToken: tokens.refresh_token, scope: driveAppDataScope };
  const refreshed = await refreshDriveToken({
    ...options,
    fetcher: async (_endpoint, request) => {
      assert.equal(request.body.get('grant_type'), 'refresh_token');
      assert.equal(request.body.get('scope'), null);
      return tokenResult({ ...tokens, scope: driveAppDataScope, refresh_token: undefined });
    },
  });
  assert.equal(refreshed.refreshToken, tokens.refresh_token);
  await assert.rejects(refreshDriveToken({ ...options, fetcher: async () => tokenResult() }), { code: 'invalid_token_response' });
  await assert.rejects(refreshDriveToken({
    ...options, scope: driveAppDataScope + ' ' + driveFileScope,
    fetcher: () => assert.fail('混合范围不得发起刷新请求。'),
  }), { code: 'invalid_scope' });
});

test('撤销请求在表单中提交凭据，且 HTTP 失败不会被视为已撤销', async () => {
  await revokeDriveToken({
    token: tokens.refresh_token,
    fetcher: async (destination, options) => {
      assert.equal(destination, 'https://oauth2.googleapis.com/revoke');
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.equal(options.body.get('token'), tokens.refresh_token);
      return new Response();
    },
  });
  await assert.rejects(revokeDriveToken({
    token: tokens.refresh_token,
    fetcher: async () => new Response(tokens.refresh_token, { status: 400 }),
  }), error => error.code === 'revocation_failed' && !error.message.includes(tokens.refresh_token));
});
