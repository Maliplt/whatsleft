import { readFileSync, readdirSync, readlinkSync } from 'node:fs';

/** @typedef {import('./index.js').Proc} Proc */

const read = (f) => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };

/** @param {string} text content of /proc/<pid>/stat */
export function parseStat(text) {
  // the name is in brackets and may itself hold spaces and brackets
  const end = text.lastIndexOf(')');
  if (end < 0) return null;
  const f = text.slice(end + 2).split(' ');
  return { pid: parseInt(text, 10), name: text.slice(text.indexOf('(') + 1, end), state: f[0], ppid: Number(f[1]), start: f[19] };
}

/** @param {string} text /proc/<pid>/cmdline */
const parseCmdline = (text) => text.replace(/\0+$/, '').split('\0').filter((a, i) => i || a).map((a) => (a === '' || /[\s"']/.test(a) ? JSON.stringify(a) : a)).join(' ');

/**
 * Listening TCP sockets by inode.
 * @param {string} text /proc/net/tcp or tcp6
 */
export function parseNetTcp(text) {
  const out = new Map();
  for (const line of text.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f[3] !== '0A') continue;
    const [hex, port] = f[1].split(':');
    out.set(f[9], `${address(hex)}:${parseInt(port, 16)}`);
  }
  return out;
}

function address(hex) {
  const bytes = (hex.match(/.{8}/g) ?? []).flatMap((w) => (w.match(/../g) ?? []).reverse()).map((b) => parseInt(b, 16));
  if (bytes.length === 4) return bytes.join('.');
  if (bytes.every((b) => !b)) return '[::]';
  if (bytes.slice(0, 15).every((b) => !b) && bytes[15] === 1) return '[::1]';
  if (bytes.slice(0, 10).every((b) => !b) && bytes[10] === 255) return bytes.slice(12).join('.');
  const words = [];
  for (let i = 0; i < 16; i += 2) words.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  return `[${words.join(':')}]`;
}

export function linux() {
  /** Processes that never get past the state below. */
  const stuck = new Set();
  /**
   * During exec both the environment and the arguments read as empty. On a busy machine that can last
   * for a while, and to take "empty" for "not ours" would lose the process. So wait until exec is through.
   */
  const afterExec = async ({ pid, ppid, start }) => {
    const file = (name) => readFileSync(`/proc/${pid}/${name}`, 'utf8');
    const key = `${pid} ${start}`;
    try {
      for (let i = 0; i < 200; i++) {
        const text = file('environ');
        if (text) return text;
        if (ppid === 2 || stuck.has(key)) return ''; // a kernel thread has neither
        if (file('cmdline').replace(/\0/g, '')) return file('environ');
        if (parseStat(file('stat'))?.state === 'Z') return '';
        await new Promise((r) => { setTimeout(r, 15); });
      }
      stuck.add(key);
    } catch { /* gone, or of another user */ }
    return '';
  };
  return {
    name: 'proc',
    interval: 60,
    /**
     * @param {(pid: number) => boolean} [skip] pids that need no look
     * @returns {Promise<Proc[]>}
     */
    async list(skip = () => false) {
      const out = [];
      const done = new Set();
      // A parent can end while we read, with a child that is too new for our list of pids. So list again until nothing is new.
      for (let round = 0, more = true; more && round < 20; round++) {
        more = false;
        for (const d of readdirSync('/proc')) {
          const pid = Number(d);
          if (!pid || done.has(pid)) continue;
          done.add(pid);
          if (skip(pid)) continue;
          more = true;
          const st = parseStat(read(`/proc/${pid}/stat`));
          if (!st || st.state === 'Z' || st.state === 'X') continue;
          out.push({
            pid, ppid: st.ppid, start: st.start, name: st.name, env: read(`/proc/${pid}/environ`),
            cmd: parseCmdline(read(`/proc/${pid}/cmdline`)), // empty when it has just ended, or is in exec
          });
        }
      }
      return out;
    },
    /** Pids whose environment holds the marker. */
    async marked(marker, procs, final) {
      const texts = await Promise.all(procs.map((p) => p.env || (final ? afterExec(p) : '')));
      return new Set(procs.filter((_, i) => texts[i].split('\0').some((v) => v.startsWith('WHATSLEFT_ID=') && v.includes(marker))).map((p) => p.pid));
    },
    async ports(pids) {
      const out = new Map();
      for (const pid of pids) {
        let fds = [];
        try { fds = readdirSync(`/proc/${pid}/fd`); } catch { continue; }
        const inodes = fds.map((fd) => { try { return /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1]; } catch { return undefined; } }).filter(Boolean);
        if (!inodes.length) continue;
        const table = new Map([...parseNetTcp(read(`/proc/${pid}/net/tcp`)), ...parseNetTcp(read(`/proc/${pid}/net/tcp6`))]);
        const list = [...new Set(inodes.map((i) => table.get(i)).filter(Boolean))];
        if (list.length) out.set(pid, list);
      }
      return out;
    },
    close() {},
  };
}
