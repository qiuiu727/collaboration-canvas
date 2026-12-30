import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDesktopIntegration } from '../src/integrations/bridge/desktop-integration.mjs';
import { prepareCodexMarketplace, refreshCodexPairingPlugin } from '../src/integrations/codex/scripts/marketplace.mjs';
import { canvasCommandText } from '../src/integrations/codex/scripts/canvas-hook-io.mjs';

const template = fileURLToPath(new URL('../src/integrations/codex/', import.meta.url));
const queueHelp = 'Usage: codex queue [OPTIONS] --thread <THREAD> --message <TEXT>\n      --resume  恢复会话\n';
const declaredPolicy = 'onFailure';

async function fixture(t) {
  const parent = await realpath(fileURLToPath(new URL('./', import.meta.url)));
  const working = await mkdtemp(join(parent, '.canvas-codex-policy-'));
  t.after(async () => {
    const target = await realpath(working);
    assert.equal(dirname(target), parent);
    assert.ok(basename(target).startsWith('.canvas-codex-policy-'));
    await rm(target, { recursive: true });
  });
  return working;
}

async function readHooks(directory) {
  const contents = await readFile(join(directory, 'hooks', 'hooks.json'), 'utf8');
  return JSON.parse(contents).hooks;
}

test('仅为受支持的正式版与已实测的 Windows 预发布版导出工具钩子故障策略', async t => {
  const working = await fixture(t);
  for (const [versionText, compatible] of [
    ['codex-cli 0.173.0\r\n', true],
    ['codex-cli 0.177.0+build.3\n', true],
    ['codex-cli 1.0.0', true],
    ['codex-cli 0.172.9\n', false],
    ['codex-cli 0.173.0-alpha.4.1\n', true],
    ['codex-cli 0.173.0-alpha.4.2\n', false],
    ['codex-cli 0.177.0-rc.1\n', false],
    ['preview codex-cli 0.177.0', false],
    ['codex-cli 0.173.0\n额外输出', false],
    [undefined, false],
  ]) {
    const generated = join(working, 'codex-' + randomUUID());
    await cp(template, generated, { recursive: true });
    const { pluginDirectory, mcpServerName } = await prepareCodexMarketplace(generated, { versionText });
    const hooks = await readHooks(pluginDirectory);
    assert.equal(hooks.PreToolUse[0].matcher, undefined);
    assert.equal(hooks.PreToolUse[0].hooks[0][declaredPolicy], compatible ? 'block' : undefined);
    assert.ok(hooks.UserPromptSubmit[0].hooks.every(handler => !Object.hasOwn(handler, declaredPolicy)));
    const guide = await readFile(join(generated, '如何安装.md'), 'utf8');
    assert.equal(guide.includes('命中钩子的普通会话'), compatible);
    assert.match(guide, /同一个 Codex 会话.*选为发起会话.*手动点击「开始真实协作」/u);
    assert.match(guide, /请求正文仅包含短语编号和当前会话 UUID/u);
    if (versionText === 'codex-cli 0.173.0\r\n') {
      const pluginData = join(working, 'plugin-data');
      const input = {
        session_id: randomUUID(), turn_id: 'ordinary-turn',
        hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: '无实际运行的指令' },
      };
      const output = execFileSync(process.execPath, [join(pluginDirectory, 'scripts', 'canvas-guard.mjs'), mcpServerName], {
        input: JSON.stringify(input), env: { ...process.env, PLUGIN_DATA: pluginData }, windowsHide: true, encoding: 'utf8',
      });
      assert.equal(output, '');
    }
  }
});

test('桌面导出通过同一个所选本机文件核对队列和版本，无法查证时仍能导出', {
  skip: process.platform !== 'win32',
}, async t => {
  const working = await fixture(t);
  const dataDirectory = join(working, 'canvas-data');
  await mkdir(dataDirectory);
  const testExecutable = join(working, 'codex.exe');
  await writeFile(testExecutable, '测试占位文件，绝不会执行', 'utf8');
  const executable = await realpath(testExecutable);
  const calls = [];
  let version = 'codex-cli 0.173.0\n';
  const integration = createDesktopIntegration({
    dataDirectory, origin: 'http://127.0.0.1:41001',
    async executeCodex(selected, args) {
      calls.push({ selected, args });
      assert.equal(selected, executable);
      if (args[0] === 'queue') return { stdout: queueHelp, stderr: '' };
      if (!version) throw new Error('隔离的版本查询失败');
      return { stdout: version, stderr: '' };
    },
  });
  try {
    const project = { id: randomUUID(), nodes: [{ id: 'planning', provider: 'codex', type: 'session' }] };
    const input = { nodeId: 'planning', executable };
    const first = await integration.prepare(project, input);
    version = null;
    const second = await integration.prepare(project, input);
    assert.deepEqual(calls.map(item => item.args), [['queue', '--help'], ['--version'], ['queue', '--help'], ['--version']]);
    const read = async exported => (await readHooks(join(exported.directory, 'plugins', exported.pluginName))).PreToolUse[0].hooks[0];
    assert.equal((await read(first)).onFailure, 'block');
    assert.ok(!Object.hasOwn(await read(second), declaredPolicy));
    assert.ok(first.registration && second.registration);
  } finally {
    integration.close();
  }
});

