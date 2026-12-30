import { createCanvas } from './canvas.js';
import { createActivityRail } from './activity.js';
import { chooseOrigin, workflowConnectionProblem, workflowConnectionsFor, workflowInputProblem, workflowParticipants } from './origin.mjs';
import { branchConditionProblem, missingBranchCondition } from './branches.mjs';

const titlebarOverlay = navigator.windowControlsOverlay;
if (titlebarOverlay) {
  const syncTitlebar = () => {
    document.documentElement.toggleAttribute('data-titlebar-overlay', titlebarOverlay.visible);
  };
  titlebarOverlay.addEventListener('geometrychange', syncTitlebar);
  syncTitlebar();
}

const byId = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[char]);
const icon = id => '<svg aria-hidden="true"><use href="#i-' + id + '"></use></svg>';
const providerNames = { codex: 'Codex', antigravity: '反重力' };
const statusText = { running:'运行中', paused:'已暂停', stopped:'已停止', failed:'失败', completed:'已完成', interrupted:'已中断' };
const sidecarConfirmedLabel = 'Sidecar 已确认派发';
const sidecarWaitingDetail = 'Sidecar 已确认本轮派发，等待宿主唤醒结果。';
const claimToolWaiting = '领取工具已核对，等待领取结果';
const completeToolWaiting = '回传工具已核对，等待回传结果';
function waitingCaption({ guardCheckedAt, wakeOutcome, wakeDetail, wakeConfirmedAt, claimToolCheckedAt } = {}) {
  if (claimToolCheckedAt) return claimToolWaiting;
  if (guardCheckedAt) return '目标回合已核对，等待领取';
  if (wakeDetail === 'queued-not-resumed') return '已入队，待恢复';
  if (wakeOutcome === 'accepted') return '已提交唤醒请求';
  if (wakeOutcome === 'uncertain') return '唤醒结果未确认';
  if (wakeConfirmedAt) return sidecarConfirmedLabel;
  return '等待领取';
}

function timeoutGuidance(stage, provider, probe = false) {
  const hook = provider === 'codex' ? '在 Codex 信任该配对包的钩子' : '在目标项目启用反重力配对包的钩子';
  const guidance = {
    wake: provider === 'antigravity' ? '检查目标会话和该项目的 Sidecar 是否在线。' : '检查 Codex 是否正在运行、配对是否仍指向目标会话。',
    command: '查看该项目的 Sidecar 日志，检查 agentapi 进程是否卡住或报错。',
    guard: '在已配对的目标会话中核对插件已加载，并' + hook + '。',
    claim: '检查该回合是否可调用画布的领取工具，以及宿主工具检查是否已启用。',
    reply: '检查已领取任务的目标回合是否调用画布回传工具提交结果。',
  }[stage];
  return typeof guidance === 'string' ? guidance + (probe ? ' 再发送测试消息。' : ' 在接入状态发送测试消息，确认链路后再开始协作。') : '';
}
const time = new Intl.DateTimeFormat('zh-CN',{ timeZone:'Asia/Shanghai', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false });
const dateTime = new Intl.DateTimeFormat('zh-CN',{ timeZone:'Asia/Shanghai', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false });
const fmt = (value, formatter = time) => value ? formatter.format(new Date(value)) : '';
const dialog = byId('modal');
const activity = createActivityRail(byId('activity-rail'), {
  onSelectRun: selectRun,
  onRetry: () => command('retry'),
  onNotify: toast,
});
const pendingSaves = new Map();
const directoryRequests = new Set();
const liveInputDrafts = new Map();
const liveInputTargets = new Map();
const pendingLiveInputs = new Set();
const liveInputErrors = new Map();
const route = projectId => '/api/projects/' + encodeURIComponent(projectId);
const fileRoute = (projectId, source) => route(projectId) + '/files/' + source;
let projectList = [];
let project = null;
let goalDraft = null;
let workflowDraft = null;
let finishedOutput = '';
let originId = '';
let latestRun = null;
let records = [];
let recordsRequest = null;
let historicalRun = null;
let historyRequest = null;
let timer, polling = false, toastTimer;
let busy = false;
let viewVersion = 0;
let projectRequest = 0;
let deletingProjectId = null;
let deletingSessionId = null;
let runRevision = 0;
let bridgeState = { available: null, connections: [], invitations: [] };
let bridgeRevision = 0;
let bridgePolling = false;
const dismissingStartRequests = new Set();
const startingProbes = new Map();
const pairingActions = new Map();
const pairingPromptWrites = new Map();
const rosterActions = new Set();
const collapsedConnectionCards = new Set();
const rosterMenu = document.createElement('div');
let pairingFeedback = null;
let connectionPanel = null;
let googleStatus = null;
let googlePanel = null;
let googleRevision = 0;
let googlePollTimer;
let syncPanel = null;

function toast(message) {
  const element = byId('toast');
  element.textContent = message;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { element.hidden = true; }, 4200);
}

function errorToast(error) {
  toast(error instanceof Error ? error.message : String(error));
}

async function api(path, method = 'GET', data, signal) {
  const response = await fetch(path,{
    method, signal,
    headers:{ 'X-Canvas-Client':'1', ...(data === undefined ? {} : {'Content-Type':'application/json'}) },
    body:data === undefined ? undefined : JSON.stringify(data),
  });
  let value;
  try { value = await response.json(); }
  catch { throw new Error('无法读取本机服务的响应。'); }
  if (!response.ok) throw Object.assign(new Error(value.error || '本机服务暂时不可用。'), { status: response.status });
  return value;
}

function getStored(key) {
  try { return localStorage.getItem('canvas:' + key); } catch { return null; }
}

function setStored(key, value) {
  try { localStorage.setItem('canvas:' + key, value); } catch { /* 应用窗口不可写时仍可编辑画布 */ }
}

const canvas = createCanvas(byId('canvas-host'), {
  onChange(next) { save(next); },
  onSelect(id) {
    if (latestRun) {
      if (byId('layout').classList.contains('right-closed')) toggleRail('right');
      if (historicalRun) {
        historyRequest = null;
        historicalRun = null;
        renderActivity();
      }
    }
    activity.focusSession(id);
  },
  onEditGoal: focusWorkflowGoal,
  onEditWorkflowPrompt: focusGoalInput,
  onViewWorkflowOutput: focusWorkflowOutput,
  onRenameSession: renameCanvasSession,
  resolveSession: rosterNode,
  resolveSessionNumber: sessionNumber,
  notify:toast,
});

function saveStatus(text, warning = false) {
  const element = byId('save-status');
  element.textContent = text;
  element.classList.toggle('unsaved', warning);
  byId('retry-save').hidden = !warning || !project;
}

const projectSaveFailure = '当前画布保存失败。请重试保存后再切换项目。';

function requireSavedCanvas() {
  if (project && byId('save-status').classList.contains('unsaved')) throw new Error(projectSaveFailure);
}

function save(next, redraw = false) {
  if (!project || next.id !== project.id) return Promise.resolve(false);
  project = next;
  renderProject(redraw);
  saveStatus('正在保存…');
  const id = next.id;
  const prior = pendingSaves.get(id);
  const snapshot = structuredClone(next);
  const importingPrompt = pairingPromptWrites.get(id);
  let operation;
  operation = (prior || Promise.resolve()).then(async () => {
    try {
      if (importingPrompt) {
        const { promptNode } = await importingPrompt.catch(() => ({}));
        if (promptNode && !snapshot.nodes.some(node => node.id === promptNode.id)) snapshot.nodes.push(promptNode);
      }
      const saved = await api(route(id), 'PUT', snapshot);
      const index = projectList.findIndex(item => item.id === id);
      if (index >= 0) projectList[index] = saved;
      if (project?.id === id && pendingSaves.get(id) === operation) {
        project = saved;
        saveStatus('已保存到本机');
      }
      return true;
    } catch (error) {
      if (project?.id === id && pendingSaves.get(id) === operation) {
        saveStatus('保存失败', true);
        errorToast(error);
      }
      return false;
    } finally {
      if (pendingSaves.get(id) === operation) pendingSaves.delete(id);
    }
  });
  pendingSaves.set(id, operation);
  return operation;
}

function renderProject(redraw) {
  const current = byId('project-select');
  const options = projectList.map(item => '<option value="' + esc(item.id) + '">' + esc(item.id === project?.id ? project.name : item.name) + '</option>').join('')
    || '<option value="">暂无项目</option>';
  if (current.dataset.html !== options) {
    current.innerHTML = options;
    current.dataset.html = options;
  }
  current.value = project?.id || '';
  current.disabled = !projectList.length;
  byId('project-resources').hidden = !project;
  byId('workflow-input-panel').hidden = !project;
  byId('workspace-empty').hidden = Boolean(project);
  byId('canvas-host').hidden = !project;
  const heading = byId('canvas-project-name');
  heading.textContent = project?.name || '';
  heading.title = project?.name || '';
  const directory = project?.directory || '';
  const folder = byId('project-directory');
  folder.hidden = !project;
  folder.title = directory || '在 Windows 中选择项目文件夹';
  bridgeText(folder.querySelector('span'),directory ? '更换项目文件夹' : '添加项目文件夹');
  byId('local-label').textContent = directory ? directory.split(/[\\/]/).filter(Boolean).at(-1) : '选择项目目录';
  byId('local-btn').title = directory || '选择项目目录';
  renderGoogleSidebar();
  if (redraw) canvas.render(project);
  renderControls();
}

function focusGoalInput() {
  if (!project) return;
  if (byId('layout').classList.contains('left-closed')) toggleRail('left');
  byId('goal-input').focus();
}

function isGoalWorkflow(item = project) {
  return item?.workflowMode === 'goal';
}

function currentInput(item = project) {
  if (isGoalWorkflow(item)) return item.goalGuidance || '';
  return typeof item?.workflowPrompt === 'string' ? item.workflowPrompt : item?.goal || '';
}

function startupInputField(item = project) {
  return isGoalWorkflow(item) ? 'goalGuidance' : 'workflowPrompt';
}

function plannedWorkflow() {
  if (!project) return null;
  return {
    ...project,
    ...(workflowDraft?.id === project.id ? workflowDraft.fields : {}),
    [startupInputField()]: goalDraft?.id === project.id ? goalDraft.text : currentInput(),
  };
}

function focusWorkflowGoal() {
  if (isGoalWorkflow()) byId('workflow-objective').focus();
  else focusGoalInput();
}

function focusWorkflowOutput() {
  if (!project) return;
  if (byId('layout').classList.contains('right-closed')) toggleRail('right');
  if (isGoalWorkflow()) {
    byId('finished-output').focus();
    return;
  }
  const outputId = workflowConnectionsFor(project).output?.nodeId;
  const output = outputId && latestRun?.status === 'completed' && latestRun.workflowMode !== 'goal' && latestRun.outputId === outputId
    ? latestRun.tasks.findLast(task => task.kind === 'summary' && task.status === 'replied') : null;
  if (output) activity.focusTask(output.id);
  else toast('单次工作流完成后可查看输出。');
}

function liveInputRun() {
  return ['running','paused'].includes(latestRun?.status) ? latestRun : null;
}

function liveInputKey(initial = false) {
  return (initial ? 'initial-input-draft:' : 'guidance-draft:') + project.id + ':' + project.workflowMode;
}

function getLiveInputDraft(key) {
  if (!liveInputDrafts.has(key)) {
    const saved = getStored(key);
    if (!saved) return undefined;
    try {
      const draft = JSON.parse(saved);
      if (typeof draft?.text === 'string') liveInputDrafts.set(key,draft);
    } catch { /* 无效的旧界面草稿不影响画布。 */ }
  }
  return liveInputDrafts.get(key);
}

function saveLiveInputDraft(key, draft) {
  const keep = draft?.text || draft?.initial === true;
  if (keep) liveInputDrafts.set(key,draft);
  else liveInputDrafts.delete(key);
  setStored(key,keep ? JSON.stringify(draft) : '');
}

function guidanceTargetName(run, id) {
  return run.guidanceTargets?.find(target => target.id === id)?.title || '';
}

function renderGoalInput() {
  const live = liveInputRun();
  const awaiting = live?.awaitingInput === true;
  const goalMode = isGoalWorkflow();
  const initialKey = project && !goalMode ? liveInputKey(true) : null;
  let initialDraft = initialKey ? getLiveInputDraft(initialKey) : null;
  if (live?.initialInput?.id && initialDraft?.runId === live.id && initialDraft.requestId === live.initialInput.id) {
    saveLiveInputDraft(initialKey,null);
    liveInputErrors.delete(live.id);
    initialDraft = null;
  }
  const draft = awaiting ? initialDraft : project ? getLiveInputDraft(liveInputKey()) : null;
  const field = byId('goal-input');
  const button = byId('save-goal');
  const target = byId('guidance-target');
  const metadata = byId('guidance-destination');
  const pending = live && pendingLiveInputs.has(live.id);
  const startup = goalDraft?.id === project?.id && goalDraft ? goalDraft.text : currentInput();
  const value = awaiting ? draft?.text ?? currentInput()
    : live ? draft?.text || '' : startup;
  if (field.value !== value) field.value = value;
  field.disabled = !project || Boolean(awaiting && pending);
  field.placeholder = awaiting ? '输入要交给第一个会话的内容…'
    : live ? '补充要求或调整方向…' : goalMode ? '随目标发送给总控…' : '写下本次协作的输入…';
  bridgeText(byId('goal-input-title'),awaiting ? '等待输入' : live ? '实时引导' : goalMode ? '启动引导' : '输入');
  const submitLabel = awaiting ? '发送输入' : live ? '发送引导' : goalMode ? '保存引导' : '保存输入';
  bridgeText(button.querySelector('[data-guidance-submit-label]') || button,submitLabel);
  button.title = live ? submitLabel + '（Ctrl+Enter）' : '';
  button.disabled = live ? !value.trim() || pending : !goalDraft;
  target.hidden = !live || awaiting;
  byId('wait-for-input-option').hidden = !project || goalMode || Boolean(live);
  byId('wait-for-input').disabled = busy;
  let hint = '';
  if (awaiting) {
    const origin = guidanceTargetName(live,live.originId) || live.origin?.title;
    bridgeText(metadata,origin ? '接收方 · ' + origin : '接收方 · 第一个会话');
    hint = liveInputErrors.get(live.id) || (pending ? '正在接收输入…'
      : live.status === 'paused' ? '已暂停，可先提交输入，继续后派发。' : '');
  } else if (live) {
    const options = live.guidanceTargets || [];
    const fallback = guidanceTargetName(live,live.guidanceDefaultTargetId);
    const caption = (live.workflowMode === 'goal' ? '默认 · 总控' : '默认 · 当前会话') + (fallback ? ' · ' + fallback : '');
    const html = '<option value="">' + esc(caption) + '</option>'
      + options.map(option => '<option value="' + esc(option.id) + '">' + esc(option.title) + '</option>').join('');
    if (target.dataset.html !== html) {
      target.innerHTML = html;
      target.dataset.html = html;
    }
    const chosen = liveInputTargets.get(live.id) ?? (draft?.runId === live.id ? draft.targetId : '');
    target.value = options.some(option => option.id === chosen) ? chosen : '';
    const latest = live.guidance?.at(-1);
    const inputFeedback = live.initialInput && !live.tasks?.length
      ? (live.status === 'paused' ? '已收到输入，继续后派发。' : '已收到输入，等待派发。') : '';
    hint = liveInputErrors.get(live.id) || (pending ? '正在发送…' : latest ? guidanceFeedback(latest,live.status) : inputFeedback);
    bridgeText(metadata,'接收方');
  } else {
    bridgeText(metadata,goalMode ? '接收方 · 总控' : '');
    if (initialDraft?.text) hint = '已保留未发送的输入草稿，可在下次等待输入时继续编辑。';
    else if (draft?.text) hint = '已保留未发送的引导草稿，下轮启动后可继续编辑。';
  }
  metadata.hidden = !metadata.textContent;
  bridgeText(byId('guidance-status'),hint);
  byId('guidance-status').hidden = !hint;
}

function guidanceFeedback(entry, runStatus) {
  const labels = {
    queued:runStatus === 'paused' ? '已加入本轮，继续后发送' : '已加入本轮，等接收方空闲',
    dispatched:'已派发', received:'会话已接收', applied:'会话已回传',
    failed:'引导发送失败', stopped:'引导已停止',
  };
  const label = labels[entry.status] || '已记录引导';
  return label + (entry.to?.title ? ' · ' + entry.to.title : '');
}

async function sendLiveInput() {
  const run = liveInputRun();
  if (!project || !run || pendingLiveInputs.has(run.id)) return;
  const text = byId('goal-input').value.replace(/\r\n?/gu,'\n');
  if (!text.trim()) return;
  const initial = run.awaitingInput === true;
  const key = liveInputKey(initial);
  const targetId = initial ? '' : byId('guidance-target').value;
  const draft = getLiveInputDraft(key);
  const attempt = draft?.runId === run.id && draft.text === text && draft.targetId === targetId && draft.requestId
    ? draft : {runId:run.id,text,targetId,initial,requestId:crypto.randomUUID()};
  saveLiveInputDraft(key,attempt);
  const projectId = project.id;
  const version = viewVersion;
  const revision = ++runRevision;
  pendingLiveInputs.add(run.id);
  liveInputErrors.delete(run.id);
  renderGoalInput();
  try {
    const next = realRun(await api(route(projectId) + '/runs/' + encodeURIComponent(run.id) + (initial ? '/input' : '/guidance'),'POST',{
      text:attempt.text,requestId:attempt.requestId,...(targetId && {targetId}),
    }));
    const accepted = initial ? next?.initialInput?.id === attempt.requestId : next?.guidance?.some(entry => entry.id === attempt.requestId);
    if (!accepted) throw new Error(initial ? '未收到输入回执，可以重试。' : '未收到引导回执，可以重试。');
    if (getLiveInputDraft(key) === attempt) saveLiveInputDraft(key,null);
    if (version === viewVersion && revision === runRevision && latestRun?.id === run.id && next.updatedAt >= latestRun.updatedAt) {
      runRevision += 1;
      latestRun = next;
      records = withCurrentRun(records);
      renderRun();
    }
  } catch (error) {
    const received = initial && latestRun?.id === run.id && latestRun.initialInput?.id === attempt.requestId;
    if (!received) {
      liveInputErrors.set(run.id,error.message || (initial ? '输入发送失败，可以重试。' : '引导发送失败，可以重试。'));
      if (version === viewVersion && project?.id === projectId) errorToast(error);
    }
  } finally {
    pendingLiveInputs.delete(run.id);
    if (project?.id === projectId) renderGoalInput();
  }
}

function renderWorkflowSettings(planned, active, problem) {
  const goalMode = isGoalWorkflow(planned);
  const select = byId('workflow-mode');
  select.value = goalMode ? 'goal' : 'single';
  select.disabled = !planned || busy || active || Boolean(deletingProjectId);
  byId('workflow-config').hidden = !goalMode;
  const feedback = byId('workflow-validation');
  feedback.hidden = !problem || active;
  bridgeText(feedback,problem || '');
  if (!goalMode) return;

  const fields = [
    [byId('workflow-objective'), planned.goal || ''],
    [byId('workflow-criteria'), planned.goalCriteria || ''],
  ];
  for (const [field,value] of fields) {
    if (field.value !== value) field.value = value;
    field.disabled = active;
  }
  byId('save-workflow').disabled = active || workflowDraft?.id !== project?.id;
}

function updateWorkflowDraft() {
  if (!project || !isGoalWorkflow()) return;
  const fields = {
    goal: byId('workflow-objective').value,
    goalCriteria: byId('workflow-criteria').value,
  };
  workflowDraft = Object.keys(fields).some(key => fields[key] !== (project[key] || '')) ? {id:project.id,fields} : null;
  renderControls();
}

function commitGoalInput() {
  if (!project || goalDraft?.id !== project.id) return;
  const text = goalDraft.text.replace(/\r\n?/gu,'\n');
  goalDraft = null;
  return save({...project,[startupInputField()]:text},true);
}

function commitWorkflowSettings() {
  if (!project || workflowDraft?.id !== project.id) return;
  const fields = workflowDraft.fields;
  workflowDraft = null;
  return save({...project,...fields},true);
}

async function finishPendingEdits(id) {
  while (id && project?.id === id && (goalDraft?.id === id || workflowDraft?.id === id || pendingSaves.has(id))) {
    if (goalDraft?.id === id) await commitGoalInput();
    else if (workflowDraft?.id === id) await commitWorkflowSettings();
    else await pendingSaves.get(id);
  }
}

async function switchWorkflowMode(mode) {
  if (!project || busy || !['single','goal'].includes(mode) || ['running','paused'].includes(latestRun?.status)) {
    renderControls();
    return;
  }
  const id = project.id;
  busy = true;
  renderControls();
  try {
    await finishPendingEdits(id);
    if (project?.id !== id) return;
    requireSavedCanvas();
    await save({...project,workflowMode:mode},true);
  } catch (error) { errorToast(error); }
  finally { busy = false; renderRun(); }
}

function focusIncompleteWorkflow(planned) {
  if (!planned?.nodes.some(node => node.id === planned.controllerId && node.type === 'session')) canvas.focusController();
  else if (!planned.goal?.trim()) focusWorkflowGoal();
  else if (!planned?.goalCriteria?.trim()) byId('workflow-criteria').focus();
}

function sessionRegistration(connection) {
  if (!connection?.registration || connection.conversationId) return null;
  const { command, expiresAt, expired } = connection.registration;
  return { command, expiresAt, expired: expired === true || Date.parse(expiresAt) <= Date.now() };
}

function canRebindCodex(connection) {
  return connection?.provider === 'codex' && Boolean(connection.conversationId && connection.pluginSeen);
}

