import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { operationError } from '../../store.mjs';
import { beginDriveSync, driveAppDataScope, readDesktopClient, refreshDriveToken } from './oauth.mjs';
import { drivePrincipal, safeDriveError } from './service.mjs';
import { protectedDriveStore } from './vault.mjs';
import { createSyncRemote } from './sync-remote.mjs';
import {
  captureSnapshot, headVersions, normalizeProgress, previewVersion, projectChanges,
  readVersion, snapshotHash, syncIdPattern, syncKeyPattern,
} from './sync-model.mjs';

export const unavailableCloudSync = Object.freeze({
  available: false, configured: false, enabled: false, status: 'off', key: null,
});

function reviewRecord(record) {
  if (!record?.client || typeof record.principal !== 'string' || typeof record.refreshToken !== 'string'
    || typeof record.enabled !== 'boolean' || !syncKeyPattern.test(record.key || '')) return false;
  if (record.baseline && (typeof record.baseline.id !== 'string' || !syncIdPattern.test(record.baseline.id)
    || !/^[a-f0-9]{64}$/u.test(record.baseline.localHash))) return false;
  if (record.accepted) normalizeProgress(record.accepted.progress);
  if (record.outbox) {
    const { id, envelope, localHash } = record.outbox;
    if (typeof id !== 'string' || !syncIdPattern.test(id)
      || (localHash !== null && !/^[a-f0-9]{64}$/u.test(localHash))) return false;
    readVersion({ id, parents: envelope?.parents }, envelope);
  }
  return true;
}

