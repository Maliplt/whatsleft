import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const cmdEscape = (s) => s.replace(/([()\][%!^"`<>&|;, *?])/g, '^$1');

/** Quotes one argument for a program that is started through cmd.exe. */
export function quoteCmd(arg, twice) {
  let s = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  s = cmdEscape(`"${s}"`);
  return twice ? cmdEscape(s) : s; // a .cmd shim expands its arguments a second time
}

/** Finds a program the way cmd.exe does. */
export function findOnWindows(cmd, env, cwd, exists = existsSync) {
  const get = (k) => Object.entries(env).find(([n]) => n.toUpperCase() === k)?.[1];
  const exts = (get('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const names = path.win32.extname(cmd) ? [cmd, ...exts.map((e) => cmd + e)] : exts.map((e) => cmd + e);
  const dirs = /[\\/]/.test(cmd) ? [cwd] : [cwd, ...(get('PATH') ?? '').split(';').filter(Boolean)];
  for (const d of dirs) {
    for (const n of names) {
      const full = path.win32.resolve(cwd, d.replace(/^"|"$/g, ''), n);
      if (exists(full)) return full;
    }
  }
  return null;
}

/**
 * Starts the command. A single string with spaces goes to the shell, like in an npm script.
 * @param {string[]} command
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, stdio: any }} o
 */
export function start(command, { cwd, env, stdio }) {
  const [cmd, ...args] = command;
  if (command.length === 1 && /\s/.test(cmd)) return spawn(cmd, { cwd, env, stdio, shell: true });
  if (process.platform !== 'win32') return spawn(cmd, args, { cwd, env, stdio });
  const file = findOnWindows(cmd, env, cwd);
  if (file && !/\.(cmd|bat)$/i.test(file)) return spawn(file, args, { cwd, env, stdio });
  // npm, npx and all of node_modules/.bin are .cmd files, which only cmd.exe can start.
  // An unknown name goes there as well: it may be a builtin such as "echo".
  const line = [file ? cmdEscape(path.win32.normalize(file)) : cmdEscape(cmd), ...args.map((a) => quoteCmd(a, Boolean(file)))].join(' ');
  return spawn(env.comspec ?? env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { cwd, env, stdio, windowsVerbatimArguments: true });
}
