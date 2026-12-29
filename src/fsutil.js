// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Small file helpers shared by import and rename-permissions.
import fs from 'node:fs';
import path from 'node:path';

/** An administrative rewrite path is not private enough to use safely. */
export class RewriteError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'RewriteError';
    this.code = 'ESECURITY';
  }
}

/** A UTC timestamp usable in a file name. */
export function stamp(d = new Date()) {
  return d.toISOString().replace(/[:.]/g, '-');
}

/** @param {fs.Stats} st */
function trustedOwner(st) {
  const uid = process.getuid?.();
  return uid === undefined || st.uid === uid || st.uid === 0;
}

/** @param {string} absolute */
function prefixes(absolute) {
  const root = path.parse(absolute).root;
  const out = [root];
  let current = root;
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    out.push(current);
  }
  return out;
}

/**
 * Checks a canonical directory and every ancestor that controls its path. A sticky shared
 * ancestor such as /tmp is safe only when the next entry belongs to this user or root.
 * @param {string} file path named by the caller, for messages
 * @param {string} dir canonical directory
 */
function checkCanonicalDirectory(file, dir) {
  const paths = prefixes(dir);
  const stats = paths.map((p) => fs.lstatSync(p));
  for (let i = 0; i < paths.length; i++) {
    const st = stats[i];
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new RewriteError(`refusing to rewrite ${file}: ${paths[i]} is not a stable directory`);
    }
    if (!trustedOwner(st)) {
      throw new RewriteError(
        `refusing to rewrite ${file}: directory ${paths[i]} is owned by uid ${st.uid}, not by you or root`,
      );
    }
    if (st.mode & 0o022) {
      const nextIsProtected = i + 1 < stats.length && (st.mode & 0o1000) && trustedOwner(stats[i + 1]);
      if (!nextIsProtected) {
        throw new RewriteError(
          `refusing to rewrite ${file}: directory ${paths[i]} is group- or world-writable ` +
          `(mode ${(st.mode & 0o7777).toString(8)})`,
        );
      }
    }
  }
}

/**
 * Checks the directory itself, the resolved targets of directory symlinks, and every directory
 * that controls those symlinks. On POSIX, another user therefore cannot redirect a later lookup.
 * @param {string} file path named by the caller, for messages
 * @param {string} dir
 */
function checkDirectory(file, dir) {
  const absolute = path.resolve(dir);
  if (process.platform === 'win32') {
    for (const prefix of prefixes(absolute)) {
      const st = fs.lstatSync(prefix);
      if (!st.isDirectory() || st.isSymbolicLink()) {
        throw new RewriteError(`refusing to rewrite ${file}: ${prefix} is not a stable directory`);
      }
    }
    return;
  }
  let real;
  try {
    real = fs.realpathSync(absolute);
  } catch (e) {
    throw new RewriteError(`cannot verify the directory for ${file}: ${/** @type {any} */ (e).code}`);
  }
  checkCanonicalDirectory(file, real);

  // realpath checks the resolved hierarchy. Check each lexical symlink's containing directory
  // too, so a safe target reached through an attacker-writable link cannot pass.
  for (const prefix of prefixes(absolute).slice(1)) {
    let st;
    try {
      st = fs.lstatSync(prefix);
    } catch (e) {
      throw new RewriteError(`cannot verify the directory for ${file}: ${/** @type {any} */ (e).code}`);
    }
    if (st.isSymbolicLink()) checkCanonicalDirectory(file, fs.realpathSync(path.dirname(prefix)));
  }
}

/** @param {string} file @param {fs.Stats} st */
function checkFile(file, st) {
  if (!st.isFile()) throw new RewriteError(`refusing to rewrite ${file}: target is not a regular file`);
  if (process.platform === 'win32') return;
  if (st.mode & 0o022) {
    throw new RewriteError(
      `refusing to rewrite ${file}: target is group- or world-writable ` +
      `(mode ${(st.mode & 0o777).toString(8)})`,
    );
  }
  if (!trustedOwner(st)) {
    throw new RewriteError(`refusing to rewrite ${file}: target is owned by uid ${st.uid}, not by you or root`);
  }
}

/** @param {fs.Stats} a @param {fs.Stats} b */
function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Resolves and validates an administrative rewrite target.
 * @param {string} file
 * @param {boolean} [allowMissing]
 * @returns {{exists: boolean, target: string, stat?: fs.Stats}}
 */
