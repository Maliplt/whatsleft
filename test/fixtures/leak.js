// leak.js <depth> <clean|keep> <wait>: starts a detached server through <depth> parents that end at once.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [depth, env, wait] = process.argv.slice(2);
const n = Number(depth);
const args = n > 0
  ? [fileURLToPath(import.meta.url), String(n - 1), env, wait]
  : [fileURLToPath(new URL('./server.js', import.meta.url))];
// "clean" drops our marker variable from the environment, as some programs do
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(path|systemroot|comspec|home|wineprefix)$/i.test(k)));
spawn(process.execPath, args, { detached: true, stdio: 'ignore', env: env === 'clean' ? clean : process.env }).unref();
setTimeout(() => process.exit(), Number(wait));
