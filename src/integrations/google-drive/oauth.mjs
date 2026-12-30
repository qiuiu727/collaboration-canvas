import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

export const driveFileScope = 'https://www.googleapis.com/auth/drive.file';
export const driveAppDataScope = 'https://www.googleapis.com/auth/drive.appdata';
const authorizationEndpoint = 'https://accounts.google.com/o/oauth2/v2/auth';
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const revokeEndpoint = 'https://oauth2.googleapis.com/revoke';
const folderMime = 'application/vnd.google-apps.folder';
const callbackPath = '/oauth2/callback';
const browserScript = "history.replaceState(null, '', location.pathname);";
const scriptHash = createHash('sha256').update(browserScript).digest('base64');

function oauthError(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

function validSecret(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[^\x21-\x7e]/u.test(value);
}

function validId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[^A-Za-z0-9_-]/u.test(value);
}

function scopeMatches(scope, expected) {
  return typeof scope === 'string' && scope.trim() === expected;
}

export function readDesktopClient(value) {
  let settings = value;
  if (typeof value === 'string' && value.length <= 16384) {
    try { settings = JSON.parse(value); }
    catch { settings = null; }
  }
  const installed = settings?.installed;
  const clientId = installed?.client_id ?? (installed === undefined && settings?.web === undefined ? settings?.clientId : undefined);
  const clientSecret = installed === undefined ? settings?.clientSecret : installed?.client_secret;
  if (typeof clientId !== 'string' || clientId.length > 256
    || !/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/u.test(clientId) || /[\r\n]/u.test(clientId)
    || (clientSecret !== undefined && !validSecret(clientSecret))) {
    throw oauthError('invalid_client', '请选择 Google Cloud 导出的桌面应用 OAuth 客户端文件。', 400);
  }
  return { clientId, ...(clientSecret !== undefined && { clientSecret }) };
}

function checkedFileIds(fileIds) {
  if (fileIds === undefined) return [];
  if (!Array.isArray(fileIds) || fileIds.length > 20 || !fileIds.every(validId)
    || new Set(fileIds).size !== fileIds.length) {
    throw oauthError('invalid_selection', 'Google Drive 选取范围的文件编号无效。', 400);
  }
  return fileIds;
}

function authorizationUrl({ clientId, redirectUri, state, challenge, scope, picker }) {
  const url = new URL(authorizationEndpoint);
  url.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
    scope, access_type: 'offline', prompt: 'consent',
    code_challenge: challenge, code_challenge_method: 'S256', state,
    ...(picker && {
      trigger_onepick: 'true', allow_folder_selection: 'true',
      ...(picker.folderOnly && { mimetypes: folderMime }),
      ...(picker.allowMultiple && { allow_multiple: 'true' }),
      ...(picker.fileIds.length && { file_ids: picker.fileIds.join(',') }),
    }),
  }).toString();
  return url.href;
}

function callbackPage(response, status, detail) {
  const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
    + '<title>协作画布 Google Drive</title><p>' + detail + '</p>'
    + '<script>' + browserScript + '</script></html>';
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'; script-src 'sha256-" + scriptHash + "'",
    connection: 'close',
  });
  return new Promise(resolve => response.end(html, resolve));
}

function matchesState(value, state) {
  if (typeof value !== 'string' || value.length !== state.length || /[^A-Za-z0-9_-]/u.test(value)) return false;
  return timingSafeEqual(Buffer.from(value), Buffer.from(state));
}

function parseAuthorization(query, { scope, picker }) {
  if (['state', 'code', 'scope', 'error', 'picked_file_ids'].some(key => query.getAll(key).length > 1)) {
    throw oauthError('invalid_callback', 'Google Drive 授权回调包含重复参数。', 400);
  }
  const error = query.get('error');
  if (query.has('error')) {
    if (!error || query.has('code') || query.has('picked_file_ids')) {
      throw oauthError('invalid_callback', 'Google Drive 授权回调的参数无效。', 400);
    }
    if (error === 'access_denied') throw oauthError('cancelled', '已取消 Google Drive 授权。', 499);
    if (error === 'admin_policy_enforced' || error === 'org_internal') {
      throw oauthError('authorization_restricted', '当前 Google 账号受组织授权限制。请核对 OAuth 客户端的账号范围。', 403);
    }
    if (error === 'invalid_scope') throw oauthError('invalid_scope', 'Google 未接受本次 Drive 权限范围。', 400);
    if (error === 'invalid_client' || error === 'redirect_uri_mismatch') {
      throw oauthError('invalid_client', 'Google 不接受当前桌面 OAuth 客户端或回调设置。', 400);
    }
    throw oauthError('authorization_failed', 'Google 未完成授权。请核对客户端和账号授权状态。', 502);
  }
  const code = query.get('code');
  if (!validSecret(code) || (query.has('scope') && !scopeMatches(query.get('scope'), scope))
    || (!picker && query.has('picked_file_ids'))) {
    throw oauthError('invalid_callback', 'Google Drive 授权回调的参数无效。', 400);
  }
  if (!picker) return { code };
  const ids = query.get('picked_file_ids');
  if (!ids) throw oauthError('selection_required', '未收到 Google Drive 文件夹选择。', 400);
  const pickedIds = ids.split(',');
  if (pickedIds.length > (picker.allowMultiple ? 20 : 1) || !pickedIds.every(validId)
    || new Set(pickedIds).size !== pickedIds.length || (picker.fileIds.length && pickedIds.some(id => !picker.fileIds.includes(id)))) {
    throw oauthError('invalid_selection', 'Google Drive 返回了超出本次选择范围的文件编号。', 400);
  }
  return { code, pickedIds };
}

