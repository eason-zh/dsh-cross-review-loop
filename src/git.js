import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, readFileSync, statSync } from 'node:fs';
import { lstat, readlink } from 'node:fs/promises';
import path from 'node:path';

const MAX_OUTPUT = 16 * 1024 * 1024;
const SENSITIVE = /(^|\/)(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx)|id_rsa|id_ed25519|credentials?(?:\.json)?)$/i;
const ACTIVE = new Set(['planning', 'awaiting_execution', 'reviewing', 'changes_requested', 'approved', 'publishing']);

export class GitError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'GitError';
    this.code = code;
  }
}

function gitOnce(cwd, args, { timeout = 30000, maxBuffer = MAX_OUTPUT } = {}) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd,
      encoding: 'utf8',
      timeout,
      maxBuffer,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    }, (error, stdout, stderr) => {
      if (error) {
        resolve({ ok: false, stdout: stdout ?? '', stderr: stderr ?? '', code: typeof error.code === 'number' ? error.code : -1, message: error.message });
      } else {
        resolve({ ok: true, stdout, stderr, code: 0 });
      }
    });
  });
}

export async function git(cwd, args, options = {}) {
  const r = await gitOnce(cwd, args, options);
  if (!r.ok && !options.allowFailure) {
    const detail = (r.stderr || r.stdout || r.message || '').trim().slice(0, 1400);
    throw new GitError(`git ${args[0]} failed${detail ? `: ${detail}` : ''}`, r.code);
  }
  return r;
}

export async function resolveRepo(cwd) {
  if (!cwd || typeof cwd !== 'string') throw new Error('无法确定当前会话的工作目录');
  const top = await git(cwd, ['rev-parse', '--show-toplevel']);
  const dir = await git(top.stdout.trim(), ['rev-parse', '--absolute-git-dir']);
  return { repoRoot: path.resolve(top.stdout.trim()), gitDir: path.resolve(dir.stdout.trim()) };
}

export async function headSha(repo) {
  return (await git(repo, ['rev-parse', '--verify', 'HEAD'])).stdout.trim();
}

export async function currentBranch(repo) {
  const r = await git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFailure: true });
  return r.ok ? r.stdout.trim() : null;
}

export async function isClean(repo) {
  return (await git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).stdout.length === 0;
}

export async function inProgressOperation(gitDir) {
  for (const name of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply']) {
    try { statSync(path.join(gitDir, name)); return name; } catch { /* absent */ }
  }
  return null;
}

export async function remotes(repo) {
  return (await git(repo, ['remote'])).stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
}

export async function upstream(repo, branch) {
  const r = await git(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { allowFailure: true });
  if (!r.ok) return null;
  const full = r.stdout.trim();
  const names = await remotes(repo);
  const remote = names.filter((name) => full.startsWith(`${name}/`)).sort((a, b) => b.length - a.length)[0];
  if (!remote) return null;
  return { remote, remoteBranch: full.slice(remote.length + 1), branch: branch ?? null };
}

export async function remoteHeadSha(repo, remote, branch, timeout = 30000) {
  const r = await git(repo, ['ls-remote', '--heads', remote, `refs/heads/${branch}`], { allowFailure: true, timeout });
  if (!r.ok) return { ok: false, error: (r.stderr || r.stdout || r.message || 'git ls-remote failed').trim().slice(0, 800) };
  const line = r.stdout.split(/\r?\n/).find((x) => x.endsWith(`\trefs/heads/${branch}`));
  return line ? { ok: true, sha: line.split(/\s+/)[0] } : { ok: false, error: `远端没有分支 ${branch}` };
}

