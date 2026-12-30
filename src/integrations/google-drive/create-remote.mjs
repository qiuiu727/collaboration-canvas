import { createHash, randomBytes } from 'node:crypto';

const filesUrl = 'https://www.googleapis.com/drive/v3/files';
const uploadUrl = 'https://www.googleapis.com/upload/drive/v3/files';
const folderMime = 'application/vnd.google-apps.folder';
const textMime = 'text/plain';
const idPattern = /^[A-Za-z0-9_-]{1,256}$/u;
const shaPattern = /^[0-9a-fA-F]{64}$/u;
const deviceName = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)$/iu;
const maxBytes = 384 * 1024;
const maxMetadata = 256 * 1024;
const driveOptions = { supportsAllDrives: 'true' };
const rootFields = 'id,mimeType,trashed,isAppAuthorized,driveId,capabilities(canAddChildren)';
const fileFields = 'id,name,mimeType,parents,trashed,isAppAuthorized,driveId,size,sha256Checksum,version';

function createError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function conflict() {
  return createError(409, 'drive-create-conflict', '同一云端编号已存在，但文件位置、名称或内容与草稿不符。');
}

function uncertain() {
  return createError(502, 'drive-create-uncertain', '暂时无法确认 Google Drive 是否已创建文件，请保留草稿并核对同一编号。');
}

function invalidInput(message) {
  return createError(400, 'drive-create-input', message);
}

function missingFolder() {
  return createError(404, 'drive-create-folder', '当前项目选定的 Google Drive 文件夹已不可访问或不再有效。');
}

function responseError(status) {
  if (status === 401) return createError(401, 'drive-create-auth', 'Google Drive 授权已经失效，请重新连接。');
  if (status === 403) return createError(403, 'drive-create-permission', 'Google Drive 未允许在所选文件夹中新建文件。');
  if (status === 404) return createError(404, 'drive-create-missing', '找不到指定的 Google Drive 条目。');
  if (status === 409) return conflict();
  if (status === 429) return createError(429, 'drive-create-rate', 'Google Drive 请求过多，请稍后重试。');
  if (status >= 400 && status < 500 && status !== 408) {
    return createError(status, 'drive-create-rejected', 'Google Drive 拒绝本次新建请求。');
  }
  return createError(502, 'drive-create-service', 'Google Drive 新建文件服务未返回有效结果。');
}

function validId(id) {
  return typeof id === 'string' && idPattern.test(id) && id !== 'root' && id !== 'appDataFolder';
}

function selectedRoot(id) {
  if (!validId(id)) throw invalidInput('请选择已经授权的 Google Drive 文件夹。');
  return id;
}

export function validateNewDriveText(input) {
  const { name, text } = input ?? {};
  if (typeof name !== 'string' || !name.isWellFormed() || !name.trim() || /[ .]$/u.test(name)
      || /[<>:"/\\|?*\p{Cc}]/u.test(name) || deviceName.test(name.split('.')[0].trimEnd()) || Buffer.byteLength(name) > 255) {
    throw invalidInput('请输入 255 字节以内、符合 Windows 命名规则的文件名。');
  }
  if (typeof text !== 'string' || !text.isWellFormed() || text.includes('\0')) throw invalidInput('文件内容必须是 UTF-8 文本。');
  if (Buffer.byteLength(text) > maxBytes) throw createError(413, 'drive-create-size', 'Google Drive 文本文件超过 384 KiB。');
  return { name, text };
}

function draftFor(root, input) {
  const id = input?.id;
  if (!validId(id) || id === root) throw invalidInput('Google Drive 预留文件编号无效。');
  const { name, text } = validateNewDriveText(input);
  const bytes = Buffer.from(text);
  return { id, name, bytes, sha: createHash('sha256').update(bytes).digest('hex') };
}

async function boundedBytes(response, limit, overflow) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel().catch(() => {});
    throw overflow();
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        throw overflow();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (typeof error?.code === 'string' && error.code.startsWith('drive-create-')) throw error;
    throw responseError(502);
  } finally {
    reader.releaseLock();
  }
}

