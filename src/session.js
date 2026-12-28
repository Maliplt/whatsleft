import { randomBytes } from 'node:crypto';
import { closeSync, lstatSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toTrash } from './clean.js';
import { diff, olderThan, snapshot } from './files.js';
import { ignorer } from './glob.js';
import { Tracker, backend, daemonOf } from './procs/index.js';
import { start } from './spawn.js';
import { look, ownTemp, sharedNames, tempEnv, tidy } from './temp.js';

const signalNumber = (s) => 128 + (os.constants.signals[s] ?? 0);

/** Dotfiles in the home folder, one level deep, plus the names in ~/.config. */
function homeList() {
  const out = new Map();
  const home = os.homedir();
  const add = (rel) => {
    try {
      const st = lstatSync(path.join(home, rel));
      out.set(rel, st.isDirectory() ? 'folder' : `${st.mtimeMs} ${st.size}`);
    } catch { /* gone */ }
  };
  const names = (d) => { try { return readdirSync(d); } catch { return []; } };
  for (const n of names(home)) if (n.startsWith('.')) add(n);
  for (const d of ['.config', '.local/share', '.cache']) for (const n of names(path.join(home, d))) add(`${d}/${n}`);
  return out;
}

/**
 * The test file that a leftover process came from, or else the nearest script above it.
 * @param {{ parent?: any }} k
 */
