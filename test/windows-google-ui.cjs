const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { chromium } = require(process.env.CANVAS_TEST_PLAYWRIGHT || 'playwright');

const assetRoot = path.resolve(__dirname,'../src/ui');
const assets = {
  '/': ['index.html','text/html'],
  '/app.js': ['app.js','text/javascript'],
  '/app.css': ['app.css','text/css'],
  '/canvas.js': ['canvas.js','text/javascript'],
  '/activity.js': ['activity.js','text/javascript'],
  '/activity.css': ['activity.css','text/css'],
  '/origin.mjs': ['origin.mjs','text/javascript'],
  '/branches.mjs': ['branches.mjs','text/javascript'],
  '/canvas.css': ['canvas.css','text/css'],
  '/icon.svg': ['icon.svg','image/svg+xml'],
};
const project = {id:'google-test',name:'Drive 界面验收',goal:'查看授权文件',context:'',mode:'real',
  nodes:[],edges:[],maxRounds:10,timeoutSeconds:90,directory:'',driveDemoFolder:''};
const fixturePath = '/api/projects/' + project.id;
const cloudPath = fixturePath + '/files/google';
const folder = {id:'folder-value-006',name:'既有云端目录'};
const childPath = 'subFolder_A';
const textPath = childPath + '/noteFile-B';
const fileName = '需求 + 进度 50% <待核对>.md';
const cloudText = '\n原文\n</textarea><script>window.unexpectedRemoteCode = true</script>';
const directTextPath = 'selected-root-text';
const directTextName = '可写回的计划.txt';
const docPath = 'selected-doc';
const docName = 'Google 文档样例';
const requests = [];
let cloudVersion = '已授权的云端文本';
let nestedVersion = cloudText;
let nestedEditToken = '';
let nestedConflict = true;
let tokens = 0;
let editToken = '';
let submittedText = '';
let writeScenario = 'conflict';
let verifies = 0;
let canCreate = false;
let creationMode = 'uncertain';
let pendingCreate = null;
const completedCreates = new Map();
const cloudCreateWrites = [];
const approvalText = '<img src=x onerror="window.unexpectedRemoteCode=true">';
const inactiveWrite = {editable:false,writeMessage:'当前仅可预览此云端文件。'};
let moreGranted = false;
let status = {available:true,configured:false,status:'unconfigured',folder:null,writeEnabled:false};
const setStatus = next => { status = {...status,...next}; };
function json(response,value,code = 200) {
  response.writeHead(code,{'content-type':'application/json','cache-control':'no-store'});
  response.end(JSON.stringify(value));
}

