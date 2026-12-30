import { readFile } from 'node:fs/promises';
import { postBridge, validBridgeToken } from './canvas-local-bridge.mjs';

const file = new URL('./canvas-registration.json', import.meta.url);
const statusMessage = {
  401: '配对令牌已失效，请在协作画布重新生成登记包。',
  403: '本次登记未获授权，请核对配对包和确认编号。',
  409: '此配对已登记到另一个会话，或当前会话已被配对。',
  410: '登记编号已过期，请在协作画布重新生成登记包。',
  423: '当前项目的真实运行尚未结束。请先结束该次运行，再重新发送这条登记短语。',
};

function notice(userMessage) {
  return { injectSteps: [{ errorMessage: { userMessage } }], terminationBehavior: 'terminate' };
}

export async function confirmRegistration(code, conversationId, model) {
  let config;
  try { config = JSON.parse(await readFile(file, 'utf8')); }
  catch { return {}; }
  if (config?.code !== code) return {};
  if (!conversationId) return notice('Antigravity 尚未提供当前会话编号，请在要登记的会话中重试。');
  if (!validBridgeToken(config.token)) {
    return notice('登记包缺少有效的配对令牌，请在协作画布重新生成登记包。');
  }
  try {
    const response = await postBridge(config, '/bridge/register-conversation', {
      code, conversationId, ...(typeof model === 'string' && model.length <= 120 && { model }),
    });
    if (response.status !== 200) return notice(statusMessage[response.status] || '登记未完成，请在协作画布查看状态后重试。');
    const result = response.json;
    if (result?.registered !== true || result.provider !== 'antigravity' || result.conversationId !== conversationId) {
      return notice('协作画布返回的登记回执无效，请查看连接状态。');
    }
    return notice('当前 Antigravity 会话已登记，请返回协作画布查看连接。');
  } catch {
    return notice('无法确认登记结果，请确认独立协作画布已启动并查看连接状态。');
  }
}
