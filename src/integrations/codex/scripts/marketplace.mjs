import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const pluginName = 'canvas-codex-bridge';
const templateMcpName = 'canvas_bridge';
const mcpConfigNames = ['.mcp.json', 'mcp.json'];
const skillPath = 'skills/collaboration-canvas/SKILL.md';
const generatedDirectory = /^codex-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const requiredFiles = ['plugin.json', '.codex-plugin', 'skills', 'scripts', ...mcpConfigNames];
const registrationConfig = 'scripts/canvas-registration.json';
const registrationHook = 'hooks/hooks.json';
const pairingVersion = '0.1.1';
const pluginManifest = '.codex-plugin/plugin.json';
export const codexIconPath = 'assets/canvas.png';

function supportsBlockingToolHooks(versionText) {
  if (typeof versionText !== 'string') return false;
  const reportedVersion = versionText.trim();
  // 已使用 Windows 商店版的原生宿主验证此预发布版本。
  if (reportedVersion === 'codex-cli 0.173.0-alpha.4.1') return true;
  const release = /^codex-cli (0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/u.exec(reportedVersion);
  return release !== null && (Number(release[1]) > 0 || Number(release[2]) >= 173);
}

function registrationInstructions(code, pairing) {
  if (pairing) return [
    '在画布点击「开始配对」。回到要接入的现有 Codex 会话，在输入框键入 `@协作`，选中名称为「协作」的插件标签再发送。',
    '可在标签后输入提示词正文。画布同意配对后会加入提示词节点，只有空白时只配对。',
    '返回画布核对申请，点击「同意」后会话才进入左栏。同一个插件可继续配对其他会话。',
  ];
  if (!code) return ['安装后在 Codex 中调用协作画布登记目标会话，检查画布回执。'];
  return [
    '保持独立协作画布开启，在要配对的现有 Codex 会话中单独发送下面这行。随后回到画布查看登记回执。',
    '',
    '```text',
    '协作画布确认登记 ' + code,
    '```',
  ];
}

function installationGuide(marketplaceName, mcpServerName, code, executable, blockOnFailure, pairing) {
  const program = "'" + (executable ?? '<配对时选用的 codex.exe>').replaceAll("'", "''") + "'";
  const install = pairing ? [
    '首次使用时，在 Codex 点「插件 → 添加 → 添加插件市场」，将本目录的完整路径填入「来源」，再点「添加市场」。',
    '在画布点「在 Codex 打开插件」，在 Codex 安装「协作」。已安装时可在画布点「更新协作插件」，再回 Codex 审核更新后的钩子。',
  ] : [
    '确认允许 Codex 安装本地插件后，在此目录打开 PowerShell 7。',
    ...(!executable ? ['请把下面两行的占位路径替换成配对时选用的同一个 codex.exe。'] : []),
    '',
    '```powershell',
    '& ' + program + ' plugin marketplace add .',
    '& ' + program + " plugin add '" + pluginName + '@' + marketplaceName + "'",
    '```',
    '',
    '也可以在 Codex CLI 输入 /plugins，从已登记的本地市场选择并安装协作画布。',
  ];
  return [
    '# Codex 本地市场',
    '',
    ...install,
    '',
    '启用插件后，从 Codex 桌面的「查看钩子」或「设置 → 钩子」审核并信任本配对的钩子。CLI 可输入 /hooks。',
    ...(blockOnFailure ? ['支持此设置的 Codex 宿主会在工具钩子无法启动或执行失败时停止该工具调用。这同样适用于命中钩子的普通会话，请确认客户端能够启动本机 Node.js。'] : []),
    '',
    ...registrationInstructions(code, pairing),
    '',
    '登记后，从画布「接入状态」复制发起短语，在同一个 Codex 会话中单独原样发送，再回到画布点击「选为发起会话」，将运行方式设为「真实运行」，手动点击「开始真实协作」。请求正文仅包含短语编号和当前会话 UUID。',
    pairing ? '本包的插件标识为 `' + pluginName + '@' + marketplaceName + '`。'
      : '如果从 Codex 桌面提及菜单选择插件，可以在本配对插件标签后放登记或发起短语。本包的插件标识为 `' + pluginName + '@' + marketplaceName + '`。短语放在标签后，保留原文。',
    '',
    '这个配对包的 MCP 服务名为 `' + mcpServerName + '`。安装了多个配对包时，可用此名称区分本次配对的工具。',
    '',
    '这个目录含有本机会话配对凭据，需要保存在自己的电脑上。',
    '',
    '[Codex 插件命令](https://learn.chatgpt.com/docs/cli/reference) · [本地市场格式](https://developers.openai.com/plugins/build/plugins)',
    '',
  ].join('\n');
}

async function readRegistrationCode(directory) {
  const file = await readFile(path.join(directory, registrationConfig), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (file === null) return null;
  const { code } = JSON.parse(file);
  if (typeof code !== 'string' || code.length !== 16 || !/^[0-9A-F]{16}$/u.test(code)) {
    throw new Error('Codex 自动登记编号无效。');
  }
  return code;
}

function commandHook(script, args, statusMessage) {
  const argumentsText = args.map(arg => "'" + arg + "'").join(' ');
  return {
    type: 'command',
    command: 'node "$PLUGIN_ROOT/scripts/' + script + '" ' + argumentsText,
    commandWindows: "& node (Join-Path $env:PLUGIN_ROOT 'scripts/" + script + "') " + argumentsText,
    statusMessage,
    timeout: 9,
  };
}

async function prepareHooks(directory, mcpServerName, blockOnFailure, pairing) {
  const code = pairing ? null : await readRegistrationCode(directory);
  const name = pluginManifest;
  const original = await readFile(path.join(directory, name), 'utf8');
  const manifest = JSON.parse(original);
  if (pairing) {
    manifest.version = pairingVersion;
    manifest.interface.displayName = '协作';
  }
  manifest.hooks = './' + registrationHook;
  const hooks = {
    UserPromptSubmit: [{ hooks: [
      ...(code || pairing ? [commandHook('canvas-register.mjs', [code || 'pairing', mcpServerName], '检查协作画布登记')] : []),
      commandHook('canvas-guard.mjs', [mcpServerName], '检查协作画布交付'),
    ] }],
    PreToolUse: [{ hooks: [{
      ...commandHook('canvas-guard.mjs', [mcpServerName], '核对协作回合工具'),
      ...(blockOnFailure && { onFailure: 'block' }),
    }] }],
  };
  return {
    code,
    manifest: { name, original, content: JSON.stringify(manifest, null, 2) + '\n' },
    hookContents: JSON.stringify({ hooks }, null, 2) + '\n',
  };
}

export async function refreshCodexPairingPlugin(directory) {
  if (!path.isAbsolute(directory) || !generatedDirectory.test(path.basename(directory))) {
    throw new Error('无法核对本机 Codex 配对插件目录。');
  }
  const plugin = path.join(directory, 'plugins', pluginName);
  async function localFile(relative) {
    const file = path.join(plugin, relative);
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1 || path.relative(file, await realpath(file))) {
      throw new Error('本机 Codex 配对插件包含异常文件，无法更新。');
    }
    return file;
  }
  async function replace(file, content) {
    const temporary = file + '.' + randomBytes(8).toString('hex') + '.tmp';
    await writeFile(temporary, content, { flag: 'wx' });
    try {
      await rename(temporary, file);
    } finally {
      await unlink(temporary).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }

  const manifestFile = await localFile(pluginManifest);
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  if (manifest.name !== pluginName || manifest.interface?.displayName !== '协作' || manifest.hooks !== './' + registrationHook
    || !['0.1.0', pairingVersion].includes(manifest.version)) {
    throw new Error('本机 Codex 配对插件版本或身份无法识别。');
  }
  const icon = await readFile(new URL('../' + codexIconPath, import.meta.url));
  const iconFile = path.join(plugin, codexIconPath);
  const assetRoot = path.dirname(iconFile);
  await mkdir(assetRoot).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const assetInfo = await lstat(assetRoot);
  if (!assetInfo.isDirectory() || path.relative(assetRoot, await realpath(assetRoot))) {
    throw new Error('本机 Codex 配对插件的图标目录无效。');
  }
  const priorIcon = await localFile(codexIconPath).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!priorIcon) await writeFile(iconFile, icon, { flag: 'wx' });
  else if (!(await readFile(priorIcon)).equals(icon)) await replace(priorIcon, icon);

  const upgrade = manifest.version !== pairingVersion;
  if (upgrade) {
    const [register] = await Promise.all([localFile('scripts/canvas-register.mjs'), localFile('scripts/canvas-pairing.json')]);
    await replace(register, await readFile(new URL('./canvas-register.mjs', import.meta.url)));
    manifest.version = pairingVersion;
  }
  const iconReference = './' + codexIconPath;
  if (upgrade || manifest.interface.composerIcon !== iconReference || manifest.interface.logo !== iconReference) {
    manifest.interface.composerIcon = iconReference;
    manifest.interface.logo = iconReference;
    await replace(manifestFile, JSON.stringify(manifest, null, 2) + '\n');
  }
  return pairingVersion;
}

export async function prepareCodexMarketplace(directory, { executable, versionText, pairing = false } = {}) {
  if (!path.isAbsolute(directory) || !generatedDirectory.test(path.basename(directory))) {
    throw new Error('Codex 插件目录须由协作画布新建。');
  }
  if (executable !== undefined && (typeof executable !== 'string' || /[\r\n]/u.test(executable) || !path.isAbsolute(executable))) {
    throw new Error('Codex 安装说明需要本机可执行文件的完整路径。');
  }
  const entries = await readdir(directory, { withFileTypes: true });
  const names = new Set(entries.map(entry => entry.name));
  if (entries.some(entry => !entry.isDirectory() && !entry.isFile())
    || names.has('.agents') || names.has('plugins') || !requiredFiles.every(name => names.has(name))) {
    throw new Error('Codex 插件生成目录的文件结构无效。');
  }

  const suffix = randomBytes(8).toString('hex');
  const marketplaceName = 'canvas-local-' + suffix;
  const mcpServerName = templateMcpName + '_' + suffix;
  const pluginDirectory = path.join(directory, 'plugins', pluginName);
  const metadataDirectory = path.join(directory, '.agents', 'plugins');
  const marketplacePath = path.join(metadataDirectory, 'marketplace.json');
  const manifest = {
    name: marketplaceName,
    plugins: [{
      name: pluginName,
      source: { source: 'local', path: './plugins/' + pluginName },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    }],
  };

  const mcpConfigs = await Promise.all(mcpConfigNames.map(async name => {
    const original = await readFile(path.join(directory, name), 'utf8');
    const config = JSON.parse(original);
    const servers = Object.entries(config.mcpServers);
    if (servers.length !== 1 || servers[0][0] !== templateMcpName) {
      throw new Error('Codex 插件的 MCP 模板须声明一个画布服务。');
    }
    config.mcpServers = { [mcpServerName]: servers[0][1] };
    return { name, original, content: JSON.stringify(config, null, 2) + '\n' };
  }));
  const originalSkill = await readFile(path.join(directory, skillPath), 'utf8');
  const configuredSkill = {
    name: skillPath,
    original: originalSkill,
    content: originalSkill.trimEnd() + '\n\n## 选择本配对的工具\n\n此配对包使用 MCP 服务 `'
      + mcpServerName + '`。请使用该服务提供的登记、领取和回传工具。\n',
  };
  const blockOnFailure = supportsBlockingToolHooks(versionText);
  const hooks = await prepareHooks(directory, mcpServerName, blockOnFailure, pairing);

  await mkdir(pluginDirectory, { recursive: true });
  const moved = [];
  const updated = [];
  const created = [];
  try {
    for (const { name } of entries) {
      await rename(path.join(directory, name), path.join(pluginDirectory, name));
      moved.push(name);
    }
    for (const config of [...mcpConfigs, configuredSkill, hooks.manifest]) {
      updated.push(config);
      await writeFile(path.join(pluginDirectory, config.name), config.content, 'utf8');
    }
    const declaration = path.join(pluginDirectory, registrationHook);
    await mkdir(path.dirname(declaration), { recursive: true });
    await writeFile(declaration, hooks.hookContents, { encoding: 'utf8', flag: 'wx' });
    created.push(declaration);
    await mkdir(metadataDirectory, { recursive: true });
    const guide = path.join(directory, '如何安装.md');
    await writeFile(guide, installationGuide(marketplaceName, mcpServerName, hooks.code, executable, blockOnFailure, pairing), { encoding: 'utf8', flag: 'wx' });
    created.push(guide);
    await writeFile(marketplacePath, JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    created.push(marketplacePath);
    // 当前 Windows Codex 优先选择可移植清单，该路径未加载本地登记钩子。
    await unlink(path.join(pluginDirectory, 'plugin.json'));
  } catch (error) {
    for (const name of created.reverse()) await unlink(name);
    for (const config of updated) {
      await writeFile(path.join(pluginDirectory, config.name), config.original, 'utf8');
    }
    for (const name of moved.reverse()) {
      await rename(path.join(pluginDirectory, name), path.join(directory, name));
    }
    throw error;
  }
  return { marketplaceName, marketplacePath, pluginName, pluginDirectory, mcpServerName };
}
