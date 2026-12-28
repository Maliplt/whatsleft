import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { toTrash, undo } from '../src/clean.js';
import { fileMatcher, ignorer } from '../src/glob.js';
import { origin } from '../src/session.js';
import { parse } from '../src/cli.js';
import { Tracker, daemonOf } from '../src/procs/index.js';
import { parseNetTcp, parseStat } from '../src/procs/linux.js';
import { parseLsof, parseMarked, parsePs } from '../src/procs/mac.js';
import { parseNetstat, parseRows, parseWmic } from '../src/procs/windows.js';
import { annotations, groupTemp, shortCommand, size, text } from '../src/report.js';
import { findOnWindows, quoteCmd } from '../src/spawn.js';

test('globs', () => {
  const ig = ignorer(['*.log', 'out/', 'a/**/z.txt', './b/{c,d}?.js', '[ab]x']);
  for (const p of ['x.log', 'deep/x.log', 'out/a/b', 'deep/out/a', 'a/z.txt', 'a/1/2/z.txt', 'b/c1.js', 'b/d2.js', 'ax', 'q/bx/file']) assert.ok(ig(p), p);
  for (const p of ['x.logs', 'outer/a', 'b/e1.js', 'c/b/c1.js', 'cx', 'axe']) assert.ok(!ig(p), p);
  assert.ok(!ignorer([])('a'));
  const m = fileMatcher('test/**/*.test.{js,ts}');
  assert.ok(m('test/a.test.js') && m('test/b/c/a.test.ts') && !m('src/test/a.test.js') && !m('test/a.js'));
  assert.ok(fileMatcher('a(b)+.js')('a(b)+.js'));
});

test('options end where the command starts', () => {
  assert.deepEqual(parse(['--fail', '--ignore=a', '--ignore', 'b', 'npm', 'test', '--fail']), { o: { fail: true, ignore: ['a', 'b'], 'ignore-process': [] }, command: ['npm', 'test', '--fail'] });
  assert.deepEqual(parse(['--', '--odd']).command, ['--odd']);
  assert.throws(() => parse(['--each']), /needs a value/);
  assert.throws(() => parse(['--fail=1']), /takes no value/);
  assert.throws(() => parse(['--constructor']), /unknown option/);
});

test('netstat in English, German and Turkish', () => {
  const en = `
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1040
  TCP    127.0.0.1:4873         0.0.0.0:0              LISTENING       9124
  TCP    127.0.0.1:4873         127.0.0.1:52011        ESTABLISHED     9124
  TCP    [::]:4873              [::]:0                 LISTENING       9124
  TCP    [::1]:3000             [::]:0                 LISTENING       77
  UDP    0.0.0.0:5353           *:*                                    2200
`;
  const want = [[1040, ['0.0.0.0:135']], [9124, ['127.0.0.1:4873', '[::]:4873']], [77, ['[::1]:3000']]];
  assert.deepEqual([...parseNetstat(en)], want);
  // the OEM code page turns the umlaut into another byte, which must not matter
  assert.deepEqual([...parseNetstat(en.replace(/LISTENING/g, 'ABH\u2122REN ').replace(/ESTABLISHED/, 'HERGESTELLT'))], want);
  assert.deepEqual([...parseNetstat(en.replace(/LISTENING/g, 'D\u02dcNLEN\u02dcYOR').replace(/ESTABLISHED/, 'KURULDU').replace(/\n/g, '\r\n'))], want);
  assert.deepEqual([...parseNetstat('')], []);
});

test('the process list of PowerShell', () => {
  const rows = '4\t0\t0\tSystem\t\r\n9124\t880\t1766543210123\tnode.exe\t"C:\\Program Files\\nodejs\\node.exe" sunucu-ışık.js\n';
  assert.deepEqual(parseRows(rows), [
    { pid: 4, ppid: 0, start: '0', startMs: undefined, name: 'System', cmd: 'System' },
    { pid: 9124, ppid: 880, start: '1766543210123', startMs: 1766543210123, name: 'node.exe', cmd: '"C:\\Program Files\\nodejs\\node.exe" sunucu-ışık.js' },
  ]);
});