async function serve(request,response) {
  const url = new URL(request.url,'http://127.0.0.1');
  const pathname = url.pathname;
  const asset = assets[pathname];
  if (asset) {
    response.writeHead(200,{'content-type':asset[1] + ';charset=UTF-8'});
    response.end(fs.readFileSync(path.join(assetRoot,asset[0])));
    return;
  }
  if (pathname === '/api/projects') return json(response,[project]);
  if (pathname === fixturePath) return json(response,project);
  if (pathname === fixturePath + '/runs') return json(response,[]);
  if (pathname === fixturePath + '/runs/latest') return json(response,null);
  if (pathname === fixturePath + '/bridge') return json(response,{available:false,connections:[]});

  if (!pathname.startsWith(cloudPath + '/')) return json(response,{error:'找不到测试入口。'},404);
  const source = 'google';
  const action = pathname.split('/').at(-1);
  const target = url.searchParams.get('path');
  let raw = '';
  for await (const chunk of request) raw += chunk;
  const payload = raw ? JSON.parse(raw) : undefined;
  if (action !== 'status' && !(action === 'create' && request.method === 'GET')) {
    requests.push({source,method:request.method,action,target,payload});
  }
  if (action === 'status') return json(response,status);
  if (action === 'create') {
    const view = (extra = {}) => ({available:Boolean(status.folder),pending:pendingCreate,...extra});
    const complete = entry => {
      const file = {id:entry.requestId,name:entry.name,path:entry.requestId};
      completedCreates.set(entry.requestId,file);
      pendingCreate = null;
      return json(response,view({status:'created',file}));
    };
    if (request.method === 'GET') return json(response,view());
    assert.equal(request.method,'POST');
    const receipt = completedCreates.get(payload.requestId);
    if (receipt && ['verify','start'].includes(payload.action)) return json(response,view({status:'created',file:receipt}));
    if (payload.action === 'start') {
      if (!canCreate || !status.folder || pendingCreate) return json(response,{error:'本项目已有待确认的新建。'},409);
      assert.match(payload.requestId,/^[0-9a-f-]{36}$/u);
      const entry = {...payload,folderName:folder.name,attached:true,state:'uncertain',canRetry:false};
      delete entry.action;
      cloudCreateWrites.push({action:'start',requestId:entry.requestId});
      if (creationMode === 'created') return complete(entry);
      pendingCreate = entry;
      return json(response,view({status:'uncertain'}));
    }
    if (!pendingCreate || pendingCreate.requestId !== payload.requestId) return json(response,{error:'没有原请求的记录。'},409);
    if (payload.action === 'verify') {
      pendingCreate.canRetry = pendingCreate.attached;
      return json(response,view({status:'uncertain'}));
    }
    if (payload.action === 'retry' && pendingCreate.canRetry) {
      cloudCreateWrites.push({action:'retry',requestId:pendingCreate.requestId});
      return complete(pendingCreate);
    }
    if (payload.action === 'discard') {
      pendingCreate = null;
      return json(response,view({status:'discarded'}));
    }
    return json(response,{error:'不允许发送新的创建请求。'},409);
  }
  if (action === 'write-mode') {
    assert.equal(request.method,'POST');
    assert.equal(typeof payload.enabled,'boolean');
    setStatus({writeEnabled:payload.enabled});
    return json(response,status);
  }
  if (action === 'authorize') {
    setStatus({status:'pending',message:'请在系统浏览器完成操作。'});
    return json(response,status,202);
  }
  if (action === 'cancel') return json(response,status,202);
  if (action === 'disconnect') {
    setStatus({status:'idle',folder:null,message:'',writeEnabled:false});
    return json(response,status);
  }
  if (action === 'forget') {
    setStatus({status:'unconfigured',configured:false,folder:null,message:'',writeEnabled:false});
    return json(response,status);
  }
  if (action === 'list' && target === '') {
    return json(response,{relative:'',canCreate,entries:[
      {name:'讨论记录',path:childPath,directory:true,editable:false,previewable:false},
      {name:'设计归档.zip',path:'rootArchive',directory:false,editable:false,previewable:false},
      {name:directTextName,path:directTextPath,directory:false,editable:false,previewable:true,mimeType:'text/plain'},
      {name:docName,path:docPath,directory:false,editable:false,previewable:true,mimeType:'application/vnd.google-apps.document'},
      ...Array.from(completedCreates.values(),file => ({name:file.name,path:file.path,directory:false,editable:false,previewable:true})),
    ],truncated:false});
  }
  if (action === 'list' && target === childPath) {
    return json(response,{relative:childPath,canCreate:moreGranted,entries:moreGranted ? [
      {name:fileName,path:textPath,directory:false,editable:status.writeEnabled,previewable:true,mimeType:'text/plain'},
    ] : [],truncated:false});
  }
  if (action === 'read' && target === textPath) {
    nestedEditToken = 'mock-nested-token-' + ++tokens;
    return json(response,{text:nestedVersion,mimeType:'text/plain',...(status.writeEnabled ? {editable:true,editToken:nestedEditToken} : inactiveWrite)});
  }
  if (action === 'read' && target === docPath) {
    return json(response,{text:'Google 文档在本机只读',mimeType:'application/vnd.google-apps.document',
      ...(status.writeEnabled ? {editable:true,editToken:'unexpected-doc-edit-token'} : inactiveWrite)});
  }
  if (action === 'read' && target === directTextPath) {
    editToken = 'mock-edit-token-' + ++tokens;
    return json(response,{text:cloudVersion,mimeType:'text/plain',...(status.writeEnabled ? {editable:true,editToken} : inactiveWrite)});
  }
  if (action === 'write') {
    assert.equal(status.writeEnabled,true);
    assert.equal(request.method,'PUT');
    assert.deepEqual(Object.keys(payload).sort(),['editToken','relative','text']);
    if (payload.relative === textPath) {
      assert.equal(payload.editToken,nestedEditToken);
      if (nestedConflict) {
        nestedConflict = false;
        nestedVersion = '子目录中的云端更新';
        return json(response,{error:'子目录文件版本已变化。'},409);
      }
      nestedVersion = payload.text;
      return json(response,{status:'saved'});
    }
    assert.equal(payload.relative,directTextPath);
    assert.equal(payload.editToken,editToken);
    submittedText = payload.text;
    if (writeScenario === 'conflict') {
      cloudVersion = '他人在云端修改的版本';
      return json(response,{error:'此编辑已过期，请重新核对云端。'},409);
    }
    if (writeScenario === 'uncertain') return json(response,{status:'uncertain'});
    return json(response,{status:'approval-required',approval:{
      id:'mock-approval',expiresAt:Date.now() + 60000,tool:'上传文本版本',
      message:approvalText,question:'是否允许本次文本写回？',
      options:[
        {value:'allow-once',label:'Allow once'},
        ...(writeScenario === 'cancel' ? [] : [{value:'deny',label:'Deny once'}]),
        {value:'allow-always',label:'永久批准'},
      ],
    }});
  }
  if (action === 'write-approval') {
    assert.equal(request.method,'POST');
    assert.equal(payload.relative,directTextPath);
    assert.equal(payload.editToken,editToken);
    assert.equal(payload.approvalId,'mock-approval');
    if (payload.decision === 'allow-once') {
      cloudVersion = submittedText;
      return json(response,{status:'saved'});
    }
    if (payload.decision === 'deny') return json(response,{status:'denied'});
    if (payload.decision === 'cancel') return json(response,{status:'cancelled'});
    return json(response,{error:'测试不允许持续授权。'},409);
  }
  if (action === 'write-status') {
    assert.equal(request.method,'POST');
    assert.deepEqual(payload,{relative:directTextPath,editToken});
    if (++verifies < 2) return json(response,{status:'uncertain'});
    cloudVersion = submittedText;
    return json(response,{status:'saved'});
  }
  return json(response,{error:'测试入口收到意外请求。'},404);
}

