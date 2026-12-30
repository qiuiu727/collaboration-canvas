const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { chromium } = require(process.env.CANVAS_TEST_PLAYWRIGHT || 'playwright');

const projectRoot = path.resolve(__dirname, '..');
const assetRoot = path.join(projectRoot, 'src', 'ui');
const staticFiles = {
  '/': [assetRoot, 'index.html', 'text/html'],
  '/app.js': [assetRoot, 'app.js', 'text/javascript'],
  '/app.css': [assetRoot, 'app.css', 'text/css'],
  '/canvas.js': [assetRoot, 'canvas.js', 'text/javascript'],
  '/canvas.css': [assetRoot, 'canvas.css', 'text/css'],
  '/activity.js': [assetRoot, 'activity.js', 'text/javascript'],
  '/activity.css': [assetRoot, 'activity.css', 'text/css'],
  '/branches.mjs': [assetRoot, 'branches.mjs', 'text/javascript'],
  '/origin.mjs': [assetRoot, 'origin.mjs', 'text/javascript'],
  '/icon.svg': [assetRoot, 'icon.svg', 'image/svg+xml'],
};
const updatedExecutable = 'C:\\隔离更新\\Codex\\app\\resources\\codex.exe';
const rejectedExecutable = 'C:\\旧启动器\\Codex\\app\\codex.exe';
const executableError = '所选文件是 Codex 桌面启动器。请选择同一安装目录的 app/resources/codex.exe。';
const project = {
  id: 'test-connection', name: '配对验证项目', mode: 'real', goal: '核对配对和启动控件', context: '',
  maxRounds: 10, timeoutSeconds: 90, directory: '', driveDemoFolder: '',
  nodes: [
    {id:'codex', type:'session', provider:'codex', title:'Codex', x:70, y:160, text:'统筹', inputs:['in'], outputs:['out']},
    {id:'ag', type:'session', provider:'antigravity', title:'反重力', x:470, y:160, text:'设计', inputs:['in'], outputs:['out']},
  ],
  edges: [{id:'sample',from:'codex',fromPort:'out',to:'ag',toPort:'in'}],
  workflowConnections:{single:{input:{nodeId:'codex',portId:'in'},output:{nodeId:'ag',portId:'out'}}},
};
const second = { ...project, id:'test-empty', name:'另一个项目', nodes:[], edges:[], workflowConnections:{} };
const cases = [project, second];
const rebinds = [];
const picks = [];
let pickedExecutable = null;
const probes = [];
const cancellations = [];
const pairing = new Map();
const witnessTime = '2026-12-03T08:10:11.123Z';
const claimToolWaiting = '领取工具已核对，等待领取结果';
const completeToolWaiting = '回传工具已核对，等待回传结果';
const commandTimeout = 'Sidecar 已确认派发，未收到 agentapi 执行结果。';
const commandHelp = /查看该项目的 Sidecar 日志.*agentapi 进程/u;
let latest;
let projectListUnavailable = false;
const savingChecks = [];
let delayRunStart = null;
const archivedRuns = [];
const heldRunLists = new Map();
const runListPayloads = new Map();
const runListCounts = new Map();
function json(response, data, status = 200) {
  response.writeHead(status, { 'content-type':'application/json', 'cache-control':'no-store' });
  response.end(JSON.stringify(data));
}

async function serve(request, response) {
  const filename = staticFiles[request.url];
  if (filename) {
    const [folder, file, type] = filename;
    response.writeHead(200, { 'content-type':type + ';charset=UTF-8' });
    response.end(fs.readFileSync(path.join(folder, file)));
    return;
  }
  if (request.url === '/api/projects') {
    if (projectListUnavailable) return json(response,{error:'隔离测试：未连接到本机服务。'},503);
    return json(response,cases);
  }
  const [, , , id, action, item] = request.url.split('/');
  const current = cases.find(project => project.id === id);
  if (!current) { json(response, {error:'没有这个项目。'}, 404); return; }
  if (!action && request.method === 'GET') { json(response, current); return; }
  if (request.method === 'GET' && action === 'bridge') {
    const available = id === project.id;
    const connections = available ? [...pairing.values()] : [];
    json(response, {available, canPickCodex:available, connections, invitations:[], startRequest:null});
    return;
  }
  if (request.method === 'GET' && action === 'runs') {
    const runs = [...(latest ? [latest] : []), ...archivedRuns].filter(run => run.projectId === id);
    if (item === 'latest') json(response, latest?.projectId === id ? latest : null);
    else if (item) json(response, runs.find(run => run.id === item) || null);
    else {
      runListCounts.set(id,(runListCounts.get(id) || 0) + 1);
      const payload = runListPayloads.get(id) || runs;
      const held = heldRunLists.get(id);
      if (held) {
        heldRunLists.delete(id);
        response.once('close',held.closed.resolve);
        held.started.resolve();
        const errorStatus = await held.release.promise;
        if (response.destroyed) return;
        if (errorStatus) return json(response,{error:'隔离测试：暂不可读取运行列表。'},errorStatus);
      }
      json(response,payload);
    }
    return;
  }
  let raw = '';
  for await (const chunk of request) raw += chunk;
  const value = JSON.parse(raw);
  if (!action && request.method === 'PUT') {
    const check = savingChecks.shift();
    if (check) {
      check.started.resolve(value);
      const failed = await check.release.promise;
      if (failed) return json(response,{error:'隔离测试：保存失败。'},503);
    }
    Object.assign(current,value);
    return json(response,current);
  }
  if (action === 'bridge' && value.action === 'pick-codex') {
    picks.push(value);
    json(response, {executable:pickedExecutable});
  } else if (action === 'bridge' && value.action === 'rebind-codex') {
    rebinds.push(value);
    if (value.executable === rejectedExecutable) {
      json(response, {error:executableError}, 400);
      return;
    }
    const connection = pairing.get(value.nodeId);
    connection.providerAvailable = true;
    delete connection.probe;
    json(response, connection);
  } else if (action === 'bridge' && value.action === 'probe') {
    probes.push(value);
    const probe = {status:'waiting',startedAt:witnessTime,message:'已请求唤醒，等待领取测试标记。'};
    pairing.get(value.nodeId).probe = probe;
    json(response, probe, 202);
  } else if (action === 'bridge' && value.action === 'cancel-probe') {
    cancellations.push(value);
    pairing.get(value.nodeId).probe = { status:'cancelled', startedAt:witnessTime, endedAt:witnessTime };
    json(response, { status:'cancelled' });
  } else if (action === 'runs') {
    const delay = delayRunStart;
    delayRunStart = null;
    if (delay) {
      delay.started.resolve();
      await delay.release.promise;
    }
    latest = {id:randomUUID(), mode:value.mode, projectId:id, originId:current.nodes.find(node=>node.type==='session')?.id, status:'running', tasks:[], events:[]};
    json(response, latest, 201);
  } else {
    json(response, {error:'没有这个测试入口。'}, 404);
  }
}

async function mockClipboard(page) {
  await page.addInitScript(() => {
    window.canvasDesktop = {onCloseRequested(callback) { window.testCloseCheck = callback; }};
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async text => {
        if (window.testClipboardBlocked) throw new Error('剪贴板不可用');
        window.testClipboard = text;
      } },
    });
  });
}