test('the process list of wmic', () => {
  const table = [
    'CommandLine                     CreationDate               Name        ParentProcessId  ProcessId  ',
    '                                                           System      0                4          ',
    'node  server.js ProcessId       20261224101530.123456+180  node.exe    880              9124       ',
    '', '',
  ].join('\r\r\n');
  const got = parseWmic(table);
  assert.equal(got.length, 2);
  assert.deepEqual(got[1], { pid: 9124, ppid: 880, start: '20261224101530.123456+180', startMs: Date.UTC(2026, 11, 24, 7, 15, 30, 123), name: 'node.exe', cmd: 'node  server.js ProcessId' });
  assert.deepEqual(parseWmic('Node - PC\r\nERROR:\r\nDescription = Invalid query'), []);
});

test('ps and lsof on macOS', () => {
  const ps = `    1     0 Ss   Tue Dec 23 08:00:01 2026     /sbin/launchd
  812     1 S    Thu Dec 24 10:15:30 2026     node server.js --name "a b"
  813   812 Z    Thu Dec 24 10:15:31 2026     (node)
`;
  const got = parsePs(ps);
  assert.deepEqual(got.map((p) => [p.pid, p.ppid, p.name, p.cmd]), [[1, 0, 'launchd', '/sbin/launchd'], [812, 1, 'node', 'node server.js --name "a b"']]);
  assert.ok(got[1].startMs > 0);
  const [ending] = parsePs('  812     1 ?Es  Thu Dec 24 10:15:30 2026     (node)');
  assert.deepEqual([ending.name, ending.cmd], ['node', ''], 'the command line is gone while it ends');
  assert.deepEqual([...parseMarked('  812 node server.js TERM=xterm WHATSLEFT_ID=aa.bb PATH=/bin\n  900 node x WHATSLEFT_ID=cc\n', 'bb')], [812]);
  assert.deepEqual([...parseLsof('p812\nf21\nn127.0.0.1:4873\nf22\nn[::1]:4873\np900\nf3\nn*:3000\n')], [[812, ['127.0.0.1:4873', '[::1]:4873']], [900, ['*:3000']]]);
});

test('/proc on Linux', () => {
  assert.deepEqual(parseStat('77 (a) b (c)) S 12 77 77 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 1 0 998877 1 2'), { pid: 77, name: 'a) b (c)', state: 'S', ppid: 12, start: '998877' });
  assert.equal(parseStat(''), null);
  const line = (addr, st, inode) => `   0: ${addr} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0 100 0`;
  const tcp = ['  sl  local_address ...', line('0100007F:1309', '0A', 11), line('0100007F:1309', '01', 12), line('00000000000000000000000000000000:0BB8', '0A', 13),
    line('00000000000000000000000001000000:0BB8', '0A', 14), line('0000000000000000FFFF00000100007F:0050', '0A', 15)].join('\n');
  assert.deepEqual([...parseNetTcp(tcp)], [['11', '127.0.0.1:4873'], ['13', '[::]:3000'], ['14', '[::1]:3000'], ['15', '127.0.0.1:80']]);
});

const fake = () => ({ name: 'fake', interval: 1, list: async () => [], marked: async () => new Set(), ports: async () => new Map(), close() {} });
const P = (pid, ppid, start, cmd = `p${pid}`, startMs = undefined) => ({ pid, ppid, start, startMs, name: cmd, cmd });

test('tracker: follows children after the parent is gone', async () => {
  const t = new Tracker(fake(), 'm');
  t.root = 10;
  await t.take([P(10, 1, 'a'), P(11, 10, 'b')], 1000);
  await t.take([P(11, 10, 'b'), P(12, 11, 'c')], 1100); // Windows: 10 is gone, its number stays
  await t.take([P(12, 1, 'c'), P(99, 1, 'x')], 1200); // Linux: 12 now belongs to init
  assert.deepEqual([...t.known.keys()], [10, 11, 12]);
});