function connectionStatus(node) {
  const connection = connectionRecords().find(item => item.nodeId === sessionConnectionId(node) && item.provider === node.provider);
  if (!connection) return { connection, label: '待配对', tone: 'idle', ready: false };
  const registration = sessionRegistration(connection);
  const needsUpdate = connection.guardRequired !== true;
  if (registration) {
    return { connection, registration, needsUpdate, label: registration.expired ? '确认短语已过期' : '待会话确认', tone: 'waiting', ready: false };
  }
  if (node.provider === 'codex' && connection.providerAvailable === false) {
    return { connection, needsUpdate, executableUnavailable:true, label: '程序路径已失效', tone: 'waiting', ready: false };
  }
  if (!connection.pluginSeen) return { connection, needsUpdate, label: '待登记', tone: 'waiting', ready: false };
  if (node.provider === 'antigravity' && connection.sharedAntigravity) {
    const probeReady = connection.sidecarInstalled === true || connection.sidecarSeen === true;
    return { connection, needsUpdate, label: '已连接', tone: 'ready', ready: !needsUpdate && probeReady, probeReady };
  }
  if (node.provider === 'antigravity' && !connection.sidecarSeen) {
    return { connection, needsUpdate, label: '待 Sidecar', tone: 'waiting', ready: false };
  }
  return { connection, needsUpdate, label: needsUpdate ? '配对包待更新' : '已登记',
    tone: needsUpdate ? 'waiting' : 'ready', ready: !needsUpdate, probeReady: true };
}

function realStartBlock(planned = plannedWorkflow()) {
  if (!planned || !originId) return '';
  if (!bridgeState.available) return '请在带有插件桥接的 Windows 桌面程序打开此项目。';
  const participants = workflowParticipants(planned,originId);
  const testing = participants.find(node => startingProbes.get(project.id) === sessionConnectionId(node) || probePending(connectionStatus(node).connection));
  if (testing) return '「' + (testing.title || providerNames[testing.provider]) + '」正在连接自检。请等待完成或取消后再开始真实协作。';
  const missing = participants.find(node => !connectionStatus(node).ready);
  if (!missing) return '';
  const name = missing.title || providerNames[missing.provider];
  const { connection, label: status, needsUpdate, executableUnavailable } = connectionStatus(missing);
  if (executableUnavailable) return canRebindCodex(connection) ? '请在接入状态为 ' + name + ' 更换 Codex 程序。'
    : '请从左侧的「开始配对」重新登记 ' + name + '。';
  if (needsUpdate) return name + ' 需要更新配对包，才能开始真实协作。';
  if (status === '确认短语已过期') return '请从左侧的「开始配对」重新登记 ' + name + '。';
  if (status === '待会话确认') return '请在 ' + name + ' 的目标会话发送确认短语。';
  if (connection?.sharedAntigravity && status === '已连接') {
    return connection.sidecarPreparing ? '正在为「' + name + '」准备自动派发。'
      : '请在会话接入为「' + name + '」启用自动派发。';
  }
  return status === '待 Sidecar' ? '请先连接 ' + name + ' 的 Sidecar。' : '请先完成 ' + name + ' 的本地配对和登记。';
}

async function refreshBridge(id = project?.id) {
  if (!id) return;
  const revision = ++bridgeRevision;
  let next;
  try {
    const value = await api(route(id) + '/bridge');
    next = { available: value.available === true, canPickCodex: value.canPickCodex === true,
      connections: value.connections || [], invitations: value.invitations || [], startRequest: value.startRequest || null,
      pairing: value.pairing || null, pairingRequests: value.pairingRequests || [],
      antigravityPairing: value.antigravityPairing || null, antigravityPairingRequests: value.antigravityPairingRequests || [],
      antigravityWorkspace: typeof value.antigravityWorkspace === 'string' ? value.antigravityWorkspace : '' };
  } catch (error) {
    next = { available: false, connections: [], invitations: [], error: error.status === 404 ? '' : error.message };
  }
  if (project?.id !== id || revision !== bridgeRevision) return;
  bridgeState = next;
  renderControls();
  paintConnections();
  return next;
}

function pendingStartRequest() {
  const request = bridgeState.startRequest;
  if (!bridgeState.available || !request?.id || !(Date.parse(request.expiresAt) > Date.now())) return null;
  const node = sessionPlacements(request.nodeId).find(item => item.provider === request.provider);
  if (!node) return null;
  const provider = providerNames[request.provider];
  const title = enrolledSession(request.nodeId)?.title || node.title;
  const name = title && title !== provider ? title + ' · ' + provider : provider;
  return { ...request, message: name + ' 请求开始协作。' };
}

async function dismissStartRequest(projectId, requestId) {
  if (project?.id !== projectId || pendingStartRequest()?.id !== requestId || dismissingStartRequests.has(requestId)) return;
  dismissingStartRequests.add(requestId);
  renderStartRequest();
  try {
    const result = await api(route(projectId) + '/bridge', 'POST', { action: 'dismiss-start', requestId });
    if (project?.id !== projectId) return;
    if (result.dismissed && bridgeState.startRequest?.id === requestId) {
      bridgeState.startRequest = null;
      renderControls();
      paintConnections();
    }
    await refreshBridge(projectId);
  } catch (error) {
    if (project?.id === projectId) errorToast(error);
  } finally {
    dismissingStartRequests.delete(requestId);
    renderStartRequest();
  }
}

function renderStartRequest() {
  const banner = byId('run-start-request');
  const actions = byId('run-request-actions');
  const request = pendingStartRequest();
  banner.hidden = !request;
  if (!request) {
    if (actions.dataset.requestKey) {
      actions.replaceChildren();
      delete actions.dataset.requestKey;
    }
    return;
  }
  const projectId = project.id;
  const key = projectId + '/' + request.id;
  if (actions.dataset.requestKey !== key) {
    actions.dataset.requestKey = key;
    actions.innerHTML = '<button type="button" class="outline-btn" data-select-start>从画布起点开始</button>'
      + '<button type="button" class="text-btn" data-dismiss-start>忽略</button>';
    actions.querySelector('[data-select-start]').onclick = () => {
      if (project?.id !== projectId || pendingStartRequest()?.id !== request.id
          || busy || ['running','paused'].includes(latestRun?.status)) return;
      void start(request.id);
    };
    actions.querySelector('[data-dismiss-start]').onclick = () => { void dismissStartRequest(projectId, request.id); };
  }
  const active = ['running','paused'].includes(latestRun?.status);
  const dismissing = dismissingStartRequests.has(request.id);
  bridgeText(byId('run-request-text'), request.message + (active ? ' 当前运行结束后可选择。' : ''));
  const planned = plannedWorkflow();
  actions.querySelector('[data-select-start]').disabled = active || busy || dismissing || !originId
    || Boolean(workflowInputProblem(planned) || workflowConnectionProblem(planned) || branchConditionProblem(planned)) || Boolean(realStartBlock());
  actions.querySelector('[data-dismiss-start]').disabled = dismissing;
}

function renderControls() {
  const state = latestRun?.status;
  const active = state === 'running' || state === 'paused';
  const awaiting = active && latestRun.awaitingInput === true;
  const planned = plannedWorkflow();
  renderGoalInput();
  const hasSession = planned?.nodes.some(node => node.type === 'session');
  const workflowProblem = [workflowInputProblem(planned),hasSession && workflowConnectionProblem(planned),branchConditionProblem(planned)].filter(Boolean).join(' ');
  originId = planned ? chooseOrigin(planned) || '' : '';
  renderWorkflowSettings(planned,active,workflowProblem);
  byId('settings-btn').disabled = !project;
  byId('rename-project').disabled = !project || Boolean(deletingProjectId);
  byId('project-directory').disabled = !project || Boolean(deletingProjectId) || directoryRequests.has(project.id);
  byId('delete-project').disabled = projectDeleteLocked();
  const status = byId('run-state');
  status.className = 'pill ' + (awaiting && state === 'running' ? 'waiting-input' : state || '');
  status.innerHTML = '<i></i> ' + (awaiting && state === 'running' ? '等待输入' : statusText[state] || (project ? '就绪' : '暂无项目'));
  const startButton = byId('start-btn');
  const startBlock = active ? '' : realStartBlock();
  const noOrigin = !project ? '请先新建项目。' : !originId ? '请把已接入的会话放入画布。' : '';
  startButton.hidden = active;
  startButton.disabled = busy || Boolean(deletingProjectId) || (!workflowProblem && (!originId || !!startBlock));
  startButton.title = workflowProblem || startBlock || noOrigin;
  byId('bridge-needed').hidden = active || !startBlock || Boolean(workflowProblem);
  byId('bridge-needed').title = startBlock;
  byId('pause-btn').hidden = byId('stop-btn').hidden = !active;
  byId('pause-btn').disabled = byId('stop-btn').disabled = busy;
  byId('pause-btn').innerHTML = state === 'paused' ? icon('play') + '继续' : icon('pause') + '暂停';
  byId('live-mark').hidden = !active;
  renderStartRequest();
  renderPairing();
  canvas.setActivity(latestRun, active ? latestRun.originId : originId);
  const activeTaskIds = new Set(latestRun?.activeTaskIds ?? [latestRun?.activeTaskId]);
  const runningTasks = new Map((latestRun?.tasks || []).filter(task => activeTaskIds.has(task.id)).map(task => [task.to.id, task]));
  for (const element of byId('canvas-host').querySelectorAll('[data-node-type=session]')) {
    const node = project?.nodes.find(item => item.id === element.dataset.nodeId);
    if (!node) continue;
    const badge = element.querySelector('.canvas-node-badge');
    const task = active ? runningTasks.get(node.id) : null;
    const label = task ? phaseLabel(task) : awaiting && node.id === latestRun.originId ? '等待输入' : connectionStatus(node).label;
    badge.textContent = label;
    const root = element.classList.contains('is-origin');
    if (root) element.title = '协作从此节点发起';
    else element.removeAttribute('title');
  }
  const connected = bridgeState.connections.filter(isEnrolled);
  const cards = connected.map((connection, index) => {
    const placements = sessionPlacements(connection.nodeId);
    const name = sessionTitle(connection);
    const onCanvas = placements.length > 0;
    const task = active && placements.map(node => runningTasks.get(node.id)).find(Boolean);
    const evidence = connectionStatus({ id:connection.nodeId, provider:connection.provider });
    const stage = task ? phaseLabel(task) : evidence.ready ? (onCanvas ? '在画布' : '已接入') : evidence.label;
    const hint = onCanvas ? '点击查看最新进度，拖动添加新的节点' : '拖入画布，或点击添加';
    return '<div class="session-row"><button type="button" class="side-card session-card ' + connection.provider + (task ? ' current' : '')
      + '" data-session="' + esc(connection.nodeId) + '" draggable="true" title="' + esc(hint) + '">'
      + '<span class="session-avatar" aria-hidden="true">' + esc(nameInitial(name)) + '</span><span class="session-number">N.' + (index + 1) + '</span><span class="side-card-copy"><strong class="session-name">'
      + esc(name) + '</strong><small>' + esc(providerNames[connection.provider]) + ' · ' + esc(stage)
      + '</small></span></button><button type="button" class="session-menu-trigger" data-manage-session="' + esc(connection.nodeId)
      + '" aria-controls="session-menu" aria-label="管理会话 ' + esc(name) + '" title="会话操作">' + icon('grip') + '</button></div>';
  }).join('');
  const list = byId('session-list');
  const contents = cards || '<p class="roster-empty">从 Codex 或反重力的对话完成登记后，会话会出现在这里。</p>';
  if (list.dataset.html !== contents) {
    list.innerHTML = contents;
    list.dataset.html = contents;
  }
  paintRosterMenu();
}

function livePairing(provider = 'codex') {
  const item = provider === 'antigravity' ? bridgeState.antigravityPairing : bridgeState.pairing;
  return bridgeState.available && item && !item.expired && Date.parse(item.expiresAt) > Date.now() ? item : null;
}

function livePairingRequests(provider) {
  if (!bridgeState.available) return [];
  return [...(bridgeState.pairingRequests || []), ...(bridgeState.antigravityPairingRequests || [])].filter(request =>
    Object.hasOwn(providerNames, request.provider) && (!provider || request.provider === provider) && request.id
    && Date.parse(request.expiresAt) > Date.now());
}

function renderPairing() {
  const requests = livePairingRequests();
  const runningAction = pairingActions.get(project?.id);
  const locked = pairingRunLocked();
  const startButton = byId('start-pairing-btn');
  startButton.disabled = !bridgeState.available || locked || Boolean(runningAction);
  startButton.title = locked ? '请先结束本项目的运行或处理待重试任务。'
    : bridgeState.available === false ? '请在支持配对的 Windows 桌面程序使用。' : '';
  const feedback = pairingFeedback?.id === project?.id ? pairingFeedback : null;
  bridgeFeedback(byId('pairing-feedback'), feedback?.message || '', feedback?.warning);
  const activeProviders = Object.keys(providerNames).filter(provider =>
    livePairing(provider) || requests.some(request => request.provider === provider));
  const sidebarCancel = byId('cancel-pairing-btn');
  renderPairingRequests(byId('pairing-requests'), sidebarCancel, requests, activeProviders.length > 0);
  sidebarCancel.dataset.pairingProvider = activeProviders.length === 1 ? activeProviders[0] : '';
  bridgeText(sidebarCancel, activeProviders.length > 1 ? '管理配对' : '取消配对');

  const panel = connectionPanel;
  if (!dialog.open || !panel || panel.id !== project?.id) return;
  for (const button of panel.body.querySelectorAll('[data-pair-provider]')) {
    button.disabled = startButton.disabled;
    button.title = startButton.title;
    button.setAttribute('aria-pressed', String(button.dataset.pairProvider === panel.provider));
  }
  for (const [provider, name] of Object.entries(providerNames)) {
    const section = panel.body.querySelector('[data-' + provider + '-pairing]');
    section.hidden = panel.provider !== provider;
    if (section.hidden) continue;
    const pairing = livePairing(provider);
    const providerRequests = requests.filter(request => request.provider === provider);
    const providerFeedback = feedback?.provider === provider ? feedback : null;
    const guide = section.querySelector('[data-pairing-guide]');
    guide.hidden = !pairing || providerRequests.length > 0;
    if (pairing) {
      const mention = '@' + (pairing.mentionLabel || '协作');
      if (provider === 'codex') {
        bridgeText(guide.querySelector('[data-pairing-instruction]'), '在要接入的 ' + name + ' 对话选中 ' + mention + ' 插件。');
        byId('open-pairing-plugin').hidden = pairing.canOpenPlugin !== true;
        byId('update-pairing-plugin').hidden = pairing.canUpdatePlugin !== true;
      } else {
        bridgeText(guide.querySelector('[data-pairing-instruction]'), '在要接入的反重力对话发送 ' + mention + '。');
        const open = guide.querySelector('[data-open-antigravity-pairing]');
        open.hidden = pairing.canOpenPlugin !== true;
        const workspace = guide.querySelector('[data-antigravity-pairing-workspace]');
        showBridgeValue(workspace, pairing.workspace || bridgeState.antigravityWorkspace);
      }
      for (const button of guide.querySelectorAll('button')) button.disabled = Boolean(runningAction);
    }
    if (provider === 'codex') {
      const picker = byId('pick-pairing-codex');
      picker.hidden = !providerFeedback?.chooseExecutable || !bridgeState.canPickCodex || !bridgeState.available || Boolean(pairing);
      picker.disabled = locked || Boolean(runningAction);
    }
    bridgeFeedback(section.querySelector('[data-pairing-feedback]'), providerFeedback?.message || '', providerFeedback?.warning);
    renderPairingRequests(section.querySelector('[data-pairing-requests]'), section.querySelector('[data-pairing-cancel]'),
      providerRequests, Boolean(pairing));
  }

  function renderPairingRequests(list, cancel, visibleRequests, active) {
    const cards = visibleRequests.map(request => {
      const label = esc(modelCaption(request));
      const preview = request.prompt ? '<div class="pairing-prompt-preview"><strong>待加入的提示词</strong>'
        + '<pre tabindex="0" aria-label="待加入的提示词">' + esc(request.prompt) + '</pre></div>' : '';
      const provider = ' data-pairing-provider="' + request.provider + '"';
      return '<section class="pairing-request" aria-label="' + label + ' 的配对申请">'
        + '<h4>' + label + ' 正在尝试配对</h4><p>' + (request.provider === 'antigravity'
          ? '同意后即可将对话拖入画布。画布会在后台为该工作区准备自动派发。'
          : '同意后可将该对话拖入画布。') + '</p>' + preview
        + '<div class="pairing-decisions"><button type="button" class="primary-btn"' + provider
        + ' data-pairing-allow="' + esc(request.id) + '">同意</button>'
        + '<button type="button" class="outline-btn"' + provider
        + ' data-pairing-deny="' + esc(request.id) + '">拒绝</button></div></section>';
    }).join('');
    if (list.dataset.html !== cards) {
      list.innerHTML = cards;
      list.dataset.html = cards;
    }
    for (const button of list.querySelectorAll('button')) button.disabled = locked || Boolean(runningAction);
    cancel.hidden = !active && visibleRequests.length === 0;
    cancel.disabled = Boolean(runningAction);
  }
}

function approvePairingWithPrompt(id, endpoint, body) {
  const prior = pendingSaves.get(id);
  // 审批写入与画布保存按队列执行，期间的编辑也会保留新提示词。
  const approval = (prior || Promise.resolve(true)).then(async saved => {
    if (prior && pendingSaves.get(id) === barrier) saveStatus(saved ? '已保存到本机' : '保存失败', !saved);
    if (!saved || byId('save-status').classList.contains('unsaved')) throw new Error('请先重试保存画布，再同意配对。');
    const result = await api(endpoint, 'POST', body);
    if (!result.promptNode) return result;
    const index = projectList.findIndex(item => item.id === id);
    if (index >= 0 && result.project) projectList[index] = result.project;
    if (project?.id === id && !project.nodes.some(node => node.id === result.promptNode.id)) {
      project = result.project && pendingSaves.get(id) === barrier
        ? result.project : {...project, nodes:[...project.nodes, result.promptNode]};
      renderProject(true);
    }
    return result;
  });
  const barrier = approval.then(() => true, () => false).finally(() => {
    pairingPromptWrites.delete(id);
    if (pendingSaves.get(id) === barrier) pendingSaves.delete(id);
  });
  pairingPromptWrites.set(id, approval);
  pendingSaves.set(id, barrier);
  return approval;
}

async function changePairing(action, requestId, provider = 'codex') {
  const id = project?.id;
  if (!id || !bridgeState.available || pairingActions.has(id)) return;
  const decision = action === 'allow-pairing' || action === 'deny-pairing';
  const choosing = action === 'pick-codex';
  const starting = action === 'start-pairing' || choosing;
  const cancelling = action === 'cancel-pairing';
  if ((starting || action === 'allow-pairing') && pairingRunLocked()) return;
  const request = decision && livePairingRequests(provider).find(item => item.id === requestId);
  if (decision && !request) return;
  if (!decision && !starting && !livePairing(provider) && !(cancelling && livePairingRequests(provider).length)) return;
  if (action === 'update-pairing-plugin' && livePairing()?.canUpdatePlugin !== true) return;
  if (choosing && (!bridgeState.canPickCodex || pairingFeedback?.id !== id || !pairingFeedback.chooseExecutable)) return;

  const messages = {
    'start-pairing': ['正在准备配对…', ''],
    'pick-codex': ['正在选择 Codex 程序…', ''],
    'cancel-pairing': ['正在结束配对…', '已取消本项目的配对。'],
    'open-pairing-plugin': ['正在打开 Codex 插件…', '请在 Codex 完成安装和钩子审核。'],
    'update-pairing-plugin': ['正在检查协作插件…', ''],
    'open-pairing-setup': ['正在打开配对目录…', '已打开配对目录。'],
    'open-pairing': ['正在打开反重力…', '请在反重力打开项目，并在目标对话发送 @协作。'],
    'allow-pairing': ['正在同意配对…', '已同意。可将接入的对话拖入画布。'],
    'deny-pairing': ['正在拒绝配对…', '已拒绝该申请。'],
  };
  const [waiting, done] = messages[action];
  function setFeedback(message, warning = false, chooseExecutable = false) {
    if (project?.id !== id) return;
    pairingFeedback = { id, provider, message, warning, chooseExecutable };
    renderPairing();
  }
  const previousFeedback = pairingFeedback;
  const endpoint = route(id) + '/bridge';
  pairingActions.set(id, action);
  setFeedback(waiting, false, choosing);
  try {
    const apiAction = provider === 'antigravity' ? action.replace('pairing', 'antigravity-pairing') : action;
    let body = { action:apiAction, ...(decision && { requestId }) };
    if (choosing) {
      const { executable } = await api(endpoint, 'POST', body);
      if (project?.id !== id) return;
      if (!executable) {
        setFeedback(previousFeedback.message, previousFeedback.warning, true);
        return;
      }
      setFeedback('正在准备配对…', false, true);
      body = { action:'start-pairing', executable };
    }
    const result = action === 'allow-pairing' && request.prompt
      ? await approvePairingWithPrompt(id, endpoint, body) : await api(endpoint, 'POST', body);
    if (action === 'update-pairing-plugin') {
      setFeedback(result.updated ? '「协作」已更新至 ' + result.version + '。请在 Codex 审核新的钩子。'
        : '「协作」已是 ' + result.version + '，可直接配对。');
      return;
    }
    if (starting || decision || cancelling) {
      const state = await refreshBridge(id);
      if (state?.error) throw new Error(state.error);
    }
    const joinedAntigravity = provider === 'antigravity' && action === 'allow-pairing';
    setFeedback(joinedAntigravity
      ? '反重力会话已接入。' + (result.promptNode ? '提示词已加入画布。' : '') + '可将会话拖入画布。'
      : result.promptNode ? '已同意，提示词已加入画布。可将接入的对话拖入画布。' : done);
  } catch (error) {
    if (decision && (error.status === 409 || error.status === 410)) await refreshBridge(id);
    const notDetected = provider === 'codex' && action === 'start-pairing' && error.status === 404
      && error.message.startsWith('未找到正在运行的 Codex 桌面版程序');
    const canChoose = notDetected && bridgeState.canPickCodex;
    setFeedback(canChoose ? '未检测到 Codex。可打开 Codex 后重试，或选择本机的 codex.exe。' : error.message,
      true, choosing || canChoose);
  } finally {
    pairingActions.delete(id);
    if (project?.id === id) renderPairing();
  }
}

