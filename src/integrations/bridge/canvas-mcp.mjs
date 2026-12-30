import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { stdin, stdout, stderr } from 'node:process';

const fallbackOrigin = process.env.CANVAS_BRIDGE_URL;
const marker = process.env.CANVAS_BRIDGE_MARKER;
const token = process.env.CANVAS_BRIDGE_TOKEN;
const loopback = /^http:\/\/127\.0\.0\.1:\d{4,5}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const replayableErrors = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ERR_STREAM_PREMATURE_CLOSE']);

function isUuid(value) {
  return typeof value === 'string' && value.length === 36 && uuid.test(value);
}

function canReplayCompletion(request) {
  if (request?.jsonrpc !== '2.0' || request.method !== 'tools/call' || !Object.hasOwn(request, 'id')
      || request.params?.name !== 'canvas_complete') return false;
  const args = request.params.arguments;
  return isUuid(args?.deliveryId) && isUuid(args.conversationId) && isUuid(args.guardReceipt);
}

async function currentOrigin() {
  if (!marker) return fallbackOrigin;
  const status = JSON.parse(await readFile(marker, 'utf8'));
  if (status.desktop !== true || status.app !== 'collaboration-canvas' || !loopback.test(status.origin)) {
    throw new Error('没有发现运行中的独立协作画布。');
  }
  return status.origin;
}

function sendRpc(origin, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(origin + '/mcp', {
      method: 'POST',
      agent: false,
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    }, async response => {
      try {
        if (response.statusCode === 202 || response.statusCode === 204) {
          response.resume();
          resolve(null);
          return;
        }
        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error('协作画布暂未接通。'));
          return;
        }
        const chunks = [];
        let received = 0;
        for await (const chunk of response) {
          received += chunk.length;
          if (received > 600_000) throw new Error('返回内容过长。');
          chunks.push(chunk);
        }
        if (!response.complete) throw Object.assign(new Error('协作画布回执传输中断。'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(error);
      }
    });
    const deadline = setTimeout(() => {
      request.destroy(Object.assign(new Error('连接协作画布超时。'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    request.once('error', reject);
    request.once('close', () => clearTimeout(deadline));
    request.end(body);
  });
}

async function sendWithReceiptRecovery(origin, body, request) {
  if (!canReplayCompletion(request)) return sendRpc(origin, body, 7000);
  try { return await sendRpc(origin, body, 3500); }
  catch (error) {
    // 只用原地址、原请求和原证明确认已经收到的回传。
    if (!replayableErrors.has(error?.code)) throw error;
    return sendRpc(origin, body, 3500);
  }
}

if ((!loopback.test(fallbackOrigin || '') && !marker) || (marker && !path.isAbsolute(marker)) || !/^[a-f\d]{64}$/u.test(token || '')) {
  stderr.write('请在协作画布中获取本机配对配置。\n');
  process.exitCode = 1;
} else {
  const lines = createInterface({ input: stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    let request;
    try {
      request = JSON.parse(line);
      const message = await sendWithReceiptRecovery(await currentOrigin(), line, request);
      if (message) stdout.write(JSON.stringify(message) + '\n');
    } catch {
      if (!request || Object.hasOwn(request, 'id')) {
        const message = request ? '协作画布连接不可用，请检查应用窗口与当前配对。' : '无法读取 MCP 请求。';
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request?.id ?? null, error: { code: -32603, message } }) + '\n');
      }
    }
  }
}
