import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { operationError } from '../../store.mjs';
import { validateNewDriveText } from './create-remote.mjs';
import { protectedDriveStore } from './vault.mjs';

const requestPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const filePattern = /^[a-zA-Z0-9_-]{1,256}$/u;
const storedStates = new Set(['pending', 'uncertain', 'conflict']);
const maximumReceipts = 64;
const empty = Object.freeze({ pending: null, receipts: [] });
export const unavailableDriveCreation = Object.freeze({ available: false, pending: null });

function draftDigest(name, text) {
  return createHash('sha256').update(JSON.stringify([name, text])).digest('hex');
}

function bindingKey(binding) {
  return binding && createHash('sha256').update(JSON.stringify([
    binding.clientId, binding.principal, binding.rootId,
  ])).digest('hex');
}

function validStoredState(value) {
  const record = value?.pending;
  if (!value || !Array.isArray(value.receipts) || value.receipts.length > maximumReceipts
      || !(record === null || (requestPattern.test(record?.requestId || '') && storedStates.has(record.state)
        && (record.fileId === null || filePattern.test(record.fileId)) && typeof record.folderName === 'string'
        && /^[a-f0-9]{64}$/u.test(record.binding)
        && typeof record.name === 'string' && typeof record.text === 'string'
        && record.digest === draftDigest(record.name, record.text)))) return false;
  return value.receipts.every(receipt => requestPattern.test(receipt?.requestId || '')
    && ['created', 'discarded'].includes(receipt.status) && /^[a-f0-9]{64}$/u.test(receipt.binding)
    && /^[a-f0-9]{64}$/u.test(receipt.digest) && (receipt.status === 'discarded'
      || (filePattern.test(receipt.file?.id || '') && receipt.file.path === receipt.file.id && typeof receipt.file.name === 'string')));
}