function connectionRecords() {
  return [...bridgeState.connections, ...bridgeState.invitations];
}

function isEnrolled(connection) {
  return Boolean(connection?.pluginSeen && connection.conversationId && providerNames[connection.provider]);
}

function sessionConnectionId(node) {
  return node?.sessionId || node?.id;
}

function sessionPlacements(id) {
  return project?.nodes.filter(node => node.type === 'session' && sessionConnectionId(node) === id) || [];
}

function enrolledSession(id) {
  return bridgeState.connections.find(connection => connection.nodeId === id && isEnrolled(connection));
}

function sessionNumber(id) {
  const index = bridgeState.connections.filter(isEnrolled).findIndex(connection => connection.nodeId === id);
  return index >= 0 ? 'N.' + (index + 1) : '';
}

const titleSegments = new Intl.Segmenter('zh-CN',{granularity:'grapheme'});
function nameInitial(name) {
  return titleSegments.segment(String(name || '').trim())[Symbol.iterator]().next().value?.segment || '会';
}

function modelCaption(connection) {
  if (!connection.model) return providerNames[connection.provider];
  const gpt = /^gpt-([\d.]+)(?:-(sol|astra))?$/iu.exec(connection.model);
  if (!gpt) return connection.model;
  const tier = gpt[2]?.toLowerCase();
  return 'GPT-' + gpt[1] + (tier ? ' ' + tier[0].toUpperCase() + tier.slice(1) : '');
}

function sessionTitle(connection) {
  return connection.title || sessionPlacements(connection.nodeId)[0]?.title || modelCaption(connection);
}

function rosterNode(id) {
  const connection = enrolledSession(id);
  if (!connection) return null;
  return { id, sessionId:id, type:'session', provider:connection.provider,
    title:sessionTitle(connection), sharedTitle:connection.title, text:'' };
}

function rosterEditLocked(connection) {
  return !project || !bridgeState.available || busy || Boolean(deletingProjectId) || pairingRunLocked()
    || rosterActions.has(project.id + '/' + connection.nodeId);
}

function paintRosterMenu() {
  if (!rosterMenu.matches(':popover-open')) return;
  const connection = enrolledSession(rosterMenu.dataset.rosterSession);
  if (!connection || rosterMenu.dataset.rosterProject !== project?.id) {
    rosterMenu.hidePopover();
    return;
  }
  const add = rosterMenu.querySelector('[data-roster-action=add]');
  bridgeText(add, sessionPlacements(connection.nodeId).length ? '再添加一个节点' : '添加到画布');
  add.disabled = Boolean(deletingProjectId);
  const locked = rosterEditLocked(connection);
  rosterMenu.querySelector('[data-roster-action=rename]').disabled = locked;
  rosterMenu.querySelector('[data-roster-action=disconnect]').disabled = locked || probePending(connection);
}

function openRosterMenu(id, x, y) {
  if (!project || !enrolledSession(id)) return;
  rosterMenu.dataset.rosterSession = id;
  rosterMenu.dataset.rosterProject = project.id;
  if (!rosterMenu.matches(':popover-open')) rosterMenu.showPopover();
  paintRosterMenu();
  rosterMenu.style.left = Math.max(6, Math.min(x, window.innerWidth - rosterMenu.offsetWidth - 6)) + 'px';
  rosterMenu.style.top = Math.max(6, Math.min(y, window.innerHeight - rosterMenu.offsetHeight - 6)) + 'px';
  rosterMenu.querySelector('[data-roster-action=add]').focus({preventScroll:true});
}

async function updateRosterSession(id, data) {
  const connection = enrolledSession(id);
  const disconnecting = data.action === 'disconnect';
  if (!connection || rosterEditLocked(connection) || (disconnecting && probePending(connection))) {
    toast('当前无法修改这个会话，请先确认连接或结束正在进行的操作。');
    return false;
  }
  const projectId = project.id;
  const key = projectId + '/' + id;
  rosterActions.add(key);
  paintRosterMenu();
  try {
    await finishPendingEdits(projectId);
    if (project?.id !== projectId) return false;
    requireSavedCanvas();
    const result = await api(route(projectId) + '/bridge', 'POST', {nodeId:id,...data});
    if (project?.id !== projectId) return true;
    bridgeRevision += 1;
    if (disconnecting) {
      bridgeState.connections = bridgeState.connections.filter(item => item.nodeId !== id);
      if (bridgeState.startRequest?.nodeId === id) bridgeState.startRequest = null;
      if (result.project?.id === projectId) {
        const index = projectList.findIndex(item => item.id === projectId);
        if (index >= 0) projectList[index] = result.project;
        project = result.project;
        renderProject(true);
      }
      renderRun();
    } else {
      const { title } = result;
      bridgeState.connections = bridgeState.connections.map(item => item.nodeId === id ? {...item,title} : item);
      const nodes = project.nodes.map(node => node.type === 'session' && sessionConnectionId(node) === id ? {...node,title} : node);
      project = {...project,nodes};
      renderProject(true);
      renderActivity();
    }
    void refreshBridge(projectId);
    toast(disconnecting ? '已删除会话和关联节点。' : '会话名称已更新。');
    return true;
  } catch (error) {
    if (project?.id === projectId) errorToast(error);
    return false;
  } finally {
    rosterActions.delete(key);
    paintRosterMenu();
  }
}

function renameCanvasSession(node, newTitle) {
  const title = String(newTitle || '').trim();
  if (!title || title.length > 120) {
    toast('请输入 1 到 120 个字符的会话名称。');
    return Promise.resolve(false);
  }
  return updateRosterSession(sessionConnectionId(node), {action:'rename-session',title});
}

function confirmRosterAction(id, action) {
  const connection = enrolledSession(id);
  if (!connection || rosterEditLocked(connection)) return;
  const name = esc(sessionTitle(connection));
  const rename = action === 'rename';
  const placements = sessionPlacements(id).length;
  const body = modal(rename ? '重命名会话' : '删除会话','<form class="form">'
    + (rename ? '<label>会话名称<input name="title" value="' + name + '" required maxlength="120" autofocus></label>'
      : '<p class="modal-note">删除「' + name + '」会撤销它在本项目中的配对。'
        + (placements ? '画布上的 ' + placements + ' 个关联节点和相关连线也会一并删除。' : '') + '</p>')
    + '<div class="form-actions"><button type="button" class="outline-btn" data-roster-cancel>取消</button>'
    + '<button type="submit" class="' + (rename ? 'primary-btn' : 'outline-btn roster-disconnect') + '">'
    + (rename ? '保存' : '删除会话') + '</button></div></form>');
  const form = body.querySelector('form');
  const cancel = form.querySelector('[data-roster-cancel]');
  cancel.onclick = () => dialog.close();
  formSubmit(form, async data => {
    let updated;
    if (rename) {
      updated = await renameCanvasSession({sessionId:id},data.get('title'));
    } else {
      deletingSessionId = id;
      cancel.disabled = true;
      byId('close-modal').disabled = true;
      try {
        updated = await updateRosterSession(id,{action:'disconnect'});
      } finally {
        deletingSessionId = null;
        cancel.disabled = false;
        byId('close-modal').disabled = false;
      }
    }
    if (updated && dialog.open && form.isConnected) dialog.close();
  });
}

function phaseLabel(task) {
  if (task.status === 'dispatched') return '待接收';
  if (task.status === 'received' || task.status === 'processing') return '处理中';
  return '等待';
}

function realRun(run) {
  return run?.mode === 'real' ? run : null;
}

function renderFinishedOutput() {
  const run = historyRequest?.id ? null : historicalRun || latestRun;
  const outputVisible = isGoalWorkflow();
  const outputId = workflowConnectionsFor(project).output?.nodeId;
  byId('workflow-output-panel').hidden = !outputVisible;
  const complete = outputVisible && run?.workflowMode === 'goal' && run.status === 'completed' && realRun(run)
    && (historicalRun || (outputId && outputId === run.outputId))
    && typeof run.summary === 'string' && run.summary.trim();
  finishedOutput = complete ? run.summary : '';
  const field = byId('finished-output');
  if (field.value !== finishedOutput.replace(/\r\n?/gu, '\n')) field.value = finishedOutput;
  byId('copy-output').disabled = !finishedOutput;
  const label = historyRequest?.id ? '正在读取所选运行…'
    : finishedOutput ? (historicalRun ? '所选历史运行的成品' : '本轮成品')
      : ['running','paused'].includes(run?.status) ? '成品将在本轮协作完成后显示。'
        : run ? '当前运行未生成成品。' : '协作完成后显示成品。';
  bridgeText(byId('output-status'), label);
}

function renderActivity() {
  renderFinishedOutput();
  activity.render({ projectId:project?.id, latestRun, records, historicalRun,
    loadingRunId:historyRequest?.id || '', busy, sessions:project?.nodes });
}

function renderRun() {
  renderControls();
  renderActivity();
  paintConnections();
}

async function selectRun(id) {
  if (!project) return;
  const version = viewVersion;
  const request = { id };
  historyRequest = request;
  renderActivity();
  try {
    const selected = id ? await api(route(project.id) + '/runs/' + encodeURIComponent(id)) : null;
    if (viewVersion !== version || historyRequest !== request) return;
    historyRequest = null;
    historicalRun = realRun(selected);
    renderActivity();
  } catch (error) {
    if (viewVersion !== version || historyRequest !== request) return;
    historyRequest = null;
    renderActivity();
    errorToast(error);
  }
}

function withCurrentRun(items) {
  return latestRun ? [latestRun, ...items.filter(item => item.id !== latestRun.id)] : items;
}

async function refreshRunRecords(projectId) {
  const version = viewVersion;
  const revision = runRevision;
  const key = JSON.stringify([projectId,version,revision,latestRun?.id,latestRun?.status]);
  if (recordsRequest?.key === key && Date.now() < recordsRequest.retryAt) return;
  recordsRequest?.controller.abort();
  const request = {key,controller:new AbortController(),retryAt:Infinity};
  recordsRequest = request;
  const timeout = setTimeout(() => request.controller.abort(),6000);
  try {
    const stored = await api(route(projectId) + '/runs','GET',undefined,request.controller.signal);
    if (recordsRequest !== request || project?.id !== projectId || version !== viewVersion || revision !== runRevision) return;
    records = withCurrentRun(stored.filter(realRun));
    renderActivity();
  } catch {
    request.retryAt = Date.now() + 1500;
  } finally {
    clearTimeout(timeout);
  }
}

async function refreshRun(projectId = project?.id) {
  if (polling || busy || !projectId) return;
  const revision = runRevision;
  const version = viewVersion;
  polling = true;
  try {
    const path = route(projectId) + '/runs';
    const next = realRun(await api(path + '/latest'));
    if (project?.id !== projectId || version !== viewVersion || revision !== runRevision) return;
    const changed = latestRun?.id !== next?.id || latestRun?.status !== next?.status;
    latestRun = next;
    if (changed) records = withCurrentRun(records);
    renderRun();
    void refreshRunRecords(projectId);
  } catch (error) {
    if (version === viewVersion && !timer) errorToast(error);
  } finally {
    polling = false;
  }
}

async function openProject(id) {
  if (deletingProjectId) return;
  const request = ++projectRequest;
  const leavingId = project?.id;
  if (leavingId === id) return;
  let incoming;
  try {
    while (request === projectRequest) {
      await finishPendingEdits(leavingId);
      if (request !== projectRequest) return;
      requireSavedCanvas();
      if (incoming) break;
      // 加载目标项目期间，当前画布仍可编辑。替换画布前再确认最新保存。
      incoming = await Promise.all([api(route(id)),api(route(id) + '/runs/latest')]);
    }
  } catch (error) {
    if (request !== projectRequest) return;
    throw error;
  }
  if (request !== projectRequest) return;
  activateProject(...incoming);
}

function activateProject(next, current) {
  const id = next?.id;
  viewVersion += 1;
  historyRequest = null;
  if ((connectionPanel || googlePanel || syncPanel) && dialog.open) dialog.close();
  clearTimeout(googlePollTimer);
  googleStatus = null;
  project = next ?? null;
  byId('wait-for-input').checked = false;
  goalDraft = null;
  workflowDraft = null;
  pairingFeedback = null;
  bridgeState = { available: null, connections: [], invitations: [] };
  latestRun = realRun(current);
  records = withCurrentRun([]);
  historicalRun = null;
  originId = '';
  setStored('project',id || '');
  saveStatus(id ? '已保存到本机' : '暂无项目');
  renderProject(true);
  renderRun();
  if (id) {
    void refreshRunRecords(id);
    void refreshBridge(id);
    void refreshGoogleStatus(id);
  }
}

async function start(startRequestId) {
  if (!project || busy || deletingProjectId) return;
  const planned = plannedWorkflow();
  const incomplete = workflowInputProblem(planned);
  const wiring = workflowConnectionProblem(planned);
  const branchProblem = branchConditionProblem(planned);
  if (incomplete || wiring || branchProblem) {
    toast([incomplete,wiring,branchProblem].filter(Boolean).join(' '));
    if (incomplete) focusIncompleteWorkflow(planned);
    else if (wiring) canvas.focusBoundary(workflowConnectionsFor(planned).input ? 'output' : 'input');
    else canvas.focusBranch(missingBranchCondition(planned).id);
    return;
  }
  if (!originId) return;
  const blocked = realStartBlock(planned);
  if (blocked) { toast(blocked); return; }
  const id = project.id;
  const waitForInput = !isGoalWorkflow() && byId('wait-for-input').checked;
  busy = true;
  runRevision += 1;
  renderControls();
  try {
    await finishPendingEdits(id);
    if (project?.id !== id) return;
    if (byId('save-status').classList.contains('unsaved')) throw new Error('请先保存画布。');
    const incompleteAfterSave = workflowInputProblem(project) || workflowConnectionProblem(project) || branchConditionProblem(project);
    if (incompleteAfterSave) throw new Error(incompleteAfterSave);
    const result = await api(route(id) + '/runs','POST',waitForInput ? {waitForInput} : {});
    if (project?.id !== id) return;
    latestRun = result;
    historyRequest = null;
    historicalRun = null;
    records = withCurrentRun(records);
    renderRun();
    if (result.awaitingInput) focusGoalInput();
    if (startRequestId) void dismissStartRequest(id, startRequestId);
    else void refreshBridge(id);
  } catch (error) { errorToast(error); }
  finally { busy = false; renderControls(); }
}

async function command(action) {
  if (!project || busy) return;
  const id = project.id;
  busy = true;
  runRevision += 1;
  renderControls();
  renderActivity();
  try {
    const result = await api(route(id) + '/runs/command','POST',{action});
    if (project?.id !== id) return;
    latestRun = result;
    records = withCurrentRun(records);
    renderRun();
  } catch (error) { errorToast(error); }
  finally { busy = false; renderControls(); renderActivity(); }
}

function modal(title, html) {
  connectionPanel = null;
  googlePanel = null;
  closeSyncPanel();
  dialog.classList.remove('connection-modal','google-modal','project-settings-modal');
  byId('modal-title').textContent = title;
  const body = byId('modal-body');
  body.onclick = body.onchange = body.oninput = body.onsubmit = null;
  body.innerHTML = html;
  if (!dialog.open) dialog.showModal();
  return body;
}

function formSubmit(form, action) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('[type=submit]');
    if (button) button.disabled = true;
    try { await action(new FormData(form)); }
    catch (error) { errorToast(error); }
    finally { if (button) button.disabled = false; }
  });
}

function newProject() {
  if (deletingProjectId) return;
  try { requireSavedCanvas(); }
  catch (error) { errorToast(error); return; }
  projectRequest += 1;
  if (project) byId('project-select').value = project.id;
  const element = modal('新建项目', '<form class="form"><label>项目名称<input name="name" required maxlength="100" autofocus></label>'
    + '<div class="form-actions"><button type="submit" class="primary-btn">新建</button></div></form>');
  formSubmit(element.querySelector('form'), async data => {
    const leavingId = project?.id;
    await finishPendingEdits(leavingId);
    requireSavedCanvas();
    const name = data.get('name').trim();
    if (!name) throw new Error('请输入项目名称。');
    const request = {name};
    const created = await api('/api/projects','POST',request);
    projectList.unshift(created);
    await openProject(created.id);
    dialog.close();
    focusGoalInput();
  });
}

function renameProject() {
  if (!project || deletingProjectId) return;
  const {id,name} = project;
  const body = modal('重命名项目', '<form class="form"><label>项目名称<input name="name" required maxlength="100" autofocus value="' + esc(name) + '"></label>'
    + '<div class="form-actions"><button class="primary-btn" type="submit">保存</button></div></form>');
  const input = body.querySelector('input');
  input.select();
  formSubmit(body.querySelector('form'), async data => {
    const nextName = data.get('name').trim();
    if (!nextName) throw new Error('请输入项目名称。');
    if (project?.id !== id || deletingProjectId) return;
    await finishPendingEdits(id);
    if (project?.id !== id || !dialog.open || !input.isConnected) return;
    requireSavedCanvas();
    if (nextName !== project.name && !await save({...project,name:nextName},false)) return;
    if (project?.id !== id || !input.isConnected) return;
    dialog.close();
    byId('rename-project').focus();
  });
}

function projectDeleteLocked() {
  return !project || busy || Boolean(deletingProjectId) || directoryRequests.has(project.id) || pairingRunLocked();
}

function deleteProject() {
  if (projectDeleteLocked()) return;
  const {id,name} = project;
  projectRequest += 1;
  byId('project-select').value = id;
  const body = modal('删除项目', '<form class="form"><p class="modal-note">确定从工作区删除「' + esc(name) + '」？</p>'
    + '<p class="bridge-note warning" data-project-delete-error role="alert" hidden></p>'
    + '<div class="form-actions"><button class="outline-btn" type="button" data-project-delete-cancel autofocus>取消</button>'
    + '<button class="outline-btn project-delete-confirm" type="submit" data-project-delete>删除项目</button></div></form>');
  const cancel = body.querySelector('[data-project-delete-cancel]');
  const close = byId('close-modal');
  const feedback = body.querySelector('[data-project-delete-error]');
  cancel.onclick = () => dialog.close();
  formSubmit(body.querySelector('form'), async () => {
    if (project?.id !== id || projectDeleteLocked()) throw new Error('当前项目暂时无法删除。');
    deletingProjectId = id;
    feedback.hidden = true;
    cancel.disabled = close.disabled = true;
    renderControls();
    try {
      await finishPendingEdits(id);
      requireSavedCanvas();
      if (pairingRunLocked()) throw new Error('请先结束当前运行，再删除项目。');
      const {projects,selectedProjectId} = await api(route(id),'DELETE');
      const selected = projects.find(item => item.id === selectedProjectId);
      projectList = projects;
      dialog.close();
      activateProject(selected,null);
      if (selected) void refreshRun(selected.id);
      else byId('new-project').focus();
      toast('已删除项目。');
    } catch (error) {
      feedback.textContent = error.message;
      feedback.hidden = false;
    } finally {
      deletingProjectId = null;
      cancel.disabled = close.disabled = false;
      renderControls();
    }
  });
}

const syncStatusLabels = {
  off:'已关闭', idle:'待同步', pending:'等待浏览器', working:'同步中', synced:'已同步',
  incoming:'待确认云端版本', conflict:'有版本冲突', error:'同步出错',
};

function closeSyncPanel() {
  if (syncPanel) clearTimeout(syncPanel.timer);
  syncPanel = null;
}

function syncPanelOpen(panel) {
  return syncPanel === panel && dialog.open && project?.id === panel.id;
}

function syncProgressText(progress) {
  if (!progress || !Number.isInteger(progress.completedRounds) || !Number.isInteger(progress.maxRounds)) return '';
  const caption = Object.hasOwn(statusText, progress.status) ? statusText[progress.status] : '已记录';
  return caption + ' · 完成 ' + progress.completedRounds + ' / ' + progress.maxRounds + ' 轮';
}

function syncPreviewDetails({goal, roles}) {
  const assignments = (roles || []).map(role => {
    const node = project.nodes.find(item => item.id === role.nodeId);
    const name = role.matched !== false && node?.title ? node.title : providerNames[role.provider] || '会话';
    return '<li><div><strong>' + esc(name) + '</strong>'
      + (role.matched === false ? '<small class="sync-unmatched">未匹配本机会话</small>' : '')
      + '</div><p>' + (role.text ? esc(role.text) : '未填写分工') + '</p></li>';
  }).join('');
  return '<h4>项目目标</h4><p class="sync-preview-text">' + (goal ? esc(goal) : '未填写目标') + '</p>'
    + '<h4>会话分工</h4>' + (assignments ? '<ul class="sync-roles">' + assignments + '</ul>' : '<p class="modal-note">暂无会话分工。</p>');
}

