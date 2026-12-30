import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import codexLink from '../src/desktop/codex-plugin-link.cjs';

const pluginName = 'canvas-codex-bridge';

test('Codex 桌面跳转只取固定生成目录中的本机插件清单', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-codex-link-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const dataDirectory = path.join(directory, '验收 数据 #&');
  const bundle = path.join(dataDirectory, '插件配置', 'codex-01234567-0123-0123-0123-0123456789ab');
  const plugins = path.join(bundle, 'plugins');
  const marketDirectory = path.join(bundle, '.agents', 'plugins');
  const marketplacePath = path.join(marketDirectory, 'marketplace.json');
  await fs.mkdir(path.join(plugins, pluginName), { recursive: true });
  await fs.mkdir(marketDirectory, { recursive: true });
  await fs.writeFile(marketplacePath, '{}');

  const selection = { pluginName, marketplacePath };
  const url = new URL(await codexLink.codexPluginUrl(dataDirectory, selection));
  assert.equal(url.protocol, 'codex:');
  assert.equal(url.hostname, 'plugins');
  assert.equal(url.pathname, '/' + pluginName);
  assert.equal(url.searchParams.get('marketplacePath'), await fs.realpath(marketplacePath));
  assert.equal(url.hash, '');
  await assert.rejects(codexLink.codexPluginUrl(directory, selection), { status: 404 });
  await assert.rejects(codexLink.codexPluginUrl(dataDirectory, { ...selection, pluginName: 'another-plugin' }), { status: 404 });

  const renamed = path.join(directory, 'outside-plugins');
  await fs.rename(plugins, renamed);
  await fs.symlink(renamed, plugins, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(codexLink.codexPluginUrl(dataDirectory, selection), { status: 404 });
});