export function createCloudSync({
  dataDirectory, crypto, selectClient, openBrowser, store, runtime, fetcher = fetch,
}) {
  const storage = protectedDriveStore(join(dataDirectory, 'project-sync'), crypto, {
    validate: reviewRecord, limit: 6 * 1024 * 1024,
  });
  const entries = new Map();
  let authorization;
  let closed = false;

  async function state(id) {
    if (!syncIdPattern.test(id)) throw operationError('项目标识无效。');
    if (!entries.has(id)) {
      const entry = { id, record: null, access: null, state: 'idle', message: '', preview: null };
      entry.loaded = storage.read(id).then(record => { entry.record = record; }).catch(() => {
        entry.state = 'error';
        entry.message = '无法读取此项目的本机同步授权。可清除后重新连接。';
      });
      entries.set(id, entry);
    }
    const entry = entries.get(id);
    await entry.loaded;
    return entry;
  }

  function view(entry) {
    const record = entry.record;
    const status = authorization?.entry === entry ? 'pending'
      : entry.busy ? 'working'
        : entry.state === 'error' ? 'error'
          : record?.enabled ? entry.state : 'off';
    return {
      available: true,
      configured: Boolean(record),
      enabled: Boolean(record?.enabled),
      status,
      key: record?.key || null,
      ...(entry.message && { message: entry.message }),
      progress: record?.accepted?.progress ?? null,
      ...(entry.preview && ['incoming', 'conflict'].includes(status) && { preview: entry.preview }),
    };
  }

  function assertOpen() {
    if (closed) throw operationError('协作画布正在退出。', 409);
  }

  async function save(entry, record, signal) {
    const encrypted = await storage.prepare(record);
    assertOpen();
    signal?.throwIfAborted();
    storage.save(entry.id, encrypted);
    entry.record = record;
  }

  function reset(entry, state = 'idle', message = '') {
    entry.preview = null;
    entry.state = state;
    entry.message = message;
  }

  function startAuthorization(entry, { key = '', selectClient: importClient = false }) {
    if (authorization || entry.busy) throw operationError('已有同步操作正在进行。', 409);
    if (typeof key !== 'string' || (key && !syncKeyPattern.test(key))) {
      throw operationError('同步标识需要 32 位小写十六进制字符。');
    }
    const previous = entry.record;
    if (previous && key && key !== previous.key) throw operationError('更换同步标识前请清除本机授权。', 409);
    if (!previous && !importClient) throw operationError('请先导入 Google 桌面应用客户端配置。', 409);
    const controller = new AbortController();
    const { signal } = controller;
    const request = { entry, controller };
    authorization = request;
    reset(entry);
    void (async () => {
      if (!await crypto.available()) throw operationError('Windows 加密存储不可用。', 409);
      signal.throwIfAborted();
      let client = previous?.client;
      if (importClient) {
        const selected = await selectClient();
        signal.throwIfAborted();
        if (!selected) return;
        client = readDesktopClient(selected);
      }
      if (previous && client.clientId !== previous.client.clientId) {
        throw operationError('请使用当前同步所绑定的 OAuth 客户端。', 409);
      }
      const { tokens } = await beginDriveSync({ client, openBrowser, fetcher, signal });
      const principal = await drivePrincipal(fetcher, tokens.accessToken, signal);
      if (previous && principal !== previous.principal) {
        throw operationError('请使用当前同步所绑定的 Google 账号。', 403);
      }
      const matchingSecret = previous && previous.client.clientSecret === client.clientSecret;
      const refreshToken = tokens.refreshToken || (matchingSecret ? previous.refreshToken : null);
      if (!refreshToken) throw operationError('Google 未返回可续期的同步授权，请重新授权。', 409);
      await save(entry, {
        ...previous, client, principal, refreshToken, enabled: true,
        key: previous?.key || key || randomBytes(16).toString('hex'),
      }, signal);
      entry.access = tokens;
      reset(entry, 'idle', '同步已启用。点击「立即同步」开始核对。');
    })().catch(error => {
      if (!signal.aborted) reset(entry, 'error', safeDriveError(error, 'Google 云同步授权未完成。'));
    }).finally(() => {
      if (authorization === request) authorization = null;
    });
    return view(entry);
  }

  function remoteFor(entry) {
    let refreshing;
    async function getAccessToken({ forceRefresh = false } = {}) {
      assertOpen();
      if (!forceRefresh && entry.access?.expiresAt > Date.now() + 30000) return entry.access.accessToken;
      refreshing ||= (async () => {
        const { client, refreshToken } = entry.record;
        const tokens = await refreshDriveToken({ client, refreshToken, fetcher, scope: driveAppDataScope });
        const replacement = tokens.refreshToken;
        if (replacement && replacement !== refreshToken) await save(entry, { ...entry.record, refreshToken: replacement });
        entry.access = tokens;
        return tokens.accessToken;
      })().finally(() => { refreshing = null; });
      return refreshing;
    }
    return createSyncRemote({ fetcher, getAccessToken });
  }

  function local(entry, accepted = entry.record.accepted) {
    const project = store.get(entry.id);
    if (!project) throw operationError('项目不存在。', 404);
    const run = runtime.get(entry.id);
    const snapshot = captureSnapshot(project, run, accepted);
    return { project, run, snapshot, hash: snapshotHash(snapshot) };
  }

  async function cloud(entry, remote) {
    const key = entry.record.key;
    const versions = await remote.list(key);
    const heads = headVersions(versions);
    if (entry.record.baseline && !versions.some(version => version.id === entry.record.baseline.id)) {
      throw operationError('云端原有版本已找不到。请核对账号下的应用数据。', 409);
    }
    const candidates = await Promise.all(heads.map(async head => readVersion(head, await remote.read(key, head.id))));
    return { heads, candidates };
  }

  function preview(entry, current, { heads, candidates }) {
    const token = snapshotHash({ local: current.hash, heads: heads.map(head => head.id) });
    const localChanged = !entry.record.baseline || entry.record.baseline.localHash !== current.hash;
    entry.state = heads.length > 1 || (entry.record.baseline && localChanged) ? 'conflict' : 'incoming';
    entry.preview = {
      token, localChanged,
      candidates: candidates.map(candidate => previewVersion(current.project, candidate))
        .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id)),
    };
    entry.message = '';
  }

  async function publish(entry, remote, outbox) {
    assertOpen();
    const { id, envelope, localHash } = outbox;
    await remote.put(entry.record.key, id, envelope);
    const baseline = localHash === null ? entry.record.baseline : { id, localHash };
    await save(entry, { ...entry.record, baseline, outbox: null });
  }

  async function append(entry, remote, heads, snapshot, localHash) {
    const id = await remote.reserve();
    const envelope = { parents: heads.map(head => head.id), snapshot, date: new Date().toISOString() };
    const outbox = { id, envelope, localHash };
    await save(entry, { ...entry.record, outbox });
    await publish(entry, remote, outbox);
    return id;
  }

  async function syncNow(entry, remote) {
    if (entry.record.outbox) {
      const outbox = entry.record.outbox;
      await publish(entry, remote, outbox);
      reset(entry, 'synced', '已核对上次保存。可再次同步之后的改动。');
      return;
    }
    const versions = await cloud(entry, remote);
    const current = local(entry);
    const head = versions.heads.length === 1 ? versions.heads[0] : null;
    if (head && snapshotHash(versions.candidates[0].snapshot) === current.hash) {
      await save(entry, { ...entry.record, baseline: { id: head.id, localHash: current.hash } });
      reset(entry, 'synced', '本机与云端摘要一致。');
    } else if (!versions.heads.length || (head && head.id === entry.record.baseline?.id)) {
      if (!head || current.hash !== entry.record.baseline.localHash) {
        await append(entry, remote, versions.heads, current.snapshot, current.hash);
        reset(entry, 'synced', '已同步本机项目摘要。');
      } else {
        reset(entry, 'synced', '本机与已采用的云端版本一致。');
      }
    } else {
      preview(entry, current, versions);
    }
  }

  async function resolveConflict(entry, remote, options) {
    if (!entry.preview || options.token !== entry.preview.token) {
      throw operationError('请先同步并查看最新的云端版本。', 409);
    }
    const versions = await cloud(entry, remote);
    const current = local(entry);
    preview(entry, current, versions);
    if (options.token !== entry.preview.token) {
      entry.message = '本机或云端版本已变化，请核对后重新选择。';
      return;
    }
    if (options.choice === 'local') {
      await append(entry, remote, versions.heads, current.snapshot, current.hash);
      reset(entry, 'synced', '已保留本机摘要，旧版本仍可作为云端版本记录。');
      return;
    }
    const selected = versions.candidates.find(candidate => candidate.id === options.candidateId);
    if (options.choice !== 'cloud' || !selected) throw operationError('请选择需要采用的云端版本。');
    if (['running', 'paused'].includes(current.run?.status)) {
      throw operationError('请先结束当前运行，再采用云端目标和分工。', 409);
    }
    const accepted = { localRunId: current.run?.id ?? null, progress: selected.snapshot.progress };
    let baselineId = selected.id;
    if (versions.heads.length > 1) {
      // 合并记录仅采用所选云端摘要。没有匹配的本机会话不会被带回云端覆盖所选分工。
      baselineId = await append(entry, remote, versions.heads, selected.snapshot, null);
    }
    const latest = local(entry);
    if (latest.hash !== current.hash || (latest.run?.id ?? null) !== accepted.localRunId) {
      reset(entry, 'idle', '本机摘要在确认期间发生变化，请重新同步并核对。');
      return;
    }
    const changes = projectChanges(latest.project, selected.snapshot);
    const localHash = snapshotHash(captureSnapshot({ ...latest.project, ...changes }, latest.run, accepted));
    const record = { ...entry.record, baseline: { id: baselineId, localHash }, accepted };
    const prepared = await storage.prepare(record);
    assertOpen();
    const final = local(entry);
    if (final.hash !== current.hash || (final.run?.id ?? null) !== accepted.localRunId) {
      reset(entry, 'idle', '本机摘要在确认期间发生变化，请重新同步并核对。');
      return;
    }
    store.save({ id: entry.id, ...projectChanges(final.project, selected.snapshot) });
    storage.save(entry.id, prepared);
    entry.record = record;
    reset(entry, 'synced', '已采用云端目标和可匹配的会话分工。');
  }

  async function execute(entry, options) {
    const { action } = options;
    assertOpen();
    if (action === 'authorize') return startAuthorization(entry, options);
    if (action === 'cancel') {
      if (authorization?.entry === entry) authorization.controller.abort();
      return view(entry);
    }
    if (authorization?.entry === entry || entry.busy) throw operationError('当前项目的同步操作正在进行。', 409);
    if (action === 'forget') {
      storage.forget(entry.id);
      entry.record = null;
      entry.access = null;
      reset(entry);
      return view(entry);
    }
    if (!entry.record) throw operationError('当前项目还没有云同步授权。', 409);
    if (action === 'enable' && typeof options.enabled !== 'boolean') throw operationError('同步开关无效。');
    if (action !== 'enable' && !entry.record.enabled) throw operationError('请先启用此项目的云同步。', 409);
    entry.busy = true;
    try {
      if (action === 'enable') {
        await save(entry, { ...entry.record, enabled: options.enabled });
        reset(entry);
      } else if (action === 'sync') {
        await syncNow(entry, remoteFor(entry));
      } else if (action === 'resolve') {
        await resolveConflict(entry, remoteFor(entry), options);
      }
    } catch (error) {
      if (action === 'resolve' && error.status === 409 && entry.preview) {
        entry.message = safeDriveError(error, '暂时无法采用此版本。');
      } else {
        if (error.status === 401) entry.access = null;
        reset(entry, 'error', safeDriveError(error, '项目云同步未完成。请检查授权和网络后重试。'));
      }
    } finally {
      entry.busy = false;
    }
    return view(entry);
  }

  return {
    assertProjectIdle(id) {
      const entry = entries.get(id);
      if (entry && (authorization?.entry === entry || entry.busy)) {
        throw operationError('请先结束当前项目的云同步或授权，再删除项目。', 409);
      }
    },
    async status(id) { return view(await state(id)); },
    async command(id, options) { return execute(await state(id), options); },
    close() {
      closed = true;
      authorization?.controller.abort();
    },
  };
}
