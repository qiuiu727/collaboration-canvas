import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

const [executable] = process.argv.slice(2);
if (!executable || !path.isAbsolute(executable)) {
  console.error('请传入已安装的 Codex 原生可执行文件绝对路径。');
  process.exitCode = 2;
} else {
  await probe(executable);
}

async function probe(executable) {
  await stat(executable);
  const base = path.dirname(fileURLToPath(import.meta.url));
  const root = await mkdtemp(path.join(base, 'codex-rpc-'));
  const cwd = path.join(root, 'project');
  const codexHome = path.join(root, 'home');
  const appData = path.join(root, 'appdata');
  const localAppData = path.join(root, 'localappdata');
  const temp = path.join(root, 'tmp');
  await Promise.all([cwd, codexHome, appData, localAppData, temp].map(dir => mkdir(dir)));
  await writeFile(path.join(codexHome, 'config.toml'), [
    '[mcp_servers.canvas_probe]',
    `command = ${JSON.stringify(process.execPath)}`,
    `args = [${JSON.stringify(path.join(base, 'mcp-probe.mjs'))}]`,
    'required = true',
    '',
  ].join('\n'), 'utf8');
  const env = {
    SystemRoot: process.env.SystemRoot,
    SystemDrive: process.env.SystemDrive,
    ComSpec: process.env.ComSpec,
    WINDIR: process.env.WINDIR,
    USERPROFILE: root,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    TEMP: temp,
    TMP: temp,
    CODEX_HOME: codexHome,
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    ALL_PROXY: 'http://127.0.0.1:1',
  };
  const server = spawn(executable, [
    'app-server', '--listen', 'stdio://',
    '-c', 'analytics.enabled=false',
    '-c', 'features.remote_models=false',
  ], { cwd, env, windowsHide: true });
  const exit = once(server, 'close');
  exit.catch(() => {});
  server.stderr.resume();

  const output = createInterface({ input: server.stdout });
  const pending = new Map();
  const notices = new Set();
  server.on('error', error => {
    for (const entry of pending.values()) entry.reject(error);
  });
  output.on('line', line => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.method) notices.add(message.method);
    const waiting = pending.get(message.id);
    if (!waiting) return;
    if (message.error) {
      waiting.reject(new Error(`RPC ${message.error.code} ${message.error.message}`));
      return;
    }
    waiting.resolve(message.result);
  });

  const send = message => server.stdin.write(`${JSON.stringify(message)}\n`);
  let id = 0;
  const request = (method, params) => {
    const requestId = ++id;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(`${method} 未在 12 秒内返回`));
      }, 12000);
      const finish = handler => value => {
        clearTimeout(timeout);
        pending.delete(requestId);
        handler(value);
      };
      pending.set(requestId, { resolve: finish(resolve), reject: finish(reject) });
      send({ id: requestId, method, params });
    });
  };
  server.stdin.on('error', error => {
    for (const entry of pending.values()) entry.reject(error);
  });

  try {
    const init = await request('initialize', {
      clientInfo: { name: 'collab_canvas_probe', title: 'Collab Canvas Probe', version: '0.1.0' },
    });
    send({ method: 'initialized' });
    const created = await request('thread/start', {
      cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never',
    });
    const thread = created?.thread;
    if (!thread?.id || thread.ephemeral !== true) throw new Error('App Server 没有返回临时会话');
    const loaded = await request('thread/loaded/list', { limit: 10 });
    if (!loaded?.data?.includes(thread.id)) throw new Error('已加载列表没有返回本次隔离会话');
    const mcp = await request('mcpServerStatus/list', { threadId: thread.id });
    const hasTool = mcp?.data?.some(server => server.name === 'canvas_probe'
      && server.tools?.check_project_connection);
    if (!hasTool) throw new Error('隔离会话没有发现验收 MCP 工具');
    const nonce = randomUUID();
    let mcpToolCall;
    try {
      const called = await request('mcpServer/tool/call', {
        threadId: thread.id,
        server: 'canvas_probe',
        tool: 'check_project_connection',
        arguments: { nonce },
      });
      const acknowledged = called?.content?.some(content => content.text === `ACK:${nonce}`);
      if (!acknowledged) throw new Error('MCP 工具未返回匹配的验收回执');
      mcpToolCall = 'acknowledged';
    } catch (error) {
      if (!error.message.includes('-32601')) throw error;
      mcpToolCall = 'rpc-not-available-in-this-build';
    }
    const ack = await request('thread/unsubscribe', { threadId: thread.id });
    console.log(JSON.stringify({
      initialize: 'ok',
      platform: init?.platformOs,
      ephemeralThread: 'ok',
      threadStartedEvent: notices.has('thread/started'),
      listedInCurrentServer: true,
      isolatedMcpToolDiscovered: true,
      isolatedMcpToolCall: mcpToolCall,
      unsubscribe: ack?.status,
      modelTurnSent: false,
      existingDesktopSessionUsed: false,
    }, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    server.stdin.end();
    const stopTimer = setTimeout(() => server.kill(), 3000);
    try {
      await exit;
    } catch {
      // 子进程启动失败已在验收结果中记录。
    }
    clearTimeout(stopTimer);
    output.close();
    if (path.dirname(root) !== base || !path.basename(root).startsWith('codex-rpc-')) {
      throw new Error('隔离目录不在预期位置');
    }
    await rm(root, { recursive: true, force: true });
  }
}
