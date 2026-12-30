export class AntigravityAdapter {
  constructor(transport) {
    this.transport = transport;
  }

  capabilities() {
    return {
      provider: 'antigravity',
      mode: 'real',
      connected: Boolean(this.transport),
      interface: 'Google Antigravity Sidecar agentapi / CLI ACP',
      connectionState: this.transport ? 'bound' : 'unconfigured',
      desktopMentionVerified: false,
      idleWakeVerified: false,
    };
  }

  async deliver(envelope, options) {
    if (envelope.to.provider !== 'antigravity') throw new Error('派发目标不是 Antigravity 会话');
    if (!this.transport) throw new Error('Antigravity 真实会话未绑定。桌面侧需要项目级 Sidecar，CLI 侧需要官方 ACP 会话。');
    return this.transport.deliver(envelope, options);
  }
}