async function checkWriteEditor(page,origin) {
  const panel = page.locator('#modal');
  const action = name => panel.getByRole('button',{name,exact:true});
  const row = name => panel.locator('[data-google-file]').filter({hasText:name});
  const statusText = text => panel.locator('[data-google-save-message]').getByText(text,{exact:true}).waitFor();
  const draft = panel.locator('textarea[name=text]');
  const saved = action('保存回 Google Drive');
  const writes = (relative = directTextPath) => requests.filter(request => request.action === 'write' && request.payload.relative === relative);
  await row(directTextName).click();
  assert.equal(await draft.getAttribute('readonly'),'');
  assert.equal(await saved.count(),0);
  assert.equal(writes().length,0);
  await action('返回文件').click();

  await panel.getByText(/所选文件夹及其子目录内已获写入授权的现有 UTF-8 文本.*OAuth 客户端须标记为 AI 代理，并在所属项目启用 Google Drive MCP/u).waitFor();
  await action('启用安全写回').click();
  await action('关闭安全写回').waitFor();
  assert.deepEqual(requests.find(request => request.action === 'write-mode')?.payload,{enabled:true});
  assert.equal(writes().length,0);
  await row(docName).click();
  assert.equal(await draft.getAttribute('readonly'),'');
  assert.equal(await saved.count(),0);
  await action('返回文件').click();
  await row('讨论记录').click();
  await row(fileName).getByText('可编辑文本',{exact:true}).waitFor();
  assert.equal(await action('新建文本').isVisible(),false);
  await row(fileName).click();
  await saved.waitFor();
  assert.equal(await draft.getAttribute('readonly'),null);
  assert.equal(await draft.inputValue(),cloudText);
  const nestedDraft = '在子目录保存的本地草稿';
  await draft.fill(nestedDraft);
  await saved.click();
  await statusText('子目录文件版本已变化。 编辑框草稿已保留。');
  assert.equal(await draft.inputValue(),nestedDraft);
  const originalNestedEdit = writes(textPath)[0].payload.editToken;
  assert.deepEqual(writes(textPath)[0].payload,{relative:textPath,text:nestedDraft,editToken:originalNestedEdit});
  assert.equal(await saved.isVisible(),false);
  await action('读取云端版本').click();
  await panel.locator('[data-google-cloud-text]').getByText('子目录中的云端更新',{exact:true}).waitFor();
  await action('以此云端版本为写回基准').click();
  assert.equal(await draft.inputValue(),nestedDraft);
  assert.equal(writes(textPath).length,1);
  const revisedNestedEdit = nestedEditToken;
  assert.notEqual(revisedNestedEdit,originalNestedEdit);
  await saved.click();
  await statusText('已保存回 Google Drive。');
  assert.equal(nestedVersion,nestedDraft);
  assert.equal(writes(textPath).length,2);
  assert.deepEqual(writes(textPath)[1].payload,{relative:textPath,text:nestedDraft,editToken:revisedNestedEdit});
  await action('返回文件').click();
  await action('上一级').click();

  await row(directTextName).click();
  await saved.waitFor();
  assert.equal(await draft.getAttribute('readonly'),null);
  const first = '这次提交的原始草稿';
  const later = '等待批准时继续编辑的草稿';
  await draft.fill(first);
  await saved.click();
  await statusText('此编辑已过期，请重新核对云端。 编辑框草稿已保留。');
  assert.equal(await draft.inputValue(),first);
  await action('读取云端版本').click();
  await panel.locator('[data-google-cloud-text]').getByText('他人在云端修改的版本',{exact:true}).waitFor();
  assert.equal(await draft.inputValue(),first);
  await action('以此云端版本为写回基准').click();
  assert.equal(await draft.inputValue(),first);
  assert.equal(writes().length,1);
  writeScenario = 'approve';
  await saved.click();
  await panel.getByText('是否允许本次文本写回？',{exact:true}).waitFor();
  await panel.getByText(approvalText,{exact:true}).waitFor();
  assert.equal(await panel.locator('[data-google-approval] img').count(),0);
  assert.equal(await action('永久批准').count(),0);
  assert.equal(await draft.inputValue(),first);
  await draft.fill(later);
  await panel.getByText('查看本次待保存文本',{exact:true}).click();
  assert.equal(await panel.locator('[data-google-approval-text]').textContent(),first);
  assert.equal(await draft.inputValue(),later);
  await action('仅批准本次保存').click();
  await statusText('已保存回 Google Drive。 编辑框还有未写回的草稿。');
  assert.equal(await draft.inputValue(),later);
  assert.equal(cloudVersion,first);
  assert.equal(writes().length,2);
  const approval = requests.find(request => request.action === 'write-approval');
  assert.deepEqual(approval.payload,{relative:directTextPath,editToken:writes()[1].payload.editToken,approvalId:'mock-approval',decision:'allow-once'});
  assert.notEqual(editToken,writes()[1].payload.editToken);

  writeScenario = 'uncertain';
  await page.route(origin + cloudPath + '/write',async intercepted => {
    await intercepted.fetch();
    await intercepted.abort('failed');
  }, {times:1});
  await saved.click();
  await action('核对写回结果').waitFor();
  assert.equal(await draft.inputValue(),later);
  assert.equal(await saved.isVisible(),false);
  assert.equal(writes().length,3);
  await action('核对写回结果').click();
  await statusText('写回结果尚未确认。请先核对云端结果，编辑框草稿已保留。');
  assert.equal(writes().length,3);
  await action('核对写回结果').click();
  await statusText('已保存回 Google Drive。');
  assert.equal(cloudVersion,later);
  assert.equal(writes().length,3);
  assert.equal(await draft.inputValue(),later);

  const cancellationDraft = '取消后保留的草稿';
  writeScenario = 'cancel';
  await draft.fill(cancellationDraft);
  await saved.click();
  await action('取消本次保存').waitFor();
  assert.equal(await action('拒绝本次保存').count(),0);
  await action('取消本次保存').click();
  await statusText('已取消本次保存。草稿已保留，可读取云端版本后再保存。');
  assert.equal(await draft.inputValue(),cancellationDraft);
  assert.deepEqual(requests.at(-1).payload,{relative:directTextPath,editToken:writes()[3].payload.editToken,approvalId:'mock-approval',decision:'cancel'});
  assert.equal(await saved.isVisible(),false);
  await action('读取云端版本').click();
  await panel.locator('[data-google-cloud-text]').getByText(later,{exact:true}).waitFor();
  await action('以此云端版本为写回基准').click();
  assert.equal(await draft.inputValue(),cancellationDraft);
  writeScenario = 'deny';
  await saved.click();
  await action('拒绝本次保存').waitFor();
  await action('拒绝本次保存').click();
  await statusText('已拒绝本次保存。草稿已保留，可读取云端版本后再保存。');
  assert.equal(requests.at(-1).payload.decision,'deny');
  assert.equal(await draft.inputValue(),cancellationDraft);
  assert.equal(cloudVersion,later);

  await action('返回文件').click();
  await action('关闭安全写回').click();
  await action('启用安全写回').waitFor();
  assert.deepEqual(requests.filter(request => request.action === 'write-mode').map(request => request.payload),[{enabled:true},{enabled:false}]);
  await row(directTextName).click();
  assert.equal(await draft.getAttribute('readonly'),'');
  assert.equal(await saved.count(),0);
  await action('返回文件').click();
  await action('启用安全写回').waitFor();
}

