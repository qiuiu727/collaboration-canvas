import { createHash, randomUUID } from 'node:crypto';

const endpoint = 'https://drivemcp.googleapis.com/mcp/v1';
const protocolVersion = '2026-07-28';
const metadataTool = 'get_file_metadata';
const revisionTool = 'upload_file_revision';
const limitBytes = 384 * 1024;
const limitResponseBytes = 1024 * 1024;
const approvalDuration = 2 * 60 * 1000;
const allowedValues = new Set(['ALLOW_ONCE', 'ALLOW_AUDIENCE_ALWAYS', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE']);
const fileIdPattern = /^[A-Za-z0-9_-]{1,256}$/u;
const invalidFileIds = new Set(['root', 'appDataFolder']);

function driveError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function malformed() {
  return driveError(502, 'drive-mcp-format', 'Google Drive 返回的写入服务数据无效。');
}

function uncertain() {
  return driveError(502, 'drive-write-unconfirmed', '无法确认 Google Drive 是否已保存，请重新打开文件核对。');
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boundedText(value, limit) {
  return typeof value === 'string' && value.length <= limit && value.trim().length > 0
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
}

function opaqueEtag(value) {
  return boundedText(value, 4096) && !/[\r\n\t]/u.test(value);
}

function validFileId(id) {
  if (typeof id !== 'string' || !fileIdPattern.test(id) || invalidFileIds.has(id)) {
    throw driveError(400, 'drive-file-id', 'Google Drive 文件编号无效。');
  }
  return id;
}

function credentialKey(accessToken) {
  if (!boundedText(accessToken, 8192) || !/^[\x21-\x7e]+$/u.test(accessToken)) {
    throw driveError(401, 'drive-mcp-auth', 'Google Drive 授权已失效，请重新连接。');
  }
  return createHash('sha256').update(accessToken).digest('hex');
}

function parseJson(text) {
  try { return JSON.parse(text); }
  catch { throw malformed(); }
}

function rpcReply(value, id) {
  return record(value) && value.jsonrpc === '2.0' && value.id === id
    && !Object.hasOwn(value, 'method')
    && (Object.hasOwn(value, 'result') !== Object.hasOwn(value, 'error'));
}

async function readReply(response, id, allowHttpDetails = false) {
  const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const streaming = type === 'text/event-stream';
  if ((!streaming && type !== 'application/json') || !response.body
    || Number(response.headers.get('content-length')) > limitResponseBytes) {
    await response.body?.cancel().catch(() => {});
    throw malformed();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let byteCount = 0;
  let pending = '';
  let dataLines = [];
  function finishEvent() {
    if (!dataLines.length) return null;
    const message = parseJson(dataLines.join('\n'));
    dataLines = [];
    return rpcReply(message, id) ? message : null;
  }

  function scanEvents(final) {
    while (pending) {
      const newline = /\r\n|\r|\n/u.exec(pending);
      if ((!newline || (newline[0] === '\r' && newline.index === pending.length - 1)) && !final) break;
      const line = newline ? pending.slice(0, newline.index) : pending;
      pending = newline ? pending.slice(newline.index + newline[0].length) : '';
      if (!line) {
        const message = finishEvent();
        if (message) return message;
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(line[5] === ' ' ? 6 : 5));
      }
    }
    return final ? finishEvent() : null;
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      byteCount += value?.length ?? 0;
      if (byteCount > limitResponseBytes) throw malformed();
      pending += decoder.decode(value, { stream: !done });
      if (streaming) {
        const message = scanEvents(done);
        if (message) return message;
      } else if (done) {
        const message = parseJson(pending);
        if (rpcReply(message, id) || (allowHttpDetails && record(message?.error))) return message;
      }
      if (done) throw malformed();
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function failure(error, fallbackStatus, { writing, decision = '' }) {
  const values = new Set([fallbackStatus, error?.code, error?.status, error?.reason]);
  for (const detail of Array.isArray(error?.details) ? error.details : []) values.add(detail?.reason);
  const message = typeof error?.message === 'string' ? error.message : '';
  if (values.has('UserDeniedAction') || /user declined the confirmation request/iu.test(message)) {
    return driveError(403, 'drive-user-denied', '这次 Google Drive 操作已被拒绝。');
  }
  if (values.has('AdminPolicyBlock') || /administrator has blocked third-party agents/iu.test(message)) {
    return driveError(403, 'drive-mcp-policy', 'Google 管理员策略禁止这次操作。');
  }
  if (values.has(401) || values.has('UNAUTHENTICATED')) {
    return driveError(401, 'drive-mcp-auth', 'Google Drive 授权已失效，请重新连接。');
  }
  if (values.has(403) || values.has('PERMISSION_DENIED') || values.has('SERVICE_DISABLED')) {
    return driveError(403, 'drive-mcp-permission', 'Google Drive 写入服务拒绝操作，请检查 Google Cloud 服务配置和单项授权。');
  }
  if (values.has(404) || values.has('NOT_FOUND')) {
    return driveError(404, 'drive-mcp-not-found', '当前授权无法访问此 Google Drive 文件。');
  }
  if (values.has(429) || values.has('RESOURCE_EXHAUSTED')) {
    return driveError(429, 'drive-mcp-rate-limit', 'Google Drive 写入服务请求过多，请稍后再操作。');
  }
  if (values.has(409) || values.has(412) || values.has('FAILED_PRECONDITION')) {
    if (writing && (decision === '' || decision === 'allow-once')) {
      return driveError(409, 'drive-version-conflict', 'Google Drive 文件版本已变化或不符合写入条件，请重新打开。');
    }
  }
  if (values.has(-32021)) {
    return driveError(502, 'drive-mcp-capability', 'Google Drive 未接受一次性确认能力。');
  }
  if (values.has(-32602) || values.has('INVALID_ARGUMENT')) {
    return driveError(400, 'drive-mcp-parameters', 'Google Drive 拒绝了写入参数或一次性确认。');
  }
  return writing ? uncertain() : driveError(502, 'drive-mcp-request', 'Google Drive 请求未完成。');
}

function toolOutput(result) {
  if (record(result.structuredContent)) return result.structuredContent;
  if (Array.isArray(result.content) && result.content.length === 1
    && result.content[0]?.type === 'text' && typeof result.content[0].text === 'string') {
    return parseJson(result.content[0].text);
  }
  throw malformed();
}

function completeResult(name, args, result) {
  const value = toolOutput(result);
  if (!record(value) || !boundedText(value.id, 256)) throw malformed();
  if (name === metadataTool) {
    if (value.id !== args.fileId || !boundedText(value.mimeType, 256) || !opaqueEtag(value.etag)) throw malformed();
    return { status: 'complete', file: {
      id: value.id, mimeType: value.mimeType, etag: value.etag,
      title: boundedText(value.title, 1024) ? value.title : null,
      parentId: boundedText(value.parentId, 256) ? value.parentId : null,
      canEdit: typeof value.capabilities?.canEdit === 'boolean' ? value.capabilities.canEdit : null,
      readOnly: typeof value.readOnly === 'boolean' ? value.readOnly : null,
      trashed: typeof value.trashed === 'boolean' ? value.trashed : null,
    } };
  }
  if (!opaqueEtag(value.fileEtag)) throw malformed();
  return { status: 'complete', revision: {
    id: value.id, fileEtag: value.fileEtag,
    mimeType: boundedText(value.mimeType, 256) ? value.mimeType : null,
    modifiedTime: boundedText(value.modifiedTime, 64) ? value.modifiedTime : null,
  } };
}

function approvalPrompt(result) {
  const request = result.inputRequests?.approval_choice;
  const { mode, message, requestedSchema: schema } = request?.params ?? {};
  const field = schema?.properties?.approval_choice;
  const choices = field?.enum;
  const labels = field?.enumNames;
  if (result.isError === true || !record(result.inputRequests) || Object.keys(result.inputRequests).length !== 1
    || request?.method !== 'elicitation/create' || mode !== 'form' || !boundedText(message, 8192)
    || !boundedText(result.requestState, 65536) || !record(schema) || schema.type !== 'object'
    || !record(schema.properties) || Object.keys(schema.properties).length !== 1 || !record(field)
    || !Array.isArray(schema.required) || schema.required.length !== 1 || schema.required[0] !== 'approval_choice'
    || field.type !== 'string' || !boundedText(field.title, 1024)
    || !Array.isArray(choices) || !choices.includes('ALLOW_ONCE')
    || choices.length !== new Set(choices).size || choices.some(choice => !allowedValues.has(choice))
    || !Array.isArray(labels) || labels.length !== choices.length || labels.some(label => !boundedText(label, 256))) {
    throw driveError(502, 'drive-mcp-approval', 'Google Drive 没有提供有效的一次性确认。');
  }
  const options = choices.flatMap((choice, index) => {
    if (choice === 'ALLOW_ONCE') return [{ value: 'allow-once', label: labels[index] }];
    if (choice === 'DENY_ONCE') return [{ value: 'deny', label: labels[index] }];
    return [];
  });
  return { message, question: field.title, options };
}

function revisionArguments(fileId, contentMimeType, etag, base64Content) {
  if (!opaqueEtag(etag)) {
    throw driveError(409, 'drive-version-required', '缺少已读取文件的 Google Drive 版本，请重新打开文件。');
  }
  if (typeof contentMimeType !== 'string' || !/^[^\s/;]+\/[^\s/;]+(?:;[ -~]+)?$/u.test(contentMimeType)
    || contentMimeType.length > 256 || /^application\/vnd\.google-apps\./iu.test(contentMimeType)) {
    throw driveError(415, 'drive-write-type', '只能保存 Google Drive 中支持的文本文件。');
  }
  if (typeof base64Content !== 'string' || base64Content.length > Math.ceil(limitBytes / 3) * 4) {
    throw driveError(413, 'drive-write-size', 'Google Drive 写入内容超过 384 KiB 或格式无效。');
  }
  const bytes = Buffer.from(base64Content, 'base64');
  try {
    if (bytes.length > limitBytes || bytes.toString('base64') !== base64Content) throw new Error();
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw driveError(400, 'drive-write-content', 'Google Drive 写入内容必须是有效的 UTF-8。');
  }
  return { fileId: validFileId(fileId), contentMimeType, etag, base64Content };
}

export function createDriveWriteMcp({ fetcher = fetch, clientVersion = '0.3.0' } = {}) {
  const pending = new Map();
  let closed = false;
  const clientMeta = {
    'io.modelcontextprotocol/protocolVersion': protocolVersion,
    'io.modelcontextprotocol/clientInfo': { name: '协作画布', version: clientVersion },
    'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
  };

  function discardApproval(id) {
    const approval = pending.get(id);
    if (!approval) return false;
    clearTimeout(approval.timer);
    return pending.delete(id);
  }

  async function call(accessToken, name, args, signal, previous) {
    if (closed) throw driveError(410, 'drive-mcp-closed', 'Google Drive 写入连接已关闭。');
    const key = credentialKey(accessToken);
    const id = randomUUID();
    const writing = name === revisionTool && (!previous || previous.decision === 'allow-once');
    const timeout = AbortSignal.timeout(20000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    if (requestSignal.aborted) throw driveError(499, 'drive-mcp-cancelled', 'Google Drive 请求已取消。');
    const params = { name, arguments: args, _meta: clientMeta };
    if (previous) {
      params.requestState = previous.requestState;
      params.inputResponses = { approval_choice: previous.answer };
    }
    let response;
    try {
      response = await fetcher(endpoint, {
        method: 'POST', redirect: 'error', cache: 'no-store', signal: requestSignal,
        headers: {
          Authorization: 'Bearer ' + accessToken,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': protocolVersion,
          'Accept-Language': 'zh-CN, en-US;q=0.8',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }),
      });
    } catch {
      if (writing) throw uncertain();
      throw timeout.aborted
        ? driveError(504, 'drive-mcp-timeout', 'Google Drive 请求超时。')
        : driveError(502, 'drive-mcp-request', '无法连接 Google Drive 写入服务。');
    }
    if (!response.ok) {
      const body = await readReply(response, id, true).catch(() => null);
      const details = body?.error?.data ?? body?.error;
      throw failure(details, response.status, { writing, decision: previous?.decision });
    }
    let reply;
    try { reply = await readReply(response, id); }
    catch {
      if (writing) throw uncertain();
      throw malformed();
    }
    const { result, error } = reply;
    if (error) throw failure(error.data ?? error, error.code, { writing, decision: previous?.decision });
    if (!record(result)) throw writing ? uncertain() : malformed();
    if (result.resultType === 'input_required') {
      if (previous || closed) {
        throw driveError(409, 'drive-mcp-approval', 'Google Drive 没有完成本次确认，请重新打开文件核对。');
      }
      const prompt = approvalPrompt(result);
      if (pending.size >= 32) throw driveError(429, 'drive-mcp-pending', 'Google Drive 等待确认的操作过多。');
      const approvalId = randomUUID();
      const expiresAt = Date.now() + approvalDuration;
      const timer = setTimeout(() => discardApproval(approvalId), approvalDuration);
      timer.unref();
      pending.set(approvalId, { requestState: result.requestState, name, args, expiresAt, key, timer,
        denyChoice: prompt.options.some(option => option.value === 'deny') });
      return { status: 'approval-required', approval: { id: approvalId, tool: name, expiresAt, ...prompt } };
    }
    if (result.resultType !== undefined && result.resultType !== 'complete') throw writing ? uncertain() : malformed();
    if (result.isError === true) {
      if (previous?.decision === 'deny') return { status: 'denied' };
      if (previous?.decision === 'cancel') return { status: 'cancelled' };
      const firstText = Array.isArray(result.content) && result.content.find(item => item?.type === 'text');
      const details = result._meta?.['google.com/error'] ?? { message: firstText?.text };
      throw failure(details, 200, { writing, decision: previous?.decision });
    }
    if (previous?.decision === 'deny' || previous?.decision === 'cancel') throw name === revisionTool ? uncertain() : malformed();
    try { return completeResult(name, args, result); }
    catch {
      if (writing) throw uncertain();
      throw malformed();
    }
  }

  return {
    async getFileMetadata({ accessToken, fileId, signal }) {
      return call(accessToken, metadataTool, { fileId: validFileId(fileId), excludeContentSnippets: true }, signal);
    },
    async uploadFileRevision({ accessToken, fileId, contentMimeType, etag, base64Content, signal }) {
      const args = revisionArguments(fileId, contentMimeType, etag, base64Content);
      return call(accessToken, revisionTool, args, signal);
    },
    async respondToApproval({ accessToken, approvalId, decision, signal }) {
      if (!['allow-once', 'deny', 'cancel'].includes(decision)) {
        throw driveError(400, 'drive-mcp-decision', '只能允许本次操作、拒绝或取消。');
      }
      const approval = pending.get(approvalId);
      if (approval?.expiresAt <= Date.now()) discardApproval(approvalId);
      if (!pending.has(approvalId) || approval.key !== credentialKey(accessToken)) {
        throw driveError(410, 'drive-mcp-expired', '这次 Google Drive 确认已失效，请重新打开文件。');
      }
      discardApproval(approvalId);
      const choice = decision === 'allow-once' ? 'ALLOW_ONCE' : 'DENY_ONCE';
      const answer = decision === 'allow-once' || (decision === 'deny' && approval.denyChoice)
        ? { action: 'accept', content: { approval_choice: choice } }
        : { action: decision === 'cancel' ? 'cancel' : 'decline' };
      return call(accessToken, approval.name, approval.args, signal, { ...approval, decision, answer });
    },
    discardApproval,
    close() {
      closed = true;
      for (const id of pending.keys()) discardApproval(id);
    },
  };
}
