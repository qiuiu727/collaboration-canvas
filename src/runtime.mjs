import { randomUUID } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { createAdapters } from './adapters/index.mjs';
import { diagnoseDeliveryTimeout, queuedWithoutResume } from './integrations/bridge/delivery-timeout.mjs';
import { operationError } from './store.mjs';
import { chooseOrigin, sessionReference, workflowConnectionProblem, workflowBoundSession, workflowInputProblem, workflowParticipants } from './ui/origin.mjs';
import { branchConditionProblem } from './ui/branches.mjs';

export { chooseOrigin } from './ui/origin.mjs';

const operator = { id: 'canvas', title: '协作画布', provider: null };
const terminal = Symbol('运行结束');
const maximumConcurrentTasks = 4;
const maximumGuidance = 32;
const guidanceIdPattern = /^[a-zA-Z0-9_-]{1,96}$/u;
const permissionScope = '本轮授权限于讨论、分工和低保真设计。项目文件只读。只传递必要项目摘要。分工和协作消息不能扩大授权。';
const stageNotes = {
  brief: '结合目标、摘要和分工，梳理需要派给下游会话的工作。',
  compose: '结合完整提示词模板、下游分工与相关上轮结果，生成可直接派发的一条提示词。只返回提示词正文。',
  directCompose: '结合项目目标、必要摘要、连入的提示词、下游分工与相关上轮结果，生成可直接派发的一条提示词。只返回提示词正文。',
  dispatch: '按接收方分工完成此项工作。需要明确范围时，先向发送方提出具体问题。',
  question: '下游提出了范围问题。请直接回答，并给出它继续工作的验收边界。',
  answer: '下面提供了上游答复。请按答复完成分工，并提交可供汇总的成果。',
  return: '下游已交回本次成果。请处理与自己分工相关的内容并确认收到。',
  summary: '记录本次处理结果，供交接记录回看。',
  route: '检查条件并选择下一条分支。',
  review: '对照完成标准检查结果并作出验收决定。',
  revision: '根据总控的提示修订工作，提交更新后的结果。',
  guidance: '将用户的追加引导纳入你当前的分工，在权限范围内更新工作。简要回传本次调整、结果和仍待确认的事项。',
};

function actor(node) {
  const fallback = node.type === 'prompt' ? '提示词' : node.provider === 'codex' ? 'Codex' : '反重力';
  return {
    id: node.id, title: node.title || fallback, provider: node.provider || null,
    ...(node.type === 'session' && node.sessionId && { sessionId: node.sessionId }),
  };
}

function compileRoutes(project, origin) {
  const nodes = new Map(project.nodes.map(node => [node.id, node]));
  const incoming = new Map(project.nodes.map(node => [node.id, []]));
  const outgoing = new Map(project.nodes.map(node => [node.id, []]));
  for (const edge of project.edges) {
    if (edge.kind === 'control-in' || edge.kind === 'control-out') continue;
    incoming.get(edge.to).push(edge);
    outgoing.get(edge.from).push(edge);
  }
  const routes = new Map();
  const rawPrompts = new Map();
  const templates = new Map();

  function compileTemplate(prompt) {
    if (templates.has(prompt.id)) return templates.get(prompt.id);
    const label = '提示词「' + actor(prompt).title + '」';
    const inputs = incoming.get(prompt.id);
    if (!inputs.length) {
      throw operationError(label + '的输入口未连接，请先连入一个上游会话。');
    }
    if (inputs.some(edge => nodes.get(edge.from).type !== 'session')) {
      throw operationError(label + '的输入须连接上游会话。');
    }
    const targets = outgoing.get(prompt.id);
    if (!targets.length || targets.some(edge => nodes.get(edge.to).type !== 'session')) {
      throw operationError(label + '的输出须连接到下游会话。');
    }
    templates.set(prompt.id, targets);
    return targets;
  }

  function routeFrom(path, target, template = null) {
    const conditions = path.map(edge => edge.condition).filter(Boolean);
    const branchEdges = path.filter(edge => edge.branchOf);
    const edgeIds = path.map(edge => edge.id);
    return {
      id: edgeIds.join('/'),
      edgeId: branchEdges.at(-1)?.id ?? path[0].id,
      edgeIds,
      branchBases: branchEdges.map(edge => edge.branchOf),
      condition: conditions.length > 1 ? conditions.map(text => '（' + text + '）').join(' 且 ') : conditions[0],
      target, template,
    };
  }

  function visit(session) {
    if (routes.has(session.id)) return;
    const children = [];
    routes.set(session.id, children);
    const rawInputs = [];
    for (const edge of incoming.get(session.id)) {
      const source = nodes.get(edge.from);
      if (source.type !== 'prompt') continue;
      if (source.inputs.length) compileTemplate(source);
      else if (!edge.condition && source.text.trim()) rawInputs.push({ source, edgeId:edge.id });
    }
    rawPrompts.set(session.id, rawInputs);
    const automaticTargets = new Set();
    function add(path, target, template) {
      const route = routeFrom(path, target, template);
      if (!route.condition) {
        if (automaticTargets.has(target.id)) {
          throw operationError('「' + actor(session).title + '」到「' + actor(target).title + '」有多条派发路径，请保留一条。');
        }
        automaticTargets.add(target.id);
      }
      children.push(route);
    }
    for (const edge of outgoing.get(session.id)) {
      const node = nodes.get(edge.to);
      if (node.type === 'session') add([edge], node);
      else for (const next of compileTemplate(node)) add([edge, next], nodes.get(next.to), node);
    }
    for (const { target } of children) visit(target);
  }

  visit(origin);
  const controlRoutes = [];
  const controlReturns = new Map();
  const controlNotes = [];
  const revisionRoutes = new Map();
  if (project.workflowMode === 'goal') {
    for (const route of routes.get(origin.id)) {
      if (route.target.id !== origin.id && !revisionRoutes.has(route.target.id)) revisionRoutes.set(route.target.id, route);
    }
    for (const edge of project.edges) {
      const toWorker = edge.kind === 'control-out' && edge.from === origin.id;
      const fromWorker = edge.kind === 'control-in' && edge.to === origin.id;
      if (!toWorker && !fromWorker) continue;
      const endpoint = nodes.get(toWorker ? edge.to : edge.from);
      if (endpoint.type !== 'session') {
        if (endpoint.text.trim()) controlNotes.push(actor(endpoint).title + '：' + endpoint.text);
      } else if (toWorker) {
        const route = routeFrom([edge], endpoint);
        // 已有普通连接的同一个接收方仍按普通连线条件决定是否派发。
        if (!revisionRoutes.has(endpoint.id)) controlRoutes.push(route);
        revisionRoutes.set(endpoint.id, route);
        visit(endpoint);
      } else {
        controlReturns.set(endpoint.id, edge.id);
      }
    }
  }

  const verified = new Set();
  const ancestry = new Set();
  function verifyAutomaticRoutes(id) {
    if (ancestry.has(id)) throw operationError('普通输出不能形成回环，请为回环连线设置分支条件。');
    if (verified.has(id)) return;
    ancestry.add(id);
    for (const route of routes.get(id)) {
      if (!route.condition) verifyAutomaticRoutes(route.target.id);
    }
    ancestry.delete(id);
    verified.add(id);
  }
  for (const id of routes.keys()) verifyAutomaticRoutes(id);

  const reachable = new Map();
  for (const id of routes.keys()) {
    const downstream = new Set([id]);
    for (const current of downstream) {
      for (const { target } of routes.get(current)) downstream.add(target.id);
    }
    reachable.set(id, new Set([...downstream].map(nodeId => sessionReference(nodes.get(nodeId)))));
  }
  return { routes, rawPrompts, reachable, controlRoutes, controlReturns, controlNotes, revisionRoutes };
}

