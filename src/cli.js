import { appendFileSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { walk } from './files.js';
import { fileMatcher, ignorer } from './glob.js';
import { undo } from './clean.js';
import { open, quietly } from './session.js';
import { annotations, eachText, markdown, painter, plural, safe, text, time } from './report.js';

const HELP = `whatsleft: what did that command leave behind?

Usage
  whatsleft [options] <command> [args...]

Runs the command as usual, then lists the files, temp entries, processes and
open ports that are still there.

Examples
  npx whatsleft npm test
  npx whatsleft --fail npm test                          exit code 1 when something is left
  npx whatsleft --clean npm test                         tidy up afterwards
  npx whatsleft --each "test/**/*.test.js" node --test   which test file did it?

Options (before the command)
  --each <glob>            run the command once for each file and tell them apart;
                           {} in the command is the file, otherwise it goes at the end
  --fail                   exit with 1 when something is left and the command itself passed
  --clean                  stop leftover processes, move new files to a trash folder.
                           Changed and deleted files are never touched
  --undo <folder>          put the files from such a trash folder back
  --ignore <glob>          skip these paths and temp names; repeat it for more
  --ignore-process <text>  skip processes with this text in their command line
  --grace <ms>             how long processes may take to end, default 1000
  --root <folder>          folder to watch, default is the current one
  --shared-tmp             let the command use the normal temp folder
  --home                   also list changes to the dotfiles in your home folder
  --all                    show long lists in full
  --json                   print the report as JSON on stdout (the command's output goes to stderr)
  --github                 write a job summary and warnings for GitHub Actions
  -h, --help
  -v, --version

"whatsleft": { "ignore": [], "ignoreProcess": [] } in package.json works like the options.

Exit code: the one of the command. 1 with --fail when something is left.
2 when whatsleft was used wrongly or could not start the command.
`;

const FLAGS = { fail: 0, clean: 0, 'shared-tmp': 0, home: 0, all: 0, json: 0, github: 0, help: 0, version: 0, each: 1, undo: 1, ignore: 2, 'ignore-process': 2, grace: 1, root: 1 };

const usage = (message) => Object.assign(new Error(message), { usage: true });

/** Our options end at the first word that isn't one. The rest belongs to the command. */
export function parse(argv) {
  /** @type {Record<string, any>} */
  const o = { ignore: [], 'ignore-process': [] };
  let i = 0;
  for (; i < argv.length; i++) {
    let a = argv[i];
    if (a === '--') { i++; break; }
    if (a === '-h') a = '--help';
    if (a === '-v') a = '--version';
    if (!a.startsWith('-') || a === '-') break;
    const m = /^--([a-z-]+)(?:=(.*))?$/s.exec(a);
    if (!m || !Object.hasOwn(FLAGS, m[1])) throw usage(`unknown option ${a}. Options of the command go after the command.`);
    const [, name, inline] = m;
    const kind = FLAGS[name];
    if (!kind) {
      if (inline !== undefined) throw usage(`--${name} takes no value`);
      o[name] = true;
      continue;
    }
    const value = inline ?? argv[++i];
    if (value === undefined || value === '') throw usage(`--${name} needs a value`);
    if (kind === 2) o[name].push(value);
    else o[name] = value;
  }
  return { o, command: argv.slice(i) };
}

function config(root) {
  let c;
  try {
    c = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8').replace(/^\ufeff/, '')).whatsleft;
  } catch {
    return { ignore: [], ignoreProcess: [] };
  }
  const list = (key) => {
    const v = c?.[key] ?? [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw usage(`"whatsleft.${key}" in package.json must be a list of strings`);
    return v;
  };
  return { ignore: list('ignore'), ignoreProcess: list('ignoreProcess') };
}

const useColour = (stream) => {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR !== undefined) return process.env.FORCE_COLOR !== '0';
  return Boolean(stream.isTTY) && process.env.TERM !== 'dumb';
};

/** @returns {Promise<number>} exit code */
export async function main(argv) {
  const { o, command } = parse(argv);
  if (o.help) return process.stdout.write(HELP), 0;
  if (o.version) return process.stdout.write(`${JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version}\n`), 0;
  const err = process.stderr;
  if (o.undo) {
    const r = undo(path.resolve(o.undo));
    err.write(`Put back ${plural(r.back.length, 'entry', 'entries')}.\n`);
    for (const f of r.failed) err.write(`Not put back: ${safe(f.path)} (${f.why})\n`);
    return r.failed.length ? 1 : 0;
  }
  if (!command.length) throw usage('no command given. Try: npx whatsleft npm test');
  const grace = Number(o.grace ?? 1000);
  if (!Number.isFinite(grace) || grace < 0) throw usage('--grace needs a number of milliseconds');

  let root;
  try {
    root = realpathSync(path.resolve(o.root ?? '.'));
    if (!statSync(root).isDirectory()) throw new Error();
  } catch {
    throw usage(`--root: no such folder: ${o.root}`);
  }
  if (root === path.parse(root).root || root === realpathSync(os.homedir())) {
    throw usage(`${root} is too big to watch. Go to a project folder, or name one with --root.`);
  }

  const conf = config(root);
  const colour = useColour(err);
  const width = err.columns ?? 100;
  let child;
  const session = await open({
    root,
    cwd: process.cwd(),
    ignore: [...conf.ignore, ...o.ignore],
    ignoreProcess: [...conf.ignoreProcess, ...o['ignore-process']],
    grace,
    home: o.home,
    sharedTemp: o['shared-tmp'],
    keep: Boolean(o.each),
    onStart: (c) => { child = c; },
  });

  // Ctrl+C goes to the command as well. Wait for it, then report: that is when things get left behind.
  let interrupted = false;
  process.on('SIGINT', () => { interrupted = true; });
  for (const s of /** @type {const} */ (['SIGTERM', 'SIGHUP'])) process.on(s, () => { interrupted = true; child?.kill(s); });

  /** @type {{ file?: string, report: any }[]} */
  const results = [];
  try {
    if (!o.each) {
      const report = await session.run(command, { stdio: o.json ? ['inherit', 2, 'inherit'] : 'inherit' });
      results.push({ report });
      const human = !o.json;
      if (human) err.write(`\n${text(report, { colour, all: o.all, width, hints: !o.clean })}`);
      if (o.clean && !report.clean) {
        await report.cleanUp();
        if (human) err.write(`\n${text(report, { colour, all: o.all, width }).split('\n').slice(-lines(report.cleaned)).join('\n')}`);
      }
    } else {
      const c = painter(colour);
      const match = fileMatcher(o.each);
      const skip = ignorer(conf.ignore);
      const files = [...walk(root).files.keys()].filter((f) => match(f) && !skip(f)).sort();
      if (!files.length) throw usage(`--each: no file matches ${o.each}`);
      for (const file of files) {
        if (interrupted) break;
        const arg = path.relative(process.cwd(), path.join(root, file)) || file;
        const full = command.some((a) => a.includes('{}')) ? command.map((a) => a.replaceAll('{}', arg)) : [...command, arg];
        const { value: report, output } = await quietly((stdio) => session.run(full, { stdio }));
        results.push({ file, report });
        const n = report.processes.length + report.project.length + report.temp.entries.length + report.git.length;
        const mark = report.exitCode ? c.red('✗') : n ? c.yellow('●') : c.green('✓');
        err.write(`${mark} ${safe(file)} ${c.dim(`${time(report.durationMs)}${report.exitCode ? `, exit ${report.exitCode}` : ''}${n ? `, left ${plural(n, 'thing')}` : ''}`)}\n`);
        if (report.exitCode && output.trim()) err.write(`${output.trimEnd().split('\n').slice(-30).map((l) => `    ${l}`).join('\n')}\n`);
        if (o.clean && !report.clean) await report.cleanUp();
      }
      if (!o.json) err.write(eachText(results, { colour, all: o.all, width }));
    }
  } finally {
    session.close();
  }

  if (o.json) {
    const plain = results.map(({ file, report }) => (file ? { file, ...report } : report));
    process.stdout.write(`${JSON.stringify(o.each ? plain : plain[0], (k, v) => (k === 'list' || k === 'whole' ? undefined : v), 2)}\n`);
  }
  if (o.github) {
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown(results));
    (o.json ? err : process.stdout).write(annotations(results));
  }
  const failed = results.find((x) => x.report.exitCode)?.report.exitCode;
  if (failed) return failed;
  return o.fail && results.some((x) => !x.report.clean) ? 1 : 0;
}

/** Lines of the "Cleaned" part, which is the end of the text. */
const lines = (d) => 2 + (d.stillRunning.length ? 1 : 0) + d.failed.length + (d.moved ? 1 : 0);