test('tracker: a stranger with a recycled number is not ours', async () => {
  const t = new Tracker(fake(), 'm');
  t.root = 10;
  await t.take([P(10, 1, 'a'), P(11, 10, 'b', 'mine', 500)], 1000);
  await t.take([P(11, 1, 'later'), P(20, 11, 'z')], 9000); // somebody else is 11 now
  assert.ok(!t.known.has(20));
  await t.take([P(30, 11, 'y', 'late', 60000)], 9500); // child of the new 11, which is gone too
  assert.ok(!t.known.has(30));
  t.before.set(40, 'old');
  assert.ok(t.isOld(P(40, 10, 'old')), 'there before us, although its dead parent had our number');
  assert.ok(!t.isOld(P(40, 10, 'new')));
});

test('tracker: more ways to meet a recycled number', async () => {
  const t = new Tracker(fake(), 'm');
  t.root = 10;
  await t.take([P(10, 1, 'a', 'mine', 5000), P(20, 10, 'z', 'old orphan of an earlier 10', 400), P(21, 10, 'y', 'mine, too', 5001)], 6000);
  assert.deepEqual([...t.known.keys()], [10, 21]);
  // The command ended before the first look, and a stranger has its number now.
  const u = new Tracker(fake(), 'm');
  u.root = 10;
  u.ended = 5000;
  await u.take([P(10, 1, 'a', 'stranger', 5100)], 6000);
  await u.take([P(10, 1, 'a', 'stranger')], 6000);
  assert.equal(u.known.size, 0);
  await u.take([P(10, 1, 'a', 'seen late', 4000)], 6000);
  assert.equal(u.known.size, 1);
});

const otherDisk = process.platform === 'linux' && existsSync('/dev/shm') && statSync('/dev/shm').dev !== statSync(os.tmpdir()).dev;
for (const disk of ['same', 'other']) {
  test(`the trash on ${disk} disk, with links, and back`, { skip: (process.platform === 'win32' && 'links need rights on Windows') || (disk === 'other' && !otherDisk && 'no second disk') }, (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'whatsleft-test-'));
    const temp = disk === 'other' ? mkdtempSync('/dev/shm/whatsleft-test-') : dir;
    const before = process.env.TMPDIR;
    process.env.TMPDIR = temp;
    t.after(() => {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
      for (const d of [dir, temp]) rmSync(d, { recursive: true, force: true });
    });
    mkdirSync(path.join(dir, 'ç p/x'), { recursive: true });
    writeFileSync(path.join(dir, 'ç p/x/run.sh'), 'echo', { mode: 0o755 });
    symlinkSync('nowhere', path.join(dir, 'ç p/dead'));
    symlinkSync('nowhere', path.join(dir, 'dead'));
    const r = toTrash([path.join(dir, 'ç p'), path.join(dir, 'dead')]);
    assert.deepEqual(r.failed, []);
    assert.ok(!existsSync(path.join(dir, 'ç p')));
    assert.equal(undo(r.trash).back.length, 2);
    assert.equal(readFileSync(path.join(dir, 'ç p/x/run.sh'), 'utf8'), 'echo');
    assert.equal(statSync(path.join(dir, 'ç p/x/run.sh')).mode & 0o777, 0o755);
    assert.equal(readlinkSync(path.join(dir, 'ç p/dead')), 'nowhere');
    assert.ok(lstatSync(path.join(dir, 'dead')).isSymbolicLink());
    // Something that vanished from the trash is not called "put back".
    const again = toTrash([path.join(dir, 'dead')]);
    rmSync(path.join(again.trash, '0'), { recursive: true });
    assert.equal(undo(again.trash).failed.length, 1);
  });
}