function syncSettingsMarkup() {
  return '<section class="sync-settings" aria-labelledby="sync-title">'
    + '<div class="sync-heading"><h3 id="sync-title">项目云同步</h3><span class="bridge-chip" data-sync-status>检查中</span></div>'
    + '<p class="modal-note">仅同步项目目标、会话分工和运行轮次状态。使用同一 Google 账号、OAuth 客户端和同步密钥，可在另一台电脑手动同步同一项目。</p>'
    + '<label class="sync-toggle"><input type="checkbox" data-sync-enabled disabled>启用项目云同步</label>'
    + '<p class="modal-note" data-sync-message role="status"></p><p class="bridge-note" data-sync-feedback role="status" hidden></p>'
    + '<div class="sync-key" data-sync-key-box hidden><div><strong>项目同步密钥</strong><code data-sync-key></code></div>'
    + '<button type="button" class="outline-btn" data-sync-action="copy">' + icon('copy') + '复制密钥</button></div>'
    + '<details class="sync-key-option" data-sync-import hidden><summary>使用已有的同步密钥</summary>'
    + '<label>项目同步密钥<input type="text" data-sync-key-input autocomplete="off" spellcheck="false" maxlength="72" placeholder="粘贴另一台电脑的密钥"></label>'
    + '<p class="modal-note">留空时创建新密钥。</p></details>'
    + '<div class="sync-actions">'
    + '<button type="button" class="primary-btn" data-sync-action="authorize" hidden>授权并启用</button>'
    + '<button type="button" class="primary-btn" data-sync-action="sync" hidden>立即同步</button>'
    + '<button type="button" class="outline-btn" data-sync-action="cancel" hidden>取消授权</button>'
    + '<button type="button" class="text-btn" data-sync-action="check" hidden>重新检查</button>'
    + '<button type="button" class="text-btn" data-sync-action="ask-forget" hidden>清除本机同步授权</button></div>'
    + '<div class="sync-confirm" data-sync-confirm hidden><p class="modal-note" data-sync-forget-note></p>'
    + '<div class="sync-actions"><button type="button" class="outline-btn" data-sync-action="keep">保留授权</button>'
    + '<button type="button" class="outline-btn stop-btn" data-sync-action="forget">确认清除本机授权</button></div></div>'
    + '<p class="bridge-evidence" data-sync-progress hidden></p>'
    + '<section class="sync-preview" data-sync-preview hidden><h4 data-sync-preview-title>待确认的云端版本</h4>'
    + '<p class="modal-note" data-sync-preview-note></p>'
    + '<details data-sync-local><summary>查看本机目标与分工</summary><div class="sync-candidate" data-sync-local-preview></div></details>'
    + '<div class="sync-versions" role="radiogroup" aria-label="云端候选版本" data-sync-candidates></div>'
    + '<div class="sync-candidate" data-sync-cloud-preview hidden></div>'
    + '<div class="sync-actions"><button type="button" class="outline-btn" data-sync-action="local">保留本机版本</button>'
    + '<button type="button" class="primary-btn" data-sync-action="cloud" disabled>采用所选云端版本</button></div></section></section>';
}

function renderSyncPreview(panel, locked) {
  const state = panel.state;
  const wrapper = panel.body.querySelector('[data-sync-preview]');
  const preview = state?.preview;
  wrapper.hidden = !state?.enabled || !preview?.token || !preview.candidates?.length;
  if (wrapper.hidden) return;
  bridgeText(wrapper.querySelector('[data-sync-preview-title]'), state.status === 'conflict' ? '本机与云端有版本差异' : '待确认的云端版本');
  bridgeText(wrapper.querySelector('[data-sync-preview-note]'), state.localChanged
    ? '本机有尚未同步的改动。请比较目标和分工后选择版本。'
    : '查看云端版本后，可采用其中一个版本或保留本机版本。');
  const local = wrapper.querySelector('[data-sync-local-preview]');
  const localHtml = syncPreviewDetails({
    goal:project.goal,
    roles:project.nodes.filter(node => node.type === 'session').map(node => ({nodeId:node.id,provider:node.provider,text:node.text})),
  });
  if (local.dataset.content !== localHtml) {
    local.dataset.content = localHtml;
    local.innerHTML = localHtml;
  }
  const chosen = preview.candidates.find(candidate => candidate.id === panel.candidateId);
  const candidates = wrapper.querySelector('[data-sync-candidates]');
  const rows = preview.candidates.map((candidate, index) => {
    const date = receiptTime(candidate.date);
    return '<label class="sync-version"><input type="radio" name="sync-version" value="' + esc(candidate.id) + '"'
      + '><span>云端版本 ' + (index + 1) + '</span>'
      + (date ? '<small>' + esc(date) + '</small>' : '') + '</label>';
  }).join('');
  if (candidates.dataset.rows !== rows) {
    candidates.dataset.rows = rows;
    candidates.innerHTML = rows;
  }
  for (const input of candidates.querySelectorAll('input')) {
    input.checked = input.value === chosen?.id;
    input.disabled = locked;
  }
  const cloud = wrapper.querySelector('[data-sync-cloud-preview]');
  cloud.hidden = !chosen;
  if (chosen) {
    const progress = syncProgressText(chosen.progress);
    const details = syncPreviewDetails(chosen) + (progress ? '<h4>运行进度</h4><p class="sync-preview-text">' + esc(progress) + '</p>' : '');
    if (cloud.dataset.content !== details) {
      cloud.dataset.content = details;
      cloud.innerHTML = details;
    }
  }
  wrapper.querySelector('[data-sync-action=local]').disabled = locked;
  wrapper.querySelector('[data-sync-action=cloud]').disabled = locked || !chosen;
}

function renderSyncPanel(panel) {
  if (!syncPanelOpen(panel)) return;
  const root = panel.body;
  const state = panel.state;
  const ready = state?.available === true;
  const linked = ready && state.configured && Boolean(state.key);
  const pending = state?.status === 'pending' || panel.actions.has('authorize');
  const working = state?.status === 'working' || panel.actions.has('sync') || panel.actions.has('resolve');
  const busy = panel.actions.size > 0 || working;
  const action = name => root.querySelector('[data-sync-action="' + name + '"]');
  const badge = root.querySelector('[data-sync-status]');
  bridgeText(badge, !state ? '检查中' : !ready ? '当前不可用'
    : pending ? '等待浏览器' : working ? '同步中' : syncStatusLabels[state.status] || '已关闭');
  badge.dataset.tone = pending || ['conflict','error','incoming'].includes(state?.status) ? 'waiting'
    : state?.status === 'synced' ? 'ready' : 'idle';

  const toggle = root.querySelector('[data-sync-enabled]');
  toggle.checked = linked && state.enabled === true;
  toggle.disabled = !linked || busy || pending;
  const message = pending && state?.status !== 'pending' ? '正在准备系统浏览器授权…'
    : working && state?.status !== 'working' ? '正在处理项目同步…'
      : state?.message || (!state ? '正在读取本机同步状态…'
        : !ready ? '请在支持项目云同步的 Windows 桌面程序使用此功能。'
          : pending ? '请在系统浏览器完成 Google 授权。'
            : !linked ? '首次授权将在本机选择桌面应用 OAuth 配置。'
              : state.enabled ? '同步由你手动发起。' : '已关闭同步。');
  bridgeText(root.querySelector('[data-sync-message]'), message);
  bridgeFeedback(root.querySelector('[data-sync-feedback]'), panel.feedback, panel.warning);

  const keyBox = root.querySelector('[data-sync-key-box]');
  keyBox.hidden = !linked;
  bridgeText(keyBox.querySelector('[data-sync-key]'), linked ? state.key : '');
  root.querySelector('[data-sync-import]').hidden = !ready || !!state?.key || pending;
  root.querySelector('[data-sync-key-input]').disabled = busy;
  action('authorize').hidden = !ready || pending || (linked && state.status !== 'error');
  action('authorize').disabled = busy;
  bridgeText(action('authorize'), linked ? '重新授权并启用' : '授权并启用');
  action('sync').hidden = !linked || !state.enabled || pending;
  action('sync').disabled = busy;
  action('cancel').hidden = !ready || !pending;
  action('cancel').disabled = panel.actions.has('cancel');
  action('check').hidden = !state || (!ready && !state.message);
  action('check').disabled = busy;
  action('ask-forget').hidden = !ready || pending || (!state.key && !state.configured && state.status !== 'error');
  action('ask-forget').disabled = busy;
  root.querySelector('[data-sync-confirm]').hidden = action('ask-forget').hidden || !panel.confirm;
  bridgeText(root.querySelector('[data-sync-forget-note]'), linked ? '请先复制密钥，以便重新关联已同步的云端版本。' : '将移除本机保存的同步授权。');
  action('forget').disabled = busy;

  const progress = root.querySelector('[data-sync-progress]');
  const progressLabel = syncProgressText(state?.progress);
  progress.hidden = !progressLabel;
  bridgeText(progress, progressLabel ? '同步进度 · ' + progressLabel : '');
  renderSyncPreview(panel, busy || pending);
}

function queueSyncRefresh(panel) {
  clearTimeout(panel.timer);
  if (syncPanelOpen(panel) && ['pending','working'].includes(panel.state?.status)) {
    panel.timer = setTimeout(() => { void refreshCloudSync(panel); }, 950);
  }
}

function acceptSyncState(panel, state) {
  if (panel.state?.preview?.token !== state.preview?.token) panel.candidateId = '';
  panel.state = state;
  renderSyncPanel(panel);
  queueSyncRefresh(panel);
}

async function refreshCloudSync(panel) {
  const revision = ++panel.revision;
  let state;
  try { state = await api(route(panel.id) + '/sync'); }
  catch (error) {
    state = {available:false,configured:false,enabled:false,status:'off',key:null,
      message:error.status === 404 ? '' : error.message};
  }
  if (syncPanelOpen(panel) && revision === panel.revision) acceptSyncState(panel, state);
}

function syncFeedback(panel, message, warning = false) {
  panel.feedback = message;
  panel.warning = warning;
  renderSyncPanel(panel);
}

async function copySyncKey(panel) {
  const key = panel.state?.key;
  if (!key) return;
  try {
    await navigator.clipboard.writeText(key);
    syncFeedback(panel,'已复制项目同步密钥。');
  } catch {
    if (!syncPanelOpen(panel)) return;
    const range = document.createRange();
    range.selectNodeContents(panel.body.querySelector('[data-sync-key]'));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    syncFeedback(panel,'已选中项目同步密钥，按 Ctrl+C 复制。');
  }
}

async function runSyncAction(panel, request) {
  const action = request.action;
  if (!syncPanelOpen(panel) || panel.actions.has(action)
      || (panel.actions.size && !(action === 'cancel' && panel.actions.has('authorize')))) return;
  const revision = ++panel.revision;
  const version = viewVersion;
  panel.actions.add(action);
  panel.confirm = false;
  clearTimeout(panel.timer);
  syncFeedback(panel,'');
  try {
    if (action === 'sync' || action === 'resolve') {
      const pending = pendingSaves.get(panel.id);
      if ((pending && !await pending) || byId('save-status').classList.contains('unsaved')) throw new Error('请先保存本机画布。');
      if (!syncPanelOpen(panel) || revision !== panel.revision) return;
    }
    const state = await api(route(panel.id) + '/sync','POST',request);
    if (action === 'resolve' && request.choice === 'cloud' && !state.preview
        && version === viewVersion && project?.id === panel.id) {
      const saved = pendingSaves.get(panel.id);
      if (saved) await saved;
      const updated = await api(route(panel.id));
      if (version === viewVersion && project?.id === panel.id && !pendingSaves.has(panel.id)
          && !byId('save-status').classList.contains('unsaved')) {
        project = updated;
        renderProject(true);
      }
    }
    if (!syncPanelOpen(panel) || revision !== panel.revision) return;
    if (action === 'forget') panel.body.querySelector('[data-sync-key-input]').value = '';
    acceptSyncState(panel,state);
  } catch (error) {
    if (syncPanelOpen(panel) && revision === panel.revision) syncFeedback(panel,error.message,true);
  } finally {
    panel.actions.delete(action);
    if (syncPanelOpen(panel)) {
      renderSyncPanel(panel);
      queueSyncRefresh(panel);
    }
  }
}

function installSyncControls(body) {
  const panel = {id:project.id,body,state:null,candidateId:'',revision:0,timer:null,actions:new Set(),
    confirm:false,feedback:'',warning:false};
  syncPanel = panel;
  body.querySelector('[data-sync-enabled]').onchange = event => {
    void runSyncAction(panel,{action:'enable',enabled:event.target.checked});
  };
  body.querySelector('[data-sync-candidates]').onchange = event => {
    if (!event.target.matches('input[name=sync-version]')) return;
    panel.candidateId = event.target.value;
    renderSyncPanel(panel);
  };
  body.onclick = event => {
    const button = event.target.closest('[data-sync-action]');
    if (!button || !syncPanelOpen(panel)) return;
    const action = button.dataset.syncAction;
    if (action === 'check') { void refreshCloudSync(panel); return; }
    if (action === 'copy') { void copySyncKey(panel); return; }
    if (action === 'ask-forget' || action === 'keep') {
      panel.confirm = action === 'ask-forget';
      renderSyncPanel(panel);
      return;
    }
    if (action === 'authorize') {
      const input = body.querySelector('[data-sync-key-input]');
      const key = !panel.state?.key ? input.value.trim().toLowerCase() : '';
      if (key && !/^[0-9a-f]{32}$/u.test(key)) {
        syncFeedback(panel,'请输入 32 位十六进制同步密钥。',true);
        input.focus();
        return;
      }
      void runSyncAction(panel,{action,selectClient:panel.state?.configured !== true,...(key && {key})});
      return;
    }
    if (action === 'local' || action === 'cloud') {
      const preview = panel.state?.preview;
      if (!preview?.token || (action === 'cloud' && !preview.candidates.some(candidate => candidate.id === panel.candidateId))) return;
      void runSyncAction(panel,{action:'resolve',token:preview.token,choice:action,
        ...(action === 'cloud' && {candidateId:panel.candidateId})});
      return;
    }
    if (action === 'forget' && !panel.confirm) return;
    if (['cancel','sync','forget'].includes(action)) void runSyncAction(panel,{action});
  };
  renderSyncPanel(panel);
  void refreshCloudSync(panel);
}

function settings({ resumeAntigravity = false } = {}) {
  if (!project) return;
  const id = project.id;
  const element = modal('项目设置', '<form class="form"><label>项目名称<input name="name" required maxlength="100" value="' + esc(project.name)
    + '"></label><label>上下文摘要<textarea name="context" maxlength="12000">' + esc(project.context)
    + '</textarea></label><label>轮次上限<input name="rounds" type="number" min="1" max="100" value="' + project.maxRounds
    + '" required></label><label>超时秒数<input name="seconds" type="number" min="1" max="3600" value="' + project.timeoutSeconds
    + '" required></label><div class="form-actions"><button type="submit" class="primary-btn">保存</button></div></form>'
    + '<section class="bridge-setup" data-ag-project-settings-panel><h3>反重力工作区</h3>'
    + '<p>选择反重力项目使用的文件夹。该画布项目的新配对会沿用这个目录。</p>'
    + '<div class="bridge-workspace-path"><code data-ag-project-path tabindex="0" aria-label="项目的反重力工作区路径"></code>'
    + '<button type="button" class="outline-btn" data-ag-project-pick>' + icon('folder') + '选择文件夹</button></div>'
    + '<p class="bridge-note" data-ag-project-note role="status" hidden></p></section>'
    + syncSettingsMarkup());
  dialog.classList.add('project-settings-modal');
  formSubmit(element.querySelector('form'), async data => {
    if (syncPanel?.actions.has('resolve')) throw new Error('请等候本次版本处理完成。');
    if (await save({ ...project, name:data.get('name'), context:data.get('context'), maxRounds:Number(data.get('rounds')), timeoutSeconds:Number(data.get('seconds')) }, true)) dialog.close();
  });
  installSyncControls(element);
  const workspace = element.querySelector('[data-ag-project-settings-panel]');
  const picker = workspace.querySelector('[data-ag-project-pick]');
  const notice = workspace.querySelector('[data-ag-project-note]');
  let choosing = false;
  const current = () => dialog.open && project?.id === id && element.contains(workspace);
  function paintWorkspace() {
    if (!current()) return;
    bridgeText(workspace.querySelector('[data-ag-project-path]'), bridgeState.antigravityWorkspace || '尚未设置');
    picker.disabled = bridgeState.available !== true || choosing || pairingRunLocked();
    picker.title = pairingRunLocked() ? '请先结束本项目的运行或处理待重试任务。'
      : bridgeState.available === false ? '请在支持配对的 Windows 桌面程序使用。' : '';
  }
  picker.onclick = async () => {
    if (!current() || picker.disabled) return;
    choosing = true;
    paintWorkspace();
    bridgeFeedback(notice, '正在选择反重力工作区…');
    try {
      const result = await api(route(id) + '/bridge', 'POST', { action:'antigravity-set-workspace' });
      if (!current()) return;
      if (result.canceled) {
        bridgeFeedback(notice, '');
        return;
      }
      const status = await refreshBridge(id);
      if (!current()) return;
      if (status?.error) throw new Error(status.error);
      if (resumeAntigravity) await connections({ pairAntigravity:true });
      else bridgeFeedback(notice, '已保存反重力工作区。');
    } catch (error) {
      if (current()) bridgeFeedback(notice, error.message, true);
    } finally {
      choosing = false;
      paintWorkspace();
    }
  };
  paintWorkspace();
  void refreshBridge(id).then(paintWorkspace);
  if (resumeAntigravity) workspace.scrollIntoView({ block:'nearest' });
}

const probeStates = {
  waiting: ['等待领取', 'waiting'],
  claimed: ['等待回传', 'waiting'],
  passed: ['测试通过', 'done'],
  unexpected: ['回执标记不符', 'failed'],
  failed: ['测试失败', 'failed'],
  'timed-out': ['测试超时', 'failed'],
  cancelled: ['已取消', 'idle'],
};

function probePending(connection) {
  return ['waiting', 'claimed'].includes(connection?.probe?.status);
}

function bridgeField(nodeId, name, label, placeholder) {
  const errorId = 'pair-error-' + name + '-' + nodeId;
  return '<div class="bridge-field" data-manual-field="' + name + '"><label>' + label + '<input name="' + name + '" placeholder="' + placeholder
    + '" aria-describedby="' + esc(errorId) + '" autocomplete="off" spellcheck="false"></label>'
    + (name === 'executable' ? '<button type="button" class="text-btn" data-pick-codex hidden>' + icon('folder') + '浏览 codex.exe</button>' : '')
    + '<p id="' + esc(errorId) + '" data-field-error role="alert" hidden></p></div>';
}

function connectionCard(node) {
  const codex = node.provider === 'codex';
  const provider = providerNames[node.provider];
  const title = node.title || provider;
  const detailsId = 'connection-details-' + esc(node.id);
  const collapsed = collapsedConnectionCards.has(node.id);
  const steps = [['package', '配对配置'], ['plugin', '插件登记']];
  if (!codex) steps.push(['sidecar', 'Sidecar']);
  steps.push(['guard', '回合工具检查'], ['probe', '测试回执']);
  return '<section class="bridge-node" data-connection-node="' + esc(node.id) + '">'
    + '<div class="bridge-node-head"><span class="side-icon ' + (codex ? '' : 'green') + '">' + icon(node.provider)
    + '</span><div><h3>' + esc(title) + '</h3>' + (title !== provider ? '<span>' + provider + '</span>' : '') + '</div>'
    + '<span class="bridge-chip" data-connection-state></span>'
    + '<button type="button" class="icon-btn bridge-node-toggle" data-toggle-connection-card aria-controls="' + detailsId
    + '" aria-expanded="' + !collapsed + '" title="' + (collapsed ? '展开详情' : '收起详情')
    + '" aria-label="' + (collapsed ? '展开' : '收起') + '「' + esc(title) + '」详情">' + icon('chevron') + '</button></div>'
    + '<div class="bridge-node-details" data-connection-details id="' + detailsId + '"' + (collapsed ? ' hidden' : '') + '>'
    + '<ol class="bridge-steps" aria-label="会话接入步骤">' + steps.map(([key, label]) => '<li data-step="' + key
      + '"><span>' + label + '</span><small></small></li>').join('') + '</ol>'
    + '<p class="bridge-evidence" data-evidence hidden></p>'
    + '<p class="bridge-probe-message" data-probe-message role="status" hidden></p>'
    + '<p class="bridge-evidence" data-probe-evidence hidden></p>'
    + '<p class="bridge-next-note" data-probe-recovery hidden></p>'
    + (codex ? '' : '<section class="bridge-setup" data-ag-setup hidden>'
      + '<h4>1. 反重力工作区</h4>'
      + '<div class="bridge-setup-actions"><button type="button" class="outline-btn" data-ag-project-settings>'
      + icon('settings') + '设置项目工作区</button>'
      + '<button type="button" class="outline-btn" data-ag-use-project-workspace hidden>使用项目工作区</button></div>'
      + '<div data-ag-workspace hidden><div class="bridge-workspace-path"><code tabindex="0" aria-label="反重力工作区路径"></code>'
      + '<button type="button" class="text-btn" data-ag-copy-workspace>' + icon('copy') + '复制路径</button></div>'
      + '<p>若反重力里已打开此项目，直接回到其中的目标会话。新项目可点「New Project → Add Folder」，粘贴路径选中目录，再点「Create」。如有提示，请在反重力中确认信任并启用本次插件。</p>'
      + '<div class="bridge-setup-actions"><button type="button" class="outline-btn" data-ag-open>打开反重力</button></div></div></section>')
    + '<section class="bridge-registration" data-registration hidden>'
    + '<div class="bridge-registration-head"><h4>' + (codex ? '会话确认短语' : '2. 登记要配对的会话') + '</h4><span data-registration-expiry></span></div>'
    + '<ol data-registration-guide>' + (codex
      ? '<li>按配对目录中的《如何安装》加载插件，并在 Codex 中人工信任本次 Hook。</li><li>回到要连接的已有会话，发送下面的完整短语。登记状态会自动更新。</li>'
      : '<li>在该反重力项目打开要配对的会话，粘贴并发送完整短语。画布收到插件回执后会更新状态。</li>')
    + '</ol>'
    + '<div class="bridge-phrase" data-registration-phrase><code tabindex="0"></code>'
    + '<button type="button" class="outline-btn" data-copy-registration>' + icon('copy') + '复制确认短语</button></div>'
    + '<p data-registration-expired hidden>' + (codex
      ? '请重新生成配对包，并在目标会话发送新的确认短语。'
      : '请撤销这条过期邀请，再选择「反重力」重新配对。') + '</p></section>'
    + (codex ? '' : '<section class="bridge-setup" data-ag-wake hidden>'
      + '<h4 data-ag-wake-heading>3. 启用会话唤醒</h4>'
      + '<p data-ag-wake-help></p><p class="bridge-note warning" data-ag-wake-error role="status" hidden></p>'
      + '<div class="bridge-setup-actions"><button type="button" class="outline-btn" data-ag-setup-sidecar>安装并启用唤醒</button>'
      + '<button type="button" class="text-btn" data-ag-check>' + icon('activity') + '检查连接状态</button></div></section>')
    + '<div class="bridge-actions">' + (codex ? '<button type="button" class="outline-btn" data-rebind-codex hidden>更换 Codex 程序</button>' : '')
    + '<button type="button" class="outline-btn" data-pair>生成配对包</button>'
    + (codex ? '<button type="button" class="outline-btn" data-open-setup hidden>打开配对目录</button>'
      + '<button type="button" class="outline-btn" data-test-workspace hidden>创建隔离工作区</button>' : '')
    + '<button type="button" class="outline-btn" data-probe hidden>发送测试消息</button>'
    + '<button type="button" class="text-btn" data-cancel-probe hidden>取消测试</button>'
    + '<button type="button" class="text-btn" data-disconnect hidden>断开配对</button></div>'
    + (codex ? '<section class="bridge-result" data-test-workspace-result hidden>'
    + '<div class="bridge-workspace-path"><code tabindex="0" aria-label="隔离工作区路径"></code>'
    + '<button type="button" class="text-btn" data-copy-workspace>' + icon('copy') + '复制路径</button></div>'
    + '<p data-test-workspace-guide>在 Codex 打开这个工作区，信任工作区并审核、信任画布钩子，再发送上方确认短语。</p></section>' : '')
    + '<p class="bridge-next-note" data-bridge-next role="status" hidden></p>'
    + '<p class="bridge-note" data-card-feedback role="status" hidden></p>'
    + '<form class="form bridge-form" novalidate hidden>'
    + '<p class="bridge-next-note" data-pair-warning hidden>重新生成会换用新的配对凭据。请在同一会话加载新配对包并重新登记。</p>'
    + (codex ? '<p class="bridge-next-note" data-rebind-guide hidden>留空可查找当前运行的 Codex 商店版，也可指定 codex.exe。更新后沿用已登记会话和配对包。</p>' : '')
    + (codex ? bridgeField(node.id, 'executable', 'Codex 程序路径', '留空可自动查找 Codex') : '')
    + '<p class="bridge-note" data-form-feedback role="status" tabindex="-1" hidden></p>'
    + '<div class="form-actions"><button type="button" class="outline-btn" data-cancel-pair>取消</button>'
    + '<button type="submit" class="primary-btn">' + (codex ? '生成并打开目录' : '更新配对插件') + '</button></div></form>'
    + '<details class="bridge-result" data-bundle hidden><summary>查看 UUID 和配置路径</summary><div class="bridge-result-content">'
    + '<div data-conversation hidden><span>会话 UUID</span><code></code></div>'
    + '<div data-directory hidden><span>配置目录</span><code></code></div>'
    + '<div class="bridge-start-command" data-start-command hidden><span>发起协作短语</span>'
    + '<div class="bridge-workspace-path"><code tabindex="0" aria-label="发起协作短语"></code>'
    + '<button type="button" class="text-btn" data-copy-start-command>' + icon('copy') + '复制发起短语</button></div>'
    + '<p>在已配对的宿主会话发送此短语，再回到画布确认请求。</p></div>'
    + '</div></details></div></section>';
}

