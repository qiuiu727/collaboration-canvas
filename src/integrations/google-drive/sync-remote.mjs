import { createHash, randomBytes } from 'node:crypto';

const endpoint = 'https://www.googleapis.com/drive/v3/files';
const uploadEndpoint = 'https://www.googleapis.com/upload/drive/v3/files';
const appSpace = 'appDataFolder';
const mimeType = 'application/json';
const format = 'canvas-project-v1';
const idPattern = /^[A-Za-z0-9_-]{1,96}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const fields = 'id,spaces,mimeType,appProperties,trashed,size';
const maxParents = 16;
const maxSnapshotBytes = 4.5 * 1024 * 1024;
const maxMetadataBytes = 1024 * 1024;
const maxEntries = 500;
const maxPages = 8;

function syncError(status, message) {
  return Object.assign(new Error(message), { status });
}

function invalidMetadata() {
  return syncError(502, 'Google Drive 返回的同步索引无效。');
}

function incompleteListing() {
  return syncError(409, '无法取得完整的云端同步历史，未合并或上传。');
}

function existingConflict() {
  return syncError(409, '云端已存在此同步编号，但无法确认它与待发送的快照一致。');
}

function oversizedSnapshot() {
  return syncError(413, 'Google Drive 同步快照超过 4.5 MiB。');
}

function responseError(status) {
  if (status === 401) return syncError(401, 'Google Drive 同步授权已失效，请重新连接。');
  if (status === 403) return syncError(403, '当前 Google Drive 授权不允许访问应用数据。');
  if (status === 404) return syncError(404, 'Google Drive 同步快照不可访问。');
  if (status === 409) return existingConflict();
  if (status === 429) return syncError(429, 'Google Drive 同步请求过多，请稍后重试。');
  return syncError(502, 'Google Drive 同步请求未完成，请稍后重试。');
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validId(id) {
  return typeof id === 'string' && idPattern.test(id) && id !== 'root' && id !== appSpace;
}

function validParents(parents, id) {
  return Array.isArray(parents) && parents.length <= maxParents && new Set(parents).size === parents.length
    && parents.every(parent => validId(parent) && parent !== id);
}

function validEnvelope(envelope, id) {
  return record(envelope) && Object.keys(envelope).length === 3 && record(envelope.snapshot)
    && validParents(envelope.parents, id) && typeof envelope.date === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(envelope.date)
    && Number.isFinite(Date.parse(envelope.date));
}

function sameParents(first, second) {
  return first.length === second.length && first.every((parent, index) => parent === second[index]);
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function parseJson(bytes, invalid) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw invalid(); }
}

function checkedId(id) {
  if (!validId(id)) throw syncError(400, 'Google Drive 同步编号无效。');
  return id;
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
    if (error?.status) throw error;
    throw responseError(502);
  } finally {
    reader.releaseLock();
  }
}

function indexedSnapshot(item, key, expectedId) {
  if (!record(item) || !validId(item.id) || (expectedId !== undefined && item.id !== expectedId)) {
    throw invalidMetadata();
  }
  const props = item.appProperties;
  if (item.trashed === true || !Array.isArray(item.spaces) || !item.spaces.includes(appSpace)
      || item.mimeType !== mimeType || props?.format !== format || props?.key !== key) {
    throw responseError(404);
  }
  if (!record(props) || typeof props.sha !== 'string' || !digestPattern.test(props.sha)) throw invalidMetadata();
  const parents = [];
  for (let index = 0; index < maxParents && Object.hasOwn(props, 'p' + index); index += 1) {
    parents.push(props['p' + index]);
  }
  if (!validParents(parents, item.id) || Object.keys(props).length !== 3 + parents.length) throw invalidMetadata();
  return { id: item.id, parents, sha: props.sha, size: item.size };
}

