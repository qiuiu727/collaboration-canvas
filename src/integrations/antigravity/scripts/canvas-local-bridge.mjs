import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { isAbsolute } from 'node:path';

export function validBridgeToken(token) {
  return typeof token === 'string' && token.length === 64 && /^[a-f0-9]{64}$/iu.test(token);
}

function loopback(value) {
  if (typeof value !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/?$/u.test(value)) {
    throw new Error('地址无效');
  }
  return new URL(value);
}

async function activeOrigin(config) {
  if (config.marker === undefined) return loopback(config.origin);
  if (typeof config.marker !== 'string' || !isAbsolute(config.marker)) throw new Error('状态文件路径无效');
  const marker = JSON.parse(await readFile(config.marker, 'utf8'));
  if (marker.app !== 'collaboration-canvas' || marker.desktop !== true) throw new Error('独立协作画布尚未启动');
  return loopback(marker.origin);
}

export async function postBridge(config, endpoint, data) {
  const origin = await activeOrigin(config);
  const payload = JSON.stringify(data);
  return new Promise((resolve, reject) => {
    const call = request(new URL(endpoint, origin), {
      method: 'POST',
      agent: false,
      signal: AbortSignal.timeout(1600),
      headers: {
        authorization: 'Bearer ' + config.token,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    }, async response => {
      const status = response.statusCode;
      if (status !== 200) {
        response.destroy();
        resolve({ status });
        return;
      }
      try {
        const body = [];
        let length = 0;
        for await (const chunk of response) {
          length += chunk.length;
          if (length > 4096) throw new Error('本机桥接回执太长');
          body.push(chunk);
        }
        resolve({ status, json: JSON.parse(Buffer.concat(body).toString('utf8')) });
      } catch (error) { reject(error); }
    });
    call.once('error', reject);
    call.end(payload);
  });
}
