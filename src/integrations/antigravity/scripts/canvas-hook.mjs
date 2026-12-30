import { readFileSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleRoute } from './canvas-route.mjs';

const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const bareTool = /^canvas_(register|claim|complete)$/u;
const qualifiedTool = /^(?:mcp_+)?([a-z0-9_-]+?)[_.]+canvas_(register|claim|complete)$/u;
const mcpName = bundleRoute?.mcpServerName || 'collab-canvas_canvas';
const mcpAlias = mcpName.replaceAll('-', '_');
const explicitIdentity = /^(?:(?:[/@]collab-canvas\s+)|协作画布\s+)(?:显示会话编号|登记(?:当前会话)?)$/u;
const qualifiedIdentity = /^[/@]([a-z0-9-]+)\s+(?:显示会话编号|登记(?:当前会话)?)$/u;
const pairingMention = /^@协作(?=\s|$)/u;
const pairingChip = '[协作](plugin;';
const pluginDirectory = fileURLToPath(new URL('../', import.meta.url));
const explicitRegistration = /^协作画布确认登记 ([0-9A-F]{16})$/u;
const startCommand = /^协作画布发起协作 ([0-9A-F]{16})$/u;
const deliveryMessage = /^协作画布交付 ([a-f0-9-]{36})$/iu;
const routedDelivery = /^协作画布交付 ([a-f0-9-]{36})\n请使用 MCP 服务 ([a-z0-9_-]{1,64}) 的 canvas_claim 领取该任务。$/u;
const guardConfig = new URL('./canvas-guard.json', import.meta.url);
const pairingStatuses = {
  400: '配对提示词或工作区信息无效。请检查当前项目后重试。',
  401: '反重力配对配置已失效。请回到协作画布检查当前项目的配对插件。',
  403: '当前会话不属于配对所用的反重力工作区。请在对应项目内重试。',
  409: '当前会话已有连接或配对申请。请回到协作画布查看。',
  410: '当前没有有效的配对邀请。请回到协作画布点击「开始配对」。',
  413: '配对提示词过长。请缩短正文后重试。',
  423: '当前项目正在运行。请等画布结束本次运行后重新配对。',
};
const startStatuses = {
  401: 'Antigravity 配对已失效，请回到协作画布重新生成配对包。',
  403: '当前 Antigravity 会话未获授权，请核对配对及开始请求编号。',
  404: '找不到对应的协作画布会话，请核对当前连接。',
  409: '画布已收到其他开始请求、正在运行，或当前会话尚未登记。请返回画布查看。',
  410: '开始请求编号已失效，请返回协作画布重新查看。',
};

function normalizedUuid(value) {
  return typeof value === 'string' && value.length === 36 && uuidPattern.test(value) ? value.toLowerCase() : null;
}

function ownMcpServer(name) {
  return name === mcpName || name === mcpAlias;
}

function canvasToolCall(tool) {
  const name = tool?.name || '';
  const args = tool?.args;
  const direct = qualifiedTool.exec(name);
  if (direct && ownMcpServer(direct[1])) return { operation: direct[2], ownServer: true, args, lazy: false };
  const bare = bareTool.exec(name);
  if (bare && !bundleRoute) return { operation: bare[1], ownServer: false, args, lazy: false };
  if (name === 'call_mcp_tool' && ownMcpServer(args?.ServerName)) {
    const nested = qualifiedTool.exec(args.ToolName || '');
    const operation = bareTool.exec(args.ToolName || '')?.[1] || (nested && ownMcpServer(nested[1]) ? nested[2] : null);
    if (operation) return { operation, ownServer: true, args: args.Arguments, lazy: true };
  }
  return null;
}

function rewriteTool(call, patch, decision = 'allow') {
  return {
    decision,
    overwrite: call.lazy ? { Arguments: { ...call.args, ...patch } } : patch,
  };
}

function stopWithNotice(userMessage) {
  return { injectSteps: [{ errorMessage: { userMessage } }], terminationBehavior: 'terminate' };
}

function isInstalledPluginPath(raw) {
  if (/[\r\n\0]/u.test(raw)) return false;
  try {
    let directory = raw;
    if (/^file:/iu.test(raw)) {
      const url = new URL(raw);
      if (url.search || url.hash) return false;
      directory = fileURLToPath(url);
    }
    return isAbsolute(directory) && relative(pluginDirectory, directory) === '';
  } catch {
    return false;
  }
}