async function waitForAuthorization(client, { openBrowser, signal, timeoutMs, scope, picker, challenge }) {
  const state = randomBytes(32).toString('base64url');
  const result = Promise.withResolvers();
  let accepted = false;
  let authority;
  let timer;
  const cancelled = () => result.resolve({ error: oauthError('cancelled', '已取消 Google Drive 授权。', 499) });
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (request, response) => {
    if (request.headers.host !== authority || request.socket.remoteAddress !== '127.0.0.1') {
      await callbackPage(response, 403, '此回调只供本机协作画布使用。');
      return;
    }
    let url;
    try {
      if (typeof request.url === 'string' && request.url.startsWith('/') && request.url.length <= 8192) {
        url = new URL(request.url, 'http://' + authority);
      }
    } catch { /* 无效的回调地址不结束当前授权。 */ }
    if (!url || url.host !== authority || url.pathname !== callbackPath) {
      await callbackPage(response, 404, '此地址不属于 Google Drive 授权。');
      return;
    }
    if (request.method !== 'GET') {
      response.setHeader('allow', 'GET');
      await callbackPage(response, 405, '此回调只接收浏览器导航。');
      return;
    }
    const states = url.searchParams.getAll('state');
    if (states.length !== 1 || !matchesState(states[0], state)) {
      await callbackPage(response, 400, '此请求与当前授权不匹配。请使用画布打开的授权页面。');
      return;
    }
    if (accepted) {
      await callbackPage(response, 409, '本次授权回调已接收。请返回协作画布。');
      return;
    }
    accepted = true;
    try {
      const authorization = parseAuthorization(url.searchParams, { scope, picker });
      await callbackPage(response, 200, picker
        ? '已接收 Google Drive 选择。请返回协作画布查看结果。'
        : '已接收元数据同步授权。请返回协作画布查看结果。');
      result.resolve({ authorization });
    } catch (error) {
      await callbackPage(response, error.code === 'cancelled' ? 200 : 400, '未能完成 Google Drive 授权。请返回协作画布查看结果。');
      result.resolve({ error });
    }
  });
  signal?.addEventListener('abort', cancelled, { once: true });
  if (signal?.aborted) cancelled();
  try {
    if (!signal?.aborted) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      }).catch(() => { throw oauthError('callback_unavailable', '无法启动本机 Google Drive 授权回调。', 503); });
    }
    if (!signal?.aborted) {
      authority = '127.0.0.1:' + server.address().port;
      const redirectUri = 'http://' + authority + callbackPath;
      timer = setTimeout(() => result.resolve({
        error: oauthError('timeout', '等待 Google Drive 授权超时。', 408),
      }), timeoutMs);
      const url = authorizationUrl({ clientId: client.clientId, redirectUri, state, challenge, scope, picker });
      void Promise.resolve().then(() => {
        if (!signal?.aborted) return openBrowser(url);
      }).catch(() => result.resolve({ error: oauthError('browser_failed', '无法打开 Google Drive 授权浏览器。', 502) }));
      const { authorization, error } = await result.promise;
      if (error) throw error;
      return { ...authorization, redirectUri };
    }
    throw oauthError('cancelled', '已取消 Google Drive 授权。', 499);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancelled);
    if (server.listening) {
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
  }
}

