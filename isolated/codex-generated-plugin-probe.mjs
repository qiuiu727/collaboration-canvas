import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { handlePluginRpc } from '../src/integrations/bridge/bridge-http.mjs';
import { createDesktopIntegration } from '../src/integrations/bridge/desktop-integration.mjs';
import { createPluginBridge } from '../src/integrations/bridge/plugin-bridge.mjs';
import { prepareCodexMarketplace } from '../src/integrations/codex/scripts/marketplace.mjs';

const exec = promisify(execFile);
const script = fileURLToPath(import.meta.url);
const volume = path.parse(script).root;
const prefix = 'canvas-probe-';
const privateNames = { CODEX_HOME: 'ch', USERPROFILE: 'user', APPDATA: 'app', LOCALAPPDATA: 'local', TEMP: 'temp' };
export const isolatedAuthConfig = [
  'cli_auth_credentials_store = "file"',
  'mcp_oauth_credentials_store = "file"',
];

export async function validateScratch(location) {
  const resolved = await realpath(location);
  assert.equal(path.dirname(resolved).toLowerCase(), volume.toLowerCase());
  assert.match(path.basename(resolved), /^canvas-probe-[a-zA-Z0-9]{6}$/u);
  return resolved;
}

export async function requireIsolatedProbeEnvironment(location, { pwsh } = {}) {
  const scratch = await validateScratch(location);
  for (const [key, folder] of Object.entries(privateNames)) {
    assert.ok(process.env[key], '缺少隔离环境变量 ' + key);
    const actual = await realpath(process.env[key]);
    assert.equal(actual.toLowerCase(), path.join(scratch, folder).toLowerCase(), '禁止使用现有用户环境');
  }
  const allowedPath = [path.dirname(process.execPath)];
  if (pwsh !== undefined) {
    assert.ok(path.isAbsolute(pwsh) && /^pwsh\.exe$/iu.test(path.basename(pwsh)) && (await stat(pwsh)).isFile());
    allowedPath.unshift(path.dirname(pwsh));
  }
  assert.equal(process.env.PATH?.toLowerCase(), allowedPath.join(path.delimiter).toLowerCase());
  assert.equal(process.env.HTTPS_PROXY, 'http://127.0.0.1:1');
  return scratch;
}

function toolValue(value, expectedError = false) {
  assert.equal(Boolean(value.isError), expectedError, JSON.stringify(value.content));
  return JSON.parse(value.content.find(item => item.type === 'text').text);
}

export function openRpc(codex, cwd, command = [
    'app-server', '--listen', 'stdio://',
    '-c', 'analytics.enabled=false', '-c', 'features.remote_models=false',
], onNotification = () => {}) {
  const child = spawn(codex, command, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = once(child, 'close');
  void exit.catch(() => {});
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  let stderr = '';
  let requestId = 0;
  const notify = (method, params) => child.stdin.write(JSON.stringify({ method, params }) + '\n');
  const fail = error => {
    for (const entry of pending.values()) entry.reject(error);
  };
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('close', () => fail(new Error('隔离 App Server 已退出。' + stderr)));
  child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-1200); });
  lines.on('line', line => {
    const message = JSON.parse(line);
    const entry = pending.get(message.id);
    if (!entry) {
      if (message.method && message.id === undefined) onNotification(message);
      return;
    }
    if (message.error) entry.reject(new Error(message.error.code + ' ' + message.error.message));
    else entry.resolve(message.result);
  });
  return {
    notify,
    request(method, params) {
      const id = ++requestId;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error(method + ' 超时。' + stderr));
        }, 12000);
        const done = callback => result => {
          clearTimeout(timeout);
          pending.delete(id);
          callback(result);
        };
        pending.set(id, { resolve: done(resolve), reject: done(reject) });
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      });
    },
    async close() {
      child.stdin.end();
      const timeout = setTimeout(() => child.kill(), 3000);
      try { await exit; }
      finally { clearTimeout(timeout); lines.close(); }
    },
  };
}

