import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const mcpNamePattern = /^canvas-([a-f0-9]{16})_c\1$/u;
const outcomes = new Set(['accepted', 'uncertain', 'unavailable']);
const reportRetryLimit = 3;
const configurationChecks = 61;
const configurationDelayMs = 2000;
const processConsumerId = randomUUID();

function rejectedAuth(status) {
  return status === 401 || status === 403;
}

function validMcpName(name) {
  return typeof name === 'string' && mcpNamePattern.test(name);
}

export function validateConfiguration(raw) {
  const origin = new URL(raw.origin);
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port
    || origin.pathname !== '/' || origin.username || origin.password || origin.search || origin.hash) {
    throw new Error('Sidecar 需要协作画布的 127.0.0.1 地址和端口。');
  }
  if (typeof raw.token !== 'string' || !/^[!-~]{24,256}$/u.test(raw.token)) {
    throw new Error('Sidecar 唤醒令牌格式无效。');
  }
  if (raw.conversationId !== undefined && (typeof raw.conversationId !== 'string' || !uuidPattern.test(raw.conversationId))) {
    throw new Error('Sidecar 会话编号需要是 Antigravity 提供的 UUID。');
  }
  if (raw.mcpServerName !== undefined && !validMcpName(raw.mcpServerName)) throw new Error('Sidecar 的配对 MCP 服务名无效。');
  if (raw.marker && !isAbsolute(raw.marker)) throw new Error('协作画布状态文件路径无效。');
  return {
    origin: origin.origin,
    token: raw.token,
    ...(raw.conversationId !== undefined && { conversationId: raw.conversationId.toLowerCase() }),
    ...(raw.mcpServerName !== undefined && { mcpServerName: raw.mcpServerName }),
    ...(raw.marker && { marker: raw.marker }),
  };
}

async function activeOrigin(config) {
  if (!config.marker) return config.origin;
  const data = JSON.parse(await readFile(config.marker, 'utf8'));
  if (data.app !== 'collaboration-canvas' || data.desktop !== true) throw new Error('独立协作画布尚未启动。');
  return validateConfiguration({ ...config, origin: data.origin }).origin;
}

function localRequest(url, options) {
  return new Promise((resolveResponse, reject) => {
    const request = httpRequest(url, { ...options, agent: false }, async response => {
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > 8192) throw new Error('本机唤醒回应太长。');
          chunks.push(chunk);
        }
        const status = response.statusCode;
        resolveResponse({ status, ok: status >= 200 && status < 300, json: async () => JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      } catch (error) { reject(error); }
    });
    request.once('error', reject);
    request.end(options.body);
  });
}

async function bridgePost(config, endpoint, body, request, stopSignal) {
  const origin = await activeOrigin(config);
  stopSignal?.throwIfAborted();
  const deadline = AbortSignal.timeout(3500);
  return request(new URL(endpoint, origin), {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + config.token,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: stopSignal ? AbortSignal.any([stopSignal, deadline]) : deadline,
  });
}

export function buildWakeNotice(deliveryId, mcpServerName) {
  if (typeof deliveryId !== 'string' || !uuidPattern.test(deliveryId)
      || (mcpServerName !== undefined && !validMcpName(mcpServerName))) return null;
  const message = '协作画布交付 ' + deliveryId.toLowerCase();
  return mcpServerName ? message + '\n请使用 MCP 服务 ' + mcpServerName + ' 的 canvas_claim 领取该任务。' : message;
}

export function agentNudge(conversationId, deliveryId, mcpServerName) {
  const prompt = buildWakeNotice(deliveryId, mcpServerName);
  if (!prompt || !uuidPattern.test(conversationId)) {
    return Promise.resolve('unavailable');
  }
  return new Promise(resolveOutcome => {
    let child;
    try {
      const env = { ...process.env };
      delete env.CANVAS_SIDECAR_TOKEN;
      delete env.CANVAS_BRIDGE_TOKEN;
      const native = env.CANVAS_ANTIGRAVITY_AGENTAPI;
      const nativeApi = process.platform === 'win32' && native && isAbsolute(native)
        && basename(native).toLowerCase() === 'language_server.exe';
      if (process.platform === 'win32' && native && !nativeApi) {
        resolveOutcome('unavailable');
        return;
      }
      delete env.CANVAS_ANTIGRAVITY_AGENTAPI;
      delete env.ELECTRON_RUN_AS_NODE;
      const args = nativeApi
        ? ['agentapi', 'send-message', '--as-user', conversationId, prompt]
        : ['send-message', conversationId, prompt];
      child = spawn(nativeApi ? native : 'agentapi', args, {
        env,
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      resolveOutcome('unavailable');
      return;
    }
    let launched = false;
    const finish = outcome => {
      clearTimeout(timer);
      resolveOutcome(outcome);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 唤醒是否已提交无法确认 */ }
      finish('uncertain');
    }, 12000);
    child.once('spawn', () => { launched = true; });
    child.once('error', () => finish(launched ? 'uncertain' : 'unavailable'));
    child.once('close', code => finish(code === 0 ? 'accepted' : 'uncertain'));
  });
}

