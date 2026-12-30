import http from 'node:http';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve, win32 } from 'node:path';
import fs from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { parseArgs } from 'node:util';
import { createStore, operationError } from './store.mjs';
import { createRuntime } from './runtime.mjs';
import { chooseOrigin, sessionReference, workflowConnectionProblem, workflowInputProblem } from './ui/origin.mjs';
import { branchConditionProblem } from './ui/branches.mjs';
import { createAdapters } from './adapters/index.mjs';
import { createFiles, inspectDirectory } from './files.mjs';
import { createDesktopIntegration } from './integrations/bridge/desktop-integration.mjs';
import { createGoogleDrive, unavailableGoogleDrive } from './integrations/google-drive/service.mjs';
import { createCloudSync, unavailableCloudSync } from './integrations/google-drive/sync-service.mjs';
import { unavailableDriveCreation } from './integrations/google-drive/create-outbox.mjs';

const exec = promisify(execFile);
const folder = dirname(fileURLToPath(import.meta.url));
const root = dirname(folder);
const staticFiles = new Map([
  ['/', ['index.html','text/html; charset=utf-8']],
  ['/app.js', ['app.js','text/javascript; charset=utf-8']],
  ['/app.css', ['app.css','text/css; charset=utf-8']],
  ['/canvas.js', ['canvas.js','text/javascript; charset=utf-8']],
  ['/canvas.css', ['canvas.css','text/css; charset=utf-8']],
  ['/activity.css', ['activity.css','text/css; charset=utf-8']],
  ['/activity.js', ['activity.js','text/javascript; charset=utf-8']],
  ['/origin.mjs', ['origin.mjs','text/javascript; charset=utf-8']],
  ['/branches.mjs', ['branches.mjs','text/javascript; charset=utf-8']],
  ['/icon.svg', ['icon.svg','image/svg+xml']],
]);

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function body(request, limit = 1500000) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw operationError('请求需要 JSON。', 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw operationError('请求内容过大。', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw operationError('请求内容无效。'); }
}

function requireProject(store, id) {
  const project = store.get(id);
  if (!project) throw operationError('项目不存在。', 404);
  return project;
}

