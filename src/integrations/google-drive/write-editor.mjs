import { createHash, randomUUID } from 'node:crypto';
import { pathIds, writableDriveText } from './files.mjs';

const fileId = /^[A-Za-z0-9_-]{1,256}$/u;
const approvalDecisions = new Set(['allow-once', 'deny', 'cancel']);
const bom = Buffer.from([0xef, 0xbb, 0xbf]);
const maxBytes = 384 * 1024;
const expiryMs = 30 * 60 * 1000;
const maxEntries = 24;

function editError(status, message) {
  return Object.assign(new Error(message), { status });
}

function staleEdit() {
  return editError(409, '此编辑已过期或对应另一文件，请保留草稿并重新打开。');
}

function conflict() {
  return { status: 'conflict' };
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function validId(value) {
  return typeof value === 'string' && fileId.test(value) && value !== 'root' && value !== 'appDataFolder';
}

function editPath(root, relative) {
  if (!validId(root)) throw editError(400, '请选择已授权的 Google Drive 文件夹。');
  const ids = pathIds(relative, root);
  if (!ids.length) throw editError(400, '请选择所选 Google Drive 文件夹中的文本文件。');
  return { root, relative, key: root + '/' + relative, id: ids.at(-1), parent: ids.at(-2) ?? root, ancestors: ids.slice(0, -1) };
}

function ancestryRevision(scope, stamp) {
  if (!scope.ancestors.length && (stamp == null || stamp === '')) return '';
  if (scope.ancestors.length && typeof stamp === 'string' && stamp.length <= 64 * 1024) {
    let ancestors;
    try { ancestors = JSON.parse(stamp); } catch { /* 无效的目录版本证明。 */ }
    if (Array.isArray(ancestors) && ancestors.length === scope.ancestors.length && ancestors.every((folder, index) => {
      if (!Array.isArray(folder) || folder.length !== 3 || folder[0] !== scope.ancestors[index]) return false;
      const [, version, modifiedTime] = folder;
      return (version !== null || modifiedTime !== null)
        && (version === null || (typeof version === 'string' && /^\d{1,24}$/u.test(version)))
        && (modifiedTime === null || (typeof modifiedTime === 'string' && Number.isFinite(Date.parse(modifiedTime))));
    })) return stamp;
  }
  throw editError(409, '无法核对 Google Drive 子文件夹的当前版本。');
}

function utf8Draft(raw) {
  const withBom = raw.subarray(0, bom.length).equals(bom);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw.subarray(withBom ? bom.length : 0)); }
  catch { throw editError(415, '此文件并非 UTF-8 文本，只能只读预览。'); }
  if (text.includes('\0')) throw editError(415, '此文件含空字符，只能只读预览。');
  const endings = new Set(text.match(/\r\n|\r|\n/gu));
  if (endings.size > 1) throw editError(415, '此文件混用多种换行格式，只能只读预览。');
  return { text: text.replace(/\r\n|\r/gu, '\n'), eol: endings.values().next().value ?? '\n', withBom };
}

function encodedDraft(text, format) {
  if (typeof text !== 'string' || !text.isWellFormed() || text.includes('\0')) {
    throw editError(400, '无法将草稿保存为 UTF-8 文本。');
  }
  if (text.length > maxBytes) throw editError(413, '草稿超过 Google Drive 编辑上限 384 KiB。');
  const content = text.replace(/\r\n|\r|\n/gu, format.eol);
  if (Buffer.byteLength(content) + (format.withBom ? bom.length : 0) > maxBytes) {
    throw editError(413, '草稿超过 Google Drive 编辑上限 384 KiB。');
  }
  const bytes = Buffer.from(content);
  return format.withBom ? Buffer.concat([bom, bytes]) : bytes;
}

function sameBaseline(first, second) {
  return first.etag === second.etag && first.revision === second.revision && first.mimeType === second.mimeType
    && first.ancestorsRevision === second.ancestorsRevision;
}

function fileBaseline(item, etag) {
  return { etag, revision: item.version, mimeType: item.mimeType, ancestorsRevision: item.ancestorsRevision };
}