async function checkPairingApproval(browser, origin) {
  const page = await browser.newPage({viewport:{width:1360,height:900},deviceScaleFactor:1});
  page.setDefaultTimeout(7000);
  const route = origin + '/api/projects/' + second.id;
  const pending = [];
  const antigravityPending = [];
  const approved = [];
  const invitations = [];
  const actions = [];
  const expiresAt = new Date(Date.now() + 300000).toISOString();
  const windowInfo = {provider:'codex',mentionLabel:'协作',canOpenPlugin:true,canUpdatePlugin:true,expiresAt};
  const antigravityWorkspace = 'D:\\隔离配对\\反重力工作区';
  const antigravityWindow = {provider:'antigravity',mentionLabel:'协作',canOpenPlugin:true,expiresAt,workspace:antigravityWorkspace};
  const projectCopy = structuredClone(second);
  const runtimeStarts = [];
  const projectWrites = [];
  const holdSave = {started:Promise.withResolvers(),release:Promise.withResolvers()};
  const holdApproval = {started:Promise.withResolvers(),release:Promise.withResolvers()};
  let pairing = null;
  let antigravityPairing = null;
  let detectFails = true;
  let pickingCancelled = true;
  let pluginUpdate = {status:409,json:{error:'Codex 登记的协作插件市场路径与画布配对目录不一致。'}};
  page.on('request', request => {
    if (request.method() === 'POST' && request.url() === route + '/runs') runtimeStarts.push(request.postDataJSON());
  });
  await page.route(route, async request => {
    if (request.request().method() === 'PUT') {
      const edit = request.request().postDataJSON();
      projectWrites.push(edit);
      if (projectWrites.length === 1) {
        holdSave.started.resolve();
        await holdSave.release.promise;
      }
      Object.assign(projectCopy,edit);
    }
    await request.fulfill({json:projectCopy});
  });
  await page.route(route + '/bridge', async request => {
    if (request.request().method() === 'GET') {
      return request.fulfill({json:{available:true,canPickCodex:true,connections:approved,invitations,pairing,pairingRequests:pending,
        antigravityWorkspace,antigravityPairing,antigravityPairingRequests:antigravityPending}});
    }
    const body = request.request().postDataJSON();
    actions.push(body);
    if (body.action === 'start-pairing') {
      if (detectFails && !body.executable) {
        detectFails = false;
        return request.fulfill({status:404,json:{error:'未找到正在运行的 Codex 桌面版程序。请打开 Codex，或在手工设置中填写 codex.exe 路径。'}});
      }
      pairing = {...windowInfo,nodeId:randomUUID()};
      return request.fulfill({status:201,json:pairing});
    }
    if (body.action === 'start-antigravity-pairing') {
      antigravityPairing = antigravityWindow;
      return request.fulfill({status:201,json:antigravityPairing});
    }
    if (body.action === 'cancel-antigravity-pairing') {
      antigravityPairing = null;
      antigravityPending.length = 0;
      return request.fulfill({json:{cancelled:true}});
    }
    if (body.action === 'pick-codex') {
      const executable = pickingCancelled ? null : updatedExecutable;
      pickingCancelled = false;
      return request.fulfill({json:{executable}});
    }
    if (body.action === 'cancel-pairing') {
      pairing = null;
      pending.length = 0;
      return request.fulfill({json:{cancelled:true}});
    }
    if (['open-pairing-plugin','open-pairing-setup','open-antigravity-pairing'].includes(body.action)) {
      return request.fulfill({json:{opened:true}});
    }
    if (body.action === 'update-pairing-plugin') return request.fulfill(pluginUpdate);
    if (body.action === 'probe' || body.action === 'cancel-probe' || body.action === 'antigravity-sidecar') {
      const connection = approved.find(item => item.nodeId === body.nodeId);
      assert.equal(connection?.provider,'antigravity');
      if (body.action === 'antigravity-sidecar') {
        connection.sidecarInstalled = true;
        delete connection.sidecarSetupError;
        return request.fulfill({json:{installed:true}});
      }
      connection.probe = {status:body.action === 'probe' ? 'waiting' : 'cancelled',startedAt:new Date().toISOString()};
      return request.fulfill({status:body.action === 'probe' ? 202 : 200,json:connection.probe});
    }
    const isAntigravity = body.action.includes('antigravity');
    const requests = isAntigravity ? antigravityPending : pending;
    const index = requests.findIndex(item => item.id === body.requestId);
    assert.ok(index >= 0);
    const [item] = requests.splice(index,1);
    const nodeId = isAntigravity ? randomUUID() : pairing.nodeId;
    if (isAntigravity) antigravityPairing = null;
    else pairing = null;
    if (['allow-pairing','allow-antigravity-pairing'].includes(body.action)) {
      if (!isAntigravity) {
        holdApproval.started.resolve();
        await holdApproval.release.promise;
      }
      approved.push({
        nodeId, provider:item.provider, model:item.model, conversationId:randomUUID(),
        pluginSeen:true, providerAvailable:true, guardRequired:true,
        ...(isAntigravity && {directory:antigravityWorkspace,workspace:antigravityWorkspace,
          sharedAntigravity:true,sidecarInstalled:true,sidecarSeen:false}),
      });
      if (!item.prompt) return request.fulfill({json:{approved:true,nodeId}});
      const promptNode = {id:item.id,type:'prompt',title:'提示词',x:80,y:70,text:item.prompt,inputs:[],outputs:['out']};
      projectCopy.nodes.push(promptNode);
      return request.fulfill({json:{approved:true,nodeId,promptNode,project:projectCopy}});
    }
    assert.ok(['deny-pairing','deny-antigravity-pairing'].includes(body.action));
    await request.fulfill({json:{approved:false}});
  });
  function request(model, prompt, provider = 'codex') {
    const entry = {id:randomUUID(),provider,model,prompt,requestedAt:new Date().toISOString(),expiresAt};
    (provider === 'antigravity' ? antigravityPending : pending).push(entry);
    return entry;
  }
  try {
    await page.goto(origin);
    await page.locator('#project-select').selectOption(second.id);
    const left = page.locator('.left-panel');
    const start = left.getByRole('button',{name:'开始配对',exact:true});
    const modal = page.locator('#modal');
    const codex = modal.locator('[data-pair-provider="codex"]');
    const antigravity = modal.locator('[data-pair-provider="antigravity"]');
    const guide = modal.locator('#pairing-guide');
    const closePairing = () => page.locator('#close-modal').click();
    const startCodex = async () => {
      await start.click();
      await codex.click();
    };
    const roster = left.locator('#session-list [data-session]');
    const nodes = page.locator('#canvas-host [data-node-type=session]');
    const prompts = page.locator('#canvas-host [data-node-type=prompt]');
    const addPrompt = async () => {
      await page.getByRole('button',{name:'新增提示词',exact:true}).click();
      const editor = page.locator('dialog.canvas-dialog:not(.canvas-branch-dialog)');
      await editor.locator('[data-dialog=cancel]').click();
    };
    const viewport = page.locator('.canvas-viewport');
    assert.equal(await roster.count(),0);
    await page.waitForFunction(() => !document.querySelector('#canvas-host [data-node-type=session]'));
    const picker = modal.getByRole('button',{name:'选择 Codex 程序',exact:true});
    const notice = modal.getByText('未检测到 Codex。可打开 Codex 后重试，或选择本机的 codex.exe。',{exact:true});
    const instruction = guide.getByText('在要接入的 Codex 对话选中 @协作 插件。',{exact:true});
    assert.equal(await left.getByRole('button',{name:'接入反重力',exact:true}).count(),0);
    await start.click();
    await codex.waitFor();
    await antigravity.waitFor();
    assert.deepEqual(actions,[]);
    await codex.click();
    await notice.waitFor();
    await picker.click();
    await notice.waitFor();
    assert.equal(await guide.isVisible(),false);
    assert.deepEqual(actions,[{action:'start-pairing'},{action:'pick-codex'}]);
    await picker.click();
    await instruction.waitFor();
    assert.deepEqual(actions.at(-1),{action:'start-pairing',executable:updatedExecutable});
    await guide.getByText('安装或更新插件',{exact:true}).click();
    await guide.getByRole('button',{name:'在 Codex 打开插件',exact:true}).click();
    await modal.getByText('请在 Codex 完成安装和钩子审核。',{exact:true}).waitFor();
    await guide.getByRole('button',{name:'打开配对目录',exact:true}).click();
    await modal.getByText('已打开配对目录。',{exact:true}).waitFor();
    const update = guide.getByRole('button',{name:'更新协作插件',exact:true});
    await update.click();
    await modal.getByText('Codex 登记的协作插件市场路径与画布配对目录不一致。',{exact:true}).waitFor();
    pluginUpdate = {status:502,json:{error:'Codex 安装「协作」失败。'}};
    await update.click();
    await modal.getByText('Codex 安装「协作」失败。',{exact:true}).waitFor();
    pluginUpdate = {json:{updated:false,version:'0.1.1'}};
    await update.click();
    await modal.getByText('「协作」已是 0.1.1，可直接配对。',{exact:true}).waitFor();
    pluginUpdate = {json:{updated:true,version:'0.1.2'}};
    await update.click();
    await modal.getByText('「协作」已更新至 0.1.2。请在 Codex 审核新的钩子。',{exact:true}).waitFor();

    request('gpt-6.2');
    const modalRequest = modal.getByRole('region',{name:'GPT-6.2 的配对申请'});
    await modalRequest.getByRole('button',{name:'同意',exact:true}).waitFor();
    await closePairing();
    const abandoned = left.getByRole('region',{name:'GPT-6.2 的配对申请'});
    await abandoned.waitFor();
    await left.getByRole('button',{name:'取消配对',exact:true}).click();
    await abandoned.waitFor({state:'detached'});
    await start.waitFor();
    assert.equal(await roster.count(),0);

    await startCodex();
    await instruction.waitFor();
    await closePairing();
    const declined = request('gpt-6.2-sol','这段文字随拒绝丢弃');
    const first = left.getByRole('region',{name:'GPT-6.2 Sol 的配对申请'});
    await first.getByRole('heading',{name:'GPT-6.2 Sol 正在尝试配对'}).waitFor();
    assert.equal(await roster.count(),0);
    assert.equal(await nodes.count(),0);
    await first.getByRole('button',{name:'拒绝',exact:true}).click();
    await first.waitFor({state:'detached'});
    assert.equal(await roster.count(),0);
    assert.equal(await prompts.count(),0);

    await startCodex();
    await instruction.waitFor();
    await closePairing();
    const text = '逐字核对 <img src="ignored" onerror="alert(1)">\n  保留缩进和 🧪';
    const accepted = request('gpt-6.2-astra',text);
    const next = left.getByRole('region',{name:'GPT-6.2 Astra 的配对申请'});
    await next.getByRole('heading',{name:'GPT-6.2 Astra 正在尝试配对'}).waitFor();
    assert.equal(await roster.count(),0);
    assert.equal(await next.locator('pre').textContent(),text);
    assert.equal(await next.locator('pre img').count(),0);
    assert.equal(await prompts.count(),0);
    await addPrompt();
    await holdSave.started.promise;
    await next.getByRole('button',{name:'同意',exact:true}).click();
    await left.getByText('正在同意配对…',{exact:true}).waitFor();
    assert.equal(actions.at(-1).action,'start-pairing');
    holdSave.release.resolve();
    await holdApproval.started.promise;
    await addPrompt();
    assert.equal(await prompts.count(),2);
    assert.equal(projectWrites.length,1);
    holdApproval.release.resolve();
    await next.waitFor({state:'detached'});
    await roster.waitFor();
    const imported = prompts.filter({hasText:text.split('\n')[0]});
    await imported.waitFor();
    assert.equal(await imported.locator('.canvas-node-text').textContent(),text);
    await page.locator('#save-status').getByText('已保存到本机',{exact:true}).waitFor();
    assert.equal(projectWrites.length,2);
    assert.equal(projectCopy.nodes.length,3);
    assert.deepEqual(projectCopy.nodes.filter(node => node.id === accepted.id).map(node => node.text),[text]);
    assert.deepEqual(projectCopy.edges,[]);
    assert.equal(await roster.locator('.session-name').textContent(),'GPT-6.2 Astra');
    assert.equal(await roster.getAttribute('draggable'),'true');
    assert.equal(await nodes.count(),0);
    assert.equal(await page.locator('#start-btn').isDisabled(),true);
    await roster.dragTo(viewport,{targetPosition:{x:360,y:240}});
    await nodes.waitFor();
    assert.equal(await nodes.locator('.canvas-node-title').textContent(),'GPT-6.2 Astra');
    assert.deepEqual(runtimeStarts,[]);
    assert.deepEqual(actions,[
      {action:'start-pairing'}, {action:'pick-codex'}, {action:'pick-codex'},
      {action:'start-pairing',executable:updatedExecutable},
      {action:'open-pairing-plugin'}, {action:'open-pairing-setup'},
      {action:'update-pairing-plugin'}, {action:'update-pairing-plugin'},
      {action:'update-pairing-plugin'}, {action:'update-pairing-plugin'}, {action:'cancel-pairing'},
      {action:'start-pairing'}, {action:'deny-pairing',requestId:declined.id},
      {action:'start-pairing'}, {action:'allow-pairing',requestId:accepted.id},
    ]);
    await startCodex();
    await instruction.waitFor();
    await closePairing();
    request('gpt-6.2');
    const withoutText = left.getByRole('region',{name:'GPT-6.2 的配对申请'});
    await withoutText.waitFor();
    assert.equal(await withoutText.locator('pre').count(),0);
    await withoutText.getByRole('button',{name:'同意',exact:true}).click();
    await withoutText.waitFor({state:'detached'});
    await roster.locator('.session-name').filter({hasText:/^GPT-6\.2$/}).waitFor();
    assert.equal(await prompts.count(),3);
    assert.equal(projectCopy.nodes.filter(node => node.type === 'prompt').length,3);

    await startCodex();
    await instruction.waitFor();
    await antigravity.click();
    const antigravityPanel = modal.locator('[data-antigravity-pairing]');
    const antigravityInstruction = antigravityPanel.getByText('在要接入的反重力对话发送 @协作。',{exact:true});
    await antigravityInstruction.waitFor();
    assert.equal(await antigravity.getAttribute('aria-pressed'),'true');
    assert.equal(await guide.isVisible(),false);
    await codex.click();
    await instruction.waitFor();
    assert.equal(await codex.getAttribute('aria-pressed'),'true');
    await antigravity.click();
    await antigravityInstruction.waitFor();
    assert.equal(invitations.length,0);
    assert.deepEqual(actions.slice(-2).map(body => body.action),['start-pairing','start-antigravity-pairing']);
    await antigravityPanel.getByText('首次使用或找不到插件',{exact:true}).click();
    await antigravityPanel.locator('[data-antigravity-pairing-workspace] code').getByText(antigravityWorkspace,{exact:true}).waitFor();
    await antigravityPanel.locator('[data-open-antigravity-pairing]').click();
    await antigravityPanel.getByText('请在反重力打开项目，并在目标对话发送 @协作。',{exact:true}).waitFor();
    assert.deepEqual(actions.at(-1),{action:'open-antigravity-pairing'});

    const model = 'gemini-3.6-flash-medium';
    const requestName = model + ' 的配对申请';
    const agDeclined = request(model,'拒绝后不会加入画布','antigravity');
    const shownRequest = antigravityPanel.getByRole('region',{name:requestName});
    await shownRequest.getByRole('button',{name:'拒绝',exact:true}).click();
    await shownRequest.waitFor({state:'detached'});
    assert.deepEqual(actions.at(-1),{action:'deny-antigravity-pairing',requestId:agDeclined.id});
    assert.equal(await roster.count(),2);
    assert.equal(await prompts.count(),3);

    await antigravity.click();
    await antigravityInstruction.waitFor();
    await antigravityPanel.locator('[data-antigravity-cancel]').click();
    await antigravityInstruction.waitFor({state:'hidden'});
    assert.deepEqual(actions.at(-1),{action:'cancel-antigravity-pairing'});

    await antigravity.click();
    await antigravityInstruction.waitFor();
    const agPrompt = '用两行概括首页布局的改进方向。\n保留键盘操作入口。';
    const agAccepted = request(model,agPrompt,'antigravity');
    await shownRequest.locator('pre').waitFor();
    assert.equal(await shownRequest.locator('pre').textContent(),agPrompt);
    assert.equal(await roster.count(),2);
    if (process.env.CANVAS_ANTIGRAVITY_APPROVAL_CAPTURE) {
      await modal.screenshot({path:process.env.CANVAS_ANTIGRAVITY_APPROVAL_CAPTURE});
    }
    await shownRequest.getByRole('button',{name:'同意',exact:true}).click();
    await shownRequest.waitFor({state:'detached'});
    assert.deepEqual(actions.at(-1),{action:'allow-antigravity-pairing',requestId:agAccepted.id});
    const approvedCard = modal.locator('[data-connection-node]').filter({has:page.getByRole('heading',{name:model,exact:true})});
    await approvedCard.locator('[data-connection-state]').getByText('已连接',{exact:true}).waitFor();
    const session = approved.find(item => item.model === model && item.provider === 'antigravity');
    const dispatch = approvedCard.locator('[data-step=sidecar]');
    const test = approvedCard.getByRole('button',{name:'发送测试消息',exact:true});
    await dispatch.getByText('自动派发',{exact:true}).waitFor();
    await dispatch.getByText('可排队',{exact:true}).waitFor();
    await left.locator('#session-list [data-session="' + session.nodeId + '"]').waitFor();
    assert.equal(await approvedCard.locator('[data-ag-setup-sidecar]').isVisible(),false);
    assert.equal(await test.isEnabled(),true);
    await test.click();
    await approvedCard.getByRole('button',{name:'取消测试',exact:true}).waitFor();
    assert.deepEqual(actions.at(-1),{action:'probe',nodeId:session.nodeId});
    await approvedCard.getByRole('button',{name:'取消测试',exact:true}).click();
    await test.waitFor({state:'visible'});

    session.sidecarInstalled = false;
    session.sidecarPreparing = true;
    await dispatch.getByText('正在准备',{exact:true}).waitFor();
    assert.equal(await approvedCard.locator('[data-ag-setup-sidecar]').isVisible(),false);
    session.sidecarPreparing = false;
    session.sidecarSetupError = '自动派发准备失败，请重试。';
    await dispatch.getByText('准备失败',{exact:true}).waitFor();
    assert.equal(await approvedCard.locator('[data-connection-state]').textContent(),'已连接');
    assert.equal(await test.isEnabled(),false);
    await approvedCard.getByText(session.sidecarSetupError,{exact:true}).waitFor();
    await approvedCard.getByRole('button',{name:'重试自动派发',exact:true}).click();
    await dispatch.getByText('可排队',{exact:true}).waitFor();
    assert.deepEqual(actions.at(-1),{action:'antigravity-sidecar',nodeId:session.nodeId});
    session.sidecarSeen = true;
    await dispatch.getByText('可派发',{exact:true}).waitFor();
    await approvedCard.locator('[data-toggle-connection-card]').click();
    await approvedCard.locator('[data-connection-details]').waitFor({state:'hidden'});
    if (process.env.CANVAS_ANTIGRAVITY_APPROVED_CAPTURE) {
      await approvedCard.screenshot({path:process.env.CANVAS_ANTIGRAVITY_APPROVED_CAPTURE});
    }
    await closePairing();
    await roster.locator('.session-name').getByText(model,{exact:true}).waitFor();
    await prompts.filter({hasText:agPrompt.split('\n')[0]}).waitFor();
    assert.equal(projectCopy.nodes.find(node => node.id === agAccepted.id)?.text,agPrompt);
    assert.deepEqual(runtimeStarts,[]);
  } finally {
    holdSave.release.resolve();
    holdApproval.release.resolve();
    await page.close();
  }
}

