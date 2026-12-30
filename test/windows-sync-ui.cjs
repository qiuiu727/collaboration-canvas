const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { chromium } = require(process.env.CANVAS_TEST_PLAYWRIGHT || 'playwright');

const assetRoot = path.resolve(__dirname,'../src/ui');
const assets = {
  '/':['index.html','text/html'],
  '/app.js':['app.js','text/javascript'],
  '/app.css':['app.css','text/css'],
  '/canvas.js':['canvas.js','text/javascript'],
  '/activity.js': ['activity.js','text/javascript'],
  '/activity.css': ['activity.css','text/css'],
  '/origin.mjs': ['origin.mjs','text/javascript'],
  '/branches.mjs': ['branches.mjs','text/javascript'],
  '/canvas.css':['canvas.css','text/css'],
  '/icon.svg':['icon.svg','image/svg+xml'],
};
const project = {
  id:'sync-test',name:'项目同步验收',goal:'本机项目目标',context:'已保存的项目摘要',mode:'real',
  nodes:[{id:'codex',type:'session',title:'Codex 调研',provider:'codex',x:320,y:180,text:'本机分工',inputs:['in'],outputs:['out']}],
  edges:[],maxRounds:6,timeoutSeconds:90,directory:'',driveDemoFolder:'',
};
const projectPath = '/api/projects/' + project.id;
const syncPath = projectPath + '/sync';
const history = [];
const unexpected = [];
const syncKey = '0123456789abcdef0123456789abcdef';
const now = '2026-12-03T09:28:24.000Z';
const trigger = '<img src=x onerror="window.unexpectedSyncCode=true">';
const snapshotA = {id:'mock-a',date:now,goal:'云端版本的目标 ' + trigger, roles:[
  {nodeId:'codex',provider:'codex',text:'云端分工 A',matched:true},
  {nodeId:'elsewhere',provider:'antigravity',text:'其他安装上的分工',matched:false},
],progress:{status:'paused',completedRounds:2,maxRounds:6}};
const snapshotB = {id:'mock-b',date:now,goal:'将采用的云端目标',roles:[
  {nodeId:'codex',provider:'codex',text:'将采用的云端分工',matched:true},
],progress:{status:'completed',completedRounds:4,maxRounds:6}};
const preview = {token:'mock-preview-id',candidates:[snapshotA,snapshotB]};
let state = {available:true,configured:false,enabled:false,status:'off',key:null};
function setState(next) { state = {...state,...next}; }
function json(response,value,code = 200) {
  response.writeHead(code,{'content-type':'application/json','cache-control':'no-store'});
  response.end(JSON.stringify(value));
}

async function serve(request,response) {
  const route = new URL(request.url,'http://127.0.0.1').pathname;
  if (assets[route]) {
    const [file,type] = assets[route];
    response.writeHead(200,{'content-type':type + ';charset=UTF-8'});
    response.end(fs.readFileSync(path.join(assetRoot,file)));
    return;
  }
  if (request.method === 'GET') {
    if (route === '/api/projects') return json(response,[project]);
    if (route === projectPath) return json(response,project);
    if (route === projectPath + '/runs') return json(response,[]);
    if (route === projectPath + '/runs/latest') return json(response,null);
    if (route === projectPath + '/bridge' || route === projectPath + '/files/google/status') return json(response,{available:false,connections:[]});
    if (route === syncPath) return json(response,state);
  }
  if (request.method !== 'POST' || route !== syncPath) {
    unexpected.push({method:request.method,route});
    return json(response,{error:'此验收流程只接受显式项目同步操作。'},404);
  }
  let raw = '';
  for await (const chunk of request) raw += chunk;
  const payload = JSON.parse(raw);
  history.push(payload);
  if (payload.action === 'authorize') {
    setState({status:'pending',message:'在系统浏览器完成授权。'});
    return json(response,state,202);
  }
  if (payload.action === 'cancel') return json(response,state);
  if (payload.action === 'enable') {
    setState({enabled:payload.enabled,status:payload.enabled ? 'idle' : 'off',preview:null,message:''});
    return json(response,state);
  }
  if (payload.action === 'sync') {
    setState({status:'working',preview:null,message:'正在比较项目元数据。'});
    return json(response,state);
  }
  if (payload.action === 'resolve') {
    assert.equal(payload.token,state.preview.token);
    const selected = state.preview.candidates.find(candidate => candidate.id === payload.candidateId);
    if (payload.choice === 'cloud') {
      assert.ok(selected);
      project.goal = selected.goal;
      for (const role of selected.roles.filter(role => role.matched)) {
        project.nodes.find(node => node.id === role.nodeId).text = role.text;
      }
    }
    setState({status:'synced',localChanged:false,preview:null,message:'已处理版本选择。',
      progress:selected?.progress || state.progress});
    return json(response,state);
  }
  if (payload.action === 'forget') {
    state = {available:true,configured:false,enabled:false,status:'off',key:null};
    return json(response,state);
  }
  return json(response,{error:'未实现的模拟操作。'},404);
}