function splitZ(text) {
  return text.split('\0').filter(Boolean);
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * A commit-independent fingerprint of every changed file relative to the run's base commit.
 * It covers worktree content, not the index, so DSH committing or staging changes does not alter it.
 */
export async function snapshotWorkspace(repo, baseSha) {
  const diffNames = await git(repo, ['diff', '--name-only', '--no-renames', '-z', baseSha, '--'], { maxBuffer: MAX_OUTPUT });
  const untrackedRaw = await git(repo, ['ls-files', '--others', '--exclude-standard', '-z']);
  const tracked = splitZ(diffNames.stdout);
  const untracked = splitZ(untrackedRaw.stdout);
  const all = [...new Set([...tracked, ...untracked])].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const hash = createHash('sha256');
  hash.update('dsh-cross-review-tree-v1\0');
  hash.update(`${baseSha}\0`);
  for (const rel of all) {
    hash.update(`${rel}\0`);
    const file = path.resolve(repo, ...rel.split('/'));
    if (!(file === repo || file.startsWith(repo + path.sep))) {
      hash.update('outside\0');
      continue;
    }
    try {
      const st = await lstat(file);
      if (st.isSymbolicLink()) {
        hash.update('link\0');
        hash.update(await readlink(file));
        hash.update('\0');
      } else if (st.isFile()) {
        hash.update(st.mode & 0o111 ? 'executable\0' : 'file\0');
        hash.update(await hashFile(file));
        hash.update('\0');
      } else {
        hash.update('other\0');
      }
    } catch (error) {
      hash.update(error.code === 'ENOENT' ? 'missing\0' : 'unreadable\0');
    }
  }
  const stat = (await git(repo, ['diff', '--shortstat', '--no-renames', baseSha, '--'], { allowFailure: true })).stdout.trim();
  const clean = await isClean(repo);
  return {
    fingerprint: hash.digest('hex'),
    changedFiles: all,
    untrackedFiles: untracked,
    diffStat: stat + (untracked.length ? `${stat ? ', ' : ''}${untracked.length} untracked file(s)` : ''),
    clean,
  };
}

export async function collectDiff(repo, baseSha, snapshot, maxChars = 48000) {
  const r = await git(repo, ['diff', '--no-ext-diff', '--no-color', '--no-renames', '--binary', '--unified=3', baseSha, '--'], { allowFailure: true, maxBuffer: MAX_OUTPUT });
  let text = r.ok ? r.stdout : `[git diff failed: ${(r.stderr || r.message || '').trim().slice(0, 300)}]\n`;
  let truncated = false;
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
    truncated = true;
  }
  let remaining = maxChars - text.length;
  const untracked = snapshot.untrackedFiles ?? [];
  for (const rel of untracked) {
    if (remaining <= 200) { truncated = true; break; }
    if (SENSITIVE.test(rel)) {
      const note = `\n\n### Untracked file omitted (sensitive name): ${rel}\n`;
      text += note; remaining -= note.length; continue;
    }
    const file = path.resolve(repo, ...rel.split('/'));
    if (!file.startsWith(repo + path.sep)) continue;
    let buf;
    try { buf = readFileSync(file); } catch { continue; }
    let body;
    if (buf.includes(0)) body = `[binary file, ${buf.length} bytes]`;
    else body = buf.toString('utf8').slice(0, Math.max(0, remaining - 140));
    const header = `\n\n### Untracked file: ${rel}\n`;
    const piece = header + body;
    if (piece.length > remaining) { truncated = true; break; }
    text += piece; remaining -= piece.length;
  }
  if (truncated) text += '\n\n[diff truncated — inspect the actual repository files for complete evidence]';
  return { text, truncated };
}

export function blockingRunForCwdSync(cwd) {
  try {
    if (!cwd) return null;
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', timeout: 1800, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trim();
    const dir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: top, encoding: 'utf8', timeout: 1800, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trim();
    const runsDir = path.join(path.resolve(dir), 'dsh-cross-review', 'runs');
    for (const name of readdirSync(runsDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const run = JSON.parse(readFileSync(path.join(runsDir, name), 'utf8'));
        if (ACTIVE.has(run.status)) return { id: run.id, status: run.status, task: String(run.task ?? '').slice(0, 120) };
      } catch { /* ignore an unreadable foreign file */ }
    }
  } catch { /* not a repo or no active runs */ }
  return null;
}