function editableFields(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw operationError('项目数据无效。');
  const fields = ['name','goal','context','maxRounds','timeoutSeconds','nodes','edges','workflowMode','workflowPrompt','goalGuidance','goalCriteria','controllerId','workflowConnections'];
  return Object.fromEntries(fields.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
}

function summarizeRun(run) {
  const { id, mode, workflowMode, status, startedAt, updatedAt, endedAt, originId } = run;
  return { id, mode, workflowMode, status, startedAt, updatedAt, endedAt, originId };
}

async function pickDirectoryUsingPowerShell() {
  const { stdout } = await exec('pwsh', ['-NoProfile','-Sta','-File',join(folder,'folder-picker.ps1')], { timeout: 180000, encoding: 'utf8' });
  return stdout.trim();
}

function openDirectoryUsingExplorer(location) {
  const child = execFile('explorer.exe', [location]);
  child.on('error', error => console.error(error.message));
}

async function openInstalledAntigravity() {
  if (process.platform !== 'win32') throw operationError('请从 Windows 的应用列表打开反重力。', 409);
  const installed = win32.isAbsolute(process.env.LOCALAPPDATA || '')
    && join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'Antigravity.exe');
  const shortcut = win32.isAbsolute(process.env.APPDATA || '')
    && join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Antigravity.lnk');
  const regularFile = location => location && fs.lstat(location).then(info => info.isFile(), () => false);
  let command;
  let args = [];
  if (await regularFile(installed)) command = installed;
  else if (await regularFile(shortcut) && win32.isAbsolute(process.env.SystemRoot || '')) {
    command = join(process.env.SystemRoot, 'explorer.exe');
    args = [shortcut];
  } else {
    throw operationError('未找到本机反重力。请从 Windows 开始菜单打开，或先从官方网站安装。', 404);
  }
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', () => reject(operationError('无法打开反重力。请从 Windows 开始菜单打开。', 409)));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function handle(request, response, service) {
  const { authority, origin, store, runtime, files, realAdapters, health, desktopToken, pickFolder, openDirectory, beforeStartRun, integration, assertOpen } = service;
  async function readBody(limit) {
    const value = await body(request, limit);
    assertOpen();
    return value;
  }
  const projectWithSessionTitles = project => integration?.projectWithSessionTitles?.(project) ?? project;
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
  if (request.headers.host !== authority) throw operationError('只允许使用本机服务地址。', 403);
  const url = new URL(request.url, origin);
  const method = request.method;
  if (method === 'GET' && staticFiles.has(url.pathname)) {
    const [filename, type] = staticFiles.get(url.pathname);
    const bytes = await fs.readFile(join(folder, 'ui', filename));
    response.writeHead(200, { 'Content-Type': type });
    return response.end(bytes);
  }
  if (method === 'GET' && url.pathname === '/api/health') {
    return json(response, 200, health);
  }

  if (integration && ['/mcp', '/bridge/register-conversation', '/bridge/request-pairing', '/bridge/request-antigravity-pairing', '/bridge/request-start', '/bridge/turn-guard', '/bridge/authorize-tool', '/bridge/wake', '/bridge/wake-start', '/bridge/wake-report', '/bridge/wake-failed'].includes(url.pathname)) {
    if (method !== 'POST') throw operationError('此接口只接受 POST。', 405);
    if (request.headers.origin && request.headers.origin !== origin) throw operationError('无权访问插件接口。', 403);
    const authorization = request.headers.authorization;
    const value = await readBody();
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw operationError('请求内容无效。');
    if (url.pathname === '/mcp') {
      const result = integration.rpc(authorization, value);
      if (result) return json(response, 200, result);
      return response.writeHead(202).end();
    }
    if (['/bridge/request-pairing','/bridge/request-antigravity-pairing'].includes(url.pathname)) {
      const antigravity = url.pathname === '/bridge/request-antigravity-pairing';
      const fields = ['conversationId','model','prompt'];
      if (antigravity) fields.push('workspacePaths');
      if (Object.keys(value).some(key => !fields.includes(key))) throw operationError('配对申请参数无效。');
      const requestPairing = antigravity ? integration.requestAntigravityPairing : integration.requestPairing;
      return json(response,200,requestPairing(authorization,value,projectId => {
        assertOpen();
        requireProject(store,projectId);
        if (runtime.locksConnections(projectId)) throw operationError('请先结束当前真实运行，再配对会话。',423);
      }));
    }
    if (url.pathname === '/bridge/register-conversation') {
      return json(response, 200, integration.confirmRegistration(authorization, value, ({ projectId, nodeId, provider, roster }) => {
        if (runtime.locksConnections(projectId)) throw operationError('请先结束当前真实运行，再登记会话。', 423);
        const placed = requireProject(store, projectId).nodes.some(item =>
          item.type === 'session' && sessionReference(item) === nodeId && item.provider === provider);
        if (!placed && !roster) {
          throw operationError('画布上的会话节点已变更，请重新生成配对包。', 409);
        }
      }));
    }
    if (url.pathname === '/bridge/request-start') {
      if (Object.keys(value).some(key => !['code', 'conversationId'].includes(key))) {
        throw operationError('发起请求只接受配对短语编号和宿主会话编号。');
      }
      return json(response, 200, integration.requestStart(authorization, value, ({ projectId, nodeId, provider }) => {
        if (!requireProject(store, projectId).nodes.some(item =>
          item.type === 'session' && sessionReference(item) === nodeId && item.provider === provider)) {
          throw operationError('请先从左栏将已连接的会话放入画布，再从会话发起协作。', 409);
        }
        if (['running', 'paused'].includes(runtime.get(projectId)?.status)) {
          throw operationError('请先结束当前项目的运行，再发起协作。', 409);
        }
      }));
    }
    if (url.pathname === '/bridge/turn-guard') return json(response, 200, integration.guardTurn(authorization, value));
    if (url.pathname === '/bridge/authorize-tool') return json(response, 200, integration.authorizeTool(authorization, value));
    if (url.pathname === '/bridge/wake-start') return json(response, 200, integration.startWake(authorization, value));
    if (url.pathname === '/bridge/wake-failed') return json(response, 200, integration.wakeFailed(authorization, value));
    if (url.pathname === '/bridge/wake-report') return json(response, 200, integration.wakeReport(authorization, value));
    const wake = integration.wake(authorization, value);
    if (wake) return json(response, 200, wake);
    return response.writeHead(204).end();
  }
  if (request.headers['x-canvas-client'] !== '1'
    || (desktopToken && request.headers['x-canvas-desktop'] !== desktopToken)
    || (request.headers.origin && request.headers.origin !== origin)
    || (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')) {
    throw operationError('请求未来自本机协作画布。', 403);
  }

  if (url.pathname === '/api/projects') {
    if (method === 'GET') return json(response, 200, store.list());
    if (method === 'POST') {
      const value = await readBody();
      const fields = editableFields(value);
      if (value.template !== undefined || (value.mode !== undefined && value.mode !== 'real')) {
        throw operationError('协作画布仅支持新建真实协作项目。');
      }
      return json(response, 201, store.create(fields));
    }
  }
  if (method === 'GET' && url.pathname === '/api/connections') {
    return json(response, 200, Object.values(realAdapters).map(adapter => adapter.capabilities()));
  }

  const [, , section, id, group, resource, argument] = url.pathname.split('/');
  if (section !== 'projects' || !id) throw operationError('找不到页面。', 404);
  let project = requireProject(store, id);
  if (method === 'PUT' && !group) {
    const fields = editableFields(await readBody());
    const updated = store.save(projectWithSessionTitles({ id, ...fields }));
    if (!runtime.locksConnections(id)) service.reconcileProject(updated);
    return json(response, 200, projectWithSessionTitles(updated));
  }
  if (method === 'GET' && !group) return json(response, 200, projectWithSessionTitles(project));
  if (method === 'DELETE' && !group) {
    await beforeStartRun?.();
    assertOpen();
    requireProject(store, id);
    if (runtime.locksConnections(id)) {
      throw operationError('请先结束当前项目的运行，再删除项目。', 409);
    }
    if (service.hasProjectEdit(id)) {
      throw operationError('请先等当前项目的保存或设置操作完成，再删除项目。', 409);
    }
    service.cloudSync?.assertProjectIdle(id);
    service.googleDrive?.assertProjectIdle(id);
    const projects = store.remove(id, () => integration?.releaseProject?.(id));
    return json(response, 200, { deletedId: id, projects, selectedProjectId: projects[0]?.id ?? null });
  }

  if (group === 'sync' && !resource) {
    const sync = service.cloudSync;
    if (method === 'GET') return json(response, 200, sync ? await sync.status(id) : unavailableCloudSync);
    if (!sync) throw operationError('请在独立桌面程序启用项目云同步。', 409);
    if (method === 'POST') {
      const options = await readBody();
      const actions = {
        authorize: ['selectClient', 'key'], cancel: [], enable: ['enabled'],
        sync: [], resolve: ['token', 'choice', 'candidateId'], forget: [],
      };
      if (!options || Array.isArray(options) || typeof options !== 'object' || !Object.hasOwn(actions, options.action)
        || Object.keys(options).some(key => key !== 'action' && !actions[options.action].includes(key))
        || (Object.hasOwn(options, 'selectClient') && typeof options.selectClient !== 'boolean')
        || (options.action === 'resolve' && !['cloud', 'local'].includes(options.choice))) {
        throw operationError('云同步操作无效。');
      }
      const result = await sync.command(id, options);
      return json(response, options.action === 'authorize' ? 202 : 200, result);
    }
  }

  if (group === 'bridge' && !resource) {
    if (method === 'GET') {
      const { pairing,pairingRequests } = integration?.pairingState(id) ?? {pairing:null,pairingRequests:[]};
      const antigravity = integration?.antigravityPairingState?.(id);
      const retired = new Set(store.retiredSessions(id));
      const retained = connection => !retired.has(connection.provider + '/' + connection.nodeId);
      const startRequest = integration?.pendingStart(id);
      return json(response, 200, {
        available: Boolean(integration),
        canPickCodex: Boolean(integration && service.pickCodex),
        connections: (integration?.list(id) || []).filter(retained),
        invitations: (integration?.invitations(id) || []).filter(retained),
        antigravityWorkspace: integration?.antigravityWorkspace?.(id),
        pairing: pairing && {...pairing,canOpenPlugin:Boolean(service.openCodexPlugin),canUpdatePlugin:Boolean(service.openCodexPlugin)},
        pairingRequests,
        antigravityPairing: antigravity?.pairing && {...antigravity.pairing,canOpenPlugin:Boolean(service.openAntigravity)},
        antigravityPairingRequests: antigravity?.pairingRequests ?? [],
        startRequest: startRequest && retained(startRequest) ? startRequest : null,
      });
    }
    if (method === 'POST') {
      if (!integration) throw operationError('请从独立桌面程序生成插件配置。', 409);
      const value = await readBody();
      if (value?.action === 'dismiss-start') {
        if (typeof value.requestId !== 'string' || !value.requestId.trim()
          || Object.keys(value).some(key => !['action', 'requestId'].includes(key))) {
          throw operationError('发起请求编号无效。');
        }
        return json(response, 200, { dismissed: integration.dismissStart(id, value.requestId) });
      }
      function editableConnectionsProject(codexNodeId) {
        assertOpen();
        if (runtime.locksConnections(id)) {
          const run = codexNodeId ? runtime.get(id) : null;
          const pending = new Set(run?.retryTaskIds ?? [run?.activeTaskId]);
          const queued = run?.tasks.some(task => pending.has(task.id) && sessionReference(task.to) === codexNodeId && task.to.provider === 'codex');
          if (!(run?.mode === 'real' && run.status === 'failed' && run.retryable === true && queued)) {
            throw operationError('请先结束当前真实运行，再修改插件配对。', 409);
          }
        }
        return requireProject(store, id);
      }
      function editableCodexProject() {
        const current = editableConnectionsProject(value.nodeId);
        if (integration.connectionNode(current, value.nodeId)?.provider !== 'codex') {
          throw operationError('请选择一个 Codex 会话。', 404);
        }
        return current;
      }
      if (value?.action === 'start-pairing') {
        if (Object.keys(value).some(key => !['action','executable'].includes(key))
            || (value.executable !== undefined && typeof value.executable !== 'string')) throw operationError('配对参数无效。');
        editableConnectionsProject();
        service.finishPairingPrompts(id);
        const pairing = await integration.startPairing(editableConnectionsProject(),value,editableConnectionsProject);
        return json(response,201,{...pairing,canOpenPlugin:Boolean(service.openCodexPlugin),canUpdatePlugin:Boolean(service.openCodexPlugin)});
      }
      if (value?.action === 'start-antigravity-pairing') {
        if (Object.keys(value).length !== 1) throw operationError('配对参数无效。');
        const current = editableConnectionsProject();
        service.finishPairingPrompts(id);
        const pairing = await integration.startAntigravityPairing(current,editableConnectionsProject);
        return json(response,201,{...pairing,canOpenPlugin:Boolean(service.openAntigravity)});
      }
      if (value?.action === 'update-pairing-plugin') {
        if (!service.openCodexPlugin || Object.keys(value).length !== 1) throw operationError('请从独立画布窗口更新本机插件。', 409);
        editableConnectionsProject();
        try {
          return json(response, 200, await integration.updatePairingPlugin(id));
        } catch (error) {
          if (error.status === 502 || error.status === 504) return json(response, error.status, { error: error.message });
          throw error;
        }
      }
      if (['open-pairing-setup','open-pairing-plugin'].includes(value?.action)) {
        if (Object.keys(value).length !== 1) throw operationError('配对插件操作参数无效。');
        const { directory,marketplacePath,pluginName } = await integration.pairingSetup(id);
        assertOpen();
        if (value.action === 'open-pairing-plugin') {
          if (!service.openCodexPlugin) throw operationError('当前窗口无法打开 Codex 插件详情，请打开配对目录。',409);
          await service.openCodexPlugin({marketplacePath,pluginName});
        } else await openDirectory(directory);
        return json(response,200,{directory});
      }
      if (['allow-pairing','deny-pairing','allow-antigravity-pairing','deny-antigravity-pairing'].includes(value?.action)) {
        if (typeof value.requestId !== 'string' || Object.keys(value).some(key => !['action','requestId'].includes(key))) {
          throw operationError('配对申请编号无效。');
        }
        const approved = value.action.startsWith('allow-');
        if (approved) editableConnectionsProject();
        const antigravity = value.action.includes('antigravity');
        const decide = antigravity ? integration.decideAntigravityPairing : integration.decidePairing;
        const decision = decide(id,value.requestId,approved,store.checkPairingPrompt);
        const imported = decision.promptNodeId
          ? service.finishPairingPrompts(id).find(item => item.promptNode?.id === decision.promptNodeId)
          : undefined;
        const dispatch = antigravity && decision.approved
          ? await integration.prepareAntigravityDispatch(id,decision.nodeId,editableConnectionsProject)
          : undefined;
        return json(response,200,{...decision,...imported,...dispatch});
      }
      if (['cancel-pairing','cancel-antigravity-pairing'].includes(value?.action)) {
        if (Object.keys(value).length !== 1) throw operationError('配对操作参数无效。');
        const cancel = value.action === 'cancel-pairing' ? integration.cancelPairing : integration.cancelAntigravityPairing;
        return json(response,200,{cancelled:cancel(id)});
      }
      if (value?.action === 'pick-codex') {
        const check = value.nodeId === undefined ? () => editableConnectionsProject() : editableCodexProject;
        check();
        if (!service.pickCodex) throw operationError('当前窗口无法浏览文件，请手动输入 codex.exe 的完整路径。', 409);
        const executable = await service.pickCodex();
        check();
        if (executable && (
          !/^[a-z]:[\\/]/iu.test(executable) || win32.basename(executable).toLowerCase() !== 'codex.exe'
        )) throw operationError('请选择本机的 codex.exe 命令行程序。', 400);
        return json(response, 200, { executable: executable || null });
      }
      if (value?.action === 'rebind-codex') {
        if (typeof value.nodeId !== 'string' || (value.executable !== undefined && typeof value.executable !== 'string')
          || Object.keys(value).some(key => !['action', 'nodeId', 'executable'].includes(key))) {
          throw operationError('Codex 程序路径无效。');
        }
        const current = editableCodexProject();
        const result = await integration.rebindCodex(current, value, editableCodexProject);
        return json(response, 200, result);
      }
      if (value?.action === 'disconnect') {
        if (typeof value.nodeId !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/u.test(value.nodeId)
          || Object.keys(value).some(key => !['action', 'nodeId'].includes(key))) {
          throw operationError('会话连接标识无效。');
        }
        const current = editableConnectionsProject();
        const connection = integration.list?.(id).find(item => item.nodeId === value.nodeId && item.pluginSeen && item.conversationId);
        if (connection) {
          const filtered = store.removeSession(id, connection, () => integration.disconnect(id, value.nodeId));
          return json(response, 200, { disconnected: true, project: projectWithSessionTitles(filtered) });
        }
        const updated = projectWithSessionTitles(current);
        const saved = updated !== current ? store.save({ id, nodes:updated.nodes }) : current;
        integration.disconnect(id, value.nodeId);
        const wasRetired = store.retiredSessions(id).some(key => key.endsWith('/' + value.nodeId));
        return json(response, 200, { disconnected: true, ...(wasRetired && { project: saved }) });
      }
      if (value?.action === 'rename-session') {
        if (typeof value.nodeId !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/u.test(value.nodeId)
          || typeof value.title !== 'string' || Object.keys(value).some(key => !['action', 'nodeId', 'title'].includes(key))) {
          throw operationError('会话名称或连接标识无效。');
        }
        return json(response, 200, integration.renameSession(id, value.nodeId, value.title));
      }
      if (value?.action === 'open-setup') {
        const directory = await integration.setupDirectory(project.id, value.nodeId);
        assertOpen();
        await openDirectory(directory);
        return json(response, 200, { directory });
      }
      if (value?.action === 'test-workspace') {
        const current = editableConnectionsProject();
        const provider = integration.connectionNode(current, value.nodeId, { pending: true })?.provider;
        const result = await integration.createTestWorkspace(current, value.nodeId, editableConnectionsProject);
        assertOpen();
        if (provider !== 'antigravity') {
          try { await openDirectory(result.workspace); } catch { /* 工作区路径仍会返回给用户 */ }
        }
        return json(response, 201, result);
      }
      if (value?.action === 'antigravity-set-workspace') {
        if (Object.keys(value).length !== 1) throw operationError('反重力项目工作区设置参数无效。');
        const project = editableConnectionsProject();
        const result = await integration.setAntigravityWorkspace(project, {
          pickFolder, currentProject: editableConnectionsProject,
        });
        return json(response, 200, result);
      }
      if (['antigravity-workspace', 'antigravity-use-workspace', 'antigravity-sidecar'].includes(value?.action)) {
        if (typeof value.nodeId !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/u.test(value.nodeId)
          || Object.keys(value).some(key => !['action', 'nodeId'].includes(key))) {
          throw operationError('反重力配置参数无效。');
        }
        const project = editableConnectionsProject();
        const result = await integration.configureAntigravity(project, value.nodeId, value.action, {
          pickFolder, currentProject: editableConnectionsProject,
        });
        return json(response, 200, result);
      }
      if (['open-antigravity','open-antigravity-pairing'].includes(value?.action)) {
        if (Object.keys(value).length !== 1) throw operationError('打开反重力的参数无效。');
        assertOpen();
        await service.openAntigravity();
        return json(response, 200, { opened: true });
      }
      if (value?.action === 'identity-setup') {
        const directory = await integration.prepareIdentity(requireProject(store, id), value.nodeId);
        assertOpen();
        try { await openDirectory(directory); } catch { /* 输出目录仍会返回给用户 */ }
        return json(response, 200, { directory });
      }
      if (value?.action === 'probe') {
        await beforeStartRun?.();
        assertOpen();
        const active = runtime.get(project.id);
        if (['running', 'paused'].includes(active?.status)) throw operationError('请先结束当前项目的运行，再自检连接。', 409);
        return json(response, 202, integration.probe(requireProject(store, id), value.nodeId));
      }
      if (value?.action === 'cancel-probe') {
        integration.cancelProbe(project.id, value.nodeId);
        return json(response, 200, { cancelled: true });
      }
      if (value?.action === 'prepare') {
        const current = editableConnectionsProject();
        service.reconcileProject(current);
        const result = await integration.prepare(current, value, editableConnectionsProject);
        assertOpen();
        if (result.provider !== 'antigravity') {
          try { await openDirectory(result.directory); } catch { /* 输出目录仍会返回给用户 */ }
        }
        return json(response, 201, result);
      }
      if (value?.action === 'invite') {
        if (Object.keys(value).some(key => !['action', 'provider', 'executable'].includes(key))
            || (value.executable !== undefined && (value.provider !== 'codex' || typeof value.executable !== 'string'))) {
          throw operationError('会话邀请参数无效。');
        }
        const result = await integration.invite(editableConnectionsProject(), value, editableConnectionsProject);
        assertOpen();
        if (result.provider !== 'antigravity') {
          try { await openDirectory(result.directory); } catch { /* 输出目录仍会返回给用户 */ }
        }
        return json(response, 201, result);
      }
      throw operationError('未知的插件操作。');
    }
  }

  if (group === 'runs') {
    if (method === 'GET' && !resource) return json(response, 200, runtime.list(id).map(summarizeRun));
    if (method === 'GET' && resource === 'latest') return json(response, 200, runtime.get(id));
    if (method === 'GET' && resource) {
      const run = runtime.getRun(id, resource);
      if (!run) throw operationError('找不到该运行记录。', 404);
      return json(response, 200, run);
    }
    if (method === 'POST' && !resource) {
      const { originId, mode, waitForInput } = await readBody();
      await beforeStartRun?.();
      assertOpen();
      project = projectWithSessionTitles(requireProject(store, id));
      if (mode !== undefined && mode !== 'real') throw operationError('协作画布仅支持已接入的真实会话。');
      const workflowProblem = workflowInputProblem(project) || workflowConnectionProblem(project) || branchConditionProblem(project);
      if (workflowProblem) throw operationError(workflowProblem);
      const startId = chooseOrigin(project, originId);
      if (!startId) throw operationError('发起会话须与工作流输入端口所连的会话一致。');
      if (!integration) throw operationError('请在独立桌面程序启用真实插件。', 409);
      integration.requireParticipants(project, startId);
      const run = runtime.start(project, startId, { waitForInput });
      const startRequest = integration.pendingStart(id);
      if (startRequest && startRequest.nodeId === sessionReference(run.origin)) integration.dismissStart(id, startRequest.id);
      return json(response, 201, run);
    }
    if (method === 'POST' && resource && argument === 'input') {
      return json(response, 202, runtime.submitInput(id, resource, await readBody(48 * 1024)));
    }
    if (method === 'POST' && resource && argument === 'guidance') {
      return json(response, 202, runtime.addGuidance(id, resource, await readBody(48 * 1024)));
    }
    if (method === 'POST' && resource === 'command') {
      const { action } = await readBody();
      return json(response, 200, runtime.command(id, action));
    }
  }

  if (group === 'files' && resource === 'google') {
    const drive = service.googleDrive;
    if (method === 'GET' && argument === 'status') {
      return json(response, 200, drive ? await drive.status(id) : unavailableGoogleDrive());
    }
    if (method === 'GET' && argument === 'create') {
      return json(response, 200, drive ? await drive.createStatus(id) : unavailableDriveCreation);
    }
    if (!drive) throw operationError('请在独立桌面程序连接 Google Drive。', 409);
    if (method === 'POST' && argument === 'create') {
      const value = await readBody(3 * 1024 * 1024);
      if (!value || Array.isArray(value) || typeof value !== 'object'
        || !['start', 'verify', 'retry', 'discard'].includes(value.action)
        || Object.keys(value).some(key => !['action', 'requestId', ...(value.action === 'start' ? ['name', 'text'] : [])].includes(key))) {
        throw operationError('Google Drive 新建参数无效。');
      }
      return json(response, 200, await drive.createFile(id, value));
    }
    if (method === 'POST' && argument === 'authorize') {
      const options = await readBody();
      if (!options || Array.isArray(options) || typeof options !== 'object'
        || Object.keys(options).some(key => !['purpose', 'selectClient'].includes(key))
        || (Object.hasOwn(options, 'selectClient') && typeof options.selectClient !== 'boolean')) {
        throw operationError('Google Drive 授权参数无效。');
      }
      return json(response, 202, await drive.authorize(id, options));
    }
    if (method === 'POST' && ['cancel', 'disconnect', 'forget'].includes(argument)) {
      await readBody();
      return json(response, 200, await drive[argument](id));
    }
    if (method === 'GET' && ['list', 'read'].includes(argument)) {
      const relative = url.searchParams.get('path') || '';
      return json(response, 200, await drive[argument](id, relative));
    }
    if (method === 'POST' && argument === 'write-mode') {
      const value = await readBody();
      if (!value || Object.keys(value).length !== 1 || typeof value.enabled !== 'boolean') {
        throw operationError('Google Drive 写回开关无效。');
      }
      return json(response, 200, await drive.writeMode(id, value.enabled));
    }
    if (method === 'PUT' && argument === 'write') return json(response, 200, await drive.write(id, await readBody()));
    if (method === 'POST' && argument === 'write-approval') {
      return json(response, 200, await drive.writeApproval(id, await readBody()));
    }
    if (method === 'POST' && argument === 'write-status') {
      return json(response, 200, await drive.writeStatus(id, await readBody()));
    }
  }

  if (group === 'files' && resource === 'local') {
    if (method === 'POST' && argument === 'bind') {
      const value = await readBody();
      const selected = value.pick === true ? await pickFolder() : value.directory;
      if (!selected) return json(response, 200, requireProject(store, id));
      const directory = await inspectDirectory(selected);
      assertOpen();
      return json(response, 200, store.save({ id, directory }));
    }
    const relative = url.searchParams.get('path') || '';
    if (method === 'GET' && argument === 'list') return json(response, 200, await files.list(project, relative));
    if (method === 'GET' && argument === 'read') return json(response, 200, await files.read(project, relative));
    if (method === 'PUT' && argument === 'write') return json(response, 200, await files.write(project, await readBody()));
    if (method === 'POST' && argument === 'open') {
      if (!project.directory) throw operationError('请先选择目录。', 409);
      const location = await inspectDirectory(project.directory);
      assertOpen();
      await openDirectory(location);
      return json(response, 200, { opened: true });
    }
  }
  throw operationError('找不到所需操作。', 404);
}

function listen(server, options) {
  return new Promise((resolve, reject) => {
    const onError = error => reject(error);
    server.once('error', onError);
    server.listen(options, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

function closeListener(server) {
  if (!server?.listening) return Promise.resolve();
  return new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
}

async function acquireDataLock(directory) {
  if (process.platform !== 'win32') return null;
  const id = createHash('sha256').update(directory.toLowerCase()).digest('hex');
  const lock = net.createServer(socket => socket.end());
  try {
    await listen(lock, { path: '\\\\.\\pipe\\collaboration-canvas-data-' + id, exclusive: true });
    return lock;
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    throw operationError('这个数据目录已有协作画布服务在运行。', 409);
  }
}

export async function startServer({
  port = 47624,
  dataDirectory = join(root, '数据'),
  version = '0.8.0',
  desktopToken,
  pickDirectory = pickDirectoryUsingPowerShell,
  pickCodexExecutable,
  openDirectory = openDirectoryUsingExplorer,
  openCodexPlugin,
  openAntigravity = openInstalledAntigravity,
  antigravityHome,
  googleDrive,
  createIntegration = createDesktopIntegration,
  preserveLegacyRuns = false,
  beforeStartRun,
} = {}) {
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) throw new Error('端口无效。');
  await fs.mkdir(dataDirectory, { recursive: true });
  dataDirectory = await fs.realpath(dataDirectory);
  const lock = await acquireDataLock(dataDirectory);
  const marker = join(dataDirectory, '.canvas-service.json');
  let service;
  let registered = false;
  let picking = false;
  let closing;
  const projectEdits = new Map();
  function trackProjectEdit(request) {
    if (!['POST', 'PUT'].includes(request.method) || !URL.canParse(request.url, service.origin)) return () => {};
    const pathname = new URL(request.url, service.origin).pathname;
    const id = /^\/api\/projects\/([a-zA-Z0-9_-]+)(?:\/|$)/u.exec(pathname)?.[1];
    if (!id) return () => {};
    projectEdits.set(id, (projectEdits.get(id) || 0) + 1);
    return () => {
      const remaining = projectEdits.get(id) - 1;
      if (remaining) projectEdits.set(id, remaining);
      else projectEdits.delete(id);
    };
  }
  function assertOpen() {
    if (closing) throw operationError('协作画布正在关闭。', 409);
  }
  const server = http.createServer((request, response) => {
    if (closing) return json(response, 503, { error: '协作画布正在关闭。' });
    if (!service) return json(response, 503, { error: '协作画布正在启动。' });
    const finishProjectEdit = trackProjectEdit(request);
    handle(request, response, service).catch(error => {
      const status = error.status || 500;
      if (status >= 500) console.error(error);
      if (!response.headersSent) json(response, status, { error: status >= 500 ? '本机操作失败，请查看服务日志。' : error.message });
      else response.destroy();
    }).finally(finishProjectEdit);
  });

  async function pickPath(picker) {
    if (picking) throw operationError('已有一个 Windows 文件选择窗口。', 409);
    picking = true;
    try {
      return await picker();
    } finally {
      picking = false;
    }
  }

  function close() {
    closing ||= (async () => {
      try {
        service?.runtime?.close();
        service?.integration?.close();
        service?.cloudSync?.close();
        service?.googleDrive?.close();
        await closeListener(server);
        if (registered) await fs.unlink(marker).catch(() => {});
      } finally {
        await closeListener(lock);
      }
    })();
    return closing;
  }

  try {
    await listen(server, { port, host: '127.0.0.1' });
    const actualPort = server.address().port;
    const authority = '127.0.0.1:' + actualPort;
    const origin = 'http://' + authority;
    const health = {
      app: 'collaboration-canvas', directory: root, dataDirectory, version,
      port: actualPort, origin, desktop: Boolean(desktopToken), pid: process.pid, realRunsOnly: true,
    };
    const store = createStore(dataDirectory);
    const activeProjectIds = new Set(store.list().map(project => project.id));
    const integration = desktopToken ? createIntegration({ dataDirectory, origin, activeProjectIds, antigravityHome }) : null;
    if (integration) for (const id of activeProjectIds) {
      const retired = new Set(store.retiredSessions(id));
      if (!retired.size) continue;
      for (const connection of integration.list?.(id) ?? []) {
        if (!retired.has(connection.provider + '/' + connection.nodeId)) continue;
        try { integration.disconnect(id, connection.nodeId); }
        catch (error) { console.error('无法完成上次的会话删除。', error.code || error.name); }
      }
    }
    function finishPairingPrompt(item) {
      // 登记确认已落盘。用相同申请编号补写项目，崩溃重开也只会导入一次。
      let imported;
      try { imported = store.importPairingPrompt(item.projectId, item); }
      catch (error) {
        console.error('无法写入待导入的配对提示词。', error.code || error.name);
        throw operationError('会话已配对，提示词保存失败。重新打开画布后将尝试补存。', 409);
      }
      try { integration.acknowledgePromptImport(item); }
      catch (error) {
        console.error('无法保存配对提示词的导入回执。', error.code || error.name);
        throw operationError('提示词已加入画布，本机回执保存失败。重新打开画布后将尝试补存回执。', 409);
      }
      return imported;
    }
    function finishPairingPrompts(projectId) {
      const retired = new Set(store.retiredSessions(projectId));
      return integration.pendingPromptImports(projectId)
        .filter(item => !retired.has((item.provider || 'codex') + '/' + item.nodeId)).map(finishPairingPrompt);
    }
    for (const item of integration?.pendingPromptImports() || []) {
      if (store.retiredSessions(item.projectId).includes((item.provider || 'codex') + '/' + item.nodeId)) continue;
      try { finishPairingPrompt(item); }
      catch { /* 保留待补存项目，继续恢复其他项目。 */ }
    }
    function reconcileProject(project) {
      if (!project || !integration) return;
      try { integration.reconcileProject(project); }
      catch (error) { console.error('无法撤销已从画布移除的会话配对。', error.code || error.name); }
    }
    const realAdapters = createAdapters({ transports: integration?.transports });
    const runtime = createRuntime({ store, adapters:realAdapters, preserveLegacyRuns,
      onRealRunFinished(projectId) {
        try { reconcileProject(store.get(projectId)); }
        catch (error) { console.error('无法读取画布以更新会话配对。', error.code || error.name); }
      },
    });
    if (integration) for (const project of store.list()) reconcileProject(project);
    service = {
      authority, origin, health, store, runtime, desktopToken,
      hasProjectEdit: id => projectEdits.has(id),
      files: createFiles(), realAdapters, integration,
      googleDrive: desktopToken && googleDrive ? createGoogleDrive({ ...googleDrive, dataDirectory, clientVersion: version }) : null,
      cloudSync: desktopToken && googleDrive ? createCloudSync({ ...googleDrive, dataDirectory, store, runtime }) : null,
      pickFolder: () => pickPath(pickDirectory),
      pickCodex: typeof pickCodexExecutable === 'function' ? () => pickPath(pickCodexExecutable) : undefined,
      openDirectory, openCodexPlugin, openAntigravity, beforeStartRun, reconcileProject, finishPairingPrompts, assertOpen,
    };
    await fs.writeFile(marker, JSON.stringify(health, null, 2) + '\n', 'utf8');
    registered = true;
    return { ...health, close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase()) {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: '47624' },
      'data-dir': { type: 'string', default: join(root, '数据') },
    },
  });
  const service = await startServer({
    port: Number(values.port), dataDirectory: values['data-dir'],
  });
  console.log('协作画布 ' + service.origin);
  if (process.connected) process.once('disconnect', () => { void service.close(); });
}
