import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import * as git from './git.js';

/** Folders that tools fill on purpose. They get one quiet line, unless git tracks files in them. */
const CACHE_DIRS = new Set([
  'coverage', '.nyc_output', '.c8', '.cache', '.parcel-cache', '.turbo', '.nx', '.vite', '.vitest', '.jest-cache', '.swc',
  '.tap', '.rpt2_cache', '.eslintcache', '.stylelintcache', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  '.hypothesis', '.gradle', '.idea', '.vs', '.angular', '.svelte-kit', '.nuxt', '.next', '.docusaurus',
]);
const CACHE_FILE = /^(\.eslintcache|\.stylelintcache|\.DS_Store|Thumbs\.db|\.coverage|lcov\.info|.*\.tsbuildinfo|.*\.pyc)$/;

/** Caches that tools keep in the temp folder between runs. */
const TEMP_CACHE = /^(jest_[a-z0-9]+|haste-map-.*|metro-.*|node-compile-cache|v8-compile-cache-.*|tsx-\d+|tsx-[\w-]+|ts-node-.*|\.?swc|babel-.*cache.*|npm-\d+-[a-f0-9]+|esbuild-cache|vitest-cache|cspell.*cache|hsperfdata_.*|\.X11-unix|\.ICE-unix|\.font-unix|\.XIM-unix)$/;
export const isTempCache = (name) => TEMP_CACHE.test(name);

const HASH_FILES = 5000;
const HASH_BYTES = 32 * 1024 * 1024;

/**
 * Lists every file and folder below `root` without going into .git, node_modules and cache folders.
 * @param {string} root
 * @param {{ skip?: string[] }} [o]
 */
export function walk(root, { skip = [] } = {}) {
  /** @type {Map<string, { m: number, s: number, i: number, c: number }>} */
  const files = new Map();
  const dirs = new Set();
  /** @type {Map<string, string>} */
  const caches = new Map();
  const tree = { files, dirs, caches };
  descend(tree, root, '', skip);
  return tree;
}

/** @param {{ files: Map<string, any>, dirs: Set<string>, caches: Map<string, string> }} tree */
function descend({ files, dirs, caches }, root, from, skip) {
  const stack = [from];
  while (stack.length) {
    const rel = /** @type {string} */ (stack.pop());
    let entries;
    try {
      entries = readdirSync(rel ? `${root}/${rel}` : root, { withFileTypes: true });
    } catch {
      continue; // unreadable or gone meanwhile
    }
    for (const e of entries) {
      const name = e.name;
      if (name === '.git') continue;
      const p = rel ? `${rel}/${name}` : name;
      const isDir = e.isDirectory();
      if (isDir && skip.length && skip.includes(path.join(root, p))) continue;
      if (isDir && name === 'node_modules') {
        caches.set(p, moduleList(`${root}/${p}`));
        continue;
      }
      if ((isDir ? CACHE_DIRS.has(name) : CACHE_FILE.test(name))) {
        try {
          const st = lstatSync(`${root}/${p}`);
          caches.set(p, `${st.mtimeMs} ${st.ino}`);
        } catch { /* gone */ }
        continue;
      }
      if (isDir) {
        dirs.add(p);
        stack.push(p);
        continue;
      }
      try {
        const st = lstatSync(`${root}/${p}`);
        files.set(p, { m: st.mtimeMs, s: st.size, i: st.ino, c: st.ctimeMs });
      } catch { /* gone */ }
    }
  }
}

/** A folder called "coverage" that git tracks files in is source code, so look into it after all. */
function openTracked(tree, root, tracked, skip) {
  if (!tree.caches.size) return;
  const real = new Set();
  for (const p of tracked.keys()) {
    if (!/coverage|cache|\.\w/.test(p)) continue;
    for (let i = p.length; i > 0; i = p.lastIndexOf('/', i - 1)) if (tree.caches.has(p.slice(0, i))) real.add(p.slice(0, i));
  }
  for (const p of real) {
    if (p.endsWith('node_modules')) continue;
    tree.caches.delete(p);
    const st = lstatSync(`${root}/${p}`, { throwIfNoEntry: false });
    if (st?.isDirectory()) {
      tree.dirs.add(p);
      descend(tree, root, p, skip);
    } else if (st) tree.files.set(p, { m: st.mtimeMs, s: st.size, i: st.ino, c: st.ctimeMs });
  }
}