function bridgeText(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

function showBridgeValue(element, value) {
  element.hidden = !value;
  bridgeText(element.querySelector('code'), value);
}

function setBridgeStep(card, key, label, tone) {
  const step = card.querySelector('[data-step="' + key + '"]');
  step.dataset.tone = tone;
  bridgeText(step.querySelector('small'), label);
}

function receiptTime(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? fmt(value, dateTime) : '';
}

function paintRegistration(card, registration) {
  const element = card.querySelector('[data-registration]');
  element.hidden = !registration;
  const phrase = element.querySelector('[data-registration-phrase]');
  if (!registration) {
    bridgeText(phrase.querySelector('code'), '');
    return;
  }
  const { command, expiresAt, expired } = registration;
  const expiry = receiptTime(expiresAt);
  bridgeText(element.querySelector('[data-registration-expiry]'), expired ? '已过期' : expiry ? '有效期至 ' + expiry : '');
  element.dataset.expired = String(expired);
  element.querySelector('[data-registration-guide]').hidden = expired;
  element.querySelector('[data-registration-expired]').hidden = !expired;
  phrase.hidden = expired || !command;
  bridgeText(phrase.querySelector('code'), expired ? '' : command || '');
}

function paintConnectionCard(card, node, panel, active, anyProbe) {
  const item = connectionStatus(node);
  const connection = item.connection;
  const directory = connection?.directory || panel.directories.get(node.id) || '';
  const registration = item.registration;
  const antigravity = node.provider === 'antigravity';
  const sharedAntigravity = antigravity && connection?.sharedAntigravity === true;
  const workspace = connection?.workspace || '';
  paintRegistration(card, item.needsUpdate || (antigravity && !workspace && !registration?.expired) ? null : registration);
  const probe = connection?.probe;
  const [probeLabel, probeTone] = probeStates[probe?.status] || ['待测试', 'idle'];
  const shownProbeLabel = probe?.status === 'waiting' ? waitingCaption(probe)
    : probe?.status === 'claimed' && probe.completeToolCheckedAt ? completeToolWaiting
      : probe?.status === 'claimed' && probe.claimedAt ? '已领取，等待回传' : probeLabel;
  const badge = card.querySelector('[data-connection-state]');
  bridgeText(badge, item.needsUpdate && !item.executableUnavailable ? '配对包待更新' : item.label);
  badge.dataset.tone = item.tone;
  setBridgeStep(card, 'package', directory ? '已生成' : connection ? '已有配对' : '待生成', directory || connection ? 'done' : 'idle');
  const registrationStep = registration?.expired ? '短语过期' : registration ? '待确认' : '待登记';
  setBridgeStep(card, 'plugin', connection?.pluginSeen ? '已登记' : registrationStep,
    connection?.pluginSeen ? 'done' : registration?.expired ? 'failed' : connection ? 'waiting' : 'idle');
  if (sharedAntigravity) {
    const dispatch = connection.sidecarSeen ? ['可派发', 'done']
      : connection.sidecarSetupError ? ['准备失败', 'failed']
        : connection.sidecarInstalled ? ['可排队', 'waiting']
          : connection.sidecarPreparing ? ['正在准备', 'waiting'] : ['未启用', 'idle'];
    const step = card.querySelector('[data-step=sidecar]');
    bridgeText(step.querySelector('span'), '自动派发');
    step.title = connection.sidecarInstalled && !connection.sidecarSeen
      ? '可以提交测试或任务，反重力就绪后会接收。' : '';
    setBridgeStep(card, 'sidecar', ...dispatch);
  } else if (antigravity) {
    const sidecar = connection?.sidecarSeen ? '在线' : connection?.sidecarInstalled ? '已启用，等待在线' : '未连接';
    setBridgeStep(card, 'sidecar', sidecar, connection?.sidecarSeen ? 'done' : connection ? 'waiting' : 'idle');
  }
  const guardVerified = !item.needsUpdate && probe?.status === 'passed' && probe.guarded === true;
  const guardClaimed = probe?.guardCheckedAt && probe.claimedAt;
  const guardMissing = !item.needsUpdate && !!connection && !guardClaimed && probe?.guarded !== true
    && probe?.timeoutStage !== 'command' && ['timed-out', 'failed', 'passed'].includes(probe?.status);
  const [guardLabel, guardTone] = !connection ? ['待配对', 'idle']
    : item.needsUpdate ? ['待更新', 'waiting']
      : guardVerified ? ['自检已验证', 'done']
        : guardClaimed ? ['领取已核对', 'done']
          : guardMissing ? [probe?.guardCheckedAt ? '未收到领取证明' : '未收到证明', 'failed']
            : probe?.guardCheckedAt ? ['待领取证明', 'waiting'] : ['待自检验证', 'idle'];
  setBridgeStep(card, 'guard', guardLabel, guardTone);
  setBridgeStep(card, 'probe', shownProbeLabel, probeTone);
  const claimed = receiptTime(connection?.evidence?.lastClaimedAt);
  const completed = receiptTime(connection?.evidence?.lastCompletedAt);
  const evidence = card.querySelector('[data-evidence]');
  evidence.hidden = !connection?.pluginSeen;
  bridgeText(evidence, claimed || completed
    ? ['会话回执（含自检）', claimed && '领取 ' + claimed, completed && '回传 ' + completed].filter(Boolean).join(' · ')
    : '会话回执 · 暂无领取或回传记录');
  evidence.title = '会话回执包含自检。项目任务的逐轮回执可在右侧协作进度中查看。';
  const probeMessage = card.querySelector('[data-probe-message]');
  const verifiedAt = guardVerified && receiptTime(probe.endedAt);
  const wakeConfirmedAt = receiptTime(probe?.wakeConfirmedAt);
  const guardAt = receiptTime(probe?.guardCheckedAt);
  const claimToolAt = receiptTime(probe?.claimToolCheckedAt);
  const probeClaimedAt = receiptTime(probe?.claimedAt);
  const completeToolAt = receiptTime(probe?.completeToolCheckedAt);
  const progress = [
    wakeConfirmedAt && 'Sidecar 确认 ' + wakeConfirmedAt,
    guardAt && '目标回合核对 ' + guardAt,
    claimToolAt && '领取工具核对 ' + claimToolAt,
    probeClaimedAt && '本次领取 ' + probeClaimedAt,
    completeToolAt && '回传工具核对 ' + completeToolAt,
    verifiedAt && '自检工具检查回执 · ' + verifiedAt,
  ].filter(Boolean).join(' · ');
  const progressElement = card.querySelector('[data-probe-evidence]');
  progressElement.hidden = !progress;
  bridgeText(progressElement, progress);
  const checkingTool = shownProbeLabel === claimToolWaiting || shownProbeLabel === completeToolWaiting;
  const detail = checkingTool ? shownProbeLabel + '。' : probe?.message || (shownProbeLabel === sidecarConfirmedLabel
    ? sidecarWaitingDetail : probe?.status === 'waiting' && probe.guardCheckedAt ? '目标回合已核对，等待领取。' : '');
  probeMessage.hidden = !detail;
  probeMessage.dataset.tone = probeTone;
  bridgeText(probeMessage, detail);
  const recoveryElement = card.querySelector('[data-probe-recovery]');
  const legacyGuardHint = guardMissing && !probe?.guardCheckedAt && (node.provider === 'codex'
    ? '未收到回合证明。请确认已加载新配对包，并在 Codex 中信任对应钩子。'
    : '未收到回合证明。请确认目标项目已加载新配对包并启用了对应钩子。');
  const recovery = (probe?.status === 'unexpected' ? '重新发送测试消息，让目标会话原样回传本次标记。'
    : timeoutGuidance(probe?.timeoutStage,node.provider,true)) || legacyGuardHint || '';
  recoveryElement.hidden = !recovery;
  bridgeText(recoveryElement, recovery);
  const feedback = card.querySelector('[data-card-feedback]');
  if (probe && !probePending(connection) && feedback.textContent === bridgeMessages.probe[1]) {
    bridgeFeedback(feedback, '');
  }
  const bundle = card.querySelector('[data-bundle]');
  bundle.hidden = !connection && !directory;
  showBridgeValue(bundle.querySelector('[data-conversation]'), connection?.conversationId || '');
  showBridgeValue(bundle.querySelector('[data-directory]'), directory);
  const startCommand = typeof connection?.startCommand === 'string' ? connection.startCommand : '';
  showBridgeValue(bundle.querySelector('[data-start-command]'), startCommand);
  bridgeText(bundle.querySelector('summary'), startCommand ? '查看会话信息和发起短语' : '查看 UUID 和配置路径');

  const busy = panel.busyNodes.has(node.id);
  const locked = active || !bridgeState.available || busy;
  const pairingLocked = locked || pairingRunLocked();
  const reason = pairingRunLocked() ? '请先结束本项目的运行或处理待重试任务。' : '';
  const identity = card.querySelector('[data-identity-setup]');
  if (identity) identity.disabled = !bridgeState.available || busy;
  const form = card.querySelector('form');
  const rebind = card.querySelector('[data-rebind-codex]');
  if (rebind) {
    const repairing = canRepairRetryTarget(node.id);
    rebind.hidden = !canRebindCodex(connection);
    rebind.disabled = locked || (!repairing && pairingRunLocked()) || anyProbe;
    rebind.title = (!repairing && reason) || (anyProbe ? '请等候本项目的会话自检结束。' : '');
    rebind.classList.toggle('bridge-primary', Boolean(item.executableUnavailable));
    const picker = form.querySelector('[data-pick-codex]');
    picker.hidden = !bridgeState.canPickCodex;
    picker.disabled = form.dataset.mode === 'rebind' ? rebind.disabled : pairingLocked || anyProbe;
  }
  card.querySelector('[data-pair-warning]').hidden = !connection || form.dataset.mode === 'rebind';
  const pair = card.querySelector('[data-pair]');
  pair.hidden = !connection || connection.roster === true || (node.provider === 'codex' && !item.needsUpdate);
  pair.disabled = pairingLocked || probePending(connection);
  pair.title = reason;
  pair.classList.toggle('bridge-secondary', !!connection && !registration?.expired && !item.needsUpdate);
  bridgeText(pair, item.needsUpdate ? '更新配对包' : connection ? '重新生成配对包' : '生成配对包');
  form.querySelector('[type=submit]').disabled = form.dataset.mode === 'rebind' ? rebind?.hidden || rebind?.disabled : pair.disabled;
  const open = card.querySelector('[data-open-setup]');
  if (open) {
    open.hidden = !directory;
    open.disabled = !bridgeState.available || busy;
  }
  const createWorkspace = card.querySelector('[data-test-workspace]');
  if (createWorkspace) {
    createWorkspace.hidden = !directory || !registration?.command || registration.expired || item.needsUpdate;
    createWorkspace.disabled = pairingLocked || probePending(connection);
    createWorkspace.title = reason;
  }
  if (antigravity) {
    const setup = card.querySelector('[data-ag-setup]');
    setup.hidden = !directory || item.needsUpdate || Boolean(registration?.expired);
    showBridgeValue(card.querySelector('[data-ag-workspace]'), workspace);
    const projectSettings = setup.querySelector('[data-ag-project-settings]');
    projectSettings.hidden = Boolean(workspace);
    projectSettings.disabled = pairingLocked;
    const useWorkspace = setup.querySelector('[data-ag-use-project-workspace]');
    useWorkspace.hidden = !registration || Boolean(workspace) || !bridgeState.antigravityWorkspace;
    useWorkspace.disabled = pairingLocked || probePending(connection);
    card.querySelector('[data-ag-open]').disabled = !bridgeState.available || busy;
    const wake = card.querySelector('[data-ag-wake]');
    const dispatchNeedsSetup = !connection?.sidecarSeen
      && (!connection?.sidecarInstalled || connection?.sidecarSetupError) && !connection?.sidecarPreparing;
    wake.hidden = setup.hidden || !workspace || (sharedAntigravity && !dispatchNeedsSetup);
    const install = wake.querySelector('[data-ag-setup-sidecar]');
    install.hidden = Boolean(connection?.sidecarSeen);
    install.disabled = pairingLocked || probePending(connection);
    bridgeText(wake.querySelector('[data-ag-wake-heading]'), sharedAntigravity ? '自动派发' : '3. 启用会话唤醒');
    bridgeText(wake.querySelector('[data-ag-wake-help]'), sharedAntigravity
      ? '会话已接入。启用自动派发后，测试或任务可先提交，由反重力在就绪后接收。'
      : '唤醒组件上线后，画布才能向此会话自动派发任务。若已启用但一直等待在线，可点「修复唤醒」并检查连接状态。');
    bridgeFeedback(wake.querySelector('[data-ag-wake-error]'), sharedAntigravity ? connection.sidecarSetupError || '' : '', true);
    bridgeText(install, sharedAntigravity ? connection.sidecarSetupError ? '重试自动派发' : '启用自动派发'
      : connection?.sidecarInstalled ? '修复唤醒' : '安装并启用唤醒');
    wake.querySelector('[data-ag-check]').disabled = panel.refreshing;
  } else {
    const workspaceResult = card.querySelector('[data-test-workspace-result]');
    const testWorkspace = panel.workspaces.get(node.id);
    showBridgeValue(workspaceResult, testWorkspace && testWorkspace.directory === directory ? testWorkspace.path : '');
    workspaceResult.querySelector('[data-test-workspace-guide]').hidden = createWorkspace.hidden;
  }
  const test = card.querySelector('[data-probe]');
  test.hidden = !connection?.pluginSeen || probePending(connection);
  test.disabled = locked || anyProbe || !item.probeReady;
  test.title = item.label === '程序路径已失效' ? '请重新选择有效的 Codex 程序。'
    : !item.probeReady ? sharedAntigravity ? '请先启用自动派发。' : '请先登记插件并连接所需的 Sidecar。'
    : active ? '请在当前运行结束后测试。' : anyProbe ? '请等候正在进行的测试。' : '';
  const next = card.querySelector('[data-bridge-next]');
  next.hidden = !connection || (antigravity && !item.needsUpdate) || (!!registration && !item.needsUpdate);
  bridgeText(next, item.executableUnavailable ? (canRebindCodex(connection)
    ? '当前配对记录里的 Codex 程序路径已失效。更换程序后可继续使用原会话。'
    : '原路径已失效。请从左侧的「开始配对」重新登记。')
    : item.needsUpdate ? '需要更新配对包。旧包可继续发送仅含随机标记的连接测试。'
    : !connection?.pluginSeen ? '按配对目录中的说明加载插件，在 Codex 中信任本次 Hook，再回到原会话登记。'
      : '测试只发送一个随机标记，用于验证当前会话的领取和回传。');
  const stop = card.querySelector('[data-cancel-probe]');
  stop.hidden = !probePending(connection);
  stop.disabled = !bridgeState.available || busy;
  const disconnect = card.querySelector('[data-disconnect]');
  disconnect.hidden = !connection;
  bridgeText(disconnect, isEnrolled(connection) ? '删除会话' : connection?.roster && registration ? '撤销邀请' : '断开配对');
  disconnect.disabled = pairingLocked || probePending(connection);
  disconnect.title = reason;
}

function pairingRunLocked() {
  return ['running', 'paused'].includes(latestRun?.status) ||
    (latestRun?.mode === 'real' && latestRun.retryable === true);
}

function canRepairRetryTarget(nodeId) {
  const run = latestRun;
  if (run?.mode !== 'real' || run.status !== 'failed' || run.retryable !== true) return false;
  const pending = new Set(run.retryTaskIds ?? [run.activeTaskId]);
  return run.tasks.some(task => {
    if (!pending.has(task.id) || task.to.provider !== 'codex') return false;
    const target = project?.nodes.find(node => node.id === task.to.id);
    return (sessionConnectionId(target) || sessionConnectionId(task.to)) === nodeId;
  });
}

function connectionPanelNodes() {
  return connectionRecords().filter(connection => connection.provider === 'antigravity'
    || (connection.provider === 'codex' && connection.pluginSeen)).map(connection => ({
    id:connection.nodeId, provider:connection.provider, title:sessionTitle(connection),
  }));
}

function paintConnections() {
  if (!connectionPanel || !dialog.open || connectionPanel.id !== project?.id) return;
  const panel = connectionPanel;
  const { body } = panel;
  const active = ['running', 'paused'].includes(latestRun?.status);
  const anyProbe = bridgeState.connections.some(probePending) || startingProbes.has(panel.id);
  const pending = pendingAntigravityPairing();
  const nodes = connectionPanelNodes().filter(node => panel.provider !== 'codex' || node.id !== pending?.nodeId);
  const cards = body.querySelector('.bridge-nodes');
  const key = JSON.stringify(nodes.map(({id,title}) => [id,title]));
  if (cards.dataset.key !== key) {
    cards.dataset.key = key;
    cards.innerHTML = nodes.length ? nodes.map(connectionCard).join('') : '<p class="modal-note">暂无登记或待确认的对话。</p>';
  }
  body.querySelector('[data-recheck]').disabled = panel.refreshing;
  const explanation = body.querySelector('[data-bridge-explanation]');
  bridgeText(explanation, bridgeState.available === null ? '正在读取本机接入状态…'
    : bridgeState.error || (bridgeState.available
      ? (realStartBlock() || '任务从画布起点发往已接入的会话。')
      : '请在支持配对的 Windows 桌面程序打开此项目。'));
  const request = pendingStartRequest();
  const requestNote = body.querySelector('[data-bridge-start-request]');
  requestNote.hidden = !request;
  bridgeText(requestNote, request ? request.message + ' 可在画布顶部处理。' : '');
  for (const card of body.querySelectorAll('[data-connection-node]')) {
    const node = nodes.find(item => item.id === card.dataset.connectionNode);
    if (node) paintConnectionCard(card, node, panel, active, anyProbe);
  }
}

function bridgeFeedback(element, message, warning = false) {
  bridgeText(element, message);
  element.hidden = !message;
  element.classList.toggle('warning', warning);
}

function connectionNote(panel, message, warning = false) {
  bridgeFeedback(panel.body.querySelector('[data-bridge-note]'), message, warning);
}

function fieldIssue(input, message) {
  if (message) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
  const detail = input.closest('.bridge-field').querySelector('[data-field-error]');
  detail.hidden = !message;
  bridgeText(detail, message);
}

function showPairForm(card, mode, connection) {
  const form = card.querySelector('form');
  const rebind = mode === 'rebind';
  const executable = form.elements.executable;
  if (rebind && form.dataset.mode !== 'rebind') executable.value = '';
  form.hidden = false;
  form.dataset.mode = mode;
  for (const field of form.querySelectorAll('[data-manual-field]')) {
    field.hidden = !(rebind && field.dataset.manualField === 'executable');
  }
  const guide = form.querySelector('[data-rebind-guide]');
  if (guide) guide.hidden = !rebind;
  bridgeText(form.querySelector('[type=submit]'), rebind ? '更新程序路径'
    : connection?.provider === 'antigravity' ? '更新配对插件' : '生成并打开目录');
  bridgeFeedback(form.querySelector('[data-form-feedback]'), '');
  paintConnections();
  (rebind ? executable : form.querySelector('[type=submit]')).focus();
}

function pairInput(form) {
  const executable = form.elements.executable?.value.trim();
  if (form.dataset.mode === 'rebind') return { action: 'rebind-codex', ...(executable && { executable }) };
  return { action: 'prepare' };
}

async function copyBridgeText(card, element, label) {
  const value = element.textContent;
  if (!value) return;
  const feedback = card.querySelector('[data-card-feedback]');
  try {
    await navigator.clipboard.writeText(value);
    bridgeFeedback(feedback, '已复制' + label + '。');
  } catch {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    bridgeFeedback(feedback, '已选中' + label + '，按 Ctrl+C 复制。');
  }
}

const bridgeMessages = {
  prepare: ['正在生成配对包…', ''],
  'rebind-codex': ['正在核对 Codex 程序…', '已更新 Codex 程序。请重新发送测试消息。'],
  'pick-codex': ['正在选择 Codex 程序…', ''],
  'antigravity-use-workspace': ['正在准备项目的反重力工作区…', '已使用项目的工作区。请在目标会话发送确认短语。'],
  'antigravity-sidecar': ['正在配置本次配对的唤醒组件…', '唤醒组件已配置，等待反重力回报在线。'],
  'open-antigravity': ['正在打开反重力…', '已请求打开反重力。'],
  disconnect: ['正在断开…', '已断开此会话的本地配对。'],
  'open-setup': ['正在打开配对目录…', '已打开配对目录。'],
  'test-workspace': ['正在创建隔离工作区…', '已创建隔离工作区。'],
  probe: ['正在请求发送测试消息…', '已请求测试。领取与回传状态会在这里更新。'],
  'cancel-probe': ['正在取消测试…', '已取消本次测试。'],
};

async function updateConnection(panel, nodeId, data, form = null) {
  if (connectionPanel !== panel || panel.id !== project?.id || panel.busyNodes.has(nodeId)) return;
  const card = panel.body.querySelector('[data-connection-node="' + CSS.escape(nodeId) + '"]');
  if (!card) return;
  const prepare = data.action === 'prepare';
  const rebind = data.action === 'rebind-codex';
  const picking = data.action === 'pick-codex';
  const createWorkspace = data.action === 'test-workspace';
  const stageWorkspace = data.action === 'antigravity-use-workspace';
  const installSidecar = data.action === 'antigravity-sidecar';
  const preparingDispatch = installSidecar && connectionRecords().some(item => item.nodeId === nodeId && item.sharedAntigravity);
  const startingProbe = data.action === 'probe';
  if (startingProbe && startingProbes.has(panel.id)) return;
  const currentPairing = createWorkspace && connectionRecords().find(item => item.nodeId === nodeId);
  const mode = form?.dataset.mode;
  const repairing = (rebind || (picking && mode === 'rebind')) && canRepairRetryTarget(nodeId);
  const feedback = card.querySelector(form ? '[data-form-feedback]' : '[data-card-feedback]');
  if ((prepare || rebind || picking || createWorkspace || stageWorkspace || installSidecar || data.action === 'disconnect')
    && pairingRunLocked() && !repairing) {
    bridgeFeedback(feedback, '请先结束本项目的运行或处理待重试任务。', true);
    return;
  }
  if (rebind && (bridgeState.connections.some(probePending) || startingProbes.has(panel.id))) {
    bridgeFeedback(feedback, '请等候本项目的会话自检结束。', true);
    return;
  }
  const [working, done] = preparingDispatch
    ? ['正在准备自动派发…', '自动派发已启用。任务可先提交，反重力就绪后会接收。']
    : bridgeMessages[data.action];
  panel.busyNodes.set(nodeId, data.action);
  connectionNote(panel, '');
  bridgeFeedback(feedback, working);
  if (startingProbe) {
    startingProbes.set(panel.id, nodeId);
    renderControls();
  }
  paintConnections();
  try {
    if (prepare || rebind || createWorkspace) {
      const pending = pendingSaves.get(panel.id);
      if ((pending && !await pending) || byId('save-status').classList.contains('unsaved')) throw new Error('请先保存画布。');
    }
    if (connectionPanel !== panel) return;
    const result = await api(route(panel.id) + '/bridge', 'POST', data.action === 'open-antigravity' ? data : { nodeId, ...data });
    if (startingProbe && project?.id === panel.id) {
      const connection = bridgeState.connections.find(item => item.nodeId === nodeId);
      if (connection && connection.probe?.startedAt !== result.startedAt) connection.probe = result;
    }
    if (connectionPanel !== panel) return;
    if (result.canceled) {
      bridgeFeedback(feedback, '');
      return;
    }
    if (picking && result.executable && !form.hidden && form.dataset.mode === mode) {
      const input = form.elements.executable;
      input.value = result.executable;
      fieldIssue(input, '');
      input.focus();
    } else if (rebind) {
      form.hidden = true;
      form.elements.executable.value = '';
      fieldIssue(form.elements.executable, '');
    } else if (createWorkspace && currentPairing?.provider === 'codex') {
      if (!result.workspace) throw new Error('未取得隔离工作区路径。');
      panel.workspaces.set(nodeId, {path:result.workspace, directory:currentPairing?.directory || panel.directories.get(nodeId)});
    } else if (prepare && result.directory) {
      panel.directories.set(nodeId, result.directory);
      panel.workspaces.delete(nodeId);
      const pairForm = card.querySelector('form');
      pairForm.hidden = true;
      card.querySelector('[data-bundle]').open = false;
    } else if (data.action === 'disconnect') {
      panel.directories.delete(nodeId);
      panel.workspaces.delete(nodeId);
      card.querySelector('[data-bundle]').open = false;
    }
    const message = rebind && repairing ? '已更新 Codex 程序。可在右侧协作进度重试投递。' : done;
    bridgeFeedback(rebind ? card.querySelector('[data-card-feedback]') : feedback, message);
  } catch (error) {
    if (connectionPanel === panel) {
      bridgeFeedback(feedback, error.message, true);
      if (form) feedback.focus();
    }
  } finally {
    panel.busyNodes.delete(nodeId);
    if (picking) paintConnections();
    else await refreshBridge(panel.id);
    if (startingProbe) {
      startingProbes.delete(panel.id);
      if (project?.id === panel.id) {
        renderControls();
        paintConnections();
      }
    }
  }
}

async function recheckConnections(panel) {
  panel.refreshing = true;
  paintConnections();
  try {
    const latest = await refreshBridge(panel.id);
    if (connectionPanel === panel) connectionNote(panel, latest?.error || '已重新检查接入状态。', Boolean(latest?.error));
  } finally {
    panel.refreshing = false;
    paintConnections();
  }
}

function pendingAntigravityPairing() {
  return bridgeState.invitations.find(connection => {
    const registration = sessionRegistration(connection);
    return connection.provider === 'antigravity' && connection.guardRequired && registration && !registration.expired;
  });
}

async function beginAntigravityPairing(panel) {
  if (pairingActions.has(panel.id) || pairingRunLocked() || !bridgeState.available) return;
  if (livePairing('antigravity') || livePairingRequests('antigravity').length) return;
  if (!bridgeState.antigravityWorkspace) {
    settings({ resumeAntigravity:true });
    return;
  }
  await changePairing('start-pairing', undefined, 'antigravity');
}

async function connections({ pairAntigravity = false } = {}) {
  if (!project) return;
  const body = modal('会话接入', '<section class="bridge-mode"><div class="bridge-mode-heading"><h3>选择会话客户端</h3>'
    + '<button type="button" class="text-btn" data-recheck>' + icon('activity') + '重新检查</button></div>'
    + '<div class="pairing-providers" role="group" aria-label="会话客户端">'
    + '<button type="button" class="outline-btn" data-pair-provider="codex" aria-pressed="false">' + icon('codex') + 'Codex</button>'
    + '<button type="button" class="outline-btn" data-pair-provider="antigravity" aria-pressed="false">' + icon('antigravity') + '反重力</button></div>'
    + '<p data-bridge-explanation></p><p class="bridge-mode-boundary" data-bridge-boundary></p>'
    + '<p data-bridge-start-request role="status" hidden></p></section>'
    + '<div class="bridge-pairing" data-codex-pairing hidden>'
    + '<button type="button" class="outline-btn" id="pick-pairing-codex" hidden>选择 Codex 程序</button>'
    + '<div class="pairing-guide" id="pairing-guide" data-pairing-guide hidden><h4>等待 Codex 配对</h4>'
    + '<p id="pairing-instruction" data-pairing-instruction></p><p>可直接发送，末尾空白会忽略。也可在后面写提示词，同意后会加入画布。</p>'
    + '<details class="pairing-setup"><summary>安装或更新插件</summary>'
    + '<p>首次使用时在 Codex 安装插件。已有插件可以点击更新，再按 Codex 提示审核钩子。</p>'
    + '<button type="button" class="outline-btn" id="open-pairing-plugin">在 Codex 打开插件</button>'
    + '<button type="button" class="outline-btn" id="update-pairing-plugin" hidden>更新协作插件</button>'
    + '<button type="button" class="text-btn" id="open-pairing-setup">打开配对目录</button></details></div>'
    + '<div class="pairing-requests" data-codex-requests data-pairing-requests aria-label="会话配对申请"></div>'
    + '<button type="button" class="text-btn pairing-cancel" data-codex-cancel data-pairing-cancel hidden>取消配对</button>'
    + '<p class="pairing-feedback" data-codex-feedback data-pairing-feedback role="status" hidden></p></div>'
    + '<div class="bridge-pairing" data-antigravity-pairing hidden>'
    + '<div class="pairing-guide" data-pairing-guide hidden><h4>等待反重力配对</h4>'
    + '<p>首次使用，请在反重力的目标项目里打开「自定义 → 已安装」，启用「协作」并按提示完成审核。然后回到要接入的对话。</p>'
    + '<p data-pairing-instruction></p><p>可以从 @ 菜单选中「协作」，也可以直接输入 @协作。发送后回到画布点「同意」。附带的提示词也会加入画布。</p>'
    + '<button type="button" class="outline-btn pairing-launch" data-open-antigravity-pairing>打开反重力</button>'
    + '<details class="pairing-setup"><summary>首次使用或找不到插件</summary>'
    + '<p>确认当前反重力项目包含下方工作区，再回到项目的插件列表检查「协作」是否已启用。</p>'
    + '<p data-antigravity-pairing-workspace hidden>项目工作区 <code></code></p></details></div>'
    + '<div class="pairing-requests" data-antigravity-requests data-pairing-requests aria-label="会话配对申请"></div>'
    + '<button type="button" class="text-btn pairing-cancel" data-antigravity-cancel data-pairing-cancel hidden>取消配对</button>'
    + '<p class="pairing-feedback" data-pairing-feedback role="status" hidden></p></div>'
    + '<div class="bridge-note" data-bridge-note role="status" hidden></div>'
    + '<div class="bridge-list-head"><h3>对话连接</h3></div><div class="bridge-nodes"></div>');
  dialog.classList.add('connection-modal');
  body.querySelector('[data-bridge-boundary]').textContent = Array.from(byId('run-boundary').children, element => element.textContent).join('。');
  const provider = pairAntigravity ? 'antigravity'
    : livePairing() || livePairingRequests('codex').length ? 'codex'
      : livePairing('antigravity') || livePairingRequests('antigravity').length || pendingAntigravityPairing() ? 'antigravity' : null;
  const panel = { id: project.id, body, provider, busyNodes: new Map(), directories: new Map(), workspaces: new Map(), refreshing: false };
  connectionPanel = panel;
  body.onclick = event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.pairProvider) {
      panel.provider = button.dataset.pairProvider;
      connectionNote(panel, '');
      renderPairing();
      paintConnections();
      if (panel.provider === 'antigravity') void beginAntigravityPairing(panel);
      else if (!livePairing() && !livePairingRequests('codex').length) void changePairing('start-pairing');
      return;
    }
    if (handlePairingDecision(button)) return;
    const pairingAction = {
      'pick-pairing-codex': 'pick-codex',
      'open-pairing-plugin': 'open-pairing-plugin',
      'update-pairing-plugin': 'update-pairing-plugin',
      'open-pairing-setup': 'open-pairing-setup',
    }[button.id];
    if (pairingAction || button.hasAttribute('data-pairing-cancel') || button.hasAttribute('data-open-antigravity-pairing')) {
      const action = pairingAction || (button.hasAttribute('data-pairing-cancel') ? 'cancel-pairing' : 'open-pairing');
      void changePairing(action, undefined, panel.provider);
      return;
    }
    if (button.hasAttribute('data-recheck') || button.hasAttribute('data-ag-check')) {
      void recheckConnections(panel);
      return;
    }
    const card = button.closest('[data-connection-node]');
    if (!card) return;
    const nodeId = card.dataset.connectionNode;
    if (button.hasAttribute('data-toggle-connection-card')) {
      const details = card.querySelector('[data-connection-details]');
      const collapse = !details.hidden;
      if (collapse) collapsedConnectionCards.add(nodeId);
      else collapsedConnectionCards.delete(nodeId);
      details.hidden = collapse;
      button.setAttribute('aria-expanded', String(!collapse));
      button.title = collapse ? '展开详情' : '收起详情';
      button.setAttribute('aria-label', (collapse ? '展开' : '收起') + '「' + card.querySelector('h3').textContent + '」详情');
      return;
    }
    const form = card.querySelector('form');
    const connection = connectionRecords().find(item => item.nodeId === nodeId);
    if (button.hasAttribute('data-disconnect') && isEnrolled(connection)) {
      confirmRosterAction(nodeId, 'disconnect');
      return;
    }
    if (button.hasAttribute('data-pair')) {
      if (connection) showPairForm(card, 'auto', connection);
      return;
    }
    if (button.hasAttribute('data-rebind-codex')) {
      showPairForm(card, 'rebind', connection);
      return;
    }
    if (button.hasAttribute('data-pick-codex')) {
      void updateConnection(panel, nodeId, { action: 'pick-codex' }, form);
      return;
    }
    if (button.hasAttribute('data-copy-registration')) {
      const registration = sessionRegistration(connection);
      if (registration?.command && !registration.expired) {
        void copyBridgeText(card, card.querySelector('[data-registration-phrase] code'), '确认短语');
      }
      return;
    }
    if (button.hasAttribute('data-copy-start-command')) {
      void copyBridgeText(card, card.querySelector('[data-start-command] code'), '发起短语');
      return;
    }
    if (button.hasAttribute('data-copy-workspace')) {
      void copyBridgeText(card, card.querySelector('[data-test-workspace-result] code'), '工作区路径');
      return;
    }
    if (button.hasAttribute('data-ag-copy-workspace')) {
      void copyBridgeText(card, card.querySelector('[data-ag-workspace] code'), '工作区路径');
      return;
    }
    if (button.hasAttribute('data-ag-project-settings')) {
      settings();
      return;
    }
    if (button.hasAttribute('data-ag-use-project-workspace')) {
      void updateConnection(panel, nodeId, { action:'antigravity-use-workspace' });
      return;
    }
    if (button.hasAttribute('data-cancel-pair')) {
      form.hidden = true;
      const opener = form.dataset.mode === 'rebind' ? 'data-rebind-codex' : 'data-pair';
      card.querySelector('[' + opener + ']').focus();
      return;
    }
    const antigravityActions = {
      'data-ag-open': 'open-antigravity',
      'data-ag-setup-sidecar': 'antigravity-sidecar',
    };
    const antigravityAction = Object.keys(antigravityActions).find(attribute => button.hasAttribute(attribute));
    const action = antigravityActions[antigravityAction]
      || ['open-setup', 'test-workspace', 'probe', 'cancel-probe', 'disconnect'].find(item => button.hasAttribute('data-' + item));
    if (action) void updateConnection(panel, nodeId, { action });
  };
  body.oninput = event => {
    const form = event.target.closest('.bridge-form');
    if (!form) return;
    fieldIssue(event.target, '');
    bridgeFeedback(form.querySelector('[data-form-feedback]'), '');
  };
  body.onsubmit = event => {
    event.preventDefault();
    const form = event.target;
    const input = pairInput(form);
    const nodeId = form.closest('[data-connection-node]').dataset.connectionNode;
    void updateConnection(panel, nodeId, input, form);
  };
  renderPairing();
  paintConnections();
  await refreshBridge(panel.id);
  if (pairAntigravity && connectionPanel === panel && dialog.open) await beginAntigravityPairing(panel);
}