function pairingPrompt(text) {
  const plain = pairingMention.exec(text);
  if (plain) return text.slice(plain[0].length).trim();
  if (bundleRoute?.pairingConnector !== true || !text.startsWith(pairingChip)) return null;
  const contents = text.slice(pairingChip.length);
  // 反重力按原文写入插件路径。目录本身也可能包含右括号。
  for (let end = contents.indexOf(')'); end >= 0 && end <= 12000; end = contents.indexOf(')', end + 1)) {
    if (isInstalledPluginPath(contents.slice(0, end))) return contents.slice(end + 1).trim();
  }
  return null;
}

async function requestPairing(event, conversationId, prompt) {
  let config;
  try { config = JSON.parse(readFileSync(guardConfig, 'utf8')); }
  catch { return {}; }
  if (config?.pairingConnector !== true) return {};
  if (!conversationId) return stopWithNotice('反重力没有提供当前会话编号。请重新打开要配对的会话。');
  if (prompt.length > 6000) return stopWithNotice('配对提示词不能超过 6000 个字符。请缩短正文后重试。');
  const workspacePaths = Array.isArray(event.workspacePaths) ? event.workspacePaths.filter(value =>
    typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.includes('\0')).slice(0, 32) : [];
  try {
    const { postBridge, validBridgeToken } = await import('./canvas-local-bridge.mjs');
    if (!validBridgeToken(config.token)) return stopWithNotice('反重力配对配置无效。请回到协作画布检查插件。');
    const model = event.modelName;
    const { status, json } = await postBridge(config, '/bridge/request-antigravity-pairing', {
      conversationId, workspacePaths, ...(typeof model === 'string' && model.length <= 120 && { model }), ...(prompt && { prompt }),
    });
    if (status !== 200) return stopWithNotice(pairingStatuses[status] || '未能提交配对申请。请回到协作画布检查连接状态。');
    if (json?.provider !== 'antigravity' || json.conversationId !== conversationId) {
      return stopWithNotice('协作画布返回的配对回执无效。请在画布查看连接状态。');
    }
    if (json.ignored === true && json.requested !== true) return {};
    if (json.requested !== true) return stopWithNotice('协作画布返回的配对回执无效。请在画布查看连接状态。');
    return stopWithNotice(prompt ? '已提交当前反重力会话的配对申请和提示词。请回到协作画布确认。'
      : '已提交当前反重力会话的配对申请。请回到协作画布确认。');
  } catch {
    return stopWithNotice('无法连接本机协作画布。请确认画布正在运行，然后重试。');
  }
}

async function requestStart(code, conversationId) {
  let config;
  try { config = JSON.parse(readFileSync(guardConfig, 'utf8')); }
  catch { return {}; }
  if (config?.startCode !== code) return {};
  if (!conversationId) return stopWithNotice('Antigravity 未提供有效的当前会话编号，请重新打开目标会话。');
  try {
    const { postBridge, validBridgeToken } = await import('./canvas-local-bridge.mjs');
    if (!validBridgeToken(config.token)) return stopWithNotice('Antigravity 配对配置无效，请在协作画布重新生成配对包。');
    const { status, json } = await postBridge(config, '/bridge/request-start', { code, conversationId });
    if (status !== 200) return stopWithNotice(startStatuses[status] || '未能登记开始请求，请在协作画布查看连接状态。');
    if (json?.provider !== 'antigravity' || !normalizedUuid(json.id)
        || typeof json.nodeId !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/u.test(json.nodeId)
        || typeof json.requestedAt !== 'string' || typeof json.expiresAt !== 'string'
        || !(Date.parse(json.requestedAt) < Date.parse(json.expiresAt))) {
      return stopWithNotice('协作画布返回的开始请求回执无效，请在画布查看状态。');
    }
    return stopWithNotice('开始请求已登记。请返回协作画布查看并确认开始。');
  } catch { return stopWithNotice('无法确认开始请求结果，请检查独立协作画布和当前连接。'); }
}