function multipart(key, id, envelope, bytes) {
  const appProperties = { format, key, sha: digest(bytes) };
  for (const [index, parent] of envelope.parents.entries()) appProperties['p' + index] = parent;
  const metadata = { id, name: 'canvas-project-snapshot.json', mimeType, parents: [appSpace], appProperties };
  const boundary = 'canvas_' + randomBytes(24).toString('hex');
  const header = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`
    + `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`;
  return {
    headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
    body: Buffer.concat([Buffer.from(header), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]),
  };
}

export function createSyncRemote({ fetcher = fetch, getAccessToken }) {
  if (typeof fetcher !== 'function' || typeof getAccessToken !== 'function') {
    throw new TypeError('缺少 Google Drive 同步访问接口。');
  }

  function operation() {
    const signal = AbortSignal.timeout(20000);
    let token;
    let refreshed = false;

    async function request(address, query, options = {}) {
      const url = new URL(address);
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      token ??= await accessToken();
      const send = async () => {
        try {
          return await fetcher(url, { method: 'GET', ...options,
            headers: { ...options.headers, Authorization: 'Bearer ' + token }, redirect: 'error', signal });
        } catch {
          if (signal.aborted) throw syncError(504, 'Google Drive 同步请求超时，请重试。');
          throw responseError(502);
        }
      };
      let response = await send();
      if (response.status === 401 && !refreshed) {
        await response.body?.cancel().catch(() => {});
        refreshed = true;
        token = await accessToken({ forceRefresh: true });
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
      return parseJson(await boundedBytes(response, maxMetadataBytes, invalidMetadata), invalidMetadata);
    }

    async function readSnapshot(key, id) {
      const address = endpoint + '/' + id;
      const item = indexedSnapshot(await json(address, { fields }), key, id);
      if (Number(item.size) > maxSnapshotBytes) throw oversizedSnapshot();
      const response = await request(address, { alt: 'media' });
      const bytes = await boundedBytes(response, maxSnapshotBytes, oversizedSnapshot);
      if (digest(bytes) !== item.sha) throw existingConflict();
      const envelope = parseJson(bytes, invalidMetadata);
      if (!validEnvelope(envelope, id) || !sameParents(envelope.parents, item.parents)) throw invalidMetadata();
      return { bytes, envelope };
    }

    return { json, readSnapshot };
  }

  async function accessToken(options) {
    let value;
    try { value = await getAccessToken(options); }
    catch (error) { throw responseError([401, 403, 429].includes(error?.status) ? error.status : 502); }
    if (typeof value !== 'string' || !value || /\s/u.test(value)) throw responseError(401);
    return value;
  }

  return {
    async reserve() {
      const response = await operation().json(endpoint + '/generateIds', { count: '1', space: appSpace, type: 'files' });
      if (response?.space !== appSpace || !Array.isArray(response.ids) || response.ids.length !== 1
          || !validId(response.ids[0])) throw invalidMetadata();
      return response.ids[0];
    },

    async list(key) {
      checkedId(key);
      const access = operation();
      const query = { spaces: appSpace, corpora: 'user', orderBy: 'createdTime asc', pageSize: '100',
        fields: 'nextPageToken,incompleteSearch,files(' + fields + ')',
        q: `trashed = false and appProperties has { key='format' and value='${format}' }`
          + ` and appProperties has { key='key' and value='${key}' }` };
      const entries = new Map();
      const tokens = new Set();
      let pageToken;
      for (let page = 0; page < maxPages; page += 1) {
        const response = await access.json(endpoint, { ...query, ...(pageToken && { pageToken }) });
        if (!record(response) || (response.files !== undefined && !Array.isArray(response.files))
            || (response.incompleteSearch !== undefined && typeof response.incompleteSearch !== 'boolean')) {
          throw invalidMetadata();
        }
        if (response.incompleteSearch === true) throw incompleteListing();
        for (const item of response.files ?? []) {
          const { id, parents } = indexedSnapshot(item, key);
          if (entries.has(id) || entries.size === maxEntries) throw incompleteListing();
          entries.set(id, { id, parents });
        }
        pageToken = response.nextPageToken;
        if (pageToken === undefined || pageToken === '') return [...entries.values()];
        if (typeof pageToken !== 'string' || pageToken.length > 4096 || tokens.has(pageToken)
            || entries.size === maxEntries) throw incompleteListing();
        tokens.add(pageToken);
      }
      throw incompleteListing();
    },

    async read(key, id) {
      const { envelope } = await operation().readSnapshot(checkedId(key), checkedId(id));
      return envelope;
    },

    async put(key, id, envelope) {
      checkedId(key);
      checkedId(id);
      const invalid = () => syncError(400, '待发送的 Google Drive 同步快照格式无效。');
      if (!validEnvelope(envelope, id)) throw invalid();
      let bytes;
      try { bytes = Buffer.from(JSON.stringify(envelope), 'utf8'); }
      catch { throw invalid(); }
      if (bytes.length > maxSnapshotBytes) throw oversizedSnapshot();
      const serialized = parseJson(bytes, invalid);
      if (!validEnvelope(serialized, id)) throw invalid();
      const access = operation();
      try {
        const created = await access.json(uploadEndpoint, { uploadType: 'multipart', fields: 'id' },
          { method: 'POST', ...multipart(key, id, serialized, bytes) });
        if (created?.id !== id) throw invalidMetadata();
        return { id, reused: false };
      } catch (error) {
        if (error?.status !== 409) throw error;
      }
      // 仅同一编号、命名空间和原始字节都一致时，才确认上一次写入已经完成。
      let observed;
      try { observed = await access.readSnapshot(key, id); }
      catch (error) {
        if ([404, 409, 413].includes(error?.status)) throw existingConflict();
        throw error;
      }
      if (!observed.bytes.equals(bytes)) throw existingConflict();
      return { id, reused: true };
    },
  };
}
