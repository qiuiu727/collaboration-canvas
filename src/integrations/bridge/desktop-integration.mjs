import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createPluginBridge } from './plugin-bridge.mjs';
import { sessionReference, workflowParticipants } from '../../ui/origin.mjs';
import { createCodexPairing, createSessionPairing } from './codex-pairing.mjs';
import { handlePluginRpc } from './bridge-http.mjs';
import { antigravityLayout, antigravityTestWorkspaceName, stageTestWorkspace } from './test-workspace.mjs';
import { buildQueueArgs, summarizeQueueResult, supportsQueueResume } from '../codex/scripts/queue-command.mjs';
import { prepareCodexMarketplace, refreshCodexPairingPlugin } from '../codex/scripts/marketplace.mjs';
import { prepareAntigravityBundle } from '../antigravity/bundle.mjs';
import { installAntigravitySidecar, installAntigravityWorkspace, validateAntigravityWorkspace } from '../antigravity/ui-install.mjs';

const exec = promisify(execFile);
const templateRoot = fileURLToPath(new URL('../', import.meta.url));
const codexProcessPaths = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Process -Name 'Codex' -ErrorAction SilentlyContinue | Where-Object Path | Select-Object -ExpandProperty Path -Unique";
const codexProbeOptions = { timeout: 4500, windowsHide: true, maxBuffer: 256 * 1024 };
const storeGuiLauncher = /[\\/]WindowsApps[\\/]OpenAI\.Codex_[a-z\d._]+[\\/]app[\\/]codex\.exe$/iu;
const connectorBundle = /^codex-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const antigravityConnectorBundle = /^antigravity-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const credentialHash = /^[a-f0-9]{64}$/u;
const codexPluginName = 'canvas-codex-bridge';
const codexMarketplaceFile = '.agents/plugins/marketplace.json';

function integrationError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function localCodexPath(file) {
  return typeof file === 'string' && /^[a-z]:[\\/]/iu.test(file) && path.isAbsolute(file)
    && !/[\r\n]/u.test(file) && /^codex\.exe$/iu.test(path.basename(file));
}

function checkCodexPath(file) {
  if (!localCodexPath(file) || storeGuiLauncher.test(file)) return false;
  try { return statSync(file, { throwIfNoEntry: false })?.isFile() === true; }
  catch { return false; }
}

async function codexQueueHelp(file, executeCodex) {
  if (!localCodexPath(file)) {
    throw integrationError('请提供本机 Codex 原生可执行文件 codex.exe 的完整路径。');
  }
  const executable = await fs.realpath(file).catch(() => null);
  if (storeGuiLauncher.test(file) || (executable && storeGuiLauncher.test(executable))) {
    throw integrationError('所选文件是 Codex 桌面启动器。请选择同一安装目录的 app/resources/codex.exe。');
  }
  if (!executable || !localCodexPath(executable) || !(await fs.stat(executable).catch(() => null))?.isFile()) {
    throw integrationError('所选 Codex 可执行文件不存在或不是本机文件。', 404);
  }
  const result = await executeCodex(executable, ['queue', '--help'], codexProbeOptions)
    .catch(() => { throw integrationError('这个 Codex 可执行文件没有可用的 queue 命令。'); });
  return { executable, queueHelp: result.stdout };
}

async function selectCodex(executable, executeCodex) {
  if (executable !== undefined) return codexQueueHelp(executable, executeCodex);
  const storeRoot = process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'WindowsApps');
  if (storeRoot) {
    const { stdout } = await exec('pwsh', ['-NoProfile', '-Command', codexProcessPaths], {
      encoding: 'utf8', timeout: 4500, windowsHide: true, maxBuffer: 32 * 1024,
    }).catch(() => ({ stdout: '' }));
    for (const file of stdout.trim().split(/\r?\n/u)) {
      if (!file) continue;
      const relative = path.relative(storeRoot, file);
      if (!/^OpenAI\.Codex_[a-z\d._]+\\app\\(?:resources\\)?codex\.exe$/iu.test(relative)) continue;
      const candidate = path.join(storeRoot, relative.split(path.sep)[0], 'app', 'resources', 'codex.exe');
      const resolved = await fs.realpath(candidate).catch(() => null);
      if (!resolved || path.relative(candidate, resolved) !== '') continue;
      const selected = await codexQueueHelp(resolved, executeCodex).catch(() => null);
      if (selected && supportsQueueResume(selected.queueHelp)) return selected;
    }
  }
  throw integrationError('未找到正在运行的 Codex 桌面版程序。请打开 Codex，或在手工设置中填写 codex.exe 路径。', 404);
}

