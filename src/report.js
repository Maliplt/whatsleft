/** @typedef {import('../index.js').Report} Report */

const CODES = { bold: 1, dim: 2, red: 31, green: 32, yellow: 33, cyan: 36 };

/** @param {boolean} on */
export function painter(on) {
  const paint = (code) => (s) => (on ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  return Object.fromEntries(Object.entries(CODES).map(([k, v]) => [k, paint(v)]));
}

export const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

export function size(n) {
  if (n < 1000) return `${n} B`;
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)} kB`;
  if (n < 1e9) return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`;
  return `${(n / 1e9).toFixed(1)} GB`;
}

export const time = (ms) => (ms < 1000 ? `${ms} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`);

// Names of files and commands come from anywhere: keep control characters out of the terminal.
export const safe = (s) => s.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);

/** Cuts the middle out of a long line. */
function cut(s, max) {
  const t = safe(s);
  if (t.length <= max) return t;
  const head = Math.ceil((max - 3) * 0.6);
  return `${t.slice(0, head)}...${t.slice(t.length - (max - 3 - head))}`;
}

/** "/opt/node22/bin/node server.js" reads better as "node server.js". --json has the full line. */
export function shortCommand(cmd) {
  const m = /^"([^"]+)"|^(\S+)/.exec(cmd);
  if (!m) return cmd;
  const exe = m[1] ?? m[2];
  if (!/[\\/]/.test(exe)) return cmd;
  return (/** @type {string} */ (exe.split(/[\\/]/).pop()).replace(/\.exe$/i, '') || exe) + cmd.slice(m[0].length);
}

const what = (e) => (e.dir ? (e.files ? `${plural(e.files, 'file')}, ${size(e.bytes)}` : 'empty folder') : size(e.bytes));

/** Joins names like foo-a1B2c3 and foo-Zz9Yy8, which mkdtemp makes. */
export function groupTemp(entries) {
  const stem = (n) => /^(.*?[-_.]?)[A-Za-z0-9]{6,}(\.\w{1,5})?$/.exec(n);
  const groups = new Map();
  for (const e of entries) {
    const m = stem(e.name);
    const random = /^([0-9a-f]{16,}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})(\.\w{1,5})?$/i.exec(e.name);
    const key = random ? `<random name>${random[3] ?? ''}${e.dir ? '/' : ''}` : m && m[1].length > 1 ? `${m[1]}*${m[2] ?? ''}${e.dir ? '/' : ''}` : e.name;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  return [...groups].flatMap(([key, list]) => (list.length < 3
    ? list.map((e) => ({ label: `${e.name}${e.dir ? '/' : ''}`, count: 1, dir: e.dir, files: e.files, bytes: e.bytes, socket: e.socket }))
    : [{ label: key, count: list.length, dir: list[0].dir, files: list.reduce((n, e) => n + e.files, 0), bytes: list.reduce((n, e) => n + e.bytes, 0), socket: false }]));
}

const tempWhat = (g) => (g.count > 1
  ? `${plural(g.count, g.dir ? 'folder' : 'file')}, ${size(g.bytes)}`
  : g.socket ? 'socket' : what(g));

/** Top processes first, with their children below. */
export function tree(processes) {
  const out = [];
  const visit = (p, depth) => {
    out.push({ ...p, depth });
    for (const c of processes) if (c.parent === p.pid) visit(c, depth + 1);
  };
  for (const p of processes) if (p.parent === null || !processes.some((q) => q.pid === p.parent)) visit(p, 0);
  return out;
}

const trackedNote = (e) => (e.change === 'new' ? (e.tracked ? 'new, added to git' : 'new') : e.change === 'changed'
  ? (e.tracked ? 'changed, tracked by git' : 'changed')
  : (e.tracked ? 'deleted, tracked by git' : 'deleted, git has no copy'));

const names = (list, max, show = (x) => x) => {
  const shown = list.slice(0, max).map(show).map(safe).join(', ');
  return list.length > max ? `${shown} and ${list.length - max} more` : shown;
};

/**
 * @param {Report} r
 * @param {{ colour?: boolean, all?: boolean, width?: number, title?: string, hints?: boolean }} [o]
 */
