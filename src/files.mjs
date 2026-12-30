import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const MAX_PREVIEW = 384 * 1024;
const TEXT_EXTENSIONS = new Set(['.txt','.md','.markdown','.json','.csv','.tsv','.log','.yaml','.yml','.ini','.toml','.xml','.html','.css','.js','.mjs','.ts','.py','.c','.h','.cpp','.cs','.ps1']);
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

function validateRelative(value, emptyAllowed = false) {
  if (value === '' && emptyAllowed) return '';
  if (typeof value !== 'string' || !value || value.length > 350) throw fail(400, '文件路径无效。');
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\:<>"|?*\x00-\x1f]|[. ]$/.test(part)
    || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part))) {
    throw fail(400, '请使用项目目录内的相对路径。');
  }
  return parts.join(path.sep);
}

function within(root, location) {
  const relative = path.relative(root, location);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

export async function inspectDirectory(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z]:[\\/]/.test(value)) throw fail(400, '请选择本机盘符下的完整目录。');
  const directory = await fs.realpath(value).catch(() => { throw fail(404, '找不到所选目录。'); });
  if (!(await fs.stat(directory)).isDirectory()) throw fail(400, '所选路径需要是目录。');
  return directory;
}

async function locate(root, relative, emptyAllowed = false) {
  const actualRoot = await inspectDirectory(root);
  const location = await fs.realpath(path.join(actualRoot, validateRelative(relative, emptyAllowed)))
    .catch(() => { throw fail(404, '目录或文件已移动，或暂时不可访问。'); });
  if (!within(actualRoot, location)) throw fail(403, '目标位于已选目录之外。');
  return location;
}

function isText(filename) {
  return TEXT_EXTENSIONS.has(path.extname(filename).toLowerCase());
}

function digest(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function readText(location) {
  const handle = await fs.open(location, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_PREVIEW) throw fail(413, '内置编辑器支持不超过 384 KiB 的 UTF-8 文本。');
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw fail(409, '读取期间文件发生变化，请重试。');
    const content = bytes.subarray(0, bytesRead);
    let text;
    try {
      text = decoder.decode(content);
    } catch {
      throw fail(415, '当前文件不是可编辑的 UTF-8 文本。');
    }
    if (text.includes('\0')) throw fail(415, '当前文件无法在文本编辑器中打开。');
    return { text: text.replace(/^\uFEFF/, ''), revision: digest(content), bom: text.startsWith('\uFEFF'), crlf: text.includes('\r\n') };
  } finally {
    await handle.close();
  }
}

export function createFiles() {
  const writing = new Set();

  function getRoot(project) {
    if (project.directory) return inspectDirectory(project.directory);
    throw fail(409, '请先选择文件目录。');
  }

  return {
    async list(project, relative) {
      const location = await locate(await getRoot(project), relative, true);
      const handle = await fs.opendir(location);
      const entries = [];
      let truncated = false;
      for await (const entry of handle) {
        if (!entry.isDirectory() && !entry.isFile()) continue;
        if (entries.length >= 300) {
          truncated = true;
          break;
        }
        entries.push({ name: entry.name, directory: entry.isDirectory(), editable: entry.isFile() && isText(entry.name) });
      }
      entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, 'zh-CN'));
      return { relative, entries, truncated };
    },
    async read(project, relative) {
      if (!isText(relative)) throw fail(415, '在资源管理器中打开此格式。');
      const location = await locate(await getRoot(project), relative);
      return readText(location);
    },
    async write(project, { relative, text, revision, create }) {
      if (typeof relative !== 'string' || !isText(relative) || typeof text !== 'string' || text.includes('\0')) throw fail(400, '请选择 UTF-8 文本文件。');
      const root = await getRoot(project);
      const local = validateRelative(relative);
      if (create) {
        const parent = await locate(root, path.posix.dirname(relative) === '.' ? '' : path.posix.dirname(relative), true);
        const destination = path.join(parent, path.basename(local));
        const bytes = Buffer.from(text, 'utf8');
        if (bytes.length > MAX_PREVIEW) throw fail(413, '文本超过 384 KiB。');
        await fs.writeFile(destination, bytes, { flag: 'wx' }).catch(error => {
          if (error.code === 'EEXIST') throw fail(409, '目录中已存在同名文件。');
          throw error;
        });
        return { revision: digest(bytes) };
      }

      const destination = await locate(root, relative);
      const key = destination.toLowerCase();
      if (writing.has(key)) throw fail(409, '该文件有写入正在进行，请刷新后重试。');
      writing.add(key);
      const pending = path.join(path.dirname(destination), '.collab-' + randomUUID() + '.tmp');
      try {
        const current = await readText(destination);
        if (current.revision !== revision) throw fail(409, '磁盘上的版本已变化。请保留本次草稿，重新打开文件核对。');
        const requested = current.crlf ? text.replace(/\r?\n/g, '\r\n') : text;
        const bytes = Buffer.from((current.bom ? '\uFEFF' : '') + requested, 'utf8');
        if (bytes.length > MAX_PREVIEW) throw fail(413, '文本超过 384 KiB。');
        await fs.writeFile(pending, bytes, { flag: 'wx' });
        if ((await readText(destination)).revision !== revision) throw fail(409, '磁盘上的版本已变化。请重新打开文件核对。');
        await fs.rename(pending, destination);
        return { revision: digest(bytes) };
      } finally {
        writing.delete(key);
        await fs.unlink(pending).catch(() => {});
      }
    }
  };
}
