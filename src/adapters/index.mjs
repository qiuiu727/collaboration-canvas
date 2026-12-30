import { CodexAdapter } from './codex.mjs';
import { AntigravityAdapter } from './antigravity.mjs';

export function createAdapters({ transports = {} } = {}) {
  return {
    codex: new CodexAdapter(transports.codex),
    antigravity: new AntigravityAdapter(transports.antigravity),
  };
}
