const fs = require('node:fs/promises');
const path = require('node:path');

const canvasPlugin = 'canvas-codex-bridge';
const bundlePattern = /^codex-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

async function codexPluginUrl(dataDirectory, { pluginName, marketplacePath }) {
  const invalid = () => Object.assign(new Error('找不到此会话当前的 Codex 配对插件，请重新生成。'), { status: 404 });
  if (pluginName !== canvasPlugin || typeof marketplacePath !== 'string' || !path.isAbsolute(marketplacePath)) {
    throw invalid();
  }
  const [bundles, bundle, ...location] = path.relative(dataDirectory, marketplacePath).split(path.sep);
  if (bundles !== '插件配置' || !bundlePattern.test(bundle) || location.join('/') !== '.agents/plugins/marketplace.json') {
    throw invalid();
  }
  try {
    const root = path.join(await fs.realpath(dataDirectory), bundles, bundle);
    const plugin = path.join(root, 'plugins', canvasPlugin);
    const [marketplace, actualPlugin, marketInfo, pluginInfo] = await Promise.all([
      fs.realpath(marketplacePath), fs.realpath(plugin), fs.lstat(marketplacePath), fs.lstat(plugin),
    ]);
    if (path.relative(path.join(root, ...location), marketplace) || path.relative(plugin, actualPlugin)
      || !marketInfo.isFile() || !pluginInfo.isDirectory()) {
      throw invalid();
    }
    const url = new URL('codex://plugins/' + canvasPlugin);
    url.searchParams.set('marketplacePath', marketplace);
    return url.href;
  } catch {
    throw invalid();
  }
}

module.exports = { codexPluginUrl };
