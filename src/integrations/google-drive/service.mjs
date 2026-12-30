import { join } from 'node:path';
import { operationError } from '../../store.mjs';
import { protectedDriveStore } from './vault.mjs';
import { beginDrivePicker, readDesktopClient, refreshDriveToken } from './oauth.mjs';
import { createDriveFiles } from './files.mjs';
import { createDriveWriteMcp } from './write-mcp.mjs';
import { createWriteEditor } from './write-editor.mjs';
import { createDriveCreateRemote } from './create-remote.mjs';
import { createDriveCreationOutbox } from './create-outbox.mjs';

const noDesktop = { available: false, configured: false, status: 'unconfigured', folder: null, writeEnabled: false };
const projectIdPattern = /^[a-zA-Z0-9_-]{1,96}$/;

export function safeDriveError(error, fallback) {
  if (error?.name === 'AbortError') return 'Google Drive 操作已取消。';
  return [400, 401, 403, 404, 408, 409, 413, 415, 429, 499, 502, 503].includes(error?.status)
    ? error.message : fallback;
}

export async function drivePrincipal(fetcher, accessToken, signal) {
  const url = new URL('https://www.googleapis.com/drive/v3/about?fields=user(permissionId)');
  const response = await fetcher(url, {
    headers: { Authorization: 'Bearer ' + accessToken },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw operationError('Google Drive 无法确认当前授权属于哪个账号。请重新授权。', 403);
  }
  const body = await response.json();
  const principal = body.user?.permissionId;
  if (typeof principal !== 'string' || !principal || principal.length > 256) {
    throw operationError('Google Drive 没有返回可用于核对授权的标识。', 403);
  }
  return principal;
}

export function createGoogleDrive({ dataDirectory, crypto, selectClient, openBrowser, clientVersion, fetcher = fetch }) {
  const storage = protectedDriveStore(join(dataDirectory, 'google-drive'), crypto, {
    validate: record => Boolean(record?.client && record.principal && record.refreshToken
      && (record.folder === null || (record.folder?.id && record.folder?.name))),
  });
  const creationOutbox = createDriveCreationOutbox({ dataDirectory, crypto });
  const entries = new Map();
  let pending;
  let closed = false;

  async function state(id) {
    if (!projectIdPattern.test(id)) throw operationError('项目标识无效。');
    if (!entries.has(id)) {
      const entry = { id, record: null, access: null, message: '', changing: false };
      entry.loaded = storage.read(id).then(record => {
        entry.record = record;
      }).catch(() => {
        entry.message = '无法读取此项目的本机 Google Drive 授权。可清除本机授权后重新连接。';
      });
      entries.set(id, entry);
    }
    const entry = entries.get(id);
    await entry.loaded;
    return entry;
  }

  function view(entry) {
    return {
      available: true,
      configured: Boolean(entry.record),
      status: pending?.entry === entry ? 'pending'
        : entry.message ? 'error'
          : entry.record?.folder ? 'connected'
            : entry.record ? 'idle' : 'unconfigured',
      folder: entry.record?.folder || null,
      writeEnabled: entry.record?.writeEnabled === true && Boolean(entry.record.folder),
      ...(entry.message ? { message: entry.message } : {}),
    };
  }

  function authorize(entry, options) {
    if (closed) throw operationError('应用正在退出。', 409);
    if (pending || entry.changing || entry.writerBusy || entry.creationBusy) throw operationError('已有 Google Drive 授权或写回操作正在进行。', 409);
    const { purpose = 'folder', selectClient: importClient = false } = options ?? {};
    const files = purpose === 'files';
    const previous = entry.record;
    if (!['folder', 'files'].includes(purpose) || (files && (importClient || !previous?.folder))) {
      throw operationError('请先选择项目的 Google Drive 文件夹。', 409);
    }
    if (!importClient && !previous) throw operationError('请先导入本程序的 Google 桌面应用授权配置。', 409);
    const controller = new AbortController();
    const { signal } = controller;
    const request = { entry, controller };
    pending = request;
    entry.message = '';
    request.done = (async () => {
      if (!await crypto.available()) throw operationError('Windows 加密存储不可用。', 409);
      let client = previous?.client;
      signal.throwIfAborted();
      if (importClient) {
        const selected = await selectClient();
        signal.throwIfAborted();
        if (!selected) return;
        client = readDesktopClient(selected);
      }
      const { tokens, pickedIds } = await beginDrivePicker({
        client, openBrowser, fetcher, signal, allowMultiple: files, folderOnly: !files,
      });
      if (!pickedIds.length) throw operationError('Google 文件选择器未返回所选项目。', 409);
      const access = createDriveFiles({ fetcher, getAccessToken: async () => tokens.accessToken });
      const principal = await drivePrincipal(fetcher, tokens.accessToken, signal);
      signal.throwIfAborted();
      if (files && principal !== previous.principal) {
        throw operationError('请使用当前项目已经授权的同一个 Google 账号。', 403);
      }
      // 限定已有的目录绑定。新增授权的文件仍需通过目录范围校验才可读取。
      const folder = await access.folder(files ? previous.folder.id : pickedIds[0]);
      signal.throwIfAborted();
      await entry.refreshing?.done.catch(() => {});
      signal.throwIfAborted();
      const sameGrant = previous?.principal === principal && previous.client.clientId === client.clientId
        && previous.client.clientSecret === client.clientSecret;
      const refreshToken = tokens.refreshToken || (sameGrant ? previous.refreshToken : null);
      if (!refreshToken) throw operationError('Google 未颁发可用于重新打开项目的长期授权。请重新授权。', 409);
      const writeEnabled = Boolean(sameGrant && previous.folder?.id === folder.id && previous.writeEnabled === true);
      const record = { client, principal, refreshToken, folder, writeEnabled };
      const protectedRecord = await storage.prepare(record);
      signal.throwIfAborted();
      storage.save(entry.id, protectedRecord);
      resetWriter(entry);
      entry.record = record;
      entry.access = tokens;
      entry.message = '';
    })().catch(error => {
      if (!signal.aborted) {
        entry.message = safeDriveError(error, 'Google Drive 授权未完成。请核对配置、网络和 Google Picker API。');
      }
    }).finally(() => {
      if (pending === request) pending = null;
    });
    return view(entry);
  }

  async function getAccessToken(entry, record, forceRefresh, remaining = 30000) {
    if (closed || entry.record !== record || entry.changing || pending?.entry === entry) {
      throw operationError('此项目的 Drive 授权正在变更，请重新打开目录。', 409);
    }
    if (!forceRefresh && entry.access?.expiresAt > Date.now() + remaining) return entry.access.accessToken;
    if (entry.refreshing?.record !== record) {
      const refresh = { record };
      refresh.done = (async () => {
        const tokens = await refreshDriveToken({ client: record.client, refreshToken: record.refreshToken, fetcher });
        if (tokens.refreshToken && tokens.refreshToken !== record.refreshToken) {
          const updated = { ...record, refreshToken: tokens.refreshToken };
          const encrypted = await storage.prepare(updated);
          if (closed || entry.record !== record) throw operationError('此项目的 Drive 授权已变更。', 409);
          storage.save(entry.id, encrypted);
          record.refreshToken = updated.refreshToken;
        }
        if (closed || entry.record !== record) throw operationError('此项目的 Drive 授权已变更。', 409);
        entry.access = tokens;
        return tokens.accessToken;
      })().catch(error => {
        if (entry.record === record && error.status === 401) {
          entry.access = null;
          entry.message = 'Google Drive 授权已失效，请重新选择并授权文件夹。';
        }
        throw error;
      }).finally(() => {
        if (entry.refreshing === refresh) entry.refreshing = null;
      });
      entry.refreshing = refresh;
    }
    return entry.refreshing.done;
  }

  function resetWriter(entry) {
    entry.writer?.editor.clear();
    entry.writer?.remote.close?.();
    entry.writer = null;
  }

  function fileAdapter(entry, record) {
    return createDriveFiles({
      fetcher, getAccessToken: ({ forceRefresh = false } = {}) => getAccessToken(entry, record, forceRefresh),
    });
  }

  function writer(entry, record) {
    if (!entry.writer) {
      const adapter = fileAdapter(entry, record);
      const remote = createDriveWriteMcp({ fetcher, clientVersion });
      const editor = createWriteEditor({
        inspect: adapter.inspectWrite,
        read: (folder, relative) => adapter.read(folder, relative, true),
        mcp: {
          async metadata(fileId) {
            const accessToken = await getAccessToken(entry, record, false);
            const result = await remote.getFileMetadata({ accessToken, fileId });
            if (result.status === 'approval-required') {
              remote.discardApproval?.(result.approval.id);
              throw operationError('Google 要求单独批准版本查询，当前文件仅可预览。', 403);
            }
            return result.file;
          },
          async upload(details) {
            const accessToken = await getAccessToken(entry, record, false, 180000);
            return remote.uploadFileRevision({ ...details, accessToken });
          },
          async respond({ approvalId, decision }) {
            const accessToken = await getAccessToken(entry, record, false);
            return remote.respondToApproval({ accessToken, approvalId, decision });
          },
          discard: id => remote.discardApproval?.(id),
        },
      });
      entry.writer = { remote, editor };
    }
    return entry.writer.editor;
  }

  async function writeMode(id, enabled) {
    const entry = await state(id);
    if (typeof enabled !== 'boolean') throw operationError('Google Drive 写回开关无效。');
    if (closed || pending?.entry === entry || entry.changing || entry.writerBusy || entry.creationBusy) {
      throw operationError('请先结束当前 Google Drive 操作。', 409);
    }
    if (!entry.record?.folder) throw operationError('请先授权当前项目的 Google Drive 文件夹。', 409);
    entry.changing = true;
    try {
      await entry.refreshing?.done.catch(() => {});
      const record = { ...entry.record, writeEnabled: enabled };
      const encrypted = await storage.prepare(record);
      if (closed) throw operationError('应用正在退出。', 409);
      storage.save(id, encrypted);
      resetWriter(entry);
      entry.record = record;
      return view(entry);
    } finally {
      entry.changing = false;
    }
  }

  async function write(id, method, value) {
    const entry = await state(id);
    const record = entry.record;
    if (!record?.folder || record.writeEnabled !== true) throw operationError('请先启用 Google Drive 安全写回。', 405);
    if (closed || pending?.entry === entry || entry.changing || entry.writerBusy || entry.creationBusy) {
      throw operationError('有写回或授权正在进行，请稍后再试。', 409);
    }
    if (!value || Array.isArray(value) || typeof value !== 'object' || typeof value.relative !== 'string'
      || typeof value.editToken !== 'string'
      || Object.keys(value).some(key => !['relative', 'editToken',
        ...(method === 'save' ? ['text'] : method === 'approve' ? ['approvalId', 'decision'] : [])].includes(key))) {
      throw operationError('Google Drive 写回请求无效。');
    }
    entry.writerBusy = true;
    try {
      return await writer(entry, record)[method](record.folder.id, value.relative, value);
    } catch (error) {
      throw operationError(safeDriveError(error, '无法完成 Google Drive 写回。请保留草稿并核对云端。'),
        error.status && error.status < 500 ? error.status : 424);
    } finally {
      entry.writerBusy = false;
    }
  }

  function creationBinding(record) {
    if (!record?.folder) return null;
    return { clientId: record.client.clientId, principal: record.principal,
      rootId: record.folder.id, folderName: record.folder.name };
  }

  async function createFile(id, options) {
    const entry = await state(id);
    if (closed || pending?.entry === entry || entry.changing || entry.creationBusy) {
      throw operationError('当前项目的授权或新建文件操作正在进行。', 409);
    }
    const record = entry.record;
    const bound = creationBinding(record);
    entry.creationBusy = true;
    try {
      const remote = bound && createDriveCreateRemote({
        fetcher, getAccessToken: ({ forceRefresh = false } = {}) => getAccessToken(entry, record, forceRefresh),
      });
      return await creationOutbox.command(id, bound, remote, options);
    } catch (error) {
      throw operationError(safeDriveError(error, '无法确认此次新建，请先查看本机待办。'),
        error.status && error.status < 500 ? error.status : 424);
    } finally {
      entry.creationBusy = false;
    }
  }

  async function files(id, method, relative) {
    const entry = await state(id);
    const record = entry.record;
    if (!record?.folder) throw operationError('请先授权当前项目的 Google Drive 文件夹。', 409);
    if (entry.changing || pending?.entry === entry) throw operationError('Drive 目录绑定正在变更。', 409);
    const adapter = fileAdapter(entry, record);
    try {
      let result;
      let writeMessage;
      if (method === 'read' && record.writeEnabled === true) {
        try {
          const editable = await writer(entry, record).open(record.folder.id, relative);
          result = { ...editable, editable: true };
        } catch (error) {
          writeMessage = safeDriveError(error, '暂时无法核对安全写回所需的 Google Drive 版本。');
        }
      }
      result ||= await adapter[method](record.folder.id, relative);
      if (writeMessage) result.writeMessage = writeMessage;
      if (entry.record !== record) throw operationError('此项目的 Drive 授权已变更，请重新打开目录。', 409);
      return result;
    } catch (error) {
      if (entry.record === record && error.status === 401) {
        entry.access = null;
        entry.message = 'Google Drive 授权已失效，请重新选择并授权文件夹。';
      }
      const status = error.status && error.status < 500 ? error.status : 424;
      throw operationError(safeDriveError(error, '无法访问 Google Drive。请检查网络后重试。'), status);
    }
  }

  return {
    assertProjectIdle(id) {
      const entry = entries.get(id);
      if (entry && (pending?.entry === entry || entry.changing || entry.writerBusy || entry.creationBusy)) {
        throw operationError('请先结束当前项目的 Google Drive 授权或写回，再删除项目。', 409);
      }
    },
    async status(id) { return view(await state(id)); },
    async authorize(id, options) { return authorize(await state(id), options); },
    async cancel(id) {
      const entry = await state(id);
      if (pending?.entry === entry) {
        pending.controller.abort();
        // 保留全局请求占用，直到系统文件窗口关闭或本地 OAuth 回调退出。
      }
      return view(entry);
    },
    async disconnect(id) {
      const entry = await state(id);
      if (pending?.entry === entry || entry.changing || entry.writerBusy || entry.creationBusy) throw operationError('请先结束当前授权或写回操作。', 409);
      if (entry.record?.folder) {
        entry.changing = true;
        try {
          await entry.refreshing?.done.catch(() => {});
          const record = { ...entry.record, folder: null, writeEnabled: false };
          const encrypted = await storage.prepare(record);
          if (closed) throw operationError('应用正在退出。', 409);
          storage.save(id, encrypted);
          resetWriter(entry);
          entry.record = record;
        } finally {
          entry.changing = false;
        }
      }
      entry.message = '';
      return view(entry);
    },
    async forget(id) {
      const entry = await state(id);
      if (pending?.entry === entry || entry.changing || entry.writerBusy || entry.creationBusy) throw operationError('请先结束当前授权或写回操作。', 409);
      storage.forget(id);
      resetWriter(entry);
      entry.record = null;
      entry.access = null;
      entry.message = '';
      return view(entry);
    },
    list: (id, relative) => files(id, 'list', relative),
    read: (id, relative) => files(id, 'read', relative),
    writeMode,
    write: (id, options) => write(id, 'save', options),
    writeApproval: (id, options) => write(id, 'approve', options),
    writeStatus: (id, options) => write(id, 'resolve', options),
    async createStatus(id) { return creationOutbox.status(id, creationBinding((await state(id)).record)); },
    createFile,
    close() {
      closed = true;
      pending?.controller.abort();
      creationOutbox.close();
      for (const entry of entries.values()) resetWriter(entry);
    },
  };
}

export function unavailableGoogleDrive() {
  return noDesktop;
}
