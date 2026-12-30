import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const bundlePattern = /^antigravity-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const originalName = 'collab-canvas';

function installationGuide({ pluginName, sidecarName, sidecarId, mcpServerName }) {
  const runtime = '~/.gemini/antigravity/sidecar_data/';
  const standaloneData = runtime + sidecarName;
  const pluginData = runtime + sidecarId;
  const pluginDirectory = '~/.gemini/config/plugins/' + pluginName + '/';
  return [
    '', '## 本配对包的安装位置', '',
    '此配对包对应生成它的画布节点。获得安装授权后，同一配对只启用下列一种 Sidecar。切换时先停用旧实例，再启用新实例。', '',
    '### 首选方式 · 项目级插件与独立 Sidecar', '',
    '1. **项目插件** · 在画布创建隔离工作区，或在获准的测试工作区使用 `.agents/plugins/' + pluginName + '/` 加载本包的项目级插件。插件的钩子和 MCP 随工作区生效。',
    '2. **安装独立 Sidecar** · 从同一导出包只复制 `sidecars/' + sidecarName + '/` 到 `~/.gemini/config/sidecars/' + sidecarName + '/`，其中包含 `sidecar.json` 和 `worker.mjs`。独立 Sidecar 的标识是目录名 `' + sidecarName + '`。',
    '3. **先放配对数据** · 将本包的 `canvas-wake.json` 放到 `' + standaloneData + '/data/canvas-wake.json`。',
    '4. **再启用 Sidecar** · 在 `~/.gemini/config/config.json` 的 `sidecars` 对象中，将 `' + sidecarName + '` 条目的 `enabled` 设为 `true`。日志位于 `' + standaloneData + '/logs/`，调用记录位于 `' + standaloneData + '/events/`。', '',
    '### 兼容方式 · 随全局插件安装 Sidecar', '',
    '1. **全局插件** · 获准在全部工作区启用插件时，将含有 `sidecars/' + sidecarName + '/` 的完整插件安装到 `' + pluginDirectory + '`。Sidecar 目录为 `' + pluginDirectory + 'sidecars/' + sidecarName + '/`，标识为 `' + sidecarId + '`。',
    '2. **先放配对数据** · 将本包的 `canvas-wake.json` 放到 `' + pluginData + '/data/canvas-wake.json`。',
    '3. **再启用 Sidecar** · 在 `~/.gemini/config/config.json` 的 `sidecars` 对象中，将 `' + sidecarId + '` 条目的 `enabled` 设为 `true`。日志位于 `' + pluginData + '/logs/`，调用记录位于 `' + pluginData + '/events/`。', '',
    '两种方式使用同一配对包的 MCP 服务 `' + mcpServerName + '`。如数据目录尚未建立，可按对应路径创建。',
    '',
  ].join('\n');
}

function connectorGuide() {
  return [
    '# 协作',
    '',
    '此插件用于当前反重力工作区。同一工作区可以用它为多个会话提交配对申请。',
    '',
    '1. 在协作画布打开「会话接入」，选择「反重力」并开始配对。首次使用时，按画布界面提示在对应的反重力项目启用插件。',
    '2. 打开要接入的对话，发送 `@协作`。可在提及后的空白处继续输入提示词。配对时仅提交当前会话编号、模型、工作区和主动填写的提示词。',
    '3. 回到画布查看待确认的申请，点击「同意」后，会话即出现在左栏。需要自动派发时，可在会话卡片中启用唤醒并发送测试消息。',
    '',
    '接到画布派发后，插件核对当前会话和交付编号，只为当前交付的领取和回传工具申请回执。配对文件保留在本机。',
    '',
  ].join('\n');
}

