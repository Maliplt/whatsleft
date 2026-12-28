import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };

/** @returns {Promise<string | null>} stdout, or null when git failed or is missing */
function git(cwd, args, input = '', okCode = 0) {
  return new Promise((resolve) => {
    const child = execFile('git', ['-c', 'core.quotepath=off', ...args], {
      cwd, env, encoding: 'utf8', maxBuffer: 1 << 30, windowsHide: true,
    }, (e, stdout) => resolve(e && e.code !== okCode ? null : stdout));
    child.stdin?.on('error', () => {}).end(input);
  });
}

const zero = (s) => (s ? s.split('\0').filter(Boolean) : []);

/**
 * What git knows: tracked files with the blob in the index.
 * Paths are relative to `root`, with forward slashes.
 */
export async function tracked(root) {
  const map = new Map();
  const out = await git(root, ['ls-files', '-s', '-z']);
  if (out === null) return Object.assign(map, { failed: true });
  for (const line of zero(out)) {
    const tab = line.indexOf('\t');
    map.set(line.slice(tab + 1), line.slice(0, tab));
  }
  return map;
}

/** Tracked files whose content differs from the index. */
export const dirty = async (root) => new Set(zero(await git(root, ['ls-files', '-m', '-z'])));

/** Untracked files that are not ignored. */
export const untracked = async (root) => zero(await git(root, ['ls-files', '-o', '--exclude-standard', '-z']));

/** Folders of submodules. */
export const submodules = (map) => [...map].filter(([p, info]) => info.startsWith('160000 ') && p).map(([p]) => p);

/**
 * Which of these paths does .gitignore cover? `failed` on the set: git could not say.
 * @param {string} root
 * @param {string[]} paths
 * @param {string[]} [subs] git refuses the whole question when one path is in a submodule, so ask there
 */
export async function ignored(root, paths, subs = []) {
  if (!paths.length) return new Set();
  if (subs.length) {
    const all = new Set();
    let rest = paths;
    for (const s of subs) {
      const mine = rest.filter((p) => p.startsWith(`${s}/`));
      if (!mine.length) continue;
      rest = rest.filter((p) => !p.startsWith(`${s}/`));
      if (!existsSync(path.join(root, s, '.git'))) continue;
      const hit = await ignored(path.join(root, s), mine.map((p) => p.slice(s.length + 1)).filter(Boolean));
      for (const p of hit) all.add(`${s}/${p}`);
      if (hit.failed) all.failed = true;
    }
    const hit = await ignored(root, rest);
    for (const p of hit) all.add(p);
    if (hit.failed) all.failed = true;
    return all;
  }
  // exit code 1 means "none"
  const out = await git(root, ['check-ignore', '-z', '--stdin'], `${paths.join('\0')}\0`, 1);
  if (out === null) return Object.assign(new Set(), { failed: true });
  return new Set(zero(out).map((p) => p.replace(/\/$/, '')));
}

/** Untracked files in these folders that .gitignore covers, or null when git could not say. */
export async function ignoredBelow(root, dirs) {
  const out = [];
  // in parts, because the command line has a limit
  for (let i = 0; i < dirs.length; i += 50) {
    const part = await git(root, ['--literal-pathspecs', 'ls-files', '-o', '-i', '--exclude-standard', '-z', '--', ...dirs.slice(i, i + 50)]);
    if (part === null) return null;
    out.push(...zero(part));
  }
  return out;
}

/** The parts of .git which a test run should never touch, or null outside of a repository. */
export async function state(root) {
  const [where, refs] = await Promise.all([
    git(root, ['rev-parse', '--is-inside-work-tree', '--absolute-git-dir', '--git-common-dir']),
    git(root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags', 'refs/stash']),
  ]);
  const [inside, ...dirs] = where?.trim().split(/\r?\n/) ?? [];
  if (inside !== 'true') return null;
  const own = dirs[0];
  const common = path.resolve(root, dirs[1]);
  const read = (f) => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };
  const list = (d) => { try { return readdirSync(d).filter((f) => !f.endsWith('.sample')).sort(); } catch { return []; } };
  return {
    head: read(path.join(own, 'HEAD')).trim(),
    refs: new Map((refs ?? '').split('\n').filter(Boolean).map((l) => /** @type {[string, string]} */ (l.split(' ')))),
    config: read(path.join(common, 'config')),
    hooks: list(path.join(common, 'hooks')).join(' '),
    lock: existsSync(path.join(own, 'index.lock')),
  };
}

/** @returns {string[]} one sentence for each difference */
export function stateDiff(a, b) {
  if (!a || !b) return [];
  const out = [];
  const short = (ref) => ref.replace(/^ref: /, '').replace(/^refs\/(heads|tags)\//, '');
  const kind = (ref) => (ref.startsWith('refs/tags/') ? 'tag' : ref === 'refs/stash' ? 'stash' : 'branch');
  if (a.head !== b.head) out.push(`HEAD moved from ${short(a.head)} to ${short(b.head)}`);
  for (const [ref, sha] of b.refs) {
    if (!a.refs.has(ref)) out.push(ref === 'refs/stash' ? 'new stash' : `new ${kind(ref)} ${short(ref)}`);
    else if (a.refs.get(ref) !== sha) out.push(`${kind(ref)} ${short(ref)} moved to ${sha.slice(0, 7)}`);
  }
  for (const ref of a.refs.keys()) if (!b.refs.has(ref)) out.push(`${kind(ref)} ${short(ref)} is gone`);
  if (a.config !== b.config) out.push('.git/config changed');
  if (a.hooks !== b.hooks) out.push('.git/hooks changed');
  if (!a.lock && b.lock) out.push('.git/index.lock is still there, so git will refuse to commit');
  return out;
}