export function createDriveCreationOutbox({ dataDirectory, crypto }) {
  const directory = join(dataDirectory, 'google-drive-creation');
  const storage = protectedDriveStore(directory, crypto, { validate: validStoredState, limit: 4 * 1024 * 1024 });
  const states = new Map();
  let closed = false;

  async function get(id) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/u.test(id)) throw operationError('项目标识无效。');
    if (!states.has(id)) {
      states.set(id, storage.read(id).then(record => ({ record: record || empty, working: false })).catch(() => {
        throw operationError('无法读取此项目的本机 Drive 新建记录。暂时无法安全地再次新建。', 409);
      }));
    }
    return states.get(id);
  }

  function view(entry, binding, busy = entry.working) {
    const { pending } = entry.record;
    if (!pending) return { available: Boolean(binding), pending: null };
    const attached = pending.binding === bindingKey(binding);
    return {
      available: Boolean(binding),
      ...(busy && { busy: true }),
      pending: {
        requestId: pending.requestId, name: pending.name, text: pending.text, folderName: pending.folderName,
        attached, state: pending.state, canRetry: attached && !busy && pending.state !== 'conflict',
        ...(pending.message && { message: pending.message }),
      },
    };
  }

  async function save(id, entry, next) {
    const prepared = await storage.prepare(next);
    if (closed) throw operationError('协作画布正在退出。', 409);
    storage.save(id, prepared);
    entry.record = next;
  }

  function checkedResult(pending, result) {
    if (!result || result.id !== pending.fileId || result.name !== pending.name || result.path !== pending.fileId
      || !['created', 'recovered'].includes(result.status)) {
      throw operationError('Google Drive 的文件回执不完整，已保留待确认记录。', 409);
    }
    return { id: result.id, name: result.name, path: result.path };
  }

  async function settle(id, entry, pending, status, file) {
    const receipt = { requestId: pending.requestId, digest: pending.digest, binding: pending.binding, status, ...(file && { file }) };
    const receipts = [...entry.record.receipts.slice(-(maximumReceipts - 1)), receipt];
    await save(id, entry, { pending: null, receipts });
    return receipt;
  }

  function response(entry, binding, value) {
    return { ...view(entry, binding, false), status: value.status, ...(value.file && { file: value.file }),
      ...(value.message && { message: value.message }) };
  }

  async function keep(id, entry, binding, pending, state, message) {
    await save(id, entry, { ...entry.record, pending: { ...pending, state, message } });
    return response(entry, binding, { status: state, message });
  }

  async function deliver(id, entry, binding, remote, action) {
    let pending = entry.record.pending;
    if (!binding || pending.binding !== bindingKey(binding)) {
      throw operationError('请重新绑定原来的 Google 账号、客户端与文件夹，再核对这次新建。', 409);
    }
    if (action === 'retry' && pending.state === 'conflict') throw operationError('已发现云端版本冲突，请先核对待办。', 409);
    if (action === 'verify' && !pending.fileId) {
      return response(entry, binding, { status: pending.state, message: '尚未获得文件 ID，创建请求未提交。' });
    }
    const root = binding.rootId;
    try {
      if (!pending.fileId) {
        const fileId = await remote.reserve(root);
        if (typeof fileId !== 'string' || !filePattern.test(fileId)) throw operationError('未收到有效的 Google Drive 文件 ID。', 409);
        await save(id, entry, { ...entry.record, pending: { ...pending, fileId } });
        pending = entry.record.pending;
      }
      const draft = { id: pending.fileId, name: pending.name, text: pending.text };
      const result = action === 'verify' ? await remote.verify(root, draft) : await remote.create(root, draft);
      if (!result) return await keep(id, entry, binding, pending, 'uncertain',
        '云端暂未查到对应文件。可按原编号重试，草稿已保存在本机。');
      const file = checkedResult(pending, result);
      const receipt = await settle(id, entry, pending, 'created', file);
      return response(entry, binding, { ...receipt, message: '已核对文件保存在所选 Google Drive 目录。' });
    } catch (error) {
      if (closed) throw operationError('协作画布正在退出。', 409);
      const conflict = error?.code === 'drive-create-conflict';
      if (conflict) return keep(id, entry,binding,pending,'conflict','原编号的云端文件与本次创建不符。已保留草稿。');
      const message = pending.fileId
        ? '尚未确认云端是否完成创建。可核对或按原编号重试。'
        : '尚未预留云端文件 ID。草稿已保存在本机，可重试。';
      return keep(id, entry,binding,pending,'uncertain',message);
    }
  }

  return {
    async status(id, binding) { return view(await get(id),binding); },

    async command(id, binding, remote, { action, requestId, name, text }) {
      if (closed) throw operationError('协作画布正在退出。', 409);
      if (!['start', 'verify', 'retry', 'discard'].includes(action)) throw operationError('新建请求操作无效。');
      if (typeof requestId !== 'string' || !requestPattern.test(requestId)) throw operationError('新建请求标识无效。');
      const entry = await get(id);
      if (entry.working) throw operationError('该项目的文件创建正在处理，请稍后查看。', 409);
      entry.working = true;
      try {
        const pending = entry.record.pending;
        const known = entry.record.receipts.find(item => item.requestId === requestId);
        if (action === 'start') {
          if (!binding) throw operationError('请先选择并授权项目的 Google Drive 文件夹。', 409);
          const draft = validateNewDriveText({ name, text });
          const scope = bindingKey(binding);
          const digest = draftDigest(draft.name, draft.text);
          if (known) {
            if (known.binding !== scope || known.digest !== digest) throw operationError('此新建编号已用于其他文件。', 409);
            return response(entry,binding,known);
          }
          if (pending) {
            if (pending.requestId !== requestId || pending.binding !== scope || pending.digest !== digest) {
              throw operationError('请先处理当前待确认的新建文件。', 409);
            }
            return response(entry,binding,{ status: pending.state, message: pending.message });
          }
          await save(id, entry, {
            ...entry.record,
            pending: { requestId, ...draft, digest, binding: scope, folderName: binding.folderName,
              state: 'pending', fileId: null },
          });
          return await deliver(id, entry, binding, remote, action);
        }
        if (known) {
          if (known.binding !== bindingKey(binding) && known.status !== 'discarded') {
            throw operationError('此新建编号关联其他云端文件夹。', 409);
          }
          return response(entry,binding,known);
        }
        if (!pending || pending.requestId !== requestId) throw operationError('此待确认的新建记录已变更。', 409);
        if (action === 'discard') {
          return response(entry,binding,await settle(id,entry,pending,'discarded'));
        }
        return await deliver(id, entry, binding, remote, action);
      } finally {
        entry.working = false;
      }
    },

    close() { closed = true; },
  };
}
