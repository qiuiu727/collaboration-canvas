import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';

const packageRoot = new URL('../src/integrations/antigravity-identity/', import.meta.url);
const hooks = JSON.parse(readFileSync(new URL('hooks.json', packageRoot), 'utf8'));
const conversationId = '00000000-0000-4000-8000-000000000001';
const command = '协作画布 显示会话编号';
const invocation = { hookEventName: 'PreInvocation', conversationId, lastUserInput: command };

function runHook(input) {
  const child = spawnSync(process.execPath, ['./scripts/show-conversation-id.mjs'], {
    cwd: packageRoot,
    encoding: 'utf8',
    input,
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test('独立身份插件只配置一个本地模型调用前钩子', () => {
  assert.deepEqual(readdirSync(packageRoot).sort(), ['README.md', 'hooks.json', 'plugin.json', 'scripts']);
  const manifest = JSON.parse(readFileSync(new URL('plugin.json', packageRoot), 'utf8'));
  assert.equal(manifest.name, 'collab-canvas-identity');
  assert.deepEqual(hooks, { 'canvas-identity': { enabled: true, PreInvocation: [{
    type: 'command', command: 'node ./scripts/show-conversation-id.mjs', timeout: 3,
  }] } });
});

test('手动查询显示宿主的当前会话 UUID 并在模型调用前终止', () => {
  assert.deepEqual(runHook(JSON.stringify({
    ...invocation,
    invocationNum: 5,
    lastUserInput: ` ${command}\r\n`,
    transcriptPath: 'missing-history.jsonl',
    workspacePaths: ['unrelated-project'],
  })), {
    injectSteps: [{ errorMessage: { userMessage: `当前 Antigravity 会话编号\n${conversationId}` } }],
    terminationBehavior: 'terminate',
  });
});

test('忽略普通消息、其他事件及无效编号', () => {
  for (const event of [
    { ...invocation, lastUserInput: `请解释“${command}”` },
    { ...invocation, lastUserInput: `@collab-canvas ${command}` },
    { ...invocation, lastUserInput: null },
    { ...invocation, hookEventName: 'PostInvocation' },
    { ...invocation, conversationId: '/tmp/history/conversation' },
    { ...invocation, conversationId: undefined },
  ]) assert.deepEqual(runHook(JSON.stringify(event)), {});
  assert.deepEqual(runHook('无效 JSON'), {});
});
