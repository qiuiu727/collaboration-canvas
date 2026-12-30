import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { maximumNodeText } from '../../store.mjs';
import { sessionReference } from '../../ui/origin.mjs';
import { diagnoseDeliveryTimeout, queuedWithoutResume } from './delivery-timeout.mjs';

const providers = new Set(['codex', 'antigravity']);
const opaqueId = /^[a-zA-Z0-9_-]{1,96}$/u;
const conversationIdFormat = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/iu;
const codexMcpName = /^canvas_bridge_[a-f0-9]{16}$/u;
const confirmationCodeFormat = /^[A-F0-9]{16}$/u;
const receiptLifetimeMs = 60000;
const maxGuardReceipts = 16;
const registrationLifetimeMs = 30 * 60 * 1000;
const startRequestLifetimeMs = 5 * 60 * 1000;
const maxResult = 60_000;
const maxAcknowledged = 64;
const probeTimeoutMs = 60000;
const sidecarPresenceMs = 12000;
const activeProbeStates = new Set(['waiting', 'claimed']);

function bridgeError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function pairKey(projectId, nodeId) {
  return projectId + '/' + nodeId;
}

function missingConnection() {
  return Object.assign(bridgeError('这个会话尚未连接协作画布。', 409), { delivery: 'not-sent' });
}

function normalizedConversation(value) {
  return typeof value === 'string' && value.length === 36 && conversationIdFormat.test(value) ? value.toLowerCase() : null;
}

function validConfirmationCode(code) {
  return typeof code === 'string' && code.length === 16 && confirmationCodeFormat.test(code);
}

function validRegistration(value) {
  return value && validConfirmationCode(value.code)
    && Number.isSafeInteger(value.expiresAt) && value.expiresAt > 0 && value.expiresAt <= 8.64e15;
}

export function reportedModel(value) {
  return typeof value === 'string' && value.length <= 120 && value.trim() && !/\p{C}/u.test(value) ? value : undefined;
}

function sessionTitle(value) {
  const title = typeof value === 'string' ? value.trim() : '';
  return title && title.length <= 120 && !/\p{Cc}/u.test(title) ? title : undefined;
}

function publicSetup(provider, value) {
  if (provider === 'codex' && value?.pluginName === 'canvas-codex-bridge'
      && /^canvas-local-[a-f0-9]{16}$/u.test(value.marketplaceName)) {
    return { pluginName: value.pluginName, marketplaceName: value.marketplaceName };
  }
  if (provider === 'antigravity' && typeof value?.pluginName === 'string') {
    const suffix = /^canvas-([a-f0-9]{16})$/u.exec(value.pluginName)?.[1];
    if (suffix && value.sidecarName === 'canvas-wake-' + suffix && value.sidecarId === value.pluginName + '/' + value.sidecarName) {
      return { pluginName: value.pluginName, sidecarName: value.sidecarName, sidecarId: value.sidecarId,
        ...(typeof value.workspace === 'string' && isAbsolute(value.workspace) && !value.workspace.includes('\0') && { workspace: value.workspace }),
        ...(value.sidecarInstalled === true && { sidecarInstalled: true }),
      };
    }
  }
  return undefined;
}

function replyResult(text, question) {
  if (typeof text !== 'string' || !text.trim() || text.length > maxResult
      || (question !== undefined && (typeof question !== 'string' || question.length > 4000))) {
    throw bridgeError('请提交非空回复和有效的回问。');
  }
  return { text, ...(question?.trim() ? { question } : {}) };
}

function receiptFingerprint(tool, deliveryId, result) {
  return digest(JSON.stringify({ tool, deliveryId, result }));
}