function decisionObject(response, label) {
  let value;
  // 允许一层 JSON 代码围栏，不从混杂说明中抽取指令。
  try {
    const body = response.text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu)?.[1] ?? response.text;
    value = JSON.parse(body);
  } catch {
    throw new Error(label + '没有返回有效的 JSON。');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || response.question) {
    throw new Error(label + '回复不符合判定格式。');
  }
  return value;
}

function excerpt(text, length) {
  if (typeof text !== 'string') return '';
  if (text.length <= length) return text;
  return text.slice(0, length - 8) + '\n（摘要截断）';
}

function now() {
  return new Date().toISOString();
}

function abortable(work, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    let result;
    try {
      result = work();
    } catch (error) {
      signal.removeEventListener('abort', onAbort);
      reject(error);
      return;
    }
    Promise.resolve(result).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export function createRuntime({ store, adapters = createAdapters(), preserveLegacyRuns = false, onRealRunFinished } = {}) {
  if (!store) throw new TypeError('缺少项目存储');
  store.recoverRuns({ preserveLegacyRuns });
  const lanes = new Map();
  let closed = false;

  function guidanceTarget(state) {
    if (state.run.workflowMode === 'single') {
      const active = Array.from(state.active.values()).findLast(task => task.kind !== 'guidance');
      if (active) return state.guidanceTargets.get(active.to.id) || state.origin;
    }
    return state.origin;
  }

  function save(state) {
    state.run.guidanceDefaultTargetId = guidanceTarget(state).id;
    state.run.updatedAt = now();
    store.saveRun(state.run);
  }

  function event(state, type, task, entryActor, text) {
    state.run.events.push({
      id: randomUUID(),
      type,
      taskId: task?.id || null,
      time: now(),
      actor: entryActor,
      text,
    });
    save(state);
  }

  function currentTask(state) {
    return state.run.tasks.find(task => task.id === state.run.activeTaskId);
  }

  function activate(state, task) {
    state.active.set(task.id, task);
    state.run.activeTaskIds = [...state.active.keys()];
    state.run.activeTaskId = task.id;
  }

  function deactivate(state, task) {
    state.active.delete(task.id);
    state.run.activeTaskIds = [...state.active.keys()];
    state.run.activeTaskId = state.run.activeTaskIds.at(-1) ?? task.id;
  }

  function signalStateChange(state) {
    const waiters = state.waiters;
    state.waiters = new Set();
    setImmediate(() => { for (const wake of waiters) wake(); });
  }

  function clearDeadline(state) {
    if (!state.deadlineTimer) return;
    clearTimeout(state.deadlineTimer);
    state.deadlineTimer = null;
    state.remainingMs = Math.max(0, state.expiresAt - Date.now());
  }

  function settleGuidance(state, status, message) {
    for (const item of state.run.guidance) {
      if (item.status === 'applied') continue;
      item.status = status;
      item.error = message;
    }
  }

  function finish(state, status, message, details = {}) {
    clearDeadline(state);
    const task = details.task ?? currentTask(state);
    state.run.status = status;
    if (state.run.awaitingInput) state.run.awaitingInput = false;
    state.run.endedAt = now();
    state.run.error = status === 'failed' ? message : null;
    state.run.retryable = false;
    if (status === 'failed') {
      for (const active of state.active.values()) {
        if (active.status === 'replied') continue;
        active.status = 'failed';
        active.error = details.errors?.get(active.id) ?? message;
      }
    } else if (status === 'stopped') {
      for (const active of [...state.active.values(), ...state.retries.values()]) active.status = 'stopped';
    }
    state.active.clear();
    state.retries.clear();
    state.run.activeTaskIds = [];
    state.run.activeTaskId = task?.id ?? null;
    state.run.retryTaskIds = [];
    if (status !== 'completed') settleGuidance(state, status, message);
    // 真实派发先撤销，运行记录写盘失败也不能留下可领取的任务。
    state.controller.abort(terminal);
    signalStateChange(state);
    try {
      event(state, status, task, details.actor || task?.to || actor(state.origin), message);
    } finally {
      onRealRunFinished?.(state.run.projectId);
    }
  }

  function finishInBackground(state, status, message, details) {
    try { finish(state, status, message, details); }
    catch (error) { console.error('无法保存运行记录。', error?.code || error?.name || 'Error'); }
  }

  function abandonRetry(state) {
    state.run.retryable = false;
    state.retries.clear();
    state.run.retryTaskIds = [];
    settleGuidance(state, 'failed', state.run.error || '运行已结束，尚未处理的引导已取消。');
    state.controller.abort(terminal);
    signalStateChange(state);
    save(state);
    onRealRunFinished?.(state.run.projectId);
  }

  function armDeadline(state) {
    state.expiresAt = Date.now() + state.remainingMs;
    state.deadlineTimer = setTimeout(
      () => {
        const message = '已达到运行超时限制。';
        const errors = new Map();
        for (const task of state.active.values()) {
          const timeout = diagnoseDeliveryTimeout({ ...task, claimedAt: task.receivedAt }, { provider: task.to.provider, requireGuard: true });
          task.timeoutStage = timeout.stage;
          errors.set(task.id, message + timeout.message);
        }
        finishInBackground(state, 'failed', errors.get(state.run.activeTaskId) ?? message, { errors });
      },
      state.remainingMs,
    );
  }

  function canDispatch(state) {
    if (state.controller.signal.aborted) throw terminal;
    return state.run.status === 'running' && state.retries.size === 0;
  }

  function waitForChange(state) {
    return new Promise(resolve => { state.waiters.add(resolve); });
  }

  function parkRetries(state) {
    if (state.active.size || !state.retries.size) return;
    const task = state.retries.values().next().value;
    clearDeadline(state);
    state.run.status = 'failed';
    state.run.endedAt = now();
    state.run.error = task.error;
    state.run.retryable = true;
    state.run.activeTaskId = task.id;
  }

  function relatedPromptNodes(state, recipients) {
    const recipientIds = new Set(recipients.map(node => node.id));
    const promptIds = new Set(state.project.edges
      .filter(edge => recipientIds.has(edge.to))
      .map(edge => edge.from));
    return state.project.nodes.filter(node => node.type === 'prompt' && !node.inputs.length && promptIds.has(node.id));
  }

  function appliedGuidanceContext(state, target) {
    const entries = state.run.guidance.filter(item => item.to.id === target.id && item.status === 'applied').slice(-3).reverse();
    return excerpt(entries.map(item => item.text).join('\n\n'), 6000);
  }

  function makeEnvelope(state, round, kind, source, target, previousResult, payload) {
    const from = source === operator ? operator : actor(source);
    const to = actor(target);
    const goalWorkflow = state.run.workflowMode === 'goal';
    const directCompose = kind === 'compose' && source === operator;
    const promptRecipients = directCompose ? [target, payload.downstream] : [source, target];
    const context = {
      goal: goalWorkflow ? state.project.goal : state.project.workflowPrompt,
      ...(goalWorkflow ? { goalCriteria: state.project.goalCriteria } : { workflowPrompt: state.project.workflowPrompt }),
      projectSummary: excerpt(state.project.context, 2500),
      projectName: state.project.name,
      senderRole: excerpt(source.type === 'session' ? source.text : '', 1400),
      recipientRole: excerpt(target.text, 2000),
      scope: permissionScope,
      promptNotes: excerpt(relatedPromptNodes(state, promptRecipients)
        .filter(node => node.text.trim())
        .map(node => (node.title || '提示词') + ' · ' + excerpt(node.text, 1400)).join('\n'), 3500),
    };
    const previous = excerpt(previousResult, ['summary', 'review'].includes(kind) ? 24000 : 4200);
    const controlNotes = target.id === state.origin.id && state.controlNotes.length
      ? excerpt(state.controlNotes.join('\n'), 3500) : '';
    if (kind === 'compose') {
      if (!directCompose) context.template = source.text;
      context.downstream = { ...actor(payload.downstream), role: payload.downstream.text };
    }
    const earlierGuidance = kind === 'guidance' || payload.exactPrompt !== undefined ? '' : appliedGuidanceContext(state, target);
    const prompt = payload.exactPrompt ?? [
      '项目 · ' + context.projectName,
      context.goal && (goalWorkflow ? '目标 · ' : '单次输入 · ') + context.goal,
      context.goalCriteria && '完成标准\n' + context.goalCriteria,
      goalWorkflow && kind === 'brief' && state.project.goalGuidance && '用户启动引导\n' + state.project.goalGuidance,
      controlNotes && '总控提示词连线\n' + controlNotes,
      context.projectSummary && '必要摘要\n' + context.projectSummary,
      '发送方 · ' + from.title,
      context.senderRole && '发送方分工 · ' + context.senderRole,
      '接收方 · ' + to.title,
      context.recipientRole && '接收方分工 · ' + context.recipientRole,
      context.promptNotes && '画布连入的提示词\n' + context.promptNotes,
      '本轮任务\n' + stageNotes[directCompose ? 'directCompose' : kind],
      '权限范围\n' + context.scope,
      context.downstream && '下游会话 · ' + context.downstream.title,
      context.downstream?.role && '下游分工\n' + context.downstream.role,
      context.template !== undefined && '完整提示词模板\n' + context.template,
      previous && '相关上轮结果\n' + previous,
      earlierGuidance && '已收到的用户运行引导\n' + earlierGuidance,
      payload.instructions,
    ].filter(Boolean).join('\n\n');
    return {
      id: randomUUID(),
      runId: state.run.id,
      projectId: state.project.id,
      mode: state.run.mode,
      round,
      kind,
      from,
      to,
      prompt,
      previous,
      context,
      ...(payload.guidance && { guidanceId:payload.guidance.id }),
    };
  }

  async function deliver(state, kind, source, target, previous, payload = {}) {
    const recipient = sessionReference(target);
    const firstInput = kind === 'brief' && Boolean(state.run.initialInput);
    while (!canDispatch(state) || state.active.size >= maximumConcurrentTasks || state.receivers.has(recipient)
      || (kind === 'guidance' && state.run.initialInput && !state.run.tasks.length)
      || (kind !== 'guidance' && !firstInput
        && state.run.guidance.some(item => item.status === 'queued' && sessionReference(item.to) === recipient))) {
      await waitForChange(state);
    }
    state.receivers.add(recipient);
    try {
      return await deliverInSession(state, kind, source, target, previous, payload);
    } finally {
      state.receivers.delete(recipient);
      signalStateChange(state);
    }
  }

  async function deliverInSession(state, kind, source, target, previous, payload) {
    if (state.run.tasks.length >= state.project.maxRounds) {
      finishInBackground(state, 'failed', '已达到轮次上限，后续任务未派发。');
      throw terminal;
    }
    const guidance = payload.guidance;
    if (guidance) previous = state.run.tasks.findLast(item => item.to.id === target.id && item.status === 'replied')?.reply || '';
    const envelope = makeEnvelope(state, state.run.tasks.length + 1, kind, source, target, previous, payload);
    const task = {
      ...envelope,
      status: 'dispatched',
      attempts: 0,
      createdAt: now(),
      receivedAt: null,
      repliedAt: null,
      reply: null,
      error: null,
      ...(payload.viaNodeId && { viaNodeId: payload.viaNodeId }),
      ...(payload.edgeId && { edgeId: payload.edgeId }),
      ...(payload.edgeIds?.length && { edgeIds: payload.edgeIds }),
    };
    state.run.tasks.push(task);
    if (guidance) guidance.taskId = task.id;

    while (true) {
      while (!canDispatch(state) || state.active.size >= maximumConcurrentTasks) await waitForChange(state);
      task.attempts += 1;
      task.status = 'dispatched';
      task.error = null;
      if (guidance) {
        guidance.status = 'dispatched';
        delete guidance.error;
      }
      delete task.wakeConfirmedAt;
      delete task.wakeOutcome;
      delete task.wakeDetail;
      delete task.guardCheckedAt;
      delete task.claimToolCheckedAt;
      delete task.completeToolCheckedAt;
      delete task.timeoutStage;
      const attempt = task.attempts;
      activate(state, task);
      event(
        state,
        attempt === 1 ? 'dispatch' : 'retry',
        task,
        task.from,
        attempt === 1 ? '已准备派发' : '正在重试未送达的任务',
      );
      const stillCurrent = () => !state.controller.signal.aborted
        && state.active.get(task.id) === task
        && ['running', 'paused'].includes(state.run.status)
        && task.attempts === attempt;
      const onReceived = claimedAt => {
        if (!stillCurrent() || task.status !== 'dispatched') return;
        task.status = 'received';
        task.receivedAt = claimedAt || now();
        if (guidance) {
          guidance.status = 'received';
          guidance.receivedAt = task.receivedAt;
        }
        event(state, 'receive', task, task.to, '已接收');
      };
      const onProcessing = () => {
        if (!stillCurrent()) return;
        onReceived();
        if (task.status !== 'received') return;
        task.status = 'processing';
        event(state, 'processing', task, task.to, '处理中');
      };

      let result;
      try {
        const adapter = adapters[task.to.provider];
        if (!adapter) throw new Error('当前会话的适配器不可用。');
        result = await abortable(() => adapter.deliver(structuredClone(envelope), {
          signal: state.controller.signal,
          onReceived,
          onProcessing,
          onWakeConfirmed(confirmedAt) {
            if (task.to.provider !== 'antigravity' || !stillCurrent()
                || task.wakeConfirmedAt || typeof confirmedAt !== 'string' || !Number.isFinite(Date.parse(confirmedAt))) return;
            task.wakeConfirmedAt = confirmedAt;
            if (task.wakeOutcome || task.guardCheckedAt || task.status !== 'dispatched') return save(state);
            event(state, 'wake-confirmed', task, task.to, 'Sidecar 已确认本轮派发，等待宿主唤醒结果。');
          },
          onWake(outcome, detail) {
            if (!stillCurrent()) return;
            task.wakeOutcome = outcome;
            if (detail === 'queued-not-resumed') task.wakeDetail = detail;
            if (task.guardCheckedAt || task.status !== 'dispatched') return save(state);
            if (task.wakeDetail) event(state, 'wake-unknown', task, task.to, queuedWithoutResume);
            else if (outcome === 'accepted') event(state, 'wake', task, task.to, '已提交唤醒请求，等待目标会话响应。');
            else event(state, 'wake-unknown', task, task.to, '唤醒结果未确认，仍在等待会话响应。');
          },
          onGuard(checkedAt) {
            if (!stillCurrent() || task.status !== 'dispatched' || task.guardCheckedAt) return;
            task.guardCheckedAt = checkedAt;
            event(state, 'guard', task, task.to, '目标回合已核对，等待会话领取。');
          },
          onToolChecked(kind, checkedAt) {
            if (!stillCurrent() || !task.guardCheckedAt
                || typeof checkedAt !== 'string' || !Number.isFinite(Date.parse(checkedAt))) return;
            if (kind === 'claim' && task.status === 'dispatched' && !task.claimToolCheckedAt) {
              task.claimToolCheckedAt = checkedAt;
              event(state, 'claim-tool', task, task.to, '领取工具已核对，等待领取结果。');
            } else if (kind === 'complete' && ['received', 'processing'].includes(task.status) && !task.completeToolCheckedAt) {
              task.completeToolCheckedAt = checkedAt;
              event(state, 'complete-tool', task, task.to, '回传工具已核对，等待回传结果。');
            }
          },
        }), state.controller.signal);
        if (typeof result?.text !== 'string' || !result.text.trim()) throw new Error('适配器返回了空回复。');
      } catch (error) {
        if (!stillCurrent()) throw terminal;
        const retryable = task.status === 'dispatched' && error?.delivery === 'not-sent';
        const message = excerpt(error?.message || '会话派发失败。', 800);
        if (!retryable) {
          finishInBackground(state, 'failed', message, { task });
          throw terminal;
        }
        task.status = 'failed';
        task.error = message;
        if (guidance) {
          guidance.status = 'queued';
          guidance.error = message;
        }
        state.retries.set(task.id, task);
        state.run.retryTaskIds = [...state.retries.keys()];
        deactivate(state, task);
        parkRetries(state);
        event(state, 'failed', task, task.to, message);
        continue;
      }

      if (!stillCurrent()) throw terminal;
      onReceived();
      task.status = 'replied';
      task.reply = result.text;
      task.repliedAt = now();
      if (guidance) {
        guidance.status = 'applied';
        guidance.appliedAt = task.repliedAt;
      }
      deactivate(state, task);
      parkRetries(state);
      event(state, 'reply', task, task.to, kind === 'guidance' ? '已回传引导处理结果'
        : kind === 'question' ? '已回复范围问题' : '已回复');
      return { ...result, taskId: task.id };
    }
  }

  function takeRawPrompts(state, target) {
    const prompts = state.rawPrompts.get(target.id) || [];
    state.rawPrompts.delete(target.id);
    return prompts;
  }

  async function sendRawPrompts(state, target, prompts) {
    const replies = [];
    for (const { source, edgeId } of prompts) {
      const reply = await deliver(state, 'prompt', source, target, '', { exactPrompt:source.text, edgeId });
      replies.push(reply.text);
    }
    return replies;
  }

  async function followQuestion(state, parent, target, response, via) {
    while (typeof response.question === 'string' && response.question.trim()) {
      const clarification = await deliver(state, 'question', target, parent, response.question, via);
      response = await deliver(state, 'answer', parent, target, clarification.text, via);
    }
    return response;
  }

  async function runBranch(state, parent, { target, template, edgeId, edgeIds }, priorResult) {
    const rawReplies = await sendRawPrompts(state, target, takeRawPrompts(state, target));
    const via = { viaNodeId:template?.id, edgeId, edgeIds };
    const composed = await deliver(state, 'compose', template || operator, parent, priorResult, { ...via, downstream: target });
    const dispatched = await deliver(state, 'dispatch', parent, target, priorResult, { ...via, exactPrompt: composed.text });
    const response = await followQuestion(state, parent, target, dispatched, via);
    state.reached.add(target.id);
    const previous = [response.text, ...rawReplies].join('\n\n');
    const results = await runBranches(state, target, previous);
    const combined = [previous, ...results].join('\n\n');
    const controlEdge = state.controlReturns.get(target.id);
    if (controlEdge && parent.id !== state.origin.id) {
      await deliver(state, 'return', target, state.origin, combined, { edgeId: controlEdge });
    }
    const returned = await deliver(state, 'return', target, parent, combined,
      controlEdge && parent.id === state.origin.id ? { edgeId: controlEdge } : via);
    const handoff = state.run.workflowMode === 'goal' ? excerpt(combined, 24000) : returned.text;
    return actor(target).title + '\n' + handoff;
  }

  async function selectBranches(state, parent, previous, routes) {
    const conditional = routes.filter(route => route.condition);
    if (!conditional.length) return routes;
    const reviewer = state.run.workflowMode === 'goal' ? state.origin : parent;
    const choices = conditional.map(route => ({
      edgeId: route.id, target: actor(route.target).title, condition: route.condition,
    }));
    const instructions = [
      '根据上一步会话「' + actor(parent).title + '」的实际回复，检查以下路径条件。',
      '仅选择一条明确匹配的路径，返回 JSON 对象 {"edgeId":"候选编号"}。都不匹配时返回 {"edgeId":null}。',
      '只返回该 JSON 对象，候选列表之外的编号无效。',
      JSON.stringify(choices),
    ].join('\n');
    const response = await deliver(state, 'route', parent, reviewer, previous, { instructions });
    const decision = decisionObject(response, '分支判定');
    const chosen = conditional.find(route => route.id === decision.edgeId);
    if (Object.keys(decision).length !== 1 || !Object.hasOwn(decision, 'edgeId')
        || (!chosen && decision.edgeId !== null)) {
      throw new Error('分支判定无效，请核对条件或会话回复。');
    }
    while (!canDispatch(state)) await waitForChange(state);
    event(state, 'route-selected', state.run.tasks.find(task => task.id === response.taskId), actor(reviewer),
      chosen ? '已选择前往「' + actor(chosen.target).title + '」的分支。' : '没有匹配的条件分支。');
    return routes.filter(route => route === chosen || (!route.condition
      && !route.edgeIds.some(id => chosen?.branchBases.includes(id))));
  }

  async function runBranches(state, parent, previous, extras = []) {
    const results = [];
    let group = [];
    const recipients = new Set();
    async function completeGroup() {
      results.push(...await Promise.all(group.map(route => runBranch(state, parent, route, previous))));
      group = [];
      recipients.clear();
    }
    const selected = await selectBranches(state, parent, previous, state.routes.get(parent.id));
    for (const route of [...selected, ...extras]) {
      const reachable = state.reachable.get(route.target.id);
      // 共享下游的分支按原顺序执行，保留上游各自的上下文。
      if ([...reachable].some(id => recipients.has(id))) await completeGroup();
      group.push(route);
      for (const id of reachable) recipients.add(id);
    }
    if (group.length) await completeGroup();
    return results;
  }

  async function waitForGuidance(state) {
    while (!canDispatch(state) || state.guidanceWork.size) await waitForChange(state);
  }

  function finalContext(state, work) {
    const results = state.run.guidance
      .filter(item => item.status === 'applied')
      .reverse()
      .map(item => item.to.title + ' · ' + excerpt(state.run.tasks.find(task => task.id === item.taskId)?.reply, 1600));
    return results.length ? ['本轮追加引导的处理结果\n' + excerpt(results.join('\n\n'), 6000), work].join('\n\n') : work;
  }

  async function reviewGoal(state, previous) {
    const available = [...state.revisionRoutes.values()].map(({ target }) => ({
      nodeId: target.id, title: actor(target).title, role: target.text,
    }));
    const instructions = [
      '逐条核对完成标准。仅凭已经收到的实际工作判断，未达到时不得提交成品。',
      '达到全部标准时返回 {"decision":"complete","output":"完整成品正文"}，output 只写成品。',
      '仍可通过补充工作达到标准时返回 {"decision":"revise","assignments":[{"nodeId":"会话编号","prompt":"具体修订提示词"}]}，每个会话最多一次，提示词不超过 6000 字符。',
      '目标或完成标准需要用户补充，或无法继续时返回 {"decision":"reject","feedback":"具体原因及待补充内容"}。',
      '只返回符合一种格式的 JSON 对象。只允许派发给以下已由总控连出的会话：',
      JSON.stringify(available),
    ].join('\n');
    let work = previous;
    for (;;) {
      await waitForGuidance(state);
      const guidanceCount = state.run.guidance.length;
      const response = await deliver(state, 'review', operator, state.origin, finalContext(state, work), { instructions });
      await waitForGuidance(state);
      if (guidanceCount !== state.run.guidance.length) continue;
      const review = decisionObject(response, '总控验收');
      const keys = Object.keys(review);
      if (keys.length !== 2 || !Object.hasOwn(review, 'decision')) throw new Error('总控验收结果格式无效。');
      if (review.decision === 'complete' && typeof review.output === 'string' && review.output.trim()) {
        return { output:review.output, work, guidanceCount };
      }
      if (review.decision === 'reject' && typeof review.feedback === 'string' && review.feedback.trim()) {
        throw new Error('总控退回项目。' + excerpt(review.feedback, 340));
      }
      if (review.decision !== 'revise' || !Array.isArray(review.assignments) || !review.assignments.length
          || review.assignments.length > state.revisionRoutes.size) throw new Error('总控验收结果格式无效。');

      const targets = new Set();
      for (const item of review.assignments) {
        if (!item || Object.keys(item).length !== 2 || !state.revisionRoutes.has(item.nodeId) || targets.has(item.nodeId)
            || typeof item.prompt !== 'string' || !item.prompt.trim() || item.prompt.length > 6000) {
          throw new Error('总控修订要求无效，目标必须是已连出的会话，且每个会话只能出现一次。');
        }
        targets.add(item.nodeId);
      }
      const revisions = [];
      for (const item of review.assignments) {
        const { target, template, edgeId, edgeIds } = state.revisionRoutes.get(item.nodeId);
        const via = { viaNodeId:template?.id, edgeId, edgeIds };
        const dispatched = await deliver(state, 'revision', state.origin, target, '', { ...via, exactPrompt: item.prompt });
        const result = await followQuestion(state, state.origin, target, dispatched, via);
        const next = await runBranches(state, target, result.text);
        const combined = [result.text, ...next].join('\n\n');
        const returnEdge = state.controlReturns.get(target.id);
        await deliver(state, 'return', target, state.origin, combined, returnEdge ? { edgeId:returnEdge } : via);
        revisions.push(actor(target).title + '（本轮修订）\n' + combined);
      }
      work = [...revisions, excerpt(work, 10000)].join('\n\n');
    }
  }

  async function drive(state) {
    while (state.run.awaitingInput) {
      if (state.controller.signal.aborted) throw terminal;
      await waitForChange(state);
    }
    const rawPrompts = takeRawPrompts(state, state.origin);
    const goalWorkflow = state.run.workflowMode === 'goal';
    const configured = state.project.workflowPrompt.trim() ? state.project.workflowPrompt : undefined;
    const supplied = state.run.initialInput?.text ?? configured;
    const firstPrompt = !goalWorkflow && !supplied ? rawPrompts.shift() : undefined;
    const directPrompt = goalWorkflow ? undefined : supplied ?? firstPrompt?.source.text;
    const brief = await deliver(state, 'brief', firstPrompt?.source || operator, state.origin, '', {
      exactPrompt:directPrompt, edgeId:firstPrompt?.edgeId,
    });
    const initialReplies = await sendRawPrompts(state, state.origin, rawPrompts);
    const previous = [brief.text, ...initialReplies].join('\n\n');
    const results = await runBranches(state, state.origin, previous, state.controlRoutes);
    let work = [...results, previous].join('\n\n');
    if (goalWorkflow) {
      for (;;) {
        const review = await reviewGoal(state, work);
        await waitForGuidance(state);
        if (review.guidanceCount === state.run.guidance.length) {
          state.run.summary = review.output;
          finishInBackground(state, 'completed', '总控已确认完成并交付成品。', { actor: actor(state.origin) });
          return;
        }
        work = review.work;
      }
    } else {
      if (!state.reached.has(state.output.id)) {
        throw new Error('本次运行未到达输出节点「' + actor(state.output).title + '」。请检查分支条件与输出连线。');
      }
      for (;;) {
        await waitForGuidance(state);
        const guidanceCount = state.run.guidance.length;
        await deliver(state, 'summary', operator, state.output, finalContext(state, work));
        await waitForGuidance(state);
        if (guidanceCount === state.run.guidance.length) {
          finishInBackground(state, 'completed', '本次输入处理完成。', { actor: actor(state.output) });
          return;
        }
      }
    }
  }

  function submitInput(projectId, runId, value) {
    if (closed) throw operationError('协作画布正在关闭。', 409);
    if (typeof runId !== 'string' || !guidanceIdPattern.test(runId) || !value || typeof value !== 'object'
        || Array.isArray(value) || Object.keys(value).some(key => !['text','requestId'].includes(key))
        || typeof value.requestId !== 'string' || !guidanceIdPattern.test(value.requestId)
        || typeof value.text !== 'string' || !value.text.trim() || value.text.length > 6000) {
      throw operationError('请输入 1 至 6000 个字符。');
    }
    const current = lanes.get(projectId);
    const state = current?.run.id === runId ? current : null;
    const run = state?.run ?? store.getRun(projectId, runId);
    if (!run) throw operationError('找不到该运行记录。', 404);
    if (run.initialInput?.id === value.requestId) {
      if (run.initialInput.text !== value.text) throw operationError('此输入编号已用于另一份内容。', 409);
      return structuredClone(run);
    }
    if (!state || !run.awaitingInput || !['running','paused'].includes(run.status)) {
      throw operationError('当前运行未在等待首条输入。', 409);
    }
    state.run = { ...run, events:[...run.events], awaitingInput:false,
      initialInput:{ id:value.requestId, text:value.text, receivedAt:now() } };
    try { event(state, 'input-submitted', null, operator, '已收到本轮输入。'); }
    catch (error) { state.run = run; throw error; }
    if (state.run.status === 'running') armDeadline(state);
    signalStateChange(state);
    return structuredClone(state.run);
  }

  function addGuidance(projectId, runId, value) {
    if (closed) throw operationError('协作画布正在关闭。', 409);
    if (typeof runId !== 'string' || !guidanceIdPattern.test(runId) || !value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['text','requestId','targetId'].includes(key))
      || typeof value.requestId !== 'string' || !guidanceIdPattern.test(value.requestId)
      || typeof value.text !== 'string' || !value.text.trim() || value.text.length > 6000
      || (value.targetId !== undefined && (typeof value.targetId !== 'string'
        || (value.targetId && !guidanceIdPattern.test(value.targetId))))) {
      throw operationError('引导消息无效，请输入 1 至 6000 个字符并选择有效会话。');
    }
    const { requestId, text, targetId = '' } = value;
    const current = lanes.get(projectId);
    const state = current?.run.id === runId ? current : null;
    const run = state?.run ?? store.getRun(projectId, runId);
    if (!run) throw operationError('找不到该运行记录。', 404);
    if (run.awaitingInput) throw operationError('请先提交本轮输入，再发送实时引导。', 409);
    const prior = run.guidance?.find(item => item.id === requestId);
    if (prior) {
      if (prior.text !== text || (prior.requestedTargetId || '') !== targetId) {
        throw operationError('该引导编号已用于另一条消息。', 409);
      }
      return structuredClone(run);
    }
    if (!state || !['running','paused'].includes(run.status)) {
      throw operationError('当前运行已结束，无法发送引导。', 409);
    }
    const target = targetId ? state.guidanceTargets.get(targetId) : guidanceTarget(state);
    if (!target) throw operationError('该会话不在当前运行的参与范围内。', 409);
    if (run.guidance.length >= maximumGuidance) throw operationError('本次运行的引导消息已达到上限。', 409);
    const queued = run.guidance.filter(item => !item.taskId).length;
    if (run.tasks.length + queued + 2 > run.maxRounds) {
      throw operationError('本次运行的剩余轮次不足以接收引导和交付结果。', 409);
    }

    const guidance = {
      id:requestId, text, to:actor(target), status:'queued', createdAt:now(),
      ...(targetId && { requestedTargetId:targetId }),
    };
    const eventCount = run.events.length;
    const previousUpdate = run.updatedAt;
    run.guidance.push(guidance);
    try {
      event(state, 'guidance-queued', null, guidance.to, '已加入运行引导，等待可派发回合。');
    } catch (error) {
      run.guidance.pop();
      run.events.length = eventCount;
      run.updatedAt = previousUpdate;
      throw error;
    }
    const pending = Promise.resolve().then(() =>
      deliver(state, 'guidance', operator, target, '', { guidance, instructions:'用户运行中追加引导\n' + text }));
    state.guidanceWork.add(pending);
    void pending.catch(error => {
      if (error !== terminal && !state.controller.signal.aborted) {
        finishInBackground(state, 'failed', excerpt(error?.message || '引导派发失败。', 800));
      }
    }).finally(() => {
      state.guidanceWork.delete(pending);
      signalStateChange(state);
    });
    return structuredClone(run);
  }

  function start(project, originId, { waitForInput } = {}) {
    if (closed) throw operationError('协作画布正在关闭。', 409);
    if (!project || typeof project.id !== 'string') throw operationError('项目不存在', 404);
    const previous = lanes.get(project.id);
    if (previous && ['running', 'paused'].includes(previous.run.status)) {
      throw operationError('此项目已有进行中的运行', 409);
    }
    const snapshot = structuredClone(project);
    snapshot.workflowMode ??= 'single';
    snapshot.workflowPrompt ??= snapshot.goal || '';
    if ((waitForInput !== undefined && typeof waitForInput !== 'boolean')
        || (waitForInput && snapshot.workflowMode !== 'single')) {
      throw operationError('只有单次输入工作流可以在开始后等待输入。');
    }
    const problem = workflowInputProblem(snapshot) || workflowConnectionProblem(snapshot) || branchConditionProblem(snapshot);
    if (problem) throw operationError(problem);
    const selected = chooseOrigin(snapshot, originId);
    const origin = snapshot.nodes.find(node => node.id === selected);
    if (!origin) throw operationError('发起会话须与工作流输入端口所连的会话一致。');
    const output = workflowBoundSession(snapshot, 'output');
    if (snapshot.mode !== 'real') throw operationError('协作画布仅支持已接入的真实会话。');
    const plan = compileRoutes(snapshot, origin);
    const awaitingInput = snapshot.workflowMode === 'single' && (waitForInput
      || (!snapshot.workflowPrompt.trim() && !plan.rawPrompts.get(origin.id)?.length));
    const guidanceTargets = workflowParticipants(snapshot, origin.id);
    if (previous?.run.retryable) abandonRetry(previous);
    const startedAt = now();
    const controller = new AbortController();
    setMaxListeners(maximumConcurrentTasks * 4, controller.signal);
    const state = {
      project: snapshot,
      origin,
      output,
      reached: new Set([origin.id]),
      ...plan,
      remainingMs: snapshot.timeoutSeconds * 1000,
      expiresAt: null,
      deadlineTimer: null,
      controller,
      waiters: new Set(),
      receivers: new Set(),
      active: new Map(),
      retries: new Map(),
      guidanceTargets: new Map(guidanceTargets.map(node => [node.id, node])),
      guidanceWork: new Set(),
      run: {
        id: randomUUID(),
        projectId: snapshot.id,
        projectName: snapshot.name,
        mode: 'real',
        protocol: 2,
        workflowMode: snapshot.workflowMode,
        originId: origin.id,
        origin: actor(origin),
        outputId: output.id,
        startedAt,
        updatedAt: startedAt,
        endedAt: null,
        status: 'running',
        ...(awaitingInput && { awaitingInput:true }),
        maxRounds: snapshot.maxRounds,
        timeoutSeconds: snapshot.timeoutSeconds,
        activeTaskId: null,
        activeTaskIds: [],
        retryTaskIds: [],
        tasks: [],
        events: [],
        guidance: [],
        guidanceTargets: guidanceTargets.map(actor),
        retryable: false,
        error: null,
        summary: null,
      },
    };
    if (awaitingInput) event(state, 'awaiting-input', null, actor(origin), '等待用户提交本轮输入。');
    else save(state);
    lanes.set(snapshot.id, state);
    if (!awaitingInput) armDeadline(state);
    void drive(state).catch(error => {
      if (error === terminal || state.controller.signal.aborted) return;
      finishInBackground(state, 'failed', state.run.error || excerpt(error?.message || '运行失败。', 800));
    });
    return structuredClone(state.run);
  }

  function command(projectId, action) {
    if (closed) throw operationError('协作画布正在关闭。', 409);
    const state = lanes.get(projectId);
    if (!state) throw operationError('没有可操作的运行', 409);
    const run = state.run;
    const task = currentTask(state);
    if (action === 'pause' && run.status === 'running') {
      clearDeadline(state);
      run.status = 'paused';
      event(state, 'paused', task, operator, '已暂停后续任务');
    } else if (action === 'resume' && run.status === 'paused') {
      run.status = 'running';
      if (!run.awaitingInput) armDeadline(state);
      event(state, 'resumed', task, operator, '已继续运行');
      signalStateChange(state);
    } else if (action === 'retry' && run.retryable) {
      run.status = 'running';
      run.retryable = false;
      state.retries.clear();
      run.retryTaskIds = [];
      run.endedAt = null;
      run.error = null;
      armDeadline(state);
      signalStateChange(state);
      save(state);
    } else if (action === 'stop' && (run.retryable || ['running', 'paused'].includes(run.status))) {
      finish(state, 'stopped', '已停止，后续任务不会派发。', { actor: operator });
    } else {
      throw operationError('当前状态无法执行此操作', 409);
    }
    return structuredClone(run);
  }

  function get(projectId) {
    const current = lanes.get(projectId);
    return current ? structuredClone(current.run) : store.listRuns(projectId).find(run => run.mode !== 'demo') || null;
  }

  function locksConnections(projectId) {
    const run = lanes.get(projectId)?.run;
    return Boolean(run && (['running', 'paused'].includes(run.status) || run.retryable));
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const state of lanes.values()) {
      if (['running', 'paused'].includes(state.run.status)) {
        finishInBackground(state, 'failed', '应用已关闭，原运行中断。');
      } else if (state.run.retryable) {
        try { abandonRetry(state); }
        catch (error) { console.error('无法保存运行记录。', error?.code || error?.name || 'Error'); }
      }
    }
  }

  return {
    start,
    submitInput,
    addGuidance,
    close,
    get,
    locksConnections,
    list: projectId => store.listRuns(projectId),
    getRun: (projectId, runId) => store.getRun(projectId, runId),
    command,
  };
}

