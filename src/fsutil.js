// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Small file helpers shared by import and rename-permissions.
import fs from 'node:fs';
import path from 'node:path';

const IS_WINDOWS = process.platform === 'win32';

/** The file, or a directory on the way to it, is one that somebody else could change. */
export class RewriteError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'RewriteError';
  }
}

/** A UTC timestamp usable in a file name. */
export function stamp(d = new Date()) {
  return d.toISOString().replace(/[:.]/g, '-');
}

/** Owned by the current user or root (POSIX only). @param {fs.Stats} st */
const trustedOwner = (st) => st.uid === process.getuid?.() || st.uid === 0;

/** `absolute` and every directory above it, the root first. @param {string} absolute */
function prefixes(absolute) {
  const out = [absolute];
  for (let up = path.dirname(absolute); up !== out[0]; up = path.dirname(up)) out.unshift(up);
  return out;
}

/**
 * Checks a directory without symlinks in its path, and every directory above it. One that others
 * can write to is accepted only with the sticky bit (/tmp), and then the next one down must be
 * the user's or root's, or about to be created.
 * @param {string} file the path the user named, for messages
 * @param {string} dir
 * @param {boolean} [creating] whether the next one down is created now
 */
function checkCanonicalDirectory(file, dir, creating = false) {
  const paths = prefixes(dir);
  const stats = paths.map((p) => fs.lstatSync(p));
  for (const [i, st] of stats.entries()) {
    if (!st.isDirectory()) throw new RewriteError(`refusing to write ${file}: ${paths[i]} is not a directory`);
    if (!trustedOwner(st)) {
      throw new RewriteError(`refusing to write ${file}: the directory ${paths[i]} is owned by uid ${st.uid}, not by you or root`);
    }
    const sticky = st.mode & 0o1000;
    if (st.mode & 0o022 && !(sticky && (creating || i + 1 < stats.length))) {
      const found = `refusing to write ${file}: the directory ${paths[i]} is group- or world-writable (mode ${(st.mode & 0o7777).toString(8)}), `;
      // A sticky directory is shared on purpose, so its mode is not what to change.
      throw new RewriteError(found + (sticky
        ? 'because it is shared with other users. Use a path in a directory of your own, such as a new one below it.'
        : `so someone else could replace the file. Fix it with: chmod go-w ${paths[i]}, or use a path only you can write to.`));
    }
  }
}

/**
 * Checks the directory a path resolves to and, for each symlink on the way, the directory that
 * holds the link: nobody else may be able to lead a later lookup elsewhere. Windows has no such
 * modes, and nothing is checked there.
 * @param {string} file the path the user named, for messages
 * @param {string} dir
 * @param {boolean} [creating] whether a directory is created in it now
 */
function checkDirectory(file, dir, creating) {
  if (IS_WINDOWS) return;
  const absolute = path.resolve(dir);
  let real;
  try {
    real = fs.realpathSync(absolute);
  } catch (e) {
    throw new RewriteError(`cannot check the directory of ${file}: ${/** @type {any} */ (e).code}`);
  }
  checkCanonicalDirectory(file, real, creating);
  for (const prefix of prefixes(absolute)) {
    if (fs.lstatSync(prefix).isSymbolicLink()) checkCanonicalDirectory(file, fs.realpathSync(path.dirname(prefix)));
  }
}

/** @param {string} file @param {fs.Stats} st */
function checkFile(file, st) {
  if (!st.isFile()) throw new RewriteError(`refusing to write ${file}: it is not a regular file`);
  if (IS_WINDOWS) return;
  if (st.mode & 0o022) {
    throw new RewriteError(
      `refusing to write ${file}: it is group- or world-writable (mode ${(st.mode & 0o777).toString(8)}). Fix it with: chmod go-w ${file}`,
    );
  }
  if (!trustedOwner(st)) throw new RewriteError(`refusing to write ${file}: it is owned by uid ${st.uid}, not by you or root`);
}

/** @param {fs.Stats} a @param {fs.Stats} b */
function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Finds the file behind `file` (a symlink is followed) and checks it and its directories.
 * @param {string} file
 * @returns {{target: string, stat: fs.Stats | null}} stat is null when there is no file yet
 */
