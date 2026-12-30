const providerNames = {codex:'Codex',antigravity:'反重力'};
const kinds = {
  brief:'任务拆分',prompt:'原始提示词',compose:'生成任务提示词',dispatch:'下游派发',
  question:'下游回问',answer:'上游答复',return:'方案回传',summary:'最后回传',
  route:'分支批阅',review:'总控验收',revision:'总控打回',
  guidance:'实时引导',
};
const runStates = {running:'运行中',paused:'已暂停',stopped:'已停止',failed:'失败',completed:'已完成',interrupted:'已中断'};
const waitingStates = new Set(['dispatched','received','processing']);
const deliveryEvents = new Set(['dispatch','retry','retried','wake','wake-unknown','wake-confirmed','guard','claim-tool','receive','complete-tool','reply','failed','stopped']);
const dateTime = new Intl.DateTimeFormat('zh-CN',{
  timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false,
});

const escape = value => String(value ?? '').replace(/[&<>"']/gu, sign =>
  ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[sign]));
const nameOf = entry => entry?.title || providerNames[entry?.provider] || '协作画布';
const icon = name => '<svg aria-hidden="true"><use href="#i-' + name + '"/></svg>';
const formatDate = value => {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? dateTime.format(timestamp) : '';
};

function taskStatus(task) {
  switch (task.status) {
    case 'dispatched':
      if (task.claimToolCheckedAt) return '领取工具已核对';
      if (task.guardCheckedAt) return '目标回合已核对';
      if (task.wakeDetail === 'queued-not-resumed') return '已入队，待恢复';
      if (task.wakeOutcome === 'accepted') return '已提交唤醒';
      if (task.wakeOutcome === 'uncertain') return '唤醒结果未确认';
      if (task.wakeConfirmedAt) return 'Sidecar 已确认';
      return '等待接收';
    case 'received':
    case 'processing':
      if (task.completeToolCheckedAt) return '回传工具已核对';
      if (task.status === 'processing') return '处理中';
      return '已领取，待回传';
    case 'replied': return '已回传';
    case 'failed': return '失败';
    case 'stopped': return '已停止';
    default: return task.status === 'cancelled' ? '已取消' : '待处理';
  }
}

function taskTone(task) {
  if (task.status === 'failed') return 'error';
  if (task.status === 'replied') return 'success';
  return waitingStates.has(task.status) ? 'active' : 'muted';
}

function liveTasks(run, tasks) {
  if (!['running','paused'].includes(run?.status)) return [];
  const ids = Array.isArray(run.activeTaskIds) ? new Set(run.activeTaskIds) : null;
  return tasks.filter(task => waitingStates.has(task.status) && (!ids || ids.has(task.id)));
}

function sessionsFrom(tasks) {
  const groups = new Map();
  for (const task of tasks) {
    if (!task.to?.id) continue;
    const tasksForSession = groups.get(task.to.id) || [];
    tasksForSession.push(task);
    groups.set(task.to.id,tasksForSession);
  }
  return groups;
}

function statusChip(text, tone = 'muted') {
  return '<span class="activity-chip" data-tone="' + tone + '">' + escape(text) + '</span>';
}

function sessionRow(tasks, selected, active = false) {
  const task = tasks.at(-1);
  const { to } = task;
  const provider = Object.hasOwn(providerNames,to.provider) ? to.provider : 'activity';
  const name = nameOf(to);
  const kind = kinds[task.kind] || '协作交接';
  return '<button type="button" class="activity-session activity-entry" data-activity-session="' + escape(to.id)
    + '" data-activity-key="' + (active ? 'live-' : 'session-') + escape(to.id) + '" title="' + escape(name)
    + '" aria-pressed="' + (selected === to.id) + '"><span class="activity-provider" data-provider="' + provider + '">'
    + icon(provider) + '</span><span class="activity-entry-label"><strong>' + escape(name) + '</strong><small>'
    + escape(kind) + (tasks.length > 1 && active ? ' · ' + tasks.length + ' 条任务' : '') + '</small></span>'
    + statusChip(taskStatus(task),taskTone(task)) + '</button>';
}

function handoffRow(task, currentId) {
  const kind = kinds[task.kind] || '协作交接';
  return '<button type="button" class="activity-entry activity-handoff" data-activity-task="' + escape(task.id)
    + '" data-activity-key="handoff-' + escape(task.id) + '" aria-pressed="' + (currentId === task.id) + '">'
    + '<span class="activity-entry-label"><strong>' + escape(kind) + '</strong><small>'
    + escape(nameOf(task.from)) + ' → ' + escape(nameOf(task.to)) + '</small></span>'
    + '<span class="activity-round">第 ' + escape(task.round) + ' 轮</span>' + statusChip(taskStatus(task),taskTone(task))
    + '</button>';
}