function inspectRewritePath(file, allowMissing = false) {
  const absolute = path.resolve(file);
  checkDirectory(file, path.dirname(absolute));
  let lst;
  try {
    lst = fs.lstatSync(absolute);
  } catch (e) {
    if (allowMissing && /** @type {any} */ (e).code === 'ENOENT') return { exists: false, target: absolute };
    throw e;
  }

  let target = absolute;
  let st = lst;
  if (lst.isSymbolicLink()) {
    if (process.platform === 'win32') {
      throw new RewriteError(`refusing to rewrite ${file}: target is a symbolic link`);
    }
    try {
      target = fs.realpathSync(absolute);
      checkDirectory(file, path.dirname(target));
      st = fs.statSync(target);
    } catch (e) {
      if (e instanceof RewriteError) throw e;
      throw new RewriteError(`cannot verify symlink target for ${file}: ${/** @type {any} */ (e).code}`);
    }
  }
  checkFile(file, st);
  return { exists: true, target, stat: st };
}

/**
 * Reads a rewrite target through the same descriptor used to verify its identity and metadata.
 * @param {string} file
 * @returns {{content: Buffer, mode: number}}
 */
export function readFileForRewrite(file) {
  const checked = inspectRewritePath(file);
  const flags = process.platform === 'win32'
    ? fs.constants.O_RDONLY
    : fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(checked.target, flags);
  try {
    const st = fs.fstatSync(fd);
    checkFile(file, st);
    if (!sameFile(/** @type {fs.Stats} */ (checked.stat), st)) {
      throw new RewriteError(`refusing to rewrite ${file}: target changed while it was being checked`);
    }
    return { content: fs.readFileSync(fd), mode: st.mode & 0o777 };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Ensures an output directory is created only below an already-validated private ancestor.
 * @param {string} dir
 */
export function ensurePrivateDirectory(dir) {
  const absolute = path.resolve(dir);
  let ancestor = absolute;
  for (;;) {
    try {
      fs.lstatSync(ancestor);
      break;
    } catch (e) {
      if (/** @type {any} */ (e).code !== 'ENOENT') throw e;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw e;
      ancestor = parent;
    }
  }
  checkDirectory(absolute, ancestor);
  fs.mkdirSync(absolute, { recursive: true, mode: 0o700 });
  checkDirectory(absolute, absolute);
}

/**
 * Copies `file` to `<file>.bak-<timestamp>` and returns the backup path, or null if `file`
 * does not exist. When `content` is supplied it must be bytes captured by readFileForRewrite.
 * @param {string} file
 * @param {number} [mode] mode for the backup (default: the original's)
 * @param {Buffer} [content]
 */
export function backup(file, mode, content) {
  const checked = inspectRewritePath(file, true);
  if (!checked.exists) return null;
  const source = content === undefined ? readFileForRewrite(file) : {
    content,
    mode: /** @type {fs.Stats} */ (checked.stat).mode & 0o777,
  };
  const base = `${file}.bak-${stamp()}`;
  let bak = base;
  let fd;
  for (let i = 1;; i++) {
    try {
      // Always start private. chmod below can preserve a deliberately more permissive source.
      fd = fs.openSync(bak, 'wx', 0o600);
      break;
    } catch (e) {
      if (/** @type {any} */ (e).code !== 'EEXIST') throw e;
      bak = `${base}-${i}`;
    }
  }
  try {
    try {
      fs.writeFileSync(fd, source.content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (process.platform !== 'win32') fs.chmodSync(bak, mode ?? source.mode);
    return bak;
  } catch (e) {
    try { fs.rmSync(bak, { force: true }); } catch { /* best effort */ }
    throw e;
  }
}

/**
 * Writes `content` atomically (temp file + rename) with the given mode. A symlink is written
 * through only after both its link and target paths pass the private-directory checks.
 * @param {string} file
 * @param {string} content
 * @param {number} mode
 */
export function writeAtomic(file, content, mode) {
  const checked = inspectRewritePath(file, true);
  const target = checked.target;
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    try {
      fs.writeFileSync(fd, content); // loops over short writes, unlike writeSync
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (process.platform !== 'win32') fs.chmodSync(tmp, mode);

    const current = inspectRewritePath(file, true);
    const changed = current.exists !== checked.exists || current.target !== checked.target ||
      (current.exists && !sameFile(/** @type {fs.Stats} */ (current.stat), /** @type {fs.Stats} */ (checked.stat)));
    if (changed) throw new RewriteError(`refusing to rewrite ${file}: target changed before replacement`);
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw e;
  }
}