async function checkCreation(page,origin) {
  const panel = page.locator('#modal');
  const button = name => panel.getByRole('button',{name,exact:true});
  const row = name => panel.locator('[data-google-file]').filter({hasText:name});
  const name = panel.locator('input[name=name]');
  const draft = panel.locator('textarea[name=text]');
  const create = button('新建文本');
  const recover = button('查看待确认的新建');
  const saved = button('新建到 Google Drive');
  const verify = button('核对云端结果');
  const retry = button('按原编号重试');
  const recent = () => requests.filter(item => item.action === 'create').at(-1).payload;
  async function reopen() {
    await page.reload();
    await page.getByRole('button',{name:'Google Drive',exact:true}).click();
  }
  async function enter(filename,value) {
    await create.click();
    await name.fill(filename);
    await draft.fill(value);
    await saved.click();
  }

  canCreate = true;
  await button('刷新文件').click();
  await create.waitFor();
  assert.equal(status.writeEnabled,false);
  await row('讨论记录').click();
  await button('上一级').waitFor();
  assert.equal(await create.isVisible(),false);
  await button('上一级').click();

  const first = {name:'待核对计划.txt',text:'提交后应保留这份文本。'};
  await enter(first.name,first.text);
  await verify.waitFor();
  assert.equal(await saved.isVisible(),false);
  assert.equal(await draft.inputValue(),first.text);
  const initial = recent();
  assert.deepEqual(initial,{action:'start',requestId:pendingCreate.requestId,...first});
  await reopen();
  await recover.waitFor();
  assert.equal(await create.isVisible(),false);
  assert.equal(cloudCreateWrites.length,1);
  await recover.click();
  assert.equal(await name.inputValue(),first.name);
  assert.equal(await draft.inputValue(),first.text);
  assert.equal(await draft.getAttribute('readonly'),'');
  assert.equal(await retry.isVisible(),false);
  await verify.click();
  await retry.waitFor();
  assert.deepEqual(recent(),{action:'verify',requestId:initial.requestId});
  assert.equal(cloudCreateWrites.length,1);
  await retry.click();
  await panel.getByText('已在 Google Drive 新建 ' + first.name + '。',{exact:true}).waitFor();
  assert.deepEqual(recent(),{action:'retry',requestId:initial.requestId});
  assert.deepEqual(cloudCreateWrites,[{action:'start',requestId:initial.requestId},{action:'retry',requestId:initial.requestId}]);
  await button('返回文件').click();
  await row(first.name).waitFor();

  const detached = {name:'换目录前的草稿.md',text:'草稿在当前授权之外仍需可复制。'};
  await enter(detached.name,detached.text);
  await verify.waitFor();
  const detachedId = pendingCreate.requestId;
  pendingCreate.attached = false;
  setStatus({folder:null,status:'idle'});
  await reopen();
  await recover.waitFor();
  assert.equal(await create.isVisible(),false);
  await recover.click();
  assert.equal(await draft.inputValue(),detached.text);
  assert.equal(await verify.isVisible(),false);
  assert.equal(await retry.isVisible(),false);
  await button('复制草稿').click();
  await panel.getByText('已复制草稿。',{exact:true}).waitFor();
  assert.equal(await page.evaluate(() => window.testClipboard),detached.text);
  await button('清除本机记录').click();
  await button('保留记录').click();
  assert.equal(pendingCreate.requestId,detachedId);
  await button('清除本机记录').click();
  await button('确认清除记录').click();
  await panel.getByText('已清除本机新建记录。草稿仍可复制。',{exact:true}).waitFor();
  assert.equal(await draft.inputValue(),detached.text);
  assert.deepEqual(recent(),{action:'discard',requestId:detachedId});
  assert.equal(completedCreates.size,1);
  setStatus({folder,status:'connected'});
  await button('返回文件').click();

  creationMode = 'created';
  const lost = {name:'发送前断网.txt',text:'即使请求未到达也要保留草稿和编号。'};
  let sentBeforeDrop;
  const dropBeforeSending = async intercepted => {
    if (intercepted.request().method() !== 'POST' || sentBeforeDrop) return intercepted.fallback();
    sentBeforeDrop = intercepted.request().postDataJSON();
    await intercepted.abort('failed');
  };
  await page.route(origin + cloudPath + '/create',dropBeforeSending);
  await enter(lost.name,lost.text);
  await verify.waitFor();
  assert.equal(await retry.isVisible(),false);
  assert.equal(await draft.inputValue(),lost.text);
  await verify.click();
  await retry.waitFor();
  assert.deepEqual(recent(),{action:'verify',requestId:sentBeforeDrop.requestId});
  await retry.click();
  await panel.getByText('已在 Google Drive 新建 ' + lost.name + '。',{exact:true}).waitFor();
  assert.deepEqual(recent(),sentBeforeDrop);
  assert.equal(await draft.inputValue(),lost.text);
  await page.unroute(origin + cloudPath + '/create',dropBeforeSending);
  await button('返回文件').click();
  await create.waitFor();

  const lostReceipt = {name:'回执丢失的文件.txt',text:'提交已完成时只核对原请求。'};
  const writesBefore = cloudCreateWrites.length;
  let droppedReceipt = false;
  const dropAfterSending = async intercepted => {
    if (intercepted.request().method() !== 'POST' || droppedReceipt) return intercepted.fallback();
    droppedReceipt = true;
    await intercepted.fetch();
    await intercepted.abort('failed');
  };
  await page.route(origin + cloudPath + '/create',dropAfterSending);
  await enter(lostReceipt.name,lostReceipt.text);
  await verify.waitFor();
  assert.equal(await retry.isVisible(),false);
  const completedId = cloudCreateWrites.at(-1).requestId;
  assert.equal(completedCreates.get(completedId).name,lostReceipt.name);
  await verify.click();
  await panel.getByText('已在 Google Drive 新建 ' + lostReceipt.name + '。',{exact:true}).waitFor();
  assert.deepEqual(recent(),{action:'verify',requestId:completedId});
  assert.equal(cloudCreateWrites.length,writesBefore + 1);
  assert.equal(await draft.inputValue(),lostReceipt.text);
  await page.unroute(origin + cloudPath + '/create',dropAfterSending);
  await button('返回文件').click();
  await row(lostReceipt.name).waitFor();
}

