import { execFile } from 'node:child_process';

const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { env: { ...process.env, LC_ALL: 'C', LANG: 'C' }, maxBuffer: 1 << 28 }, (_e, stdout) => resolve(stdout ?? ''));
});

/**
 * `ps -axwwo pid=,ppid=,state=,lstart=,command=`
 * @param {string} text
 */
export function parsePs(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    if (!m || m[3].startsWith('Z')) continue;
    const start = m[4].replace(/\s+/g, ' ');
    const cmd = m[5].trim();
    const row = { pid: Number(m[1]), ppid: Number(m[2]), start, startMs: Date.parse(start) };
    // While a process ends, its command line is gone already and ps prints "(node)". Don't let that replace what we saw before.
    const ending = /^\(([^()]+)\)$/.exec(cmd);
    out.push(ending ? { ...row, name: ending[1], cmd: '' } : { ...row, name: cmd.split(' ')[0].split('/').pop() ?? '', cmd });
  }
  return out;
}

/**
 * `ps -Eww -o pid=,command= -p ...` prints the environment after the command.
 * @returns {Set<number>}
 */
export function parseMarked(text, marker) {
  const out = new Set();
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s/.exec(line);
    if (m && line.split(' ').some((w) => w.startsWith('WHATSLEFT_ID=') && w.includes(marker))) out.add(Number(m[1]));
  }
  return out;
}

/**
 * `lsof -nP -iTCP -sTCP:LISTEN -Fpn`: a "p" line for the process, then an "n" line for each socket.
 * @returns {Map<number, string[]>}
 */
export function parseLsof(text) {
  const out = new Map();
  let pid = 0;
  for (const line of text.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    else if (line[0] === 'n' && pid) {
      const list = out.get(pid) ?? [];
      if (!list.includes(line.slice(1))) list.push(line.slice(1));
      out.set(pid, list);
    }
  }
  return out;
}

export function mac() {
  return {
    name: 'ps',
    interval: 200,
    list: async () => parsePs(await run('ps', ['-axwwo', 'pid=,ppid=,state=,lstart=,command='])),
    marked: async (marker, procs) => (procs.length ? parseMarked(await run('ps', ['-Eww', '-o', 'pid=,command=', '-p', procs.map((p) => p.pid).join(',')]), marker) : new Set()),
    ports: async (pids) => (pids.length ? parseLsof(await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', pids.join(','), '-Fpn'])) : new Map()),
    close() {},
  };
}