/** Installed packages, not their files: reading those would take longer than most test runs. */
function moduleList(dir) {
  const out = [];
  const add = (d, prefix) => {
    let names = [];
    try { names = readdirSync(d); } catch { return; }
    for (const n of names) {
      if (n.startsWith('@') && !prefix) add(`${d}/${n}`, `${n}/`);
      else {
        let st;
        try { st = lstatSync(`${d}/${n}`); } catch { continue; }
        out.push(`${prefix}${n}:${n.startsWith('.') ? '' : st.ino}`);
      }
    }
  };
  add(dir, '');
  return out.sort().join('\n');
}

function hash(file) {
  try {
    const st = lstatSync(file);
    return createHash('sha1').update(st.isSymbolicLink() ? readlinkSync(file) : readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

/**
 * @param {string} root
 * @param {{ skip?: string[] }} [o]
 */
export async function snapshot(root, { skip = [] } = {}) {
  // git runs next to our own walk
  const asked = Promise.all([git.state(root), git.tracked(root), git.dirty(root), git.untracked(root)]);
  const tree = walk(root, { skip });
  const [state, tracked, dirty, untracked] = await asked;
  const repo = state !== null;
  openTracked(tree, root, tracked, skip);
  // A new timestamp doesn't prove a new content. Git knows the content of clean tracked files; hash the rest while it's cheap.
  const hashes = new Map();
  let bytes = 0;
  for (const p of repo ? [...dirty, ...untracked] : tree.files.keys()) {
    const st = tree.files.get(p);
    if (!st || st.s > 4 * 1024 * 1024) continue;
    if (hashes.size >= HASH_FILES || (bytes += st.s) > HASH_BYTES) break;
    hashes.set(p, hash(path.join(root, p)));
  }
  const subs = repo ? git.submodules(tracked) : [];
  const inSubs = new Set();
  for (const s of subs) if (lstatSync(path.join(root, s, '.git'), { throwIfNoEntry: false })) for (const p of (await git.tracked(path.join(root, s))).keys()) inSubs.add(`${s}/${p}`);
  return { root, repo, tracked, subs, inSubs, tree, dirty, hashes, git: state };
}

/**
 * @typedef {Awaited<ReturnType<typeof snapshot>>} Snapshot
 * @typedef {{ path: string, change: 'new' | 'changed' | 'deleted', tracked: boolean, dir: boolean, files: number, bytes: number, whole: boolean, list: string[] }} Entry
 */

/**
 * @param {Snapshot} a
 * @param {Snapshot} b
 * @param {(path: string) => boolean} skip user's --ignore
 */
export async function diff(a, b, skip = () => false) {
  const { root } = a;
  let unsure = (a.repo && !b.repo) || (b.repo && Boolean(/** @type {any} */ (b.tracked).failed));
  const ignoredBy = async (paths) => {
    if (!b.repo) return new Set();
    const hit = await git.ignored(root, paths, b.subs);
    if (/** @type {any} */ (hit).failed) unsure = true;
    return hit;
  };
  /** @type {Entry[]} */
  const left = [];
  const quiet = { caches: /** @type {string[]} */ ([]), ignored: /** @type {Entry[]} */ ([]), rewritten: /** @type {string[]} */ ([]), userIgnored: 0 };

  for (const [p, sig] of b.tree.caches) {
    if (skip(p)) continue;
    const old = a.tree.caches.get(p);
    if (old === sig) continue;
    if (!p.endsWith('node_modules')) quiet.caches.push(p);
    else {
      const was = new Set((old ?? '').split('\n'));
      const now = new Set(sig.split('\n'));
      const added = [...now].filter((x) => x && !was.has(x)).map((x) => x.slice(0, x.lastIndexOf(':')));
      const hidden = added.filter((x) => x.startsWith('.'));
      const gone = [...was].filter((x) => x && !now.has(x)).length;
      if (old === undefined) quiet.caches.push(`${p} (new)`);
      else if (added.length - hidden.length || gone) quiet.caches.push(`${p} (packages changed)`);
      else quiet.caches.push(...hidden.map((h) => `${p}/${h}`));
    }
  }

  /** In a cache folder that was there before: we did not look into it then, so nobody knows what is new. */
  const wasCache = (p) => {
    if (a.tree.caches.has(p)) return true;
    for (let i = p.lastIndexOf('/'); i > 0; i = p.lastIndexOf('/', i - 1)) if (a.tree.caches.has(p.slice(0, i))) return true;
    return false;
  };

  // new
  const fresh = [];
  for (const p of b.tree.files.keys()) if (!a.tree.files.has(p) && (b.tracked.has(p) || !wasCache(p))) fresh.push(p);
  const newDirs = [...b.tree.dirs].filter((d) => !a.tree.dirs.has(d) && !wasCache(d));
  const newDirSet = new Set(newDirs);
  /** topmost new folder that holds p, or p */
  const top = (p) => {
    let best = p;
    for (let i = p.lastIndexOf('/'); i > 0; i = p.lastIndexOf('/', i - 1)) {
      const d = p.slice(0, i);
      if (!newDirSet.has(d)) break;
      best = d;
    }
    return best;
  };
  const byDir = new Set(fresh.flatMap((p) => { const o = []; for (let i = p.lastIndexOf('/'); i > 0; i = p.lastIndexOf('/', i - 1)) o.push(p.slice(0, i)); return o; }));
  const empty = newDirs.filter((d) => !byDir.has(d) && !newDirs.some((o) => o.startsWith(`${d}/`)) && ![...b.tree.caches.keys()].some((c) => c.startsWith(`${d}/`)));
  const nested = newDirs.length ? [...b.tree.caches.keys()].filter((p) => top(p) !== p) : [];
  const ign = await ignoredBy([...fresh, ...empty.map((d) => `${d}/`), ...nested]);
  /** @type {Map<string, { ignored: Entry, plain: Entry }>} */
  const groups = new Map();
  for (const p of [...fresh, ...empty]) {
    const isDir = newDirSet.has(p);
    const key = top(p);
    let g = groups.get(key);
    if (!g) {
      const make = () => ({ path: key, change: /** @type {const} */ ('new'), tracked: false, dir: newDirSet.has(key), files: 0, bytes: 0, whole: newDirSet.has(key), list: /** @type {string[]} */ ([]) });
      groups.set(key, (g = { ignored: make(), plain: make() }));
    }
    if (skip(p)) {
      quiet.userIgnored++;
      g.ignored.whole = g.plain.whole = false;
      continue;
    }
    const e = ign.has(p) ? g.ignored : g.plain;
    e.list.push(p);
    if (!isDir) {
      e.files++;
      e.bytes += b.tree.files.get(p)?.s ?? 0;
    }
    if (b.tracked.has(p) || b.inSubs.has(p)) {
      e.tracked = true;
      e.whole = false;
    }
  }
  // git ignores or tracks a cache in there, or something in it: the folder can't go as a whole
  const below = nested.length && b.repo ? await git.ignoredBelow(root, [...new Set(nested.map(top))]) : [];
  if (!below) unsure = true;
  const special = nested.length ? [...(below ?? []), ...b.tracked.keys()] : [];
  for (const p of nested) if ((ign.has(p) || special.some((f) => f.startsWith(`${p}/`))) && groups.has(top(p))) groups.get(top(p)).plain.whole = false;
  for (const { ignored, plain } of groups.values()) {
    if (ignored.list.length && plain.list.length) ignored.whole = plain.whole = false;
    if (plain.list.length) left.push(plain);
    if (ignored.list.length) quiet.ignored.push(ignored);
  }

  // changed
  const touched = [];
  for (const [p, now] of b.tree.files) {
    const old = a.tree.files.get(p);
    if (old && (old.m !== now.m || old.s !== now.s || old.i !== now.i || old.c !== now.c)) touched.push(p);
  }
  const stillDirty = touched.length && b.repo ? b.dirty : new Set();
  const maybeIgnored = await ignoredBy(touched.filter((p) => !a.tracked.has(p) && !b.tracked.has(p)));
  const one = (p, change, isTracked) => ({
    path: p, change, tracked: isTracked, dir: false, files: 1, bytes: b.tree.files.get(p)?.s ?? 0, whole: false, list: [p],
  });
  for (const p of touched) {
    if (skip(p)) { quiet.userIgnored++; continue; }
    const old = /** @type {any} */ (a.tree.files.get(p));
    const now = /** @type {any} */ (b.tree.files.get(p));
    const isTracked = a.tracked.has(p);
    let same;
    if (a.hashes.has(p)) same = a.hashes.get(p) === hash(path.join(root, p));
    else if (isTracked && !a.dirty.has(p)) same = a.tracked.get(p) === b.tracked.get(p) && !stillDirty.has(p);
    else same = old.s === now.s && old.m === now.m; // only the inode or ctime moved: a link or chmod
    if (same) {
      if (old.m !== now.m) quiet.rewritten.push(p);
    } else if (maybeIgnored.has(p)) quiet.ignored.push(one(p, 'changed', false));
    else left.push(one(p, 'changed', isTracked));
  }

  // deleted
  const gone = [];
  for (const p of a.tree.files.keys()) if (!b.tree.files.has(p) && !b.tree.caches.has(p)) gone.push(p);
  const goneIgnored = await ignoredBy(gone.filter((p) => !a.tracked.has(p)));
  for (const p of gone) {
    if (skip(p)) { quiet.userIgnored++; continue; }
    const e = one(p, 'deleted', a.tracked.has(p));
    e.bytes = a.tree.files.get(p)?.s ?? 0;
    (goneIgnored.has(p) ? quiet.ignored : left).push(e);
  }
  const by = (x, y) => (x.path < y.path ? -1 : 1);
  left.sort(by);
  quiet.ignored.sort(by);
  return { left, quiet, git: git.stateDiff(a.git, b.git), checked: b.tree.files.size, unsure };
}

/**
 * For --clean: is this file or folder, or something in it, older than the command? Then the command only
 * moved it here, and it is somebody's file under a new name.
 * @param {Snapshot} a
 * @param {Snapshot} b
 * @param {number} since when the command started
 * @returns {(full: string) => boolean}
 */
export function olderThan(a, b, since) {
  // A move to another disk and back makes a new file, but keeps size and time (some tools only to the millisecond).
  const moved = new Set();
  for (const [p, old] of a.tree.files) {
    const now = b.tree.files.get(p);
    if (!now || now.m !== old.m || now.s !== old.s || now.i !== old.i) moved.add(`${old.s} ${Math.floor(old.m)}`);
  }
  const older = (full) => {
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st) return false;
    // a hard link to an old file is new itself
    if (st.birthtimeMs > 0 && st.birthtimeMs < since - 100 && (st.isDirectory() || st.nlink === 1)) return true;
    if (!st.isDirectory()) return [-1, 0, 1].some((d) => moved.has(`${st.size} ${Math.floor(st.mtimeMs) + d}`));
    let names = [];
    try { names = readdirSync(full); } catch { return true; /* can't look into it */ }
    return names.some((n) => older(path.join(full, n)));
  };
  return older;
}

/** Size of a file or folder in the temp folder. */
export function measure(full) {
  let st;
  try { st = lstatSync(full); } catch { return null; }
  if (!st.isDirectory()) return { dir: false, files: 1, bytes: st.size, socket: st.isSocket() };
  let files = 0;
  let bytes = 0;
  const stack = [full];
  while (stack.length && files < 100000) {
    const d = /** @type {string} */ (stack.pop());
    let list = [];
    try { list = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of list) {
      if (e.isDirectory()) stack.push(path.join(d, e.name));
      else {
        files++;
        try { bytes += lstatSync(path.join(d, e.name)).size; } catch { /* gone */ }
      }
    }
  }
  return { dir: true, files, bytes, socket: false };
}