function guidanceLabel(entry) {
  return {
    queued:'排队中', dispatched:'已派发', received:'已接收', applied:'已回传',
    failed:'失败', stopped:'已停止',
  }[entry.status] || '已记录';
}

function guidanceTone(entry) {
  return entry.status === 'applied' ? 'success' : entry.status === 'failed' ? 'error'
    : entry.status === 'dispatched' || entry.status === 'received' ? 'active' : 'muted';
}

function guidanceRow(entry, currentId) {
  const words = Array.from(entry.text.trim().replace(/\s+/gu,' '));
  const preview = words.slice(0,68).join('') + (words.length > 68 ? '…' : '');
  return '<button type="button" class="activity-entry activity-handoff" data-activity-guide="' + escape(entry.id)
    + '" data-activity-key="guide-' + escape(entry.id) + '" aria-pressed="' + (currentId === entry.id) + '">'
    + '<span class="activity-entry-label"><strong>' + escape(preview) + '</strong><small>发给 ' + escape(nameOf(entry.to))
    + '</small></span>' + statusChip(guidanceLabel(entry),guidanceTone(entry)) + '</button>';
}

function textCard(label, value, key, texts) {
  texts[key] = value;
  const name = '复制' + label;
  return '<section class="activity-text-card"><header><h4>' + escape(label) + '</h4>'
    + '<button type="button" class="activity-text-action" data-activity-copy data-activity-key="copy-' + escape(key)
    + '" aria-label="' + escape(name) + '" title="' + escape(name) + '">' + icon('copy') + '复制</button></header>'
    + '<pre tabindex="0" data-activity-text="' + escape(key) + '" data-activity-key="text-' + escape(key)
    + '" aria-label="' + escape(label) + '"></pre></section>';
}

function taskDetail(run, task, texts) {
  const events = (run.events || []).filter(event => event.taskId === task.id);
  const delivery = events.findLast(event => deliveryEvents.has(event.type) && event.text);
  const received = Boolean(task.receivedAt)
    || ['received','processing','replied'].includes(task.status) || events.some(event => event.type === 'receive' || event.type === 'reply');
  const reply = task.status === 'replied' || events.some(event => event.type === 'reply')
    ? (typeof task.reply === 'string' ? task.reply : task.reply?.text) : '';
  const title = kinds[task.kind] || '协作交接';
  const route = nameOf(task.from) + ' → ' + nameOf(task.to);
  const status = taskStatus(task);
  const progress = task.status === 'failed' ? task.error || delivery?.text
    : task.status === 'dispatched' && task.claimToolCheckedAt ? '等待领取结果。'
      : waitingStates.has(task.status) && task.completeToolCheckedAt ? '等待回传结果。' : delivery?.text;
  const timestamp = formatDate(delivery?.time || task.repliedAt || task.receivedAt || task.createdAt);
  return '<section class="activity-task-detail" aria-label="' + escape(title) + '">'
    + '<header class="activity-detail-heading"><div><h3>' + escape(title) + '</h3><p>' + escape(route)
    + ' · 第 ' + escape(task.round) + ' 轮</p></div>' + statusChip(status,taskTone(task)) + '</header>'
    + (progress && progress !== status ? '<p class="activity-progress" data-tone="' + taskTone(task) + '">' + escape(progress) + '</p>' : '')
    + (timestamp ? '<p class="activity-time">' + escape(timestamp) + '</p>' : '')
    + (typeof task.prompt === 'string' ? textCard(received ? '完整实际提示词' : '待发送提示词',task.prompt,task.id + '/prompt',texts) : '')
    + (reply ? textCard(task.kind === 'compose' ? '生成的下游提示词' : '会话回传',reply,task.id + '/reply',texts) : '')
    + '</section>';
}

function guidanceDetail(entry, texts) {
  return '<section class="activity-task-detail" aria-label="实时引导">'
    + '<header class="activity-detail-heading"><div><h3>实时引导</h3><p>发给 ' + escape(nameOf(entry.to)) + '</p></div>'
    + statusChip(guidanceLabel(entry),guidanceTone(entry)) + '</header>'
    + (entry.error ? '<p class="activity-progress" data-tone="error">' + escape(entry.error) + '</p>' : '')
    + textCard('用户引导',entry.text,'guide/' + entry.id,texts) + '</section>';
}

function empty(text) {
  return '<p class="activity-empty">' + escape(text) + '</p>';
}

