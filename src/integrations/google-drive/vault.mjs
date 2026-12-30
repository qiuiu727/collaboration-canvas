import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { operationError, writeJson } from '../../store.mjs';

export function protectedDriveStore(directory, crypto, { validate, limit = 65536 }) {
  const filename = id => join(directory, id + '.json');
  function checkDirectory() {
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Google Drive 本机授权目录无效。');
  }

  return {
    async read(id) {
      let data;
      let handle;
      try {
        checkDirectory();
        const file = filename(id);
        if (lstatSync(file).isSymbolicLink()) throw new Error('Google Drive 本机授权文件不能是链接。');
        handle = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        const info = fstatSync(handle);
        if (!info.isFile() || info.size > limit) throw new Error('Google Drive 本机授权文件无效。');
        data = JSON.parse(readFileSync(handle, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      } finally {
        if (handle !== undefined) closeSync(handle);
      }
      if (data.version !== 1 || typeof data.protected !== 'string' || data.protected.length > limit) {
        throw new Error('Google Drive 本机授权格式无效。');
      }
      const record = JSON.parse(await crypto.decrypt(Buffer.from(data.protected, 'base64')));
      if (!validate(record)) {
        throw new Error('Google Drive 本机授权内容无效。');
      }
      return record;
    },
    async prepare(record) {
      if (!await crypto.available()) throw operationError('Windows 加密存储不可用。', 409);
      const encrypted = await crypto.encrypt(JSON.stringify(record));
      const payload = { version: 1, protected: Buffer.from(encrypted).toString('base64') };
      if (payload.protected.length + 100 > limit) throw operationError('本机 Google Drive 同步数据过大。', 413);
      return payload;
    },
    save(id, encrypted) {
      mkdirSync(directory, { recursive: true });
      checkDirectory();
      writeJson(filename(id), encrypted);
    },
    forget(id) {
      try { checkDirectory(); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      rmSync(filename(id), { force: true });
    },
  };
}