function handlePairingDecision(button) {
  if (button?.dataset.pairingAllow) {
    void changePairing('allow-pairing', button.dataset.pairingAllow, button.dataset.pairingProvider);
    return true;
  }
  if (button?.dataset.pairingDeny) {
    void changePairing('deny-pairing', button.dataset.pairingDeny, button.dataset.pairingProvider);
    return true;
  }
  return false;
}

const googleStatusLabels = {
  unconfigured: '需要配置', idle: '待选文件夹', pending: '等待浏览器', connected: '已绑定', error: '接入失败',
};

function renderGoogleSidebar() {
  const status = googleStatus;
  byId('drive-label').textContent = status?.status === 'pending' ? '等待浏览器授权'
    : status?.folder?.name ? '云端 · ' + status.folder.name
      : '未授权';
}

function googlePanelOpen(panel) {
  return panel && googlePanel === panel && dialog.open && project?.id === panel.id;
}

async function refreshGoogleStatus(id = project?.id, reload = false) {
  if (!id || project?.id !== id) return;
  clearTimeout(googlePollTimer);
  const revision = ++googleRevision;
  let status;
  try { status = await api(fileRoute(id, 'google') + '/status'); }
  catch (error) {
    status = {available:false, status:'error', configured:false, folder:null, message:error.status === 404 ? '' : error.message};
  }
  if (id !== project?.id || revision !== googleRevision) return;
  const previous = googleStatus;
  googleStatus = status;
  renderGoogleSidebar();
  const panel = googlePanel;
  if (googlePanelOpen(panel)) {
    const folderId = status.folder?.id || '';
    const folderChanged = folderId !== panel.folderId;
    if (folderChanged) {
      panel.folderId = folderId;
      panel.stack = [];
      panel.listing = null;
      panel.error = '';
      panel.reading = false;
      panel.loading = false;
      panel.request += 1;
    }
    renderGooglePanel(panel);
    if (folderChanged || (previous?.status === 'pending' && status.status === 'connected')) void refreshGoogleCreation(panel);
    if (status.available && status.status === 'connected' && folderId
        && !panel.reading && !panel.loading && (reload || !panel.listing || previous?.status === 'pending')) {
      await listGoogleFolder(panel);
    }
  }
  if (id === project?.id && revision === googleRevision && status.status === 'pending') {
    googlePollTimer = setTimeout(() => { void refreshGoogleStatus(id); }, 950);
  }
}

function googleControls() {
  return '<div class="google-drive-panel"><section class="google-connection" aria-labelledby="google-cloud-title">'
    + '<div class="google-heading"><span class="side-icon drive-icon">' + icon('drive') + '</span><h3 id="google-cloud-title">云端文件夹</h3>'
    + '<span class="bridge-chip" data-google-state>检查中</span></div>'
    + '<p class="google-folder" data-google-folder hidden></p>'
    + '<p class="modal-note" data-google-note role="status"></p>'
    + '<p class="bridge-note warning" data-google-feedback role="status" hidden></p>'
    + '<div class="file-actions google-actions">'
    + '<button type="button" class="primary-btn" data-google-action="authorize" hidden>在浏览器授权</button>'
    + '<button type="button" class="outline-btn" data-google-action="more" hidden>授权更多文件</button>'
    + '<button type="button" class="outline-btn" data-google-action="cancel" hidden>取消授权</button>'
    + '<button type="button" class="text-btn" data-google-action="check" hidden>重新检查</button></div>'
    + '<section class="google-write-mode" data-google-write-mode hidden aria-labelledby="google-write-title">'
    + '<h4 id="google-write-title">安全写回</h4><p class="modal-note">支持写回所选文件夹及其子目录内已获写入授权的现有 UTF-8 文本。OAuth 客户端须标记为 AI 代理，并在所属项目启用 Google Drive MCP。</p>'
    + '<div class="file-actions google-actions"><button type="button" class="outline-btn" data-google-action="write-mode">启用安全写回</button>'
    + '<span class="bridge-chip" data-google-write-enabled hidden>已启用</span></div></section>'
    + '<details class="google-options" data-google-options hidden><summary>授权管理</summary>'
    + '<div class="file-actions google-actions"><button type="button" class="text-btn" data-google-action="replace" hidden>更换 OAuth 配置</button>'
    + '<button type="button" class="text-btn" data-google-action="disconnect" hidden>解除文件夹绑定</button>'
    + '<button type="button" class="text-btn" data-google-action="ask-forget" hidden>清除本机授权</button></div>'
    + '<div data-google-confirm hidden><p class="modal-note">此项目会移除保存的本机授权和文件夹绑定。</p>'
    + '<div class="form-actions"><button type="button" class="outline-btn" data-google-action="keep">保留授权</button>'
    + '<button type="button" class="outline-btn stop-btn" data-google-action="forget">确认清除</button></div></div></details></section>'
    + '<section class="google-create-pending" data-google-create-pending hidden aria-labelledby="google-create-pending-title">'
    + '<div><h3 id="google-create-pending-title">待确认的新建</h3><p class="modal-note" data-google-create-pending-note></p></div>'
    + '<button type="button" class="outline-btn" data-google-action="recover-create">查看待确认的新建</button></section>'
    + '<section class="google-library" data-google-library hidden><h3>文件</h3>'
    + '<div class="file-actions google-actions"><p class="file-path" data-google-path></p>'
    + '<button type="button" class="outline-btn" data-google-action="back" hidden>' + icon('back') + '上一级</button>'
    + '<button type="button" class="text-btn" data-google-action="reload">刷新文件</button>'
    + '<button type="button" class="outline-btn" data-google-action="new-create" hidden>' + icon('plus') + '新建文本</button></div>'
    + '<p class="modal-note" data-google-list-note role="status"></p><div class="file-list" data-google-list></div></section>'
    + '</div>';
}

