import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { BIN, FIX, alive, cli, commit, git, json, paths, project, put, stop, tempOf, windows } from './helpers.js';

const tick = windows ? 1500 : 1200; // how long a parent must live to be seen by the slowest way to list processes

// each test waits for processes most of the time
describe('whatsleft', { concurrency: windows ? 2 : 4 }, () => {
test('a tidy command: one line, exit code 0', async (t) => {
  const dir = project(t, { 'a.txt': 'a' });
  const r = await cli(dir, ['--fail'], "console.log('hello')");
  assert.equal(r.code, 0);
  assert.equal(r.out, 'hello\n');
  assert.match(r.err, /^\n✓ whatsleft: node -e .* left nothing behind \(exit 0, .*checked 1 file, the temp folder and processes\)\n$/);
});

test('output and exit code are passed through', async (t) => {
  const dir = project(t);
  const r = await cli(dir, [], "process.stdin.pipe(process.stdout); console.error('oops'); process.exitCode = 7", { input: 'in' });
  assert.equal(r.code, 7);
  assert.equal(r.out, 'in');
  assert.match(r.err, /^oops\n/);
  assert.equal((await cli(dir, ['--fail'], "require('fs').writeFileSync('x', ''); process.exit(3)")).code, 3, 'the exit code of the command wins');
});

test('a command that dies from a signal gives 128 + n', { skip: windows && 'no signals' }, async (t) => {
  assert.equal((await cli(project(t), [], "process.kill(process.pid, 'SIGTERM')")).code, 143);
});

test('new, changed, deleted, ignored and rewritten files', async (t) => {
  const dir = project(t, { '.gitignore': 'dist/\n*.log\n', 'keep.txt': 'same', 'şema.json': '{}', 'old/gone.txt': 'x', 'src/coverage/index.js': '1' });
  put(dir, { 'draft.txt': 'mine', 'notes.txt': 'not in git' });
  const { report, code } = await json(dir, ['--fail'], `const fs = require('fs');
    fs.writeFileSync('keep.txt', 'same'); fs.writeFileSync('şema.json', '{"a":1}'); fs.rmSync('old/gone.txt'); fs.rmSync('notes.txt');
    fs.writeFileSync('draft.txt', 'mine'); fs.mkdirSync('out/deep er/x', { recursive: true }); fs.writeFileSync('out/deep er/ğ.txt', '12345');
    fs.mkdirSync('dist'); fs.writeFileSync('dist/a.js', '1'); fs.writeFileSync('run.log', '1'); fs.mkdirSync('nothing');
    fs.mkdirSync('coverage'); fs.writeFileSync('coverage/lcov.info', ''); fs.writeFileSync('src/coverage/index.js', '2');`);
  assert.equal(code, 1);
  assert.deepEqual(paths(report.project), ['-notes.txt', '+nothing/', '-old/gone.txt', '+out/', '~src/coverage/index.js', '~şema.json']);
  assert.deepEqual(report.project.map((e) => e.tracked), [false, false, true, false, true, true]);
  assert.equal(report.project[3].bytes, 5);
  assert.deepEqual(paths(report.quiet.ignored), ['+dist/', '+run.log']);
  assert.deepEqual(report.quiet.caches, ['coverage']);
  assert.deepEqual(report.quiet.rewritten.sort(), ['draft.txt', 'keep.txt']);
});

test('works without git', async (t) => {
  const dir = project(t, { 'a.txt': 'a', 'b.txt': 'b' }, { git: false });
  const { report } = await json(dir, [], "const fs = require('fs'); fs.writeFileSync('a.txt', 'a'); fs.writeFileSync('b.txt', 'B'); fs.writeFileSync('c.txt', '')");
  assert.deepEqual(paths(report.project), ['~b.txt', '+c.txt']);
  assert.deepEqual(report.quiet.rewritten, ['a.txt']);
  assert.equal(report.checked.git, false);
});

test('only ignored files and caches count as clean', async (t) => {
  const dir = project(t, { '.gitignore': 'dist/\n', 'node_modules/a/index.js': '1' });
  const r = await json(dir, ['--fail'], "const fs = require('fs'); fs.mkdirSync('dist'); fs.writeFileSync('dist/x', ''); fs.mkdirSync('node_modules/.cache/x', { recursive: true })");
  assert.equal(r.code, 0);
  assert.equal(r.report.clean, true);
  assert.deepEqual(r.report.quiet.caches, ['node_modules/.cache']);
});

test('changes to the git repository itself', async (t) => {
  const dir = project(t, { 'a.txt': 'a' });
  const { report } = await json(dir, [], ['git', 'config', 'user.name', 'x']);
  assert.deepEqual(report.git, ['.git/config changed']);
  const r = await json(dir, [], ['git', 'checkout', '-q', '-b', 'topic']);
  assert.deepEqual(r.report.git, ['HEAD moved from main to topic', 'new branch topic']);
});

test('temp files are told apart from those of other programs', async (t) => {
  const dir = project(t);
  const { report } = await json(dir, [], `const fs = require('fs'), os = require('os'), path = require('path');
    fs.mkdtempSync(path.join(os.tmpdir(), 'my-')); fs.writeFileSync(path.join(os.tmpdir(), 'ş.txt'), '123'); fs.mkdirSync(path.join(os.tmpdir(), 'node-compile-cache'), { recursive: true })`);
  assert.equal(report.temp.entries.length, 2);
  assert.equal(report.temp.entries[1].name, 'ş.txt');
  assert.equal(path.dirname(report.temp.dir), tempOf(dir));
  assert.deepEqual(report.quiet.tempCaches, ['node-compile-cache']);
});

test('our own temp folder goes away when nothing is in it', async (t) => {
  const { report } = await json(project(t), [], "require('fs').mkdirSync(require('path').join(require('os').tmpdir(), 'node-compile-cache'), { recursive: true })");
  assert.equal(existsSync(report.temp.dir), false);
});

test('--shared-tmp uses the normal temp folder', async (t) => {
  const dir = project(t);
  const name = 'shared';
  const { report } = await json(dir, ['--shared-tmp'], `require('fs').writeFileSync(require('path').join(require('os').tmpdir(), '${name}'), '')`);
  assert.equal(report.temp.own, false);
  assert.ok(report.temp.entries.some((e) => e.name === name));
});

for (const [title, depth, env] of /** @type {const} */ ([
  ['a detached server', 0, 'keep'], ['a server whose parents are gone (double fork)', 2, 'keep'],
  ['a server without our marker variable', 0, 'clean'], ['a double fork without our marker variable', 1, 'clean'],
])) {
  test(`finds ${title}, with its port`, async (t) => {
    const dir = project(t);
    const { report, code } = await json(dir, ['--fail'], ['node', FIX('leak.js'), String(depth), env, String(tick)]);
    stop(t, report);
    assert.equal(code, 1);
    // wmic under Wine knows no command lines, only names
    const nameless = windows && report.processes.every((p) => p.command === 'node.exe');
    const servers = report.processes.filter((p) => (nameless ? !report.processes.some((c) => c.parent === p.pid) : /server\.js/.test(p.command)));
    assert.equal(servers.length, 1, JSON.stringify(report.processes));
    if (!nameless || servers[0].ports.length) assert.match(servers[0].ports[0], /^127\.0\.0\.1:\d+$/);
    assert.ok(alive(servers[0].pid));
    if (!nameless) assert.match(servers[0].startedBy ?? '', /leak\.js$/, JSON.stringify(report.processes));
  });
}

test('a parent that is gone at once is no problem with the marker', { skip: windows && 'needs the marker' }, async (t) => {
  const { report } = await json(project(t), [], ['node', FIX('leak.js'), '3', 'keep', '0']);
  stop(t, report);
  assert.equal(report.processes.length, 1);
});

test('setsid, nohup and a killed parent', { skip: windows && 'POSIX tools' }, async (t) => {
  const dir = project(t);
  const script = "exec >/dev/null 2>&1; setsid sleep 41 & nohup sleep 42 & (sleep 43 &) ; sh -c 'sleep 44 & kill -9 $$' ; sleep 0.1";
  const { report } = await json(dir, [], ['sh', '-c', script]);
  stop(t, report);
  assert.deepEqual(report.processes.map((p) => p.command).sort(), ['sleep 41', 'sleep 42', 'sleep 43', 'sleep 44'].filter((c) => process.platform === 'linux' || c !== 'sleep 41'));
});

test('a process that ends within the grace time is fine', async (t) => {
  const code = "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 400)'], { detached: true, stdio: 'ignore' }).unref()";
  assert.equal((await json(project(t), ['--grace', windows ? '8000' : '3000'], code)).report.clean, true);
});

test('processes that were there before are never ours', async (t) => {
  const other = spawn(process.execPath, [FIX('server.js')], { stdio: 'ignore' });
  t.after(() => other.kill('SIGKILL'));
  await once(other, 'spawn');
  const { report } = await json(project(t), ['--clean'], '0');
  assert.deepEqual(report.processes, []);
  assert.ok(alive(other.pid));
});

test('--clean stops processes and moves only new files, --undo brings them back', async (t) => {
  const dir = project(t, { 'a.txt': 'a', 'b.txt': 'b', '.gitignore': '*.log' });
  put(dir, { 'mine.txt': 'was here before' });
  const code = `const fs = require('fs'), os = require('os'), path = require('path');
    require('child_process').spawn(process.execPath, [${JSON.stringify(FIX('server.js'))}], { detached: true, stdio: 'ignore' }).unref();
    fs.writeFileSync('a.txt', 'changed'); fs.rmSync('b.txt'); fs.mkdirSync('çöp/x', { recursive: true }); fs.writeFileSync('çöp/x/1', '1'); fs.writeFileSync('new.txt', 'n');
    fs.writeFileSync('x.log', ''); fs.writeFileSync(path.join(os.tmpdir(), 't.bin'), '');  setTimeout(() => {}, ${tick})`;
  const { report } = await json(dir, ['--clean'], code);
  assert.equal(report.processes.length, 1);
  assert.equal(alive(report.processes[0].pid), false);
  assert.equal(report.cleaned.killed, 1);
  assert.equal(report.cleaned.moved, 3);
  assert.deepEqual(readdirSync(dir).sort(), ['.git', '.gitignore', 'a.txt', 'mine.txt', 'x.log']);
  assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'changed');
  assert.equal(existsSync(report.temp.dir), false);

  writeFileSync(path.join(dir, 'new.txt'), 'in the way');
  const u = await cli(dir, ['--undo', report.cleaned.trash]);
  assert.equal(u.code, 1);
  assert.match(u.err, /Put back 2 entries[^]*new\.txt \(something else is there now\)/);
  assert.equal(readFileSync(path.join(dir, 'çöp/x/1'), 'utf8'), '1');
  assert.equal(readFileSync(path.join(dir, 'new.txt'), 'utf8'), 'in the way');
  rmSync(path.join(dir, 'new.txt'));
  assert.equal((await cli(dir, ['--undo', report.cleaned.trash])).code, 0);
  assert.equal(readFileSync(path.join(dir, 'new.txt'), 'utf8'), 'n');
  assert.equal(existsSync(report.cleaned.trash), false);
});

test('--clean leaves files alone that the command only moved or renamed', async (t) => {
  const dir = project(t, { 'tracked.txt': 't' });
  put(dir, { 'notes.txt': 'precious', 'data/d.txt': 'precious, too', 'conf.txt': 'my own settings' });
  await new Promise((r) => { setTimeout(r, 300); });
  const code = `const fs = require('fs'), tmp = require('path').join(require('os').tmpdir(), 'kept');
    fs.renameSync('notes.txt', 'notes.bak'); fs.renameSync('data', 'data2'); fs.renameSync('tracked.txt', tmp);
    const st = fs.statSync('conf.txt'); fs.copyFileSync('conf.txt', 'conf.bak'); fs.utimesSync('conf.bak', st.atime, st.mtime); fs.writeFileSync('conf.txt', 'changed');
    fs.writeFileSync('made.txt', 'm')`;
  const { report } = await json(dir, ['--clean'], code);
  assert.equal(report.cleaned.moved, 1);
  assert.equal(readFileSync(path.join(dir, 'notes.bak'), 'utf8'), 'precious');
  assert.equal(readFileSync(path.join(dir, 'data2/d.txt'), 'utf8'), 'precious, too');
  assert.equal(readFileSync(path.join(report.temp.dir, 'kept'), 'utf8'), 't');
  assert.ok(!existsSync(path.join(dir, 'made.txt')));
  assert.equal(report.cleaned.failed.filter((f) => /older than the command/.test(f.why)).length, report.cleaned.failed.length);
  assert.ok(report.cleaned.failed.length >= 3);
});

test('a submodule: git-ignored files still count as ignored, checked out files as tracked', async (t) => {
  const dir = project(t, { '.gitignore': 'dist/\n' });
  put(dir, { 'sub/lib.js': '1' });
  commit(path.join(dir, 'sub'));
  git(dir, 'add', 'sub'); // the same entry in the index that "git submodule add" makes
  git(dir, 'commit', '-qm', 'sub');
  const code = "const fs = require('fs'); fs.mkdirSync('dist'); fs.writeFileSync('dist/a', ''); fs.writeFileSync('sub/new', ''); fs.writeFileSync('sub/added', ''); require('child_process').execSync('git add added', { cwd: 'sub' })";
  const { report } = await json(dir, ['--clean'], code);
  assert.deepEqual(paths(report.project).filter((p) => p.startsWith('+')), ['+sub/added', '+sub/new']);
  assert.deepEqual(paths(report.quiet.ignored), ['+dist/']);
  assert.ok(existsSync(path.join(dir, 'dist/a')));
  assert.ok(existsSync(path.join(dir, 'sub/added')));
  assert.ok(!existsSync(path.join(dir, 'sub/new')));
});

test('--clean keeps an ignored folder inside of a new one, and what was in a cache folder before', async (t) => {
  const dir = project(t, { '.gitignore': 'node_modules/\n' });
  put(dir, { 'coverage/mine.txt': 'was here before' });
  const code = "const fs = require('fs'); fs.mkdirSync('pkg/node_modules/x', { recursive: true }); fs.writeFileSync('pkg/node_modules/x/i.js', ''); fs.writeFileSync('pkg/a.js', ''); fs.writeFileSync('coverage/n', ''); require('child_process').execSync('git add -f coverage/n')";
  const { report } = await json(dir, ['--clean'], code);
  assert.deepEqual(paths(report.project), ['+coverage/n', '+pkg/']);
  assert.ok(existsSync(path.join(dir, 'pkg/node_modules/x/i.js')));
  assert.ok(!existsSync(path.join(dir, 'pkg/a.js')));
  assert.ok(existsSync(path.join(dir, 'coverage/mine.txt')));
});

test('--clean keeps tracked and ignored files in a cache folder inside of a new folder', async (t) => {
  const dir = project(t, { '.gitignore': '*.log\n' });
  const code = "const fs = require('fs'); for (const d of ['p', 'q']) { fs.mkdirSync(d + '/node_modules', { recursive: true }); fs.writeFileSync(d + '/a.js', ''); } fs.writeFileSync('p/node_modules/i.js', ''); fs.writeFileSync('q/node_modules/x.log', ''); require('child_process').execSync('git add -f p/node_modules/i.js')";
  const { report } = await json(dir, ['--clean'], code);
  assert.equal(report.cleaned.moved, 2);
  for (const f of ['p/node_modules/i.js', 'q/node_modules/x.log']) assert.ok(existsSync(path.join(dir, f)), f);
  for (const f of ['p/a.js', 'q/a.js']) assert.ok(!existsSync(path.join(dir, f)), f);
});

test('--each --clean: folders of the same name come back from both trash folders, a deleted file that is written again stays', async (t) => {
  const dir = project(t, { 'e/1.js': '', 'e/2.js': '' });
  put(dir, { 'mine.db': 'old' });
  const code = "const fs = require('fs'), n = process.argv[1].slice(-4, -3); fs.mkdirSync('out/in', { recursive: true }); fs.writeFileSync('out/in/' + n, n); fs.writeFileSync('out/same', n); if (n === '1') fs.rmSync('mine.db'); else fs.writeFileSync('mine.db', 'new');";
  const { report } = await json(dir, ['--clean', '--each', 'e/*.js'], code);
  assert.deepEqual(report.map((r) => r.cleaned.moved), [1, 1]);
  assert.match(report[1].cleaned.failed[0].why, /an earlier command deleted/);
  assert.equal(readFileSync(path.join(dir, 'mine.db'), 'utf8'), 'new');
  assert.ok(!existsSync(path.join(dir, 'out')));
  assert.equal((await cli(dir, ['--undo', report[0].cleaned.trash])).code, 0);
  const second = await cli(dir, ['--undo', report[1].cleaned.trash]);
  assert.equal(second.code, 1);
  assert.match(second.err, /out.same \(something else is there now\)/);
  assert.deepEqual(readdirSync(path.join(dir, 'out/in')).sort(), ['1', '2']);
  assert.equal(readFileSync(path.join(dir, 'out/same'), 'utf8'), '1');
  assert.equal(readFileSync(path.join(report[1].cleaned.trash, '0/out/same'), 'utf8'), '2');
});

test('--clean leaves files alone that the command added to git', async (t) => {
  const dir = project(t);
  const { report } = await json(dir, ['--clean'], "require('fs').writeFileSync('n.txt', ''); require('child_process').execSync('git add n.txt')");
  assert.equal(report.project[0].tracked, true);
  assert.ok(existsSync(path.join(dir, 'n.txt')));
});

test('--clean text says what it did and how to undo it', async (t) => {
  const dir = project(t);
  const r = await cli(dir, ['--clean'], "require('fs').writeFileSync('n.txt', 'abc')");
  assert.match(r.err, /1 change in the project\n {4}\+ n\.txt {2}new, 3 B\n\n {2}Cleaned: moved 1 new entry to (.*)\.\n {2}To put the files back: npx whatsleft --undo "?\1/);
});

test('--ignore, --ignore-process and package.json', async (t) => {
  const dir = project(t, { 'package.json': { whatsleft: { ignore: ['*.tmp'] } } });
  const code = `const fs = require('fs'); fs.writeFileSync('a.tmp', ''); fs.mkdirSync('out/b', { recursive: true }); fs.writeFileSync('out/b/x', ''); fs.writeFileSync('keep', '');
    fs.writeFileSync(require('path').join(require('os').tmpdir(), 'q.tmp'), '');
    require('child_process').spawn(process.execPath, [${JSON.stringify(FIX('server.js'))}, 'pid.tmp'], { detached: true, stdio: 'ignore' }).unref(); setTimeout(() => {}, ${tick})`;
  const { report } = await json(dir, ['--ignore', 'out/**', '--ignore-process', 'server.js'], code);
  process.kill(Number(readFileSync(path.join(dir, 'pid.tmp'), 'utf8')), 'SIGKILL');
  assert.deepEqual(paths(report.project), ['+keep']);
  assert.deepEqual(report.temp.entries, []);
  assert.deepEqual(report.processes.filter((p) => p.command !== 'node.exe'), []); // no command lines under Wine
});

test('--each names the test file', async (t) => {
  const dir = project(t, {
    'test/a ı.test.js': "require('fs').writeFileSync('a.out', '')",
    'test/deep/b.test.js': '',
    'test/deep/c.test.js': `require('child_process').spawn(process.execPath, [${JSON.stringify(FIX('server.js'))}], { detached: true, stdio: 'ignore' }).unref(); setTimeout(() => {}, ${tick})`,
    'test/deep/d.test.js': "console.log('why it failed'); process.exit(4)",
  });
  const r = await json(dir, ['--each', 'test/**/*.test.js'], ['node', '{}']);
  stop(t, r.report);
  assert.equal(r.code, 4);
  assert.deepEqual(r.report.map((x) => [x.file, x.clean, x.exitCode]), [['test/a ı.test.js', false, 0], ['test/deep/b.test.js', true, 0], ['test/deep/c.test.js', false, 0], ['test/deep/d.test.js', true, 4]]);
  assert.match(r.err, /✗ test\/deep\/d\.test\.js .*exit 4\n {4}why it failed/);
  const text = await cli(dir, ['--clean', '--each', 'test/**/*.test.js'], ['node']);
  assert.match(text.err, /ran 4 files one by one, 1 left something behind, 1 failed/, 'a.out was there already');
});

test('--github writes a summary and warnings', async (t) => {
  const dir = project(t);
  const sum = path.join(path.dirname(dir), 'summary.md');
  const r = await cli(dir, ['--github'], "require('fs').writeFileSync('a|b'.replace('|', process.platform === 'win32' ? '-' : '|'), '')", { env: { GITHUB_STEP_SUMMARY: sum } });
  assert.match(r.out, /^::warning title=whatsleft::1 change in the project: a.b\n$/);
  assert.match(readFileSync(sum, 'utf8'), /^## whatsleft\n\n\| What \| Left behind \|\n\|---\|---\|\n\| file \| `a(\\\||-)b` new \|\n$/);
});

test('starts npm scripts, shell strings and arguments with odd characters', async (t) => {
  const dir = project(t, { 'args.js': 'console.log(JSON.stringify(process.argv.slice(2)))', 'package.json': { scripts: { hi: 'node args.js' } } });
  const odd = ['a b', '"q"', '100%', '^&|<>', '', 'ş', 'end\\'];
  assert.deepEqual(JSON.parse((await cli(dir, ['--'], ['node', 'args.js', ...odd])).out), odd);
  assert.equal((await cli(dir, [], ['node args.js one && node args.js two'])).out.replace(/\r/g, ''), '["one"]\n["two"]\n');
});

test('npm test', { skip: windows && os.release().startsWith('10.0.19') && 'the npm shim hangs under Wine' }, async (t) => {
  const dir = project(t, { 'package.json': { scripts: { test: 'node -e "process.exit(5)"' } } });
  assert.equal((await cli(dir, [], ['npm', 'test', '--silent'])).code, 5);
});

test('git is missing', { skip: windows && 'PATH is needed to start node here' }, async (t) => {
  const dir = project(t, { 'a.txt': 'a' });
  const { report } = await json(dir, [], [process.execPath, '-e', "require('fs').writeFileSync('b', '')"], { env: { PATH: '/nowhere' } });
  assert.deepEqual([paths(report.project), report.checked.git], [['+b'], false]);
});

test('friendly errors', async (t) => {
  const dir = project(t);
  const bad = async (options, command, re) => {
    const r = await cli(dir, options, command);
    assert.equal(r.code, 2);
    assert.match(r.err, re);
    assert.equal(r.err.trim().split('\n').length, 1, r.err);
  };
  await bad([], [], /no command given/);
  await bad(['--nope'], ['x'], /unknown option --nope/);
  await bad(['--each', 'x/*.js'], ['node'], /no file matches x\/\*\.js/);
  await bad(['--root', 'nowhere'], ['node'], /no such folder: nowhere/);
  await bad(['--undo', '.'], [], /is not a trash folder/);
  await bad(['--grace', 'x'], ['node'], /--grace needs a number/);
  await bad(['--root', path.parse(dir).root], ['node'], /too big to watch/);
  if (!windows) await bad([], ['no-such-program-here'], /command not found: no-such-program-here/);
});

test('Ctrl+C: waits for the command and still reports', { skip: windows && 'no signals' }, async (t) => {
  const dir = project(t);
  const child = spawn(process.execPath, [BIN, 'node', '-e', "process.on('SIGINT', () => { require('fs').writeFileSync('late', ''); process.exit(9) }); console.log('up'); setTimeout(() => {}, 30000)"], { cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: tempOf(dir) } });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  await once(child.stdout, 'data');
  process.kill(-(/** @type {number} */ (child.pid)), 'SIGINT');
  const [code] = await once(child, 'exit');
  assert.equal(code, 9);
  assert.match(err, /\+ late/);
});

test('a folder below the top of the repository', async (t) => {
  const dir = project(t, { 'pkg/a.txt': 'a', '.gitignore': 'pkg/out\n' });
  const { report } = await json(path.join(dir, 'pkg'), [], "const fs = require('fs'); fs.writeFileSync('a.txt', 'b'); fs.writeFileSync('out', ''); fs.writeFileSync('n', '')");
  assert.deepEqual(paths(report.project), ['~a.txt', '+n']);
  assert.equal(report.project[0].tracked, true);
  assert.deepEqual(paths(report.quiet.ignored), ['+out']);
});

test('a command that commits', async (t) => {
  const dir = project(t, { 'a.txt': 'a' });
  const { report } = await json(dir, [], "require('fs').writeFileSync('a.txt', 'b'); require('child_process').execSync('git -c user.name=test -c user.email=test@example.invalid commit -qam x')");
  assert.deepEqual(paths(report.project), ['~a.txt']);
  assert.match(report.git[0], /^branch main moved to [0-9a-f]{7}$/);
});
});
