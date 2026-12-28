// Builds a small project with untidy tests in the temp folder and runs whatsleft on it.
// The output in the README is from here: npm run -s demo, npm run -s demo -- --each
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const base = mkdtempSync(path.join(os.tmpdir(), 'whatsleft-demo-'));
const dir = path.join(base, 'shop');
const put = (f, s) => { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), s); };

put('package.json', '{ "name": "shop", "type": "module", "scripts": { "test": "node --test" } }\n');
put('.gitignore', 'dist/\n');
put('src/server.js', `import http from 'node:http';
http.createServer((q, s) => s.end('ok')).listen(4873, '127.0.0.1', () => process.send?.('ready'));
`);
put('test/fixtures/users.json', '["ada", "grace"]\n');
put('test/cart.test.js', `import test from 'node:test';
import assert from 'node:assert';
test('adds prices', () => assert.equal(1 + 2, 3));
`);
put('test/server.test.js', `import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
test('server starts', async () => {
  const child = spawn(process.execPath, ['src/server.js'], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  await once(child, 'message');
  child.disconnect();
  child.unref();
});
`);
put('test/users.test.js', `import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
test('saves a user', () => {
  const file = 'test/fixtures/users.json';
  fs.writeFileSync(file, JSON.stringify([...JSON.parse(fs.readFileSync(file)), 'linus']));
  fs.writeFileSync('export.csv', 'name\\nlinus\\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-'));
  fs.writeFileSync(path.join(dir, 'upload.png'), Buffer.alloc(48000));
});
`);
const git = (...a) => spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...a], { cwd: dir });
git('init', '-q');
git('add', '.');
git('commit', '-qm', 'init');

const bin = fileURLToPath(new URL('../bin/whatsleft.js', import.meta.url));
const each = process.argv.includes('--each');
// --clean at the end, so that the demo itself leaves nothing behind
const args = each ? ['--clean', '--each', 'test/*.test.js', 'node', '--test'] : [...process.argv.slice(2), 'npm', 'test', '--silent'];
const r = spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: 'utf8' });
process.stdout.write(each ? r.stderr : r.stdout + r.stderr);
const pid = /pid (\d+)/.exec(r.stderr)?.[1];
if (pid && !args.includes('--clean')) try { process.kill(Number(pid)); } catch { /* gone */ }
for (const [dir] of r.stderr.replace(/\x1b\[[0-9;]*m/g, '').matchAll(/\S+[\\/](wl-|whatsleft-trash-)\w{6}/g)) rmSync(dir, { recursive: true, force: true });
rmSync(base, { recursive: true, force: true, maxRetries: 5 });
