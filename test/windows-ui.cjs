const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');

const { chromium } = require(process.env.CANVAS_TEST_PLAYWRIGHT || 'playwright');
const root = path.resolve(__dirname,'..');
const service = path.join(root,'test','fixtures','windows-ui-host.mjs');
const desktopToken = 'canvas-browser-fixture';
const browserHeaders = {'X-Canvas-Desktop':desktopToken};
const screenshots = process.env.CANVAS_CAPTURE === '1';

async function getPort() {
  const probe = net.createServer();
  probe.listen(0,'127.0.0.1');
  await once(probe,'listening');
  const {port} = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function runningServer(port, data) {
  const child = fork(service,[String(port),data,desktopToken],{stdio:['ignore','pipe','pipe','ipc']});
  const base = 'http://127.0.0.1:' + port;
  child.stderr.on('data', bytes => process.stderr.write(bytes));
  try {
    await Promise.race([
      once(child.stdout,'data'),
      once(child,'exit').then(() => { throw new Error('隔离服务提前结束'); }),
      new Promise((_,reject) => setTimeout(() => reject(new Error('隔离服务没有启动')),5000).unref()),
    ]);
  } catch (error) {
    if (child.connected) child.disconnect();
    throw error;
  }
  return { base, async close() {
    if (!child.connected) return;
    const exit = once(child,'exit');
    child.disconnect();
    await exit;
  } };
}

async function json(base, url, method = 'GET', data, status = 200) {
  const response = await fetch(base + url, {method, headers:{...browserHeaders,'X-Canvas-Client':'1','Content-Type':'application/json'}, body:data === undefined ? undefined : JSON.stringify(data)});
  const value = await response.json();
  assert.equal(response.status,status,JSON.stringify(value));
  return value;
}

function node(page, id) {
  return page.locator('[data-node-id="' + id + '"]');
}

async function waitSaved(page) {
  await page.waitForFunction(() => document.querySelector('#save-status').textContent === '已保存到本机');
}

async function waitState(page, status) {
  await page.waitForFunction(value => document.querySelector('#run-state').classList.contains(value),status,{timeout:35000});
}

function canvasPort(page, nodeId, direction, portId) {
  return node(page,nodeId).locator('[data-port="' + direction + '"][data-port-id="' + portId + '"]');
}

async function verifyBoundaryPorts(page, expected) {
  const viewport = await page.locator('.canvas-viewport').boundingBox();
  const ports = await page.locator('.canvas-boundary-port:not([hidden])').evaluateAll(buttons => buttons.map(button => {
    const box = button.getBoundingClientRect();
    const ring = getComputedStyle(button,'::before');
    return {
      id:button.dataset.boundary, label:button.getAttribute('aria-label'), hint:button.title,
      text:button.textContent.trim(), color:ring.borderTopColor, radius:ring.borderTopLeftRadius,
      x:box.left + box.width / 2, y:box.top + box.height / 2,
    };
  }));
  assert.deepEqual(ports.map(port => port.id).sort(),expected.map(port => port.id).sort());
  for (const target of expected) {
    const port = ports.find(current => current.id === target.id);
    assert.equal(port.label,target.label);
    assert.ok(port.hint === target.label || port.hint.startsWith(target.label + ' · '));
    assert.equal(port.text,'');
    assert.equal(port.color,target.input ? 'rgb(235, 146, 151)' : 'rgb(133, 218, 183)');
    assert.equal(port.radius,'50%');
    const distance = target.edge === 'left' ? port.x - viewport.x :
      target.edge === 'right' ? viewport.x + viewport.width - port.x : port.y - viewport.y;
    assert.ok(distance >= 0 && distance <= 28, target.id + ' 不在预期的画布边缘');
  }
}

async function addContextPort(page, base, api, nodeId, direction) {
  const field = direction === 'in' ? 'inputs' : 'outputs';
  const action = direction === 'in' ? 'input' : 'output';
  const name = direction === 'in' ? '新增输入口' : '新增输出口';
  const before = (await json(base,api)).nodes.find(item => item.id === nodeId)[field];
  const menu = page.locator('.canvas-context-menu');
  await node(page,nodeId).locator('.canvas-node-title').click({button:'right'});
  await menu.waitFor({state:'visible'});
  const create = menu.locator('[data-action="context-add-' + action + '"]');
  assert.match(await create.ariaSnapshot(),new RegExp('(?:button|menuitem) "' + name + '"'));
  await create.click();
  await menu.waitFor({state:'hidden'});
  await waitSaved(page);
  const after = (await json(base,api)).nodes.find(item => item.id === nodeId)[field];
  assert.equal(after.length,before.length + 1);
  const newPort = after.find(id => !before.includes(id));
  assert.ok(newPort);
  await canvasPort(page,nodeId,direction,newPort).waitFor();
  return newPort;
}

async function dragPort(page, from, to) {
  const source = await from.boundingBox();
  const target = await to.boundingBox();
  await page.mouse.move(source.x + source.width / 2,source.y + source.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width / 2,target.y + target.height / 2,{steps:9});
  await page.mouse.up();
}

function boundaryWire(page, direction) {
  return page.locator('.canvas-boundary-link-hit[data-boundary-link="' + direction + '"]');
}

async function rightClickPath(page, path) {
  const point = await path.evaluate(edge => {
    const length = edge.getTotalLength();
    for (const fraction of [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8, 0.1, 0.9]) {
      const hit = edge.getPointAtLength(length * fraction).matrixTransform(edge.getScreenCTM());
      if (document.elementFromPoint(hit.x, hit.y) === edge) return {x:hit.x,y:hit.y};
    }
    return null;
  });
  assert.ok(point, '验收连线应该有可点击段');
  await page.mouse.click(point.x,point.y,{button:'right'});
}

async function rightClickEdge(page, edgeId) {
  await rightClickPath(page,page.locator('.canvas-edge-hit[data-edge-id="' + edgeId + '"]'));
}

async function verifySingleBoundaryWiring(page, base, api, portId) {
  const input = page.locator('[data-boundary=prompt]');
  const output = page.locator('[data-boundary=output]');
  const outputPort = canvasPort(page,'antigravity','out','out');
  const start = page.locator('#start-btn');
  const validation = page.locator('#workflow-validation');
  const saved = () => json(base,api);

  assert.deepEqual((await saved()).workflowConnections?.single || {},{});
  assert.equal(await boundaryWire(page,'input').count(),0);
  assert.equal(await boundaryWire(page,'output').count(),0);
  assert.equal(await node(page,'codex').evaluate(card => card.classList.contains('is-origin')),false);
  await start.click();
  await validation.filter({hasText:/^请先连接工作流输入和输出。$/u}).waitFor();
  assert.deepEqual(await json(base,api + '/runs'),[]);

  const occupied = (await saved()).edges.find(edge => edge.to === 'codex').toPort;
  await dragPort(page,input,canvasPort(page,'codex','in',occupied));
  assert.equal(await boundaryWire(page,'input').count(),0);
  await dragPort(page,input,canvasPort(page,'codex','in',portId));
  await boundaryWire(page,'input').waitFor({state:'attached'});
  await waitSaved(page);
  await start.click();
  await validation.filter({hasText:/^请先连接工作流输出。$/u}).waitFor();
  assert.deepEqual(await json(base,api + '/runs'),[]);

  await dragPort(page,outputPort,output);
  await boundaryWire(page,'output').waitFor({state:'attached'});
  await waitSaved(page);
  const expected = {input:{nodeId:'codex',portId},output:{nodeId:'antigravity',portId:'out'}};
  assert.deepEqual((await saved()).workflowConnections.single,expected);

  await rightClickPath(page,boundaryWire(page,'output'));
  await page.getByRole('menuitem',{name:'删除连线',exact:true}).click();
  await boundaryWire(page,'output').waitFor({state:'detached'});
  await waitSaved(page);
  assert.equal((await saved()).workflowConnections.single.output,undefined);
  await start.click();
  assert.deepEqual(await json(base,api + '/runs'),[]);

  await dragPort(page,output,outputPort);
  await boundaryWire(page,'output').waitFor({state:'attached'});
  await waitSaved(page);
  return expected;
}

async function addPrompt(page) {
  await page.getByRole('button',{name:'新增提示词',exact:true}).click();
  const editor = page.locator('dialog.canvas-dialog:not(.canvas-branch-dialog)');
  await editor.locator('[data-dialog=cancel]').click();
  await editor.waitFor({state:'hidden'});
}

async function dragNodeTo(page, target, viewport, left, top) {
  const bounds = await viewport.boundingBox();
  const start = await target.boundingBox();
  const x = start.x + 55;
  const y = start.y + 16;
  await page.mouse.move(x,y);
  await page.mouse.down();
  await page.mouse.move(bounds.x + left + 55,bounds.y + top + 16,{steps:9});
  await page.mouse.up();
}

async function verifyContextRemoval(page, base, api, viewport, connected, added, spareInputs) {
  const menu = page.locator('.canvas-context-menu');
  const remove = menu.locator('[data-action="context-remove"]');
  const edge = connected.edges.find(item => item.from === added.id && item.to === 'antigravity');
  assert.ok(edge);
  await viewport.click({position:{x:15,y:20}});
  await rightClickEdge(page,edge.id);
  await menu.waitFor({state:'visible'});
  assert.match(await remove.ariaSnapshot(),/(?:button|menuitem) "删除连线"/);
  await page.keyboard.press('Escape');
  await menu.waitFor({state:'hidden'});
  assert.deepEqual((await json(base,api)).edges,connected.edges);

  await rightClickEdge(page,edge.id);
  await menu.waitFor({state:'visible'});
  await remove.click();
  await menu.waitFor({state:'hidden'});
  await waitSaved(page);
  const afterEdgeRemoval = await json(base,api);
  assert.deepEqual(afterEdgeRemoval.nodes,connected.nodes);
  assert.deepEqual(afterEdgeRemoval.edges,connected.edges.filter(item => item.id !== edge.id));

  await addPrompt(page);
  await waitSaved(page);
  const withTemporaryNode = await json(base,api);
  const temporary = withTemporaryNode.nodes.find(item => !afterEdgeRemoval.nodes.some(keep => keep.id === item.id));
  assert.equal(temporary?.type,'prompt');
  const temporaryInput = await addContextPort(page,base,api,temporary.id,'in');
  const goal = afterEdgeRemoval.nodes.find(item => item.type === 'goal');
  await canvasPort(page,goal.id,'out',goal.outputs[0]).click();
  await canvasPort(page,temporary.id,'in',temporaryInput).click();
  const output = canvasPort(page,temporary.id,'out',temporary.outputs[0]);
  for (const [target, inputId] of Object.entries(spareInputs)) {
    await output.click();
    await canvasPort(page,target,'in',inputId).click();
  }
  await waitSaved(page);
  assert.equal((await json(base,api)).edges.filter(item => item.from === temporary.id || item.to === temporary.id).length,3);

  const temporaryCard = node(page,temporary.id).locator('.canvas-node-title');
  await temporaryCard.click({button:'right'});
  await menu.waitFor({state:'visible'});
  assert.match(await remove.ariaSnapshot(),/(?:button|menuitem) "删除节点"/);
  await viewport.click({position:{x:15,y:20}});
  await menu.waitFor({state:'hidden'});
  assert.ok((await json(base,api)).nodes.some(item => item.id === temporary.id));

  await temporaryCard.click({button:'right'});
  await menu.waitFor({state:'visible'});
  await remove.click();
  await menu.waitFor({state:'hidden'});
  await waitSaved(page);
  const afterNodeRemoval = await json(base,api);
  assert.deepEqual(afterNodeRemoval.nodes,afterEdgeRemoval.nodes);
  assert.deepEqual(afterNodeRemoval.edges,afterEdgeRemoval.edges);
  return { edgeId:edge.id, nodeId:temporary.id };
}

async function verifyWheelZoom(page, viewport) {
  const bounds = await viewport.boundingBox();
  const pointer = { x:bounds.x + bounds.width * 0.56, y:bounds.y + bounds.height * 0.19 };
  const scale = page.locator('.canvas-scale');
  const initial = Number.parseInt(await scale.textContent(),10);
  const pointInWorld = () => viewport.evaluate((element, client) => {
    const view = element.getBoundingClientRect();
    const transform = getComputedStyle(element.querySelector('.canvas-scene')).transform;
    const point = new DOMPoint(client.x - view.left,client.y - view.top)
      .matrixTransform(new DOMMatrixReadOnly(transform).inverse());
    return {x:point.x,y:point.y};
  },pointer);
  const before = await pointInWorld();
  await page.mouse.move(pointer.x,pointer.y);
  await page.mouse.wheel(0,-120);
  await page.waitForFunction(zoom => Number.parseInt(document.querySelector('.canvas-scale').textContent,10) > zoom,initial);
  const enlarged = Number.parseInt(await scale.textContent(),10);
  const after = await pointInWorld();
  assert.ok(Math.hypot(after.x - before.x,after.y - before.y) < 1,'滚轮缩放应固定鼠标指向的画布坐标');
  await page.mouse.wheel(0,120);
  await page.waitForFunction(zoom => Number.parseInt(document.querySelector('.canvas-scale').textContent,10) < zoom,enlarged);

  const restored = await scale.textContent();
  const topBar = await page.locator('.brandbar').boundingBox();
  await page.mouse.move(topBar.x + 25,topBar.y + 15);
  await page.mouse.wheel(0,-120);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await scale.textContent(),restored);
}

