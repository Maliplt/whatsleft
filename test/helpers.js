import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BIN = fileURLToPath(new URL('../bin/whatsleft.js', import.meta.url));
export const FIX = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
export const windows = process.platform === 'win32';

/** The temp folder for the CLI, so that the tests don't see those of other programs and leave nothing themselves. */
export const tempOf = (dir) => path.join(dir.slice(0, dir.indexOf(path.sep, dir.indexOf('whatsleft-test-'))), 't');

const toStop = new WeakMap();

/** Writes files into a fresh folder and removes it after the test. */
export function project(t, files = {}, { git = true, name = 'ışık klasörü' } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), 'whatsleft-test-'));
  t.after(async () => {
    // Windows can't remove the folder that a process runs in, so the processes go first
    for (const pid of toStop.get(t) ?? []) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    // It takes a moment until Windows lets go of the folder, and maxRetries doesn't cover that in Node 20 and 22
    for (let left = 100; ; left--) {
      try { return rmSync(base, { recursive: true, force: true }); } catch (e) { if (!left) throw e; }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  });
  const dir = path.join(base, name);
  mkdirSync(dir);
  mkdirSync(tempOf(dir));
  put(dir, files);
  if (git) commit(dir);
  return dir;
}

export function put(dir, files) {
  for (const [f, text] of Object.entries(files)) {
    const full = path.join(dir, f);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, typeof text === 'object' && !Buffer.isBuffer(text) ? JSON.stringify(text, null, 2) : text);
  }
}

export function git(dir, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr ?? r.error}`);
  return r.stdout;
}

export function commit(dir) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init', '--allow-empty');
}

const tempVars = (dir) => Object.fromEntries((windows ? ['TEMP', 'TMP'] : ['TMPDIR']).map((k) => [k, tempOf(dir)]));

/** Runs the CLI. The command is a piece of JavaScript, or a list of words. */
export function cli(dir, options, command, { env = {}, input = '' } = {}) {
  const words = typeof command === 'string' ? ['node', '-e', command] : command ?? [];
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [BIN, ...options, ...words], {
      cwd: dir, encoding: 'utf8', timeout: 100000,
      // Node 20 warns when both color variables are set, even to nothing
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: undefined, GITHUB_STEP_SUMMARY: '', ...tempVars(dir), ...env },
    }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
    child.stdin.on('error', () => {}).end(input);
  });
}

/** Same with --json. */
export async function json(dir, options, command, extra) {
  const r = await cli(dir, ['--json', ...options], command, extra);
  let report;
  try { report = JSON.parse(r.out); } catch { throw new Error(`no JSON (exit ${r.code}): ${r.out}\n${r.err}`); }
  return { ...r, report };
}

export const alive = (pid) => {
  try {
    // in a container nobody may collect a dead orphan, so it stays in the list as a zombie
    if (process.platform === 'linux') return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
/** Ends the leftovers of this report after the test. */
export const stop = (t, report) => toStop.set(t, [...(toStop.get(t) ?? []), ...[report].flat().flatMap((r) => r.processes.map((p) => p.pid))]);
export const paths = (list) => list.map((e) => `${{ new: '+', changed: '~', deleted: '-' }[e.change]}${e.path}${e.dir ? '/' : ''}`);