export function text(r, { colour = false, all = false, width = 100, title, hints = true } = {}) {
  const c = painter(colour);
  const max = all ? Infinity : 10;
  const out = [];
  const name = title ?? cut(r.command.map((a) => (a === '' || /\s/.test(a) ? JSON.stringify(a) : a)).join(' '), 70);
  const how = `exit ${r.exitCode}${r.signal ? ` (${r.signal})` : ''}, ${time(r.durationMs)}`;
  // paths inside the project read better without the project's own path
  const local = (cmd) => shortCommand(cmd).replaceAll(`${r.root}/`, '').replaceAll(`${r.root}\\`, '');
  const list = (rows) => {
    out.push(...rows.slice(0, max));
    if (rows.length > max) out.push(c.dim(`      and ${rows.length - max} more (--all shows them)`));
  };

  if (r.clean) {
    const seen = [plural(r.checked.files, 'file'), 'the temp folder', ...(r.checked.processes ? ['processes'] : [])];
    out.push(`${c.green('✓')} ${c.bold('whatsleft')}: ${name} left nothing behind ${c.dim(`(${how}; checked ${seen.slice(0, -1).join(', ')} and ${seen.at(-1)})`)}`);
  } else {
    out.push(`${c.yellow('●')} ${c.bold('whatsleft')}: ${name} left something behind ${c.dim(`(${how})`)}`, '');
  }

  if (r.processes.length) {
    const rows = tree(r.processes);
    const ports = r.processes.reduce((n, p) => n + p.ports.length, 0);
    out.push(`  ${c.bold(plural(rows.length, 'process', 'processes'))} still running${ports ? `, ${plural(ports, 'open port')}` : ''}`);
    const lines = [];
    for (const p of rows) {
      const pad = '  '.repeat(Math.min(p.depth, 4));
      const tail = [c.dim(`pid ${p.pid}`), ...(p.ports.length ? [c.red(`listening on ${p.ports.join(', ')}`)] : [])].join('  ');
      lines.push(`    ${c.red('!')} ${pad}${cut(local(p.command), Math.max(30, width - 50))}  ${tail}`);
      if (p.startedBy && p.depth === 0) lines[lines.length - 1] += `\n      ${pad}started by ${c.cyan(safe(p.startedBy))}`;
    }
    list(lines);
    out.push('');
  }

  if (r.project.length) {
    const n = r.project.length;
    out.push(`  ${c.bold(plural(n, 'change'))} in the project`);
    const order = { deleted: 0, changed: 1, new: 2 };
    const rows = [...r.project].sort((x, y) => order[x.change] - order[y.change]);
    const wide = Math.min(48, Math.max(...rows.slice(0, max).map((e) => safe(e.path).length + (e.dir ? 1 : 0))));
    list(rows.map((e) => {
      const sign = { new: c.green('+'), changed: c.yellow('~'), deleted: c.red('-') }[e.change];
      const detail = e.change === 'new' ? `, ${what(e)}` : '';
      return `    ${sign} ${`${safe(e.path)}${e.dir ? '/' : ''}`.padEnd(wide)}  ${c.dim(trackedNote(e) + detail)}`;
    }));
    out.push('');
  }

  if (r.git.length) {
    out.push(`  ${c.bold('git repository touched')}`);
    list(r.git.map((g) => `    ${c.yellow('~')} ${safe(g)}`));
    out.push('');
  }

  if (r.temp.entries.length) {
    out.push(`  ${c.bold(plural(r.temp.entries.length, 'entry', 'entries'))} in the temp folder ${c.dim(r.temp.dir)}${r.temp.own ? '' : c.dim(', maybe from another program')}`);
    const rows = groupTemp(r.temp.entries);
    const wide = Math.min(48, Math.max(...rows.slice(0, max).map((g) => safe(g.label).length)));
    list(rows.map((g) => `    ${c.green('+')} ${safe(g.label).padEnd(wide)}  ${c.dim(tempWhat(g))}`));
    out.push('');
  }

  if (r.home?.length) {
    out.push(`  ${c.bold('Home folder')} ${c.dim('(may be from another program, not counted)')}`);
    list(r.home.map((h) => `    ${h.change === 'new' ? '+' : h.change === 'deleted' ? '-' : '~'} ${safe(h.path)}`));
    out.push('');
  }

  const q = r.quiet;
  const shown = all ? Infinity : 4;
  const quiet = [];
  if (q.ignored.length) quiet.push(`git-ignored: ${names(q.ignored, shown, (e) => `${e.path}${e.dir ? '/' : ''}${e.change === 'new' ? '' : ` (${e.change})`}`)}`);
  const caches = [...q.caches, ...(all ? q.tempCaches.map((t) => `${t} in the temp folder`) : [])];
  if (caches.length) quiet.push(`caches: ${names(caches, shown)}`);
  if (q.rewritten.length) quiet.push(`written again with the same content: ${names(q.rewritten, shown)}`);
  if (q.daemons.length) quiet.push(`background service: ${names(q.daemons, shown, (p) => `${p.daemon} (pid ${p.pid})`)}`);
  if (all && q.maybeTemp.length) quiet.push(`also new in the shared temp folder, maybe from another program: ${names(q.maybeTemp, shown)}`);
  if (!r.checked.processes) quiet.push('processes were not checked: no way to list them on this system');
  if (q.userIgnored && all) quiet.push(`${plural(q.userIgnored, 'path')} skipped by --ignore`);
  if (quiet.length) {
    if (!r.clean) out.push(`  ${c.dim('Not counted')}`);
    out.push(...quiet.map((l) => c.dim(`${r.clean ? '  ' : '    '}${l}`)));
  } else if (out.at(-1) === '') out.pop();

  if (r.cleaned) out.push('', ...cleanedText(r.cleaned, c));
  else if (!r.clean && hints) {
    const h = [];
    if (r.processes.length || r.temp.entries.length || r.project.some((e) => e.change === 'new' && !e.tracked)) h.push('--clean stops the processes and moves the new files to a trash folder.');
    if (r.project.some((e) => e.change !== 'new' && e.tracked)) h.push('git diff shows what changed in tracked files, git restore brings them back.');
    if (/\btest|\b(jest|vitest|mocha|ava|tap)\b/.test(name) && !title) h.push('--each "test/**/*.test.js" node --test runs test files one by one and names the one that did it.');
    if (h.length) out.push('', ...h.map((l) => `  ${c.dim(l)}`));
  }
  return `${out.join('\n')}\n`;
}

