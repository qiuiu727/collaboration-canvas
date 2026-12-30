export class CodexAdapter {
  constructor(transport) {
    this.transport = transport;
  }

  capabilities() {
    return {
      provider: 'codex',
      mode: 'real',
      connected: Boolean(this.transport),
      interface: 'Codex App Server',
      connectionState: this.transport ? 'bound' : 'unconfigured',
      desktopMentionVerified: false,
      idleWakeVerified: false,
    };
  }

  async deliver(envelope, options) {
    if (envelope.to.provider !== 'codex') throw new Error('派发目标不是 Codex 会话');
    if (!this.transport) throw new Error('Codex 真实会话未绑定。本机 App Server 的隔离检查与桌面会话接入是两项能力。');
    return this.transport.deliver(envelope, options);
  }
}