async function verifyPromptChain(page, base) {
  const nodes = [
    {id:'chain-codex',type:'session',provider:'codex',title:'Codex',text:'给出任务初稿',x:45,y:180},
    {id:'chain-prompt',type:'prompt',title:'转交说明',text:'讨论目标后给下游补充要求。',x:365,y:180},
    {id:'chain-antigravity',type:'session',provider:'antigravity',title:'反重力',text:'接收补充要求',x:685,y:180},
  ];
  const project = await json(base,'/api/projects','POST',{name:'隔离提示词链路',goal:'验证提示词可作中间节点',nodes},201);
  const api = '/api/projects/' + project.id;
  const [source,prompt,target] = project.nodes;
  assert.deepEqual(prompt.inputs,[]);
  await page.reload();
  await page.locator('#project-select').selectOption(project.id);
  await node(page,prompt.id).waitFor();
  const promptInput = await addContextPort(page,base,api,prompt.id,'in');
  await dragPort(page,canvasPort(page,source.id,'out',source.outputs[0]),canvasPort(page,prompt.id,'in',promptInput));
  await dragPort(page,canvasPort(page,prompt.id,'out',prompt.outputs[0]),canvasPort(page,target.id,'in',target.inputs[0]));
  await waitSaved(page);
  const { edges } = await json(base,api);
  assert.deepEqual(edges.map(edge => [edge.from,edge.fromPort,edge.to,edge.toPort]),[
    [source.id,source.outputs[0],prompt.id,promptInput],
    [prompt.id,prompt.outputs[0],target.id,target.inputs[0]],
  ]);
  return { id:project.id, api, edges, promptId:prompt.id, promptInput };
}

async function verifySaveDuringProjectSwitch(page, base, source, target, originalRole) {
  const picker = page.locator('#project-select');
  const agent = node(page,'codex');
  const status = page.locator('#save-status');
  const toast = page.locator('#toast');
  const retry = page.getByRole('button',{name:'重试保存',exact:true});
  const editor = page.locator('dialog.canvas-dialog:not(.canvas-branch-dialog)');
  const role = editor.locator('textarea');
  const sourcePath = '/api/projects/' + source;
  const destination = base + '/api/projects/' + target;
  const writeFailure = '隔离测试：画布暂未保存。';
  const switchFailure = '当前画布保存失败。请重试保存后再切换项目。';
  let failWrite = false;
  const saveInterceptor = async route => {
    if (route.request().method() !== 'PUT' || !failWrite) return route.continue();
    failWrite = false;
    await route.fulfill({status:503,json:{error:writeFailure}});
  };
  await page.route(base + sourcePath,saveInterceptor);
  async function edit(text) {
    await agent.getByRole('button',{name:'编辑分工 Codex'}).click();
    await role.fill(text);
    await editor.getByRole('button',{name:'保存',exact:true}).click();
  }
  async function confirmKept(text) {
    await toast.getByText(switchFailure,{exact:true}).waitFor();
    assert.equal(await picker.inputValue(),source);
    assert.equal(await agent.evaluate(element => element.classList.contains('is-selected')),true);
    assert.equal(await status.textContent(),'保存失败');
    await agent.getByRole('button',{name:'编辑分工 Codex'}).click();
    assert.equal(await role.inputValue(),text);
    await page.keyboard.press('Escape');
  }
  async function retryAndVerify(text) {
    await retry.click();
    await waitSaved(page);
    assert.equal(await retry.isVisible(),false);
    assert.equal((await json(base,sourcePath)).nodes.find(item => item.id === 'codex').text,text);
  }
  try {
    const first = '保存失败但仍在画布上的分工';
    failWrite = true;
    await edit(first);
    await status.getByText('保存失败',{exact:true}).waitFor();
    await picker.selectOption(target);
    await confirmKept(first);
    await page.locator('#new-project').click();
    assert.equal(await page.locator('#modal').isVisible(),false);
    await retryAndVerify(first);
    await picker.selectOption(target);
    await agent.waitFor({state:'detached'});
    await picker.selectOption(source);
    await agent.waitFor();

    const during = '切换请求期间新增的分工';
    const delayed = Promise.withResolvers();
    const released = Promise.withResolvers();
    await page.route(destination,async route => {
      delayed.resolve();
      await released.promise;
      await route.continue();
    },{times:1});
    try {
      await picker.selectOption(target);
      await delayed.promise;
      failWrite = true;
      await edit(during);
      await toast.getByText(writeFailure,{exact:true}).waitFor();
    } finally {
      released.resolve();
    }
    await confirmKept(during);
    await retryAndVerify(during);

    const late = Promise.withResolvers();
    const finish = Promise.withResolvers();
    await page.route(destination,async route => {
      late.resolve();
      await finish.promise;
      await route.continue();
    },{times:1});
    try {
      await picker.selectOption(target);
      await late.promise;
      await picker.selectOption(source);
      const returned = page.waitForResponse(response => response.url() === destination);
      finish.resolve();
      await returned;
    } finally {
      finish.resolve();
    }
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await picker.inputValue(),source);
    assert.equal(await agent.isVisible(),true);
    await edit(originalRole);
    await waitSaved(page);
  } finally {
    await page.unroute(base + sourcePath,saveInterceptor);
  }
}

