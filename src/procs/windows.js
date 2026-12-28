import { execFile, spawn } from 'node:child_process';
import path from 'node:path';

const system = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');

const run = (cmd, args) => new Promise((resolve) => {
  // Everything we look for is ASCII, and latin1 keeps one character for each byte of an OEM code page.
  execFile(cmd, args, { encoding: 'latin1', maxBuffer: 1 << 28, windowsHide: true, timeout: 15000 }, (_e, stdout) => resolve(stdout ?? ''));
});

/** One PowerShell stays open and answers each line on stdin with a process list. Starting a new one each time would take too long. */
export const SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$t = [string][char]9
while ($null -ne [Console]::In.ReadLine()) {
  $rows = foreach ($p in Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId, CreationDate, Name, CommandLine) {
    $start = if ($p.CreationDate) { ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() } else { 0 }
    ($p.ProcessId, $p.ParentProcessId, $start, $p.Name, ([string]$p.CommandLine -replace '\\s+', ' ')) -join $t
  }
  [Console]::Out.Write(((@($rows) + '#end') -join [char]10) + [char]10)
  [Console]::Out.Flush()
}
`;

/** @param {string} text rows of the PowerShell above */
export function parseRows(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const f = line.split('\t');
    if (f.length < 5 || !Number(f[0])) continue;
    const startMs = Number(f[2]);
    out.push({ pid: Number(f[0]), ppid: Number(f[1]), start: f[2], startMs: startMs || undefined, name: f[3], cmd: f[4].trim() || f[3] });
  }
  return out;
}

/**
 * The table of `wmic process get ...`. The columns are aligned, so the header says where each one starts.
 * @param {string} text
 */
export function parseWmic(text) {
  const lines = text.replace(/\0/g, '').replace(/^\u00ff\u00fe/, '').split(/[\r\n]+/);
  const h = lines.findIndex((l) => /ParentProcessId/i.test(l));
  if (h < 0) return [];
  const cols = [...lines[h].matchAll(/CommandLine|CreationDate|Name|ParentProcessId|(?<!Parent)ProcessId/gi)].map((m) => ({ key: m[0].toLowerCase(), at: m.index }));
  const out = [];
  for (const line of lines.slice(h + 1)) {
    const f = {};
    cols.forEach((c, i) => { f[c.key] = line.slice(c.at, cols[i + 1]?.at).trim(); });
    const pid = Number(f.processid);
    if (!pid) continue;
    out.push({ pid, ppid: Number(f.parentprocessid), start: f.creationdate ?? '', startMs: cimDate(f.creationdate), name: f.name ?? '', cmd: f.commandline || f.name || '' });
  }
  return out;
}

/** 20261224101530.123456+180: local time, then the offset from UTC in minutes */
function cimDate(s) {
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.(\d{3})\d*([+-]\d+)$/.exec(s ?? '');
  if (!m) return undefined;
  const n = m.slice(1).map(Number);
  return Date.UTC(n[0], n[1] - 1, n[2], n[3], n[4], n[5], n[6]) - n[7] * 60000;
}

/**
 * `netstat -ano`. The state is translated ("ABHÖREN", "DINLENIYOR"), so go by the foreign address, which is all zero only for a listener.
 * @param {string} text
 * @returns {Map<number, string[]>}
 */
export function parseNetstat(text) {
  const out = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+:\d+)\s+(?:0\.0\.0\.0|\[::\]|\*):(?:0|\*)\s+.*?(\d+)\s*$/i.exec(line);
    if (!m) continue;
    const pid = Number(m[2]);
    out.set(pid, [...new Set([...(out.get(pid) ?? []), m[1]])]);
  }
  return out;
}

/** @returns {Promise<{ list: () => Promise<any[]>, close: () => void } | null>} */
async function powershell() {
  const exe = path.win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  let buffer = '';
  let dead = false;
  /** @type {((text: string | null) => void) | null} */
  let waiting = null;
  let late = 0; // answers that nobody waits for any more
  const answer = (text) => { const w = waiting; waiting = null; w?.(text); };
  child.on('error', () => { dead = true; answer(null); });
  child.on('exit', () => { dead = true; answer(null); });
  child.stdin.on('error', () => {});
  child.stdout.setEncoding('utf8').on('data', (d) => {
    buffer += d;
    for (let end; (end = buffer.indexOf('#end\n')) >= 0;) {
      const text = buffer.slice(0, end);
      buffer = buffer.slice(end + 5);
      if (late) late--;
      else answer(text);
    }
  });
  const ask = (ms) => new Promise((resolve) => {
    if (dead) return resolve(null);
    const timer = setTimeout(() => { late++; answer(null); }, ms);
    waiting = (text) => { clearTimeout(timer); resolve(text === null ? null : parseRows(text)); };
    child.stdin.write('p\n');
  });
  const close = () => { child.stdin.end(); child.kill(); };
  const first = await ask(10000);
  if (!first?.length) {
    close();
    return null;
  }
  return { list: async () => (await ask(10000)) ?? [], close };
}

const WMIC = path.win32.join(system, 'wbem', 'wmic.exe');
const wmicList = async (columns) => parseWmic(await run(WMIC, ['process', 'get', columns]));

export async function windows() {
  const ports = async (pids) => {
    const all = parseNetstat(await run(path.win32.join(system, 'netstat.exe'), ['-ano']));
    return new Map(pids.filter((p) => all.has(p)).map((p) => [p, all.get(p)]));
  };
  const none = async () => new Set(); // no cheap way to read the environment of another process here
  const ps = await powershell();
  if (ps) return { name: 'powershell', interval: 250, list: ps.list, marked: none, ports, close: ps.close };
  for (const columns of ['CommandLine,CreationDate,Name,ParentProcessId,ProcessId', 'CommandLine,Name,ParentProcessId,ProcessId']) {
    if ((await wmicList(columns)).length) return { name: 'wmic', interval: 300, list: () => wmicList(columns), marked: none, ports, close() {} };
  }
  return { name: 'none', interval: 1000, list: async () => [], marked: none, ports, close() {} };
}