async function checkEnrollment(browser) {
  const { startServer } = await import('../src/server.mjs');
  const dataDirectory = await fs.promises.mkdtemp(path.join(__dirname,'plugin-ui-'));
  const desktopToken = randomUUID();
  const antigravityHome = path.join(dataDirectory,'反重力测试配置');
  const workspace = path.join(dataDirectory,'用户选择的反重力工作区');
  const replacementWorkspace = path.join(dataDirectory,'替换的反重力工作区');
  const existingProjectFile = path.join(workspace,'验收原始项目文件.txt');
  const configDirectory = path.join(antigravityHome,'.gemini','config');
  const globalConfig = path.join(configDirectory,'config.json');
  const originalConfig = { fixture:'应当保留',sidecars:{'existing-fixture':{enabled:false}} };
  const picks = [null,workspace];
  let pickerRequests = 0;
  let launchRequests = 0;
  const startFixture = () => startServer({
    port:0,dataDirectory,desktopToken,antigravityHome,
    pickDirectory:async () => { pickerRequests += 1; return picks.shift(); },
    openDirectory:async () => undefined,
    openAntigravity:async () => { launchRequests += 1; },
  });
  let service;
  let scene;
  try {
    const appDirectory = path.join(antigravityHome,'AppData','Local','Programs','antigravity');
    const nativeApi = path.join(appDirectory,'resources','bin','language_server.exe');
    await fs.promises.mkdir(path.dirname(nativeApi),{recursive:true});
    await Promise.all([fs.promises.writeFile(path.join(appDirectory,'Antigravity.exe'),''),fs.promises.writeFile(nativeApi,'')]);
    await fs.promises.mkdir(configDirectory,{recursive:true});
    await fs.promises.mkdir(workspace);
    await fs.promises.mkdir(replacementWorkspace);
    await fs.promises.writeFile(globalConfig,JSON.stringify(originalConfig));
    await fs.promises.writeFile(existingProjectFile,'原始项目内容');
    service = await startFixture();
    async function api(route, payload, { method = payload ? 'POST' : 'GET', token, status = 200 } = {}) {
      const response = await fetch(service.origin + route, {
        method,
        headers:token ? {authorization:'Bearer '+token,'content-type':'application/json'}
          : {'x-canvas-client':'1','x-canvas-desktop':desktopToken,'content-type':'application/json'},
        body:payload ? JSON.stringify(payload) : undefined,
      });
      const text = await response.text();
      assert.equal(response.status,status,text);
      return text ? JSON.parse(text) : null;
    }
    const initial = await api('/api/projects',{ name:'现有会话连接验收',goal:'验证现有对话的交接流程' },{status:201});
    const projectRoute = '/api/projects/' + initial.id;
    const bridge = projectRoute + '/bridge';
    scene = await browser.newContext({
      viewport:{width:1460,height:960},deviceScaleFactor:1,extraHTTPHeaders:{'x-canvas-desktop':desktopToken},
    });
    const page = await scene.newPage();
    page.setDefaultTimeout(10000);
    await mockClipboard(page);
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    await page.goto(service.origin);
    await page.locator('#project-select').selectOption(initial.id);

    const canvas = page.locator('.canvas-viewport');
    const role = name => page.getByRole('button',{ name,exact:true });
    const pageNodes = page.locator('[data-node-type=session]');
    const session = id => page.locator('[data-session="'+id+'"]');
    const connection = id => page.locator('[data-connection-node="'+id+'"]');
    const node = id => page.locator('[data-node-id="'+id+'"][data-node-type=session]');
    const layout = page.locator('#layout');
    const runState = page.locator('#run-state');
    const details = page.locator('[data-activity-detail]');
    const modal = page.locator('#modal');
    const antigravity = modal.locator('[data-pair-provider="antigravity"]');
    const projectWorkspacePicker = modal.locator('[data-ag-project-pick]');
    const projectWorkspacePath = modal.locator('[data-ag-project-path]');
    await page.getByText('从 Codex 或反重力的对话完成登记后，会话会出现在这里。',{exact:true}).waitFor();
    assert.equal(await pageNodes.count(),0);
    assert.equal(await layout.locator('[data-palette="codex"],[data-palette="antigravity"]').count(),0);
    assert.equal(await page.locator('#start-btn').isDisabled(),true);
    await role('开始配对').click();
    await modal.getByRole('heading',{name:'选择会话客户端',exact:true}).waitFor();
    assert.equal(await modal.getByText('反重力和旧配对方式',{exact:true}).count(),0);
    assert.equal(await modal.getByLabel('对话平台',{exact:true}).count(),0);
    assert.equal(await modal.getByRole('button',{name:'生成连接邀请',exact:true}).count(),0);
    await modal.locator('[data-pair-provider="codex"]').waitFor();
    await antigravity.waitFor();
    assert.equal(await page.locator('.left-panel').getByRole('button',{name:'接入反重力',exact:true}).count(),0);
    assert.deepEqual((await api(bridge)).invitations,[]);
    const bridgeAction = async (action, control) => {
      const waiting = page.waitForResponse(response => response.url() === service.origin + bridge
        && response.request().method() === 'POST' && response.request().postDataJSON()?.action === action);
      await control.click();
      const response = await waiting;
      if (action === 'antigravity-set-workspace') assert.deepEqual(response.request().postDataJSON(),{action});
      const result = await response.json();
      assert.ok(response.ok(),JSON.stringify(result));
      return result;
    };
    async function openProjectSettings(control = page.locator('#settings-btn')) {
      await control.click();
      await projectWorkspacePicker.waitFor();
    }
    async function setProjectWorkspace(directory) {
      const result = await bridgeAction('antigravity-set-workspace',projectWorkspacePicker);
      assert.equal(result.workspace,directory);
      await projectWorkspacePath.getByText(directory,{exact:true}).waitFor();
      assert.equal((await api(bridge)).antigravityWorkspace,directory);
    }
    async function verifyWorkspaceReuse(response, invitation, expectedWorkspace) {
      assert.deepEqual(response.request().postDataJSON(),{action:'antigravity-use-workspace',nodeId:invitation.nodeId});
      const outcome = await response.json();
      const card = connection(invitation.nodeId);
      if (expectedWorkspace) {
        assert.ok(response.ok(),JSON.stringify(outcome));
        assert.equal(outcome.workspace,expectedWorkspace);
        await card.locator('[data-ag-workspace] code').getByText(expectedWorkspace,{exact:true}).waitFor();
      } else {
        assert.ok(!response.ok(),JSON.stringify(outcome));
        assert.match(outcome.error,/工作区|目录/u);
        await modal.getByText(outcome.error,{exact:true}).first().waitFor();
        await card.locator('[data-ag-project-settings]').waitFor();
        assert.equal(await card.locator('[data-ag-workspace]').isVisible(),false);
        assert.equal(await card.locator('[data-registration-phrase]').isVisible(),false);
      }
    }
    const waitForWorkspaceReuse = () => page.waitForResponse(response => response.url() === service.origin + bridge
      && response.request().method() === 'POST' && response.request().postDataJSON()?.action === 'antigravity-use-workspace');
    async function invite(expectedWorkspace) {
      // 通过旧接口构造升级前已存在的邀请，验证当前界面仍能接续它。
      const result = await api(bridge,{action:'invite',provider:'antigravity'},{status:201});
      assert.equal(result.provider,'antigravity');
      assert.ok(result.roster);
      await role('接入对话').click();
      const card = connection(result.nodeId);
      await card.waitFor();
      const reuse = waitForWorkspaceReuse();
      await card.locator('[data-ag-use-project-workspace]').click();
      await verifyWorkspaceReuse(await reuse,result,expectedWorkspace);
      return result;
    }
    await openProjectSettings(antigravity);
    assert.deepEqual((await api(bridge)).invitations,[]);
    assert.deepEqual(await bridgeAction('antigravity-set-workspace',projectWorkspacePicker),{canceled:true});
    assert.ok(!(await api(bridge)).antigravityWorkspace);
    assert.deepEqual(await fs.promises.readdir(workspace),[path.basename(existingProjectFile)]);
    await page.locator('#close-modal').click();
    await openProjectSettings();
    await setProjectWorkspace(workspace);
    assert.deepEqual((await api(bridge)).invitations,[]);
    assert.deepEqual(await fs.promises.readdir(workspace),[path.basename(existingProjectFile)]);
    await page.locator('#close-modal').click();
    const first = await invite(workspace);
    const firstCard = connection(first.nodeId);
    const copyWorkspace = firstCard.locator('[data-ag-copy-workspace]');
    const setupSidecar = firstCard.locator('[data-ag-setup-sidecar]');
    const sidecarStep = firstCard.locator('[data-step="sidecar"] small');
    const testMessage = firstCard.getByRole('button',{name:'发送测试消息',exact:true});
    const clipboard = () => page.evaluate(() => window.testClipboard);
    assert.doesNotMatch(await firstCard.innerText(),/README|终端|PowerShell|配对目录中的说明/u);
    assert.equal(await firstCard.getByRole('button',{name:'打开配对目录',exact:true}).count(),0);
    assert.equal(await firstCard.locator('[data-ag-choose-workspace],[data-ag-use-workspace],[data-test-workspace]').count(),0);
    await firstCard.locator('[data-registration-phrase]').waitFor();
    assert.equal(pickerRequests,2);
    assert.equal((await api(bridge)).antigravityWorkspace,workspace);
    const firstPluginDirectory = path.join(workspace,'.agents','plugins',first.pluginName);
    const pluginManifest = path.join(firstPluginDirectory,'plugin.json');
    assert.equal(JSON.parse(await fs.promises.readFile(pluginManifest,'utf8')).name,first.pluginName);
    assert.equal(await fs.promises.readFile(existingProjectFile,'utf8'),'原始项目内容');
    await firstCard.locator('[data-ag-workspace] code').getByText(workspace,{exact:true}).waitFor();
    await copyWorkspace.click();
    assert.equal(await clipboard(),workspace);
    assert.equal(launchRequests,0);
    assert.deepEqual(await bridgeAction('open-antigravity',firstCard.locator('[data-ag-open]')),{opened:true});
    assert.equal(launchRequests,1);
    await firstCard.getByRole('button',{ name:'复制确认短语' }).click();
    const firstCommand = await clipboard();
    assert.equal(firstCommand,first.registration.command);
    assert.deepEqual(JSON.parse(await fs.promises.readFile(globalConfig,'utf8')),originalConfig);
    await sidecarStep.getByText('未连接',{exact:true}).waitFor();
    const installed = await bridgeAction('antigravity-sidecar',setupSidecar);
    assert.equal(installed.installed,true);
    assert.equal(installed.sidecarName,first.sidecarName);
    const sidecarDirectory = path.join(configDirectory,'sidecars',first.sidecarName);
    assert.deepEqual((await fs.promises.readdir(sidecarDirectory)).sort(),['sidecar.json','worker.mjs']);
    const wakeConfig = path.join(antigravityHome,'.gemini','antigravity','sidecar_data',first.sidecarName,'data','canvas-wake.json');
    const wake = JSON.parse(await fs.promises.readFile(wakeConfig,'utf8'));
    const pairingConfig = JSON.parse(await fs.promises.readFile(path.join(first.directory,'canvas-wake.json'),'utf8'));
    assert.equal(wake.token,pairingConfig.token);
    const config = JSON.parse(await fs.promises.readFile(globalConfig,'utf8'));
    assert.equal(config.fixture,originalConfig.fixture);
    assert.deepEqual(config.sidecars['existing-fixture'],originalConfig.sidecars['existing-fixture']);
    assert.equal(config.sidecars[first.sidecarName].enabled,true);
    await sidecarStep.getByText('已启用，等待在线',{exact:true}).waitFor();
    const checked = page.waitForResponse(response => response.url() === service.origin + bridge
      && response.request().method() === 'GET');
    await firstCard.locator('[data-ag-check]').click();
    assert.ok((await checked).ok());
    await sidecarStep.getByText('已启用，等待在线',{exact:true}).waitFor();
    const pending = (await api(bridge)).invitations.find(item => item.nodeId === first.nodeId);
    assert.equal(pending.workspace,workspace);
    assert.equal(pending.sidecarInstalled,true);
    assert.deepEqual((await api(bridge)).connections,[]);
    assert.equal(await page.locator('#session-list [data-session]').count(),0);
    assert.equal(await pageNodes.count(),0);
    assert.ok(!await testMessage.isVisible() || await testMessage.isDisabled());
    if (process.env.CANVAS_PLUGIN_PENDING_CAPTURE) await page.screenshot({path:process.env.CANVAS_PLUGIN_PENDING_CAPTURE});
    await page.locator('#close-modal').click();
    await role('接入对话').click();
    await firstCard.locator('[data-ag-copy-workspace]').waitFor();
    assert.deepEqual((await api(bridge)).invitations.map(item=>item.nodeId),[first.nodeId]);
    async function ledger(pluginDirectory, wakeConfigFile, command, model) {
      const registration = JSON.parse(await fs.promises.readFile(path.join(pluginDirectory,'scripts/canvas-registration.json'),'utf8'));
      const config = JSON.parse(await fs.promises.readFile(wakeConfigFile,'utf8'));
      const guard=JSON.parse(await fs.promises.readFile(path.join(pluginDirectory,'scripts/canvas-guard.json'),'utf8'));
      const conversationId = randomUUID();
      const token = registration.token;
      const wakeToken = config.token;
      const consumerId = randomUUID();
      const condition = { conversationId,consumerId };
      const poll = () => api('/bridge/wake',{ protocol:2, ...condition },{ token:wakeToken,status:204 });
      const waitForWake = async () => {
        const until = Date.now() + 8000;
        while (Date.now() < until) {
          const result = await fetch(service.origin + '/bridge/wake',{
            method:'POST',headers:{authorization:'Bearer '+wakeToken,'content-type':'application/json'},
            body:JSON.stringify({protocol:2,...condition}),
          });
          if (result.status === 200) return result.json();
          assert.equal(result.status,204);
          await new Promise(resolve=>setTimeout(resolve,30));
        }
        assert.fail('没有收到隔离测试的派发。');
      };
      const nudge = async () => {
        const job = await waitForWake();
        assert.equal(job.conversationId,conversationId);
        const wake = {...condition,deliveryId:job.deliveryId,wakeId:job.wakeId};
        assert.deepEqual(await api('/bridge/wake-start',wake,{token:wakeToken}),{started:true});
        const turn = { conversationId,deliveryId:job.deliveryId,turnId:job.deliveryId };
        const send = (behavior = 'accepted') => api('/bridge/wake-report',{ ...wake,outcome:behavior },{token:wakeToken});
        const bind = () => api('/bridge/turn-guard',{...turn,lifecycle:true},{token});
        async function tool(name, text) {
          const args = { deliveryId:job.deliveryId, ...(text === undefined ? {} : {text}) };
          const { guardReceipt } = await api('/bridge/authorize-tool',{...turn,tool:name,arguments:args},{token});
          const result = await api('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',
            params:{name,arguments:{...args,conversationId,guardReceipt}}},{token});
          const value=JSON.parse(result.result.content[0].text);
          assert.equal(value.error,undefined);
          return value;
        }
        return {job,send,bind,tool};
      };
      const hook = spawn(process.execPath,['./scripts/canvas-hook.mjs'],{
        cwd:pluginDirectory,windowsHide:true,stdio:['pipe','pipe','ignore'],
      });
      const closed = once(hook,'close');
      hook.stdin.end(JSON.stringify({
        hookEventName:'PreInvocation',invocationNum:0,lastUserInput:command,conversationId,modelName:model,
      }));
      const output = [];
      for await (const chunk of hook.stdout) output.push(chunk);
      assert.deepEqual(await closed,[0,null]);
      const result = JSON.parse(Buffer.concat(output).toString('utf8'));
      assert.equal(result.terminationBehavior,'terminate');
      assert.match(result.injectSteps[0].errorMessage.userMessage,/已登记/u);
      return { nudge,poll,conversationId,token,startCode:guard.startCode };
    }
    const model = 'gemini-3.6-flash-medium';
    const upstream = await ledger(firstPluginDirectory,wakeConfig,firstCommand,model);
    await firstCard.locator('[data-connection-state]').getByText('待 Sidecar',{exact:true}).waitFor();
    const registered = (await api(bridge)).connections.find(item => item.nodeId === first.nodeId);
    assert.equal(registered.pluginSeen,true);
    assert.equal(Boolean(registered.sidecarSeen),false);
    assert.equal(await testMessage.isDisabled(),true);
    await upstream.poll();
    await firstCard.locator('[data-connection-state]').getByText('已登记',{exact:true}).waitFor();
    await sidecarStep.getByText('在线',{exact:true}).waitFor();
    assert.equal(await testMessage.isEnabled(),true);
    await session(first.nodeId).waitFor();
    assert.equal(await session(first.nodeId).locator('.session-number').textContent(),'N.1');
    assert.equal(await session(first.nodeId).locator('.session-name').textContent(),model);
    assert.equal(await pageNodes.count(),0);
    await page.locator('#close-modal').click();
    const second = await invite(workspace);
    const secondCard = connection(second.nodeId);
    const reusedPlugin = path.join(workspace,'.agents','plugins',second.pluginName,'plugin.json');
    assert.equal(JSON.parse(await fs.promises.readFile(reusedPlugin,'utf8')).name,second.pluginName);
    assert.equal(await fs.promises.readFile(existingProjectFile,'utf8'),'原始项目内容');
    assert.equal(pickerRequests,2);
    assert.equal(await secondCard.locator('[data-ag-choose-workspace],[data-ag-use-workspace],[data-test-workspace]').count(),0);
    assert.equal((await api(bridge)).antigravityWorkspace,workspace);
    await secondCard.getByRole('button',{ name:'复制确认短语' }).click();
    const secondCommand = await clipboard();
    assert.equal(secondCommand,second.registration.command);
    assert.equal(await session(second.nodeId).count(),0);
    const downstream = await ledger(path.dirname(reusedPlugin),path.join(second.directory,'canvas-wake.json'),secondCommand);
    await downstream.poll();
    await session(second.nodeId).waitFor();
    assert.equal(await session(second.nodeId).locator('.session-number').textContent(),'N.2');
    assert.equal(await session(second.nodeId).locator('.session-name').textContent(),'反重力');
    await page.locator('#close-modal').click();

    async function savedProject() {
      await page.locator('#save-status').getByText('已保存到本机',{exact:true}).waitFor();
      return api(projectRoute);
    }
    async function savedId(id) {
      const fresh = await savedProject();
      assert.ok(fresh.nodes.some(item => item.id === id));
      return fresh;
    }
    const menu = page.locator('#session-menu');
    const manageSession = id => page.locator('[data-manage-session="'+id+'"]');
    const placements = (project,id) => project.nodes.filter(item => item.type === 'session' && (item.sessionId ?? item.id) === id);
    async function addPlacement(id) {
      const before = await savedProject();
      const oldIds = new Set(placements(before,id).map(item => item.id));
      const count = await pageNodes.count();
      await manageSession(id).click();
      await menu.getByRole('button',{name:oldIds.size ? '再添加一个节点' : '添加到画布',exact:true}).click();
      await pageNodes.nth(count).waitFor();
      const added = placements(await savedProject(),id).filter(item => !oldIds.has(item.id));
      assert.equal(added.length,1);
      return added[0].id;
    }
    async function editDivision(id,text) {
      await node(id).getByRole('button',{name:/^编辑分工/u}).click();
      const editor = page.locator('dialog.canvas-dialog[open]');
      await editor.locator('textarea').fill(text);
      await editor.getByRole('button',{name:'保存',exact:true}).click();
      await editor.waitFor({state:'hidden'});
      const saved = await savedId(id);
      assert.equal(saved.nodes.find(item => item.id === id).text,text);
    }
    async function connectPlacements(from,to) {
      await node(from).locator('[data-port="out"]').press('Enter');
      await node(to).locator('[data-port="in"]').press('Enter');
      const edge = (await savedProject()).edges.find(item => item.from === from && item.to === to);
      assert.ok(edge);
      return edge;
    }
    await session(second.nodeId).dragTo(canvas,{targetPosition:{x:455,y:360}});
    await node(second.nodeId).waitFor();
    await savedId(second.nodeId);
    await session(first.nodeId).dragTo(canvas,{targetPosition:{x:100,y:155}});
    await node(first.nodeId).waitFor();
    await savedId(first.nodeId);
    assert.equal(await session(first.nodeId).getAttribute('draggable'),'true');
    await session(first.nodeId).dragTo(canvas,{targetPosition:{x:470,y:155}});
    await pageNodes.nth(2).waitFor();
    await page.locator('#save-status').getByText('已保存到本机',{exact:true}).waitFor();
    const aliases = (await api(projectRoute)).nodes.filter(item => item.sessionId === first.nodeId && item.id !== first.nodeId);
    assert.equal(aliases.length,1);
    const alias = node(aliases[0].id);
    const addedId = await addPlacement(first.nodeId);
    const addedNode = node(addedId);
    await editDivision(first.nodeId,'整理项目目标');
    await editDivision(aliases[0].id,'检查前一节点的方案');
    assert.deepEqual(placements(await savedProject(),first.nodeId).map(item => item.text),['整理项目目标','检查前一节点的方案','']);
    await manageSession(first.nodeId).click();
    await menu.getByRole('button',{name:'重命名会话',exact:true}).click();
    const rosterName = '统筹会话 🧪';
    await modal.getByLabel('会话名称').fill(rosterName);
    await modal.getByRole('button',{name:'保存',exact:true}).click();
    await modal.waitFor({state:'hidden'});
    for (const card of [node(first.nodeId),alias,addedNode]) {
      assert.equal(await card.locator('.canvas-node-title').textContent(),rosterName);
      assert.equal(await card.locator('.canvas-node-icon').textContent(),'统');
      assert.equal(await card.locator('.canvas-node-number').textContent(),'N.1');
    }
    await alias.locator('.canvas-node-title').click({button:'right'});
    await page.getByRole('menuitem',{name:'重命名会话节点',exact:true}).click();
    const renameDialog = page.locator('dialog.canvas-dialog[open]');
    const sharedName = '协调工作';
    await renameDialog.locator('[name=title]').fill(sharedName);
    await renameDialog.getByRole('button',{name:'保存',exact:true}).click();
    await renameDialog.waitFor({state:'hidden'});
    assert.equal(await session(first.nodeId).locator('.session-name').textContent(),sharedName);
    assert.equal(await node(first.nodeId).locator('.canvas-node-title').textContent(),sharedName);
    assert.equal(await alias.locator('.canvas-node-title').textContent(),sharedName);
    assert.equal(await addedNode.locator('.canvas-node-title').textContent(),sharedName);
    assert.equal((await api(bridge)).connections.find(item => item.nodeId === first.nodeId).title,sharedName);
    assert.equal((await api(projectRoute)).nodes.filter(item => item.title === sharedName).length,3);
    const removedNodeEdge = await connectPlacements(second.nodeId,aliases[0].id);
    await alias.locator('.canvas-node-title').click({button:'right'});
    await page.locator('[data-action="context-remove"]').click();
    await alias.waitFor({state:'detached'});
    await session(first.nodeId).waitFor();
    const afterSingleDelete = await savedProject();
    assert.deepEqual(placements(afterSingleDelete,first.nodeId).map(item=>item.id),[first.nodeId,addedId]);
    assert.ok(!afterSingleDelete.edges.some(edge=>edge.id === removedNodeEdge.id));
    await addedNode.locator('.canvas-node-title').click({button:'right'});
    await page.locator('[data-action="context-remove"]').click();
    await addedNode.waitFor({state:'detached'});
    await savedProject();
    await node(first.nodeId).locator('.canvas-node-title').click({button:'right'});
    await page.locator('[data-action="context-remove"]').click();
    await node(first.nodeId).waitFor({state:'detached'});
    await page.locator('#save-status').getByText('已保存到本机',{exact:true}).waitFor();
    assert.ok((await api(bridge)).connections.some(item => item.nodeId === first.nodeId && item.conversationId === upstream.conversationId));
    assert.equal(await session(first.nodeId).getAttribute('draggable'),'true');
    await session(first.nodeId).dragTo(canvas,{targetPosition:{x:100,y:155}});
    const placed = await savedId(first.nodeId);
    assert.deepEqual(placed.nodes.map(item=>item.id),[second.nodeId,first.nodeId]);
    await connectPlacements(first.nodeId,second.nodeId);
    assert.deepEqual((await api(projectRoute)).workflowConnections?.single || {},{});
    await role('开始协作').click();
    assert.deepEqual(await api(projectRoute+'/runs'),[]);
    await page.locator('[data-boundary=prompt]').press('Enter');
    await node(first.nodeId).locator('[data-port="in"]').press('Enter');
    await node(second.nodeId).locator('[data-port="out"]').press('Enter');
    await page.locator('[data-boundary=output]').press('Enter');
    await page.locator('#save-status').getByText('已保存到本机',{exact:true}).waitFor();
    assert.deepEqual((await api(projectRoute)).workflowConnections.single,{
      input:{nodeId:first.nodeId,portId:'in'},output:{nodeId:second.nodeId,portId:'out'},
    });
    await page.locator('.is-origin[data-node-id="'+first.nodeId+'"]').waitFor();
    await role('开始协作').waitFor();

    const startRequest = () => api('/bridge/request-start',{ code:downstream.startCode,conversationId:downstream.conversationId },{token:downstream.token});
    const request = await startRequest();
    await page.locator('#run-start-request').getByText(/反重力 请求开始协作/u).waitFor();
    assert.deepEqual(await api(projectRoute+'/runs'),[]);
    await role('忽略').click();
    await page.locator('#run-start-request').waitFor({state:'hidden'});
    assert.equal((await api(bridge)).startRequest,null);
    assert.notEqual((await startRequest()).id,request.id);

    const posting = page.waitForRequest(request => request.url() === service.origin + projectRoute + '/runs' && request.method() === 'POST');
    await role('从画布起点开始').click();
    assert.equal((await posting).postDataJSON().mode ?? 'real','real');
    await runState.getByText('运行中',{exact:true}).waitFor();
    assert.equal((await api(projectRoute+'/runs/latest')).originId,first.nodeId);
    assert.equal(await canvas.isVisible(),true);
    await role('暂停').click();
    await runState.getByText('已暂停',{exact:true}).waitFor();
    await session(first.nodeId).click({button:'right'});
    assert.equal(await menu.getByRole('button',{name:'删除会话',exact:true}).isDisabled(),true);
    await page.keyboard.press('Escape');
    await menu.waitFor({state:'hidden'});
    await role('继续').click();
    await runState.getByText('运行中',{exact:true}).waitFor();

    const prompt = '  仅在对话中处理任务。\r\n保留原样。  ';
    const reply = '这段文字由下游实际回传。';
    for (const [fixture,kind,answer] of [
      [upstream,'brief','分工已确认。'],[upstream,'compose',prompt],[downstream,'dispatch',reply],
      [upstream,'return','已收到下游方案。'],[downstream,'summary','本次验收汇总。'],
    ]) {
      const pending = await fixture.nudge();
      await pending.send();
      const proof = await pending.bind();
      assert.equal(proof.guarded,true);
      const claimed = await pending.tool('canvas_claim');
      assert.equal(claimed.kind,kind);
      if (kind === 'dispatch') {
        assert.equal(claimed.prompt,prompt);
        await page.getByRole('button',{name:'交接',exact:true}).click();
        const row = page.locator('[data-activity-task="'+pending.job.deliveryId+'"]');
        await row.click();
        const raw = details.getByLabel('完整实际提示词',{exact:true});
        await raw.waitFor();
        assert.equal(await raw.textContent(),prompt);
        if (process.env.CANVAS_PLUGIN_PROGRESS_CAPTURE) await page.screenshot({path:process.env.CANVAS_PLUGIN_PROGRESS_CAPTURE});
        await details.getByRole('button',{name:'复制完整实际提示词'}).click();
        assert.equal(await page.evaluate(() => window.testClipboard),prompt);
      }
      await pending.tool('canvas_complete',answer);
      if (kind === 'dispatch') {
        const returned = details.getByLabel('会话回传',{exact:true});
        await returned.waitFor();
        assert.equal(await returned.textContent(),reply);
      }
    }
    await runState.getByText('已完成',{exact:true}).waitFor();
    const finished = page.locator('#workflow-output-panel');
    assert.equal(await finished.isVisible(),false);
    const completed = await api(projectRoute+'/runs/latest');
    assert.equal(completed.summary,null);
    assert.equal(completed.tasks.find(task => task.kind === 'summary').reply,'本次验收汇总。');
    assert.equal(completed.tasks.find(task => task.kind === 'summary').to.id,second.nodeId);
    await role('开始协作').click();
    await runState.getByText('运行中',{exact:true}).waitFor();
    await role('停止').click();
    await runState.getByText('已停止',{exact:true}).waitFor();
    await role('历史运行').click();
    await page.locator('[data-activity-run="'+completed.id+'"]').click();
    await role('回到当前').waitFor();
    assert.equal(await finished.isVisible(),false);
    assert.equal(await canvas.isVisible(),true);
    const downstreamAlias = await addPlacement(second.nodeId);
    const lastDownstreamAlias = await addPlacement(second.nodeId);
    const retainedAlias = await addPlacement(first.nodeId);
    await connectPlacements(first.nodeId,downstreamAlias);
    await connectPlacements(downstreamAlias,lastDownstreamAlias);
    const retainedEdge = await connectPlacements(first.nodeId,retainedAlias);
    const beforeSessionDelete = await savedProject();
    const removedPlacements = placements(beforeSessionDelete,second.nodeId).map(item=>item.id);
    assert.deepEqual(removedPlacements,[second.nodeId,downstreamAlias,lastDownstreamAlias]);
    await session(second.nodeId).click({button:'right'});
    await menu.getByRole('button',{name:'删除会话',exact:true}).click();
    await modal.getByText(/节点.*连线/u).waitFor();
    await modal.getByRole('button',{name:'取消',exact:true}).click();
    await modal.waitFor({state:'hidden'});
    await session(second.nodeId).waitFor();
    assert.equal((await api(projectRoute)).nodes.length,beforeSessionDelete.nodes.length);
    await manageSession(second.nodeId).click();
    await menu.getByRole('button',{name:'删除会话',exact:true}).click();
    await modal.getByRole('button',{name:'删除会话',exact:true}).click();
    await modal.waitFor({state:'hidden'});
    await session(second.nodeId).waitFor({state:'detached'});
    for (const id of removedPlacements) await node(id).waitFor({state:'detached'});
    const afterSessionDelete = await api(projectRoute);
    assert.deepEqual(afterSessionDelete.nodes.map(item=>item.id),[first.nodeId,retainedAlias]);
    assert.deepEqual(afterSessionDelete.edges,[retainedEdge]);
    assert.deepEqual(afterSessionDelete.workflowConnections.single,{
      input:{nodeId:first.nodeId,portId:'in'},
    });
    assert.ok((await api(projectRoute+'/runs')).some(run => run.id === completed.id));
    assert.ok(!(await api(bridge)).connections.some(item => item.nodeId === second.nodeId));
    await page.reload();
    await page.locator('#project-select').selectOption(initial.id);
    await session(first.nodeId).waitFor();
    assert.equal(await session(second.nodeId).count(),0);
    await node(retainedAlias).waitFor();
    assert.equal(await pageNodes.count(),2);

    await role('接入对话').click();
    await firstCard.getByRole('button',{name:'删除会话',exact:true}).click();
    await modal.getByRole('button',{name:'删除会话',exact:true}).click();
    await modal.waitFor({state:'hidden'});
    await firstCard.waitFor({state:'detached'});
    await node(retainedAlias).waitFor({state:'detached'});
    assert.deepEqual((await api(projectRoute)).nodes,[]);
    assert.deepEqual((await api(bridge)).connections,[]);
    assert.equal((await api(bridge)).antigravityWorkspace,workspace);
    await service.close();
    service = await startFixture();
    await page.goto(service.origin);
    await page.locator('#project-select').selectOption(initial.id);
    assert.equal((await api(bridge)).antigravityWorkspace,workspace);

    const third = await invite(workspace);
    const thirdCard = connection(third.nodeId);
    assert.equal(pickerRequests,2);
    await page.locator('#close-modal').click();
    await openProjectSettings();
    picks.push(replacementWorkspace);
    await setProjectWorkspace(replacementWorkspace);
    assert.equal(pickerRequests,3);
    assert.equal((await api(bridge)).invitations.find(item => item.nodeId === third.nodeId).workspace,workspace);
    await page.locator('#close-modal').click();
    await role('接入对话').click();
    await thirdCard.locator('[data-ag-workspace] code').getByText(workspace,{exact:true}).waitFor();
    await bridgeAction('disconnect',thirdCard.locator('[data-disconnect]'));
    await thirdCard.waitFor({state:'detached'});
    await page.locator('#close-modal').click();
    await fs.promises.rename(replacementWorkspace,replacementWorkspace+'-已迁走');

    const fourth = await invite(null);
    const fourthCard = connection(fourth.nodeId);
    assert.equal(pickerRequests,3);
    await openProjectSettings(fourthCard.locator('[data-ag-project-settings]'));
    picks.push(workspace);
    await setProjectWorkspace(workspace);
    await page.locator('#close-modal').click();
    await role('接入对话').click();
    const resumed = waitForWorkspaceReuse();
    await fourthCard.locator('[data-ag-use-project-workspace]').click();
    await verifyWorkspaceReuse(await resumed,fourth,workspace);
    assert.equal(pickerRequests,4);
    assert.deepEqual((await api(bridge)).invitations.map(item => item.nodeId),[fourth.nodeId]);
    await fourthCard.locator('[data-registration-phrase]').waitFor();
    assert.deepEqual(errors,[]);
  } finally {
    await scene?.close();
    await service?.close();
    await fs.promises.rm(dataDirectory,{recursive:true,force:true});
  }
}