async function verifyLocalFileRequestOrder(page, base, api, folder) {
  const firstName = '慢读 A.md';
  const secondName = '当前 B.md';
  const delayedFolder = '慢读子目录';
  const firstText = 'A 的磁盘原文';
  const secondText = 'B 的磁盘原文';
  const draft = '只属于 B 的草稿';
  const directoryDraft = '目录读取迟到前留在 B 的草稿';
  const firstPath = path.join(folder,firstName);
  const secondPath = path.join(folder,secondName);
  await Promise.all([
    fs.writeFile(firstPath,firstText),
    fs.writeFile(secondPath,secondText),
    fs.mkdir(path.join(folder,delayedFolder)),
  ]);

  const localRoot = base + api + '/files/local/';
  const address = (kind, name = '') => localRoot + kind + '?path=' + encodeURIComponent(name);
  const modal = page.locator('#modal');
  const editor = modal.getByLabel('内容',{exact:true});
  const file = name => modal.getByRole('button',{name,exact:true});
  const title = name => modal.getByRole('heading',{name,exact:true});

  async function hold(url) {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route(url,async request => {
      started.resolve();
      await release.promise;
      await request.continue();
    },{times:1});
    return {
      started:started.promise,
      release:release.resolve,
      async finish() {
        const arrived = page.waitForResponse(response => response.url() === url);
        release.resolve();
        await (await arrived).finished();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      },
    };
  }

  await page.locator('#local-btn').click();
  await title('本地项目文件').waitFor();
  const first = await hold(address('read',firstName));
  try {
    await file(firstName).click();
    await first.started;
    await file(secondName).click();
    await title(secondName).waitFor();
    await editor.fill(draft);
    await first.finish();
    assert.equal(await title(secondName).isVisible(),true);
    assert.equal(await editor.inputValue(),draft);
    await modal.getByRole('button',{name:'保存',exact:true}).click();
    await page.getByText('已保存 ' + secondName,{exact:true}).waitFor();
    assert.equal(await fs.readFile(firstPath,'utf8'),firstText);
    assert.equal(await fs.readFile(secondPath,'utf8'),draft);
  } finally {
    first.release();
  }

  await modal.getByRole('button',{name:'返回文件',exact:true}).click();
  const listing = await hold(address('list',delayedFolder));
  try {
    await file(delayedFolder).click();
    await listing.started;
    await file(secondName).click();
    await title(secondName).waitFor();
    await editor.fill(directoryDraft);
    assert.equal(await editor.inputValue(),directoryDraft);
    await listing.finish();
    assert.equal(await title(secondName).isVisible(),true);
    assert.equal(await editor.inputValue(),directoryDraft);
    const wroteDirectoryDraft = page.waitForResponse(response => response.url() === localRoot + 'write'
      && response.request().method() === 'PUT' && response.request().postDataJSON()?.text === directoryDraft);
    await modal.getByRole('button',{name:'保存',exact:true}).click();
    assert.equal((await wroteDirectoryDraft).ok(),true);
    await page.getByText('已保存 ' + secondName,{exact:true}).waitFor();
    assert.equal(await fs.readFile(secondPath,'utf8'),directoryDraft);
  } finally {
    listing.release();
  }

  await modal.getByRole('button',{name:'返回文件',exact:true}).click();
  const closing = await hold(address('read',firstName));
  try {
    await file(firstName).click();
    await closing.started;
    await page.keyboard.press('Escape');
    await modal.waitFor({state:'hidden'});
    await closing.finish();
    assert.equal(await modal.isVisible(),false);
  } finally {
    closing.release();
  }

  const rootList = await hold(address('list'));
  try {
    await page.locator('#local-btn').click();
    await rootList.started;
    await modal.getByText('正在读取文件列表…',{exact:true}).waitFor();
    await page.locator('#close-modal').click();
    await rootList.finish();
    assert.equal(await modal.isVisible(),false);
  } finally {
    rootList.release();
  }
}

async function createBlankProject(page, base, name) {
  const modal = page.locator('#modal');
  await page.locator('#new-project').click();
  await modal.getByLabel('项目名称').fill(name);
  assert.equal(await modal.getByLabel('包含演示节点和连线').count(),0);
  const created = page.waitForResponse(response => response.url() === base + '/api/projects'
    && response.request().method() === 'POST');
  await modal.getByRole('button',{name:'新建',exact:true}).click();
  const response = await created;
  assert.equal(response.status(),201);
  assert.equal(response.request().postDataJSON().template,undefined);
  const project = await response.json();
  assert.equal(project.mode,'real');
  assert.deepEqual(project.nodes,[]);
  assert.deepEqual(project.edges,[]);
  await modal.waitFor({state:'hidden'});
  await page.waitForFunction(id => document.querySelector('#project-select').value === id,project.id);
  return project;
}

async function createWorkflowProject(page, base, name = '隔离界面设计项目') {
  const { scriptedCanvas } = await import('./fixtures/scripted-workflow.mjs');
  const seed = scriptedCanvas();
  const project = await createBlankProject(page,base,name);
  const prepared = await json(base,'/api/projects/' + project.id,'PUT',{...project,...seed,workflowPrompt:seed.goal,name});
  await page.reload();
  await page.locator('#project-select').selectOption(project.id);
  await node(page,'codex').waitFor();
  return prepared;
}

async function verifyWorkspaceWithoutProjects(page, base) {
  await page.locator('#workspace-empty').getByText('还没有项目',{exact:true}).waitFor();
  assert.deepEqual(await json(base,'/api/projects'),[]);
  assert.equal(await page.locator('#project-select').isDisabled(),true);
  assert.equal(await page.locator('#project-select').inputValue(),'');
  assert.equal(await page.locator('#canvas-host [data-node-id]').count(),0);
  assert.equal(await page.locator('#session-list [data-session]').count(),0);
  assert.equal(await page.locator('#start-btn').isDisabled(),true);
  assert.equal(await page.locator('#new-project').isEnabled(),true);
}

async function verifyProjectRenameAndFolder(page, base, fixture, project) {
  const api = '/api/projects/' + project.id;
  const modal = page.locator('#modal');
  const name = '重命名后的隔离项目';
  await page.locator('#rename-project').click();
  await modal.getByRole('heading',{name:'重命名项目',exact:true}).waitFor();
  const nameField = modal.getByLabel('项目名称');
  assert.equal(await nameField.inputValue(),project.name);
  await nameField.fill(name);
  const renameRequest = page.waitForResponse(response => response.url() === base + api
    && response.request().method() === 'PUT');
  await modal.locator('button[type=submit]').click();
  const renamed = await renameRequest;
  assert.equal((await renamed.json()).name,name);
  await modal.waitFor({state:'hidden'});
  await page.waitForFunction(expected => document.querySelector('#project-select').selectedOptions[0]?.text === expected,name);
  assert.equal(await page.locator('#project-select').inputValue(),project.id);
  assert.equal(await page.locator('#canvas-project-name').textContent(),name);

  const folder = path.join(fixture,'验收项目文件夹');
  await fs.mkdir(folder);
  const original = path.join(folder,'目录保护见证.txt');
  await fs.writeFile(original,'保留项目目录中的原文件','utf8');
  const bindRequest = page.waitForResponse(response => response.url() === base + api + '/files/local/bind'
    && response.request().method() === 'POST');
  await page.getByRole('button',{name:'添加项目文件夹',exact:true}).click();
  const bound = await bindRequest;
  assert.deepEqual(bound.request().postDataJSON(),{pick:true});
  assert.equal((await bound.json()).directory,folder);
  await page.getByRole('button',{name:'更换项目文件夹',exact:true}).waitFor();
  assert.equal(await page.locator('#local-label').textContent(),path.basename(folder));
  await page.reload();
  await page.waitForFunction(expected => document.querySelector('#project-select').selectedOptions[0]?.text === expected,name);
  assert.equal((await json(base,api)).directory,folder);
  await page.getByRole('button',{name:'更换项目文件夹',exact:true}).waitFor();
  assert.equal(await page.locator('#local-label').textContent(),path.basename(folder));

  await page.locator('#delete-project').click();
  const deleteRequest = page.waitForResponse(response => response.url() === base + api
    && response.request().method() === 'DELETE');
  await modal.locator('[data-project-delete]').click();
  const deleted = await (await deleteRequest).json();
  assert.deepEqual(deleted.projects,[]);
  assert.equal(deleted.selectedProjectId,null);
  await modal.waitFor({state:'hidden'});
  await verifyWorkspaceWithoutProjects(page,base);
  await page.reload();
  await verifyWorkspaceWithoutProjects(page,base);
  assert.equal(await fs.readFile(original,'utf8'),'保留项目目录中的原文件');
}

