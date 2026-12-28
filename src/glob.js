/**
 * Small glob matcher: `*`, `?`, `**`, `[abc]`, `{a,b}`.
 * A pattern without a slash matches at any depth, and a match on a folder covers all that is in it.
 */

/** @param {string} glob */
function toSource(glob) {
  let out = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          out += '(?:[^/]+/)*';
        } else out += '.*';
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if (c === '[' && glob.indexOf(']', i + 2) > 0) {
      const end = glob.indexOf(']', i + 2);
      out += `[${glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\').replace(/\[/g, '\\[')}]`;
      i = end;
    } else if (c === '{' && glob.indexOf('}', i) > 0) {
      depth++;
      out += '(?:';
    } else if (c === '}' && depth) {
      depth--;
      out += ')';
    } else if (c === ',' && depth) out += '|';
    else out += c.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  }
  return out;
}

/**
 * @param {string[]} globs
 * @returns {(path: string) => boolean}
 */
export function ignorer(globs) {
  const list = globs.map((raw) => {
    const g = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    const anywhere = !g.replace(/^\//, '').includes('/');
    return new RegExp(`^${anywhere ? '(?:.*/)?' : ''}${toSource(g.replace(/^\//, ''))}(?:/.*)?$`);
  });
  return (path) => list.some((re) => re.test(path));
}

/**
 * Exact file matcher, for `--each`.
 * @param {string} glob
 */
export function fileMatcher(glob) {
  const re = new RegExp(`^${toSource(glob.replace(/\\/g, '/').replace(/^\.\//, ''))}$`);
  return (/** @type {string} */ path) => re.test(path);
}