async function probe(codex, scratchPath) {
  const scratch = await requireIsolatedProbeEnvironment(scratchPath);
  const cwd = path.join(scratch, 'workspace');
  const dataDirectory = path.join(scratch, 'data');
  const toolNames = ['canvas_claim', 'canvas_complete', 'canvas_register'];
  await Promise.all([cwd, dataDirectory].map(item => mkdir(item, { recursive: true })));

  let forwardRpc;
  const listener = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/mcp');
      assert.equal(request.method, 'POST');
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const result = forwardRpc(request.headers.authorization, JSON.parse(Buffer.concat(chunks).toString('utf8')));
      response.writeHead(result ? 200 : 202, { 'content-type': 'application/json' });
      response.end(result ? JSON.stringify(result) : undefined);
    } catch (error) {
      response.writeHead(error.status || 500).end();
    }
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const origin = 'http://127.0.0.1:' + listener.address().port;
  await writeFile(path.join(dataDirectory, '.canvas-service.json'), JSON.stringify({
    app: 'collaboration-canvas', desktop: true, origin,
  }), 'utf8');
  const integration = createDesktopIntegration({ dataDirectory, origin });
  forwardRpc = integration.rpc;
  const control = new AbortController();
  const app = openRpc(codex, cwd);
  try {
    const initialized = await app.request('initialize', {
      clientInfo: { name: 'canvas_plugin_probe', title: 'Canvas plugin probe', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    app.notify('initialized');
    const baseParams = { cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' };
    const { thread } = await app.request('thread/start', baseParams);
    assert.ok(thread.ephemeral);
    const baseline = await app.request('mcpServerStatus/list', { threadId: thread.id });
    assert.ok(!baseline.data.some(item => Object.keys(item.tools || {}).includes('canvas_register')));

    const project = { id: 'isolated', nodes: [{ id: 'target', type: 'session', provider: 'codex' }] };
    const generated = await integration.prepare(project, {
      nodeId: 'target', conversationId: thread.id, executable: codex,
    });
    const marketRoot = generated.directory;
    const manifest = path.join(marketRoot, '.agents', 'plugins', 'marketplace.json');
    const initialMarketplace = await readFile(manifest, 'utf8')
      .catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    const packagedByDesktop = Boolean(initialMarketplace);
    if (!packagedByDesktop) await prepareCodexMarketplace(marketRoot);
    const market = JSON.parse(initialMarketplace || await readFile(manifest, 'utf8'));
    const marketName = market.name;
    const pluginName = market.plugins[0].name;
    assert.equal(pluginName, 'canvas-codex-bridge');
    assert.equal(market.plugins[0].source.path, './plugins/canvas-codex-bridge');

    const command = async args => {
      const { stdout } = await exec(codex, args, { cwd, windowsHide: true, timeout: 14000 });
      return JSON.parse(stdout);
    };
    const marketplace = await command(['plugin', 'marketplace', 'add', marketRoot, '--json']);
    assert.equal(marketplace.marketplaceName, marketName);
    const available = await command(['plugin', 'list', '--marketplace', marketName, '--available', '--json']);
    assert.ok(available.available.some(item => item.name === pluginName));
    const installedByCli = await command(['plugin', 'add', pluginName + '@' + marketName, '--json']);
    assert.equal(installedByCli.pluginId, pluginName + '@' + marketName);
    const installed = await app.request('plugin/install', { marketplacePath: manifest, pluginName });
    assert.deepEqual(installed.appsNeedingAuth, []);
    const detail = await app.request('plugin/read', { marketplacePath: manifest, pluginName });
    const skills = detail.plugin.skills.map(item => item.name);
    const servers = detail.plugin.mcpServers;
    assert.ok(skills.some(name => name === 'collaboration-canvas' || name.endsWith(':collaboration-canvas')),
      JSON.stringify({ skills, servers, installed: detail.plugin.summary.installed }));
    assert.equal(detail.plugin.summary.installed, true);
    const mcpServer = 'canvas_bridge_' + marketName.slice('canvas-local-'.length);
    assert.deepEqual(servers, [mcpServer]);

    await app.request('config/mcpServer/reload');
    const status = await app.request('mcpServerStatus/list', { threadId: thread.id });
    const endpoint = status.data.find(item => item.name === mcpServer && Object.keys(item.tools || {}).includes('canvas_register'));
    assert.ok(endpoint, '隔离会话未识别 MCP 服务 ' + JSON.stringify(status.data.map(item => item.name)));
    assert.deepEqual(Object.keys(endpoint.tools).sort(), toolNames);
    const invoke = (tool, args) => app.request('mcpServer/tool/call', {
      threadId: thread.id, server: endpoint.name, tool, arguments: args,
    });
    const rejected = toolValue(await invoke('canvas_register', { conversationId: randomUUID() }), true);
    assert.match(rejected.error, /配对|会话/);
    const register = toolValue(await invoke('canvas_register', { conversationId: thread.id }));
    assert.equal(register.registered, true);
    assert.equal(register.conversationId, thread.id);
    assert.equal(integration.list(project.id)[0].pluginSeen, true);
    const loadedConfig = await readFile(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
    assert.ok(!/\[mcp_servers[.\]]/u.test(loadedConfig));

    const saved = JSON.parse(await readFile(path.join(dataDirectory, '.canvas-plugin-connections.json'), 'utf8'));
    const recordedWakes = [];
    const bridge = createPluginBridge({
      savedPairs: saved.records,
      wakeCodex: async (conversationId, deliveryId) => recordedWakes.push([conversationId, deliveryId]),
    });
    forwardRpc = (authorization, message) => handlePluginRpc(bridge, authorization, message);
    const prompt = '隔离插件验收提示词\r\n文本由画布本机回环传递。';
    const deliveryId = randomUUID();
    const delivery = bridge.transport('codex').deliver({
      id: deliveryId, runId: randomUUID(), projectId: project.id, kind: 'dispatch', prompt,
      to: { id: 'target', title: '隔离 Codex', provider: 'codex' },
      from: { id: 'upstream', title: '隔离测试来源', provider: 'codex' },
    }, { signal: control.signal });
    void delivery.catch(() => {});
    const { token } = JSON.parse(await readFile(path.join(marketRoot, 'plugins', pluginName, 'scripts', 'canvas-guard.json'), 'utf8'));
    const bearer = 'Bearer ' + token;
    const guarded = { deliveryId, conversationId: thread.id, turnId: randomUUID() };
    assert.deepEqual(bridge.guardTurn(bearer, guarded), { guarded: true });
    const prepareTool = (tool, args) => ({
      ...args, conversationId: thread.id,
      ...bridge.authorizeTool(bearer, { ...guarded, tool, arguments: args }),
    });
    const claimed = toolValue(await invoke('canvas_claim', prepareTool('canvas_claim', { deliveryId })));
    assert.equal(claimed.prompt, prompt);
    const text = '隔离插件回执。';
    assert.deepEqual(toolValue(await invoke('canvas_complete', prepareTool('canvas_complete', { deliveryId, text }))), { accepted: true });
    assert.deepEqual(await delivery, { text });
    assert.deepEqual(recordedWakes, [[thread.id, deliveryId]]);

    console.log(JSON.stringify({
      platform: initialized.platformOs, marketplacePackagedByDesktop: packagedByDesktop,
      marketplaceDiscovered: true, pluginInstalledByCli: true,
      skillDiscovered: true, pluginMcpServer: endpoint.name, exactEphemeralThreadRegistered: true,
      otherConversationRejected: true, exactPromptClaimedByPlugin: true, replyCompletedByPlugin: true,
      wakeDuringMcpProbe: 'isolated-fixture', standaloneMcpConfig: false, modelTurnStartedByProbe: false,
    }, null, 2));
  } finally {
    control.abort(new Error('隔离验收结束。'));
    await app.close();
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
  }
}

export async function runIsolatedProbe(codex, entry = script, probeArgs = []) {
  assert.ok(codex && path.isAbsolute(codex) && /^codex\.exe$/iu.test(path.basename(codex)));
  assert.ok((await stat(codex)).isFile());
  const scratch = await mkdtemp(path.join(volume, prefix));
  try {
    const resolved = await validateScratch(scratch);
    const privateDirs = Object.fromEntries(Object.entries(privateNames).map(([key, value]) => [key, path.join(resolved, value)]));
    await Promise.all(Object.values(privateDirs).map(location => mkdir(location)));
    await writeFile(path.join(privateDirs.CODEX_HOME, 'config.toml'), isolatedAuthConfig.join('\n') + '\n', 'utf8');
    const env = {
      SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive,
      ComSpec: process.env.ComSpec, WINDIR: process.env.WINDIR,
      PATH: path.dirname(process.execPath), HOME: privateDirs.USERPROFILE,
      ...privateDirs, TMP: privateDirs.TEMP,
      HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
      ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost',
    };
    const child = spawn(process.execPath, [entry, '--inside', codex, resolved, ...probeArgs], {
      cwd: resolved, env, stdio: 'inherit', windowsHide: true,
    });
    const [status] = await once(child, 'close');
    assert.equal(status, 0, '隔离验收未通过。');
  } finally {
    await rm(await validateScratch(scratch), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === '--inside') {
    await probe(process.argv[3], process.argv[4]);
  } else {
    await runIsolatedProbe(process.argv[2]);
  }
}
