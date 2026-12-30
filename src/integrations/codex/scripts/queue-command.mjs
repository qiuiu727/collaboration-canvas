const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const wakePrefix = '协作画布交付 ';
const pairedMcpServer = /^canvas_bridge_[0-9a-f]{16}$/u;

function checkedUuid(value, field) {
  if (typeof value !== 'string' || value.length !== 36 || !uuid.test(value)) throw new TypeError(field + '须为 UUID。');
  return value.toLowerCase();
}

function validMcpServer(value) {
  return typeof value === 'string' && value.length === 30 && pairedMcpServer.test(value);
}

function routedWakeNotice(deliveryId, mcpServerName) {
  return wakePrefix + deliveryId + '\n请使用 MCP 服务 ' + mcpServerName + ' 的 canvas_claim 领取该任务。';
}

export function parseRoutedWakeNotice(prompt, mcpServerName) {
  if (!validMcpServer(mcpServerName) || typeof prompt !== 'string' || !prompt.startsWith(wakePrefix)) return null;
  const deliveryId = prompt.slice(wakePrefix.length, wakePrefix.length + 36);
  return deliveryId.length === 36 && uuid.test(deliveryId)
    && prompt === routedWakeNotice(deliveryId.toLowerCase(), mcpServerName) ? deliveryId : null;
}

export function supportsQueueResume(helpText) {
  return typeof helpText === 'string'
    && /^Usage:\s+codex queue\b[^\n]*\s--thread <THREAD>\s+--message <TEXT>/mu.test(helpText)
    && /^[\t ]+--resume(?:[\t ]|$)/mu.test(helpText);
}

export function summarizeQueueResult(stdout, stderr) {
  const warning = stderr.trimStart();
  if (stdout.trimStart().startsWith('Queued message ')
      && warning.startsWith('Warning: message was queued, but could not resume thread')) {
    return { outcome: 'uncertain', detail: 'queued-not-resumed' };
  }
  return { outcome: warning ? 'uncertain' : 'accepted' };
}

export function buildQueueArgs({ conversationId, deliveryId, registeredConversationIds, queueHelp, mcpServerName }) {
  const thread = checkedUuid(conversationId, '会话编号');
  const delivery = checkedUuid(deliveryId, '交付编号');
  if (!Array.isArray(registeredConversationIds)
    || !registeredConversationIds.some(id => typeof id === 'string' && id.toLowerCase() === thread)) {
    throw new Error('该会话尚未和协作画布配对。');
  }
  if (!supportsQueueResume(queueHelp)) throw new Error('当前 Codex 命令未声明 queue --resume。');
  let notice = wakePrefix + delivery;
  if (mcpServerName !== undefined) {
    if (!validMcpServer(mcpServerName)) {
      throw new TypeError('Codex 配对 MCP 服务名无效。');
    }
    notice = routedWakeNotice(delivery, mcpServerName);
  }
  return ['queue', '--thread', thread, '--message', notice, '--resume'];
}
