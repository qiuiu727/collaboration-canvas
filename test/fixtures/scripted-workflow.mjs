import { setTimeout as wait } from 'node:timers/promises';

class ScriptedAdapter {
  constructor(provider, delayMs) {
    this.provider = provider;
    this.delayMs = delayMs;
  }

  capabilities() {
    return { provider: this.provider, mode: 'real', connected: true, realSession: true };
  }

  async deliver(envelope, { signal, onReceived, onProcessing } = {}) {
    if (envelope.to.provider !== this.provider) throw new Error('派发目标与会话适配器不一致');
    await wait(Math.min(220, Math.ceil(this.delayMs / 4)), undefined, { signal });
    onReceived?.();
    await wait(Math.min(280, Math.ceil(this.delayMs / 3)), undefined, { signal });
    onProcessing?.();
    await wait(this.delayMs, undefined, { signal });
    const role = envelope.to.title;
    const work = envelope.context?.goal || '';
    const previous = typeof envelope.previous === 'string'
      ? envelope.previous
      : envelope.previous?.text;
    switch (envelope.kind) {
      case 'brief':
        return { text: `${role} 已提取目标和提示词，根据箭头分派各会话的工作。` };
      case 'prompt':
        return { text: role + ' 已接收原始提示词，并将其纳入本次协作。' };
      case 'compose': {
        const { downstream: target, template, projectSummary, promptNotes, scope } = envelope.context;
        const text = [
          '请' + target.title + '完成以下任务，并提交方案与待确认事项。',
          work && '项目目标：' + work,
          target.role && '你的分工：' + target.role,
          template && '本轮要求：\n' + template,
          projectSummary && '项目摘要：\n' + projectSummary,
          promptNotes && '连入的提示词：\n' + promptNotes,
          previous && '参考上游已完成的工作：\n' + previous,
          scope && '权限范围：' + scope,
        ].filter(Boolean).join('\n\n');
        return { text };
      }
      case 'dispatch': {
        const question = this.provider === 'antigravity'
          ? '本轮雏形优先覆盖哪个使用场景？两套方案是否都需要标出用户的操作路径？'
          : '本轮先明确范围：优先保留哪条主操作路径？交付时是否需要同时说明取舍？';
        return { text: question, question };
      }
      case 'question':
        return { text: '优先覆盖第一次进入项目的场景。保留主操作路径，按相同标准描述备选方案的取舍，交付文字结构和低保真线框。' };
      case 'answer':
        return { text: [
          '方案 A｜列表：顶部保留当前目标与主操作，任务按进度纵向排列，点一行进入详情。',
          '方案 B｜卡片：首屏用卡片呈现各阶段与负责人，点卡片进入对应操作。',
          '建议首版使用列表，主要操作路径为打开项目 → 识别当前任务 → 查看详情；卡片可用于阶段总览。',
        ].join('\n') };
      case 'return':
        return { text: previous || `${role} 已接收方案回传。` };
      case 'route':
        return { text: JSON.stringify({ edgeId: null }) };
      case 'review':
        return { text: JSON.stringify({ decision: 'complete', output: '隔离验收：成品已符合完成标准。\n交付正文保留两行。' }) };
      case 'guidance':
        return { text: role + ' 已处理用户追加引导。' };
      case 'summary': {
        const conclusion = work
          ? `已围绕「${work}」完成分工、回问、回复与方案汇总。`
          : '已汇总分工结果及回问后的边界。';
        const summary = [
          conclusion,
          previous || '已收齐本轮参与会话的结果。',
          '验收建议：用首次进入项目的路径检查入口、任务状态和详情是否一目了然。',
        ].join('\n\n');
        return { text: summary, summary };
      }
      default:
        throw new Error(`不支持的测试消息：${envelope.kind}`);
    }
  }
}

export function createScriptedAdapters({ delayMs = 16 } = {}) {
  return {
    codex: new ScriptedAdapter('codex', delayMs),
    antigravity: new ScriptedAdapter('antigravity', delayMs),
  };
}

export function scriptedCanvas() {
  const goal = '完成首页交互雏形';
  return {
    name: '界面设计示例',
    goal,
    context: '首版已经确定以项目为入口。重点是让第一次使用的人找到当前任务和详情。',
    nodes: [
      { id: 'goal', type: 'goal', x: 36, y: 67, title: '项目目标', text: goal },
      { id: 'prompt', type: 'prompt', x: 36, y: 285, title: '提示词', text: '分别设计列表式与卡片式首页。对比信息层级和用户操作路径，交付文字结构与低保真草图。' },
      { id: 'codex', type: 'session', x: 349, y: 172, title: 'Codex', text: '统筹目标、拆分任务、回答设计范围问题并汇总。', provider: 'codex' },
      { id: 'antigravity', type: 'session', x: 662, y: 172, title: '反重力', text: '负责首页设计雏形，给出两套布局及操作路径。', provider: 'antigravity' },
    ],
    edges: [
      { id: 'goal-codex', from: 'goal', to: 'codex' },
      { id: 'prompt-codex', from: 'prompt', to: 'codex' },
      { id: 'codex-antigravity', from: 'codex', to: 'antigravity' },
    ],
  };
}