function renderGooglePanel(panel) {
  const state = googleStatus;
  const available = state?.available === true;
  const pending = state?.status === 'pending' || panel.actions.has('authorize');
  const busy = panel.actions.size > 0;
  const bound = available && Boolean(state.folder);
  const configured = state?.configured === true;
  const failed = state?.status === 'error';
  const modalBody = panel.body;
  const control = action => modalBody.querySelector('[data-google-action="' + action + '"]');
  const badge = modalBody.querySelector('[data-google-state]');
  bridgeText(badge, !state ? '检查中' : pending ? '等待浏览器'
    : available ? googleStatusLabels[state.status] || '待授权' : '当前不可用');
  badge.dataset.tone = failed ? 'error' : pending ? 'waiting' : bound ? 'ready' : 'idle';
  const folder = modalBody.querySelector('[data-google-folder]');
  folder.hidden = !bound;
  bridgeText(folder, bound ? state.folder.name : '');
  bridgeText(modalBody.querySelector('[data-google-note]'), !state ? '正在读取接入状态…'
    : !available ? state.message || '请在支持 Google Drive 接入的 Windows 桌面程序使用云端文件。'
      : pending ? state.message && state.status === 'pending' ? state.message : '在系统浏览器完成授权和选择操作。'
        : failed ? state.message || '授权未完成。可重新在浏览器授权。'
          : bound ? '在这里预览已授权的文本。目录缺少现有文件时，可单独授权这些文件。'
            : configured ? '在系统浏览器选择 Google Drive 中已有的文件夹。'
              : '首次接入需选择 Google 提供的桌面应用 OAuth 配置文件，然后在系统浏览器完成授权。');
  bridgeFeedback(modalBody.querySelector('[data-google-feedback]'), panel.feedback, true);
  control('authorize').hidden = !available || pending;
  control('authorize').disabled = busy;
  bridgeText(control('authorize'), bound ? '更换云端文件夹' : '在浏览器授权并选择文件夹');
  control('more').hidden = !bound || pending;
  control('more').disabled = busy || !configured;
  control('cancel').hidden = !available || !pending;
  control('cancel').disabled = panel.actions.has('cancel');
  control('check').hidden = !state || (!available && !state.message);
  control('check').disabled = busy;
  const writeMode = bound && typeof state.writeEnabled === 'boolean';
  modalBody.querySelector('[data-google-write-mode]').hidden = !writeMode;
  modalBody.querySelector('[data-google-write-enabled]').hidden = !writeMode || !state.writeEnabled;
  control('write-mode').disabled = busy || pending;
  bridgeText(control('write-mode'), writeMode && state.writeEnabled ? '关闭安全写回' : '启用安全写回');
  const options = available && !pending && (configured || bound || failed);
  modalBody.querySelector('[data-google-options]').hidden = !options;
  control('replace').hidden = !configured;
  control('replace').disabled = busy;
  control('disconnect').hidden = !bound;
  control('disconnect').disabled = busy;
  control('ask-forget').hidden = !configured && !bound && !failed;
  control('ask-forget').disabled = busy;
  modalBody.querySelector('[data-google-confirm]').hidden = !options || !panel.confirm;
  control('forget').disabled = busy;
  const pendingCreate = panel.creation?.pending;
  modalBody.querySelector('[data-google-create-pending]').hidden = !pendingCreate;
  bridgeText(modalBody.querySelector('[data-google-create-pending-note]'), pendingCreate
    ? [pendingCreate.name,pendingCreate.folderName].filter(Boolean).join(' · ') : '');
  control('recover-create').disabled = busy;
  renderGoogleList(panel);
}

function googleBindingChanging(panel) {
  return googleStatus?.status === 'pending' || ['authorize','disconnect','forget','write-mode'].some(action => panel.actions.has(action));
}

function renderGoogleList(panel) {
  const library = panel.body.querySelector('[data-google-library]');
  const state = googleStatus;
  library.hidden = !state?.available || !state.folder;
  if (library.hidden) return;
  bridgeText(library.querySelector('[data-google-path]'), [state.folder.name, ...panel.stack.map(item => item.name)].join(' / '));
  const bindingChanging = googleBindingChanging(panel);
  const busy = panel.loading || panel.reading || bindingChanging;
  const back = library.querySelector('[data-google-action=back]');
  back.hidden = !panel.stack.length;
  back.disabled = busy;
  library.querySelector('[data-google-action=reload]').disabled = busy;
  const create = library.querySelector('[data-google-action=new-create]');
  create.hidden = panel.stack.length > 0 || panel.listing?.canCreate !== true
    || panel.creation?.available !== true || panel.creation.pending !== null;
  create.disabled = busy || panel.creation?.busy === true;
  const listNote = bindingChanging ? '授权操作结束后可继续查看此目录。' : panel.error || (panel.loading ? '正在读取文件列表…'
    : panel.reading ? '正在按需读取文件…' : panel.listing?.truncated ? '此处显示部分已授权文件。'
      : panel.listing?.entries.length === 0 ? '当前目录没有显示可访问文件。可在浏览器授权所需的现有文件。' : '');
  const note = library.querySelector('[data-google-list-note]');
  note.hidden = !listNote;
  note.classList.toggle('google-error', !bindingChanging && !!panel.error);
  bridgeText(note, listNote);
  const list = library.querySelector('[data-google-list]');
  const rows = (panel.listing?.entries || []).map((item, index) => {
    const enabled = !busy && (item.directory || item.previewable === true);
    const writeScope = state.writeEnabled === true && !googleNativeDocument(item);
    const kind = item.directory ? '文件夹' : item.previewable !== true ? '暂不支持预览'
      : writeScope ? item.editable === true ? '可编辑文本' : '打开文件' : '只读预览';
    return '<button type="button" class="file-row google-file-row" data-google-file="' + index + '"' + (enabled ? '' : ' disabled') + '>'
      + icon(item.directory ? 'folder' : 'prompt') + '<span>' + esc(item.name) + '</span><small>' + kind + '</small></button>';
  }).join('');
  if (list.dataset.rows !== rows) {
    list.innerHTML = rows;
    list.dataset.rows = rows;
  }
}

async function listGoogleFolder(panel, stack = panel.stack) {
  if (!googlePanelOpen(panel) || !googleStatus?.folder || panel.loading || panel.reading || googleBindingChanging(panel)) return;
  const request = ++panel.request;
  panel.loading = true;
  panel.error = '';
  renderGoogleList(panel);
  try {
    const path = stack.at(-1)?.path ?? '';
    const listing = await api(fileRoute(panel.id,'google') + '/list?path=' + encodeURIComponent(path));
    if (!googlePanelOpen(panel) || request !== panel.request) return;
    panel.listing = listing;
    panel.stack = stack;
  } catch (error) {
    if (googlePanelOpen(panel) && request === panel.request) panel.error = error.message;
  } finally {
    if (googlePanelOpen(panel) && request === panel.request) {
      panel.loading = false;
      renderGoogleList(panel);
    }
  }
}

function googleNativeDocument(file) {
  return typeof file?.mimeType === 'string' && file.mimeType.startsWith('application/vnd.google-apps.');
}

function canWriteGoogleFile(item, file) {
  return !googleNativeDocument(file) && !googleNativeDocument(item)
    && googleStatus?.writeEnabled === true && file?.editable === true
    && typeof file.editToken === 'string' && file.editToken.length > 0;
}

function bindGoogleWriteEditor(panel, item, editor, file) {
  const form = editor.querySelector('form');
  const body = editor.querySelector('textarea');
  const saveButton = form.querySelector('[type=submit]');
  saveButton.textContent = '保存回 Google Drive';
  form.querySelector('.form-actions').insertAdjacentHTML('beforebegin',
    '<p class="google-editor-message" data-google-save-message role="status" hidden></p>'
    + '<section class="google-editor-review" data-google-compare hidden aria-label="云端版本对照">'
    + '<h3>云端当前版本</h3><pre data-google-cloud-text tabindex="0"></pre>'
    + '<p class="modal-note">采用此版本作为基准会保留编辑框里的草稿。写回仍需重新点击保存。</p>'
    + '<button type="button" class="outline-btn" data-google-adopt-base>以此云端版本为写回基准</button></section>'
    + '<section class="google-editor-review" data-google-approval hidden aria-label="Google Drive 保存批准">'
    + '<h3>批准本次保存</h3><p data-google-approval-tool></p><p data-google-approval-question></p>'
    + '<p data-google-approval-message></p><p class="modal-note" data-google-approval-expiry></p>'
    + '<p class="modal-note">本次批准对应点击保存时的文本。更晚的编辑仍会留在草稿里。</p>'
    + '<details><summary>查看本次待保存文本</summary><pre data-google-approval-text tabindex="0"></pre></details>'
    + '<div class="file-actions google-actions">'
    + '<button type="button" class="primary-btn" data-google-decision="allow-once" hidden>仅批准本次保存</button>'
    + '<button type="button" class="outline-btn" data-google-decision="deny" hidden>拒绝本次保存</button>'
    + '<button type="button" class="text-btn" data-google-decision="cancel">取消本次保存</button></div></section>');
  saveButton.insertAdjacentHTML('beforebegin',
    '<button type="button" class="outline-btn" data-google-check-write hidden>核对写回结果</button>'
    + '<button type="button" class="outline-btn" data-google-read-fresh hidden>读取云端版本</button>');

  const status = form.querySelector('[data-google-save-message]');
  const approvalPanel = form.querySelector('[data-google-approval]');
  const comparePanel = form.querySelector('[data-google-compare]');
  const verifyButton = form.querySelector('[data-google-check-write]');
  const compareButton = form.querySelector('[data-google-read-fresh]');
  const adoptButton = form.querySelector('[data-google-adopt-base]');
  const backButton = form.querySelector('[data-back]');
  const decisions = [...approvalPanel.querySelectorAll('[data-google-decision]')];
  const endpoint = fileRoute(panel.id, 'google');
  const active = () => form.isConnected && dialog.open && project?.id === panel.id;
  const read = () => api(endpoint + '/read?path=' + encodeURIComponent(item.path));
  const savedStatus = {saved:'已保存回 Google Drive。',unchanged:'云端已是本次文本。'};
  let baseText = body.value;
  let editToken = file.editToken;
  let attempt;
  let approval;
  let fresh;
  let busy = false;
  let phase = 'ready';

  function note(message, warning = false) {
    status.hidden = !message;
    status.classList.toggle('google-error',warning);
    bridgeText(status, message);
  }

  function paint() {
    const compareReady = phase === 'conflict' || phase === 'refresh-needed';
    saveButton.hidden = phase !== 'ready';
    saveButton.disabled = busy || !editToken || body.value === baseText;
    verifyButton.hidden = phase !== 'uncertain';
    verifyButton.disabled = busy;
    compareButton.hidden = !compareReady;
    compareButton.disabled = busy;
    backButton.disabled = busy || phase === 'approval-required';
    comparePanel.hidden = !compareReady || !fresh;
    if (!comparePanel.hidden) {
      bridgeText(comparePanel.querySelector('[data-google-cloud-text]'), fresh.text || '');
      adoptButton.disabled = busy || !canWriteGoogleFile(item, fresh);
    }
    approvalPanel.hidden = phase !== 'approval-required' || !approval;
    if (!approvalPanel.hidden) {
      const expiresAt = typeof approval.expiresAt === 'number' ? new Date(approval.expiresAt) : approval.expiresAt;
      const expiry = expiresAt instanceof Date && Number.isFinite(expiresAt.getTime())
        ? fmt(expiresAt.toISOString(),dateTime) : receiptTime(expiresAt);
      bridgeText(approvalPanel.querySelector('[data-google-approval-tool]'), approval.tool || '');
      bridgeText(approvalPanel.querySelector('[data-google-approval-question]'), approval.question || '');
      bridgeText(approvalPanel.querySelector('[data-google-approval-message]'), approval.message || '');
      bridgeText(approvalPanel.querySelector('[data-google-approval-expiry]'), expiry ? '批准有效期至 ' + expiry : '');
      bridgeText(approvalPanel.querySelector('[data-google-approval-text]'), attempt.text);
      for (const button of decisions) {
        const choice = button.dataset.googleDecision;
        const option = Array.isArray(approval.options) && approval.options.find(item => item.value === choice);
        button.hidden = choice !== 'cancel' && !option;
        button.title = option?.label || '';
        button.disabled = busy;
      }
    }
  }

  function useBase(latest) {
    baseText = latest.text || '';
    editToken = canWriteGoogleFile(item, latest) ? latest.editToken : '';
    phase = 'ready';
    fresh = null;
    attempt = null;
  }

  async function acceptResult(result) {
    approval = null;
    fresh = null;
    const outcome = result.status;
    if (outcome === 'saved' || outcome === 'unchanged') {
      const savedText = attempt.text;
      const message = savedStatus[outcome];
      phase = 'refresh-needed';
      note(message + ' 正在读取最新版本。');
      try {
        const latest = await read();
        if (!active()) return;
        if (latest.text !== savedText) {
          fresh = latest;
          phase = 'conflict';
          note(message + ' 此后云端又有变化。请先核对当前版本，编辑框草稿已保留。',true);
          return;
        }
        useBase(latest);
        note(message + (!editToken ? ' ' + (latest.writeMessage || '此文件现在仅可预览。')
          : body.value !== baseText ? ' 编辑框还有未写回的草稿。' : ''));
      } catch {
        if (active()) note(message + ' 未能刷新版本。可重新读取云端版本，编辑框草稿已保留。',true);
      }
      return;
    }
    if (outcome === 'approval-required' && result.approval?.id) {
      approval = result.approval;
      phase = 'approval-required';
      note('等待你确认这一次保存。');
      return;
    }
    phase = outcome === 'conflict' ? 'conflict' : ['denied','cancelled'].includes(outcome) ? 'refresh-needed' : 'uncertain';
    const message = {
      conflict:'云端版本已变化。请读取最新版本，编辑框草稿已保留。',
      denied:'已拒绝本次保存。草稿已保留，可读取云端版本后再保存。',
      cancelled:'已取消本次保存。草稿已保留，可读取云端版本后再保存。',
    }[outcome] || '写回结果尚未确认。请先核对云端结果，编辑框草稿已保留。';
    note(message,true);
  }

  async function perform(operation, decision) {
    if (!active() || busy) return;
    if (operation === 'write') {
      if (phase !== 'ready' || !editToken || body.value === baseText) return;
      attempt = {text:body.value, editToken};
    } else if (operation === 'write-approval') {
      if (phase !== 'approval-required' || !approval
          || (decision !== 'cancel' && (!Array.isArray(approval.options) || !approval.options.some(item => item.value === decision)))) return;
    } else if (phase !== 'uncertain') return;
    busy = true;
    const payload = {relative:item.path, editToken:attempt.editToken,
      ...(operation === 'write' ? {text:attempt.text}
        : operation === 'write-approval' ? {approvalId:approval.id,decision} : {})};
    note(operation === 'write-status' ? '正在核对云端写回结果…' : '正在等待 Google Drive 返回…');
    paint();
    try {
      const result = await api(endpoint + '/' + operation,operation === 'write' ? 'PUT' : 'POST',payload);
      if (active()) await acceptResult(result);
    } catch (error) {
      if (!active()) return;
      if (error.status === 409) {
        phase = 'conflict';
        approval = null;
        fresh = null;
      } else if (operation === 'write-status' || !error.status || error.status >= 500) {
        if (operation !== 'write-approval' || decision === 'allow-once') {
          phase = 'uncertain';
          approval = null;
        }
      } else if (operation === 'write-approval' || [401,403,404,405,424].includes(error.status)) {
        phase = 'refresh-needed';
        approval = null;
      }
      note(error.message + ' 编辑框草稿已保留。',true);
    } finally {
      busy = false;
      if (active()) paint();
    }
  }

  async function compareWithCloud() {
    if (!active() || busy || !['conflict','refresh-needed'].includes(phase)) return;
    busy = true;
    fresh = null;
    note('正在读取云端当前版本…');
    paint();
    try {
      const latest = await read();
      if (!active()) return;
      fresh = latest;
      note(canWriteGoogleFile(item, latest) ? '请比对云端版本和草稿。'
        : latest.writeMessage || '当前云端版本仅可预览，编辑框草稿已保留。');
    } catch (error) {
      if (active()) note(error.message + ' 编辑框草稿已保留。',true);
    } finally {
      busy = false;
      if (active()) paint();
    }
  }

  form.onsubmit = event => {
    event.preventDefault();
    void perform('write');
  };
  body.addEventListener('input',paint);
  verifyButton.onclick = () => { void perform('write-status'); };
  compareButton.onclick = () => { void compareWithCloud(); };
  adoptButton.onclick = () => {
    if (!fresh || busy || !canWriteGoogleFile(item, fresh)) return;
    useBase(fresh);
    note('已采用此云端版本作为基准。编辑框草稿已保留。');
    paint();
  };
  approvalPanel.onclick = event => {
    const button = event.target.closest('[data-google-decision]');
    if (button && !button.disabled && !button.hidden) void perform('write-approval',button.dataset.googleDecision);
  };
  paint();
}

async function readGoogleFile(panel, item) {
  if (!googlePanelOpen(panel) || panel.loading || panel.reading || googleBindingChanging(panel) || item.previewable !== true) return;
  const request = ++panel.request;
  panel.reading = true;
  panel.error = '';
  renderGoogleList(panel);
  try {
    const current = await api(fileRoute(panel.id,'google') + '/read?path=' + encodeURIComponent(item.path));
    if (!googlePanelOpen(panel) || request !== panel.request || googleBindingChanging(panel)) return;
    const writable = canWriteGoogleFile(item, current);
    const note = writable ? '保存时会检查云端版本。Google Drive 可能要求你批准本次保存。'
      : current?.writeMessage || '文件仍保存在 Google Drive。当前仅支持只读预览。';
    const editor = fileEditor(item.name, current?.text, note, !writable);
    editor.querySelector('[data-back]').onclick = () => googleFiles(panel.stack, panel.folderId);
    if (writable) bindGoogleWriteEditor(panel,item,editor,current);
  } catch (error) {
    if (googlePanelOpen(panel) && request === panel.request) panel.error = error.message;
  } finally {
    if (googlePanelOpen(panel) && request === panel.request) {
      panel.reading = false;
      renderGoogleList(panel);
    }
  }
}

async function refreshGoogleCreation(panel) {
  const revision = ++panel.creationRevision;
  let creation = null;
  try { creation = await api(fileRoute(panel.id,'google') + '/create'); } catch {}
  if (googlePanelOpen(panel) && revision === panel.creationRevision) {
    panel.creation = creation;
    renderGooglePanel(panel);
  }
}

