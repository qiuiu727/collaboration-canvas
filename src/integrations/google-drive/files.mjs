import { createHash } from 'node:crypto';
import { MIMEType } from 'node:util';

const endpoint = 'https://www.googleapis.com/drive/v3/files';
const folderType = 'application/vnd.google-apps.folder';
const documentType = 'application/vnd.google-apps.document';
const shortcutType = 'application/vnd.google-apps.shortcut';
const fileFields = 'id,name,mimeType,parents,trashed,driveId,isAppAuthorized,size,version,modifiedTime,capabilities(canDownload,canListChildren,canModifyContent,canAddChildren)';
const textTypes = new Set(['application/json', 'application/javascript', 'application/ndjson', 'application/xml', 'application/yaml', 'application/x-yaml']);
const textExtensions = /\.(?:txt|md|markdown|csv|tsv|json|jsonl|ndjson|xml|yaml|yml|html|css|js|mjs|cjs|ts|ps1|py|c|h|cpp|ini|toml|log)$/iu;
const mimeParameter = /; *[!#$%&'*+.^_`|~0-9a-z-]+=(?:[!#$%&'*+.^_`|~0-9a-z-]+|"(?:[^"\\]|\\[ -~])*") */giu;
const fileIdPattern = /^[A-Za-z0-9_-]{1,256}$/u;
const maximumBytes = 384 * 1024;
const maximumMetadata = 1024 * 1024;
const maximumEntries = 300;
const maximumPages = 8;

function driveError(status, message) {
  return Object.assign(new Error(message), { status });
}

function validId(id) {
  return typeof id === 'string' && fileIdPattern.test(id) && id !== 'root' && id !== 'appDataFolder';
}

function selectedId(root) {
  const id = typeof root === 'string' ? root : root?.id;
  if (!validId(id)) throw driveError(400, '请选择已授权的 Google Drive 文件夹。');
  return id;
}

export function pathIds(relative, rootId) {
  if (relative === '') return [];
  if (typeof relative !== 'string') throw driveError(400, 'Google Drive 文件路径无效。');
  const ids = relative.split('/');
  if (ids.length > 100 || ids.some(id => !validId(id) || id === rootId) || new Set(ids).size !== ids.length) {
    throw driveError(400, 'Google Drive 文件路径无效。');
  }
  return ids;
}

function isChild(item, parent) {
  return Array.isArray(item.parents) && item.parents.length === 1 && item.parents[0] === parent.id;
}

function visible(item) {
  return validId(item?.id) && typeof item.name === 'string' && typeof item.mimeType === 'string'
    && item.isAppAuthorized === true && item.trashed !== true && item.mimeType !== shortcutType;
}

function textBlobType(item) {
  if (typeof item?.mimeType !== 'string') return null;
  try {
    const type = new MIMEType(item.mimeType);
    if (type.type === 'text' || textTypes.has(type.essence)
      || (type.essence === 'application/octet-stream' && typeof item.name === 'string' && textExtensions.test(item.name))) {
      return type;
    }
  } catch { /* 无法解析的媒体类型。 */ }
  return null;
}

function supportedText(item) {
  return item.mimeType === documentType || textBlobType(item) !== null;
}

export function writableDriveText(item) {
  const type = textBlobType(item);
  if (!type || item.mimeType.length > 256 || /[^ -~]/u.test(item.mimeType)) return false;
  const separator = item.mimeType.indexOf(';');
  const essence = separator < 0 ? item.mimeType : item.mimeType.slice(0, separator);
  if (essence.toLowerCase() !== type.essence) return false;
  if (separator < 0) return true;

  // MIMEType 会忽略畸形参数并折叠重复键。写回前核对完整语法和参数数量。
  const parameters = item.mimeType.slice(separator);
  const matches = parameters.match(mimeParameter) ?? [];
  if (matches.join('') !== parameters || matches.length !== [...type.params].length) return false;
  const charset = type.params.get('charset');
  return charset === null || charset.toLowerCase() === 'utf-8';
}

function tooLarge(value, limit) {
  return typeof value === 'string' && /^\d+$/u.test(value) && Number(value) > limit;
}

function largeBlob(item) {
  return item.mimeType !== documentType && tooLarge(item.size, maximumBytes);
}

function previewable(item) {
  return supportedText(item) && item.capabilities?.canDownload !== false && !largeBlob(item);
}

async function responseBytes(response, limit, overflow) {
  if (tooLarge(response.headers.get('content-length'), limit)) {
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
      size += value.length;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        throw overflow();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error?.status) throw error;
    throw driveError(502, '读取 Google Drive 响应时连接中断。');
  } finally {
    reader.releaseLock();
  }
}

