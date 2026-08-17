/**
 * dsh-workspace-enhance — node (host) half.
 *
 * Runs inside the dsh host process and exposes one generic RPC channel
 * (`/dsh-workspace-enhance`) that the browser half calls through
 * `ctx.connection.rpc.call`. Endpoints:
 *
 *   fs/root          -> host facts (cwd, home, dshHome)
 *   fs/list          -> one directory level (dirs first, files with size/mtime)
 *   fs/read          -> file content (text with size cap, images as data URLs,
 *                       binary placeholder otherwise)
 *   git/log          -> commit list of a repository directory
 *   git/show         -> one commit: meta + changed files + capped diff patch
 *   git/status       -> porcelain status (branch, ahead/behind, file changes)
 *   session/delete   -> hard-delete a session log directory under DSH_HOME
 *
 * Results use the RPC result shape ({ ok, value } / { ok: false, error });
 * errors carry a human-readable message via the 'internal' code.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import os from 'node:os';

const execFileAsync = promisify(execFile);

export const name = 'dsh-workspace-enhance';

/** Hard dependencies: the plugin stays pending until the connection service exists. */
export const inject = ['connection'];

const CHANNEL = '/dsh-workspace-enhance';

/** Text read cap: files larger than this are read partially (truncated flag). */
const TEXT_MAX_BYTES = 512 * 1024;
/** Image data-URL cap. */
const IMAGE_MAX_BYTES = 4 * 1024 * 1024;
/** Git diff patch cap returned by git/show. */
const PATCH_MAX_BYTES = 256 * 1024;
/** Max entries per directory listing. */
const LIST_MAX_ENTRIES = 2000;

const ok = (value) => ({ ok: true, value });
const err = (message) => ({
  ok: false,
  error: { code: 'internal', message: String(message), details: {} },
});

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif']);
const IMAGE_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
};

/** Extension -> highlight.js language (client side keeps the same map for rendering). */
export const LANGUAGE_BY_EXT = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
  py: 'python', java: 'java', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
  cs: 'csharp', go: 'go', rs: 'rust', rb: 'ruby', php: 'php', sql: 'sql',
  json: 'json', xml: 'xml', html: 'xml', htm: 'xml', svg: 'xml',
  css: 'css', scss: 'scss', less: 'less', md: 'markdown', markdown: 'markdown',
  yaml: 'yaml', yml: 'yaml', toml: 'toml', ini: 'ini', cfg: 'ini',
  sh: 'bash', bash: 'bash', bat: 'batch', ps1: 'powershell', kt: 'kotlin',
  swift: 'swift', lua: 'lua', diff: 'diff', patch: 'diff', dockerfile: 'dockerfile',
  dart: 'dart', r: 'r', scala: 'scala', perl: 'perl', vb: 'vbnet', fs: 'fsharp',
  vim: 'vim', conf: 'ini', env: 'ini', gradle: 'groovy', groovy: 'groovy',
};

function dshHome() {
  return process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
}

function isHidden(name) {
  return name.startsWith('.');
}

async function fsRoot() {
  return ok({
    cwd: process.cwd(),
    home: os.homedir(),
    dshHome: dshHome(),
  });
}

async function fsList(payload) {
  const target = payload && payload.path ? path.resolve(String(payload.path)) : os.homedir();
  const dirents = await fsp.readdir(target, { withFileTypes: true });
  const rows = [];
  for (const d of dirents) {
    if (rows.length >= LIST_MAX_ENTRIES) break;
    const full = path.join(target, d.name);
    let isDir = d.isDirectory();
    let size = 0;
    let mtimeMs = 0;
    try {
      const st = await fsp.stat(full);
      isDir = st.isDirectory();
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      /* unreadable entry: still list it, with zero size */
    }
    rows.push({
      name: d.name,
      path: full,
      isDir,
      hidden: isHidden(d.name),
      size,
      mtimeMs,
    });
  }
  rows.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
  return ok({
    path: target,
    entries: rows,
    truncated: rows.length >= LIST_MAX_ENTRIES,
  });
}

/** Read the first `n` bytes of a file as a Buffer. */
async function readHead(file, n) {
  const handle = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await handle.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function looksBinary(sample) {
  if (sample.length === 0) return false;
  const NUL = 0;
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === NUL) return true;
  }
  // Reject a large ratio of invalid UTF-8 sequences.
  const text = sample.toString('utf8');
  const roundTrip = Buffer.from(text, 'utf8');
  if (roundTrip.length < sample.length * 0.8) return true;
  return false;
}

function extOf(name) {
  const base = name.toLowerCase();
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1);
}