function googleCreateEditor(panel, restored = null) {
  const endpoint = fileRoute(panel.id,'google') + '/create';
  const folderName = restored?.folderName || googleStatus?.folder?.name || '当前选定文件夹';
  const editor = fileEditor(null, restored?.text || '', '位置 · ' + folderName);
  dialog.classList.add('google-modal');
  const form = editor.querySelector('form');
  const name = form.elements.name;
  const text = form.elements.text;
  const submit = form.querySelector('[type=submit]');
  const back = form.querySelector('[data-back]');
  name.value = restored?.name || '';
  submit.textContent = '新建到 Google Drive';
  submit.insertAdjacentHTML('beforebegin',
    '<button type="button" class="outline-btn" data-google-create-command="verify" hidden>核对云端结果</button>'
    + '<button type="button" class="outline-btn" data-google-create-command="retry" hidden>按原编号重试</button>'
    + '<button type="button" class="outline-btn" data-google-create-command="recover" hidden>打开另一笔待确认新建</button>'
    + '<button type="button" class="text-btn" data-google-create-command="copy" hidden>复制草稿</button>'
    + '<button type="button" class="text-btn" data-google-create-command="ask-discard" hidden>清除本机记录</button>');
  form.querySelector('.form-actions').insertAdjacentHTML('beforebegin',
    '<p class="google-editor-message" data-google-create-message role="status" hidden></p>'
    + '<div class="google-editor-review" data-google-create-discard hidden>'
    + '<p class="modal-note">清除仅作用于本机记录。请先复制草稿，以便之后继续使用。</p>'
    + '<div class="file-actions google-actions"><button type="button" class="outline-btn" data-google-create-command="keep">保留记录</button>'
    + '<button type="button" class="outline-btn stop-btn" data-google-create-command="discard">确认清除记录</button></div></div>');

  const message = form.querySelector('[data-google-create-message]');
  const control = action => form.querySelector('[data-google-create-command="' + action + '"]');
  const active = () => form.isConnected && dialog.open && project?.id === panel.id;
  const post = value => api(endpoint,'POST',value);
  let phase = restored ? 'pending' : 'draft';
  let pending = restored;
  let request;
  let busy = false;
  let confirmDiscard = false;
  let backgroundBusy = panel.creation?.busy === true;

  function announce(value, warning = false) {
    message.hidden = !value;
    message.classList.toggle('google-error',warning);
    bridgeText(message,value);
  }

  function paint() {
    const editable = phase === 'draft' && !busy;
    const recovery = phase === 'pending';
    const attached = recovery && pending?.attached === true;
    const unresolved = phase === 'unconfirmed' || phase === 'replay';
    const blocked = busy || backgroundBusy;
    byId('modal-title').textContent = phase === 'draft' ? '新建 Google Drive 文本' : '查看 Google Drive 新建记录';
    name.readOnly = text.readOnly = !editable;
    submit.hidden = phase !== 'draft';
    submit.disabled = blocked;
    back.disabled = busy;
    control('verify').hidden = !attached && !unresolved;
    control('verify').disabled = busy;
    control('retry').hidden = !(attached && pending.state !== 'conflict' && pending.canRetry === true) && phase !== 'replay';
    control('retry').disabled = blocked;
    control('recover').hidden = phase !== 'other';
    control('recover').disabled = busy;
    control('copy').hidden = phase === 'draft';
    control('copy').disabled = busy;
    control('ask-discard').hidden = !recovery;
    control('ask-discard').disabled = blocked;
    form.querySelector('[data-google-create-discard]').hidden = !recovery || !confirmDiscard;
    control('discard').disabled = blocked;
  }

  function setPending(record) {
    pending = record;
    if (request && record.requestId !== request.requestId) {
      phase = 'other';
      announce('本项目已有另一笔新建待核对。可复制当前草稿，再打开那笔记录。',true);
      return;
    }
    phase = 'pending';
    name.value = record.name;
    text.value = record.text;
    const defaultMessage = !record.attached ? '当前授权与原文件夹不匹配。可复制草稿或清除本机记录。'
      : record.state === 'conflict' ? '云端文件与本次记录不一致，草稿已保留。'
        : '新建结果有待核对。可查询云端并保留本次草稿。';
    announce(record.message || defaultMessage, !record.attached || record.state === 'conflict');
  }

  function acceptResult(result) {
    backgroundBusy = result.busy === true;
    if (result.status === 'created' || result.status === 'discarded') {
      phase = 'done';
      pending = null;
      const value = result.status === 'created' ? '已在 Google Drive 新建 ' + (result.file?.name || name.value) + '。'
        : '已清除本机新建记录。草稿仍可复制。';
      announce(result.message || value);
    } else if (result.pending) {
      setPending(result.pending);
      if (result.message) announce(result.message, result.status === 'conflict');
    } else {
      phase = 'unconfirmed';
      announce(result.message || '新建结果尚未确认。请先核对原请求。',true);
    }
  }

  async function reconcileFailure(action, error) {
    let result;
    try { result = await api(endpoint); } catch {}
    if (!active()) return;
    backgroundBusy = result?.busy === true;
    if (result?.pending) {
      setPending(result.pending);
      if (phase !== 'other') announce(error.message + ' 已恢复新建记录，草稿仍保留。',true);
    } else if (action === 'verify' && error.status === 409 && result?.available === true
        && request && googleStatus?.folder?.id === panel.folderId) {
      phase = 'replay';
      announce('暂无原请求的完成记录。你可按原编号重新提交同一份草稿。',true);
    } else if (action === 'start' && phase === 'draft' && result?.pending === null
        && [400,403,413,415].includes(error.status)) {
      announce(error.message + ' 编辑框草稿已保留。',true);
    } else {
      phase = 'unconfirmed';
      announce(error.message + ' 草稿已保留。请核对原请求的云端结果。',true);
    }
  }

  async function run(action) {
    if (!active() || busy) return;
    if (action === 'start' && phase === 'draft') {
      const filename = name.value.trim();
      if (!filename) { announce('请输入文件名。',true); name.focus(); return; }
      if (!request || request.name !== filename || request.text !== text.value) {
        request = {requestId:crypto.randomUUID(),name:filename,text:text.value};
      }
    }
    const requestId = pending?.requestId || request?.requestId;
    if (!requestId) return;
    busy = true;
    confirmDiscard = false;
    announce(action === 'verify' ? '正在核对云端结果…' : action === 'discard' ? '正在清除本机记录…' : '正在提交本次新建…');
    paint();
    try {
      const result = await post(action === 'start' ? {action,...request} : {action,requestId});
      if (active()) acceptResult(result);
    } catch (error) {
      if (active()) await reconcileFailure(action,error);
    } finally {
      busy = false;
      if (active()) paint();
    }
  }

  form.onsubmit = event => {
    event.preventDefault();
    if (phase === 'draft' && !backgroundBusy) void run('start');
  };
  back.onclick = () => googleFiles(panel.stack,panel.folderId);
  editor.onclick = event => {
    const button = event.target.closest('[data-google-create-command]');
    if (!button || button.hidden || button.disabled || !active()) return;
    const action = button.dataset.googleCreateCommand;
    if (action === 'copy') {
      void (async () => {
        try { await navigator.clipboard.writeText(text.value); announce('已复制草稿。'); }
        catch { text.select(); announce('已选中草稿，按 Ctrl+C 复制。'); }
      })();
    } else if (action === 'recover' && pending) {
      googleCreateEditor(panel,pending);
    } else if (action === 'ask-discard' || action === 'keep') {
      confirmDiscard = action === 'ask-discard';
      paint();
    } else if (action === 'retry') {
      void run(phase === 'replay' ? 'start' : 'retry');
    } else if (action === 'verify' || (action === 'discard' && confirmDiscard)) {
      void run(action);
    }
  };
  if (restored) setPending(restored);
  paint();
}

async function googleAction(panel, action) {
  if (!googlePanelOpen(panel)) return;
  if (action === 'recover-create' && panel.creation?.pending) return googleCreateEditor(panel,panel.creation.pending);
  if (action === 'new-create' && !panel.stack.length && panel.listing?.canCreate === true
      && panel.creation?.available === true && panel.creation.pending === null && !panel.creation.busy
      && !googleBindingChanging(panel)) return googleCreateEditor(panel);
  if (action === 'back') return listGoogleFolder(panel, panel.stack.slice(0, -1));
  if (action === 'reload') return listGoogleFolder(panel);
  if (action === 'ask-forget' || action === 'keep') {
    panel.confirm = action === 'ask-forget';
    renderGooglePanel(panel);
    return;
  }
  if (action === 'check') return Promise.all([refreshGoogleStatus(panel.id, true),refreshGoogleCreation(panel)]);
  const endpoint = ['more','replace','authorize'].includes(action) ? 'authorize' : action;
  if (!['authorize','disconnect','forget','cancel','write-mode'].includes(endpoint)
      || panel.actions.has(endpoint) || (panel.actions.size && !(endpoint === 'cancel' && panel.actions.has('authorize')))) return;
  if (endpoint === 'forget' && !panel.confirm) return;
  const payload = action === 'write-mode' ? {enabled:googleStatus?.writeEnabled !== true}
    : action === 'more' ? {purpose:'files'}
      : action === 'replace' || (action === 'authorize' && googleStatus?.configured !== true) ? {selectClient:true} : {};
  panel.actions.add(endpoint);
  panel.feedback = '';
  panel.confirm = false;
  renderGooglePanel(panel);
  try { await api(fileRoute(panel.id,'google') + '/' + endpoint,'POST',payload); }
  catch (error) { if (googlePanelOpen(panel)) panel.feedback = error.message; }
  finally {
    panel.actions.delete(endpoint);
    if (googlePanelOpen(panel)) renderGooglePanel(panel);
    if (project?.id === panel.id) await refreshGoogleStatus(panel.id, ['authorize','write-mode'].includes(endpoint));
    if (googlePanelOpen(panel)) void refreshGoogleCreation(panel);
  }
}

function googleFiles(stack = [], folderId = '') {
  if (!project) return;
  const body = modal('Google Drive', googleControls());
  dialog.classList.add('google-modal');
  const panel = {id:project.id, body, stack, folderId, listing:null, loading:false, reading:false, request:0,
    actions:new Set(), feedback:'', error:'', confirm:false, creation:null, creationRevision:0};
  googlePanel = panel;
  renderGooglePanel(panel);
  body.onclick = event => {
    const button = event.target.closest('button');
    if (!button || !googlePanelOpen(panel)) return;
    if (button.dataset.googleAction) { void googleAction(panel, button.dataset.googleAction); return; }
    const index = button.dataset.googleFile;
    if (index === undefined) return;
    const item = panel.listing?.entries[Number(index)];
    if (!item) return;
    if (item.directory) void listGoogleFolder(panel,[...panel.stack,item]);
    else void readGoogleFile(panel,item);
  };
  void refreshGoogleStatus(panel.id);
  void refreshGoogleCreation(panel);
}

async function bindLocalFiles(data) {
  const id = project.id;
  await finishPendingEdits(id);
  if (project?.id !== id) return null;
  requireSavedCanvas();
  const next = await api(fileRoute(id, 'local') + '/bind','POST',data);
  const listed = projectList.find(item => item.id === id);
  if (listed) listed.directory = next.directory;
  if (project?.id === id) {
    project = {...project,directory:next.directory};
    renderProject(false);
  }
  return next;
}

async function chooseProjectFolder() {
  const id = project?.id;
  if (!id || deletingProjectId || directoryRequests.has(id)) return;
  const before = project.directory;
  directoryRequests.add(id);
  renderControls();
  try {
    const next = await bindLocalFiles({pick:true});
    if (project?.id === id && next?.directory && next.directory !== before) toast('已添加项目文件夹。');
  } catch (error) {
    if (project?.id === id) errorToast(error);
  } finally {
    directoryRequests.delete(id);
    if (project?.id === id) renderControls();
  }
}

function fileViewIntent() {
  const view = byId('modal-body').firstElementChild;
  const version = viewVersion;
  const id = crypto.randomUUID();
  view.dataset.fileIntent = id;
  return () => dialog.open && view.isConnected && viewVersion === version && view.dataset.fileIntent === id;
}

async function readInFileView(url) {
  const current = fileViewIntent();
  try {
    const result = await api(url);
    return current() ? result : null;
  } catch (error) {
    if (current()) throw error;
    return null;
  }
}

async function bindLocalAndBrowse(data) {
  const current = fileViewIntent();
  try { await bindLocalFiles(data); }
  catch (error) {
    if (current()) throw error;
    return;
  }
  if (current() && project?.directory) await browseFiles();
}

async function browseFiles(relative = '') {
  if (!project) return;
  const id = project.id;
  const title = '本地项目文件';
  const active = project.directory;
  if (!active) {
    const element = modal(title, '<p class="modal-note">文件保存在原目录。选择文件夹后，可以按需打开 UTF-8 文本。</p>'
      + '<form class="form"><label>Windows 目录路径<input name="directory" placeholder="D:\\项目\\我的文件" required></label>'
      + '<div class="form-actions"><button type="button" class="outline-btn" data-pick>浏览文件夹</button><button type="submit" class="primary-btn">打开</button></div></form>');
    formSubmit(element.querySelector('form'), data => bindLocalAndBrowse({directory:data.get('directory').trim()}));
    element.querySelector('[data-pick]').onclick = () => bindLocalAndBrowse({pick:true}).catch(errorToast);
    return;
  }

  const url = fileRoute(id,'local');
  const loading = !dialog.open
    ? modal(title, '<p class="modal-note" role="status">正在读取文件列表…</p>').firstElementChild : null;
  let entries;
  try { entries = await readInFileView(url + '/list?path=' + encodeURIComponent(relative)); }
  catch (error) {
    if (loading?.isConnected) bridgeText(loading, '读取文件列表失败。可关闭后重试。');
    throw error;
  }
  if (!entries) return;
  const element = modal(title, '<p class="file-path">' + esc(active) + (relative ? ' / ' + esc(relative) : '') + '</p>'
    + '<div class="file-actions">' + (relative ? '<button class="outline-btn" data-parent>' + icon('back') + '上一级</button>' : '')
    + '<button class="outline-btn" data-create>' + icon('plus') + '新建文本</button>'
    + '<button class="outline-btn" data-pick>更换目录</button><button class="outline-btn" data-explorer>在资源管理器打开</button>'
    + '</div><p class="modal-note">' + (entries.truncated ? '只显示目录中的前 300 条记录。' : '选择文件按需读取。') + '</p><div class="file-list">'
    + (entries.entries.map((item,index) => '<button type="button" class="file-row" data-file="' + index + '"' + (!item.directory && !item.editable ? ' disabled' : '')
      + '>' + icon(item.directory ? 'folder' : 'prompt') + esc(item.name) + '</button>').join('') || '<p class="modal-note">此目录为空。</p>') + '</div>');
  element.onclick = event => {
    const button = event.target.closest('button');
    if (!button || project?.id !== id) return;
    const act = async () => {
      if (button.hasAttribute('data-parent')) return browseFiles(relative.split('/').slice(0,-1).join('/'));
      if (button.hasAttribute('data-pick')) return bindLocalAndBrowse({pick:true});
      if (button.hasAttribute('data-explorer')) return api(url + '/open','POST',{});
      if (button.hasAttribute('data-create')) return editFile(relative,null);
      const item = entries.entries[Number(button.dataset.file)];
      if (!item) return;
      const path = [relative,item.name].filter(Boolean).join('/');
      return item.directory ? browseFiles(path) : editFile(relative,item.name);
    };
    act().catch(errorToast);
  };
}

function fileEditor(name, text, note, readOnly = false) {
  const editor = modal(name || '新建 UTF-8 文本', '<form class="form file-editor">'
    + (name ? '' : '<label>文件名<input name="name" placeholder="文件名.md" required maxlength="150" pattern="[^/\\\\]+"></label>')
    + '<label>内容<textarea name="text"' + (readOnly ? ' readonly' : '') + '></textarea></label>'
    + '<p class="modal-note">' + esc(note) + '</p>'
    + '<div class="form-actions"><button type="button" class="outline-btn" data-back>' + icon('back') + '返回文件</button>'
    + (readOnly ? '' : '<button type="submit" class="primary-btn">保存</button>') + '</div></form>');
  editor.querySelector('textarea').value = text || '';
  if (readOnly) editor.querySelector('form').onsubmit = event => event.preventDefault();
  return editor;
}

async function editFile(folder, name) {
  const id = project.id;
  const root = fileRoute(id,'local');
  const relative = name ? [folder,name].filter(Boolean).join('/') : null;
  let current = name ? await readInFileView(root + '/read?path=' + encodeURIComponent(relative)) : null;
  if (name && !current) return;
  const element = fileEditor(name, current?.text, '保存到已选项目目录。文件版本变化时会拒绝覆盖。');
  element.querySelector('[data-back]').onclick = () => browseFiles(folder).catch(errorToast);
  formSubmit(element.querySelector('form'), async data => {
    const destination = relative || [folder,data.get('name').trim()].filter(Boolean).join('/');
    const showResult = fileViewIntent();
    let saved;
    try { saved = await api(root + '/write','PUT',{relative:destination,text:data.get('text'),revision:current?.revision,create:!name}); }
    catch (error) {
      if (showResult()) throw error;
      return;
    }
    if (name) current = {revision:saved.revision};
    if (!showResult()) return;
    toast('已保存 ' + destination);
    if (!name) await browseFiles(folder);
  });
}

function toggleRail(side, toggle = true) {
  const layout = byId('layout');
  const closed = toggle ? layout.classList.toggle(side + '-closed') : layout.classList.toggle(side + '-closed',getStored(side) === 'true');
  const button = byId('collapse-' + side);
  button.setAttribute('aria-label',(closed ? '展开' : '收起') + (side === 'left' ? '左' : '右') + '侧栏');
  button.title = button.getAttribute('aria-label');
  if (toggle) setStored(side,String(closed));
}

byId('project-select').onchange = event => openProject(event.target.value).catch(error => {
  if (project) event.target.value = project.id;
  errorToast(error);
});
byId('new-project').onclick = newProject;
byId('rename-project').onclick = renameProject;
byId('project-directory').onclick = () => { void chooseProjectFolder(); };
byId('delete-project').onclick = deleteProject;
byId('retry-save').onclick = () => {
  if (project && !pendingSaves.has(project.id) && byId('save-status').classList.contains('unsaved')) void save(project);
};
byId('goal-input').oninput = event => {
  if (!project) return;
  const text = event.target.value;
  const run = liveInputRun();
  if (run) {
    liveInputErrors.delete(run.id);
    const initial = run.awaitingInput === true;
    saveLiveInputDraft(liveInputKey(initial),{runId:run.id,text,initial,targetId:initial ? '' : byId('guidance-target').value});
  } else goalDraft = text === currentInput() ? null : {id:project.id,text};
  renderGoalInput();
};
byId('guidance-target').onchange = event => {
  const run = liveInputRun();
  if (!run) return;
  liveInputTargets.set(run.id,event.target.value);
  const draft = getLiveInputDraft(liveInputKey());
  if (draft?.text) saveLiveInputDraft(liveInputKey(),{runId:run.id,text:draft.text,targetId:event.target.value});
};
byId('save-goal').onclick = () => {
  if (liveInputRun()) void sendLiveInput();
  else void commitGoalInput();
};
byId('goal-input').onkeydown = event => {
  if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.isComposing) return;
  event.preventDefault();
  if (!byId('save-goal').disabled) byId('save-goal').click();
};
byId('workflow-mode').onchange = event => { void switchWorkflowMode(event.target.value); };
byId('workflow-objective').oninput = byId('workflow-criteria').oninput = updateWorkflowDraft;
byId('save-workflow').onclick = () => { void commitWorkflowSettings(); };
byId('copy-output').onclick = async () => {
  if (!finishedOutput) return;
  try {
    await navigator.clipboard.writeText(finishedOutput);
    toast('已复制成品。');
  } catch {
    const field = byId('finished-output');
    field.focus();
    field.select();
    toast('已选中成品，按 Ctrl+C 复制。');
  }
};
byId('settings-btn').onclick = () => settings();
byId('start-btn').onclick = () => start();
byId('pause-btn').onclick = () => command(latestRun?.status === 'paused' ? 'resume' : 'pause');
byId('stop-btn').onclick = () => command('stop');
byId('collapse-left').onclick = () => toggleRail('left');
byId('collapse-right').onclick = () => toggleRail('right');
byId('local-btn').onclick = () => browseFiles().catch(errorToast);
byId('drive-btn').onclick = () => googleFiles();
byId('connections-btn').onclick = byId('bridge-needed').onclick = byId('start-pairing-btn').onclick = () => connections().catch(errorToast);
byId('cancel-pairing-btn').onclick = event => {
  const provider = event.currentTarget.dataset.pairingProvider;
  if (provider) void changePairing('cancel-pairing', undefined, provider);
  else void connections().catch(errorToast);
};
byId('pairing-requests').addEventListener('click', event => {
  handlePairingDecision(event.target.closest('button'));
});
dialog.addEventListener('close', () => {
  if (!dialog.open) {
    connectionPanel = null;
    googlePanel = null;
    closeSyncPanel();
  }
});
dialog.addEventListener('cancel', event => {
  if (deletingProjectId || deletingSessionId) event.preventDefault();
});
byId('close-modal').onclick = () => { if (!deletingSessionId) dialog.close(); };
rosterMenu.id = 'session-menu';
rosterMenu.className = 'session-menu';
rosterMenu.setAttribute('popover','auto');
rosterMenu.setAttribute('role','group');
rosterMenu.setAttribute('aria-label','会话操作');
rosterMenu.innerHTML = '<button type="button" data-roster-action="add">添加到画布</button>'
  + '<button type="button" data-roster-action="rename">重命名会话</button>'
  + '<button type="button" class="roster-disconnect" data-roster-action="disconnect">删除会话</button>';
document.body.append(rosterMenu);
rosterMenu.addEventListener('click', event => {
  const action = event.target.closest('[data-roster-action]')?.dataset.rosterAction;
  const id = rosterMenu.dataset.rosterSession;
  if (!action || rosterMenu.dataset.rosterProject !== project?.id) return;
  rosterMenu.hidePopover();
  if (action === 'add') {
    const content = rosterNode(id);
    if (content && !deletingProjectId) canvas.addNode(content,false);
  } else {
    confirmRosterAction(id,action);
  }
});
byId('session-list').addEventListener('dragstart', event => {
  const item = event.target.closest('[data-session]');
  if (!item || !event.dataTransfer) return;
  const content = rosterNode(item.dataset.session);
  if (!content) return;
  event.dataTransfer.effectAllowed = 'copy';
  event.dataTransfer.setData('application/x-collab-node',JSON.stringify(content));
  event.dataTransfer.setData('text/plain',content.title);
});
byId('session-list').addEventListener('contextmenu', event => {
  const item = event.target.closest('[data-session],[data-manage-session]');
  if (!item) return;
  event.preventDefault();
  openRosterMenu(item.dataset.session || item.dataset.manageSession,event.clientX,event.clientY);
});
byId('session-list').addEventListener('click', event => {
  const trigger = event.target.closest('[data-manage-session]');
  if (trigger) {
    if (rosterMenu.matches(':popover-open') && rosterMenu.dataset.rosterSession === trigger.dataset.manageSession) {
      rosterMenu.hidePopover();
      return;
    }
    const rect = trigger.getBoundingClientRect();
    openRosterMenu(trigger.dataset.manageSession,rect.left,rect.bottom + 4);
    return;
  }
  const item = event.target.closest('[data-session]');
  if (!item || !project) return;
  const id = item.dataset.session;
  const placements = sessionPlacements(id);
  if (placements.length) {
    const lastTask = latestRun?.tasks?.findLast(task => placements.some(node => node.id === task.to.id));
    canvas.focusNode(lastTask?.to.id || placements[0].id);
    return;
  }
  const content = rosterNode(id);
  if (content) canvas.addNode(content);
});
function hasUnsavedCanvas() {
  return Boolean(goalDraft || workflowDraft) || pendingSaves.size > 0 || Boolean(project && byId('save-status').classList.contains('unsaved'));
}

async function waitForCanvasClose() {
  if (goalDraft || workflowDraft || pendingSaves.size) toast('正在等待画布保存…');
  await finishPendingEdits(project?.id);
  while (pendingSaves.size) await Promise.all([...pendingSaves.values()]);
  return !hasUnsavedCanvas();
}

window.canvasDesktop?.onCloseRequested?.(waitForCanvasClose);
window.addEventListener('beforeunload', event => {
  if (!hasUnsavedCanvas()) return;
  event.preventDefault();
  event.returnValue = '';
});

toggleRail('left',false);
toggleRail('right',false);
try {
  projectList = await api('/api/projects');
  const saved = getStored('project');
  const selected = projectList.find(item => item.id === saved) || projectList[0];
  if (selected) await openProject(selected.id);
  else activateProject(null,null);
  timer = setInterval(refreshRun,340);
  setInterval(async () => {
    if (bridgePolling || connectionPanel?.refreshing) return;
    bridgePolling = true;
    try { await refreshBridge(); }
    finally { bridgePolling = false; }
  },1000);
} catch (error) {
  saveStatus('未连接到本机服务', true);
  errorToast(error);
}