export async function prepareAntigravityBundle(directory, { bundleId, pairingConnector = false }) {
  if (typeof bundleId !== 'string' || !bundlePattern.test(bundleId)) throw new TypeError('Antigravity 配对包标识无效。');
  const suffix = createHash('sha256').update(bundleId).digest('hex').slice(0, 16);
  const pluginName = 'canvas-' + suffix;
  const mcpKey = 'c' + suffix;
  const sidecarName = 'canvas-wake-' + suffix;
  const names = { pluginName, mcpServerName: pluginName + '_' + mcpKey, sidecarName, sidecarId: pluginName + '/' + sidecarName };

  const manifestPath = join(directory, 'plugin.json');
  const mcpPath = join(directory, 'mcp_config.json');
  const hooksPath = join(directory, 'hooks.json');
  const readmePath = join(directory, 'README.md');
  const skillPath = join(directory, 'skills', originalName);
  const rulePath = join(directory, 'rules', originalName + '.md');
  const sidecarPath = join(directory, 'sidecars', 'canvas-wake');
  const [manifestText, mcpText, hooksText, readme, skill, rule, sidecarText] = await Promise.all(
    [manifestPath, mcpPath, hooksPath, readmePath, join(skillPath, 'SKILL.md'), rulePath, join(sidecarPath, 'sidecar.json')]
      .map(file => readFile(file, 'utf8')),
  );
  const manifest = JSON.parse(manifestText);
  const mcp = JSON.parse(mcpText);
  const hooks = JSON.parse(hooksText);
  const sidecar = JSON.parse(sidecarText);
  if (manifest.name !== originalName || !mcp.mcpServers?.canvas || Object.keys(mcp.mcpServers).length !== 1
      || !hooks['canvas-session'] || Object.keys(hooks).length !== 1 || !skill.includes('name: ' + originalName)) {
    throw new Error('Antigravity 配对包的插件模板无效。');
  }
  const saveJson = (file, object) => writeFile(file, JSON.stringify(object, null, 2) + '\n', 'utf8');
  const newSkill = join(directory, 'skills', pluginName);
  const newRule = join(directory, 'rules', pluginName + '.md');
  const newSidecar = join(directory, 'sidecars', sidecarName);
  const mcpServer = mcp.mcpServers.canvas;
  if (pairingConnector) {
    mcpServer.enabledTools = ['canvas_claim', 'canvas_complete'];
    delete mcpServer.tools.canvas_register;
  }
  const resolvedSkill = pairingConnector
    ? skill.replace('登记当前 Antigravity 会话，处理本机协作画布发来的任务，并把结果或回问送回画布。',
      '处理本机协作画布发来的任务，并把结果或回问送回画布。')
      .replace(/^用户明确要求登记当前会话时[^\n]+/mu, '接入新会话时，在画布开始配对，在本对话发送 `@协作`，然后回到画布确认申请。')
    : skill;
  const resolvedRule = pairingConnector
    ? rule.replace('通过 @collab-canvas 选择协作画布规则，使用 /collab-canvas 显式调用技能。', '处理本机协作画布派发的任务。')
      .replace('执行用户明确要求的登记或任务处理。登记用 `canvas_register`。', '处理已通过画布派发的任务。')
    : rule;
  await Promise.all([rename(skillPath, newSkill), rename(rulePath, newRule), rename(sidecarPath, newSidecar)]);
  await Promise.all([
    saveJson(manifestPath, { ...manifest, name: pluginName, ...(pairingConnector ? {
      displayName: '协作', version: '0.2.0', description: '将当前反重力会话接入本机协作画布，领取并回传指定任务。',
      suggestedPrompts: ['@协作'],
    } : {
      displayName: '协作画布 · ' + suffix.slice(0, 6),
      suggestedPrompts: manifest.suggestedPrompts?.map(prompt => prompt.replace('/' + originalName, '/' + pluginName)),
    }) }),
    saveJson(mcpPath, { ...mcp, mcpServers: { [mcpKey]: mcpServer } }),
    saveJson(hooksPath, { ['canvas-session-' + suffix]: hooks['canvas-session'] }),
    saveJson(join(newSidecar, 'sidecar.json'), { ...sidecar, display_name: '协作画布唤醒 · ' + suffix.slice(0, 6) }),
    writeFile(join(newSkill, 'SKILL.md'), resolvedSkill.replace('name: ' + originalName, 'name: ' + pluginName), 'utf8'),
    writeFile(newRule, resolvedRule.replaceAll(originalName, pluginName), 'utf8'),
    writeFile(join(directory, 'scripts', 'canvas-route.mjs'), 'export const bundleRoute = Object.freeze('
      + JSON.stringify({ ...names, ...(pairingConnector && { pairingConnector: true }) }) + ');\n', 'utf8'),
    writeFile(readmePath, pairingConnector ? connectorGuide()
      : readme.replace(/([/@])collab-canvas(?![a-z0-9-])/gu, '$1' + pluginName) + installationGuide(names), 'utf8'),
  ]);
  return names;
}