async function verifyEmptyStart(page, base, fixture) {
  await page.goto(base);
  await verifyWorkspaceWithoutProjects(page,base);
  const project = await createBlankProject(page,base,'隔离空白工作区验收');
  await waitSaved(page);
  assert.equal(await page.locator('#project-select').inputValue(),project.id);
  assert.equal(await page.locator('#canvas-host [data-node-id]').count(),0);
  assert.equal(await page.locator('#session-list [data-session]').count(),0);
  assert.equal(await page.locator('#start-btn').isDisabled(),true);
  assert.equal(await page.getByText('本机演示',{exact:true}).count(),0);
  assert.equal(await page.getByText('添加节点',{exact:true}).count(),0);
  assert.equal(await page.locator('.left-panel [data-palette]').count(),0);
  assert.deepEqual(await page.locator('#canvas-host [data-add]').allTextContents(),['设置项目目标','新增提示词']);
  await page.getByRole('button',{name:'设置项目目标',exact:true}).click();
  assert.equal(await page.locator('#goal-input').evaluate(control => document.activeElement === control),true);
  assert.equal(await page.locator('#goal-input-title').textContent(),'输入');
  assert.equal(await page.locator('#workflow-input-panel').isVisible(),true);
  const mode = await page.locator('.left-panel #workflow-mode').boundingBox();
  const picker = await page.locator('.left-panel #project-select').boundingBox();
  const canvas = await page.locator('#canvas-host').boundingBox();
  const progress = await page.locator('#activity-rail').boundingBox();
  assert.ok(mode && picker && canvas && progress);
  assert.ok(mode.y < picker.y && picker.x < canvas.x && canvas.x < progress.x);
  await verifyBoundaryPorts(page,[
    {id:'prompt',label:'输入',input:true,edge:'left'},
    {id:'output',label:'输出',input:false,edge:'right'},
  ]);
  await page.locator('[data-boundary=prompt]').dblclick();
  assert.equal(await page.locator('#goal-input').evaluate(control => document.activeElement === control),true);
  assert.equal(await page.locator('#finished-output').inputValue(),'');
  assert.equal(await page.locator('#copy-output').isDisabled(),true);
  await page.locator('#activity-rail').getByText('尚未开始',{exact:true}).waitFor();
  assert.equal(await page.locator('#monitor, #origin-select, #history-select').count(),0);
  await verifyProjectRenameAndFolder(page,base,fixture,project);
}

async function verifyProjectDeletion(page, base) {
  await page.locator('#new-project').click();
  const modal = page.locator('#modal');
  await modal.getByLabel('项目名称').fill('隔离删除验收项目');
  await modal.getByRole('button',{name:'新建',exact:true}).click();
  await modal.waitFor({state:'hidden'});
  const picker = page.locator('#project-select');
  await page.waitForFunction(() => document.querySelector('#project-select').selectedOptions[0]?.text === '隔离删除验收项目');
  const disposable = await picker.inputValue();
  const remove = page.locator('#delete-project');
  await remove.click();
  await modal.getByRole('button',{name:'取消',exact:true}).click();
  assert.ok((await json(base,'/api/projects')).some(item => item.id === disposable));
  await remove.click();
  const deletion = page.waitForResponse(response => response.url() === base + '/api/projects/' + disposable
    && response.request().method() === 'DELETE');
  await modal.locator('[data-project-delete]').click();
  assert.equal((await deletion).status(),200);
  await modal.waitFor({state:'hidden'});
  await page.waitForFunction(id => !Array.from(document.querySelector('#project-select').options).some(option => option.value === id),disposable);
  assert.ok(!(await json(base,'/api/projects')).some(item => item.id === disposable));
}

async function windowTest(page, base, fixture) {
  await verifyEmptyStart(page,base,fixture);
  const initial = await createWorkflowProject(page,base);
  const goal = '隔离验收目标\n交付首次使用场景的布局草案';
  await page.locator('#goal-input').fill(goal);
  await page.locator('#save-goal').click();
  await waitSaved(page);
  assert.equal((await json(base,'/api/projects/' + initial.id)).workflowPrompt,goal);
  const api = '/api/projects/' + initial.id;
  const codexEdges = initial.edges.filter(edge => edge.to === 'codex');
  assert.equal(codexEdges.length,2);
  assert.equal(new Set(codexEdges.map(edge => edge.toPort)).size,2);
  assert.ok(codexEdges.every(edge => initial.nodes.find(item => item.id === 'codex').inputs.includes(edge.toPort)));
  const goalMenu = page.locator('.canvas-context-menu');
  await node(page,'goal').locator('.canvas-node-title').click({button:'right'});
  await goalMenu.waitFor({state:'visible'});
  assert.equal(await goalMenu.locator('[data-action="context-add-input"]').isVisible(),false);
  await page.keyboard.press('Escape');
  await goalMenu.waitFor({state:'hidden'});
  const agent = node(page,'codex');
  await agent.getByRole('button',{name:'编辑分工 Codex'}).click();
  const editor = page.locator('dialog.canvas-dialog:not(.canvas-branch-dialog)');
  await editor.locator('textarea').fill('隔离验收：协调任务、回答追问并汇总。');
  await editor.getByRole('button',{name:'保存'}).click();
  await waitSaved(page);

  const label = agent.locator('header').first();
  const rect = await (await label.count() ? label : agent).boundingBox();
  const px = rect.x + 60;
  const py = rect.y + 21;
  await page.mouse.move(px,py);
  await page.mouse.down();
  await page.mouse.move(px + 23,py - 40,{steps:7});
  await page.mouse.up();
  await waitSaved(page);
  const moved = (await json(base,api)).nodes.find(item => item.id === 'codex');
  assert.notDeepEqual([moved.x,moved.y],[349,172]);

  const viewport = page.locator('.canvas-viewport');
  await addPrompt(page);
  await waitSaved(page);
  const afterDrop = await json(base,api);
  const added = afterDrop.nodes.find(item => !initial.nodes.some(old => old.id === item.id));
  assert.equal(added?.type,'prompt');
  await dragNodeTo(page,node(page,added.id).locator('.canvas-node-top'),viewport,515,460);
  await waitSaved(page);
  const spareInputs = {
    codex:await addContextPort(page,base,api,'codex','in'),
    antigravity:await addContextPort(page,base,api,'antigravity','in'),
  };
  const extraOutput = await addContextPort(page,base,api,added.id,'out');
  const from = canvasPort(page,added.id,'out',extraOutput);
  const occupiedPort = initial.edges.find(edge => edge.to === 'antigravity').toPort;
  await from.click();
  await canvasPort(page,'antigravity','in',occupiedPort).click();
  await page.locator('#toast').getByText('此输入口已连接，请先删除原连线。',{exact:true}).waitFor();
  assert.deepEqual((await json(base,api)).edges,initial.edges);
  await dragPort(page,from,canvasPort(page,'antigravity','in',spareInputs.antigravity));
  await waitSaved(page);
  const connected = await json(base,api);
  const newEdge = connected.edges.find(item => item.from === added.id && item.to === 'antigravity');
  assert.equal(newEdge?.fromPort,extraOutput);
  assert.equal(newEdge?.toPort,spareInputs.antigravity);
  const removed = await verifyContextRemoval(page,base,api,viewport,connected,added,spareInputs);
  await verifyWheelZoom(page,viewport);

  const initialFolder = path.join(fixture,'外部测试文件');
  await fs.mkdir(initialFolder);
  const testPath = path.join(initialFolder,'样例.md');
  await fs.writeFile(testPath,'初始值');
  await page.locator('#local-btn').click();
  await page.locator('#modal input[name=directory]').fill(initialFolder);
  await page.locator('#modal button[type=submit]').click();
  await page.getByRole('button',{name:'样例.md'}).click();
  await page.locator('#modal textarea').fill('应用写回原文件');
  await page.locator('#modal button[type=submit]').click();
  await page.getByText('已保存 样例.md',{exact:true}).waitFor();
  assert.equal(await fs.readFile(testPath,'utf8'),'应用写回原文件');
  await fs.writeFile(testPath,'外部版本');
  await page.locator('#modal textarea').fill('草稿');
  await page.locator('#modal button[type=submit]').click();
  await page.locator('#toast').getByText('磁盘上的版本已变化。请保留本次草稿，重新打开文件核对。',{exact:true}).waitFor();
  assert.equal(await fs.readFile(testPath,'utf8'),'外部版本');
  await page.locator('#close-modal').click();
  await verifyLocalFileRequestOrder(page,base,api,initialFolder);
  await page.locator('#drive-btn').click();
  assert.equal(await page.getByRole('button',{name:'打开演示文件夹'}).count(),0);
  await page.locator('#close-modal').click();

  const boundary = await verifySingleBoundaryWiring(page,base,api,spareInputs.codex);
  const complete = await verifyActivity(page,base,api,initial,goal);
  assert.equal(complete.summary,null);

  await page.locator('#new-project').click();
  await page.locator('#modal input[name=name]').fill('隔离空白项目');
  await page.locator('#modal button[type=submit]').click();
  await page.waitForFunction(() => document.querySelector('#project-select').selectedOptions[0]?.text === '隔离空白项目');
  const blankId = await page.locator('#project-select').inputValue();
  await page.locator('#project-select').selectOption(initial.id);
  await node(page,'codex').waitFor();
  await verifySaveDuringProjectSwitch(page,base,initial.id,blankId,moved.text);
  await page.locator('#collapse-left').click();
  await page.locator('#collapse-right').click();
  assert.match(await page.locator('#layout').getAttribute('class'),/left-closed right-closed/);
  await page.locator('#collapse-left').click();
  await page.locator('#collapse-right').click();
  const promptChain = await verifyPromptChain(page,base);
  await verifyProjectDeletion(page,base);
  await verifyGoalWorkflow(page,base);
  await verifyWaitingForWorkflowInput(page,base);
  await verifyConcurrentCanvasActivity(page,base);
  return {api,initial,moved,complete,added,removed,spareInputs,extraOutput,promptChain,boundary};
}