test('升级现有 Codex 配对包时保留原市场、钩子和绑定', async t => {
  const working = await fixture(t);
  const generated = join(working, 'codex-' + randomUUID());
  await cp(template, generated, { recursive: true });
  await writeFile(join(generated, 'scripts', 'canvas-pairing.json'), '{}\n', 'utf8');
  const { pluginDirectory, marketplacePath } = await prepareCodexMarketplace(generated, { pairing:true });
  const manifestPath = join(pluginDirectory, '.codex-plugin', 'plugin.json');
  const newManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(newManifest.version,'0.1.1');
  assert.equal(newManifest.interface.composerIcon, './assets/canvas.png');
  assert.equal(newManifest.interface.logo, './assets/canvas.png');
  const iconPath = join(pluginDirectory, 'assets', 'canvas.png');
  const icon = await readFile(iconPath);
  const register = join(pluginDirectory, 'scripts', 'canvas-register.mjs');
  const newScript = await readFile(register,'utf8');
  const retainedFiles = [marketplacePath, join(pluginDirectory, 'hooks', 'hooks.json'),
    join(pluginDirectory, 'scripts', 'canvas-pairing.json'), join(pluginDirectory, '.mcp.json')];
  const retainedBytes = await Promise.all(retainedFiles.map(file=>readFile(file)));
  await writeFile(manifestPath,JSON.stringify({ ...newManifest,version:'0.1.0' }),'utf8');
  await writeFile(register,'// 上一版验收占位。\n','utf8');

  assert.equal(await refreshCodexPairingPlugin(generated),'0.1.1');
  assert.deepEqual(JSON.parse(await readFile(manifestPath,'utf8')),newManifest);
  assert.equal(await readFile(register,'utf8'),newScript);
  assert.deepEqual(await Promise.all(retainedFiles.map(file=>readFile(file))),retainedBytes);
  await unlink(iconPath);
  const withoutIcon = structuredClone(newManifest);
  delete withoutIcon.interface.composerIcon;
  delete withoutIcon.interface.logo;
  await writeFile(manifestPath, JSON.stringify(withoutIcon), 'utf8');
  assert.equal(await refreshCodexPairingPlugin(generated),'0.1.1');
  assert.deepEqual(JSON.parse(await readFile(manifestPath,'utf8')),newManifest);
  assert.deepEqual(await readFile(iconPath), icon);
  assert.equal(await readFile(register,'utf8'),newScript);
  assert.deepEqual(await Promise.all(retainedFiles.map(file=>readFile(file))),retainedBytes);
});