async function checkLegacy(page, origin) {
  const connection = id => page.locator('[data-connection-node="'+id+'"]');
  const step = (id,name) => connection(id).locator('[data-step="'+name+'"] small');
  const button = (name,scope=page) => scope.getByRole('button',{name,exact:true});
  const start = page.locator('#start-btn');
  const recent = id => connection(id).locator('[data-probe-message]');
  const codex = connection('codex');
  const antigravity = connection('ag');
  const test = id => button('发送测试消息',connection(id));
  const close = page.locator('#close-modal');
  const runState = page.locator('#run-state');
  const details = page.locator('[data-activity-detail]');
  const history = (status) => ({
    id:randomUUID(),mode:'real',projectId:project.id,originId:'codex',status,startedAt:witnessTime,tasks:[],events:[],
  });
  pairing.set('codex',{nodeId:'codex',provider:'codex',conversationId:randomUUID(),directory:'D:\\隔离配对\\codex',
    pluginSeen:true,guardRequired:true,providerAvailable:true});
  pairing.set('ag',{nodeId:'ag',provider:'antigravity',conversationId:randomUUID(),directory:'D:\\隔离配对\\ag',
    pluginSeen:true,guardRequired:true,sidecarSeen:false});

  await page.goto(origin);
  await button('接入对话').click();
  await antigravity.locator('[data-connection-state]').getByText('待 Sidecar',{exact:true}).waitFor();
  assert.equal(await test('ag').isDisabled(),true);
  assert.equal(await start.isDisabled(),true);

  const toggleAntigravity = antigravity.locator('[data-toggle-connection-card]');
  const toggleCodex = codex.locator('[data-toggle-connection-card]');
  const antigravityDetails = antigravity.locator('[data-connection-details]');
  const codexDetails = codex.locator('[data-connection-details]');
  assert.equal(await toggleAntigravity.getAttribute('aria-controls'),await antigravityDetails.getAttribute('id'));
  assert.equal(await toggleAntigravity.getAttribute('aria-expanded'),'true');
  assert.equal(await codexDetails.isVisible(),true);
  await toggleAntigravity.click();
  assert.equal(await toggleAntigravity.getAttribute('aria-expanded'),'false');
  await antigravityDetails.waitFor({state:'hidden'});
  assert.equal(await antigravity.getByRole('heading',{name:'反重力',exact:true}).isVisible(),true);
  assert.equal(await test('ag').isVisible(),false);
  assert.equal(await codexDetails.isVisible(),true);

  pairing.get('ag').sidecarSeen = true;
  await antigravity.locator('[data-connection-state]').getByText('已登记',{exact:true}).waitFor();
  assert.equal(await antigravityDetails.isVisible(),false);
  await close.click();
  await button('接入对话').click();
  await antigravity.locator('[data-connection-state]').getByText('已登记',{exact:true}).waitFor();
  assert.equal(await toggleAntigravity.getAttribute('aria-expanded'),'false');
  assert.equal(await antigravityDetails.isVisible(),false);
  assert.equal(await codexDetails.isVisible(),true);

  if (process.env.CANVAS_PLUGIN_COLLAPSED_CAPTURE) {
    await page.locator('#modal').screenshot({path:process.env.CANVAS_PLUGIN_COLLAPSED_CAPTURE});
  }

  await toggleAntigravity.press('Enter');
  assert.equal(await toggleAntigravity.getAttribute('aria-expanded'),'true');
  await antigravityDetails.waitFor({state:'visible'});
  await toggleCodex.click();
  assert.equal(await toggleCodex.getAttribute('aria-expanded'),'false');
  assert.equal(await codexDetails.isVisible(),false);
  assert.equal(await antigravityDetails.isVisible(),true);
  await toggleCodex.click();

  await test('ag').click();
  await step('ag','probe').getByText('等待领取',{exact:true}).waitFor();
  assert.equal(await start.isDisabled(),true);
  const ag = pairing.get('ag');
  ag.probe.wakeConfirmedAt = witnessTime;
  await step('ag','probe').getByText('Sidecar 已确认派发',{exact:true}).waitFor();
  ag.probe.guardCheckedAt = witnessTime;
  ag.probe.claimToolCheckedAt = witnessTime;
  await step('ag','probe').getByText(claimToolWaiting,{exact:true}).waitFor();
  ag.probe.status = 'claimed';
  ag.probe.claimedAt = witnessTime;
  ag.probe.completeToolCheckedAt = witnessTime;
  await step('ag','probe').getByText(completeToolWaiting,{exact:true}).waitFor();
  await button('取消测试',antigravity).click();
  await step('ag','probe').getByText('已取消',{exact:true}).waitFor();
  assert.deepEqual(cancellations.at(-1),{action:'cancel-probe',nodeId:'ag'});
  assert.equal(await start.isEnabled(),true);

  for (const [stage,message,guidance] of [
    ['wake','Sidecar 没有接收命令。',/Sidecar 是否在线/u],
    ['command',commandTimeout,commandHelp],
    ['guard','未收到目标回合证明。',/启用反重力配对包的钩子/u],
    ['claim','未实际领取。',/领取工具/u],
    ['reply','未收到模型回传。',/回传工具/u],
  ]) {
    await test('ag').click();
    await step('ag','probe').getByText('等待领取',{exact:true}).waitFor();
    Object.assign(ag.probe,{status:'timed-out',timeoutStage:stage,message});
    await step('ag','probe').getByText('测试超时',{exact:true}).waitFor();
    await recent('ag').getByText(message,{exact:true}).waitFor();
    await antigravity.locator('[data-probe-recovery]').getByText(guidance).waitFor();
  }
  await test('ag').click();
  await step('ag','probe').getByText('等待领取',{exact:true}).waitFor();
  Object.assign(ag.probe,{status:'unexpected',message:'回执不符'});
  await antigravity.locator('[data-probe-recovery]').getByText(/原样回传本次标记/u).waitFor();

  const archived = history('completed');
  archived.summary = '留存归档的汇总文字。';
  archivedRuns.push(archived);
  const failed = history('failed');
  const taskId = randomUUID();
  const actor = {id:'codex',title:'Codex',provider:'codex'};
  failed.tasks.push({ id:taskId,from:{id:'canvas',title:'画布'},to:actor,round:1,kind:'brief',status:'failed',error:'尚未送达' });
  failed.activeTaskId = taskId;
  failed.retryTaskIds = [taskId];
  failed.retryable = true;
  latest = failed;
  const codexPair = pairing.get('codex');
  codexPair.providerAvailable = false;
  await runState.getByText('失败',{exact:true}).waitFor();
  await codex.locator('[data-connection-state]').getByText('程序路径已失效',{exact:true}).waitFor();
  assert.equal(await button('删除会话',codex).isDisabled(),true);
  await button('更换 Codex 程序',codex).click();
  pickedExecutable = updatedExecutable;
  await button('浏览 codex.exe',codex).click();
  assert.deepEqual(picks.at(-1),{action:'pick-codex',nodeId:'codex'});
  const input = codex.getByLabel('Codex 程序路径',{exact:true});
  await page.waitForFunction(expected => document.querySelector('[data-connection-node="codex"] input[name="executable"]')?.value === expected,updatedExecutable);
  assert.equal(await input.inputValue(),updatedExecutable);
  await input.fill(rejectedExecutable);
  await button('更新程序路径',codex).click();
  await codex.getByText(executableError,{exact:true}).waitFor();
  await input.fill(updatedExecutable);
  await button('更新程序路径',codex).click();
  await codex.locator('[data-connection-state]').getByText('已登记',{exact:true}).waitFor();
  assert.deepEqual(rebinds.at(-1),{action:'rebind-codex',nodeId:'codex',executable:updatedExecutable});
  await close.click();
  await details.getByText('尚未送达',{exact:true}).waitFor();
  await button('重试投递').waitFor();
  if (process.env.CANVAS_PLUGIN_CAPTURE) await page.screenshot({path:process.env.CANVAS_PLUGIN_CAPTURE});
}