function multipart(root, draft) {
  const boundary = 'canvas_' + randomBytes(24).toString('hex');
  const metadata = { id: draft.id, name: draft.name, mimeType: textMime, parents: [root] };
  const header = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`
    + `--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n`;
  return { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
    body: Buffer.concat([Buffer.from(header), draft.bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]) };
}

function ensureSameFile(file, root, draft) {
  if (file?.id !== draft.id || file.name !== draft.name || file.mimeType !== textMime || file.trashed === true
      || file.isAppAuthorized !== true || (file.driveId ?? null) !== (root.driveId ?? null)
      || !Array.isArray(file.parents) || file.parents.length !== 1 || file.parents[0] !== root.id) throw conflict();
  if (typeof file.version !== 'string' || !/^\d+$/u.test(file.version)) throw uncertain();
  if (file.size != null && Number(file.size) !== draft.bytes.length) throw conflict();
  if (file.sha256Checksum != null) {
    if (typeof file.sha256Checksum !== 'string' || !shaPattern.test(file.sha256Checksum)) throw uncertain();
    if (file.sha256Checksum.toLowerCase() !== draft.sha) throw conflict();
  }
}

function result(draft, status) {
  return { id: draft.id, name: draft.name, path: draft.id, status };
}

export function createDriveCreateRemote({ fetcher = fetch, getAccessToken }) {
  if (typeof fetcher !== 'function' || typeof getAccessToken !== 'function') {
    throw new TypeError('缺少 Google Drive 新建文件访问接口。');
  }

  function operation() {
    let token;
    let refreshed = false;
    const signal = AbortSignal.timeout(20000);

    async function loadToken(options) {
      let value;
      try { value = await getAccessToken(options); }
      catch (error) { throw responseError([401, 403, 429].includes(error?.status) ? error.status : 502); }
      if (typeof value !== 'string' || !value || /\s/u.test(value)) throw responseError(401);
      return value;
    }

    async function request(address, query, options) {
      const url = new URL(address);
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      const method = options?.method ?? 'GET';
      token ??= await loadToken();
      const send = async () => {
        try {
          return await fetcher(url, { ...options, method, headers: { ...options?.headers, Authorization: 'Bearer ' + token },
            redirect: 'error', signal });
        } catch { throw responseError(502); }
      };
      let response = await send();
      if (response.status === 401 && method === 'GET' && !refreshed) {
        await response.body?.cancel().catch(() => {});
        refreshed = true;
        token = await loadToken({ forceRefresh: true });
        response = await send();
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw responseError(response.status);
      }
      return response;
    }

    async function json(address, query, options) {
      const response = await request(address, query, options);
      const bytes = await boundedBytes(response, maxMetadata, () => responseError(502));
      try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch { throw responseError(502); }
    }

    async function folder(id, writing = false) {
      let data;
      try { data = await json(filesUrl + '/' + id, { ...driveOptions, fields: rootFields }); }
      catch (error) {
        if (error?.status === 404) throw missingFolder();
        throw error;
      }
      if (data?.id !== id || data.mimeType !== folderMime || data.trashed === true || data.isAppAuthorized !== true
          || (data.driveId != null && !validId(data.driveId))) throw missingFolder();
      if (writing && data.capabilities?.canAddChildren !== true) throw responseError(403);
      return data;
    }

    async function verify(rootId, draft) {
      const root = await folder(rootId);
      const address = filesUrl + '/' + draft.id;
      const query = { ...driveOptions, fields: fileFields };
      let first;
      try { first = await json(address, query); }
      catch (error) {
        if (error?.status !== 404) throw error;
        await folder(rootId);
        return false;
      }
      ensureSameFile(first, root, draft);
      let response;
      let last;
      try {
        response = await request(address, { ...driveOptions, alt: 'media' });
        const bytes = await boundedBytes(response, maxBytes, conflict);
        if (!draft.bytes.equals(bytes)) throw conflict();
        last = await json(address, query);
      } catch (error) {
        if (error?.status === 404) throw conflict();
        throw error;
      }
      const finalRoot = await folder(rootId);
      ensureSameFile(last, finalRoot, draft);
      if (first.version !== last.version || (root.driveId ?? null) !== (finalRoot.driveId ?? null)) throw conflict();
      return true;
    }

    return { folder, json, verify };
  }

  return {
    async reserve(rootId) {
      const id = selectedRoot(rootId);
      const access = operation();
      await access.folder(id, true);
      const reserved = await access.json(filesUrl + '/generateIds', { count: '1', space: 'drive', type: 'files' });
      if (reserved?.space !== 'drive' || !Array.isArray(reserved.ids) || reserved.ids.length !== 1
          || !validId(reserved.ids[0]) || reserved.ids[0] === id) throw responseError(502);
      return reserved.ids[0];
    },

    async verify(rootId, input) {
      const id = selectedRoot(rootId);
      const draft = draftFor(id, input);
      return await operation().verify(id, draft) ? result(draft, 'recovered') : null;
    },

    async create(rootId, input) {
      const id = selectedRoot(rootId);
      const draft = draftFor(id, input);
      const access = operation();
      if (await access.verify(id, draft)) return result(draft, 'recovered');
      await access.folder(id, true);
      let uploadConfirmed = false;
      try {
        const response = await access.json(uploadUrl, { ...driveOptions, uploadType: 'multipart', fields: 'id' }, multipart(id, draft));
        if (response?.id !== draft.id) throw uncertain();
        uploadConfirmed = true;
      } catch (error) {
        if (error?.status !== 409 && !(error?.status >= 500)) throw error;
      }
      // 写入应答丢失后只读核对，重试始终沿用调用方已保存的编号。
      try {
        if (await operation().verify(id, draft)) return result(draft, uploadConfirmed ? 'created' : 'recovered');
      } catch (error) {
        if (error?.code === 'drive-create-conflict') throw error;
        throw uncertain();
      }
      throw uncertain();
    },
  };
}