async function submitGuidance(page, base, path, text, targetId, defaultLabel) {
  const composer = page.locator('#goal-input');
  const target = page.locator('#guidance-target');
  const button = page.getByRole('button',{name:'发送引导',exact:true});
  await target.locator('option:checked').filter({hasText:defaultLabel}).waitFor({state:'attached'});
  assert.equal(await target.inputValue(),'');
  assert.equal(await page.locator('#goal-input-title').textContent(),'实时引导');
  const submission = page.waitForResponse(response => response.request().method() === 'POST'
    && response.url().startsWith(base + path + '/runs/') && response.url().endsWith('/guidance'));
  await composer.fill(text);
  await button.click();
  const response = await submission;
  assert.equal(response.status(),202);
  const accepted = await response.json();
  const guidance = accepted.guidance.find(item => item.text === text);
  assert.equal(accepted.status,'running');
  assert.equal(accepted.guidanceDefaultTargetId,targetId);
  assert.equal(guidance?.to.id,targetId);
  await page.waitForFunction(() => document.querySelector('#goal-input').value === '');
  return guidance;
}

async function verifyGuidanceDelivery(page, run, accepted) {
  const guidance = run.guidance.find(item => item.id === accepted.id);
  assert.equal(guidance?.status,'applied');
  const task = run.tasks.find(item => item.id === guidance.taskId);
  assert.equal(task?.guidanceId,guidance.id);
  assert.equal(task?.kind,'guidance');
  assert.equal(task?.to.id,accepted.to.id);
  assert.ok(task?.prompt.includes(accepted.text));
  assert.ok(task?.repliedAt && Date.parse(task.repliedAt) <= Date.parse(run.endedAt));
  const rail = page.locator('#activity-rail');
  await rail.getByRole('button',{name:'引导',exact:true}).click();
  const record = rail.locator('[data-activity-guide="' + guidance.id + '"]');
  await record.getByText('已回传',{exact:true}).waitFor();
  await record.click();
  assert.equal(await rail.getByLabel('完整实际提示词',{exact:true}).textContent(),task.prompt);
  assert.equal(await rail.getByLabel('会话回传',{exact:true}).textContent(),task.reply);
  await rail.getByRole('button',{name:'交接',exact:true}).click();
}

async function verifyActivity(page, base, api, initial, inputText) {
  const rail = page.locator('#activity-rail');
  const activeCards = rail.locator('[data-activity-live] [data-activity-session]');
  const detail = rail.locator('[data-activity-detail]');
  const actual = detail.getByLabel('完整实际提示词',{exact:true});
  const generated = detail.getByLabel('生成的下游提示词',{exact:true});
  const summary = page.locator('#finished-output');
  const copyOutput = page.locator('#copy-output');
  const handoff = task => rail.locator('[data-activity-task="' + task.id + '"]');
  const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const latestURL = base + api + '/runs/latest';

  assert.equal(await node(page,'codex').evaluate(card => card.classList.contains('is-origin')),true);
  assert.equal(await node(page,'antigravity').evaluate(card => card.classList.contains('is-origin')),false);
  await page.locator('#start-btn').click();
  await actual.waitFor();
  assert.equal(await actual.textContent(),inputText);
  await page.locator('.canvas-boundary-link.boundary-link-input.is-transferring').waitFor({state:'attached'});
  await page.locator('.canvas-boundary-links .canvas-transfer-dot:not([visibility="hidden"])').waitFor({state:'visible'});
  await node(page,'codex').locator('.canvas-node-badge').getByText('处理中',{exact:true}).waitFor();
  assert.equal(await node(page,'codex').evaluate(card => card.classList.contains('is-working')),true);
  assert.equal(await activeCards.count(),1);
  assert.equal(await summary.inputValue(),'');
  assert.equal(await copyOutput.isDisabled(),true);
  await page.locator('#pause-btn').click();
  await waitState(page,'paused');
  const duringPause = await json(base,api + '/runs/latest');
  await new Promise(resolve => setTimeout(resolve,1600));
  assert.equal((await json(base,api + '/runs/latest')).tasks.length,duringPause.tasks.length);
  await page.locator('#pause-btn').click();
  await verifyTransferAnimation(page);
  const guidance = await submitGuidance(page,base,api,'运行中补充引导。\n保留表格操作的键盘入口。','antigravity',/默认 · 当前会话 · 反重力/u);
  await waitState(page,'completed');
  const complete = await json(base,api + '/runs/latest');
  assert.equal(complete.mode,'real');
  assert.equal(complete.originId,'codex');
  const originalTasks = complete.tasks.filter(task => task.kind !== 'guidance');
  assert.deepEqual(originalTasks.map(task => task.kind),['brief','prompt','compose','dispatch','question','answer','return','summary']);
  assert.equal(originalTasks[0].prompt,inputText);
  assert.equal(originalTasks[1].prompt,initial.nodes.find(item => item.type === 'prompt').text);
  const finalHandoff = complete.tasks.find(task => task.kind === 'summary');
  assert.equal(finalHandoff.to.id,'antigravity');
  assert.match(finalHandoff.reply,/方案 A/);
  assert.equal(complete.workflowMode,'single');
  assert.equal(complete.summary,null);
  assert.equal(await page.locator('#workflow-output-panel').isVisible(),false);
  assert.equal(await activeCards.count(),0);
  assert.equal(await page.locator('.canvas-node.is-working, .canvas-transfer-dot').count(),0);
  assert.equal(await rail.getByRole('button',{name:'历史运行',exact:true}).isVisible(),false);
  await page.locator('#collapse-right').click();
  await page.locator('[data-boundary=output]').click();
  assert.equal(await rail.isVisible(),true);
  await detail.getByLabel('会话回传',{exact:true}).waitFor();
  assert.equal(await detail.getByLabel('会话回传',{exact:true}).textContent(),finalHandoff.reply);

  const compose = complete.tasks.find(task => task.kind === 'compose');
  const downstream = complete.tasks.find(task => task.kind === 'dispatch');
  assert.equal(compose.to.id,'codex');
  assert.equal(downstream.to.id,'antigravity');
  assert.notEqual(compose.prompt,compose.reply);
  assert.equal(downstream.prompt,compose.reply);
  await rail.getByRole('button',{name:'交接',exact:true}).click();
  await handoff(compose).click();
  assert.equal(await actual.textContent(),compose.prompt);
  assert.equal(await generated.textContent(),compose.reply);
  await handoff(downstream).click();
  assert.equal(await actual.textContent(),compose.reply);
  assert.equal(await generated.count(),0);

  const question = complete.tasks.find(task => task.kind === 'question');
  await handoff(question).click();
  assert.equal(await actual.textContent(),question.prompt);
  await page.context().grantPermissions(['clipboard-read','clipboard-write']);
  await detail.getByRole('button',{name:'复制完整实际提示词'}).click();
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(clipboard.replace(/\r\n/g,'\n'),question.prompt);

  await page.locator('#collapse-right').click();
  await node(page,'codex').locator('.canvas-node-title').click();
  assert.equal(await rail.isVisible(),true);
  assert.equal(await rail.getByRole('button',{name:'会话',exact:true}).getAttribute('aria-pressed'),'true');
  const latestCodex = complete.tasks.findLast(task => task.to.id === 'codex');
  assert.ok(latestCodex.round > question.round);
  assert.equal(await actual.textContent(),latestCodex.prompt);
  await rail.locator('[data-activity-history] [data-activity-session="antigravity"]').click();
  const latestAntigravity = complete.tasks.findLast(task => task.to.id === 'antigravity');
  assert.equal(await actual.textContent(),latestAntigravity.prompt);
  await verifyGuidanceDelivery(page,complete,guidance);

  await page.locator('#start-btn').click();
  await waitState(page,'running');
  await actual.waitFor();
  await page.locator('#stop-btn').click();
  await waitState(page,'stopped');
  const stopped = await json(base,api + '/runs/latest');
  await new Promise(resolve => setTimeout(resolve,1500));
  assert.equal((await json(base,api + '/runs/latest')).tasks.length,stopped.tasks.length);
  assert.equal(stopped.originId,'codex');
  const archiver = rail.getByRole('button',{name:'历史运行',exact:true});
  await archiver.click();
  const history = rail.locator('[data-activity-run="' + complete.id + '"]');
  const historyURL = base + api + '/runs/' + complete.id;
  const delayed = Promise.withResolvers();
  const released = Promise.withResolvers();
  await page.route(historyURL, async intercepted => {
    delayed.resolve();
    await released.promise;
    await intercepted.continue();
  }, {times:1});
  try {
    assert.equal(await rail.locator('[data-activity-run="' + stopped.id + '"]').count(),0);
    await history.click();
    await delayed.promise;
    await page.waitForResponse(response => response.url() === latestURL);
    await paint();
    await detail.getByText('正在读取所选运行…',{exact:true}).waitFor();
    assert.equal(await actual.count(),0);

    await rail.getByRole('button',{name:'回到当前',exact:true}).click();
    const oldResponse = page.waitForResponse(response => response.url() === historyURL);
    released.resolve();
    await oldResponse;
    await paint();
    assert.equal(await summary.inputValue(),'');
    assert.equal(await rail.getByRole('button',{name:'回到当前',exact:true}).count(),0);
    await rail.getByText('已停止',{exact:true}).first().waitFor();
  } finally {
    released.resolve();
  }
  await archiver.click();
  await history.click();
  await rail.getByRole('button',{name:'回到当前',exact:true}).waitFor();
  await rail.getByRole('button',{name:'交接',exact:true}).click();
  await handoff(finalHandoff).click();
  assert.equal(await detail.getByLabel('会话回传',{exact:true}).textContent(),finalHandoff.reply);
  assert.equal(await page.locator('#canvas-host .is-working, #canvas-host .canvas-transfer-dot').count(),0);
  await node(page,'codex').locator('.canvas-node-title').click();
  assert.equal(await summary.inputValue(),'');
  assert.equal(await actual.textContent(),stopped.tasks[0].prompt);
  return complete;
}