test('Codex 宿主钩子截获本包开始与登记短语，按原因指引恢复', async t => {
  const working = await fixture(t);
  const scripts = join(working,'scripts');
  await cp(join(template,'scripts'),scripts,{ recursive:true });
  const startCode = '1A2B3C4D5E6F7089';
  const token = '0123456789abcdef'.repeat(4);
  const conversationId = 'abcdef00-1234-4abc-8def-000000000001';
  const marker = join(working,'service.json');
  const config = join(scripts,'canvas-guard.json');
  const path = '/bridge/request-start';
  const receipt = { id:randomUUID(), nodeId:'codex-test', provider:'codex',
    requestedAt:'2026-12-03T00:00:00.000Z', expiresAt:'2026-12-03T00:05:00.000Z' };
  const responses = [[200,receipt], [403], [409], [302], [200,{ ...receipt, provider:'antigravity' }]];
  const requests = [];
  const server = createServer(async (request,response) => {
    const buffers = [];
    for await (const chunk of request) buffers.push(chunk);
    requests.push({ method:request.method,path:request.url,token:request.headers.authorization,
      body:JSON.parse(Buffer.concat(buffers).toString('utf8')) });
    const [status,value] = responses.shift() || [404];
    response.writeHead(status,{ 'content-type':'application/json',location:'/other-target' });
    response.end(JSON.stringify(value || { message:'远端不应显示的内容' }));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  await writeFile(marker,JSON.stringify({ app:'collaboration-canvas',desktop:true,origin }),'utf8');
  const setBinding = value => writeFile(config,JSON.stringify({ origin:'http://127.0.0.1:1',marker,token,...value }),'utf8');
  const prompt = '协作画布发起协作 ' + startCode;
  const mcpServerName = 'canvas_bridge_0123456789abcdef';
  const mention = '[@协作画布](plugin://canvas-codex-bridge@canvas-local-0123456789abcdef) ';
  const input = { hook_event_name:'UserPromptSubmit',session_id:conversationId.toUpperCase(),prompt };
  async function hook(overrides={}, [script,...parameters] = ['canvas-guard.mjs',mcpServerName]) {
    const child = spawn(process.execPath,[join(scripts,script),...parameters],{
      windowsHide:true,stdio:['pipe','pipe','inherit'],env:{ ...process.env,PLUGIN_DATA:working },
    });
    const closed = once(child,'close');
    child.stdin.end(JSON.stringify({ ...input,...overrides }));
    const output = [];
    for await (const chunk of child.stdout) output.push(chunk);
    assert.deepEqual(await closed,[0,null]);
    const text = Buffer.concat(output).toString('utf8');
    assert.ok(!text.includes(token) && !text.includes(startCode));
    assert.doesNotMatch(text,/远端不应显示的内容/u);
    return text ? JSON.parse(text) : null;
  }
  await setBinding({});
  assert.equal(await hook(),null);
  await setBinding({ startCode });
  for (const text of [' '+prompt,prompt+'\n',prompt+' 请继续','协作画布发起协作 '+startCode.toLowerCase(),
    '协作画布发起协作 FFFFFFFFFFFFFFFF','普通对话', mention + mention + prompt, mention + prompt + '\n',
    mention + ' ' + prompt, mention.replace('0123456789abcdef', 'fedcba9876543210') + prompt,
    mention.replace('plugin://', 'app://') + prompt]) assert.equal(await hook({ prompt:text }),null);
  assert.deepEqual(await hook({ session_id:'invalid' }),{ decision:'block',reason:'Codex 未提供有效的当前会话编号，请重新打开目标会话。' });
  await setBinding({ startCode,token:'invalid' });
  assert.match((await hook()).reason,/配对配置无效/u);
  assert.equal(requests.length,0);
  await setBinding({ startCode });
  assert.equal(canvasCommandText(mention + prompt, mcpServerName), prompt);
  assert.match((await hook({ prompt:mention + prompt })).reason,/已登记.*确认开始/u);
  for (const pattern of [/未获授权/u,/其他开始请求/u,/未能登记/u,/回执无效/u]) {
    const actual = await hook();
    assert.equal(actual.decision,'block');
    assert.match(actual.reason,pattern);
  }
  assert.deepEqual(requests,Array.from({ length:5 },()=>({ method:'POST',path,token:'Bearer '+token,body:{ code:startCode,conversationId } })));

  await writeFile(join(scripts,'canvas-registration.json'),JSON.stringify({origin,marker,token,code:startCode}),'utf8');
  responses.push([423],[409],[410]);
  const registration = '协作画布确认登记 ' + startCode;
  const args = ['canvas-register.mjs',startCode,mcpServerName];
  for (const pattern of [/先结束该次运行.*重新发送这条登记短语/u,/现有配对冲突/u,/已过期/u]) {
    const result = await hook({prompt:mention + registration},args);
    assert.equal(result.decision,'block');
    assert.match(result.reason,pattern);
  }
  assert.deepEqual(requests.slice(5),Array.from({length:3},()=>({method:'POST',path:'/bridge/register-conversation',
    token:'Bearer '+token,body:{code:startCode,conversationId}})));

  await writeFile(join(scripts,'canvas-pairing.json'),JSON.stringify({origin,marker,token}),'utf8');
  const pairing = ['canvas-register.mjs','pairing',mcpServerName];
  const pairingMention = mention.replace('协作画布','协作').trimEnd();
  const pairingBody = '起草方案。\r\n\r\n  保留缩进和两  个空格。🙂';
  for (const text of ['我想使用 @协作', ' ' + pairingMention, mention,
    pairingMention.replace('0123456789abcdef','fedcba9876543210'), pairingMention.replace('plugin://','app://')]) {
    assert.equal(await hook({ prompt:text },pairing),null);
  }
  assert.match((await hook({ prompt:pairingMention + ' ' + '🙂'.repeat(3001) },pairing)).reason,/不能超过 6000 字符/u);
  assert.equal(requests.length,8);
  const pairingReceipt = { requested:true,provider:'codex',conversationId };
  responses.push([200,pairingReceipt],[200,pairingReceipt],[200,pairingReceipt]);
  for (const text of [pairingMention,pairingMention + ' \t\r\n　',pairingMention + ' \r\n' + pairingBody + '　 \r\n']) {
    const result = await hook({ prompt:text,model:'隔离模型' },pairing);
    assert.equal(result.decision,'block');
    assert.match(result.reason,/已提交当前 Codex 会话的配对申请/u);
  }
  assert.deepEqual(requests.slice(8),[undefined,undefined,pairingBody].map(prompt=>({
    method:'POST',path:'/bridge/request-pairing',token:'Bearer '+token,
    body:{ conversationId,model:'隔离模型',...(prompt && { prompt }) },
  })));
});