async function check(page,origin) {
  const panel = page.locator('#modal');
  const action = name => panel.getByRole('button',{name,exact:true});
  const state = text => panel.locator('[data-google-state]').getByText(text,{exact:true}).waitFor();
  const dropdown = panel.locator('[data-google-options] summary');
  const last = () => requests.at(-1);
  const post = (name,payload) => ({source:'google',method:'POST',action:name,target:null,payload});
  const stateText = text => panel.locator('[data-google-note]').getByText(text,{exact:true}).waitFor();
  await page.goto(origin);
  await page.locator('#drive-btn').click();
  await state('需要配置');
  assert.equal(await action('打开演示文件夹').count(),0);
  assert.equal(await panel.locator('input[type=file]').count(),0);
  assert.equal(requests.length,0);

  await action('在浏览器授权并选择文件夹').click();
  await stateText('请在系统浏览器完成操作。');
  assert.deepEqual(last(),post('authorize',{selectClient:true}));
  await Promise.all([page.waitForResponse(response => response.url().endsWith('/status')),action('取消授权').click()]);
  assert.deepEqual(last(),post('cancel',{}));
  await state('等待浏览器');
  setStatus({status:'error',message:'下载的 OAuth 配置不是桌面应用。'});
  await stateText('下载的 OAuth 配置不是桌面应用。');
  await dropdown.click();
  await action('清除本机授权').click();
  await action('确认清除').waitFor();
  assert.equal(last().action,'cancel');
  await action('保留授权').click();
  assert.equal(await action('确认清除').isVisible(),false);
  await action('清除本机授权').click();
  await action('确认清除').click();
  await state('需要配置');
  assert.deepEqual(last(),post('forget',{}));

  await action('在浏览器授权并选择文件夹').click();
  await stateText('请在系统浏览器完成操作。');
  setStatus({status:'connected',configured:true,folder,message:''});
  await state('已绑定');
  await panel.getByText(folder.name,{exact:true}).first().waitFor();
  await page.locator('#drive-label').getByText('云端 · ' + folder.name,{exact:true}).waitFor();
  const disabled = panel.locator('[data-google-file]').filter({hasText:'设计归档.zip'});
  assert.equal(await disabled.isDisabled(),true);
  assert.equal(await action('新建文本').count(),0);
  await panel.locator('[data-google-file]').filter({hasText:'讨论记录'}).click();
  await panel.getByText('当前目录没有显示可访问文件。可在浏览器授权所需的现有文件。',{exact:true}).waitFor();
  assert.equal(last().target,childPath);

  await action('授权更多文件').click();
  await stateText('请在系统浏览器完成操作。');
  assert.deepEqual(last(),post('authorize',{purpose:'files'}));
  assert.equal(await panel.locator('[data-google-folder]').textContent(),folder.name);
  assert.equal(await action('刷新文件').isDisabled(),true);
  assert.equal(await action('上一级').isDisabled(),true);
  await panel.getByText('授权操作结束后可继续查看此目录。',{exact:true}).waitFor();
  moreGranted = true;
  setStatus({status:'connected',message:''});
  const file = panel.locator('[data-google-file]').filter({hasText:fileName});
  await file.waitFor();
  assert.equal(last().target,childPath);
  await file.click();
  const preview = panel.getByLabel('内容',{exact:true});
  await preview.waitFor();
  assert.equal(await preview.inputValue(),cloudText);
  assert.equal(await preview.getAttribute('readonly'),'');
  assert.equal(await page.evaluate(() => window.unexpectedRemoteCode),undefined);
  assert.equal(await action('保存').count(),0);
  assert.equal(last().target,textPath);
  await action('返回文件').click();
  await file.waitFor();
  assert.equal(last().target,childPath);
  await action('上一级').click();
  await disabled.waitFor();
  assert.equal(last().target,'');
  setStatus({status:'error',message:'重新授权未完成。'});
  await action('重新检查').click();
  await stateText('重新授权未完成。');
  assert.equal(await disabled.isVisible(),true);

  await dropdown.click();
  await action('解除文件夹绑定').click();
  await state('待选文件夹');
  assert.deepEqual(last(),post('disconnect',{}));
  assert.equal(await panel.locator('[data-google-library]').isVisible(),false);
  await action('在浏览器授权并选择文件夹').click();
  await stateText('请在系统浏览器完成操作。');
  assert.deepEqual(last(),post('authorize',{}));
  setStatus({status:'connected',folder,message:''});
  await state('已绑定');
  await disabled.waitFor();
  const screenshot = process.env.CANVAS_GOOGLE_CAPTURE;
  if (screenshot) await page.screenshot({path:screenshot});
  await checkWriteEditor(page,origin);
  await checkCreation(page,origin);

  if (!await dropdown.evaluate(summary => summary.parentElement.open)) await dropdown.click();
  await action('清除本机授权').click();
  await action('确认清除').click();
  await state('需要配置');
  assert.deepEqual(last(),post('forget',{}));
  assert.equal(await action('打开演示文件夹').count(),0);
  assert.equal(requests.filter(request => request.source === 'google' && request.method === 'PUT').length,7);
}

async function main() {
  const server = http.createServer((request,response) => {
    serve(request,response).catch(error => json(response,{error:error.message},500));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  let browser;
  try {
    browser = await chromium.launch({headless:true,args:['--disable-background-networking'],
      executablePath:process.env.CANVAS_TEST_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'});
    const page = await browser.newPage({viewport:{width:1360,height:900},deviceScaleFactor:1});
    page.setDefaultTimeout(5500);
    const origin = 'http://127.0.0.1:' + server.address().port;
    await page.route('**/*',route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    await page.addInitScript(() => {
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async text => { window.testClipboard = text; }}});
    });
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    await check(page,origin);
    assert.deepEqual(errors,[]);
    console.log('隔离 Edge 测试通过：Drive 授权及子目录写回、根目录新建、重开恢复、原编号重试、回执丢失核对和草稿保留。');
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