async function fsRead(payload) {
  const file = payload && payload.path ? path.resolve(String(payload.path)) : '';
  if (!file) return err('fs/read: missing path');
  const st = await fsp.stat(file);
  if (st.isDirectory()) return err(`fs/read: ${file} is a directory`);
  const name = path.basename(file);
  const ext = extOf(name);

  const sample = await readHead(file, Math.min(8192, st.size));
  if (looksBinary(sample)) {
    if (IMAGE_EXT.has(ext) && st.size <= IMAGE_MAX_BYTES && st.size > 0) {
      const data = await fsp.readFile(file);
      const mime = IMAGE_MIME[ext] ?? 'application/octet-stream';
      return ok({
        kind: 'image',
        name,
        path: file,
        size: st.size,
        mime,
        dataUrl: `data:${mime};base64,${data.toString('base64')}`,
      });
    }
    return ok({ kind: 'binary', name, path: file, size: st.size });
  }

  const truncated = st.size > TEXT_MAX_BYTES;
  const data = truncated
    ? await readHead(file, TEXT_MAX_BYTES)
    : await fsp.readFile(file);
  return ok({
    kind: 'text',
    name,
    path: file,
    size: st.size,
    truncated,
    language: LANGUAGE_BY_EXT[ext] ?? '',
    content: data.toString('utf8'),
  });
}

/** Run git inside `cwd`; throws with the git stderr on failure. */
async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8',
  });
  return stdout;
}

function gitError(e) {
  if (e && e.code === 'ENOENT') return 'git 不在 PATH 中，或该命令无法执行';
  if (e && typeof e.stderr === 'string' && e.stderr.trim()) return e.stderr.trim();
  return e instanceof Error ? e.message : String(e);
}

