import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDesktopIntegration } from '../src/integrations/bridge/desktop-integration.mjs';
import {
  openRpc, requireIsolatedProbeEnvironment, runIsolatedProbe,
} from './codex-generated-plugin-probe.mjs';

const exec = promisify(execFile);
const clientInfo = { name: 'canvas_two_pairs_probe', title: 'Canvas two pairs probe', version: '0.1.0' };

async function probe(codex, scratch) {
  scratch = await requireIsolatedProbeEnvironment(scratch);
  const cwd = path.join(scratch, 'workspace');
  const dataDirectory = path.join(scratch, 'data');
  await Promise.all([mkdir(cwd), mkdir(dataDirectory)]);
  let integration;
  const listener = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/mcp');
      assert.equal(request.method, 'POST');
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const result = integration.rpc(request.headers.authorization, JSON.parse(Buffer.concat(chunks).toString('utf8')));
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
  }));
  integration = createDesktopIntegration({ dataDirectory, origin });
  const app = openRpc(codex, cwd);
  try {
    await app.request('initialize', { clientInfo, capabilities: { experimentalApi: true } });
    app.notify('initialized');
    const project = { id: 'isolated', nodes: ['first', 'second'].map(id => ({ id, type: 'session', provider: 'codex' })) };
    const endpoints = [];
    const threads = [];
    for (const node of project.nodes) {
      const { thread } = await app.request('thread/start', { cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' });
      assert.equal(thread.ephemeral, true);
      threads.push(thread);
      const generated = await integration.prepare(project, {
        nodeId: node.id, conversationId: thread.id, executable: codex,
      });
      const marketplacePath = path.join(generated.directory, '.agents/plugins/marketplace.json');
      const market = JSON.parse(await readFile(marketplacePath, 'utf8'));
      const plugin = market.plugins[0].name;
      const cliOptions = { cwd, windowsHide: true, timeout: 11000 };
      await exec(codex, ['plugin', 'marketplace', 'add', generated.directory, '--json'], cliOptions);
      await exec(codex, ['plugin', 'add', plugin + '@' + market.name, '--json'], cliOptions);
      const installed = await app.request('plugin/install', { marketplacePath, pluginName: plugin });
      assert.deepEqual(installed.appsNeedingAuth, []);
      const detail = await app.request('plugin/read', { marketplacePath, pluginName: plugin });
      assert.equal(detail.plugin.summary.installed, true);
      assert.equal(detail.plugin.mcpServers.length, 1);
      const skill = await readFile(path.join(generated.directory, 'plugins', plugin, 'skills/collaboration-canvas/SKILL.md'), 'utf8');
      assert.ok(skill.includes('`' + detail.plugin.mcpServers[0] + '`'));
      endpoints.push({
        id: detail.plugin.summary.id,
        server: detail.plugin.mcpServers[0],
      });
    }
    await app.request('config/mcpServer/reload');
    const visible = [];
    const registrations = [];
    for (const thread of threads) {
      const status = await app.request('mcpServerStatus/list', { threadId: thread.id });
      const servers = status.data.filter(item => Object.hasOwn(item.tools || {}, 'canvas_register'));
      visible.push(servers.map(item => item.name).sort());
      const results = [];
      for (const server of servers) {
        const outcome = await app.request('mcpServer/tool/call', {
          threadId: thread.id,
          server: server.name,
          tool: 'canvas_register',
          arguments: { conversationId: thread.id },
        }).catch(error => ({ isError: true, transportError: error.message }));
        if (!outcome.isError) {
          const result = JSON.parse(outcome.content.find(item => item.type === 'text').text);
          assert.equal(result.conversationId, thread.id);
          assert.equal(result.registered, true);
        }
        results.push({ server: server.name, acceptsCurrentThread: !outcome.isError, transportError: outcome.transportError });
      }
      registrations.push(results);
    }
    const directlyRegistered = integration.list(project.id).map(item => item.pluginSeen);
    const report = {
      pluginsInstalled: endpoints,
      registeredEndpointNames: [...new Set(endpoints.map(item => item.server))].sort(),
      serversVisiblePerThread: visible,
      registrationsPerThread: registrations,
      bothRegistered: directlyRegistered.every(Boolean),
      pluginMcpNamesDistinct: new Set(endpoints.map(item => item.server)).size === endpoints.length,
      modelTurnStarted: false,
    };
    console.log(JSON.stringify(report, null, 2));
    assert.equal(report.pluginMcpNamesDistinct, true);
    assert.deepEqual(registrations.map(items => items.filter(item => item.acceptsCurrentThread).map(item => item.server)),
      endpoints.map(item => [item.server]));
    assert.equal(report.bothRegistered, true);
  } finally {
    await app.close();
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
  }
}

if (process.argv[2] === '--inside') {
  await probe(process.argv[3], process.argv[4]);
} else {
  await runIsolatedProbe(process.argv[2], fileURLToPath(import.meta.url));
}