async function verifyWaitingForWorkflowInput(page, base) {
  const project = await createBlankProject(page,base,'隔离等待输入验收');
  const api = '/api/projects/' + project.id;
  const runs = api + '/runs';
  const first = {id:'wait-first',type:'session',title:'首个会话',provider:'codex',x:130,y:210};
  const next = {id:'wait-next',type:'session',title:'下一个会话',provider:'antigravity',x:510,y:210};
  await json(base,api,'PUT',{
    ...project, workflowPrompt:'', nodes:[first,next], edges:[{id:'wait-edge',from:first.id,to:next.id}],
    workflowConnections:{single:{input:{nodeId:first.id,portId:'in'},output:{nodeId:next.id,portId:'out'}},goal:{}},
  });
  await page.reload();
  await page.locator('#project-select').selectOption(project.id);
  await node(page,first.id).waitFor();

  const input = page.locator('#goal-input');
  const mode = page.locator('#wait-for-input');
  const send = () => page.getByRole('button',{name:'发送输入',exact:true});
  const post = url => page.waitForResponse(response => response.request().method() === 'POST' && response.url() === base + url);
  async function beginWaiting() {
    const result = post(runs);
    await page.locator('#start-btn').click();
    const response = await result;
    assert.equal(response.status(),201);
    const started = await response.json();
    assert.equal(started.awaitingInput,true);
    assert.deepEqual(started.tasks,[]);
    await page.locator('#run-state').filter({hasText:'等待输入'}).waitFor();
    await page.locator('#goal-input-title').filter({hasText:'等待输入'}).waitFor();
    await page.locator('#activity-rail').getByText('等待输入',{exact:true}).waitFor();
    await send().waitFor();
    await page.waitForFunction(() => document.activeElement === document.querySelector('#goal-input'));
    assert.equal(await page.locator('#guidance-target').isVisible(),false);
    assert.equal(await page.locator('#canvas-host .is-working, #canvas-host .canvas-transfer-dot').count(),0);
    assert.deepEqual((await json(base,runs + '/latest')).tasks,[]);
    return started;
  }

  assert.equal(await input.inputValue(),'');
  const waiting = await beginWaiting();
  assert.equal(await send().isDisabled(),true);
  await page.locator('#pause-btn').click();
  await waitState(page,'paused');
  const text = '7\n保留第二行原文。';
  await input.fill(text);
  const submitted = post(runs + '/' + waiting.id + '/input');
  await send().click();
  const response = await submitted;
  assert.equal(response.status(),202);
  const accepted = await response.json();
  assert.equal(accepted.initialInput?.text,text);
  assert.equal(accepted.initialInput?.id,response.request().postDataJSON().requestId);
  assert.equal(accepted.status,'paused');
  assert.deepEqual(accepted.tasks,[]);
  assert.deepEqual((await json(base,runs + '/latest')).tasks,[]);
  await page.locator('#guidance-status').getByText('已收到输入，继续后派发。',{exact:true}).waitFor();

  await page.locator('#pause-btn').click();
  await waitState(page,'completed');
  const completed = await json(base,runs + '/' + waiting.id);
  const [initialTask] = completed.tasks;
  assert.equal(initialTask.kind,'brief');
  assert.equal(initialTask.to.id,first.id);
  assert.equal(initialTask.prompt,text);
  const derived = completed.tasks.find(task => task.kind === 'compose');
  const forwarded = completed.tasks.find(task => task.kind === 'dispatch');
  assert.equal(forwarded?.to.id,next.id);
  assert.equal(forwarded?.prompt,derived?.reply);
  assert.ok(Date.parse(forwarded.receivedAt) >= Date.parse(initialTask.repliedAt));
  assert.equal((await json(base,api)).workflowPrompt,'');

  const prefilled = '这条内容已经保存，需手动确认后再用。';
  await input.fill(prefilled);
  await page.locator('#save-goal').click();
  await waitSaved(page);
  await mode.check();
  const stoppedWait = await beginWaiting();
  assert.equal(await input.inputValue(),prefilled);
  await page.locator('#stop-btn').click();
  await waitState(page,'stopped');
  assert.deepEqual((await json(base,runs + '/' + stoppedWait.id)).tasks,[]);
  assert.equal((await json(base,api)).workflowPrompt,prefilled);
  assert.deepEqual(await json(base,runs + '/' + waiting.id),completed);
}

async function verifyConcurrentCanvasActivity(page, base) {
  const origin = {id:'activity-origin',type:'session',title:'派发会话',provider:'codex',x:45,y:190};
  const first = {id:'activity-first',type:'session',title:'并行会话一',provider:'codex',x:470,y:60};
  const second = {id:'activity-second',type:'session',title:'并行会话二',provider:'antigravity',x:470,y:250};
  const waiting = {id:'activity-waiting',type:'session',title:'等候领取',provider:'antigravity',x:470,y:440};
  const receivers = [first,second,waiting];
  const project = await json(base,'/api/projects','POST',{
    name:'隔离传递动画验收', nodes:[origin,...receivers],
    edges:receivers.map(to => ({id:to.id + '-wire',from:origin.id,to:to.id})),
  },201);
  const url = base + '/api/projects/' + project.id + '/runs/latest';
  const stamp = () => new Date().toISOString();
  const tasks = receivers.map((to,index) => ({
    id:to.id + '-task',kind:'dispatch',round:index + 1,from:origin,to,edgeId:to.id + '-wire',
    status:['received','processing','dispatched'][index],prompt:'仅作为隔离回执测试的完整提示词。',
    createdAt:stamp(),
  }));
  let current = {id:'canvas-activity-run',projectId:project.id,mode:'real',workflowMode:'single',
    status:'running',originId:origin.id,startedAt:stamp(),activeTaskIds:tasks.map(task => task.id),tasks,events:[]};
  const intercept = async route => route.fulfill({json:current});
  const highlighted = page.locator('#canvas-host .canvas-node.is-working');
  const visibleDots = page.locator('#canvas-host .canvas-transfer-dot:not([visibility="hidden"])');
  const transferring = id => page.locator('.canvas-edge.is-transferring + .canvas-edge-hit[data-edge-id="' + id + '"]');
  const trackedIds = () => highlighted.evaluateAll(elements => elements.map(element => element.dataset.nodeId).sort());
  const event = (type,task) => ({id:task.id + '-' + type,type,taskId:task.id,time:stamp()});
  const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const nextPoll = () => page.waitForResponse(response => response.url() === url);
  async function publish(patch) {
    const delivered = nextPoll();
    current = {...current,...patch};
    await delivered;
    await paint();
  }

  await page.route(url,intercept);
  try {
    await page.reload();
    await page.locator('#project-select').selectOption(project.id);
    await node(page,first.id).and(highlighted).waitFor();
    await node(page,second.id).and(highlighted).waitFor();
    await node(page,waiting.id).and(page.locator('.is-awaiting')).waitFor();
    assert.deepEqual(await trackedIds(),[first.id,second.id].sort());

    await publish({events:[event('dispatch',tasks[2])]});
    assert.deepEqual(await trackedIds(),[first.id,second.id].sort());
    assert.equal(await page.locator('#canvas-host .canvas-edge.is-transferring').count(),0);
    assert.equal(await visibleDots.count(),0);

    // 接收与回复可以都发生在两次轮询之间，这时仍要按接收回执播放一次。
    const returned = {...tasks[0],status:'replied',receivedAt:stamp(),repliedAt:stamp(),reply:'已收到并回传。'};
    await publish({
      tasks:[returned,...tasks.slice(1)], activeTaskIds:tasks.slice(1).map(task => task.id),
      events:[...current.events,event('receive',returned),event('reply',returned)],
    });
    const edge = transferring(returned.edgeId);
    await edge.waitFor({state:'attached'});
    await visibleDots.waitFor({state:'visible'});
    assert.equal(await transferring(tasks[1].edgeId).count(),0);
    assert.equal(await transferring(tasks[2].edgeId).count(),0);
    assert.deepEqual(await trackedIds(),[second.id]);
    const firstDot = await visibleDots.elementHandle();
    await nextPoll();
    await paint();
    assert.equal(await visibleDots.count(),1);
    assert.equal(await visibleDots.evaluate((dot,previous) => dot === previous,firstDot),true);
    await firstDot.dispose();
    await edge.waitFor({state:'detached'});
    await nextPoll();
    await paint();
    assert.deepEqual(await trackedIds(),[second.id]);
    assert.equal(await visibleDots.count(),0);

    await page.emulateMedia({reducedMotion:'reduce'});
    const claimed = {...tasks[2],status:'received',receivedAt:stamp()};
    await publish({tasks:[returned,tasks[1],claimed],events:[...current.events,event('receive',claimed)]});
    await transferring(claimed.edgeId).waitFor({state:'attached'});
    assert.equal(await visibleDots.count(),0);
    assert.deepEqual(await trackedIds(),[second.id,waiting.id].sort());
    await publish({status:'completed',activeTaskIds:[],endedAt:stamp()});
    assert.equal(await highlighted.count(),0);
    assert.equal(await visibleDots.count(),0);
  } finally {
    await page.unroute(url,intercept);
    await page.emulateMedia({reducedMotion:'no-preference'});
  }
}