async function guardedTurn(event, deliveryId, conversationId) {
  const toolPhase = event.hookEventName === 'PreToolUse';
  const call = toolPhase ? canvasToolCall(event.toolCall) : null;
  if (toolPhase && (!call?.ownServer || call.operation === 'register' || call.args?.deliveryId !== deliveryId)) {
    return { decision: 'deny', reason: '此画布回合只允许领取和回传当前交付的协作画布工具。' };
  }

  const unavailable = '未能确认此画布回合的工具限制。请回到画布查看交付状态，并确认当前配对使用最新插件。';
  const deny = reason => toolPhase ? { decision: 'deny', reason }
    : stopWithNotice(reason);
  if (!conversationId) return deny('Antigravity 未提供当前会话编号，无法批准本轮交付。');
  try {
    const config = JSON.parse(readFileSync(guardConfig, 'utf8'));
    const { postBridge, validBridgeToken } = await import('./canvas-local-bridge.mjs');
    if (!validBridgeToken(config?.token)) return deny(unavailable);
    const turn = { deliveryId, conversationId, turnId: deliveryId };
    if (toolPhase) {
      const proposed = { ...call.args };
      delete proposed.conversationId;
      delete proposed.guardReceipt;
      const response = await postBridge(config, '/bridge/authorize-tool', { ...turn, tool: 'canvas_' + call.operation, arguments: proposed });
      const receipt = normalizedUuid(response.json?.guardReceipt);
      if (response.status !== 200 || !receipt) return deny(unavailable);
      return rewriteTool(call, { conversationId, guardReceipt: receipt }, 'auto_approve');
    }
    const response = await postBridge(config, '/bridge/turn-guard', { ...turn, lifecycle: true });
    if (response.status !== 200 || response.json?.guarded !== true) return deny(unavailable);
    if (response.json.stage === 'completed') return { terminationBehavior: 'terminate' };
    if (response.json.fresh === false) return {};
    const service = bundleRoute ? '本包 MCP 服务 ' + mcpName + ' 的 ' : '本包 ';
    return { injectSteps: [{ systemMessage: {
      systemMessage: '本轮为协作画布交付 ' + deliveryId + '。只调用' + service + 'canvas_claim 领取任务，按原文在对话内作答，再用同一编号调用 canvas_complete 回传。',
    } }] };
  } catch { return deny(unavailable); }
}

async function reply(event) {
  const phase = event?.hookEventName;
  if (phase !== 'PreToolUse' && phase !== 'PreInvocation') return {};
  const id = normalizedUuid(event.conversationId);
  const text = typeof event.lastUserInput === 'string' ? event.lastUserInput : '';
  const message = text.trim();
  const routed = routedDelivery.exec(text);
  const legacyId = normalizedUuid(deliveryMessage.exec(message)?.[1]);
  const deliveryId = routed ? normalizedUuid(routed[1]) : legacyId;
  if (deliveryId) {
    const ownsWake = routed ? bundleRoute?.mcpServerName === routed[2] : !bundleRoute;
    if (!ownsWake) return phase === 'PreToolUse' ? { decision: 'allow' } : {};
    return guardedTurn(event, deliveryId, id);
  }

  if (phase === 'PreToolUse') {
    const call = canvasToolCall(event.toolCall);
    if (!call) return { decision: 'allow' };
    if (bundleRoute?.pairingConnector === true && call.operation === 'register') {
      return { decision: 'deny', reason: '请在协作画布开始配对，然后在目标会话发送 @协作。' };
    }
    return id ? rewriteTool(call, { conversationId: id }) : { decision: 'deny', reason: 'Antigravity 未提供当前会话编号。' };
  }
  if (event.invocationNum === 0) {
    const prompt = pairingPrompt(text);
    if (prompt !== null) return requestPairing(event, id, prompt);
  }
  const start = startCommand.exec(text);
  if (start?.[0] === text) return requestStart(start[1], id);
  const registration = explicitRegistration.exec(message);
  if (registration) {
    const { confirmRegistration } = await import('./canvas-registration.mjs');
    return confirmRegistration(registration[1], id, event.modelName);
  }
  const identity = bundleRoute ? qualifiedIdentity.exec(message)?.[1] === bundleRoute.pluginName : explicitIdentity.test(message);
  if (event.invocationNum === 0 && id && identity) {
    return { injectSteps: [{ systemMessage: {
      systemMessage: '当前 Antigravity 会话编号由本机插件读取为 ' + id,
    } }] };
  }
  return {};
}

try {
  process.stdout.write(JSON.stringify(await reply(JSON.parse(readFileSync(0, 'utf8')))));
} catch {
  process.stdout.write('{}');
}