export function origin(k, root = '') {
  /** @type {string[]} best guess first */
  const best = [];
  for (let p = k.parent; p; p = p.parent) {
    // a runner that got several files started them all, so it doesn't tell which one
    const files = p.cmd.split(' ').map((w) => w.replace(/^["']|["']$/g, '')).filter((w) => /\.[cm]?[jt]sx?$/.test(w) && !/node_modules/.test(w));
    if (files.length !== 1 || /[*{]/.test(files[0])) continue;
    const f = (root && files[0].startsWith(root) ? files[0].slice(root.length + 1) : files[0]).replace(/\\/g, '/');
    const rank = /[._-](test|spec|e2e)\.\w+$|(^|\/)test-[^/]+$/i.test(f) ? 0
      : /(^|\/)(fixtures?|helpers?|support|utils?)\//i.test(f) ? 3
        : /(^|\/)(tests?|specs?|e2e|__tests__)\//i.test(f) ? 1 : 2;
    best[rank] ??= f;
  }
  return best.find(Boolean);
}

/**
 * Keeps one session open for several commands, so that `--each` takes one snapshot for each file and not two.
 * @param {import('../index.js').Options} o
 */
export async function open(o = {}) {
  const root = realpathSync(path.resolve(o.root ?? '.'));
  const cwd = path.resolve(o.cwd ?? o.root ?? '.');
  const ignore = ignorer(o.ignore ?? []);
  const ignoreProcess = o.ignoreProcess ?? [];
  const procs = await backend();
  /** @type {import('./files.js').Snapshot | undefined} */
  let last;
  /** Files that an earlier command deleted. A new one with such a name may be somebody's, so --clean leaves it. @type {Set<string>} */
  const missing = new Set();

  /**
   * @param {string[]} command
   * @param {{ stdio?: any }} [io]
   */
  async function run(command, { stdio = 'inherit' } = {}) {
    const id = randomBytes(6).toString('hex');
    const marker = process.env.WHATSLEFT_ID ? `${process.env.WHATSLEFT_ID}.${id}` : id;
    const temp = o.sharedTemp ? null : ownTemp();
    const skip = temp ? [temp, realpathSync(temp)] : [];
    const a = last ?? await snapshot(root, { skip });
    const real = sharedNames();
    const home = o.home ? homeList() : null;
    const tracker = new Tracker(procs, id);
    await tracker.baseline();
    let env = { ...process.env, ...o.env, WHATSLEFT_ID: marker };
    if (temp) env = tempEnv(env, temp);

    const since = Date.now();
    const t0 = performance.now();
    const child = start(command, { cwd, env, stdio });
    /** @type {{ code: number | null, signal: NodeJS.Signals | null, error?: any }} */
    const end = await new Promise((resolve) => {
      child.on('error', (error) => resolve({ code: null, signal: null, error }));
      child.on('exit', (code, signal) => {
        tracker.ended = Date.now();
        resolve({ code, signal });
      });
      if (child.pid) tracker.begin(child.pid);
      o.onStart?.(child);
    });
    const durationMs = Math.round(performance.now() - t0);
    await tracker.stop();
    if (end.error) {
      if (temp) tidy(temp, [], false);
      const code = end.error.code;
      throw Object.assign(new Error(code === 'ENOENT' ? `command not found: ${command[0]}` : `can't start ${command[0]}: ${code}`), { usage: true });
    }

    // Processes first: some of them clean up their files when they end during the grace time.
    let alive = await tracker.finish(o.grace ?? 1000);
    const ports = alive.length ? await procs.ports(alive.map((k) => k.pid)) : new Map();
    // what a Gradle daemon starts belongs to it
    const serviceOf = (k) => { for (let p = k; p; p = p.parent) if (alive.includes(p) && daemonOf(p.cmd)) return daemonOf(p.cmd); };
    const isIgnored = (k) => ignoreProcess.some((s) => k.cmd.includes(s));
    /** @type {import('../index.js').LeftProcess[]} */
    const all = alive.map((k) => ({
      pid: k.pid,
      command: k.cmd || k.name,
      ports: ports.get(k.pid) ?? [],
      parent: k.parent && alive.includes(k.parent) ? k.parent.pid : null,
      startedBy: origin(k, root) ?? null,
      daemon: serviceOf(k) ?? null,
    }));
    const processes = all.filter((p, i) => !p.daemon && !isIgnored(alive[i]));
    const daemons = all.filter((p, i) => p.daemon && !isIgnored(alive[i]));

    let b = await snapshot(root, { skip });
    const d = await diff(a, b, ignore);
    const again = new Set(d.left.flatMap((e) => (e.change === 'new' && !e.tracked ? e.list.filter((p) => missing.has(p)) : [])));
    for (const e of [...d.left, ...d.quiet.ignored]) if (e.change === 'deleted') missing.add(e.path);
    const own = temp ? look(temp) : look(os.tmpdir(), real);
    const entries = own.entries.filter((e) => !ignore(e.name));
    const elsewhere = temp ? look(os.tmpdir(), real).entries.filter((e) => !ignore(e.name)).map((e) => e.full) : [];
    let homeChanges = null;
    if (home) {
      const now = homeList();
      homeChanges = [...now].filter(([k, v]) => home.get(k) !== v).map(([k]) => ({ path: `~/${k}`, change: home.has(k) ? 'changed' : 'new' }));
      for (const k of home.keys()) if (!now.has(k)) homeChanges.push({ path: `~/${k}`, change: 'deleted' });
    }

    const report = {
      command,
      exitCode: end.signal ? signalNumber(end.signal) : /** @type {number} */ (end.code),
      signal: end.signal,
      durationMs,
      root,
      clean: false,
      processes,
      project: d.left,
      temp: { dir: temp ?? os.tmpdir(), own: Boolean(temp), entries },
      git: d.git,
      home: homeChanges,
      quiet: {
        caches: d.quiet.caches,
        ignored: d.quiet.ignored,
        rewritten: d.quiet.rewritten,
        userIgnored: d.quiet.userIgnored,
        tempCaches: own.caches,
        maybeTemp: elsewhere,
        daemons,
      },
      checked: { files: d.checked, processes: procs.name !== 'none', git: b.repo },
      cleaned: /** @type {any} */ (null),
      /** For --clean. Shown first, called after. */
      async cleanUp() {
        const pids = new Set(processes.map((p) => p.pid));
        const stuck = await tracker.kill(alive.filter((k) => pids.has(k.pid)));
        const files = d.left.filter((e) => e.change === 'new' && !e.tracked)
          .flatMap((e) => (e.whole && !e.list.some((p) => again.has(p)) ? [e.path] : e.list.filter((p) => !again.has(p)))).map((p) => path.join(root, p));
        const left = temp ? look(temp).entries.filter((e) => entries.some((x) => x.name === e.name)) : [];
        const older = olderThan(a, b, since);
        /** @type {{ path: string, why: string }[]} */
        const kept = [...again].map((p) => ({ path: path.join(root, p), why: 'an earlier command deleted a file of that name' }));
        const ours = [...(d.unsure ? [] : files), ...left.map((e) => e.full)].filter((p) => {
          const old = older(p);
          if (old) kept.push({ path: p, why: 'older than the command, which only moved it there' });
          return !old;
        });
        if (d.unsure && files.length) kept.push({ path: root, why: 'git did not answer, so it is not known which files it ignores' });
        const r = toTrash(ours);
        r.failed.unshift(...kept);
        report.cleaned = { killed: pids.size - stuck.length, stillRunning: stuck.map((k) => k.pid), moved: r.moved.length, failed: r.failed, trash: r.trash };
        b = await snapshot(root, { skip });
        last = o.keep ? b : undefined;
        // services and ignored processes may still use the folder
        if (temp) tidy(temp, look(temp).entries, stuck.length > 0 || alive.length > pids.size);
        alive = stuck;
        return report.cleaned;
      },
    };
    report.clean = !processes.length && !d.left.length && !entries.length && !d.git.length;
    if (temp) tidy(temp, own.entries, alive.length > 0);
    last = o.keep ? b : undefined;
    return report;
  }

  return { root, run, close: () => procs.close() };
}

/**
 * Runs one command and tells what it left behind.
 * @param {string[]} command
 * @param {import('../index.js').Options & { stdio?: any }} [o]
 */
export async function whatsleft(command, o = {}) {
  const session = await open(o);
  try {
    return await session.run(command, { stdio: o.stdio });
  } finally {
    session.close();
  }
}

/** Runs with the output in a file: a pipe would break a process that lives on after us. */
/** @internal */
export async function quietly(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'whatsleft-log-'));
  const file = path.join(dir, 'log');
  const fd = openSync(file, 'a');
  try {
    const value = await fn(['ignore', fd, fd]);
    return { value, output: readFileSync(file, 'utf8') };
  } finally {
    closeSync(fd);
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows keeps a file that a leftover still has open */ }
  }
}