async function verifyGoalWorkflow(page, base) {
  const manager = {id:'controller',type:'session',provider:'codex',title:'统筹',text:'评审交付',x:65,y:110,inputs:['in','workflow-in']};
  const worker = {id:'worker',type:'session',provider:'codex',title:'起草',text:'写正文',x:375,y:285};
  const alternate = {id:'alternate',type:'session',provider:'antigravity',title:'核对',text:'核对范围',x:700,y:350};
  const project = await json(base,'/api/projects','POST',{
    name:'隔离的面向目标验收',
    nodes:[manager,worker,alternate],
    edges:[{id:'manager-worker',from:manager.id,to:worker.id},{id:'worker-alternate',from:worker.id,to:alternate.id}],
    maxRounds:30,
  },201);
  const projectPath = '/api/projects/' + project.id;
  await page.reload();
  await page.locator('#project-select').selectOption(project.id);
  await node(page,worker.id).waitFor();
  const mode = page.locator('#workflow-mode');
  assert.equal(await mode.inputValue(),'single');
  assert.equal(await page.locator('#workflow-output-panel').isVisible(),false);
  const savedSingleInput = '此段只有切回单次输入模式时使用。';
  await page.locator('#goal-input').fill(savedSingleInput);
  await page.locator('#save-goal').click();
  await waitSaved(page);
  await mode.selectOption('goal');
  await waitSaved(page);
  assert.equal(await page.locator('#wait-for-input').isVisible(),false);
  await page.locator('#workflow-validation').filter({hasText:/完成标准/u}).waitFor();
  const controllerDrop = page.locator('[data-controller-drop]');
  await controllerDrop.getByText('需要设置总控',{exact:true}).waitFor();
  assert.equal(await page.locator('#workflow-controller').count(),0);
  assert.equal(await page.locator('#workflow-input-panel').isVisible(),true);
  assert.equal(await page.locator('#goal-input-title').textContent(),'启动引导');
  assert.equal(await page.locator('#guidance-destination').textContent(),'接收方 · 总控');
  const startupGuidance = '目标启动引导。\n优先确认交付范围。';
  await page.locator('#goal-input').fill(startupGuidance);
  await page.getByRole('button',{name:'保存引导',exact:true}).click();
  await waitSaved(page);
  assert.equal((await json(base,projectPath)).goalGuidance,startupGuidance);
  await verifyBoundaryPorts(page,[
    {id:'goal',label:'目标输入',input:true,edge:'top'},
    {id:'result',label:'完成输出',input:false,edge:'top'},
  ]);
  const goalPort = page.locator('[data-boundary=goal]');
  const resultPort = page.locator('[data-boundary=result]');
  await goalPort.dblclick();
  assert.equal(await page.locator('#workflow-objective').evaluate(field => document.activeElement === field),true);
  await page.locator('#start-btn').click();
  assert.equal(await controllerDrop.evaluate(field => document.activeElement === field),true);

  assert.equal(await node(page,worker.id).locator('.canvas-node-number').textContent(),'N.2');
  await page.locator('#session-list [data-session="controller"]').dragTo(controllerDrop);
  await waitSaved(page);
  assert.equal((await json(base,projectPath)).controllerId,manager.id);
  assert.equal(await controllerDrop.getByText('需要设置总控',{exact:true}).count(),0);
  await page.locator('#start-btn').click();
  assert.equal(await page.locator('#workflow-objective').evaluate(field => document.activeElement === field),true);
  await page.locator('#workflow-objective').fill('整理可评审的设计说明');
  await page.locator('#workflow-criteria').fill('包含交付范围和两条验收标准');
  await page.locator('#save-workflow').click();
  await waitSaved(page);
  assert.deepEqual((await json(base,projectPath)).workflowConnections?.goal || {},{});
  assert.equal(await boundaryWire(page,'input').count(),0);
  assert.equal(await boundaryWire(page,'output').count(),0);
  await page.locator('#start-btn').click();
  await page.locator('#workflow-validation').filter({hasText:/^请先连接工作流输入和输出。$/u}).waitFor();
  assert.deepEqual(await json(base,projectPath + '/runs'),[]);
  await dragPort(page,goalPort,canvasPort(page,manager.id,'in','workflow-in'));
  await dragPort(page,canvasPort(page,manager.id,'out','out'),resultPort);
  await boundaryWire(page,'input').waitFor({state:'attached'});
  await boundaryWire(page,'output').waitFor({state:'attached'});
  await waitSaved(page);
  const configuredGoal = {
    input:{nodeId:manager.id,portId:'workflow-in'},
    output:{nodeId:manager.id,portId:'out'},
  };
  assert.deepEqual((await json(base,projectPath)).workflowConnections.goal,configuredGoal);
  await node(page,worker.id).locator('.canvas-node-title').click({button:'right'});
  await page.getByRole('menuitem',{name:'连入总控输入',exact:true}).click();
  await waitSaved(page);
  await node(page,alternate.id).locator('.canvas-node-title').click({button:'right'});
  await page.getByRole('menuitem',{name:'连入总控输出',exact:true}).click();
  await waitSaved(page);
  await rightClickEdge(page,'worker-alternate');
  await page.getByRole('menuitem',{name:'增加分支',exact:true}).click();
  const branchPort = page.locator('[data-branch-base="worker-alternate"][data-branch-port]');
  await branchPort.waitFor();
  await boundaryWire(page,'input').waitFor({state:'attached'});
  await boundaryWire(page,'output').waitFor({state:'attached'});
  await waitSaved(page);
  const branch = page.locator('.canvas-branch-dialog[open]');
  assert.equal(await branch.count(),0);
  const branchPortId = await branchPort.getAttribute('data-branch-port');
  const mid = await page.locator('.canvas-edge-hit[data-edge-id="worker-alternate"]').evaluate(line => {
    const point = line.getPointAtLength(line.getTotalLength() / 2).matrixTransform(line.getScreenCTM());
    return {x:point.x,y:point.y};
  });
  const ring = await branchPort.locator('circle').first().boundingBox();
  assert.ok(Math.hypot(ring.x + ring.width / 2 - mid.x,ring.y + ring.height / 2 - mid.y) < 4);
  const dangling = (await json(base,projectPath)).edges;
  const main = dangling.find(edge => edge.id === 'worker-alternate');
  assert.deepEqual(main.branchPorts,[branchPortId]);
  assert.ok(!main.condition && !dangling.some(edge => edge.branchOf === main.id));
  await page.locator('#start-btn').click();
  await waitState(page,'running');
  await page.locator('#stop-btn').click();
  await waitState(page,'stopped');

  await dragPort(page,branchPort,canvasPort(page,manager.id,'in','in'));
  await waitSaved(page);
  const child = (await json(base,projectPath)).edges.find(edge => edge.branchOf === main.id);
  assert.equal(child.branchPortId,branchPortId);
  assert.equal(child.from,worker.id);
  assert.equal(child.to,manager.id);
  assert.ok(!child.condition);
  await page.locator('#start-btn').click();
  await page.locator('#workflow-validation').filter({hasText:/分支.*条件|条件.*分支/u}).waitFor();
  await page.locator('.canvas-edge.is-branch-missing + .canvas-edge-hit[data-edge-id="' + child.id + '"]').waitFor();
  const blocked = await json(base,projectPath + '/runs/latest');
  assert.equal(blocked.status,'stopped');
  await rightClickEdge(page,child.id);
  await page.getByRole('menuitem',{name:'设置分支条件',exact:true}).click();
  assert.equal(await branch.locator('select:visible').count(),0);
  await branch.getByLabel('分支条件',{exact:true}).fill('内容需要总控重新核对');
  await branch.getByRole('button',{name:'保存',exact:true}).click();
  await branch.waitFor({state:'hidden'});
  await waitSaved(page);
  await page.locator('.canvas-edge.is-conditional + .canvas-edge-hit[data-edge-id="' + child.id + '"]').waitFor();

  const saved = await json(base,projectPath);
  assert.equal(saved.workflowMode,'goal');
  assert.equal(saved.controllerId,manager.id);
  assert.equal(saved.goalCriteria,'包含交付范围和两条验收标准');
  assert.ok(saved.edges.some(edge => edge.kind === 'control-in' && edge.from === worker.id && edge.to === manager.id));
  assert.ok(saved.edges.some(edge => edge.kind === 'control-out' && edge.from === manager.id && edge.to === alternate.id));
  assert.equal(saved.edges.find(edge => edge.id === child.id).condition,'内容需要总控重新核对');
  assert.ok(!saved.edges.find(edge => edge.id === main.id).condition);
  await page.locator('#start-btn').click();
  await page.locator('#activity-rail [data-activity-live] [data-activity-session="worker"]').waitFor();
  const guidance = await submitGuidance(page,base,projectPath,'运行中调整验收方向。\n将键盘操作列入成品。',manager.id,/默认 · 总控 · 统筹/u);
  await waitState(page,'completed');
  const finished = await json(base,projectPath + '/runs/latest');
  assert.equal(finished.workflowMode,'goal');
  assert.equal(finished.originId,manager.id);
  assert.ok(finished.tasks.some(task => task.kind === 'route' && task.to.id === manager.id));
  assert.ok(finished.tasks.some(task => task.kind === 'dispatch' && task.edgeId === main.id));
  assert.ok(!finished.tasks.some(task => task.kind === 'dispatch' && task.edgeId === child.id));
  assert.ok(finished.tasks.every(task => !task.prompt.includes(savedSingleInput)));
  assert.ok(finished.tasks.find(task => task.kind === 'brief')?.prompt.includes(startupGuidance));
  await verifyGuidanceDelivery(page,finished,guidance);
  const product = '隔离验收：成品已符合完成标准。\n交付正文保留两行。';
  assert.equal(finished.summary,product);
  assert.equal(await page.locator('#finished-output').inputValue(),product);
  await page.locator('#collapse-right').click();
  await page.locator('[data-boundary=result]').click();
  assert.equal(await page.locator('#finished-output').evaluate(field => document.activeElement === field),true);
  await page.locator('#copy-output').click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()),product);
  await page.reload();
  await page.locator('#project-select').selectOption(project.id);
  await controllerDrop.waitFor();
  await branchPort.waitFor();
  assert.equal(await controllerDrop.getByText('需要设置总控',{exact:true}).count(),0);
  assert.equal(await branchPort.getAttribute('data-branch-port'),branchPortId);
  assert.equal((await json(base,projectPath)).controllerId,manager.id);
  assert.equal(await page.locator('#goal-input').inputValue(),startupGuidance);
  await mode.selectOption('single');
  await waitSaved(page);
  assert.equal(await page.locator('#workflow-input-panel').isVisible(),true);
  assert.equal(await page.locator('#goal-input').inputValue(),savedSingleInput);
  assert.equal(await page.locator('#workflow-output-panel').isVisible(),false);
  assert.deepEqual((await json(base,projectPath)).workflowConnections?.single || {},{});
  assert.deepEqual((await json(base,projectPath)).workflowConnections.goal,configuredGoal);
  assert.equal(await boundaryWire(page,'input').count(),0);
  assert.equal(await boundaryWire(page,'output').count(),0);
}