function responseError(status) {
  if (status === 401) return driveError(401, 'Google Drive 登录已失效，请重新连接。');
  if (status === 403) return driveError(403, 'Google Drive 拒绝此操作，请检查该项目所用账号和单项授权。');
  if (status === 404) return driveError(404, 'Google Drive 条目不可访问，可能已移动或尚未授权。');
  if (status === 429) return driveError(429, 'Google Drive 请求过多，请稍后重试。');
  return driveError(502, 'Google Drive 请求未完成，请稍后重试。');
}

export function createDriveFiles({ fetcher = fetch, getAccessToken }) {
  if (typeof fetcher !== 'function' || typeof getAccessToken !== 'function') throw new TypeError('缺少 Google Drive 访问接口。');

  function operation() {
    let token;
    let refreshed = false;
    const signal = AbortSignal.timeout(20000);

    async function send(url) {
      if (typeof token !== 'string' || !token || /\s/u.test(token)) throw responseError(401);
      try {
        return await fetcher(url, { method: 'GET', headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal });
      } catch {
        throw signal.aborted ? driveError(504, '访问 Google Drive 超时，请重试。') : responseError(502);
      }
    }

    async function request(path, options) {
      const url = new URL(endpoint + path);
      for (const [key, value] of Object.entries(options)) url.searchParams.set(key, value);
      token ??= await getAccessToken();
      let response = await send(url);
      if (response.status === 401 && !refreshed) {
        await response.body?.cancel().catch(() => {});
        refreshed = true;
        token = await getAccessToken({ forceRefresh: true });
        response = await send(url);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw Object.assign(responseError(response.status), { remoteStatus: response.status });
      }
      return response;
    }

    async function json(path, options) {
      const response = await request(path, options);
      const bytes = await responseBytes(response, maximumMetadata, () => driveError(502, 'Google Drive 目录信息过大。'));
      try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch { throw driveError(502, 'Google Drive 返回的目录信息无效。'); }
    }

    async function metadata(id) {
      const item = await json('/' + id, { fields: fileFields, supportsAllDrives: 'true' });
      if (item?.id !== id) throw driveError(502, 'Google Drive 返回的条目标识无效。');
      if (item.trashed === true) throw driveError(404, 'Google Drive 条目已移入回收站。');
      if (item.isAppAuthorized !== true) throw driveError(403, '请在 Google Drive 文件选择器中单独授权此条目。');
      if (item.mimeType === shortcutType) throw driveError(415, '请选择 Google Drive 原始条目开启预览。');
      if (!visible(item)) throw driveError(502, 'Google Drive 返回的条目信息无效。');
      return item;
    }

    async function chain(rootId, ids) {
      const result = [await metadata(rootId)];
      for (const id of ids) {
        const parent = result.at(-1);
        assertFolder(parent);
        const item = await metadata(id);
        if (!isChild(item, parent)) throw driveError(404, 'Google Drive 条目已移动或位于所选文件夹之外，请重新打开目录。');
        result.push(item);
      }
      return result;
    }

    return { json, metadata, chain, request };
  }

  function assertFolder(item) {
    if (item.mimeType !== folderType) throw driveError(400, '请选择 Google Drive 文件夹。');
    if (item.capabilities?.canListChildren === false) throw driveError(403, '当前账号没有查看此文件夹内容的权限。');
  }

  async function inspectWrite(root, relative) {
    const rootId = selectedId(root);
    const ids = pathIds(relative, rootId);
    if (!ids.length) throw driveError(400, '请选择 Google Drive 文本文件。');
    const inspected = await operation().chain(rootId, ids);
    const item = inspected.at(-1);
    if (!writableDriveText(item) || !previewable(item)) {
      throw driveError(415, '当前文件格式仅支持预览。');
    }
    if (item.capabilities?.canModifyContent !== true) throw driveError(403, '当前 Google Drive 权限禁止修改文件内容。');
    if (typeof item.version !== 'string' || !/^\d+$/u.test(item.version)) {
      throw driveError(409, 'Google Drive 未提供可核对的文件版本。');
    }
    const ancestorsRevision = ids.length === 1 ? '' : JSON.stringify(inspected.slice(1, -1)
      .map(folder => [folder.id, folder.version ?? null, folder.modifiedTime ?? null]));
    return { id: item.id, name: item.name, mimeType: item.mimeType, parents: item.parents,
      version: item.version, size: item.size, canModifyContent: true, ancestorsRevision };
  }

  return {
    inspectWrite,
    async folder(id) {
      const item = await operation().metadata(selectedId(id));
      assertFolder(item);
      return { id: item.id, name: item.name };
    },

    async list(root, relative = '') {
      const rootId = selectedId(root);
      const ids = pathIds(relative, rootId);
      const access = operation();
      const current = (await access.chain(rootId, ids)).at(-1);
      assertFolder(current);
      if (current.driveId !== undefined && !validId(current.driveId)) throw driveError(502, 'Google Drive 的共享云端硬盘编号无效。');
      const query = {
        q: "'" + current.id + "' in parents and trashed = false",
        fields: 'nextPageToken,incompleteSearch,files(' + fileFields + ')',
        orderBy: 'folder,name_natural',
        spaces: 'drive',
        pageSize: '100',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
        corpora: current.driveId ? 'drive' : 'user',
        ...(current.driveId && { driveId: current.driveId }),
      };
      const entries = new Map();
      const seen = new Set();
      let pageToken;
      let truncated = false;
      let restarted = false;
      for (let page = 0; page < maximumPages; page += 1) {
        let response;
        try { response = await access.json('', { ...query, ...(pageToken && { pageToken }) }); }
        catch (error) {
          if (!pageToken || restarted || ![400, 410].includes(error.remoteStatus)) throw error;
          // 游标失效后从第一页重读一次，丢弃前一轮的条目。
          entries.clear();
          seen.clear();
          pageToken = undefined;
          truncated = false;
          restarted = true;
          page = -1;
          continue;
        }
        if (!response || typeof response !== 'object' || Array.isArray(response)
            || (response.files !== undefined && !Array.isArray(response.files))) {
          throw driveError(502, 'Google Drive 返回的文件列表无效。');
        }
        for (const item of response.files || []) {
          if (!visible(item) || !isChild(item, current) || item.id === rootId || ids.includes(item.id) || entries.has(item.id)) continue;
          if (entries.size === maximumEntries) {
            truncated = true;
            break;
          }
          const directory = item.mimeType === folderType;
          entries.set(item.id, { name: item.name, path: ids.concat(item.id).join('/'), directory, editable: false,
            previewable: !directory && previewable(item) });
        }
        truncated ||= response.incompleteSearch === true;
        pageToken = response.nextPageToken;
        if (!pageToken) break;
        if (entries.size === maximumEntries || page + 1 === maximumPages || typeof pageToken !== 'string'
            || pageToken.length > 4096 || seen.has(pageToken)) {
          truncated = true;
          break;
        }
        seen.add(pageToken);
      }
      const verifiedFolder = (await access.chain(rootId, ids)).at(-1);
      assertFolder(verifiedFolder);
      return {
        relative,
        canCreate: ids.length === 0 && verifiedFolder.capabilities?.canAddChildren === true,
        entries: [...entries.values()].sort((a, b) => Number(b.directory) - Number(a.directory)
          || a.name.localeCompare(b.name, 'zh-CN') || a.path.localeCompare(b.path)),
        truncated,
      };
    },

    async read(root, relative, bytesOnly = false) {
      const rootId = selectedId(root);
      const ids = pathIds(relative, rootId);
      if (!ids.length) throw driveError(400, '请选择 Google Drive 文本文件。');
      const access = operation();
      const before = await access.chain(rootId, ids);
      const item = before.at(-1);
      if (!supportedText(item)) throw driveError(415, '此 Google Drive 文件类型暂不支持文本预览。');
      if (item.capabilities?.canDownload === false) throw driveError(403, '当前账号没有下载或导出此文件的权限。');
      const overflow = () => driveError(413, 'Google Drive 文本超过 384 KiB，无法预览。');
      if (largeBlob(item)) throw overflow();
      const response = item.mimeType === documentType
        ? await access.request('/' + item.id + '/export', { mimeType: 'text/plain' })
        : await access.request('/' + item.id, { alt: 'media', supportsAllDrives: 'true' });
      const bytes = await responseBytes(response, maximumBytes, overflow);
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { throw driveError(415, '此 Google Drive 文件不是有效的 UTF-8 文本。'); }
      if (text.includes('\0')) throw driveError(415, '此 Google Drive 文件无法按文本预览。');
      const after = await access.chain(rootId, ids);
      if (!previewable(after.at(-1)) || after.some((entry, index) => entry.version !== before[index].version
          || entry.modifiedTime !== before[index].modifiedTime || entry.mimeType !== before[index].mimeType)) {
        throw driveError(409, 'Google Drive 文件或目录在读取期间发生变化，请重新打开。');
      }
      if (bytesOnly) {
        if (typeof item.version !== 'string' || !/^\d+$/u.test(item.version)) {
          throw driveError(409, 'Google Drive 未提供可核对的文件版本。');
        }
        return { bytes, revision: item.version };
      }
      return { text, revision: item.version || createHash('sha256').update(bytes).digest('hex'), editable: false };
    },
  };
}