async function gitLog(payload) {
  const cwd = payload && payload.path ? path.resolve(String(payload.path)) : '';
  if (!cwd) return err('git/log: missing path');
  const count = Math.min(Math.max(Number(payload?.count) || 50, 1), 500);
  const wantGraph = Boolean(payload?.graph);
  // Optional branch filter (positional ref arg): only names matching a safe
  // ref-name shape are accepted, so a crafted payload cannot smuggle options.
  const branch =
    payload && typeof payload.branch === 'string' && /^[A-Za-z0-9._/\\-]+$/.test(payload.branch)
      ? payload.branch
      : '';
  const fmt = '--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%D';
  // `--graph` is a git-log option and must come after the `log` subcommand;
  // put at the end of the option list (`git log ... --graph`), NOT before it
  // (unshift would produce `git --graph log ...` → "unknown option: --graph").
  const args = ['log', '-n', String(count), '--date=iso-strict', fmt];
  if (wantGraph) args.push('--graph');
  if (branch) args.push(branch);
  let out;
  try {
    out = await git(cwd, args);
  } catch (e) {
    return ok({ isRepo: false, commits: [], error: gitError(e) });
  }
  const commits = [];
  for (const line of out.split('\n')) {
    if (line.length === 0) continue;
    if (wantGraph) {
      // With --graph the commit data is prefixed by ASCII graph characters:
      // capture the graph prefix, the 40-hex hash, then the \x1f fields.
      const m = line.match(/^([\s|\\/*_<>=.()\[\]-]*)([0-9a-f]{40})(.*)$/);
      if (!m) continue; // graph-only continuation line (e.g. "|\")
      const graph = m[1];
      const [, shortHash, author, email, date, subject, refs] = m[3].split('\x1f');
      commits.push({ hash: m[2], shortHash, author, email, date, subject, refs: refs || '', graph });
    } else {
      const [hash, shortHash, author, email, date, subject, refs] = line.split('\x1f');
      commits.push({ hash, shortHash, author, email, date, subject, refs: refs || '' });
    }
  }
  return ok({ isRepo: true, commits, error: undefined });
}

async function gitStatus(payload) {
  const cwd = payload && payload.path ? path.resolve(String(payload.path)) : '';
  if (!cwd) return err('git/status: missing path');
  let out;
  try {
    out = await git(cwd, ['status', '--porcelain=v1', '-b']);
  } catch (e) {
    return ok({ isRepo: false, error: gitError(e) });
  }
  const lines = out.split('\n').filter((l) => l.length > 0);
  const head = lines[0] || '';
  const branchMatch = head.match(/^## (.+?)(?:\.\.\.(.+))?$/);
  const aheadMatch = head.match(/ahead (\d+)/);
  const behindMatch = head.match(/behind (\d+)/);
  const noCommits = head.includes('No commits yet');
  const branch = noCommits ? '(no commits yet)' : (branchMatch?.[1] ?? '');
  const upstream = branchMatch?.[2] ?? undefined;
  const entries = lines.slice(1).map((l) => ({
    x: l.slice(0, 1),
    y: l.slice(1, 2),
    path: l.slice(3),
  }));
  return ok({
    isRepo: true,
    branch,
    upstream,
    ahead: aheadMatch ? Number(aheadMatch[1]) : 0,
    behind: behindMatch ? Number(behindMatch[1]) : 0,
    noCommits,
    entries,
    error: undefined,
  });
}

async function gitBranches(payload) {
  const cwd = payload && payload.path ? path.resolve(String(payload.path)) : '';
  if (!cwd) return err('git/branches: missing path');
  try {
    const [listOut, currentOut] = await Promise.all([
      git(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']),
      // Detached HEAD fails here; fall back to no current branch.
      git(cwd, ['symbolic-ref', '--short', 'HEAD']).catch(() => ''),
    ]);
    const branches = listOut
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    return ok({
      isRepo: true,
      branches,
      current: currentOut.trim() || undefined,
      error: undefined,
    });
  } catch (e) {
    return ok({ isRepo: false, branches: [], current: undefined, error: gitError(e) });
  }
}

async function gitShow(payload) {
  const cwd = payload && payload.path ? path.resolve(String(payload.path)) : '';
  const hash = payload && payload.hash ? String(payload.hash) : '';
  if (!cwd || !hash) return err('git/show: missing path or hash');
  let metaOut;
  let filesOut;
  let patchOut;
  try {
    metaOut = await git(cwd, [
      'show', '-s', hash,
      '--date=iso-strict',
      '--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%s%x1f%D',
    ]);
    filesOut = await git(cwd, ['show', '--name-status', '--format=', hash]);
    patchOut = await git(cwd, ['show', '--format=', hash]);
  } catch (e) {
    return ok({ isRepo: false, error: gitError(e) });
  }
  const [hashFull, shortHash, author, email, date, committer, committerEmail, commitDate, subject, refs] =
    (metaOut.split('\n')[0] ?? '').split('\x1f');
  const bodyOut = await git(cwd, ['show', '-s', '--format=%B', hash]).catch(() => '');
  const body = bodyOut.replace(new RegExp(`^${subject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\n?`), '').trim();

  const files = filesOut
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => {
      const parts = l.split('\t');
      const status = parts[0] ?? '';
      if (status.startsWith('R') || status.startsWith('C')) {
        return { status, oldPath: parts[1] ?? '', path: parts[2] ?? '' };
      }
      return { status, path: parts[1] ?? '', oldPath: undefined };
    });

  const patchTruncated = Buffer.byteLength(patchOut, 'utf8') > PATCH_MAX_BYTES;
  const patch = patchTruncated ? patchOut.slice(0, PATCH_MAX_BYTES) : patchOut;

  return ok({
    isRepo: true,
    meta: {
      hash: hashFull ?? hash,
      shortHash,
      author,
      email,
      date,
      committer,
      committerEmail,
      commitDate,
      subject,
      body,
      refs: refs || '',
    },
    files,
    patch,
    patchTruncated,
    error: undefined,
  });
}

const SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;

/** Append a browser-side error report to a host log (diagnostics). */
async function debugReport(payload) {
  try {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      kind: payload?.kind ?? 'unknown',
      message: payload?.message ?? '',
      detail: payload?.detail ?? '',
      stack: payload?.stack ?? '',
    });
    const logDir = path.join(dshHome(), 'storages');
    await fsp.mkdir(logDir, { recursive: true });
    const logPath = path.join(logDir, 'dwe-errors.log');
    await fsp.appendFile(logPath, line + '\n', 'utf8');
    return ok({ written: true, logPath });
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e));
  }
}

async function sessionDelete(payload) {
  const sessionId = payload && payload.sessionId ? String(payload.sessionId) : '';
  if (!sessionId) return err('session/delete: missing sessionId');
  if (!SESSION_ID_RE.test(sessionId) || sessionId === '.' || sessionId === '..') {
    return err('session/delete: invalid session id');
  }
  const sessionsRoot = path.join(dshHome(), 'sessions');
  let scopeDirs;
  try {
    scopeDirs = await fsp.readdir(sessionsRoot, { withFileTypes: true });
  } catch {
    return { ok: true, value: { deleted: false, reason: 'sessions 目录不存在' } };
  }
  const removedDirs = [];
  for (const scope of scopeDirs) {
    if (!scope.isDirectory()) continue;
    const target = path.join(sessionsRoot, scope.name, sessionId);
    try {
      const st = await fsp.stat(target);
      if (!st.isDirectory()) continue;
      await fsp.rm(target, { recursive: true, force: true });
      removedDirs.push(target);
    } catch {
      /* not present in this scope — keep scanning */
    }
  }
  if (removedDirs.length === 0) {
    return ok({ deleted: false, reason: '未找到该会话的日志目录' });
  }
  return ok({ deleted: true, removedDirs });
}

export function apply(ctx) {
  ctx.effect(function* () {
    yield ctx.connection.rpc.handle(
      CHANNEL,
      async (endpoint, payload) => {
        try {
          switch (endpoint) {
            case 'fs/root':
              return await fsRoot();
            case 'fs/list':
              return await fsList(payload);
            case 'fs/read':
              return await fsRead(payload);
            case 'git/log':
              return await gitLog(payload);
            case 'git/show':
              return await gitShow(payload);
            case 'git/status':
              return await gitStatus(payload);
            case 'git/branches':
              return await gitBranches(payload);
            case 'session/delete':
              return await sessionDelete(payload);
            case 'debug/report':
              return await debugReport(payload);
            default:
              return err(`unknown endpoint: ${endpoint}`);
          }
        } catch (e) {
          return err(e instanceof Error ? e.message : String(e));
        }
      },
      { authority: 'loopback' },
    );
  }, 'dsh-workspace-enhance rpc');
}