function cleanedText(d, c) {
  const out = [];
  const did = [];
  if (d.killed) did.push(`stopped ${plural(d.killed, 'process', 'processes')}`);
  if (d.moved) did.push(`moved ${plural(d.moved, 'new entry', 'new entries')} to ${d.trash}`);
  out.push(`  ${c.green('Cleaned:')} ${did.join(', ') || 'nothing to do'}.`);
  if (d.stillRunning.length) out.push(`  ${c.red('Still running:')} pid ${d.stillRunning.join(', ')}`);
  for (const f of d.failed) out.push(`  ${c.red('Could not move')} ${safe(f.path)} (${f.why})`);
  if (d.moved) out.push(`  To put the files back: npx whatsleft --undo ${/\s/.test(d.trash) ? `"${d.trash}"` : d.trash}`);
  return out;
}

/** One line for each test file, then what each one left. */
export function eachText(results, { colour = false, all = false, width = 100 } = {}) {
  const c = painter(colour);
  const dirty = results.filter((x) => !x.report.clean);
  const failed = results.filter((x) => x.report.exitCode !== 0);
  const out = ['', `${dirty.length ? c.yellow('●') : c.green('✓')} ${c.bold('whatsleft')}: ran ${plural(results.length, 'file')} one by one, ${dirty.length ? `${dirty.length} left something behind` : 'none left anything behind'}${failed.length ? `, ${failed.length} failed` : ''}`];
  for (const { file, report: r } of dirty) {
    out.push('', `  ${c.bold(safe(file))}`);
    const body = text({ ...r, quiet: { ...r.quiet, caches: [], ignored: [], rewritten: [], tempCaches: [], maybeTemp: [], daemons: [] } }, { colour, all, width, hints: false });
    out.push(body.split('\n').slice(2).join('\n').trimEnd());
  }
  return `${out.join('\n')}\n`;
}

const md = (s) => safe(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\|/g, '\\|').replace(/`/g, "'");

/** Markdown for the summary page of a GitHub Actions run. */
export function markdown(results) {
  const out = ['## whatsleft', ''];
  const rows = [];
  for (const { file, report: r } of results) {
    const from = file ? `\`${md(file)}\` | ` : '';
    for (const p of r.processes) rows.push(`| ${from}process | \`${md(cut(shortCommand(p.command), 120))}\` ${p.ports.length ? `listening on ${md(p.ports.join(', '))}` : ''}${p.startedBy ? `, started by \`${md(p.startedBy)}\`` : ''} |`);
    for (const e of r.project) rows.push(`| ${from}file | \`${md(e.path)}${e.dir ? '/' : ''}\` ${trackedNote(e)} |`);
    for (const g of r.git) rows.push(`| ${from}git | ${md(g)} |`);
    for (const g of groupTemp(r.temp.entries)) rows.push(`| ${from}temp | \`${md(g.label)}\` ${tempWhat(g)} |`);
  }
  if (!rows.length) return `${[...out, results.length === 1 ? `\`${md(results[0].report.command.join(' '))}\` left nothing behind.` : `${results.length} files, none left anything behind.`].join('\n')}\n`;
  const each = results.some((x) => x.file);
  const shown = rows.slice(0, 200);
  out.push(each ? '| Test file | What | Left behind |' : '| What | Left behind |', each ? '|---|---|---|' : '|---|---|', ...shown);
  if (rows.length > shown.length) out.push('', `and ${rows.length - shown.length} more`);
  return `${out.join('\n')}\n`;
}

/** Workflow commands need these characters escaped. */
const enc = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** One warning for each kind, because GitHub shows only the first ten. */
export function annotations(results) {
  const out = [];
  for (const { file, report: r } of results) {
    const parts = [];
    if (r.processes.length) parts.push(`${plural(r.processes.length, 'process', 'processes')} still running: ${names(r.processes, 3, (p) => cut(shortCommand(p.command), 80) + (p.ports.length ? ` (${p.ports.join(', ')})` : ''))}`);
    if (r.project.length) parts.push(`${plural(r.project.length, 'change')} in the project: ${names(r.project, 5, (e) => e.path)}`);
    if (r.git.length) parts.push(`git repository touched: ${names(r.git, 5)}`);
    if (r.temp.entries.length) parts.push(`${plural(r.temp.entries.length, 'entry', 'entries')} in the temp folder: ${names(r.temp.entries, 5, (e) => e.name)}`);
    if (parts.length) out.push(`::warning ${file ? `file=${enc(file).replace(/:/g, '%3A').replace(/,/g, '%2C')},` : ''}title=whatsleft::${enc(parts.join('\n'))}`);
  }
  return out.length ? `${out.join('\n')}\n` : '';
}