async function postForm(endpoint, fields, fetcher, signal, { readJson = false } = {}) {
  const maxTime = AbortSignal.timeout(10000);
  const requestSignal = signal ? AbortSignal.any([signal, maxTime]) : maxTime;
  try {
    requestSignal.throwIfAborted();
    const response = await fetcher(endpoint, {
      method: 'POST', redirect: 'error', signal: requestSignal,
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(fields),
    });
    const payload = readJson ? await response.json().catch(() => null) : null;
    requestSignal.throwIfAborted();
    return { response, payload };
  } catch {
    if (signal?.aborted) throw oauthError('cancelled', '已取消 Google Drive 授权请求。', 499);
    if (maxTime.aborted) throw oauthError('timeout', 'Google Drive 授权服务请求超时。', 408);
    throw oauthError('network', '无法连接 Google Drive 授权服务。', 502);
  }
}

async function exchange(client, fields, { fetcher, signal, oldRefreshToken, expectedScope }) {
  const { response, payload } = await postForm(tokenEndpoint, {
    ...fields, client_id: client.clientId, ...(client.clientSecret && { client_secret: client.clientSecret }),
  }, fetcher, signal, { readJson: true });
  if (!response.ok) {
    if (payload?.error === 'invalid_grant') throw oauthError('invalid_grant', 'Google Drive 授权已过期或失效，请重新授权。', 401);
    if (payload?.error === 'invalid_client') throw oauthError('invalid_client', 'Google 不接受当前桌面 OAuth 客户端。', 400);
    if (payload?.error === 'invalid_scope') throw oauthError('invalid_scope', 'Google 未接受本次 Drive 权限范围。', 400);
    throw oauthError('authorization_failed', 'Google Drive 授权请求失败。', 502);
  }
  const { access_token: accessToken, refresh_token, expires_in, token_type, scope } = payload ?? {};
  const refreshToken = refresh_token ?? oldRefreshToken ?? null;
  if (!validSecret(accessToken) || (refreshToken !== null && !validSecret(refreshToken))
    || typeof token_type !== 'string' || token_type.toLowerCase() !== 'bearer'
    || !Number.isSafeInteger(expires_in) || expires_in < 1 || expires_in > 31536000
    || ((scope !== undefined || oldRefreshToken === undefined) && !scopeMatches(scope, expectedScope))) {
    throw oauthError('invalid_token_response', 'Google Drive 未返回本次要求的有效授权，请重新选择。', 502);
  }
  return { accessToken, refreshToken, expiresAt: Date.now() + expires_in * 1000 };
}

async function authorizeDrive({
  client, openBrowser, fetcher = globalThis.fetch, signal, timeoutMs = 180000,
}, { scope, picker }) {
  const settings = readDesktopClient(client);
  if (typeof openBrowser !== 'function') throw oauthError('browser_failed', 'Google Drive 授权需要桌面浏览器。', 503);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) {
    throw oauthError('invalid_timeout', 'Google Drive 授权等待时间无效。', 400);
  }
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const result = await waitForAuthorization(settings, {
    openBrowser, signal, timeoutMs, scope, picker, challenge,
  });
  const tokens = await exchange(settings, {
    grant_type: 'authorization_code', code: result.code, code_verifier: verifier, redirect_uri: result.redirectUri,
  }, { fetcher, signal, expectedScope: scope });
  return { tokens, ...(picker && { pickedIds: result.pickedIds }) };
}

export async function beginDrivePicker({ allowMultiple = false, folderOnly = true, fileIds, ...options }) {
  return authorizeDrive(options, {
    scope: driveFileScope,
    picker: { allowMultiple: allowMultiple === true, folderOnly: folderOnly !== false, fileIds: checkedFileIds(fileIds) },
  });
}

export async function beginDriveSync(options) {
  return authorizeDrive(options, { scope: driveAppDataScope });
}

export async function refreshDriveToken({ client, refreshToken, fetcher = globalThis.fetch, signal, scope = driveFileScope }) {
  if (!validSecret(refreshToken)) throw oauthError('invalid_grant', '缺少可用的 Google Drive 刷新凭据。', 401);
  if (scope !== driveFileScope && scope !== driveAppDataScope) {
    throw oauthError('invalid_scope', 'Google Drive 刷新权限范围无效。', 400);
  }
  return exchange(readDesktopClient(client), {
    grant_type: 'refresh_token', refresh_token: refreshToken,
  }, { fetcher, signal, oldRefreshToken: refreshToken, expectedScope: scope });
}

export async function revokeDriveToken({ token, fetcher = globalThis.fetch, signal }) {
  if (!validSecret(token)) throw oauthError('invalid_grant', '缺少可撤销的 Google Drive 授权凭据。', 401);
  const { response } = await postForm(revokeEndpoint, { token }, fetcher, signal);
  await response.body?.cancel().catch(() => {});
  if (!response.ok) throw oauthError('revocation_failed', 'Google Drive 未确认撤销授权。', 502);
}