function inspect(file) {
  const absolute = path.resolve(file);
  checkDirectory(file, path.dirname(absolute));
  const lst = fs.lstatSync(absolute, { throwIfNoEntry: false });
  if (!lst) return { target: absolute, stat: null };
  if (!lst.isSymbolicLink()) {
    checkFile(file, lst);
    return { target: absolute, stat: lst };
  }
  let target;
  try {
    target = fs.realpathSync(absolute);
  } catch (e) {
    throw new RewriteError(`cannot follow the symlink ${file}: ${/** @type {any} */ (e).code}`);
  }
  checkDirectory(file, path.dirname(target));
  const stat = fs.statSync(target);
  checkFile(file, stat);
  return { target, stat };
}

/**
 * A file as it was at one moment: the file behind `file`, its content and its mode.
 * @typedef {{target: string, stat: fs.Stats, content: Buffer, mode: number}} Snapshot
 */

/**
 * Reads a file that is about to be rewritten, through the one descriptor that is checked.
 * @param {string} file
 * @returns {Snapshot}
 */
export function readForRewrite(file) {
  const { target, stat } = inspect(file);
  // O_NOFOLLOW and O_NONBLOCK do not exist on Windows, where they count as 0.
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    checkFile(file, st);
    if (!stat || !sameFile(stat, st)) throw new RewriteError(`refusing to write ${file}: it changed while it was being checked`);
    return { target, stat: st, content: fs.readFileSync(fd), mode: st.mode & 0o777 };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * readForRewrite, or null when there is no file yet.
 * @param {string} file
 * @returns {Snapshot | null}
 */
export function snapshot(file) {
  return inspect(file).stat ? readForRewrite(file) : null;
}

/** @param {Snapshot | null} a @param {Snapshot | null} b */
function sameSnapshot(a, b) {
  if (!a || !b) return a === b;
  return a.target === b.target && sameFile(a.stat, b.stat) && a.mode === b.mode && a.content.equals(b.content);
}

/**
 * Creates `dir` at 0700 if it is missing, below a directory that passes the checks. That may be a
 * sticky one such as /tmp. Somebody else can create the same name there first, so each directory is
 * created by itself and checked like any other before something is created in it.
 * @param {string} dir
 */
export function ensureDirectory(dir) {
  const absolute = path.resolve(dir);
  const paths = prefixes(absolute);
  const existing = /** @type {string} */ (paths.findLast((p) => fs.existsSync(p)));
  checkDirectory(dir, existing, existing !== absolute);
  for (const next of paths.slice(paths.indexOf(existing) + 1)) {
    try {
      fs.mkdirSync(next, { mode: 0o700 });
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'EEXIST') throw e;
    }
    checkDirectory(dir, next);
  }
}

/**
 * Copies `file` to `<file>.bak-<timestamp>` and returns the backup path, or null if `file`
 * does not exist.
 * @param {string} file
 * @param {number} [mode] mode for the backup (default: the original's)
 * @param {Snapshot | null} [read] the file as it was read already: the backup then holds exactly that
 */
export function backup(file, mode, read = snapshot(file)) {
  if (!read) return null;
  const base = `${file}.bak-${stamp()}`;
  let bak = base;
  for (let i = 1; fs.existsSync(bak); i++) bak = `${base}-${i}`;
  createFile(bak, read.content, mode ?? read.mode);
  return bak;
}

/**
 * Creates `file` with `content` and `mode`. It never outlives a failure, and never replaces a
 * file that is there.
 * @param {string} file
 * @param {string | Buffer} content
 * @param {number} mode
 */
function createFile(file, content, mode) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, content); // loops over short writes, unlike writeSync
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (!IS_WINDOWS) fs.chmodSync(file, mode);
  } catch (e) {
    try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
    throw e;
  }
}

/**
 * Writes `content` atomically (temp file + rename) with the given mode. A symlink is written
 * through (dotfile managers link settings files), not replaced, and the temp file never outlives
 * a failure. A file that is not as it was in `before` is left alone: somebody else, such as an
 * editor, has saved it since.
 * @param {string} file
 * @param {string} content
 * @param {number} mode
 * @param {Snapshot | null} [before] the file the new content was made from (default: as it is now)
 */
export function writeAtomic(file, content, mode, before = snapshot(file)) {
  const { target } = before ?? inspect(file);
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  createFile(tmp, content, mode);
  try {
    if (!sameSnapshot(snapshot(file), before)) throw new RewriteError(`refusing to write ${file}: it changed in the meantime`);
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw e;
  }
}
