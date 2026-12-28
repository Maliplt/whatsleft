import { linux } from './linux.js';
import { mac } from './mac.js';
import { windows } from './windows.js';

/**
 * @typedef {{ pid: number, ppid: number, start: string, startMs?: number, name: string, cmd: string, env?: string }} Proc
 * @typedef {Proc & { parent?: Known, seen: number, root?: boolean }} Known
 * @typedef {{
 *   name: string, interval: number,
 *   list: (skip?: (pid: number) => boolean) => Promise<Proc[]>,
 *   marked: (marker: string, procs: Proc[], final?: boolean) => Promise<Set<number>>,
 *   ports: (pids: number[]) => Promise<Map<number, string[]>>,
 *   close: () => void
 * }} Backend
 */

/** @returns {Promise<Backend>} */
export async function backend(platform = process.platform) {
  if (platform === 'win32') return windows();
  if (platform === 'darwin') return mac();
  if (platform === 'linux') return linux();
  return { name: 'none', interval: 1000, list: async () => [], marked: async () => new Set(), ports: async () => new Map(), close() {} };
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/**
 * Remembers every process that descends from the command, also after its parent is gone.
 *
 * Two sources: the marker variable in the environment (Linux, macOS), and the process tree, looked at
 * again and again while the command runs. A child stays ours once it has been seen below one of ours.
 */
export class Tracker {
  /**
   * @param {Backend} b
   * @param {string} marker
   */
  constructor(b, marker) {
    this.b = b;
    this.marker = marker;
    /** @type {Map<number, string>} */
    this.before = new Map();
    /** @type {Map<number, Known>} */
    this.known = new Map();
    this.timer = undefined;
    /** @type {Promise<unknown>} */
    this.busy = Promise.resolve();
    this.stopped = false;
    /** When the command itself ended. */
    this.ended = 0;
  }

  async baseline() {
    for (const p of await this.b.list()) this.before.set(p.pid, p.start);
  }

  /** @param {number} pid */
  begin(pid) {
    this.root = pid;
    const loop = async () => {
      if (this.stopped) return;
      const t0 = performance.now();
      this.busy = this.look().catch(() => {});
      await this.busy;
      // on a busy machine a look takes longer: don't make it worse
      if (!this.stopped) this.timer = setTimeout(loop, Math.max(this.b.interval, Math.min(200, 2 * (performance.now() - t0))));
    };
    loop();
  }

  async look() {
    const now = Date.now();
    const list = await this.b.list((pid) => this.before.has(pid));
    await this.take(list.filter((p) => !this.isOld(p)), now);
  }

  /** Was it there before the command started? */
  isOld(p) {
    return this.before.has(p.pid) && this.before.get(p.pid) === p.start && p.pid !== this.root;
  }

  /**
   * @param {Proc[]} list
   * @param {number} now
   * @param {boolean} [final] take the time to be sure
   */
  async take(list, now, final = false) {
    const alive = new Map(list.map((p) => [p.pid, p]));
    const same = (k) => k && alive.get(k.pid)?.start === k.start;
    let open = [];
    for (const p of list) {
      const k = this.known.get(p.pid);
      if (k && k.start === p.start) {
        k.seen = now;
        k.cmd = p.cmd || k.cmd; // it may have called exec since
        k.name = p.name;
        if (!k.parent && !k.root && p.ppid !== k.pid && same(this.known.get(p.ppid))) k.parent = this.known.get(p.ppid);
      } else if (p.pid === this.root && !k && (!this.ended || (p.startMs ?? Infinity) <= this.ended)) this.add(p, now, undefined, true);
      else if (p.pid !== process.pid) open.push(p);
    }
    for (let more = true; more;) {
      more = false;
      open = open.filter((p) => {
        const parent = this.known.get(p.ppid);
        if (!parent) return true;
        // Older than its "parent": the number belonged to another process then.
        if (p.startMs !== undefined && parent.startMs !== undefined && p.startMs < parent.startMs) return true;
        // A dead parent counts (Windows keeps its number), but not a stranger that got the same number later.
        if (!same(parent) && (alive.has(p.ppid) || (p.startMs !== undefined && p.startMs > parent.seen + 2000))) return true;
        this.add(p, now, parent);
        more = true;
        return false;
      });
    }
    if (open.length) {
      const hit = await this.b.marked(this.marker, open, final);
      for (const p of open) if (hit.has(p.pid)) this.add(p, now, undefined);
    }
    return alive;
  }

  add(p, now, parent, root = false) {
    this.known.set(p.pid, { pid: p.pid, ppid: p.ppid, start: p.start, startMs: p.startMs, name: p.name, cmd: p.cmd, seen: now, parent, root });
  }

  /** Stops looking while it runs. Call before finish(). */
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.busy;
  }

  /** Our processes that are alive now. */
  async alive() {
    const list = (await this.b.list()).filter((p) => !this.isOld(p));
    const alive = await this.take(list, Date.now(), true);
    return [...this.known.values()].filter((k) => alive.get(k.pid)?.start === k.start);
  }

  /**
   * Waits until all have ended, for at most `grace` ms.
   * @param {number} grace
   */
  async finish(grace) {
    const end = Date.now() + grace;
    for (let none = 0; ;) {
      const count = this.known.size;
      const left = await this.alive();
      // one empty look is not enough: one that ended just now may have started another
      if (left.length || this.known.size > count) none = 0;
      else if (++none === 2) return left;
      if (left.length && Date.now() >= end) return left;
      await sleep(left.length ? Math.min(100, Math.max(10, end - Date.now())) : 30);
    }
  }

  /**
   * Asks politely, then insists.
   * @param {Known[]} list
   * @returns {Promise<Known[]>} those that are still alive
   */
  async kill(list) {
    const send = (k, signal) => { try { process.kill(k.pid, signal); } catch { /* gone, or not ours to kill */ } };
    const ours = new Set(list.map((k) => k.pid));
    const rest = async () => (await this.alive()).filter((k) => ours.has(k.pid));
    let left = await rest();
    for (const signal of /** @type {const} */ (['SIGTERM', 'SIGKILL'])) {
      for (const k of left) send(k, signal);
      const end = Date.now() + 2000;
      do {
        await sleep(50);
        left = await rest();
      } while (left.length && Date.now() < end);
      if (!left.length) break;
    }
    return left;
  }
}

/** Programs that stay in the background on purpose. */
const DAEMONS = [
  [/[\\/ ]turbo(\.exe)?\b.*\bdaemon\b/, 'Turborepo'], [/nx[\\/].*daemon|\bnx-daemon\b/, 'Nx'], [/GradleDaemon/, 'Gradle'],
  [/\bwatchman\b/, 'Watchman'], [/\bsccache\b/, 'sccache'], [/KotlinCompileDaemon/, 'Kotlin'], [/MSBuild.*nodereuse:true|VBCSCompiler/i, 'MSBuild'],
  [/\badb\b.*fork-server/, 'adb'], [/git(-| )credential-cache--daemon|fsmonitor--daemon|git.*\bmaintenance\b|git\b.*\bgc\b.*--auto/, 'Git'],
  [/\bgpg-agent\b/, 'GnuPG'],
];
export const daemonOf = (cmd) => /** @type {string | undefined} */ (DAEMONS.find(([re]) => /** @type {RegExp} */ (re).test(cmd))?.[1]);
