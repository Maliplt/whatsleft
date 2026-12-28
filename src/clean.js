import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, rmdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const exists = (p) => Boolean(lstatSync(p, { throwIfNoEntry: false })); // a link that points nowhere exists, too

/** Copies a file or folder and checks the size of each file. */
function copy(from, to) {
  const st = lstatSync(from);
  if (st.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
  else if (st.isDirectory()) {
    mkdirSync(to);
    for (const n of readdirSync(from)) copy(path.join(from, n), path.join(to, n));
    chmodSync(to, st.mode);
    utimesSync(to, st.atime, st.mtime);
  } else if (st.isFile()) {
    copyFileSync(from, to);
    if (lstatSync(to).size !== st.size) throw Object.assign(new Error(), { code: 'it changed while it was copied' });
    utimesSync(to, st.atime, st.mtime);
  } else throw Object.assign(new Error(), { code: 'a pipe or socket can not go to another disk' });
}

/** Moves a file or folder, also from one disk to another. */
function move(from, to) {
  mkdirSync(path.dirname(to), { recursive: true });
  try {
    renameSync(from, to);
  } catch (e) {
    if (/** @type {any} */ (e).code !== 'EXDEV') throw e;
    try {
      copy(from, to);
    } catch (err) {
      try { rmSync(to, { recursive: true, force: true }); } catch { /* the original is what counts */ }
      throw err;
    }
    try {
      rmSync(from, { recursive: true, force: true });
    } catch (err) {
      throw Object.assign(new Error(), { code: `${/** @type {any} */ (err).code}, part of it may be gone, the full copy is ${to}` });
    }
  }
}

/**
 * Moves things into a trash folder and writes down where they were.
 * @param {string[]} paths absolute
 * @returns {{ trash: string | null, moved: string[], failed: { path: string, why: string }[] }}
 */
export function toTrash(paths) {
  if (!paths.length) return { trash: null, moved: [], failed: [] };
  const trash = mkdtempSync(path.join(os.tmpdir(), 'whatsleft-trash-'));
  const moved = [];
  const failed = [];
  const log = paths.map((p, i) => ({ from: p, as: path.join(String(i), path.basename(p)) }));
  // First the list, then the moves: an interrupted run can still be undone.
  writeFileSync(path.join(trash, 'moved.json'), `${JSON.stringify({ whatsleft: 1, moved: log }, null, 2)}\n`);
  log.forEach(({ from: p, as }) => {
    try {
      move(p, path.join(trash, as));
      moved.push(p);
    } catch (e) {
      failed.push({ path: p, why: /** @type {any} */ (e).code ?? String(e) });
    }
  });
  if (!moved.length && !log.some(({ as }) => exists(path.join(trash, as)))) {
    rmSync(trash, { recursive: true, force: true });
    return { trash: null, moved, failed };
  }
  return { trash, moved, failed };
}

const isDir = (p) => Boolean(lstatSync(p, { throwIfNoEntry: false })?.isDirectory());

/**
 * Moves one entry back. Two runs can leave a folder of the same name, so folders are joined.
 * @param {string} src @param {string} from @param {string[]} blocked gets the paths that something else has now
 */
function putBack(src, from, blocked) {
  if (!exists(from)) move(src, from);
  else if (isDir(src) && isDir(from)) {
    for (const n of readdirSync(src)) putBack(path.join(src, n), path.join(from, n), blocked);
    if (!readdirSync(src).length) rmdirSync(src);
  } else blocked.push(from);
}

/**
 * Puts everything back. Never overwrites: what is in the way stays, and its copy stays in the trash.
 * @param {string} trash
 */
export function undo(trash) {
  let log;
  try {
    log = JSON.parse(readFileSync(path.join(trash, 'moved.json'), 'utf8'));
  } catch {
    log = null;
  }
  if (log?.whatsleft !== 1 || !Array.isArray(log.moved)) throw Object.assign(new Error(`${trash} is not a trash folder of whatsleft`), { usage: true });
  const back = [];
  const failed = [];
  for (const { from, as } of log.moved) {
    const src = path.join(trash, as);
    if (!exists(src)) {
      if (!exists(from)) failed.push({ path: from, why: 'it is not in the trash folder any more' });
      continue;
    }
    /** @type {string[]} */
    const blocked = [];
    try {
      putBack(src, from, blocked);
      if (!blocked.length) back.push(from);
    } catch (e) {
      failed.push({ path: from, why: /** @type {any} */ (e).code ?? String(e) });
    }
    failed.push(...blocked.map((p) => ({ path: p, why: 'something else is there now' })));
  }
  if (!failed.length) rmSync(trash, { recursive: true, force: true });
  return { back, failed };
}
