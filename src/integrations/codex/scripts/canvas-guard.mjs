import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canvasCommandText, currentOrigin, hookInput, hookOutput, normalizeUuid, postToCanvas, readBinding, validBinding } from './canvas-hook-io.mjs';
import { parseRoutedWakeNotice } from './queue-command.mjs';

const configPath = new URL('./canvas-guard.json', import.meta.url);
const failureReason = '协作画布未能验收本回合，领取和回传已阻止。请在画布中查看派发状态。';
const restrictedReason = '协作画布回合仅允许本配对的领取和回传工具。';
const invalidArguments = '请使用协作画布给出的交付编号及该工具的业务参数。';
const startCommand = /^协作画布发起协作 ([0-9A-F]{16})$/u;
const startStatuses = {
  401: 'Codex 配对已失效，请回到协作画布重新生成配对包。',
  403: '当前 Codex 会话未获授权，请核对配对及开始请求编号。',
  404: '找不到对应的协作画布会话，请核对当前连接。',
  409: '画布已收到其他开始请求、正在运行，或当前会话尚未登记。请返回画布查看。',
  410: '开始请求编号已失效，请返回协作画布重新查看。',
};

function contextFor(input) {
  const conversationId = normalizeUuid(input?.session_id);
  const turnId = input?.turn_id;
  const pluginData = process.env.PLUGIN_DATA;
  if (!conversationId || typeof turnId !== 'string' || !turnId || turnId.length > 96 || /[^A-Za-z0-9_-]/u.test(turnId)
    || !pluginData || !path.isAbsolute(pluginData)) return null;
  const directory = path.join(pluginData, 'canvas-turn-guards');
  const key = createHash('sha256').update(conversationId + '\n' + turnId).digest('hex');
  const scope = path.join(directory, key + '.scope');
  return { conversationId, turnId, directory, scope, ready: path.join(directory, key + '.ready') };
}

async function readScope(file) {
  return readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
}

async function persistScope(file, deliveryId) {
  try {
    await writeFile(file, deliveryId, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST' || await readScope(file) !== deliveryId) throw error;
  }
}

async function bridgeRequest(endpoint, payload) {
  const binding = await readBinding(configPath);
  const origin = binding && await currentOrigin(binding);
  if (!origin) return null;
  const result = await postToCanvas(origin, endpoint, binding.token, payload);
  return result.status === 200 ? result.receipt : null;
}

async function startRequestMessage(config, conversationId) {
  if (!conversationId) return 'Codex 未提供有效的当前会话编号，请重新打开目标会话。';
  if (!validBinding(config)) return 'Codex 配对配置无效，请在协作画布重新生成配对包。';
  const origin = await currentOrigin(config);
  if (!origin) return '找不到运行中的独立协作画布，请打开后再提交请求。';
  const { status, receipt } = await postToCanvas(origin, '/bridge/request-start', config.token, {
    code: config.startCode, conversationId,
  });
  if (status !== 200) return startStatuses[status] || '未能登记开始请求，请在协作画布查看连接状态。';
  if (receipt?.provider !== 'codex' || !normalizeUuid(receipt.id)
      || typeof receipt.nodeId !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/u.test(receipt.nodeId)
      || typeof receipt.requestedAt !== 'string' || typeof receipt.expiresAt !== 'string'
      || !(Date.parse(receipt.requestedAt) < Date.parse(receipt.expiresAt))) {
    return '协作画布返回的开始请求回执无效，请在画布查看状态。';
  }
  return '开始请求已登记。请返回协作画布查看并确认开始。';
}

async function requestStart(input, mcpServerName) {
  const text = canvasCommandText(input.prompt, mcpServerName);
  const match = text && startCommand.exec(text);
  if (!match || match[0] !== text) return false;
  const config = await readFile(configPath, 'utf8').then(JSON.parse).catch(() => null);
  if (config?.startCode !== match[1]) return false;
  const reason = await startRequestMessage(config, normalizeUuid(input.session_id)).catch(() => (
    '无法确认开始请求结果，请检查独立协作画布和当前连接。'
  ));
  hookOutput({ decision: 'block', reason });
  return true;
}

async function startGuard(input, mcpServerName) {
  const deliveryId = parseRoutedWakeNotice(input.prompt, mcpServerName);
  if (!deliveryId) return;
  const context = contextFor(input);
  if (!context) return hookOutput({ decision: 'block', reason: failureReason });
  try {
    // 先标记该回合，再请求本机确认。即使请求失败，也保留标记来拦截该回合。
    await mkdir(context.directory, { recursive: true, mode: 0o700 });
    await persistScope(context.scope, deliveryId);
    const { conversationId, turnId } = context;
    const receipt = await bridgeRequest('/bridge/turn-guard', { deliveryId, conversationId, turnId });
    if (receipt?.guarded !== true) return hookOutput({ decision: 'block', reason: failureReason });
    await persistScope(context.ready, deliveryId);
  } catch {
    hookOutput({ decision: 'block', reason: failureReason });
  }
}

function deny(reason) {
  hookOutput({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  });
}

function checkedArguments(tool, args, deliveryId) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || args.deliveryId !== deliveryId) return null;
  const businessKeys = Object.keys(args).filter(key => key !== 'conversationId' && key !== 'guardReceipt');
  if (tool === 'canvas_claim') return businessKeys.length === 1 ? { deliveryId } : null;
  if (businessKeys.some(key => key !== 'deliveryId' && key !== 'text' && key !== 'question')
    || typeof args.text !== 'string' || !args.text.trim() || args.text.length > 60000
    || (args.question !== undefined && (typeof args.question !== 'string' || args.question.length > 4000))) return null;
  return { deliveryId, text: args.text, ...(args.question !== undefined && { question: args.question }) };
}

async function guardTool(input, mcpServerName) {
  const context = contextFor(input);
  if (!context) return;
  try {
    const deliveryId = await readScope(context.scope);
    if (deliveryId === null) return;
    const prefix = 'mcp__' + mcpServerName + '__';
    if (input.tool_name !== prefix + 'canvas_claim'
      && input.tool_name !== prefix + 'canvas_complete') return deny(restrictedReason);
    if (await readScope(context.ready) !== deliveryId) return deny(failureReason);
    const tool = input.tool_name.slice(prefix.length);
    const args = checkedArguments(tool, input.tool_input, deliveryId);
    if (!args) return deny(invalidArguments);
    const { conversationId, turnId } = context;
    const result = await bridgeRequest('/bridge/authorize-tool', { deliveryId, conversationId, turnId, tool, arguments: args });
    const guardReceipt = normalizeUuid(result?.guardReceipt);
    if (!guardReceipt) return deny(failureReason);
    hookOutput({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { ...args, conversationId, guardReceipt },
      },
    });
  } catch {
    deny(failureReason);
  }
}

const mcpServerName = process.argv[2];
if (typeof mcpServerName === 'string' && mcpServerName.length === 30 && /^canvas_bridge_[0-9a-f]{16}$/u.test(mcpServerName)) {
  const input = await hookInput();
  if (input?.hook_event_name === 'UserPromptSubmit' && !await requestStart(input, mcpServerName)) await startGuard(input, mcpServerName);
  if (input?.hook_event_name === 'PreToolUse') await guardTool(input, mcpServerName);
}
