import { readFileSync } from 'node:fs';

const command = '协作画布 显示会话编号';
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;

function reply(event) {
  if (event?.hookEventName !== 'PreInvocation' || typeof event.lastUserInput !== 'string'
    || event.lastUserInput.trim() !== command || typeof event.conversationId !== 'string'
    || !uuidPattern.test(event.conversationId)) return {};

  return {
    injectSteps: [{ errorMessage: { userMessage: '当前 Antigravity 会话编号\n' + event.conversationId } }],
    terminationBehavior: 'terminate',
  };
}

try {
  process.stdout.write(JSON.stringify(reply(JSON.parse(readFileSync(0, 'utf8')))));
} catch {
  process.stdout.write('{}');
}
