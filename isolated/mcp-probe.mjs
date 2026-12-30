import { createInterface } from 'node:readline';

const tool = {
  name: 'check_project_connection',
  description: '回显隔离会话传入的验收标记。',
  inputSchema: {
    type: 'object',
    properties: { nonce: { type: 'string' } },
    required: ['nonce'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
};

for await (const line of createInterface({ input: process.stdin })) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    continue;
  }
  if (message.id === undefined) continue;
  const response = { jsonrpc: '2.0', id: message.id };
  switch (message.method) {
    case 'initialize':
      response.result = {
        protocolVersion: message.params?.protocolVersion,
        serverInfo: { name: 'collab-canvas-isolated-probe', version: '0.1.0' },
        capabilities: { tools: {} },
      };
      break;
    case 'ping':
      response.result = {};
      break;
    case 'tools/list':
      response.result = { tools: [tool] };
      break;
    case 'tools/call': {
      const params = message.params;
      const nonce = params?.arguments?.nonce;
      if (params?.name === tool.name && typeof nonce === 'string' && nonce.length <= 128) {
        response.result = { content: [{ type: 'text', text: `ACK:${nonce}` }] };
      } else {
        response.error = { code: -32602, message: '无效的隔离探测参数' };
      }
      break;
    }
    default:
      response.error = { code: -32601, message: '不支持的隔离探测方法' };
  }
  process.stdout.write(`${JSON.stringify(response)}\n`);
}