async function reportWake(config, delivery, request) {
  delivery.reportAttempts += 1;
  let response;
  try {
    response = await bridgePost(config, '/bridge/wake-report', {
      conversationId: delivery.conversationId,
      deliveryId: delivery.deliveryId,
      wakeId: delivery.wakeId,
      consumerId: delivery.consumerId,
      outcome: delivery.outcome,
    }, request);
  } catch {
    // 传输失败时只重报同一个唤醒结果。
  }
  const status = response?.status;
  const retryable = !response || status === 408 || status === 429 || status >= 500;
  delivery.pendingReport = retryable && delivery.reportAttempts < reportRetryLimit;
  if (response?.ok) return delivery.outcome;
  if (rejectedAuth(status)) {
    delivery.authRejected = true;
    return 'unpaired';
  }
  if (delivery.pendingReport) return 'report-pending';
  return retryable ? 'report-unavailable' : 'report-rejected';
}

function leaseConflict(history, { deliveryId, wakeId, conversationId }) {
  const previous = history.get(deliveryId);
  if (previous && previous.conversationId !== conversationId) return 'invalid-lease';
  if (previous && (previous.wakeId === wakeId || previous.outcome !== 'unavailable')) return 'duplicate';
  return null;
}

export async function pollOnce(config, history, {
  request = localRequest, send = agentNudge, consumerId = processConsumerId, signal,
} = {}) {
  if (signal?.aborted) return 'stopped';
  if (typeof consumerId !== 'string' || !uuidPattern.test(consumerId)) throw new TypeError('唤醒工作进程编号无效。');
  const pending = [...history.values()].find(delivery => delivery.pendingReport);
  if (pending) return reportWake(config, pending, request);

  const pinnedId = config.conversationId;
  const response = await bridgePost(config, '/bridge/wake', {
    protocol: 2, consumerId, ...(pinnedId && { conversationId: pinnedId }),
  }, request, signal);
  if (signal?.aborted) return 'stopped';
  if (response.status === 204) return 'idle';
  if (rejectedAuth(response.status)) return 'unpaired';
  if (response.status !== 200) return 'temporary-error';

  const wake = await response.json();
  const { deliveryId, wakeId, conversationId } = wake || {};
  if (typeof deliveryId !== 'string' || !uuidPattern.test(deliveryId)
    || typeof wakeId !== 'string' || !uuidPattern.test(wakeId)
    || typeof conversationId !== 'string' || !uuidPattern.test(conversationId)
    || (pinnedId && conversationId !== pinnedId)) return 'invalid-lease';
  const offer = { deliveryId, wakeId, conversationId };
  const conflict = leaseConflict(history, offer);
  if (conflict) return conflict;

  try {
    const start = await bridgePost(config, '/bridge/wake-start', { ...offer, consumerId }, request, signal);
    if (signal?.aborted) return 'stopped';
    if (rejectedAuth(start.status)) return 'unpaired';
    if (start.status === 404 || start.status === 409) return 'start-rejected';
    if (start.status !== 200) return 'temporary-error';
    const receipt = await start.json();
    if (receipt?.started !== true) return 'start-rejected';
  } catch {
    return signal?.aborted ? 'stopped' : 'temporary-error';
  }

  if (signal?.aborted) return 'stopped';
  const concurrent = leaseConflict(history, offer);
  if (concurrent) return concurrent;
  history.delete(deliveryId);
  if (history.size >= 128) history.delete(history.keys().next().value);
  const delivery = { ...offer, consumerId, outcome: 'uncertain', reportAttempts: 0, pendingReport: false };
  history.set(deliveryId, delivery);
  try {
    const outcome = config.mcpServerName ? await send(conversationId, deliveryId, config.mcpServerName) : await send(conversationId, deliveryId);
    if (outcomes.has(outcome)) delivery.outcome = outcome;
  } catch {
    // 无法确定是否已提交，不再对同一交付重复唤醒。
  }
  return reportWake(config, delivery, request);
}

function configurationFile() {
  if (process.env.CANVAS_SIDECAR_TOKEN) return null;
  const data = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  return data && isAbsolute(data) ? join(data, 'canvas-wake.json') : null;
}

async function readConfiguration(path, signal) {
  const source = await readFile(path, { encoding: 'utf8', signal });
  return validateConfiguration(JSON.parse(source));
}