export function createPluginBridge({ wakeCodex, checkCodex, savedPairs = [], onChange = () => {}, timeoutMs = probeTimeoutMs, now = Date.now,
  getCodexConnectorHash = () => undefined, getAntigravityConnector = () => undefined, canQueueAntigravity = () => false } = {}) {
  const connections = new Map();
  const pluginTokens = new Map();
  const sidecarTokens = new Map();
  const sharedSidecarSeenAt = new Map();
  const startRequests = new Map();

  function addConnection(connection) {
    const key = pairKey(connection.projectId, connection.nodeId);
    connections.set(key, connection);
    if (!connection.sharedCodex && !connection.sharedAntigravity) pluginTokens.set(connection.pluginHash, connection);
    if (connection.sidecarHash) sidecarTokens.set(connection.sidecarHash, connection);
  }

  function saveConnections() {
    onChange([...connections.values()].map(({
      projectId, nodeId, provider, conversationId, registration, pluginHash, sidecarHash, pluginSeen, bundle, requireCaller,
      guardRequired, startCode, mcpServerName, executable, evidence, probe, roster, setup, model, sharedCodex, sharedAntigravity, promptImport, title,
    }) => ({ projectId, nodeId, provider, conversationId, registration, pluginHash, sidecarHash, pluginSeen, bundle,
      requireCaller, guardRequired, startCode, mcpServerName, executable, evidence, probe, roster, setup, model, sharedCodex,
      ...(sharedAntigravity && { sharedAntigravity:true }), promptImport, title,
    })));
  }

  function saveEvidence() {
    try { saveConnections(); }
    catch (error) { console.error('无法保存本机连接记录。', error.code || error.name); }
  }

  const tokenHash = /^[a-f0-9]{64}$/iu;
  for (const record of savedPairs.slice(0,300)) {
    const sharedAntigravity = record?.sharedAntigravity === true && record.provider === 'antigravity'
      && record.guardRequired === true && record.pluginSeen === true && Boolean(normalizedConversation(record.conversationId))
      && /^antigravity-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(record.bundle);
    if (!record || ![record.projectId, record.nodeId].every(value => typeof value === 'string' && opaqueId.test(value))
        || !providers.has(record.provider)
        || (!normalizedConversation(record.conversationId) && !(record.conversationId === null && validRegistration(record.registration)))
        || (!sharedAntigravity && (!tokenHash.test(record.pluginHash || '')
          || (record.provider === 'antigravity' && !tokenHash.test(record.sidecarHash || ''))))) continue;
    const evidence = record.evidence && typeof record.evidence === 'object' ? { ...record.evidence } : {};
    const probe = activeProbeStates.has(record.probe?.status)
      ? { ...record.probe, status: 'cancelled', endedAt: new Date().toISOString(), message: '应用重启，已结束上次连接自检。' }
      : record.probe;
    const mcpServerName = record.provider === 'codex' && codexMcpName.test(record.mcpServerName || '')
      ? record.mcpServerName : undefined;
    const conversationId = normalizedConversation(record.conversationId);
    const registration = validRegistration(record.registration) ? record.registration : undefined;
    const startCode = record.guardRequired === true && validConfirmationCode(record.startCode) ? record.startCode : undefined;
    const sharedCodex = Boolean(record.sharedCodex === true && record.provider === 'codex' && record.guardRequired === true && conversationId && record.pluginSeen);
    const promptImport = (sharedCodex || sharedAntigravity) && validPromptImport(record.promptImport) ? record.promptImport : undefined;
    addConnection({ ...record, conversationId, registration, pluginSeen: Boolean(conversationId && record.pluginSeen),
      sharedCodex, sharedAntigravity, promptImport,
      ...(sharedAntigravity && { pluginHash:undefined, sidecarHash:undefined }),
      roster: record.roster === true, setup: publicSetup(record.provider, record.setup), model: reportedModel(record.model), title: sessionTitle(record.title),
      guardRequired: record.guardRequired === true, startCode, mcpServerName, evidence, probe, sidecarSeenAt: 0, sidecarV2SeenAt: 0,
      task: null, acknowledgments: new Map(),
    });
  }

  function authenticated(tokens, authorization) {
    const value = /^Bearer ([a-f0-9]{64})$/iu.exec(authorization || '');
    const pair = value && tokens.get(digest(value[1]));
    if (!pair) throw bridgeError('连接凭据无效。', 401);
    return pair;
  }

  function removeCredentials(pair) {
    pluginTokens.delete(pair.pluginHash);
    if (pair.sidecarHash) sidecarTokens.delete(pair.sidecarHash);
  }

  function isCodexConnector(authorization) {
    const value = /^Bearer ([a-f0-9]{64})$/u.exec(authorization || '');
    return Boolean(value && getCodexConnectorHash() === digest(value[1]));
  }

  function antigravityConnector(authorization, sidecar = false) {
    const value = /^Bearer ([a-f0-9]{64})$/u.exec(authorization || '');
    return value ? getAntigravityConnector(digest(value[1]), sidecar) : undefined;
  }

  function connectedCaller(authorization, conversationId, deliveryId) {
    const antigravity = antigravityConnector(authorization);
    if (!antigravity && !isCodexConnector(authorization)) return authenticated(pluginTokens, authorization);
    const id = normalizedConversation(conversationId);
    const pair = id && [...connections.values()].find(item => item.conversationId === id
      && (antigravity ? item.sharedAntigravity && item.bundle === antigravity.bundle : item.sharedCodex));
    if (!pair || (deliveryId !== undefined && pair.task?.envelope.id !== deliveryId && !pair.acknowledgments.has(deliveryId))) {
      throw bridgeError('当前会话没有对应的已批准连接或交付。', 403);
    }
    return pair;
  }

  function assertCodexConversationAvailable(conversationId) {
    return availableConversation('codex', conversationId);
  }

  function availableConversation(provider, conversationId) {
    const id = normalizedConversation(conversationId);
    if (!id) throw bridgeError('宿主未提供有效的会话编号。');
    ensureConversationAvailable(provider, id);
    return id;
  }

  function validPromptImport(value) {
    return normalizedConversation(value?.id) === value?.id && typeof value?.text === 'string'
      && value.text.trim().length > 0 && value.text.length <= maximumNodeText;
  }

  function approveCodexPair({ projectId, nodeId, conversationId, model, bundle, mcpServerName, executable, startCode, setup, promptImport }) {
    const id = assertCodexConversationAvailable(conversationId);
    if (!opaqueId.test(projectId) || !opaqueId.test(nodeId) || connections.has(pairKey(projectId, nodeId))
        || connections.size >= 300 || !codexMcpName.test(mcpServerName) || !validConfirmationCode(startCode)
        || !getCodexConnectorHash() || (promptImport && !validPromptImport(promptImport))) {
      throw bridgeError('本机会话连接信息无效或连接数量已满。', 409);
    }
    const connection = {
      projectId, nodeId, provider:'codex', conversationId:id, bundle, roster:true, pluginSeen:true, sharedCodex:true,
      pluginHash:digest(randomBytes(32).toString('hex')), task:null, sidecarSeenAt:0, sidecarV2SeenAt:0,
      guardRequired:true, requireCaller:true, evidence:{}, acknowledgments:new Map(), startCode, mcpServerName, executable,
      model:reportedModel(model), setup:publicSetup('codex',setup), promptImport,
    };
    addConnection(connection);
    try { saveConnections(); }
    catch (error) { connections.delete(pairKey(projectId,nodeId)); throw error; }
  }

  function approveAntigravityPair({ projectId, nodeId, conversationId, model, bundle, startCode, setup, promptImport }) {
    const id = availableConversation('antigravity', conversationId);
    const settings = publicSetup('antigravity', setup);
    if (!opaqueId.test(projectId) || !opaqueId.test(nodeId) || connections.has(pairKey(projectId, nodeId))
        || connections.size >= 300 || !settings?.workspace || !validConfirmationCode(startCode)
        || (promptImport && !validPromptImport(promptImport))) {
      throw bridgeError('本机会话连接信息无效或连接数量已满。', 409);
    }
    const connection = {
      projectId, nodeId, provider:'antigravity', conversationId:id, bundle, roster:true, pluginSeen:true, sharedAntigravity:true,
      task:null, sidecarSeenAt:0, sidecarV2SeenAt:0, guardRequired:true, requireCaller:true, evidence:{},
      acknowledgments:new Map(), startCode, model:reportedModel(model), setup:settings, promptImport,
    };
    addConnection(connection);
    try { saveConnections(); }
    catch (error) { connections.delete(pairKey(projectId,nodeId)); throw error; }
  }

  function pendingPromptImports(projectId) {
    return [...connections.values()].filter(connection => connection.promptImport && (!projectId || connection.projectId === projectId))
      .map(({ projectId, nodeId, provider, promptImport:{ id, text } }) => ({
        projectId, nodeId, id, text, ...(provider === 'antigravity' && { provider }),
      }));
  }

  function acknowledgePromptImport({ projectId, nodeId, id }) {
    const connection = connections.get(pairKey(projectId,nodeId));
    const pending = connection?.promptImport;
    if (pending?.id !== id) return;
    connection.promptImport = undefined;
    try { saveConnections(); }
    catch (error) { connection.promptImport = pending; throw error; }
  }

  function ensureConversationAvailable(provider, conversationId, except) {
    if (conversationId && [...connections.values()].some(value => value !== except && value.provider === provider
        && value.conversationId === conversationId)) throw bridgeError('此会话已经绑定另一个画布节点。', 409);
  }

  function preparePair({ projectId, nodeId, provider, conversationId, bundle, requireCaller = false, guardRequired = false, roster = false }) {
    const id = normalizedConversation(conversationId);
    const automatic = conversationId === null;
    if (![projectId, nodeId].every(value => typeof value === 'string' && opaqueId.test(value))
        || !providers.has(provider) || (!id && !automatic) || (roster && (!automatic || !guardRequired))) {
      throw bridgeError('请选择会话节点，并输入平台会话 UUID。');
    }
    const key = pairKey(projectId, nodeId);
    const prior = connections.get(key);
    if (prior?.roster || (roster && prior)) throw bridgeError('此会话已由项目连接管理，请使用原连接或先断开。', 409);
    if (prior?.task) throw bridgeError('此会话还有进行中的任务。', 409);
    ensureConversationAvailable(provider, id, prior);
    if (connections.size >= 300 && !prior) throw bridgeError('已达到当前连接数量上限。', 409);

    const token = randomBytes(32).toString('hex');
    const wakeToken = provider === 'antigravity' ? randomBytes(32).toString('hex') : null;
    const registration = automatic
      ? { code: randomBytes(8).toString('hex').toUpperCase(), expiresAt: now() + registrationLifetimeMs }
      : undefined;
    const startCode = guardRequired === true ? randomBytes(8).toString('hex').toUpperCase() : undefined;
    const connection = {
      projectId, nodeId, provider, conversationId: id, registration, startCode, roster: roster === true,
      pluginHash: digest(token), sidecarHash: wakeToken && digest(wakeToken),
      task: null, pluginSeen: false, sidecarSeenAt: 0, sidecarV2SeenAt: 0, bundle,
      requireCaller: provider === 'antigravity' && requireCaller === true,
      guardRequired: guardRequired === true, evidence: {}, acknowledgments: new Map(),
    };
    function activate({ mcpServerName, executable, setup } = {}) {
      if (connections.get(key) !== prior || prior?.task) throw bridgeError('会话配对已变化，请重试。', 409);
      ensureConversationAvailable(provider, id, prior);
      if (provider === 'codex' && mcpServerName !== undefined) {
        if (typeof mcpServerName !== 'string' || !codexMcpName.test(mcpServerName)) throw bridgeError('Codex 插件的 MCP 服务名无效。');
        connection.mcpServerName = mcpServerName;
      }
      if (provider === 'codex' && typeof executable === 'string') connection.executable = executable;
      connection.setup = publicSetup(provider, setup);
      if (prior) removeCredentials(prior);
      addConnection(connection);
      try {
        saveConnections();
      } catch (error) {
        removeCredentials(connection);
        connections.delete(key);
        if (prior) addConnection(prior);
        throw error;
      }
      if (prior) forgetPairStart(prior);
    }
    return { token, wakeToken, activate, ...(registration && { registrationCode: registration.code }), ...(startCode && { startCode }) };
  }

  function pair(data) {
    const { activate, ...tokens } = preparePair(data);
    activate();
    return tokens;
  }

  function prepareCodexRebind(projectId, nodeId) {
    const key = pairKey(projectId, nodeId);
    const connection = connections.get(key);
    if (!connection || connection.provider !== 'codex' || !connection.conversationId || !connection.pluginSeen) {
      throw bridgeError('请先完成此 Codex 会话的配对登记。', 409);
    }
    function assertProjectIdle() {
      for (const pair of connections.values()) {
        if (pair.projectId === projectId && (pair.task || pair.cancelProbe || activeProbeStates.has(pair.probe?.status))) {
          throw bridgeError('请先结束本项目正在运行的任务或连接自检，再更换 Codex 唤醒程序。', 409);
        }
      }
    }
    assertProjectIdle();
    return executable => {
      if (connections.get(key) !== connection) throw bridgeError('会话配对已变化，请重新选择。', 409);
      assertProjectIdle();
      const before = { executable: connection.executable, evidence: connection.evidence, probe: connection.probe };
      Object.assign(connection, { executable, evidence: {}, probe: undefined });
      try { saveConnections(); }
      catch (error) { Object.assign(connection, before); throw error; }
    };
  }

  function disconnect(projectId, nodeId) {
    const key = pairKey(projectId, nodeId);
    const connection = connections.get(key);
    if (!connection) return;
    if (connection.task || connection.cancelProbe) throw bridgeError('请先停止此会话的运行或自检。', 409);
    removeCredentials(connection);
    connections.delete(key);
    try { saveConnections(); } catch (error) { addConnection(connection); throw error; }
    forgetPairStart(connection);
  }

  function renameSession(projectId, nodeId, value) {
    const title = sessionTitle(value);
    if (!title) throw bridgeError('请输入不超过 120 个字的会话名称。');
    const connection = connections.get(pairKey(projectId, nodeId));
    if (!connection?.pluginSeen || !connection.conversationId) throw bridgeError('找不到此项目已登记的会话。', 404);
    const previous = connection.title;
    if (previous !== title) {
      connection.title = title;
      try { saveConnections(); } catch (error) { connection.title = previous; throw error; }
    }
    return { nodeId: connection.nodeId, title };
  }

  function noteAntigravityInstallation(projectId, nodeId, bundle, patch, persistWorkspace = false) {
    const connection = connections.get(pairKey(projectId, nodeId));
    if (connection?.provider !== 'antigravity' || connection.bundle !== bundle || !connection.setup) {
      throw bridgeError('此反重力配对已变更，请重新选择。', 409);
    }
    const previous = connection.setup;
    connection.setup = publicSetup(connection.provider, { ...previous, ...patch });
    if (persistWorkspace || connection.setup.workspace !== previous.workspace || connection.setup.sidecarInstalled !== previous.sidecarInstalled) {
      try { saveConnections(); } catch (error) { connection.setup = previous; throw error; }
    }
  }

  function registeredTitle(projectId, node) {
    const nodeId = sessionReference(node);
    if (typeof nodeId !== 'string' || !opaqueId.test(nodeId)) return undefined;
    const connection = connections.get(pairKey(projectId, nodeId));
    return connection?.pluginSeen && connection.provider === node.provider ? connection.title : undefined;
  }

  function releaseProject(projectId, persistWorkspace = false) {
    const revoked = [...connections.values()].filter(pair => pair.projectId === projectId);
    if (revoked.some(pair => pair.task || pair.cancelProbe || activeProbeStates.has(pair.probe?.status))) {
      throw bridgeError('请停止本项目中的会话运行或连接自检后再删除。', 409);
    }
    for (const pair of revoked) {
      removeCredentials(pair);
      connections.delete(pairKey(pair.projectId, pair.nodeId));
    }
    if (revoked.length || persistWorkspace) {
      try { saveConnections(); }
      catch (error) {
        for (const pair of revoked) addConnection(pair);
        throw error;
      }
    }
    startRequests.delete(projectId);
  }

  function reconcileProject(project) {
    const sessions = project.nodes.filter(node => node.type === 'session');
    const revoked = [];
    for (const [key, pair] of connections) {
      if (pair.projectId !== project.id || sessions.some(node => sessionReference(node) === pair.nodeId && node.provider === pair.provider)) continue;
      if (pair.roster || pair.pluginSeen) {
        forgetPairStart(pair);
        continue;
      }
      pair.cancelProbe?.();
      if (pair.task) continue;
      removeCredentials(pair);
      connections.delete(key);
      revoked.push(pair);
    }
    if (!revoked.length) return;
    try { saveConnections(); }
    catch (error) {
      for (const pair of revoked) addConnection(pair);
      throw error;
    }
    for (const pair of revoked) forgetPairStart(pair);
  }

  function sidecarOnline(seenAt, current = now()) {
    return seenAt > 0 && current - seenAt < sidecarPresenceMs;
  }

  function sharedSidecarOnline(bundle, current = now()) {
    return sidecarOnline(sharedSidecarSeenAt.get(bundle), current);
  }

  function noteSharedSidecar(bundle) {
    const seenAt = now();
    sharedSidecarSeenAt.set(bundle, seenAt);
    return seenAt;
  }

  function noteSidecar(pair, protocol) {
    if (pair.sharedAntigravity) return noteSharedSidecar(pair.bundle);
    pair.sidecarSeenAt = now();
    if (protocol === 2) pair.sidecarV2SeenAt = pair.sidecarSeenAt;
    return pair.sidecarSeenAt;
  }

  function list(projectId) {
    const current = now();
    return [...connections.values()].filter(connection => connection.projectId === projectId)
      .map(({ nodeId, provider, conversationId, registration, pluginSeen, sidecarSeenAt, sidecarV2SeenAt, bundle,
        guardRequired, startCode, executable, evidence, probe, roster, setup, model, title, sharedAntigravity }) => {
        const sidecarSeen = sharedAntigravity ? sharedSidecarOnline(bundle, current) : sidecarOnline(sidecarSeenAt, current);
        return { nodeId, provider, conversationId, pluginSeen, sidecarSeen, bundle, guardRequired,
          ...(roster && { roster: true }), ...setup, ...(model && { model }), ...(title && { title }),
          ...(sharedAntigravity && { sharedAntigravity:true }),
          ...(sidecarSeen && { sidecarProtocol: sharedAntigravity || sidecarOnline(sidecarV2SeenAt, current) ? 2 : 1 }),
          providerAvailable: provider !== 'codex' || checkCodex?.(conversationId, { executable }) !== false,
          ...(conversationId && pluginSeen && guardRequired && startCode && { startCommand: '协作画布发起协作 ' + startCode }),
          ...(!conversationId && registration && { registration: {
            command: '协作画布确认登记 ' + registration.code,
            expiresAt: new Date(registration.expiresAt).toISOString(), expired: current >= registration.expiresAt,
          } }),
          evidence: { ...evidence }, probe: probe ? { ...probe } : undefined };
      });
  }

  function forgetPairStart(pair) {
    if (startRequests.get(pair.projectId)?.pair === pair) startRequests.delete(pair.projectId);
  }

  function currentStart(projectId) {
    const pending = startRequests.get(projectId);
    if (!pending) return null;
    if (now() >= pending.expiresAt || connections.get(pairKey(projectId, pending.pair.nodeId)) !== pending.pair) {
      startRequests.delete(projectId);
      return null;
    }
    return pending;
  }

  function requestStart(authorization, { code, conversationId } = {}, gate) {
    const pair = connectedCaller(authorization, conversationId);
    const id = normalizedConversation(conversationId);
    if (!id) throw bridgeError('宿主未提供有效的会话编号。');
    if (!pair.guardRequired || !pair.startCode) {
      throw bridgeError('此配对包不支持从会话发起协作，请重新生成配对包。', 409);
    }
    if (!pair.conversationId || !pair.pluginSeen) {
      throw bridgeError('请先完成此会话的配对登记。', 409);
    }
    if (id !== pair.conversationId || code !== pair.startCode) {
      throw bridgeError('此请求与当前已配对的会话不匹配。', 403);
    }
    if (typeof gate !== 'function') throw new TypeError('缺少画布启动请求校验。');
    const { projectId, nodeId, provider } = pair;
    gate({ projectId, nodeId, provider });
    if (connections.get(pairKey(projectId, nodeId)) !== pair) {
      throw bridgeError('会话配对已变化，请重新选择。', 409);
    }
    const pending = currentStart(projectId);
    if (pending?.pair === pair) return { ...pending.request };
    if (pending) throw bridgeError('本项目已有待确认的协作请求。', 409);

    const requestedAt = now();
    const expiresAt = requestedAt + startRequestLifetimeMs;
    const request = { id:randomUUID(), nodeId, provider,
      requestedAt:new Date(requestedAt).toISOString(), expiresAt:new Date(expiresAt).toISOString() };
    startRequests.set(projectId, { pair, expiresAt, request });
    return { ...request };
  }

  function pendingStart(projectId) {
    const pending = currentStart(projectId);
    return pending ? { ...pending.request } : null;
  }

  function dismissStart(projectId, requestId) {
    const pending = currentStart(projectId);
    if (!pending || pending.request.id !== requestId) return false;
    return startRequests.delete(projectId);
  }

  function assertReady(projectId, nodeId, provider, { requireGuard = false } = {}) {
    const pair = connections.get(pairKey(projectId, nodeId));
    if (!pair || pair.provider !== provider || !pair.pluginSeen) throw missingConnection();
    if (requireGuard && !pair.guardRequired) {
      throw Object.assign(bridgeError('此会话需要更新配对包，并在宿主中启用回合工具检查。', 409), { delivery: 'not-sent' });
    }
    if (provider === 'codex' && (typeof wakeCodex !== 'function' || checkCodex?.(pair.conversationId, pair) === false)) {
      throw Object.assign(bridgeError('本机 Codex 唤醒程序不可用，请在连接设置更换程序后重新自检。', 409), { delivery: 'not-sent' });
    }
    if (provider === 'antigravity') {
      const available = pair.sharedAntigravity
        ? sharedSidecarOnline(pair.bundle) || canQueueAntigravity(pair.bundle)
        : sidecarOnline(pair.sidecarSeenAt);
      if (!available) {
        const message = pair.sharedAntigravity ? '反重力会话已连接，请在接入面板启用自动派发。' : '请先连接反重力项目的 Sidecar。';
        throw Object.assign(bridgeError(message, 409), { delivery: 'not-sent' });
      }
    }
    return pair;
  }

  function assertIdle(projectId, nodeId, provider, options) {
    const pair = assertReady(projectId, nodeId, provider, options);
    if (pair.task) {
      throw Object.assign(bridgeError('此会话已有一项未完成的任务。', 409), { delivery: 'not-sent' });
    }
    return pair;
  }

  function deliver(provider, envelope, options = {}) {
    const { signal, onReceived, onGuard, onToolChecked, onWake, onWakeConfirmed } = options;
    const pair = assertIdle(envelope.projectId, sessionReference(envelope.to), provider, { requireGuard: envelope.mode === 'real' && envelope.kind !== 'probe' });
    if (signal?.aborted) throw signal.reason;
    return new Promise((resolve, reject) => {
      const task = { envelope, state: 'available', wakeId: randomUUID(), onReceived, onGuard, onToolChecked, onWake, onWakeConfirmed };
      function finish(error, result) {
        if (pair.task !== task) return;
        pair.task = null;
        signal?.removeEventListener('abort', cancel);
        if (error) reject(error);
        else resolve(result);
      }
      function cancel() {
        finish(signal.reason);
      }
      task.finish = finish;
      pair.task = task;
      signal?.addEventListener('abort', cancel, { once: true });
      if (provider === 'codex') {
        void Promise.resolve()
          .then(() => {
            if (pair.task !== task) return;
            task.state = 'signaled';
            return wakeCodex(pair.conversationId, envelope.id, { signal, mcpServerName: pair.mcpServerName, executable: pair.executable });
          })
          .then(result => {
            if (pair.task !== task) return;
            noteWake(task, result?.outcome === 'uncertain' ? 'uncertain' : 'accepted', result?.detail);
          }, error => {
            if (pair.task !== task) return;
            if (error?.delivery === 'not-sent' && !task.guard && task.state === 'signaled') finish(error);
            else noteWake(task, 'uncertain');
          });
      }
    });
  }

  function noteWake(task, outcome, detail) {
    if (task.wakeOutcome) return;
    task.wakeOutcome = outcome;
    task.onWake?.(outcome, detail === 'queued-not-resumed' ? detail : undefined);
  }

  function checkCaller(pair, conversationId) {
    if (!pair.guardRequired && (pair.provider !== 'antigravity' || (!pair.requireCaller && conversationId === undefined))) return;
    if (normalizedConversation(conversationId) !== pair.conversationId || !pair.conversationId) {
      const provider = pair.provider === 'codex' ? 'Codex' : 'Antigravity';
      throw bridgeError('此操作须由已配对的当前 ' + provider + ' 会话发起。', 403);
    }
  }

  function pendingGuardTask(pair, { deliveryId, conversationId, turnId }, allowCompleted = false) {
    if (!pair.guardRequired) throw bridgeError('此配对包未启用回合工具检查。', 409);
    checkCaller(pair, conversationId);
    if (typeof turnId !== 'string' || !opaqueId.test(turnId) || (pair.provider === 'antigravity' && turnId !== deliveryId)) {
      throw bridgeError('宿主回合编号无效。');
    }
    const task = pair.task;
    if (!task || task.envelope.id !== deliveryId || !['signaled', 'claimed'].includes(task.state)) {
      if (allowCompleted && pair.acknowledgments.has(deliveryId)) return null;
      throw bridgeError('此任务尚未发出、已结束或属于其他会话。', 404);
    }
    if (task.guard && task.guard.turnId !== turnId) throw bridgeError('此任务已绑定另一个宿主回合。', 409);
    return task;
  }

  function guardTurn(authorization, details = {}) {
    const pair = connectedCaller(authorization, details.conversationId, details.deliveryId);
    const lifecycle = pair.provider === 'antigravity' && details.lifecycle === true;
    const task = pendingGuardTask(pair, details, lifecycle);
    if (!task) return { guarded: true, stage: 'completed', fresh: false };
    const fresh = !task.guard;
    if (fresh) {
      task.guard = { turnId: details.turnId, receipts: new Map(), checkedTools: new Set() };
      const checkedAt = new Date().toISOString();
      pair.evidence.lastGuardCheckedAt = checkedAt;
      task.onGuard?.(checkedAt);
      saveEvidence();
    }
    return lifecycle
      ? { guarded: true, stage: task.state === 'claimed' ? 'claimed' : 'available', fresh }
      : { guarded: true };
  }

  function authorizeTool(authorization, { tool, arguments: args, ...details } = {}) {
    const pair = connectedCaller(authorization, details.conversationId, details.deliveryId);
    const completing = tool === 'canvas_complete';
    const task = pendingGuardTask(pair, details, completing);
    if (task && !task.guard) throw bridgeError('宿主尚未启用本轮工具检查。', 403);
    if (!args || typeof args !== 'object' || Array.isArray(args) || args.deliveryId !== details.deliveryId
        || !['canvas_claim', 'canvas_complete'].includes(tool)) {
      throw bridgeError('此调用超出本轮协作范围。', 403);
    }
    if (completing && task && task.state !== 'claimed') throw bridgeError('请先领取本轮任务。', 409);
    const allowed = completing ? ['deliveryId', 'text', 'question'] : ['deliveryId'];
    // 反重力会附带用于界面展示的工具摘要，回合收据只绑定实际交付参数。
    if (pair.provider === 'antigravity' && typeof args.toolSummary === 'string') allowed.push('toolSummary');
    if (Object.keys(args).some(key => !allowed.includes(key))) throw bridgeError('此工具参数超出本轮协作范围。', 403);
    if (completing) replyResult(args.text, args.question);
    const result = completing ? { text: args.text, question: args.question } : undefined;
    const fingerprint = receiptFingerprint(tool, details.deliveryId, result);
    if (!task) {
      const previous = pair.acknowledgments.get(details.deliveryId);
      if (previous.turnId !== details.turnId || !(now() < previous.expiresAt)) {
        throw bridgeError('此回执缺少原工具调用的有效宿主证明。', 403);
      }
      if (previous.fingerprint !== fingerprint) throw bridgeError('此任务已经提交过回复。', 409);
      return { guardReceipt: previous.guardReceipt };
    }

    const guardReceipt = randomUUID();
    const receipts = task.guard.receipts;
    if (receipts.size >= maxGuardReceipts) receipts.delete(receipts.keys().next().value);
    receipts.set(guardReceipt, { fingerprint, expiresAt: now() + receiptLifetimeMs });
    const kind = completing ? 'complete' : 'claim';
    if ((completing || task.state === 'signaled') && !task.guard.checkedTools.has(kind)) {
      task.guard.checkedTools.add(kind);
      task.onToolChecked?.(kind, new Date(now()).toISOString());
    }
    return { guardReceipt };
  }

  function consumeReceipt(pair, task, receipt, tool, deliveryId, result) {
    if (!pair.guardRequired) return;
    const receipts = task.guard?.receipts;
    const proof = receipts?.get(receipt);
    if (!proof || now() >= proof.expiresAt || proof.fingerprint !== receiptFingerprint(tool, deliveryId, result)) {
      throw bridgeError('缺少当前工具调用的宿主钩子证明，或调用已变化。请核对回合工具检查。', 403);
    }
    receipts.delete(receipt);
    return proof;
  }

  function claim(authorization, { deliveryId, conversationId, guardReceipt } = {}) {
    const pair = connectedCaller(authorization, conversationId, deliveryId);
    checkCaller(pair, conversationId);
    const task = pair.task;
    if (!task || task.envelope.id !== deliveryId || (task.wakeProtocol === 2 && task.state === 'available')) {
      throw bridgeError('任务不存在、尚未发出、已取消或属于其他会话。', 404);
    }
    consumeReceipt(pair, task, guardReceipt, 'canvas_claim', deliveryId);
    if (task.state !== 'claimed') {
      task.state = 'claimed';
      const claimedAt = new Date().toISOString();
      task.onReceived?.(claimedAt);
      pair.evidence.lastClaimedAt = claimedAt;
      saveEvidence();
    }
    const { id, kind, from, to, prompt, context } = task.envelope;
    return { deliveryId: id, kind, from, to, prompt, context };
  }

  function complete(authorization, { deliveryId, text, question, conversationId, guardReceipt } = {}) {
    const pair = connectedCaller(authorization, conversationId, deliveryId);
    checkCaller(pair, conversationId);
    if (!opaqueId.test(deliveryId || '')) throw bridgeError('请提交有效的任务编号。');
    const result = replyResult(text, question);
    const rawReply = { text, question };
    const fingerprint = receiptFingerprint('canvas_complete', deliveryId, rawReply);
    const previous = pair.acknowledgments.get(deliveryId);
    if (previous) {
      if (pair.guardRequired && (guardReceipt !== previous.guardReceipt || !(now() < previous.expiresAt))) {
        throw bridgeError('此回执缺少原工具调用的有效宿主证明。', 403);
      }
      if (previous.fingerprint !== fingerprint) throw bridgeError('此任务已经提交过回复。', 409);
      return { accepted: true };
    }
    const task = pair.task;
    if (!task || task.envelope.id !== deliveryId || task.state !== 'claimed') {
      throw bridgeError('任务不存在、未领取或已取消。', 404);
    }
    const proof = consumeReceipt(pair, task, guardReceipt, 'canvas_complete', deliveryId, rawReply);
    if (pair.acknowledgments.size >= maxAcknowledged) pair.acknowledgments.delete(pair.acknowledgments.keys().next().value);
    pair.acknowledgments.set(deliveryId, {
      fingerprint, ...(proof && { guardReceipt, turnId: task.guard.turnId, expiresAt: proof.expiresAt }),
    });
    pair.evidence.lastCompletedAt = new Date().toISOString();
    saveEvidence();
    task.finish(null, result);
    return { accepted: true };
  }

  function pollWake(authorization, { conversationId, protocol, consumerId } = {}) {
    const shared = antigravityConnector(authorization, true);
    const pair = shared ? undefined : authenticated(sidecarTokens, authorization);
    const consumer = normalizedConversation(consumerId);
    if ((protocol !== undefined && protocol !== 2) || (protocol === 2 ? !consumer : consumerId !== undefined)) {
      throw bridgeError('Sidecar 唤醒协议或实例编号无效。');
    }
    if (shared) {
      if (protocol !== 2 || conversationId !== undefined) throw bridgeError('项目 Sidecar 必须使用会话自动唤醒协议。', 403);
      // 按已验证的项目插件记心跳，审批新会话时可立即沿用当前在线的唤醒组件。
      noteSharedSidecar(shared.bundle);
      for (const target of connections.values()) {
        if (!target.sharedAntigravity || target.bundle !== shared.bundle) continue;
        const next = wakeOffer(target, protocol, consumer);
        if (next) return next;
      }
      return null;
    }
    const dynamic = conversationId === undefined && pair.registration;
    if (!dynamic && (!pair.conversationId || normalizedConversation(conversationId) !== pair.conversationId)) {
      throw bridgeError('此 Sidecar 与该会话未配对。', 403);
    }
    noteSidecar(pair, protocol);
    return wakeOffer(pair, protocol, consumer);
  }

  function wakeOffer(pair, protocol, consumer) {
    const task = pair.task;
    if (!task) return null;
    if (protocol === 2) {
      if (task.state === 'available') {
        // 同一唤醒提议可以重取，只有确认开跑才允许唤醒宿主。
        task.wakeProtocol = 2;
      } else if (task.wakeProtocol !== 2 || task.wakeConsumer !== consumer || task.wakeOutcome) {
        return null;
      }
    } else {
      if (task.state !== 'available' || task.wakeProtocol === 2) return null;
      task.state = 'signaled';
    }
    return { deliveryId: task.envelope.id, conversationId: pair.conversationId, wakeId: task.wakeId };
  }

  function wakeCaller(authorization, conversationId) {
    const shared = antigravityConnector(authorization, true);
    if (!shared) return authenticated(sidecarTokens, authorization);
    const id = normalizedConversation(conversationId);
    const pair = id && [...connections.values()].find(item => item.sharedAntigravity && item.bundle === shared.bundle && item.conversationId === id);
    if (!pair) throw bridgeError('此项目 Sidecar 与该会话未配对。', 403);
    return pair;
  }

  function startWake(authorization, { deliveryId, conversationId, wakeId, consumerId } = {}) {
    const pair = wakeCaller(authorization, conversationId);
    const delivery = normalizedConversation(deliveryId);
    const conversation = normalizedConversation(conversationId);
    const wake = normalizedConversation(wakeId);
    const consumer = normalizedConversation(consumerId);
    if (!delivery || !conversation || !wake || !consumer) throw bridgeError('Sidecar 唤醒确认编号无效。');
    const task = pair.task;
    if (conversation !== pair.conversationId || !task || delivery !== task.envelope.id || wake !== task.wakeId) {
      throw bridgeError('没有这次唤醒请求。', 404);
    }
    if (task.wakeProtocol !== 2 || (task.wakeConsumer && task.wakeConsumer !== consumer)) {
      throw bridgeError('此唤醒未使用可确认的提议，或已由另一个 Sidecar 实例取得。', 409);
    }
    const confirmedAt = noteSidecar(pair, 2);
    if (task.state === 'available') {
      task.wakeConsumer = consumer;
      task.state = 'signaled';
      task.onWakeConfirmed?.(new Date(confirmedAt).toISOString());
    }
    return { started: true };
  }

  function wakeReport(authorization, { deliveryId, conversationId, wakeId, outcome, consumerId } = {}, allowLegacy = false) {
    const pair = wakeCaller(authorization, conversationId);
    const task = pair.task;
    if (typeof conversationId !== 'string' || conversationId.toLowerCase() !== pair.conversationId
        || !task || task.envelope.id !== deliveryId
        || (task.wakeId !== wakeId && !(allowLegacy && wakeId === undefined))) {
      throw bridgeError('没有这次唤醒请求。', 404);
    }
    if (!['accepted', 'uncertain', 'unavailable'].includes(outcome)) {
      throw bridgeError('唤醒结果无效。');
    }
    if (task.wakeProtocol === 2) {
      const consumer = normalizedConversation(consumerId);
      if (allowLegacy || !consumer) throw bridgeError('此唤醒回执须提供 Sidecar 实例编号。');
      if (task.wakeConsumer !== consumer) throw bridgeError('此 Sidecar 实例没有取得本次唤醒。', 409);
    } else if (consumerId !== undefined) {
      throw bridgeError('此唤醒未使用可确认的提议。', 409);
    }
    if (task.wakeOutcome) return { accepted: true };
    if (!['signaled', 'claimed'].includes(task.state)) throw bridgeError('此任务还没有发出唤醒请求。', 409);
    if (outcome === 'unavailable') {
      if (task.guard || task.state === 'claimed') return { accepted: true };
      const error = bridgeError(wakeId
        ? 'Sidecar 无法启动 agentapi。'
        : 'Sidecar 无法启动 agentapi。请重新生成此会话的插件配置。', 502);
      if (wakeId) error.delivery = 'not-sent';
      task.finish(error);
    } else {
      noteWake(task, outcome);
    }
    return { accepted: true };
  }

  function wakeFailed(authorization, data = {}) {
    if (data.code !== 'unavailable') throw bridgeError('无法确认消息尚未送达。', 409);
    return wakeReport(authorization, { ...data, outcome: 'unavailable' }, true);
  }

  function probe(projectId, node) {
    const pair = assertIdle(projectId, node.id, node.provider);
    const marker = 'CANVAS-CHECK-' + randomBytes(8).toString('hex').toUpperCase();
    const startedAt = new Date().toISOString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(bridgeError('等待测试回执超时。', 408)), timeoutMs);
    timer.unref?.();
    pair.cancelProbe = () => controller.abort(bridgeError('已取消连接自检。', 499));
    pair.probe = { status: 'waiting', startedAt, message: '等待该会话领取测试消息。' };
    const delivery = {
      id: randomUUID(), projectId, kind: 'probe',
      from: { id: 'canvas', title: '连接自检', provider: null },
      to: { id: node.id, title: node.provider === 'codex' ? 'Codex' : '反重力', provider: node.provider },
      prompt: '这是协作画布连接自检。请将以下标记原样作为最终回复提交：\n' + marker,
      context: { scope: '只回传这个标记，请勿调用其他工具、访问文件或执行操作。' },
    };
    function finish(status, message) {
      clearTimeout(timer);
      pair.cancelProbe = null;
      const timeout = status === 'timed-out'
        ? diagnoseDeliveryTimeout(pair.probe, { provider: node.provider, requireGuard: pair.guardRequired }) : null;
      pair.probe = { ...pair.probe, status, endedAt: new Date().toISOString(),
        message: timeout ? message + timeout.message : message,
        ...(timeout && { timeoutStage: timeout.stage }),
        ...(status === 'passed' && pair.guardRequired && { guarded: true }),
      };
      saveEvidence();
    }
    let pending;
    try {
      pending = deliver(node.provider, delivery, {
        signal: controller.signal,
        onWakeConfirmed(confirmedAt) {
          pair.probe.wakeConfirmedAt = confirmedAt;
          if (!pair.probe.wakeOutcome && !pair.probe.guardCheckedAt && !pair.probe.claimedAt) {
            pair.probe.message = 'Sidecar 已确认本次唤醒，等待命令结果。';
          }
          saveEvidence();
        },
        onWake(outcome, detail) {
          pair.probe.wakeOutcome = outcome;
          if (detail) pair.probe.wakeDetail = detail;
          if (!pair.probe.guardCheckedAt && !pair.probe.claimedAt) {
            if (detail) pair.probe.message = queuedWithoutResume;
            else pair.probe.message = outcome === 'accepted' ? '已提交唤醒请求，等待目标会话响应。' : '唤醒结果未确认，仍在等待会话响应。';
          }
          saveEvidence();
        },
        onGuard(checkedAt) {
          pair.probe.guardCheckedAt = checkedAt;
          pair.probe.message = '目标回合已核对，等待会话领取。';
        },
        onToolChecked(kind, checkedAt) {
          if (kind === 'claim') {
            pair.probe.claimToolCheckedAt = checkedAt;
            pair.probe.message = '画布已核对领取工具，等待实际领取。';
          } else {
            pair.probe.completeToolCheckedAt = checkedAt;
            pair.probe.message = '画布已核对回传工具，等待实际回传。';
          }
          saveEvidence();
        },
        onReceived(claimedAt) {
          pair.probe.status = 'claimed';
          pair.probe.claimedAt = claimedAt;
          pair.probe.message = '会话已领取，等待回传测试标记。';
        },
      });
    } catch (error) {
      pending = Promise.reject(error);
    }
    void pending.then(
      result => result.text === marker && result.question === undefined
        ? finish('passed', '会话已领取，测试标记完整回传。')
        : finish('unexpected', '会话已回传，返回内容与测试标记不一致。'),
      error => finish(error?.status === 408 ? 'timed-out' : error?.status === 499 ? 'cancelled' : 'failed',
        error?.message || '连接自检失败。'),
    );
    saveEvidence();
    return { ...pair.probe };
  }

  function cancelProbe(projectId, nodeId) {
    const pair = connections.get(pairKey(projectId, nodeId));
    if (!pair?.cancelProbe) throw bridgeError('此会话没有正在进行的自检。', 409);
    pair.cancelProbe();
  }

  function close() {
    startRequests.clear();
    sharedSidecarSeenAt.clear();
    for (const pair of connections.values()) pair.cancelProbe?.();
  }

  function pluginInfo(authorization) {
    if (isCodexConnector(authorization)) return { provider:'codex', sharedCodex:true };
    if (antigravityConnector(authorization)) return { provider:'antigravity', sharedAntigravity:true };
    const pair = authenticated(pluginTokens, authorization);
    return { provider: pair.provider, conversationId: pair.conversationId, registered: pair.pluginSeen };
  }

  function register(authorization, { conversationId } = {}) {
    const pair = authenticated(pluginTokens, authorization);
    if (!pair.conversationId) throw bridgeError('请先在目标会话发送画布的确认短语。', 409);
    if (typeof conversationId !== 'string' || conversationId.toLowerCase() !== pair.conversationId) {
      throw bridgeError('此插件凭据只适用于已配对的会话。', 403);
    }
    if (!pair.pluginSeen) {
      pair.pluginSeen = true;
      try { saveConnections(); } catch (error) { pair.pluginSeen = false; throw error; }
    }
    return pluginInfo(authorization);
  }

  function confirmRegistration(authorization, { code, conversationId, model } = {}, identify = () => {}) {
    const pair = authenticated(pluginTokens, authorization);
    const id = normalizedConversation(conversationId);
    if (!id) throw bridgeError('宿主未提供有效的会话编号。');
    if (!pair.registration || code !== pair.registration.code) throw bridgeError('确认短语与当前配对包不匹配。', 403);
    if (pair.conversationId && pair.conversationId !== id) throw bridgeError('此配对包已绑定另一个会话。', 403);
    const observedModel = reportedModel(model);
    if (pair.conversationId) {
      if (observedModel && observedModel !== pair.model) {
        const before = pair.model;
        pair.model = observedModel;
        try { saveConnections(); } catch (error) { pair.model = before; throw error; }
      }
      return pluginInfo(authorization);
    }
    if (now() >= pair.registration.expiresAt) throw bridgeError('确认短语已过期，请重新生成配对包。', 410);
    identify({ projectId: pair.projectId, nodeId: pair.nodeId, provider: pair.provider, ...(pair.roster && { roster: true }) });
    ensureConversationAvailable(pair.provider, id, pair);
    pair.conversationId = id;
    pair.pluginSeen = true;
    pair.model = observedModel;
    try { saveConnections(); }
    catch (error) { pair.conversationId = null; pair.pluginSeen = false; pair.model = undefined; throw error; }
    return pluginInfo(authorization);
  }

  function transport(provider) {
    return { deliver: (envelope, options) => deliver(provider, envelope, options) };
  }
  return { pair, preparePair, prepareCodexRebind, disconnect, renameSession, noteAntigravityInstallation, registeredTitle, releaseProject, reconcileProject, list, assertReady, assertIdle, pluginInfo, register,
    isCodexConnector, assertCodexConversationAvailable, approveCodexPair, antigravityConnector, approveAntigravityPair,
    assertAntigravityConversationAvailable: conversationId => availableConversation('antigravity', conversationId),
    pendingPromptImports, acknowledgePromptImport,
    confirmRegistration, requestStart, pendingStart, dismissStart, guardTurn, authorizeTool, claim, complete, pollWake, startWake,
    wakeReport, wakeFailed, probe, cancelProbe, close, transport, sharedSidecarOnline };
}