async function checkRunListPolling(page, origin) {
  const picker = page.locator('#project-select');
  const badge = page.locator('#run-state');
  const list = page.locator('[data-activity-runs]');
  const record = id => list.locator('[data-activity-run="' + id + '"]');
  const older = page.getByRole('button',{name:'历史运行',exact:true});
  const latestReply = id => page.waitForResponse(response => response.url() === origin + '/api/projects/' + id + '/runs/latest');
  const holdList = id => {
    const held = {started:Promise.withResolvers(),release:Promise.withResolvers(),closed:Promise.withResolvers()};
    heldRunLists.set(id,held);
    return held;
  };
  const task = {id:randomUUID(),kind:'brief',round:1,status:'dispatched',prompt:'新的项目状态仍持续轮询。',
    from:{id:'canvas',title:'画布'},to:{id:'codex',title:'Codex',provider:'codex'}};
  const first = {id:randomUUID(),mode:'real',projectId:project.id,status:'running',startedAt:witnessTime,tasks:[task],events:[]};
  const secondRun = {...first,id:randomUUID(),projectId:second.id,status:'completed',tasks:[],events:[]};
  const secondHistory = {...secondRun,id:randomUUID(),status:'stopped'};
  archivedRuns.push(secondHistory);
  latest = first;
  await page.reload();
  await badge.getByText('运行中',{exact:true}).waitFor();
  await older.click();
  await record(archivedRuns[0].id).waitFor();
  await page.getByRole('button',{name:'交接',exact:true}).click();
  await page.locator('[data-activity-task="' + task.id + '"]').click();
  const firstList = holdList(project.id);
  const secondList = holdList(second.id);
  try {
    first.status = 'completed';
    await firstList.started.promise;
    await badge.getByText('已完成',{exact:true}).waitFor();
    assert.equal(await page.locator('#stop-btn').isVisible(),false);
    const requestCount = runListCounts.get(project.id);
    first.events.push({id:randomUUID(),taskId:task.id,type:'receive',time:witnessTime,text:'挂起历史时仍有最新事件。'});
    await page.locator('[data-activity-detail]').getByText('挂起历史时仍有最新事件。',{exact:true}).waitFor();
    await latestReply(project.id);
    assert.equal(runListCounts.get(project.id),requestCount);

    latest = secondRun;
    runListPayloads.set(second.id,[{...secondRun,status:'running'},secondHistory]);
    await picker.selectOption(second.id);
    await secondList.started.promise;
    await badge.getByText('已完成',{exact:true}).waitFor();
    assert.equal(await record(archivedRuns[0].id).count(),0);
    await firstList.closed.promise;
    firstList.release.resolve();
    await latestReply(second.id);

    secondList.release.resolve(503);
    await older.click();
    await record(secondHistory.id).waitFor();
    assert.equal(await record(archivedRuns[0].id).count(),0);
    await record(secondHistory.id).click();
    await page.locator('[data-activity-overview]').getByText('已停止',{exact:true}).waitFor();
    await page.getByRole('button',{name:'回到当前',exact:true}).click();
    await page.locator('[data-activity-overview]').getByText('已完成',{exact:true}).waitFor();
    assert.equal(await badge.getByText('已完成',{exact:true}).isVisible(),true);
  } finally {
    firstList.release.resolve();
    secondList.release.resolve();
  }

  latest = first;
  await picker.selectOption(project.id);
  const initialStored = archivedRuns[0];
  await older.click();
  await record(initialStored.id).waitFor();
  const staleRecord = {...first,id:randomUUID()};
  const outdated = holdList(project.id);
  const started = Promise.withResolvers();
  const releaseStart = Promise.withResolvers();
  delayRunStart = {started,release:releaseStart};
  try {
    runListPayloads.set(project.id,[staleRecord]);
    first.status = 'stopped';
    await outdated.started.promise;
    await badge.getByText('已停止',{exact:true}).waitFor();
    await page.locator('#start-btn').click();
    await started.promise;
    const oldResponse = page.waitForResponse(response => response.url() === origin + '/api/projects/' + project.id + '/runs');
    outdated.release.resolve();
    await oldResponse;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await record(staleRecord.id).count(),0);
    assert.equal(await record(initialStored.id).count(),1);
    runListPayloads.delete(project.id);
    releaseStart.resolve();
    await badge.getByText('运行中',{exact:true}).waitFor();
  } finally {
    outdated.release.resolve();
    releaseStart.resolve();
  }
}

