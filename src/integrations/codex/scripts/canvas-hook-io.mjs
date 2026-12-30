import { readFile } from 'node:fs/promises';
import { request as requestHttp } from 'node:http';
import path from 'node:path';
import { stdin, stdout } from 'node:process';

const canvasMention = /^\[@[^\[\]\u0000-\u001f\u007f]{1,128}\]\(plugin:\/\/canvas-codex-bridge@canvas-local-([a-f0-9]{16})\) /u;

export function canvasCommandText(prompt, mcpServerName) {
  if (typeof prompt !== 'string') return null;
  const mention = canvasMention.exec(prompt);
  return mention && mcpServerName === 'canvas_bridge_' + mention[1] ? prompt.slice(mention[0].length) : prompt;
}

export function normalizeUuid(value) {
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
  return typeof value === 'string' && value.length === 36 && uuid.test(value) ? value.toLowerCase() : null;
}

function validOrigin(value) {
  if (typeof value !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(value)) return false;
  const port = Number(value.slice('http://127.0.0.1:'.length));
  return port > 0 && port <= 65535 && value === 'http://127.0.0.1:' + port;
}

export async function hookInput() {
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of stdin) {
      size += chunk.length;
      if (size > 1024 * 1024) return undefined;
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

export function hookOutput(value) {
  stdout.write(JSON.stringify(value) + '\n');
}

export async function readBinding(file) {
  const value = await readFile(file, 'utf8').then(JSON.parse).catch(() => null);
  return validBinding(value) ? value : null;
}

export function validBinding(value) {
  const token = value?.token;
  return typeof token === 'string' && token.length === 64 && /^[0-9a-f]{64}$/u.test(token)
    && typeof value.marker === 'string' && path.isAbsolute(value.marker) && validOrigin(value.origin);
}

export async function currentOrigin(config) {
  const status = await readFile(config.marker, 'utf8').then(JSON.parse).catch(() => null);
  return status?.app === 'collaboration-canvas' && status.desktop === true && validOrigin(status.origin)
    ? status.origin : null;
}

export function postToCanvas(origin, endpoint, token, args) {
  const body = JSON.stringify(args);
  return new Promise((resolve, reject) => {
    const request = requestHttp(origin + endpoint, {
      method: 'POST',
      agent: false,
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
      signal: AbortSignal.timeout(4500),
    }, async response => {
      if (response.statusCode !== 200) {
        response.resume();
        resolve({ status: response.statusCode });
        return;
      }
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > 4096) throw new Error('本机画布回执超过限制。');
          chunks.push(chunk);
        }
        resolve({ status: 200, receipt: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      } catch (error) {
        reject(error);
      }
    });
    request.once('error', reject);
    request.end(body);
  });
}