export function createWriteEditor({ inspect, read, mcp, now = Date.now }) {
  if (typeof inspect !== 'function' || typeof read !== 'function' || typeof mcp?.metadata !== 'function'
      || typeof mcp?.upload !== 'function' || typeof mcp?.respond !== 'function') {
    throw new TypeError('缺少 Google Drive 原位编辑接口。');
  }
  const entries = new Map();

  async function restMetadata(scope) {
    const item = await inspect(scope.root, scope.relative);
    if (item?.id !== scope.id || !Array.isArray(item.parents) || item.parents.length !== 1 || item.parents[0] !== scope.parent
        || item.trashed === true || item.isAppAuthorized === false) {
      throw editError(404, '此文件已移动、回收或失去此项目的单项授权。');
    }
    if (item.canModifyContent !== true || item.readOnly === true) throw editError(403, '当前账号无法修改此文件。');
    if (!writableDriveText(item)) {
      throw editError(415, '此 Google Drive 文件类型只可预览，无法原位修改。');
    }
    if (typeof item.version !== 'string' || !/^\d{1,24}$/u.test(item.version)) {
      throw editError(409, '无法确认 Google Drive 文件当前版本。');
    }
    if (Number(item.size) > maxBytes) throw editError(413, '文件超过 Google Drive 编辑上限 384 KiB。');
    return { ...item, ancestorsRevision: ancestryRevision(scope, item.ancestorsRevision) };
  }

  async function mcpETag(expectedParent, item) {
    const metadata = await mcp.metadata(item.id);
    if (metadata?.status === 'approval-required') throw editError(403, 'Google Drive 尚未允许获取安全编辑所需的版本信息。');
    const parent = metadata?.parentId ?? (Array.isArray(metadata?.parents) && metadata.parents.length === 1 ? metadata.parents[0] : undefined);
    if (metadata?.id !== item.id || metadata.mimeType !== item.mimeType || parent !== expectedParent || metadata.trashed === true) {
      throw editError(409, 'Google Drive 无法确认此文件仍位于所选目录。');
    }
    const flags = [metadata.readOnly, metadata.trashed];
    const canEdit = metadata.capabilities?.canEdit ?? metadata.canEdit;
    if (flags.some(flag => flag !== false && flag != null) || canEdit === false
        || (flags.some(flag => flag == null) && canEdit !== true)) {
      throw editError(403, 'Google Drive 未确认此文件可编辑。');
    }
    if (typeof metadata.etag !== 'string' || !metadata.etag.trim() || metadata.etag.length > 4096) {
      throw editError(409, 'Google Drive 没有提供可用于安全写入的版本标识。');
    }
    return metadata.etag;
  }

  async function capture(scope, expectedAncestors) {
    const before = await restMetadata(scope);
    if (expectedAncestors !== undefined && before.ancestorsRevision !== expectedAncestors) {
      throw editError(409, 'Google Drive 子文件夹已变化，无法核对原路径上的文件。');
    }
    const baseline = fileBaseline(before, await mcpETag(scope.parent, before));
    const file = await read(scope.root, scope.relative);
    if (!(file?.bytes instanceof Uint8Array)) throw editError(502, '无法获取 Google Drive 原始文件字节。');
    if (file.bytes.byteLength > maxBytes) throw editError(413, '文件超过 Google Drive 编辑上限 384 KiB。');
    const bytes = Buffer.from(file.bytes);
    const latestETag = await mcpETag(scope.parent, before);
    const after = await restMetadata(scope);
    if (!sameBaseline(baseline, fileBaseline(after, latestETag)) || file.revision !== baseline.revision) {
      throw editError(409, '读取过程中云端文件或文件夹发生变化，请重新打开。');
    }
    return { bytes, ...baseline };
  }

  async function stillCurrent(scope, baseline) {
    const item = await restMetadata(scope);
    if (!sameBaseline(baseline, fileBaseline(item, baseline.etag))) return false;
    const etag = await mcpETag(scope.parent, item);
    const after = await restMetadata(scope);
    return sameBaseline(baseline, fileBaseline(after, etag));
  }

  function entryFor(key, token, state) {
    const entry = entries.get(key);
    if (!entry || entry.token !== token || entry.state !== state || entry.expiresAt <= now()) throw staleEdit();
    return entry;
  }

  function forget(entry) {
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
  }

  function active(entry) {
    return entries.get(entry.key) === entry && entry.expiresAt > now();
  }

  function discardApproval(id) {
    if (typeof id !== 'string' || typeof mcp.discard !== 'function') return;
    try { Promise.resolve(mcp.discard(id)).catch(() => {}); } catch {}
  }

  async function verify(scope, entry) {
    if (!active(entry)) return { status: 'uncertain' };
    entry.state = 'checking';
    let observed;
    try { observed = await capture(scope, entry.baseline.ancestorsRevision); }
    catch {
      entry.state = 'uncertain';
      return { status: 'uncertain' };
    }
    if (!active(entry)) return { status: 'uncertain' };
    if (observed.mimeType === entry.baseline.mimeType && observed.etag !== entry.baseline.etag
        && digest(observed.bytes) === entry.expectedHash) {
      forget(entry);
      return { status: 'saved', verified: true };
    }
    if (!sameBaseline(entry.baseline, observed)) {
      forget(entry);
      return conflict();
    }
    // 仍然读到原版时，早前超时的请求可能尚未完成。
    entry.state = 'uncertain';
    return { status: 'uncertain' };
  }

  async function finalize(scope, entry, response) {
    if (response?.status === 'denied' || response?.status === 'cancelled') {
      forget(entry);
      return { status: response.status };
    }
    if (response?.status === 'approval-required') {
      const approval = response.approval;
      const expiresAt = typeof approval?.expiresAt === 'number' ? approval.expiresAt : Date.parse(approval?.expiresAt);
      if (!active(entry) || typeof approval?.id !== 'string' || !approval.id || approval.id.length > 256
          || approval.tool !== 'upload_file_revision' || !Number.isFinite(expiresAt) || expiresAt <= now()
          || entry.approvalIds.has(approval.id) || entry.approvalIds.size >= 4) {
        discardApproval(approval?.id);
        forget(entry);
        return { status: 'cancelled' };
      }
      entry.approvalIds.add(approval.id);
      entry.approval = { id: approval.id, expiresAt };
      entry.state = 'approval';
      return { status: 'approval-required', approval };
    }
    return verify(scope, entry);
  }

  async function initialCheck(scope, entry) {
    try { return await stillCurrent(scope, entry.baseline) && active(entry); }
    catch (error) {
      forget(entry);
      if ([403, 404, 409, 412, 413, 415].includes(error?.status)) return false;
      throw editError([401, 429].includes(error?.status) ? error.status : 502, '无法核对 Google Drive 文件版本，请保留草稿。');
    }
  }

  async function sendOnce(scope, entry, send) {
    let result;
    try { result = await send(); }
    catch (error) {
      if ([409, 412].includes(error?.status)) {
        forget(entry);
        return conflict();
      }
      return verify(scope, entry);
    }
    return finalize(scope, entry, result);
  }

  return {
    async open(root, relative) {
      const scope = editPath(root, relative);
      const { key } = scope;
      for (const entry of entries.values()) {
        if (entry.expiresAt > now() && (entry.state !== 'approval' || entry.approval.expiresAt > now())) continue;
        discardApproval(entry.approval?.id);
        forget(entry);
      }
      const previous = entries.get(key);
      if (previous && previous.state !== 'editable') throw staleEdit();
      if (!previous && entries.size >= maxEntries) throw editError(429, '打开的 Google Drive 编辑过多，请稍后重试。');
      const entry = { key, state: 'opening', token: randomUUID(), expiresAt: now() + expiryMs };
      entries.set(key, entry);
      try {
        const { bytes, ...baseline } = await capture(scope);
        if (!active(entry)) throw staleEdit();
        const { text, ...format } = utf8Draft(bytes);
        Object.assign(entry, { state: 'editable', baseline, format, originalHash: digest(bytes) });
        return { text, editToken: entry.token, mimeType: baseline.mimeType };
      } catch (error) {
        forget(entry);
        throw error;
      }
    },

    async save(root, relative, { editToken, text } = {}) {
      const scope = editPath(root, relative);
      const entry = entryFor(scope.key, editToken, 'editable');
      const bytes = encodedDraft(text, entry.format);
      entry.expectedHash = digest(bytes);
      entry.state = 'checking';
      if (!await initialCheck(scope, entry) || !active(entry)) {
        forget(entry);
        return conflict();
      }
      if (entry.expectedHash === entry.originalHash) {
        forget(entry);
        return { status: 'unchanged', verified: true };
      }
      entry.approvalIds = new Set();
      entry.state = 'sending';
      return sendOnce(scope, entry, () => mcp.upload({ fileId: scope.id, contentMimeType: entry.baseline.mimeType,
        etag: entry.baseline.etag, base64Content: bytes.toString('base64') }));
    },

    async approve(root, relative, { editToken, approvalId, decision } = {}) {
      const scope = editPath(root, relative);
      const entry = entryFor(scope.key, editToken, 'approval');
      if (entry.approval.id !== approvalId || !approvalDecisions.has(decision)) throw staleEdit();
      if (entry.approval.expiresAt <= now()) {
        discardApproval(approvalId);
        forget(entry);
        throw staleEdit();
      }
      entry.state = 'sending';
      if (decision !== 'allow-once') {
        forget(entry);
        try { await mcp.respond({ approvalId, decision }); } catch {}
        return { status: decision === 'deny' ? 'denied' : 'cancelled' };
      }
      let current;
      try { current = await initialCheck(scope, entry); }
      catch (error) {
        discardApproval(approvalId);
        throw error;
      }
      if (!current || !active(entry) || entry.approval.expiresAt <= now()) {
        discardApproval(approvalId);
        forget(entry);
        return conflict();
      }
      entry.approval = undefined;
      return sendOnce(scope, entry, () => mcp.respond({ approvalId, decision }));
    },

    async resolve(root, relative, { editToken } = {}) {
      const scope = editPath(root, relative);
      return verify(scope, entryFor(scope.key, editToken, 'uncertain'));
    },

    clear() {
      for (const entry of entries.values()) discardApproval(entry.approval?.id);
      entries.clear();
    },
  };
}