async function loadConfiguration(path, signal) {
  if (process.env.CANVAS_SIDECAR_TOKEN) {
    return validateConfiguration({
      origin: process.env.CANVAS_BRIDGE_URL,
      token: process.env.CANVAS_SIDECAR_TOKEN,
      conversationId: process.env.CANVAS_CONVERSATION_ID,
      mcpServerName: process.env.CANVAS_WAKE_MCP_SERVER,
      marker: process.env.CANVAS_BRIDGE_MARKER,
    });
  }
  if (!path) {
    console.error('Antigravity 未提供 Sidecar 数据目录，请核对宿主安装和启用状态。');
    return null;
  }
  for (let index = 0; index < configurationChecks; index += 1) {
    signal.throwIfAborted();
    try {
      return await readConfiguration(path, signal);
    } catch {
      signal.throwIfAborted();
      if (index === 0) {
        console.error('等待有效的 canvas-wake.json。请将同一配对包的文件放入 Sidecar 数据目录。');
      }
      if (index + 1 < configurationChecks) await delay(configurationDelayMs, undefined, { signal });
    }
  }
  console.error('等待 Sidecar 配置超时。将同一配对包的 canvas-wake.json 放入数据目录后再试。');
  return null;
}

function sameAuth(left, right) {
  return left.token === right.token && left.conversationId === right.conversationId;
}

function sameConfiguration(left, right) {
  return sameAuth(left, right) && left.origin === right.origin && left.marker === right.marker
    && left.mcpServerName === right.mcpServerName;
}

function blockedAuth(blocked, config, origin) {
  return blocked && blocked.origin === origin && sameAuth(blocked.config, config);
}

async function waitForRepair(path, blocked, signal) {
  for (let index = 0; index < configurationChecks; index += 1) {
    signal.throwIfAborted();
    try {
      const candidate = await readConfiguration(path, signal);
      if (!blockedAuth(blocked, candidate, await activeOrigin(candidate))) return candidate;
    } catch { signal.throwIfAborted(); }
    if (index + 1 < configurationChecks) await delay(configurationDelayMs, undefined, { signal });
  }
  return null;
}

export async function runSidecar(signal) {
  const path = configurationFile();
  let config;
  try {
    config = await loadConfiguration(path, signal);
  } catch {
    if (!signal.aborted) {
      console.error('Sidecar 本机地址、唤醒令牌、会话编号或配对服务名配置无效。');
      process.exitCode = 1;
    }
    return;
  }
  if (!config) {
    if (!signal.aborted) process.exitCode = 1;
    return;
  }

  const history = new Map();
  let blocked;
  async function request(url, options) {
    if (blockedAuth(blocked, config, url.origin)) return { status: 401, ok: false };
    const response = await localRequest(url, options);
    if (rejectedAuth(response.status)) blocked = { config, origin: url.origin };
    else if (response.ok) blocked = undefined;
    return response;
  }

  let lastState;
  function useConfiguration(repaired) {
    if (!sameAuth(config, repaired)) {
      // 切换配对时，旧唤醒记录和待报结果不能用于新配对。
      history.clear();
    } else {
      for (const delivery of history.values()) {
        if (!delivery.authRejected) continue;
        delivery.authRejected = false;
        delivery.pendingReport = delivery.reportAttempts < reportRetryLimit;
      }
    }
    config = repaired;
    blocked = undefined;
    lastState = undefined;
  }

  while (!signal.aborted) {
    let state;
    try {
      state = await pollOnce(config, history, { request, signal });
    } catch {
      state = 'temporary-error';
    }
    if (signal.aborted) return;
    if (state === 'unpaired') {
      if (!path) {
        console.error('Sidecar 环境变量配置的配对已失效。');
        return;
      }
      console.error('Sidecar 配对未通过。等待更新同一数据目录的 canvas-wake.json 或画布端口。');
      let repaired;
      try { repaired = await waitForRepair(path, blocked, signal); }
      catch (error) { if (signal.aborted) return; throw error; }
      if (!repaired) {
        console.error('等待配对更新超时。核对插件与配对文件后重新启用 Sidecar。');
        return;
      }
      useConfiguration(repaired);
      continue;
    }
    if (state !== lastState && state !== 'idle' && state !== 'accepted') {
      console.error('协作画布唤醒状态 ' + state);
    }
    lastState = state;
    try {
      await delay(state === 'temporary-error' || state === 'report-pending' ? 3000 : 1100, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    if (path && !signal.aborted && ['temporary-error', 'report-pending', 'report-unavailable'].includes(state)) {
      const repaired = await readConfiguration(path, signal).catch(() => null);
      if (repaired && !sameConfiguration(config, repaired)) useConfiguration(repaired);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    await runSidecar(controller.signal);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