async function checkCanvasClose(page) {
  const saveState = page.locator('#save-status');
  const retry = page.getByRole('button',{name:'重试保存',exact:true});
  const edit = page.getByRole('button',{name:'编辑分工 Codex',exact:true});
  const editor = page.locator('dialog.canvas-dialog:not(.canvas-branch-dialog)');
  const draft = editor.locator('textarea');
  const vetoesClose = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload',{cancelable:true})));

  async function beginClose() {
    await page.evaluate(() => {
      window.testCloseResult = 'waiting';
      void window.testCloseCheck().then(result => { window.testCloseResult = result; });
    });
  }

  async function editRole(text) {
    await edit.click();
    await draft.fill(text);
    await editor.getByRole('button',{name:'保存',exact:true}).click();
  }

  projectListUnavailable = true;
  try {
    await page.reload();
    await saveState.getByText('未连接到本机服务',{exact:true}).waitFor();
    assert.equal(await retry.isVisible(),false);
    assert.equal(await vetoesClose(),false);
    assert.equal(await page.evaluate(() => window.testCloseCheck()),true);
  } finally {
    projectListUnavailable = false;
  }

  await page.reload();
  await edit.waitFor();
  assert.equal(await vetoesClose(),false);
  const first = {started:Promise.withResolvers(),release:Promise.withResolvers()};
  const later = {started:Promise.withResolvers(),release:Promise.withResolvers()};
  savingChecks.push(first,later);
  const latestText = '关闭等待期间追加的画布编辑';
  try {
    await editRole('关闭前的第一笔修改');
    assert.equal((await first.started.promise).nodes.find(item => item.id === 'codex').text,'关闭前的第一笔修改');
    assert.equal(await vetoesClose(),true);
    await beginClose();
    await page.locator('#toast').getByText('正在等待画布保存…',{exact:true}).waitFor();
    assert.equal(await page.evaluate(() => window.testCloseResult),'waiting');

    await editRole(latestText);
    first.release.resolve();
    assert.equal((await later.started.promise).nodes.find(item => item.id === 'codex').text,latestText);
    assert.equal(await page.evaluate(() => window.testCloseResult),'waiting');
    assert.equal(await vetoesClose(),true);
    later.release.resolve(true);
    await saveState.getByText('保存失败',{exact:true}).waitFor();
    await page.waitForFunction(() => window.testCloseResult === false);
    assert.equal(await vetoesClose(),true);
    await edit.click();
    assert.equal(await draft.inputValue(),latestText);
    await page.keyboard.press('Escape');
  } finally {
    first.release.resolve();
    later.release.resolve();
  }

  const recovering = {started:Promise.withResolvers(),release:Promise.withResolvers()};
  savingChecks.push(recovering);
  try {
    await retry.click();
    assert.equal((await recovering.started.promise).nodes.find(item => item.id === 'codex').text,latestText);
    await beginClose();
    await page.locator('#toast').getByText('正在等待画布保存…',{exact:true}).waitFor();
    assert.equal(await page.evaluate(() => window.testCloseResult),'waiting');
    recovering.release.resolve();
    await saveState.getByText('已保存到本机',{exact:true}).waitFor();
    await page.waitForFunction(() => window.testCloseResult === true);
    assert.equal(await vetoesClose(),false);
    assert.equal(project.nodes.find(item => item.id === 'codex').text,latestText);
  } finally {
    recovering.release.resolve();
  }
}

async function main() {
  const listener = http.createServer((request, response) => {
    serve(request,response).catch(error => json(response,{error:error.message},500));
  });
  listener.listen(0,'127.0.0.1');
  await once(listener,'listening');
  let browser;
  try {
    browser = await chromium.launch({
      headless:true, args:['--disable-lcd-text'],
      executablePath:process.env.CANVAS_TEST_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    });
    const page = await browser.newPage({viewport:{width:1360,height:900},deviceScaleFactor:1});
    page.setDefaultTimeout(5000);
    await mockClipboard(page);
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    const origin = 'http://127.0.0.1:' + listener.address().port;
    await checkPairingApproval(browser,origin);
    await checkEnrollment(browser);
    await checkLegacy(page,origin);
    await checkRunListPolling(page,origin);
    await checkCanvasClose(page);
    assert.deepEqual(errors,[]);
    console.log('隔离 Edge 测试通过。覆盖 Codex 和反重力的 @协作 审批、反重力项目工作区与旧邀请恢复、Sidecar 安装和在线状态、桥接回执、会话折叠和删除、工作流暂停与停止、历史记录、连接自检和关闭保存。');
  } finally {
    await browser?.close();
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
