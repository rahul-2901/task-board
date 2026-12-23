import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DeleteNotSupportedError,
  FileNotFoundError,
  InvalidGrepPatternError,
  WriteFailedError,
} from '@cursor/sdk';
import { isValidSlug } from './markdown.mjs';

const PATH_KEYS = new Set(['path', 'file_path', 'filepath', 'target_file', 'file', 'uri']);

/**
 * Virtual filesystem whose only files are `*.md` notes directly inside tasksDir.
 * Paths are absolute posix paths. Nothing outside that directory is readable or writable.
 */
export function createTasksFileSystem(tasksDir) {
  const root = path.resolve(tasksDir);
  fs.mkdirSync(root, { recursive: true });
  const realRoot = fs.realpathSync(root);

  function classify(input) {
    const posix = normalizePosix(input);
    if (posix == null) return { kind: 'invalid', posix: '/' };
    if (posix === '/') return { kind: 'root', posix: '/' };
    const name = posix.slice(1);
    if (name.includes('/') || !name.endsWith('.md')) return { kind: 'invalid', posix };
    const slug = name.slice(0, -'.md'.length);
    if (!isValidSlug(slug)) return { kind: 'invalid', posix };
    const hostPath = path.join(realRoot, name);
    if (path.dirname(hostPath) !== realRoot) return { kind: 'invalid', posix };
    return { kind: 'file', posix, name, hostPath };
  }

  function containedFile(hostPath) {
    let stat;
    try {
      stat = fs.lstatSync(hostPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    const real = fs.realpathSync(hostPath);
    if (path.dirname(real) !== realRoot) return null;
    return stat;
  }

  function taskFiles() {
    const names = fs.readdirSync(realRoot);
    const files = [];
    for (const name of names) {
      const located = classify('/' + name);
      if (located.kind !== 'file') continue;
      const stat = containedFile(located.hostPath);
      if (!stat) continue;
      files.push({
        path: located.posix,
        size: stat.size,
        hostPath: located.hostPath,
      });
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return files;
  }

  function readText(hostPath, posix) {
    const stat = containedFile(hostPath);
    if (!stat) throw new FileNotFoundError(posix);
    return fs.readFileSync(hostPath, 'utf8');
  }

  return {
    async *list(prefix, options = {}) {
      const located = classify(prefix);
      if (located.kind === 'file' || located.kind === 'invalid') return;
      const maxDepth = options.maxDepth;
      if (maxDepth != null && maxDepth < 1) return;
      const limit = options.limit;
      let yielded = 0;
      for (const file of taskFiles()) {
        if (excluded(file.path, options.excludes)) continue;
        if (limit != null && yielded >= limit) return;
        yielded += 1;
        yield { path: file.path, size: file.size, kind: 'file' };
      }
    },

    async stat(filePath) {
      const located = classify(filePath);
      if (located.kind === 'root') return { kind: 'directory' };
      if (located.kind !== 'file') return { kind: 'missing' };
      return containedFile(located.hostPath) ? { kind: 'file' } : { kind: 'missing' };
    },

    async *glob(pattern, dir, options = {}) {
      const located = classify(dir);
      if (located.kind === 'file' || located.kind === 'invalid') return;
      let matcher;
      try {
        matcher = globToRegExp(String(pattern || ''));
      } catch {
        return;
      }
      const base = located.posix === '/' ? '' : located.posix;
      const limit = options.limit;
      let yielded = 0;
      for (const file of taskFiles()) {
        if (!file.path.startsWith(base === '' ? '/' : base + '/')) continue;
        const relative = base === '' ? file.path.slice(1) : file.path.slice(base.length + 1);
        if (!matcher.test(relative)) continue;
        if (limit != null && yielded >= limit) return;
        yielded += 1;
        yield { path: file.path, size: file.size, kind: 'file' };
      }
    },

    async read(filePath) {
      const located = classify(filePath);
      if (located.kind !== 'file') throw new FileNotFoundError(located.posix || '/');
      return readText(located.hostPath, located.posix);
    },

    async *grep(query) {
      const pattern = query && query.pattern != null ? String(query.pattern) : '';
      let regex;
      try {
        regex = new RegExp(pattern, query && query.caseInsensitive ? 'i' : '');
      } catch {
        throw new InvalidGrepPatternError(pattern, '/');
      }
      const scoped = classify(query && query.path);
      const files = [];
      if (!query || query.path == null || query.path === '' || query.path === '/') {
        files.push(...taskFiles());
      } else if (scoped.kind === 'file') {
        const stat = containedFile(scoped.hostPath);
        if (stat) files.push({ path: scoped.posix, size: stat.size, hostPath: scoped.hostPath });
      }
      const glob = query && query.glob ? String(query.glob) : '';
      const nameMatcher = glob && !glob.includes('/') ? globToRegExp(glob) : null;
      let hits = 0;
      const max = query && Number.isInteger(query.maxResults) ? query.maxResults : Infinity;
      for (const file of files) {
        if (excluded(file.path, query && query.excludes)) continue;
        const base = file.path.slice(1);
        if (nameMatcher && !nameMatcher.test(base)) continue;
        const text = readText(file.hostPath, file.path);
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          if (regex.test(lines[i])) {
            yield { path: file.path, lineNumber: i + 1, line: lines[i] };
            hits += 1;
            if (hits >= max) return;
          }
        }
      }
    },

    async write(filePath, contents) {
      const located = classify(filePath);
      if (located.kind !== 'file') {
        throw new WriteFailedError(located.posix || '/', 'only task markdown files can be changed');
      }
      let text;
      if (typeof contents === 'string') {
        text = contents;
      } else if (contents instanceof Uint8Array) {
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(contents);
        } catch {
          throw new WriteFailedError(located.posix, 'write failed: ' + located.posix);
        }
      } else {
        throw new WriteFailedError(located.posix, 'write failed: ' + located.posix);
      }
      if (fs.existsSync(located.hostPath) && !containedFile(located.hostPath)) {
        throw new WriteFailedError(located.posix, 'only task markdown files can be changed');
      }
      atomicWrite(located.hostPath, text);
    },

    async delete(filePath) {
      const located = classify(filePath);
      throw new DeleteNotSupportedError(located.posix || '/');
    },
  };
}

export function findTaskPath(value, depth = 0) {
  if (depth > 6 || value == null) return '';
  if (typeof value === 'string') {
    if (value.endsWith('.md') && value.includes('/')) return value;
    return '';
  }
  if (typeof value !== 'object') return '';
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findTaskPath(item, depth + 1);
      if (found) return found;
    }
    return '';
  }
  for (const [key, child] of Object.entries(value)) {
    if (PATH_KEYS.has(key.toLowerCase()) && typeof child === 'string' && child.includes('.md')) {
      return child;
    }
  }
  for (const child of Object.values(value)) {
    const found = findTaskPath(child, depth + 1);
    if (found) return found;
  }
  return '';
}

function normalizePosix(input) {
  if (input == null || input === '' || input === '/') return '/';
  let value = String(input).replace(/\\/g, '/');
  if (!value.startsWith('/')) value = '/' + value;
  const parts = [];
  for (const part of value.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return null;
    parts.push(part);
  }
  return parts.length === 0 ? '/' : '/' + parts.join('/');
}

function excluded(filePath, excludes) {
  if (!Array.isArray(excludes) || excludes.length === 0) return false;
  const base = filePath.slice(1);
  for (const pattern of excludes) {
    const source = String(pattern || '');
    if (!source) continue;
    const matcher = globToRegExp(source.includes('/') ? source.replace(/^\//, '') : source);
    if (matcher.test(base) || (!source.includes('/') && matcher.test(base))) return true;
  }
  return false;
}

function globToRegExp(pattern) {
  let expression = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        expression += '.*';
        i += 1;
        if (pattern[i + 1] === '/') i += 1;
      } else {
        expression += '[^/]*';
      }
    } else if (char === '?') {
      expression += '[^/]';
    } else {
      expression += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp('^' + expression + '$');
}

function atomicWrite(filePath, content) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.tmp-${path.basename(filePath)}-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}
