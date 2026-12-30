export const queuedWithoutResume = '消息已进入 Codex 队列，目标会话尚未恢复。';

export function diagnoseDeliveryTimeout({
  wakeConfirmedAt, wakeOutcome, wakeDetail, guardCheckedAt, claimToolCheckedAt, claimedAt, completeToolCheckedAt,
}, { provider, requireGuard }) {
  if (claimedAt) {
    return { stage: 'reply', message: completeToolCheckedAt
      ? '画布已核对回传工具，尚未收到回传。请在客户端查看工具许可和执行结果。'
      : '目标会话已领取，尚未收到回传。请查看客户端是否在等待回传工具许可。' };
  }
  if (guardCheckedAt) {
    return { stage: 'claim', message: claimToolCheckedAt
      ? '画布已核对领取工具，尚未收到领取。请在客户端查看工具许可和执行结果。'
      : '目标回合已核对，尚未领取。请查看客户端中的领取工具和工具许可。' };
  }
  if (wakeDetail === 'queued-not-resumed') {
    return { stage: 'guard', message: queuedWithoutResume + '请确认目标会话及本机队列宿主可用。' };
  }
  if (wakeOutcome === 'accepted') {
    return requireGuard
      ? { stage: 'guard', message: '已提交唤醒请求，尚未收到目标回合核对。请确认目标会话已启用本配对包的钩子。' }
      : { stage: 'claim', message: '已提交唤醒请求，尚未收到领取。请查看目标会话是否启用了本配对包。' };
  }
  if (provider === 'antigravity' && wakeConfirmedAt && !wakeOutcome) {
    return {
      stage: 'command',
      message: '已收到 Sidecar 确认，尚未收到宿主唤醒结果。',
    };
  }
  const check = provider === 'codex' ? '请检查 Codex 与目标会话是否可用。' : '请检查反重力 Sidecar 是否已启用。';
  return { stage: 'wake', message: '尚未确认客户端受理唤醒请求。' + check };
}
