import { randomUUID } from 'node:crypto';
import { maximumNodeText } from '../../store.mjs';
import { reportedModel } from './plugin-bridge.mjs';

const pairingLifetime = 30 * 60_000;
const requestLifetime = 5 * 60_000;

function pairingError(message, status) {
  return Object.assign(new Error(message), { status });
}

export function createCodexPairing({ bridge, now = Date.now }) {
  return createSessionPairing({
    provider:'codex', label:'Codex', now,
    verify: authorization => {
      if (!bridge.isCodexConnector(authorization)) throw pairingError('此本机插件的配对凭据无效。',401);
      return true;
    },
    available:bridge.assertCodexConversationAvailable,
    approve:bridge.approveCodexPair,
    publicSetup:({pluginName, marketplaceName, directory}) => ({pluginName, marketplaceName, directory}),
  });
}

export function createSessionPairing({ provider, label, verify, match = () => true, available, approve, publicSetup, now = Date.now }) {
  let receiving;

  function current() {
    if (receiving && now() >= receiving.expiresAt) receiving = undefined;
    if (receiving?.request && now() >= receiving.request.expiresAt) receiving.request = undefined;
    return receiving;
  }

  function assertAvailable(projectId) {
    const active = current();
    if (active && active.projectId !== projectId) throw pairingError('另一个项目正在接收 ' + label + ' 申请，请先结束那次配对。', 409);
    return active;
  }

  function publicRequest({ id, model, prompt, requestedAt, expiresAt }) {
    return { id, provider, model, ...(prompt && { prompt }),
      requestedAt:new Date(requestedAt).toISOString(), expiresAt:new Date(expiresAt).toISOString() };
  }

  function state(projectId) {
    const active = current();
    if (active?.projectId !== projectId) return { pairing:null, pairingRequests:[] };
    const { nodeId, expiresAt, setup, request } = active;
    return {
      pairing:{ nodeId,provider,...publicSetup(setup),mentionLabel:'协作',expiresAt:new Date(expiresAt).toISOString(),expired:false },
      pairingRequests:request ? [publicRequest(request)] : [],
    };
  }

  function start(projectId, setup) {
    const active = assertAvailable(projectId);
    if (!active) receiving = { projectId, nodeId:randomUUID(), setup, expiresAt:now()+pairingLifetime };
    return state(projectId).pairing;
  }

  function request(authorization, { conversationId, model, prompt, workspacePaths }, gate) {
    const connector = verify(authorization);
    const active = current();
    if (!active) throw pairingError('当前没有有效的配对邀请。',410);
    if (!match(active.setup, connector, workspacePaths)) return { ignored:true,provider,conversationId };
    const id = available(conversationId);
    if (prompt !== undefined && (typeof prompt !== 'string' || prompt.length > maximumNodeText)) {
      throw pairingError('配对提示词最多 ' + maximumNodeText + ' 个字符。', 400);
    }
    const promptText = prompt?.trim();
    gate(active.projectId);
    if (active.request && active.request.conversationId !== id) {
      throw pairingError('画布已有待确认的另一会话申请。',409);
    }
    if (!active.request || (promptText && active.request.prompt !== promptText)) {
      const requestedAt = now();
      active.request = {
        id:randomUUID(),conversationId:id,model:reportedModel(model) || active.request?.model,prompt:promptText,requestedAt,
        expiresAt:Math.min(requestedAt + requestLifetime,active.expiresAt),
      };
    }
    return { requested:true,provider,conversationId:id };
  }

  function setupFor(projectId) {
    const active = current();
    if (active?.projectId !== projectId) throw pairingError('当前项目没有有效的 ' + label + ' 配对邀请。',410);
    return active.setup;
  }

  function decide(projectId, requestId, approved, checkPrompt = () => {}) {
    const setup = setupFor(projectId);
    const { nodeId, request } = receiving;
    if (!request || request.id !== requestId) throw pairingError('配对申请已过期或已经处理。',410);
    if (approved) {
      const promptImport = request.prompt ? { id:request.id, text:request.prompt } : undefined;
      if (promptImport) checkPrompt(projectId);
      approve({ projectId,nodeId,conversationId:request.conversationId,model:request.model,
        bundle:setup.bundle,mcpServerName:setup.mcpServerName,executable:setup.executable,startCode:setup.startCode,setup,promptImport });
    }
    receiving = undefined;
    return { approved, ...(approved && { nodeId, ...(request.prompt && { promptNodeId:request.id }) }) };
  }

  function cancel(projectId) {
    if (current()?.projectId !== projectId) return false;
    receiving = undefined;
    return true;
  }

  return { assertAvailable, state, start, request, setupFor, decide, cancel };
}