export function createDesktopIntegration({ dataDirectory, origin, activeProjectIds, executeCodex = exec, antigravityHome = homedir() }) {
  const registry = path.join(dataDirectory, '.canvas-plugin-connections.json');
  const bundles = path.join(dataDirectory, '插件配置');
  let saved = {};
  try {
    saved = JSON.parse(readFileSync(registry, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('无法加载已有的插件配对记录。');
  }
  const loadedRecords = Array.isArray(saved?.records) ? saved.records : [];
  // 项目已移入回收目录时，即使上次退出早于配对表清理，也不加载已撤销连接。
  const records = loadedRecords.filter(record => !activeProjectIds || activeProjectIds.has(record?.projectId)).map(record => {
    if (record?.provider !== 'codex' || typeof record.executable === 'string') return record;
    return { ...record, executable: saved.codexPaths?.[record.conversationId] };
  });
  let persistedRecords = records;
  const isolatedWorkspaces = path.join(dataDirectory, antigravityTestWorkspaceName);
  function rememberableWorkspace(workspace) {
    if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || workspace.includes('\0')) return false;
    const relative = path.relative(isolatedWorkspaces, workspace);
    return path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
  }
  const savedWorkspaces = Object.entries(saved?.antigravityWorkspaces || {});
  const antigravityWorkspaces = new Map(savedWorkspaces.filter(([projectId, workspace]) =>
    /^[a-zA-Z0-9_-]{1,96}$/u.test(projectId) && (!activeProjectIds || activeProjectIds.has(projectId))
    && rememberableWorkspace(workspace)));
  const antigravityConnectors = new Map();
  for (const connector of Array.isArray(saved?.antigravityConnectors) ? saved.antigravityConnectors.slice(0,300) : []) {
    if (!antigravityConnectorBundle.test(connector?.bundle) || !rememberableWorkspace(connector.workspace)
        || !credentialHash.test(connector.tokenHash) || !credentialHash.test(connector.wakeHash)
        || connector.tokenHash === connector.wakeHash || !/^[A-F0-9]{16}$/u.test(connector.startCode)) continue;
    antigravityConnectors.set(connector.bundle, connector);
  }
  const savedConnector = saved?.codexConnector;
  const connectorSuffix = /^canvas-local-([a-f0-9]{16})$/u.exec(savedConnector?.marketplaceName)?.[1];
  let codexConnector = connectorSuffix && savedConnector.mcpServerName === 'canvas_bridge_' + connectorSuffix
    && savedConnector.pluginName === codexPluginName && connectorBundle.test(savedConnector.bundle)
    && /^[0-9a-f]{64}$/u.test(savedConnector.tokenHash) && /^[0-9A-F]{16}$/u.test(savedConnector.startCode)
    && localCodexPath(savedConnector.executable) ? savedConnector : undefined;
  const pairingEdits = new Set();
  const workspaceEdits = new Set();
  const sidecarSetupErrors = new Map();
  let installingAntigravitySidecar;
  let exportingIdentity;
  let exportingConnector = false;
  let exportingAntigravityConnector = false;
  let updatingConnector = false;
  function writeRegistry(records, connector = codexConnector) {
    const temporary = registry + '.' + randomUUID() + '.tmp';
    const codexPaths = Object.fromEntries(records.filter(pair => pair.provider === 'codex' && pair.conversationId && pair.executable)
      .map(pair => [pair.conversationId, pair.executable]));
    const workspaces = antigravityWorkspaces.size ? Object.fromEntries(antigravityWorkspaces) : undefined;
    const shared = antigravityConnectors.size ? [...antigravityConnectors.values()] : undefined;
    writeFileSync(temporary, JSON.stringify({
      records, codexPaths, codexConnector:connector, antigravityWorkspaces:workspaces, antigravityConnectors:shared,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    try { renameSync(temporary, registry); }
    catch (error) { unlinkSync(temporary); throw error; }
    persistedRecords = records;
  }
  if (records.length !== loadedRecords.length || antigravityWorkspaces.size !== savedWorkspaces.length) {
    try { writeRegistry(records); }
    catch (error) { console.error('无法写入已移除项目的配对清理结果。', error.code || error.name); }
  }
  const bridge = createPluginBridge({
    savedPairs: records,
    onChange: writeRegistry,
    getCodexConnectorHash: () => codexConnector?.tokenHash,
    getAntigravityConnector: (hash, wake) =>
      [...antigravityConnectors.values()].find(item => (wake ? item.wakeHash : item.tokenHash) === hash),
    canQueueAntigravity: bundle => antigravityConnectors.get(bundle)?.sidecarInstalled === true,
    checkCodex: (_id, { executable }) => checkCodexPath(executable),
    async wakeCodex(conversationId, deliveryId, { signal, mcpServerName, executable }) {
      let selected, args;
      try {
        selected = await codexQueueHelp(executable, executeCodex);
        args = buildQueueArgs({
          conversationId, deliveryId, mcpServerName, queueHelp: selected.queueHelp,
          registeredConversationIds: [conversationId],
        });
      } catch (error) {
        throw Object.assign(integrationError(error.message || '无法启动 Codex 唤醒命令。', 409), { delivery: 'not-sent' });
      }
      if (signal?.aborted) throw signal.reason;
      try {
        const { stdout, stderr } = await executeCodex(selected.executable, args, { signal, timeout: 12000, windowsHide: true, maxBuffer: 256 * 1024 });
        return summarizeQueueResult(stdout, stderr);
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'EACCES') {
          throw Object.assign(integrationError('未能启动 Codex 唤醒程序。', 409), { delivery: 'not-sent' });
        }
        throw error;
      }
    },
  });
  const codexPairing = createCodexPairing({ bridge });
  const antigravityPairing = createSessionPairing({
    provider:'antigravity',label:'反重力',
    verify:authorization => {
      const connector = bridge.antigravityConnector(authorization);
      if (!connector) throw integrationError('此本机反重力插件的配对凭据无效。',401);
      return connector;
    },
    match:(setup, connector, workspacePaths) => {
      if (setup.bundle !== connector.bundle) return false;
      if (!Array.isArray(workspacePaths) || !workspacePaths.some(value => typeof value === 'string'
          && !value.includes('\0') && path.isAbsolute(value) && !path.relative(setup.workspace, value))) {
        throw integrationError('当前反重力对话未打开画布项目设置中的工作区。',403);
      }
      return true;
    },
    available:bridge.assertAntigravityConversationAvailable,
    approve:bridge.approveAntigravityPair,
    publicSetup:({workspace,pluginName}) => ({workspace,pluginName}),
  });
  // 旧版将工作区随配对保存。只有同项目的有效记录指向同一实际工作区时才自动沿用。
  for (const projectId of new Set(records.filter(record => record?.provider === 'antigravity').map(record => record.projectId))) {
    if (antigravityWorkspaces.has(projectId)) continue;
    const candidates = bridge.list(projectId).filter(connection => connection.provider === 'antigravity'
      && connection.guardRequired && rememberableWorkspace(connection.workspace));
    const workspace = candidates[0]?.workspace;
    if (workspace && candidates.every(connection => !path.relative(workspace, connection.workspace))) {
      antigravityWorkspaces.set(projectId, workspace);
    }
  }

  async function writePluginFiles(provider, directory, token, startCode, pairingConnector = false) {
    await fs.mkdir(bundles, { recursive:true });
    await fs.cp(path.join(templateRoot,provider),directory,{recursive:true,force:false,errorOnExist:true});
    await fs.copyFile(path.join(templateRoot,'bridge/canvas-mcp.mjs'),path.join(directory,'scripts/canvas-mcp.mjs'));
    const marker = path.join(dataDirectory,'.canvas-service.json');
    const binding = { origin,marker,token };
    await fs.writeFile(path.join(directory,'scripts/canvas-guard.json'),JSON.stringify({
      ...binding,startCode,...(pairingConnector && { pairingConnector:true }),
    },null,2)+'\n',{
      encoding:'utf8',mode:0o600,flag:'wx',
    });
    const configNames = provider === 'codex' ? ['.mcp.json','mcp.json'] : ['mcp_config.json'];
    for (const filename of configNames) {
      const target = path.join(directory,filename);
      const config = JSON.parse(await fs.readFile(target,'utf8'));
      const server = Object.values(config.mcpServers)[0];
      server.env = {CANVAS_BRIDGE_URL:origin,CANVAS_BRIDGE_TOKEN:token,CANVAS_BRIDGE_MARKER:marker};
      delete server.variables;
      delete server.env_vars;
      await fs.writeFile(target,JSON.stringify(config,null,2)+'\n','utf8');
    }
    return binding;
  }

  async function startAntigravityPairing(project, currentProject) {
    if (antigravityPairing.assertAvailable(project.id)) return antigravityPairing.state(project.id).pairing;
    if (exportingAntigravityConnector) throw integrationError('正在准备反重力的协作插件，请稍候。',409);
    const selected = antigravityWorkspaces.get(project.id);
    if (!selected) throw integrationError('请先在项目设置中选择反重力工作区。',409);
    const assertCurrent = () => {
      if (currentProject().id !== project.id || selected !== antigravityWorkspaces.get(project.id)) {
        throw integrationError('当前项目或反重力工作区已变更，请重新开始配对。',409);
      }
    };
    exportingAntigravityConnector = true;
    try {
      const workspace = await validateAntigravityWorkspace(selected);
      assertCurrent();
      let connector = [...antigravityConnectors.values()].find(item => !path.relative(item.workspace,workspace));
      let setup;
      if (connector) {
        const { pluginName } = antigravityLayout(connector.bundle);
        const suffix = pluginName.slice('canvas-'.length);
        const sidecarName = 'canvas-wake-' + suffix;
        setup = { pluginName,sidecarName,sidecarId:pluginName + '/' + sidecarName };
      } else {
        if (antigravityConnectors.size >= 300) throw integrationError('本机反重力插件数量已达上限。',409);
        const bundle = 'antigravity-' + randomUUID();
        const directory = bundlePath(bundle);
        const token = randomBytes(32).toString('hex');
        const wakeToken = randomBytes(32).toString('hex');
        const startCode = randomBytes(8).toString('hex').toUpperCase();
        const { marker } = await writePluginFiles('antigravity',directory,token,startCode,true);
        setup = await prepareAntigravityBundle(directory,{bundleId:bundle,pairingConnector:true});
        await fs.writeFile(path.join(directory,'canvas-wake.json'),JSON.stringify({
          origin,marker,token:wakeToken,mcpServerName:setup.mcpServerName,
        },null,2)+'\n',{encoding:'utf8',mode:0o600,flag:'wx'});
        assertCurrent();
        connector = {bundle,workspace,startCode,tokenHash:createHash('sha256').update(token).digest('hex'),
          wakeHash:createHash('sha256').update(wakeToken).digest('hex')};
        antigravityConnectors.set(bundle,connector);
        try { writeRegistry(persistedRecords); }
        catch (error) { antigravityConnectors.delete(bundle); throw error; }
      }
      await installAntigravityWorkspace({dataDirectory,bundle:connector.bundle,workspace,assertCurrent,pairingConnector:true});
      assertCurrent();
      return antigravityPairing.start(project.id,{
        ...setup,bundle:connector.bundle,workspace,startCode:connector.startCode,sidecarInstalled:connector.sidecarInstalled,
      });
    } finally {
      exportingAntigravityConnector = false;
    }
  }

  async function codexSetup({ bundle, marketplaceName }) {
    if (!connectorBundle.test(bundle)) throw integrationError('找不到本机 Codex 配对插件。',404);
    const directory = path.join(bundles,bundle);
    const marketplacePath = path.join(directory,codexMarketplaceFile);
    try {
      const info = await fs.lstat(marketplacePath);
      if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024 || path.relative(marketplacePath,await fs.realpath(marketplacePath))) {
        throw new Error();
      }
      const manifest = JSON.parse(await fs.readFile(marketplacePath,'utf8'));
      const [entry] = Array.isArray(manifest.plugins) ? manifest.plugins : [];
      if (manifest.name !== marketplaceName || manifest.plugins?.length !== 1 || entry?.name !== codexPluginName
          || entry.source?.source !== 'local' || entry.source?.path !== './plugins/' + codexPluginName) throw new Error();
    } catch { throw integrationError('找不到本机 Codex 配对插件的市场清单。',404); }
    return { directory,marketplacePath,pluginName:codexPluginName };
  }

  async function startPairing(project, { executable }, currentProject = () => project) {
    const active = codexPairing.assertAvailable(project.id);
    if (active) return codexPairing.state(project.id).pairing;
    if (exportingConnector) throw integrationError('正在准备本机 Codex 配对插件。',409);
    exportingConnector = true;
    try {
      const preferred = executable || (checkCodexPath(codexConnector?.executable) ? codexConnector.executable : undefined);
      const selected = await selectCodex(preferred,executeCodex);
      if (!supportsQueueResume(selected.queueHelp)) throw integrationError('当前 Codex 命令未声明 queue --resume。');
      if (!codexConnector) {
        const bundle = 'codex-' + randomUUID();
        const directory = path.join(bundles,bundle);
        const token = randomBytes(32).toString('hex');
        const startCode = randomBytes(8).toString('hex').toUpperCase();
        const version = await executeCodex(selected.executable,['--version'],codexProbeOptions).catch(() => null);
        const binding = await writePluginFiles('codex',directory,token,startCode);
        await fs.writeFile(path.join(directory,'scripts/canvas-pairing.json'),JSON.stringify(binding,null,2)+'\n',{
          encoding:'utf8',mode:0o600,flag:'wx',
        });
        const { marketplaceName, mcpServerName, pluginName } = await prepareCodexMarketplace(directory,{
          executable:selected.executable,versionText:version?.stdout,pairing:true,
        });
        const next = { bundle,marketplaceName,mcpServerName,pluginName,executable:selected.executable,startCode,
          tokenHash:createHash('sha256').update(token).digest('hex') };
        currentProject();
        writeRegistry(persistedRecords,next);
        codexConnector = next;
      }
      const setup = await codexSetup(codexConnector);
      currentProject();
      const pluginVersion = await refreshCodexPairingPlugin(setup.directory);
      currentProject();
      if (codexConnector.executable !== selected.executable) {
        const next = {...codexConnector,executable:selected.executable};
        writeRegistry(persistedRecords,next);
        codexConnector = next;
      }
      return codexPairing.start(project.id,{...codexConnector,...setup,pluginVersion,executable:selected.executable});
    } finally {
      exportingConnector = false;
    }
  }

  async function updatePairingPlugin(projectId) {
    const setup = codexPairing.setupFor(projectId);
    const { directory, pluginName } = await codexSetup(setup);
    const { marketplaceName, pluginVersion, executable } = setup;
    const pluginId = pluginName + '@' + marketplaceName;
    if (updatingConnector) throw integrationError('正在更新本机「协作」插件。', 409);
    updatingConnector = true;

    const commandOptions = { ...codexProbeOptions, cwd:dataDirectory };
    async function query(args, key, subject) {
      try {
        const { stdout } = await executeCodex(executable, args, commandOptions);
        const entries = JSON.parse(stdout)[key];
        if (!Array.isArray(entries)) throw new Error();
        return entries;
      } catch (error) {
        if (error.code === 'ENOENT') throw integrationError('找不到配对时选用的 Codex 程序，请重新开始配对。', 404);
        if (error.killed) throw integrationError('读取 Codex ' + subject + '超时，请重试。', 504);
        throw integrationError('无法读取 Codex ' + subject + '，请检查 Codex 程序后重试。', 502);
      }
    }

    async function installedPlugin() {
      const entries = await query(['plugin', 'list', '--marketplace', marketplaceName, '--json'], 'installed', '已安装插件');
      return entries.find(entry => entry?.pluginId === pluginId && entry.installed !== false);
    }

    function confirmInstalledVersion(installed, updated) {
      if (installed?.version !== pluginVersion) return null;
      if (installed.enabled === false) throw integrationError('「协作」已是所需版本，但当前已停用。请在 Codex 的插件页启用。', 409);
      return { updated, version:pluginVersion };
    }

    try {
      const markets = await query(['plugin', 'marketplace', 'list', '--json'], 'marketplaces', '插件市场');
      const registered = markets.find(item => item?.name === marketplaceName);
      if (!registered) throw integrationError('Codex 尚未登记此次配对的本地市场。请在「插件 → 添加插件市场」选择配对目录。', 409);
      let registeredDirectory;
      if (typeof registered.root === 'string' && path.isAbsolute(registered.root)) {
        registeredDirectory = await fs.realpath(registered.root).catch(() => null);
      }
      if (!registeredDirectory) throw integrationError('Codex 已登记此市场，但登记的目录不可访问。请核对该市场的来源。', 409);
      if (path.relative(directory, registeredDirectory)) throw integrationError('Codex 已登记同名市场，但来源不是当前配对目录。请核对该市场的来源。', 409);

      const current = confirmInstalledVersion(await installedPlugin(), false);
      if (current) return current;

      let installError;
      try {
        await executeCodex(executable, ['plugin', 'add', pluginId, '--json'], { ...commandOptions, timeout:30_000 });
      } catch (error) {
        installError = error;
      }

      // Codex 的安装进程可能在文件已写入后才报错，以安装清单核对最终结果。
      let installed;
      try { installed = await installedPlugin(); }
      catch { throw integrationError('更新命令已结束，但无法核对结果。请在 Codex 的插件页检查「协作」的版本。', 502); }
      const updated = confirmInstalledVersion(installed, true);
      if (updated) return updated;
      if (installError?.killed) throw integrationError('Codex 更新「协作」超时，尚未检测到所需版本。', 504);
      if (installError) throw integrationError('Codex 安装「协作」失败，所需版本尚未安装。请在 Codex 的插件页查看。', 502);
      throw integrationError('Codex 已结束更新，但安装清单中仍未发现所需版本。请在 Codex 的插件页核对。', 502);
    } finally {
      updatingConnector = false;
    }
  }

  async function pairingSetup(projectId) {
    return codexSetup(codexPairing.setupFor(projectId));
  }

  async function prepare(project, { nodeId, conversationId, executable }, currentProject = () => project) {
    const node = project.nodes.find(item => item.id === nodeId && item.type === 'session');
    if (!node) throw integrationError('请选择画布里的会话节点。', 404);
    if (sessionReference(node) !== node.id) {
      throw integrationError('此节点引用已登记的会话，请从左侧会话列表管理连接。', 409);
    }
    return exportPairing(project, node, { conversationId, executable }, currentProject);
  }

  function invite(project, { provider, executable }, currentProject = () => project) {
    if (provider !== 'codex' && provider !== 'antigravity') throw integrationError('请选择需要连接的会话平台。');
    return exportPairing(project, { id: randomUUID(), provider }, { executable }, currentProject, true);
  }

  async function exportPairing(project, node, { conversationId, executable }, currentProject, roster = false) {
    const nodeId = node.id;
    const key = project.id + '/' + node.id;
    if (pairingEdits.has(key)) throw integrationError('此会话正在修改插件配对。', 409);
    const normalized = conversationId == null ? null : typeof conversationId === 'string' ? conversationId.trim().toLowerCase() : '';
    if (normalized !== null && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu.test(normalized)) {
      throw integrationError('请输入本机会话的完整 UUID。');
    }
    pairingEdits.add(key);
    const bundle = node.provider + '-' + randomUUID();
    const directory = path.join(bundles, bundle);
    function checkCurrentNode() {
      const current = currentProject();
      const matching = current.nodes.find(item => item.id === nodeId);
      if (current.id !== project.id || (roster ? Boolean(matching)
        : matching?.type !== 'session' || matching.provider !== node.provider || sessionReference(matching) !== nodeId)) {
        throw integrationError('画布上的会话节点已变更，请重新选择。', 409);
      }
    }
    try {
      const selected = node.provider === 'codex' ? await selectCodex(executable, executeCodex) : null;
      if (selected && !supportsQueueResume(selected.queueHelp)) {
        throw integrationError('当前 Codex 命令未声明 queue --resume。');
      }
      const version = selected ? await executeCodex(selected.executable, ['--version'], codexProbeOptions).catch(() => null) : null;
      checkCurrentNode();
      const tokens = bridge.preparePair({
        projectId: project.id, nodeId, provider: node.provider, conversationId: normalized, bundle,
        requireCaller: node.provider === 'antigravity', guardRequired: true, roster,
      });
      const binding = await writePluginFiles(node.provider,directory,tokens.token,tokens.startCode);
      const { marker } = binding;
      const antigravity = node.provider === 'antigravity' ? await prepareAntigravityBundle(directory, { bundleId: bundle }) : null;
      if (antigravity) {
        const target = path.join(directory, 'canvas-wake.json');
        await fs.writeFile(target, JSON.stringify({
          origin, token: tokens.wakeToken, marker, mcpServerName: antigravity.mcpServerName,
          ...(normalized && { conversationId: normalized }),
        }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      }
      if (tokens.registrationCode) {
        const target = path.join(directory, 'scripts/canvas-registration.json');
        await fs.writeFile(target, JSON.stringify({ ...binding, code: tokens.registrationCode }, null, 2) + '\n', {
          encoding: 'utf8', mode: 0o600, flag: 'wx',
        });
      }
      const marketplace = selected
        ? await prepareCodexMarketplace(directory, { executable: selected.executable, versionText: version?.stdout }) : null;
      checkCurrentNode();
      tokens.activate({ mcpServerName: marketplace?.mcpServerName, executable: selected?.executable, setup: marketplace || antigravity });
      const { registration } = bridge.list(project.id).find(item => item.nodeId === nodeId);
      return {
        directory, provider: node.provider, conversationId: normalized, guardRequired: true,
        ...(roster && { nodeId, roster: true }),
        ...(registration && { registration }),
        ...(marketplace && { marketplaceName: marketplace.marketplaceName, pluginName: marketplace.pluginName }),
        ...antigravity,
      };
    } catch (error) {
      if (error.status) throw error;
      throw integrationError(error.code === 'EACCES' ? '无法写入插件配置文件。' : error.message, 409);
    } finally {
      pairingEdits.delete(key);
    }
  }

  function connectionNode(project, nodeId, { pending = false } = {}) {
    const connection = bridge.list(project.id).find(item => item.nodeId === nodeId && (item.pluginSeen || (pending && item.roster)));
    const placement = project.nodes.find(item => item.type === 'session' && item.provider
      && (!connection || item.provider === connection.provider) && sessionReference(item) === nodeId);
    if (connection && (connection.roster || !placement)) return { id: connection.nodeId, provider: connection.provider, type: 'session' };
    return placement && { ...placement, id: nodeId };
  }

  async function rebindCodex(project, { nodeId, executable }, currentProject = () => project) {
    const isCodex = current => current.id === project.id && connectionNode(current, nodeId)?.provider === 'codex';
    if (!isCodex(project)) throw integrationError('请选择已配对的 Codex 会话。', 404);
    const key = project.id + '/' + nodeId;
    if (pairingEdits.has(key)) throw integrationError('此会话正在修改插件配对。', 409);
    const commit = bridge.prepareCodexRebind(project.id, nodeId);
    pairingEdits.add(key);
    try {
      const selected = await selectCodex(executable, executeCodex);
      if (!supportsQueueResume(selected.queueHelp)) throw integrationError('当前 Codex 命令未声明 queue --resume。');
      if (!isCodex(currentProject())) throw integrationError('画布上的会话已变更，请重新选择。', 409);
      if (!checkCodexPath(selected.executable)) throw integrationError('所选 Codex 唤醒程序已不可用，请重新选择。', 409);
      try { commit(selected.executable); }
      catch (error) {
        if (error.status) throw error;
        throw integrationError('无法保存 Codex 唤醒程序。', 409);
      }
      return list(project.id).find(connection => connection.nodeId === nodeId);
    } finally {
      pairingEdits.delete(key);
    }
  }

  async function exportIdentityDirectory() {
    const source = path.join(templateRoot, 'antigravity-identity');
    const { name, version } = JSON.parse(await fs.readFile(path.join(source, 'plugin.json'), 'utf8'));
    if (name !== 'collab-canvas-identity' || typeof version !== 'string' || !/^\d+\.\d+\.\d+$/u.test(version)) {
      throw integrationError('反重力取号插件清单无效。', 409);
    }
    await fs.mkdir(bundles, { recursive: true });
    const parent = await fs.realpath(bundles);
    const versionDirectory = path.join(parent, 'antigravity-identity-' + version);
    const directory = path.join(versionDirectory, name);
    if (existsSync(versionDirectory)) {
      const target = await fs.realpath(directory).catch(() => null);
      if (target !== directory) throw integrationError('取号插件的导出路径被其他文件占用。', 409);
      return directory;
    }
    const temporary = await fs.mkdtemp(path.join(parent, '.identity-'));
    try {
      await fs.cp(source, path.join(temporary, name), { recursive: true, force: false, errorOnExist: true });
      await fs.rename(temporary, versionDirectory);
      return directory;
    } finally {
      const leftover = await fs.realpath(temporary).catch(() => null);
      if (leftover === temporary && path.dirname(leftover) === parent) await fs.rm(leftover, { recursive: true });
    }
  }

  function prepareIdentity(project, nodeId) {
    if (!project.nodes.some(item => item.id === nodeId && item.type === 'session' && item.provider === 'antigravity')) {
      throw integrationError('请选择画布里的反重力会话节点。', 404);
    }
    exportingIdentity ||= exportIdentityDirectory().finally(() => { exportingIdentity = null; });
    return exportingIdentity;
  }

  async function createTestWorkspace(project, nodeId, currentProject = () => project) {
    const key = project.id + '/' + nodeId;
    if (pairingEdits.has(key)) throw integrationError('此会话正在修改插件配对。', 409);
    const node = connectionNode(project, nodeId, { pending: true });
    const provider = node?.provider;
    if (provider !== 'codex' && provider !== 'antigravity') {
      throw integrationError('请选择 Codex 或反重力会话节点。', 404);
    }
    const label = provider === 'codex' ? 'Codex' : '反重力';
    function pendingBundle(current) {
      if (current.id !== project.id || connectionNode(current, nodeId, { pending: true })?.provider !== provider) {
        throw integrationError('请选择 ' + label + ' 会话节点。', 404);
      }
      const connection = bridge.list(project.id).find(item => item.nodeId === nodeId && item.provider === provider);
      if (connection?.conversationId || connection?.pluginSeen) {
        throw integrationError('此配对已指定会话。请为新的 ' + label + ' 测试会话先生成自动登记包。', 409);
      }
      if (!connection?.guardRequired || !connection.registration || connection.registration.expired || !connection.bundle) {
        throw integrationError('请先生成一个有效的 ' + label + ' 自动登记包。', 409);
      }
      return connection.bundle;
    }
    const bundle = pendingBundle(project);
    pairingEdits.add(key);
    try {
      function assertCurrent() {
        if (pendingBundle(currentProject()) !== bundle) {
          throw integrationError('此配对已变更，请重新选择。', 409);
        }
      }
      const result = await stageTestWorkspace({ dataDirectory, provider, bundle, assertCurrent });
      if (provider === 'antigravity') {
        assertCurrent();
        bridge.noteAntigravityInstallation(project.id, nodeId, bundle, { workspace: result.workspace });
      }
      return result;
    } finally {
      pairingEdits.delete(key);
    }
  }

  function antigravityBundle(project, nodeId) {
    if (connectionNode(project, nodeId, { pending: true })?.provider !== 'antigravity') {
      throw integrationError('请选择当前项目的反重力配对。', 404);
    }
    const connection = bridge.list(project.id).find(item => item.nodeId === nodeId && item.provider === 'antigravity');
    if (!connection?.guardRequired || !connection.pluginName || !bundlePath(connection.bundle)
      || (!connection.pluginSeen && (!connection.registration || connection.registration.expired))) {
      throw integrationError('当前反重力配对已失效，请重新生成插件。', 409);
    }
    return connection.bundle;
  }

  async function setAntigravityWorkspace(project, { currentProject, pickFolder }) {
    const projectId = project.id;
    if (workspaceEdits.has(projectId)) throw integrationError('正在选择本项目的反重力工作区，请稍后再试。', 409);
    workspaceEdits.add(projectId);
    try {
      const selected = await pickFolder();
      if (!selected) return { canceled: true };
      const workspace = await validateAntigravityWorkspace(selected);
      if (currentProject().id !== projectId) throw integrationError('当前项目已变更，请重新选择工作区。', 409);
      if (!rememberableWorkspace(workspace)) throw integrationError('请选择本项目的实际工作区。', 409);
      const previous = antigravityWorkspaces.get(projectId);
      antigravityWorkspaces.set(projectId, workspace);
      try { writeRegistry(persistedRecords); }
      catch (error) {
        if (previous) antigravityWorkspaces.set(projectId, previous);
        else antigravityWorkspaces.delete(projectId);
        console.error('无法保存项目的反重力工作区。', error.code || error.name);
        throw integrationError('无法保存项目的反重力工作区，请检查画布数据目录后重试。', 409);
      }
      if (previous !== workspace) antigravityPairing.cancel(projectId);
      return { workspace };
    } finally {
      workspaceEdits.delete(projectId);
    }
  }

  async function configureAntigravity(project, nodeId, action, { currentProject, pickFolder }) {
    const key = project.id + '/' + nodeId;
    const sidecar = action === 'antigravity-sidecar';
    const reuse = action === 'antigravity-use-workspace';
    if (pairingEdits.has(key) || (sidecar && installingAntigravitySidecar)) {
      throw integrationError('正在修改反重力配对，请稍后重试。', 409);
    }
    const bundle = antigravityBundle(project, nodeId);
    const shared = antigravityConnectors.get(bundle);
    if (shared && !sidecar) throw integrationError('请在项目设置中为新的反重力配对选择工作区。',409);
    const remembered = reuse ? antigravityWorkspaces.get(project.id) : undefined;
    if (reuse && !remembered) throw integrationError('本项目还没有可沿用的反重力工作区，请先选择一次工作区。', 409);
    const assertCurrent = () => {
      const current = currentProject();
      if (current.id !== project.id || antigravityBundle(current, nodeId) !== bundle) {
        throw integrationError('此反重力配对已变更，请重新选择。', 409);
      }
      if (reuse && antigravityWorkspaces.get(project.id) !== remembered) {
        throw integrationError('项目记住的反重力工作区已改变，请重试。', 409);
      }
    };
    pairingEdits.add(key);
    if (sidecar) installingAntigravitySidecar = bundle;
    try {
      const options = { dataDirectory, bundle, assertCurrent };
      if (sidecar) {
        const result = await installAntigravitySidecar({ ...options, home: antigravityHome });
        if (shared) {
          if (!shared.sidecarInstalled) {
            shared.sidecarInstalled = true;
            try { writeRegistry(persistedRecords); }
            catch (error) { delete shared.sidecarInstalled; throw error; }
          }
          sidecarSetupErrors.delete(bundle);
        } else bridge.noteAntigravityInstallation(project.id, nodeId, bundle, { sidecarInstalled: true });
        return result;
      }
      const workspace = reuse ? remembered : await pickFolder();
      if (!workspace) return { canceled: true };
      assertCurrent();
      let result;
      try {
        result = await installAntigravityWorkspace({ ...options, workspace });
      } catch (error) {
        if (!reuse) throw error;
        throw integrationError('无法沿用上次的反重力工作区。' + error.message, error.status || 409);
      }
      assertCurrent();
      const previous = antigravityWorkspaces.get(project.id);
      const changed = !reuse && rememberableWorkspace(result.workspace) && previous !== result.workspace;
      if (changed) antigravityWorkspaces.set(project.id, result.workspace);
      try {
        bridge.noteAntigravityInstallation(project.id, nodeId, bundle, { workspace: result.workspace }, changed);
      } catch (error) {
        if (changed) {
          if (previous) antigravityWorkspaces.set(project.id, previous);
          else antigravityWorkspaces.delete(project.id);
        }
        throw error;
      }
      return result;
    } catch (error) {
      if (shared && sidecar) sidecarSetupErrors.set(bundle, error.status ? error.message : '无法保存自动派发配置。请稍后重试。');
      throw error;
    } finally {
      pairingEdits.delete(key);
      if (sidecar) installingAntigravitySidecar = undefined;
    }
  }

  async function prepareAntigravityDispatch(id, nodeId, currentProject) {
    const pair = bridge.list(id).find(item => item.nodeId === nodeId);
    const bundle = pair?.bundle;
    if (!bundle || bridge.sharedSidecarOnline(bundle) || antigravityConnectors.get(bundle)?.sidecarInstalled) return;
    try {
      await configureAntigravity(currentProject(),nodeId,'antigravity-sidecar',{ currentProject });
    } catch (error) {
      // 自动派发的安装失败只影响派发，已明确同意的会话仍然有效。
      const message = sidecarSetupErrors.get(bundle) || (error.status ? error.message : '无法准备自动派发。请稍后重试。');
      sidecarSetupErrors.set(bundle,message);
      return { sidecarSetupError:message };
    }
  }

  function requireParticipants(project, originId) {
    const participants = workflowParticipants(project, originId);
    if (!participants.length) throw integrationError('请选择需要发起的会话节点。');
    for (const node of participants) {
      try { bridge.assertIdle(project.id, sessionReference(node), node.provider, { requireGuard: true }); }
      catch (error) { throw integrationError('「' + node.title + '」尚未就绪。' + error.message, error.status || 409); }
    }
  }

  function projectWithSessionTitles(project) {
    if (!Array.isArray(project.nodes)) return project;
    let changed = false;
    const nodes = project.nodes.map(node => {
      const title = node?.type === 'session' && bridge.registeredTitle(project.id, node);
      if (!title || title === node.title) return node;
      changed = true;
      return { ...node, title };
    });
    return changed ? { ...project, nodes } : project;
  }

  function bundlePath(bundle) {
    return typeof bundle === 'string' && /^(?:codex|antigravity)-[0-9a-f-]{36}$/u.test(bundle)
      ? path.join(bundles, bundle) : null;
  }

  function entries(projectId) {
    return bridge.list(projectId).map(({ bundle, ...connection }) => {
      const directory = bundlePath(bundle);
      return {
        ...connection,
        ...(connection.sharedAntigravity && antigravityConnectors.get(bundle)?.sidecarInstalled && { sidecarInstalled:true }),
        ...(connection.sharedAntigravity && installingAntigravitySidecar === bundle && { sidecarPreparing:true }),
        ...(connection.sharedAntigravity && sidecarSetupErrors.has(bundle) && { sidecarSetupError:sidecarSetupErrors.get(bundle) }),
        directory: directory && existsSync(directory) ? directory : undefined,
      };
    });
  }

  function list(projectId) {
    return entries(projectId).filter(connection => !connection.roster || connection.pluginSeen);
  }

  function invitations(projectId) {
    return entries(projectId).filter(connection => connection.roster && !connection.pluginSeen)
      .map(({ nodeId, provider, registration, directory, pluginName, marketplaceName, sidecarName, sidecarId, guardRequired,
        workspace, sidecarInstalled, pluginSeen, sidecarSeen }) =>
        ({ nodeId, provider, registration, directory, pluginName, marketplaceName, sidecarName, sidecarId, guardRequired, roster:true,
          ...(provider === 'antigravity' && { workspace, sidecarInstalled, pluginSeen, sidecarSeen }),
        }));
  }

  async function setupDirectory(projectId, nodeId) {
    const entry = bridge.list(projectId).find(item => item.nodeId === nodeId);
    const directory = bundlePath(entry?.bundle);
    const target = directory && await fs.realpath(directory).catch(() => null);
    const parent = target && await fs.realpath(bundles).catch(() => null);
    if (!target || path.dirname(target) !== parent) {
      throw integrationError('找不到此会话的配对包，请重新生成。', 404);
    }
    return target;
  }

  function releaseProject(projectId) {
    const workspace = antigravityWorkspaces.get(projectId);
    antigravityWorkspaces.delete(projectId);
    try { bridge.releaseProject(projectId, Boolean(workspace)); }
    catch (error) {
      if (workspace) antigravityWorkspaces.set(projectId, workspace);
      throw error;
    }
    codexPairing.cancel(projectId);
    antigravityPairing.cancel(projectId);
  }

  function probe(project, nodeId) {
    const node = connectionNode(project, nodeId);
    if (!node) throw integrationError('请选择已连接的会话。', 404);
    return bridge.probe(project.id, node);
  }

  return {
    prepare, invite, prepareIdentity, createTestWorkspace, configureAntigravity, rebindCodex, requireParticipants, list, invitations,
    connectionNode, setupDirectory, probe, cancelProbe: bridge.cancelProbe,
    antigravityWorkspace: projectId => antigravityWorkspaces.get(projectId), setAntigravityWorkspace,
    startPairing, pairingSetup, updatePairingPlugin, pairingState:codexPairing.state, requestPairing:codexPairing.request,
    decidePairing:codexPairing.decide, cancelPairing:codexPairing.cancel,
    startAntigravityPairing, antigravityPairingState:antigravityPairing.state, requestAntigravityPairing:antigravityPairing.request,
    decideAntigravityPairing:antigravityPairing.decide, cancelAntigravityPairing:antigravityPairing.cancel, prepareAntigravityDispatch,
    pendingPromptImports:bridge.pendingPromptImports, acknowledgePromptImport:bridge.acknowledgePromptImport,
    disconnect: bridge.disconnect, renameSession: bridge.renameSession, projectWithSessionTitles,
    releaseProject, reconcileProject: bridge.reconcileProject, close: bridge.close,
    confirmRegistration: bridge.confirmRegistration, guardTurn: bridge.guardTurn, authorizeTool: bridge.authorizeTool,
    requestStart: bridge.requestStart, pendingStart: bridge.pendingStart, dismissStart: bridge.dismissStart,
    transports: { codex: bridge.transport('codex'), antigravity: bridge.transport('antigravity') },
    wake: bridge.pollWake, startWake: bridge.startWake, wakeReport: bridge.wakeReport, wakeFailed: bridge.wakeFailed,
    rpc: (authorization, message) => handlePluginRpc(bridge, authorization, message),
  };
}