export function createActivityRail(root, { onSelectRun, onRetry, onNotify } = {}) {
  root.innerHTML = '<div class="activity-main"><div data-activity-overview></div><div data-activity-live></div><div data-activity-detail></div></div>'
    + '<section class="activity-history" aria-label="协作回看"><header class="activity-history-tabs"><div role="group" aria-label="回看类型">'
    + '<button type="button" data-activity-tab="handoffs">交接</button><button type="button" data-activity-tab="sessions">会话</button>'
    + '<button type="button" data-activity-tab="guidance">引导</button>'
    + '</div><button type="button" class="activity-text-action" data-activity-older aria-expanded="false">历史运行</button></header>'
    + '<div class="activity-history-list" data-activity-history></div><div class="activity-older-list" data-activity-runs hidden></div></section>';
  const main = root.querySelector('.activity-main');
  const regions = Object.fromEntries(['overview','live','detail','history','runs']
    .map(name => [name,root.querySelector('[data-activity-' + name + ']')]));
  const tabs = [...root.querySelectorAll('[data-activity-tab]')];
  const olderButton = root.querySelector('[data-activity-older]');
  const htmlByRegion = new Map();
  let state = {};
  let selection = null;
  let tab = 'handoffs';
  let showOlder = false;

  function setTexts(node, texts) {
    if (!texts) return;
    for (const pre of node.querySelectorAll('pre[data-activity-text]')) {
      const value = texts[pre.dataset.activityText];
      if (pre.textContent !== value) pre.textContent = value;
    }
  }

  function setRegion(node, html, texts) {
    if (htmlByRegion.get(node) === html) {
      setTexts(node,texts);
      return;
    }
    const active = document.activeElement;
    const focused = node.contains(active) ? active.dataset.activityKey : '';
    const scrolls = new Map([...node.querySelectorAll('pre[data-activity-key]')]
      .map(pre => [pre.dataset.activityKey,[pre.scrollTop,pre.scrollLeft]]));
    node.innerHTML = html;
    htmlByRegion.set(node,html);
    setTexts(node,texts);
    if (focused) node.querySelector('[data-activity-key="' + CSS.escape(focused) + '"]')?.focus({preventScroll:true});
    for (const pre of node.querySelectorAll('pre[data-activity-key]')) {
      const scroll = scrolls.get(pre.dataset.activityKey);
      if (scroll) [pre.scrollTop,pre.scrollLeft] = scroll;
    }
  }

  function paint() {
    const run = state.historicalRun || state.latestRun;
    const tasks = run?.tasks || [];
    const guidance = run?.guidance || [];
    const selectedGuide = selection?.kind === 'guidance' ? guidance.find(entry => entry.id === selection.id) : null;
    const active = state.historicalRun || state.loadingRunId ? [] : liveTasks(run,tasks);
    const allSessions = sessionsFrom(tasks);
    const activeSessions = sessionsFrom(active);
    const sessionId = selection?.kind === 'session' ? selection.id : '';
    const defaultTask = run?.status === 'completed' ? null
      : active.find(task => task.id === run?.activeTaskId) || active.at(-1) || tasks.at(-1);
    const task = selection?.kind === 'session'
      ? activeSessions.get(sessionId)?.at(-1) || allSessions.get(sessionId)?.at(-1)
      : selection?.kind === 'task' ? tasks.find(item => item.id === selection.id)
        : selectedGuide ? tasks.find(item => item.id === selectedGuide.taskId) : defaultTask;
    const selectedSession = sessionId || task?.to?.id;
    const awaiting = run?.awaitingInput === true && ['running','paused'].includes(run.status);
    const status = state.loadingRunId ? '正在读取历史…' : awaiting && run.status === 'running' ? '等待输入' : runStates[run?.status] || '尚未开始';
    const tone = run?.status === 'running' && !awaiting ? 'active' : run?.status === 'completed' ? 'success' : run?.status === 'failed' ? 'error' : 'muted';
    const controls = (state.historicalRun || state.loadingRunId)
      ? '<button type="button" class="activity-text-action" data-activity-run="" data-activity-key="follow">回到当前</button>'
      : (run?.status === 'failed' && run.retryable && onRetry
        ? '<button type="button" class="activity-text-action" data-activity-retry data-activity-key="retry"'
          + (state.busy ? ' disabled' : '') + '>重试投递</button>' : '');
    setRegion(regions.overview,'<div class="activity-overview">' + statusChip(status,tone)
      + (controls ? '<div class="activity-overview-action">' + controls + '</div>' : '') + '</div>');

    setRegion(regions.live, activeSessions.size ? '<section class="activity-live" aria-label="正在参与的会话">'
      + '<h3>当前会话</h3><div class="activity-session-list">'
      + [...activeSessions.values()].map(items => sessionRow(items,selectedSession,true)).join('') + '</div></section>' : '');

    const focusName = nameOf(state.sessions?.find(node => node.id === sessionId));
    const texts = Object.create(null);
    const detail = state.loadingRunId ? empty('正在读取所选运行…')
      : awaiting ? empty(run.status === 'paused'
        ? '可先在左侧提交输入，继续后交给 ' + nameOf(run.origin) + '。'
        : '请在左侧输入并发送。' + nameOf(run.origin) + ' 收到后才会开始处理。')
        : task ? taskDetail(run,task,texts)
        : selectedGuide ? guidanceDetail(selectedGuide,texts)
        : run?.error ? '<p class="activity-progress" data-tone="error">' + escape(run.error) + '</p>'
          : sessionId ? empty(focusName + ' 在本次运行中暂无交接。')
            : empty(run?.status === 'completed' && tasks.length ? '可从下方选择交接，查看本轮详情。'
              : run ? '暂无交接。' : '开始协作后，这里会显示会话进度和交接。');
    setRegion(regions.detail,'<div class="activity-detail">' + detail + '</div>',texts);

    for (const button of tabs) button.setAttribute('aria-pressed',String(button.dataset.activityTab === tab));
    const historyRows = tab === 'sessions'
      ? [...allSessions.values()].map(items => sessionRow(items,selectedSession)).join('') || empty('暂无会话记录')
      : tab === 'guidance'
        ? [...guidance].reverse().map(entry => guidanceRow(entry,selectedGuide?.id)).join('') || empty('暂无引导记录')
        : [...tasks].reverse().map(item => handoffRow(item,task?.id)).join('') || empty('暂无交接记录');
    setRegion(regions.history,historyRows);

    const records = (state.records || []).filter(entry => entry.id !== state.latestRun?.id);
    olderButton.hidden = !records.length;
    olderButton.setAttribute('aria-expanded',String(showOlder));
    regions.runs.hidden = !showOlder || !records.length;
    setRegion(regions.runs,showOlder ? records.map(entry => '<button type="button" class="activity-entry activity-run-item" data-activity-run="'
      + escape(entry.id) + '" data-activity-key="run-' + escape(entry.id) + '" aria-pressed="' + (state.historicalRun?.id === entry.id)
      + '"><span>' + escape(formatDate(entry.startedAt) || '运行记录') + '</span>'
      + statusChip(runStates[entry.status] || entry.status) + '</button>').join('') : '');
  }

  async function copyText(button) {
    const pre = button.closest('.activity-text-card')?.querySelector('pre');
    if (!pre) return;
    try {
      await navigator.clipboard.writeText(pre.textContent);
      onNotify?.('已复制完整文本。');
    } catch {
      const range = document.createRange();
      range.selectNodeContents(pre);
      const selected = window.getSelection();
      selected.removeAllRanges();
      selected.addRange(range);
      onNotify?.('已选中文本，按 Ctrl+C 复制。');
    }
  }

  root.addEventListener('click',event => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    if (button.hasAttribute('data-activity-run')) {
      selection = null;
      main.scrollTop = 0;
      if (!button.dataset.activityRun) showOlder = false;
      onSelectRun?.(button.dataset.activityRun);
      return;
    }
    if (button.hasAttribute('data-activity-retry')) return onRetry?.();
    if (button.hasAttribute('data-activity-copy')) { void copyText(button); return; }
    if (button.dataset.activityTab) tab = button.dataset.activityTab;
    else if (button.hasAttribute('data-activity-older')) showOlder = !showOlder;
    else {
      if (button.dataset.activitySession) selection = {kind:'session',id:button.dataset.activitySession};
      else if (button.dataset.activityTask) selection = {kind:'task',id:button.dataset.activityTask};
      else if (button.dataset.activityGuide) selection = {kind:'guidance',id:button.dataset.activityGuide};
      else return;
      main.scrollTop = 0;
    }
    paint();
  });

  return {
    render(next) {
      if (next.projectId !== state.projectId) {
        selection = null;
        showOlder = false;
        main.scrollTop = 0;
      } else if ((next.historicalRun || next.latestRun)?.id !== (state.historicalRun || state.latestRun)?.id) {
        selection = null;
        main.scrollTop = 0;
      }
      state = next;
      paint();
    },
    focusSession(nodeId) {
      if (!nodeId) return;
      if (state.historicalRun || state.loadingRunId) onSelectRun?.('');
      selection = {kind:'session',id:nodeId};
      tab = 'sessions';
      main.scrollTop = 0;
      paint();
    },
    focusTask(taskId) {
      if (state.historicalRun || state.loadingRunId) onSelectRun?.('');
      selection = {kind:'task',id:taskId};
      tab = 'handoffs';
      main.scrollTop = 0;
      paint();
      regions.detail.querySelector('[aria-label="会话回传"]')?.focus();
    },
  };
}