test('names the test file that started a process', () => {
  const chain = (...cmds) => cmds.reduce((parent, cmd) => ({ cmd, parent }), undefined);
  assert.equal(origin(chain('npm test', 'sh -c node --test', 'node --test', '/usr/bin/node --test-reporter=v8 test/server.test.js', 'node srv.js')), 'test/server.test.js');
  assert.equal(origin(chain('node --test test/a.test.js test/b.test.js', 'node srv.js')), undefined, 'two files: no guess');
  assert.equal(origin(chain('node --test test/*.test.js', 'node srv.js')), undefined);
  assert.equal(origin(chain('node node_modules/mocha/bin/mocha.js', 'node srv.js')), undefined);
  assert.equal(origin(chain('node --test /r/test/kill.js', 'node /r/test/fixtures/parent.js', 'node /r/test/fixtures/child.js'), '/r'), 'test/kill.js');
  assert.equal(origin(chain('node "C:\\my repo\\x.js"', 'node scripts\\build.js', 'node srv.js')), 'scripts/build.js');
});

test('knows programs that stay on purpose', () => {
  assert.equal(daemonOf('/repo/node_modules/.bin/turbo --skip-infer daemon'), 'Turborepo');
  assert.equal(daemonOf('/usr/bin/watchman --foreground'), 'Watchman');
  assert.equal(daemonOf('node server.js'), undefined);
});

test('starting programs on Windows', () => {
  const have = new Set(['C:\\node\\npm.cmd', 'C:\\node\\node.exe', 'C:\\p\\run.bat']);
  const env = { Path: 'C:\\Windows;"C:\\node"', PATHEXT: '.EXE;.CMD;.BAT' };
  const find = (c) => findOnWindows(c, env, 'C:\\p', (f) => have.has(f) || have.has(f.replace(/\.[A-Z]+$/, (e) => e.toLowerCase())));
  assert.equal(find('npm')?.toLowerCase(), 'c:\\node\\npm.cmd');
  assert.equal(find('node.exe'), 'C:\\node\\node.exe');
  assert.equal(find('.\\run.bat'), 'C:\\p\\run.bat');
  assert.equal(find('nope'), null);
  assert.equal(quoteCmd('a b'), '^"a^ b^"');
  assert.equal(quoteCmd('100%'), '^"100^%^"');
  assert.equal(quoteCmd('x&y', true), '^^^"x^^^&y^^^"');
  assert.equal(quoteCmd('end\\'), '^"end\\\\^"');
});

test('temp names from mkdtemp are joined', () => {
  const e = (name, dir = true) => ({ name, full: name, dir, files: 2, bytes: 10, socket: false });
  assert.deepEqual(groupTemp([e('app-a1B2c3'), e('app-Zz9Yy8'), e('app-000000'), e('one-ABCDEF'), e('plain')]).map((g) => [g.label, g.count, g.bytes]), [['app-*/', 3, 30], ['one-ABCDEF/', 1, 10], ['plain/', 1, 10]]);
});

test('text: sizes, control characters, long lists', () => {
  assert.deepEqual([size(0), size(999), size(1500), size(48000), size(2.5e6), size(3e9)], ['0 B', '999 B', '1.5 kB', '48 kB', '2.5 MB', '3.0 GB']);
  assert.equal(shortCommand('"C:\\Program Files\\nodejs\\node.exe" a.js'), 'node a.js');
  assert.equal(shortCommand('/usr/bin/node /x/y.js'), 'node /x/y.js');
  const r = {
    command: ['npm', 'test'], exitCode: 0, signal: null, durationMs: 1, root: '/r', clean: false, processes: [], git: [], home: null, cleaned: null,
    project: Array.from({ length: 14 }, (_, i) => ({ path: `f\x1b[31m${i}`, change: 'new', tracked: false, dir: false, files: 1, bytes: 1 })),
    temp: { dir: path.sep, own: true, entries: [] },
    quiet: { caches: [], ignored: [], rewritten: [], userIgnored: 0, tempCaches: [], maybeTemp: [], daemons: [] }, checked: { files: 14, processes: true, git: true },
  };
  const s = text(r);
  assert.ok(!s.includes('\x1b'));
  assert.match(s, /f\\x1b\[31m0 [^]*and 4 more \(--all shows them\)/);
  assert.ok(!text(r, { all: true }).includes('--all'));
  assert.match(annotations([{ file: 'a,b.js', report: r }]), /^::warning file=a%2Cb\.js,title=whatsleft::14 changes in the project: [^\n]*and 9 more\n$/);
});
