import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const queueHelp = 'Usage: codex queue [OPTIONS] --thread <THREAD> --message <TEXT>\n      --resume 恢复会话\n';
const originalExec = childProcess.execFile;
const fakeExecutables = new Map();
let startServer;

before(async () => {
  function fixtureExec() { assert.fail('隔离测试不启动本机宿主。'); }
  fixtureExec[promisify.custom] = async (executable, args) => {
    assert.ok(fakeExecutables.has(executable), '隔离测试只使用自己创建的程序占位路径。');
    if (args[0] === '--version') return { stdout: 'codex-cli 0.173.0', stderr: '' };
    assert.deepEqual(args, ['queue', '--help']);
    await fakeExecutables.get(executable)?.();
    return { stdout: queueHelp, stderr: '' };
  };
  childProcess.execFile = fixtureExec;
  syncBuiltinESMExports();
  ({ startServer } = await import('../src/server.mjs'));
});

after(() => {
  childProcess.execFile = originalExec;
  syncBuiltinESMExports();
});

function gate() {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const released = Promise.withResolvers();
  return {
    entered: entered.promise,
    async pause() {
      entered.resolve();
      await resume.promise;
      released.resolve();
    },
    async unblock() {
      resume.resolve();
      await released.promise;
      await nextTurn();
    },
    release: resume.resolve,
  };
}

async function fixture(t) {
  const root = await fs.realpath(fileURLToPath(new URL('./', import.meta.url)));
  const dataDirectory = await fs.realpath(await fs.mkdtemp(path.join(root, '.canvas-shutdown-pairing-')));
  const sockets = [];
  const gates = [];
  const executablePaths = [];
  t.after(async () => {
    for (const pending of gates) pending.release();
    for (const service of sockets.reverse()) await service.close();
    for (const executable of executablePaths) fakeExecutables.delete(executable);
    assert.equal(path.dirname(dataDirectory), root);
    assert.match(path.basename(dataDirectory), /^\.canvas-shutdown-pairing-[a-z0-9]{6}$/iu);
    await fs.rm(dataDirectory, { recursive: true, force: true });
  });
  async function desktop() {
    const desktopToken = randomUUID();
    const opened = [];
    const service = await startServer({ dataDirectory, port: 0, desktopToken, openDirectory: directory => opened.push(directory) });
    sockets.push(service);
    async function request(relative, payload, bearer) {
      const response = await fetch(service.origin + relative, {
        method: payload === undefined ? 'GET' : 'POST',
        headers: {
          'content-type': 'application/json',
          ...(bearer ? { authorization: 'Bearer ' + bearer } : { 'x-canvas-client': '1', 'x-canvas-desktop': desktopToken }),
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
      return { status: response.status, body: await response.json() };
    }
    return { close: service.close, opened, request };
  }
  async function executable(name, handler = null) {
    const directory = path.join(dataDirectory, name);
    await fs.mkdir(directory);
    const file = path.join(directory, 'codex.exe');
    await fs.writeFile(file, '仅用于隔离测试的路径占位。');
    const resolved = await fs.realpath(file);
    executablePaths.push(resolved);
    fakeExecutables.set(resolved, handler);
    return resolved;
  }
  return {
    dataDirectory, desktop, executable,
    gate() {
      const pending = gate();
      gates.push(pending);
      return pending;
    },
    async persistedPairs() {
      const registry = await fs.readFile(path.join(dataDirectory, '.canvas-plugin-connections.json'), 'utf8');
      return JSON.parse(registry).records;
    },
  };
}

async function makeProject(desktop, provider, ids) {
  const created = await desktop.request('/api/projects', {
    name: '配对关闭隔离验收', edges: [],
    nodes: ids.map((id, index) => ({ id, type: 'session', provider, title: id, x: 50 + index * 300, y: 50 })),
  });
  assert.equal(created.status, 201);
  return '/api/projects/' + created.body.id + '/bridge';
}

test('生成配对等候写文件时关闭，旧请求不得覆盖新服务的配对或打开目录', {
  skip: process.platform !== 'win32', timeout: 10000,
}, async t => {
  const f = await fixture(t);
  const held = f.gate();
  const first = await f.desktop();
  const route = await makeProject(first, 'antigravity', ['old-node', 'new-node']);
  const writeFile = fs.writeFile;
  let armed = true;
  t.mock.method(fs, 'writeFile', async (file, ...args) => {
    await writeFile(file, ...args);
    if (armed && typeof file === 'string' && file.startsWith(f.dataDirectory + path.sep)
        && path.basename(file) === 'canvas-wake.json') {
      armed = false;
      await held.pause();
    }
  });
  const pending = first.request(route, { action: 'prepare', nodeId: 'old-node', conversationId: randomUUID() });
  const firstDisconnected = assert.rejects(pending);
  await held.entered;
  await first.close();
  await firstDisconnected;

  const second = await f.desktop();
  const created = await second.request(route, { action: 'prepare', nodeId: 'new-node', conversationId: randomUUID() });
  assert.equal(created.status, 201);
  assert.deepEqual((await f.persistedPairs()).map(pair => pair.nodeId), ['new-node']);
  await held.unblock();

  assert.deepEqual((await f.persistedPairs()).map(pair => pair.nodeId), ['new-node']);
  assert.deepEqual((await second.request(route)).body.connections.map(pair => pair.nodeId), ['new-node']);
  assert.deepEqual(first.opened, []);
  assert.deepEqual(second.opened, []);
  const selected = await second.request(route, { action: 'open-setup', nodeId: 'new-node' });
  assert.equal(selected.status, 200);
  assert.deepEqual(second.opened, [selected.body.directory]);
  assert.deepEqual(first.opened, []);
});

test('换绑在检查 Codex queue 时关闭，旧请求不得覆盖新服务已保存的程序', {
  skip: process.platform !== 'win32', timeout: 10000,
}, async t => {
  const f = await fixture(t);
  const held = f.gate();
  const original = await f.executable('original');
  const old = await f.executable('old', held.pause);
  const replacement = await f.executable('replacement');
  const first = await f.desktop();
  const route = await makeProject(first, 'codex', ['target']);
  const paired = await first.request(route, { action: 'prepare', nodeId: 'target', conversationId: randomUUID(), executable: original });
  assert.equal(paired.status, 201);
  const guard = path.join(paired.body.directory, 'plugins', paired.body.pluginName, 'scripts', 'canvas-guard.json');
  const { token } = JSON.parse(await fs.readFile(guard, 'utf8'));
  const registered = await first.request('/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'canvas_register', arguments: { conversationId: paired.body.conversationId } },
  }, token);
  assert.equal(registered.status, 200);
  assert.equal(registered.body.result.isError, false);
  const bind = executable => ({ action: 'rebind-codex', nodeId: 'target', executable });
  const pending = first.request(route, bind(old));
  const firstDisconnected = assert.rejects(pending);
  await held.entered;
  await first.close();
  await firstDisconnected;

  const second = await f.desktop();
  assert.equal((await second.request(route, bind(replacement))).status, 200);
  assert.equal((await f.persistedPairs())[0].executable, replacement);
  await held.unblock();

  const [pair] = await f.persistedPairs();
  assert.equal(pair.executable, replacement);
  assert.equal(pair.conversationId, paired.body.conversationId);
  assert.equal(first.opened.length, 1);
  assert.deepEqual(second.opened, []);
});