async function verifyTransferAnimation(page) {
  const movement = await page.evaluate(async () => {
    const end = performance.now() + 5500;
    let previous;
    let highlightedFrames = 0, visibleDots = 0;
    while (performance.now() < end) {
      await new Promise(requestAnimationFrame);
      const edge = document.querySelector('.canvas-edge.is-transferring');
      const dot = document.querySelector('.canvas-transfer-dot:not([visibility="hidden"])');
      if (edge) highlightedFrames += 1;
      if (dot) visibleDots += 1;
      if (!edge || !dot) continue;
      const x = Number(dot.getAttribute('cx')), y = Number(dot.getAttribute('cy'));
      if (previous?.dot === dot && Math.hypot(x - previous.x,y - previous.y) > 1) {
        const length = edge.getTotalLength();
        let distance = Infinity;
        for (let index = 0; index <= 50; index += 1) {
          const point = edge.getPointAtLength(length * index / 50);
          distance = Math.min(distance,Math.hypot(x - point.x,y - point.y));
        }
        return { distance, tolerance:length / 50 + 1 };
      }
      if (previous?.dot !== dot) previous = { dot,x,y };
    }
    return { highlightedFrames, visibleDots, reducedMotion:matchMedia('(prefers-reduced-motion: reduce)').matches };
  });
  assert.ok(movement.distance < movement.tolerance,'应有可见光点沿正在传递的连线移动 ' + JSON.stringify(movement));
}

async function capture(page, base) {
  await verifyEmptyStart(page,base);
  const seed = await createWorkflowProject(page,base,'界面布局验收');
  assert.equal(seed.nodes.length,4);
  assert.equal(seed.edges.length,3);
  const route = '/api/projects/' + seed.id + '/runs/latest';
  const port = await addContextPort(page,base,'/api/projects/' + seed.id,'codex','in');
  await verifySingleBoundaryWiring(page,base,'/api/projects/' + seed.id,port);
  await page.waitForFunction(() => document.querySelector('#goal-input').value === '完成首页交互雏形');
  await page.screenshot({path:path.join(root,'交付','流程画布.png'),animations:'disabled'});
  await page.locator('#start-btn').click();
  await page.waitForFunction(() => Boolean(document.querySelector('[data-node-id=antigravity].is-working'))
    && Boolean(document.querySelector('[data-activity-live] [data-activity-session=antigravity][aria-pressed=true]'))
    && document.querySelector('[data-activity-detail] h3')?.textContent === '下游派发',{},{timeout:9000});
  const run = await json(base,route);
  const task = run.tasks.find(item => item.kind === 'dispatch');
  const detail = page.locator('[data-activity-detail]');
  assert.equal(await detail.getByLabel('完整实际提示词',{exact:true}).textContent(),task.prompt);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({path:path.join(root,'交付','运行监控.png'),animations:'disabled'});
  await waitState(page,'completed');
}

async function main() {
  const browser = await chromium.launch({headless:true, args:['--disable-lcd-text'], executablePath:process.env.CANVAS_TEST_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'});
  const fixture = await fs.mkdtemp(path.join(root,'isolated','ui-'));
  let server;
  try {
    const port = await getPort();
    server = await runningServer(port,fixture);
    const context = await browser.newContext({extraHTTPHeaders:browserHeaders,viewport:{width:1600,height:950},deviceScaleFactor:1,reducedMotion:'no-preference'});
    await context.addInitScript(() => {
      let captured = '';
      Object.defineProperty(navigator, 'clipboard', { value:{
        writeText: async text => { captured = text; },
        readText: async () => captured,
      } });
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    const result = await windowTest(page,server.base,fixture);
    await context.close();
    await server.close();
    server = await runningServer(port,fixture);
    const next = await browser.newPage({extraHTTPHeaders:browserHeaders,viewport:{width:1600,height:950}});
    next.on('pageerror',error => errors.push(error.message));
    await next.goto(server.base);
    await next.locator('#project-select').selectOption(result.initial.id);
    await node(next,result.added.id).waitFor();
    const reopened = await json(server.base,result.api);
    assert.deepEqual(reopened.workflowConnections.single,result.boundary);
    await boundaryWire(next,'input').waitFor({state:'attached'});
    await boundaryWire(next,'output').waitFor({state:'attached'});
    assert.equal(reopened.nodes.find(item => item.id === 'codex').text,result.moved.text);
    assert.ok(!reopened.nodes.some(item => item.id === result.removed.nodeId));
    assert.ok(!reopened.edges.some(item => item.id === result.removed.edgeId || item.from === result.removed.nodeId || item.to === result.removed.nodeId));
    assert.equal(await node(next,result.removed.nodeId).count(),0);
    for (const [target, inputId] of Object.entries(result.spareInputs)) {
      assert.ok(reopened.nodes.find(item => item.id === target).inputs.includes(inputId));
      await canvasPort(next,target,'in',inputId).waitFor();
    }
    assert.ok(reopened.nodes.find(item => item.id === result.added.id).outputs.includes(result.extraOutput));
    await canvasPort(next,result.added.id,'out',result.extraOutput).waitFor();
    assert.equal(await next.locator('.canvas-edge-hit[data-edge-id="' + result.removed.edgeId + '"]').count(),0);
    assert.ok((await json(server.base,result.api + '/runs')).some(run => run.id === result.complete.id));
    const chain = result.promptChain;
    await next.locator('#project-select').selectOption(chain.id);
    await canvasPort(next,chain.promptId,'in',chain.promptInput).waitFor();
    assert.deepEqual((await json(server.base,chain.api)).edges,chain.edges);
    for (const edge of chain.edges) {
      await next.locator('.canvas-edge-hit[data-edge-id="' + edge.id + '"]').waitFor({state:'attached'});
    }
    await next.close();
    if (screenshots) {
      const screenshot = await browser.newPage({extraHTTPHeaders:browserHeaders,viewport:{width:1600,height:950},deviceScaleFactor:1,reducedMotion:'no-preference'});
      screenshot.on('pageerror',error => errors.push(error.message));
      const captureServer = await runningServer(await getPort(),path.join(fixture,'capture'));
      try { await capture(screenshot,captureServer.base); }
      finally {
        await screenshot.close();
        await captureServer.close();
      }
    }
    assert.deepEqual(errors,[]);
  console.log('Windows Edge 空工作区、手动创建、侧栏改名、绑定文件夹、末项删除及刷新、两种工作流、实时引导、成品、文件冲突、项目切换和重开恢复均通过。');
  } finally {
    await browser.close();
    await server?.close();
    await fs.rm(fixture,{recursive:true,force:true});
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