async function check(page,origin) {
  const settings = page.locator('#modal');
  const cloud = settings.locator('.sync-settings');
  const button = name => cloud.getByRole('button',{name,exact:true});
  const badge = text => cloud.locator('[data-sync-status]').getByText(text,{exact:true}).waitFor();
  const toggle = cloud.getByRole('checkbox',{name:'启用项目云同步',exact:true});
  const message = text => cloud.locator('[data-sync-message]').getByText(text,{exact:true}).waitFor();
  const keyInput = cloud.locator('[data-sync-key-input]');
  const latest = () => history.at(-1);
  await page.goto(origin);
  await page.getByRole('button',{name:'项目设置',exact:true}).click();
  await badge('已关闭');
  assert.equal(await toggle.isChecked(),false);
  assert.equal(await toggle.isDisabled(),true);
  assert.equal(history.length,0);
  assert.equal(await settings.getByRole('heading',{name:'项目云同步',exact:true}).count(),1);
  assert.equal(await cloud.getByText(/仅同步项目目标、会话分工和运行轮次状态/u).count(),1);

  await cloud.getByText('使用已有的同步密钥',{exact:true}).click();
  await keyInput.fill('incorrect');
  await button('授权并启用').click();
  await cloud.getByText('请输入 32 位十六进制同步密钥。',{exact:true}).waitFor();
  assert.equal(history.length,0);
  await keyInput.fill('  ' + syncKey.toUpperCase() + '  ');
  await button('授权并启用').click();
  await message('在系统浏览器完成授权。');
  assert.deepEqual(latest(),{action:'authorize',selectClient:true,key:syncKey});
  await button('取消授权').click();
  await message('在系统浏览器完成授权。');
  assert.deepEqual(latest(),{action:'cancel'});
  setState({status:'off',enabled:false,message:''});
  await badge('已关闭');
  await button('授权并启用').click();
  await message('在系统浏览器完成授权。');
  setState({status:'idle',configured:true,enabled:true,key:syncKey,message:''});
  await badge('待同步');
  assert.equal(await toggle.isChecked(),true);
  assert.equal(await keyInput.isVisible(),false);
  await button('复制密钥').click();
  await cloud.getByText('已复制项目同步密钥。',{exact:true}).waitFor();
  assert.equal(await page.evaluate(() => window.testClipboard),syncKey);
  assert.equal(history.some(item => item.action === 'sync'),false);

  const draft = settings.locator('textarea[name=context]');
  await draft.fill('未保存的上下文草稿，禁止隐式发送');
  await button('立即同步').click();
  await message('正在比较项目元数据。');
  assert.deepEqual(latest(),{action:'sync'});
  setState({status:'incoming',preview,localChanged:false,message:'发现云端候选版本。'});
  await badge('待确认云端版本');
  assert.equal(await button('采用所选云端版本').isDisabled(),true);
  await cloud.getByText('查看本机目标与分工',{exact:true}).click();
  await cloud.locator('[data-sync-local-preview]').getByText('本机项目目标',{exact:true}).waitFor();
  await cloud.getByRole('radio',{name:/云端版本 1/u}).check();
  await cloud.locator('[data-sync-cloud-preview]').getByText(snapshotA.goal,{exact:true}).waitFor();
  await cloud.locator('[data-sync-cloud-preview]').getByText('未匹配本机会话',{exact:true}).waitFor();
  assert.equal(await page.evaluate(() => window.unexpectedSyncCode),undefined);
  assert.equal(await cloud.locator('[data-sync-cloud-preview] img').count(),0);
  assert.equal(await cloud.getByText('mock-preview-id',{exact:true}).count(),0);
  await cloud.getByRole('radio',{name:/云端版本 2/u}).check();
  await cloud.locator('[data-sync-cloud-preview]').getByText('将采用的云端目标',{exact:true}).waitFor();
  await button('采用所选云端版本').click();
  await badge('已同步');
  assert.deepEqual(latest(),{action:'resolve',token:preview.token,choice:'cloud',candidateId:'mock-b'});
  assert.equal(project.goal,'将采用的云端目标');
  assert.equal(await draft.inputValue(),'未保存的上下文草稿，禁止隐式发送');
  assert.equal(project.context,'已保存的项目摘要');
  assert.equal(project.nodes[0].text,'将采用的云端分工');
  await cloud.getByText('同步进度 · 已完成 · 完成 4 / 6 轮',{exact:true}).waitFor();

  await toggle.click();
  await badge('已关闭');
  assert.deepEqual(latest(),{action:'enable',enabled:false});
  assert.equal(await button('立即同步').isVisible(),false);
  assert.equal(await cloud.locator('[data-sync-key]').textContent(),syncKey);
  await toggle.click();
  await badge('待同步');
  assert.deepEqual(latest(),{action:'enable',enabled:true});
  await button('立即同步').click();
  await message('正在比较项目元数据。');
  setState({status:'conflict',preview:{...preview,token:'mock-conflict-id'},localChanged:true,message:'发现双方都有改动。'});
  await badge('有版本冲突');
  await cloud.getByText('本机有尚未同步的改动。请比较目标和分工后选择版本。',{exact:true}).waitFor();
  const screenshot = process.env.CANVAS_SYNC_CAPTURE;
  if (screenshot) {
    await cloud.getByRole('radio',{name:/云端版本 2/u}).check();
    await cloud.scrollIntoViewIfNeeded();
    await page.screenshot({path:screenshot});
  }
  await button('保留本机版本').click();
  await badge('已同步');
  assert.deepEqual(latest(),{action:'resolve',token:'mock-conflict-id',choice:'local'});
  assert.equal(project.goal,'将采用的云端目标');

  setState({status:'error',message:'本机授权失效。'});
  await button('重新检查').click();
  await message('本机授权失效。');
  await button('重新授权并启用').click();
  await message('在系统浏览器完成授权。');
  assert.deepEqual(latest(),{action:'authorize',selectClient:false});
  setState({status:'idle',message:''});
  await badge('待同步');

  await button('清除本机同步授权').click();
  await button('保留授权').click();
  assert.deepEqual(latest(),{action:'authorize',selectClient:false});
  await button('清除本机同步授权').click();
  await button('确认清除本机授权').click();
  await badge('已关闭');
  assert.deepEqual(latest(),{action:'forget'});
  assert.equal(await cloud.locator('[data-sync-key]').textContent(),'');
  assert.equal(await toggle.isChecked(),false);
  assert.deepEqual(unexpected,[]);
}

async function main() {
  const server = http.createServer((request,response) => {
    serve(request,response).catch(error => json(response,{error:error.message},500));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  let browser;
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({headless:true,args:['--disable-background-networking'],
      executablePath:process.env.CANVAS_TEST_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'});
    const page = await browser.newPage({viewport:{width:1480,height:1000},deviceScaleFactor:1});
    page.setDefaultTimeout(5500);
    await page.route('**/*',route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    await page.addInitScript(() => {
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async text => { window.testClipboard = text; }}});
    });
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    await check(page,origin);
    assert.deepEqual(errors,[]);
    console.log('隔离 Edge 测试通过：同步默认关闭、授权和取消、密钥、手动同步、安全预览、冲突采用及设置草稿独立。');
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
