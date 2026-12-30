import { canvasCommandText, currentOrigin, hookInput, hookOutput, normalizeUuid, postToCanvas, readBinding } from './canvas-hook-io.mjs';

const registrationCode = /^[0-9A-F]{16}$/u;
const pairingMention = /^\[@协作\]\(plugin:\/\/canvas-codex-bridge@canvas-local-([a-f0-9]{16})\)/u;

async function requestPairing(conversationId, model, prompt) {
  const binding = await readBinding(new URL('./canvas-pairing.json', import.meta.url));
  const origin = binding && await currentOrigin(binding);
  if (!origin) return '请打开独立协作画布，点击「开始配对」，然后回到这个会话发送 @协作。';
  const { status, receipt } = await postToCanvas(origin, '/bridge/request-pairing', binding.token, {
    conversationId, ...(typeof model === 'string' && model.length <= 120 && { model }), ...(prompt && { prompt }),
  });
  if (status === 200 && receipt?.provider === 'codex' && receipt.conversationId === conversationId && receipt.requested === true) {
    return prompt ? '已提交当前 Codex 会话的配对申请和提示词。请回到协作画布确认。'
      : '已提交当前 Codex 会话的配对申请。请回到协作画布确认。';
  }
  if (status === 400 || status === 413) return '配对提示词过长或格式无效。请缩短正文后重试。';
  if (status === 410) return '当前没有有效的配对邀请。请回到协作画布点击「开始配对」。';
  if (status === 409 || status === 423) return '当前会话已有连接、已有配对申请，或项目正在运行。请回到协作画布查看。';
  return '本机画布未接受配对。请核对当前插件和画布中的配对状态。';
}

async function register(conversationId, code, model) {
  const config = await readBinding(new URL('./canvas-registration.json', import.meta.url));
  if (config?.code !== code) {
    return '本机 Codex 登记配置无效。请从协作画布重新生成并安装此配对包。';
  }

  const origin = await currentOrigin(config);
  if (!origin) {
    return '找不到运行中的独立协作画布。请打开画布后重新登记。';
  }
  const response = await postToCanvas(origin, '/bridge/register-conversation', config.token, {
    code, conversationId, ...(typeof model === 'string' && model.length <= 120 && { model }),
  });
  const receipt = response.receipt;
  if (response.status === 200 && receipt?.provider === 'codex' && receipt.conversationId === conversationId && receipt.registered === true) {
    return '当前 Codex 会话已登记到本机协作画布。';
  }
  if (response.status === 410) {
    return '此 Codex 登记编号已过期。请回到协作画布重新生成登记。';
  }
  if (response.status === 403) {
    return '当前会话或登记编号与此 Codex 配对包不匹配。请在画布中核对连接。';
  }
  if (response.status === 401 || response.status === 404) {
    return '此 Codex 登记已失效。请回到协作画布重新生成登记。';
  }
  if (response.status === 409) {
    return '此 Codex 会话与画布上的现有配对冲突。请打开画布查看当前连接状态。';
  }
  if (response.status === 423) {
    return '当前项目的真实运行尚未结束。请先结束该次运行，再重新发送这条登记短语。';
  }
  return '本机协作画布登记失败。请在画布中确认连接状态。';
}

async function main(code, mcpServerName) {
  const input = await hookInput();
  if (input?.hook_event_name !== 'UserPromptSubmit') return;
  const pairing = code === 'pairing';
  let prompt;
  if (pairing) {
    const match = typeof input.prompt === 'string' && pairingMention.exec(input.prompt);
    if (!match || mcpServerName !== 'canvas_bridge_' + match[1]) return;
    prompt = input.prompt.slice(match[0].length).trim();
    if (prompt.length > 6000) {
      hookOutput({ decision:'block', reason:'配对提示词不能超过 6000 字符。请缩短正文后重试。' });
      return;
    }
  } else if (typeof code !== 'string' || code.length !== 16 || !registrationCode.test(code)
      || canvasCommandText(input.prompt, mcpServerName) !== '协作画布确认登记 ' + code) return;

  let reason = 'Codex 未提供有效的当前会话编号。请重新打开目标会话。';
  const conversationId = normalizeUuid(input.session_id);
  if (conversationId) {
    reason = await (pairing ? requestPairing(conversationId, input.model, prompt) : register(conversationId, code, input.model)).catch(() => (
      '无法连接本机协作画布。请打开独立画布并检查此配对包后重试。'
    ));
  }
  hookOutput({ decision: 'block', reason });
}

await main(process.argv[2], process.argv[3]);
