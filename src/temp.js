import { mkdtempSync, readdirSync, lstatSync, rmSync, rmdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isTempCache, measure } from './files.js';

/**
 * @typedef {{ name: string, full: string, dir: boolean, files: number, bytes: number, socket: boolean }} TempEntry
 */

const names = (dir) => { try { return readdirSync(dir); } catch { return []; } };

/** The command gets a temp folder of its own, so all that is left in it is from the command. */
export function ownTemp() {
  // One that had to stay for a leftover process may be empty by now. rmdir removes nothing else.
  for (const n of names(os.tmpdir())) {
    if (!/^wl-[A-Za-z0-9]{6}$/.test(n)) continue;
    const old = path.join(os.tmpdir(), n);
    try { if (lstatSync(old).mtimeMs < Date.now() - 24 * 3600 * 1000) rmdirSync(old); } catch { /* not empty */ }
  }
  // short, because the path of a unix socket must fit in about 104 characters
  return mkdtempSync(path.join(os.tmpdir(), 'wl-'));
}

/** @returns {NodeJS.ProcessEnv} */
export function tempEnv(env, dir) {
  const vars = process.platform === 'win32' ? ['TEMP', 'TMP'] : ['TMPDIR', 'TMP', 'TEMP'];
  const out = { ...env };
  for (const k of Object.keys(out)) if (process.platform === 'win32' && vars.includes(k.toUpperCase())) delete out[k];
  for (const v of vars) if (process.platform === 'win32' || v === 'TMPDIR' || env[v] !== undefined) out[v] = dir;
  return out;
}

/** Names in the real temp folder, to see what turned up there anyway. */
export const sharedNames = () => new Set(names(os.tmpdir()));

/** @returns {{ entries: TempEntry[], caches: string[] }} */
export function look(dir, before = new Set()) {
  const entries = [];
  const caches = [];
  const uid = process.getuid?.();
  for (const name of names(dir).sort()) {
    if (before.has(name) || (before.size && /^(wl-|whatsleft-)/.test(name))) continue;
    if (isTempCache(name)) {
      caches.push(name);
      continue;
    }
    const full = path.join(dir, name);
    try {
      if (uid !== undefined && before.size && lstatSync(full).uid !== uid) continue;
    } catch { continue; }
    const m = measure(full);
    if (m) entries.push({ name, full, ...m });
  }
  return { entries, caches };
}

/** Removes our folder when only caches are left in it: nobody would find them again. */
export function tidy(dir, entries, busy) {
  if (busy) return false;
  try {
    if (!entries.length) for (const n of names(dir)) rmSync(path.join(dir, n), { recursive: true, force: true, maxRetries: 2 });
    rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}
