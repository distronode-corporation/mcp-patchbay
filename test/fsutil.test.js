// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { IS_WINDOWS, ROOT, tmpdir } from './helpers.js';
import { RewriteError, backup, ensureDirectory, readForRewrite, snapshot, stamp, writeAtomic } from '../src/fsutil.js';

test('writeAtomic writes through a symlink and leaves the link in place', { skip: IS_WINDOWS && 'creating a symlink needs extra privileges on Windows' }, () => {
  const dir = tmpdir();
  const real = path.join(dir, 'real.json');
  const link = path.join(dir, 'link.json');
  fs.writeFileSync(real, '{}\n');
  fs.symlinkSync(real, link);
  writeAtomic(link, '{"a":1}\n', 0o600);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(real, 'utf8'), '{"a":1}\n');
  assert.equal(fs.statSync(real).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['link.json', 'real.json']);
});

test('rewrite helpers refuse a directory another local user can replace files in', { skip: IS_WINDOWS && 'POSIX permissions' }, (t) => {
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{}\n', { mode: 0o600 });
  fs.chmodSync(dir, 0o777);
  t.after(() => fs.chmodSync(dir, 0o700));

  for (const rewrite of [
    () => readForRewrite(file),
    () => backup(file),
    () => writeAtomic(file, '{"changed":true}\n', 0o600),
  ]) {
    assert.throws(rewrite, (e) => e instanceof RewriteError && /group- or world-writable/.test(e.message));
  }
  assert.equal(fs.readFileSync(file, 'utf8'), '{}\n');
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
});

test('writeAtomic refuses a symlink whose target directory is shared', { skip: IS_WINDOWS && 'POSIX permissions' }, (t) => {
  const linkDir = tmpdir();
  const targetDir = tmpdir();
  const target = path.join(targetDir, 'real.json');
  const link = path.join(linkDir, 'link.json');
  fs.writeFileSync(target, '{}\n', { mode: 0o600 });
  fs.symlinkSync(target, link);
  fs.chmodSync(targetDir, 0o777);
  t.after(() => fs.chmodSync(targetDir, 0o700));

  assert.throws(
    () => writeAtomic(link, '{"changed":true}\n', 0o600),
    (e) => e instanceof RewriteError && /group- or world-writable/.test(e.message),
  );
  assert.equal(fs.readFileSync(target, 'utf8'), '{}\n');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
});

test('writeAtomic removes its temp file when the rename fails, and reports that failure', (t) => {
  const { dir, file } = settingsFile();
  const busy = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
  t.mock.method(fs, 'renameSync', () => { throw busy; });
  assert.throws(() => writeAtomic(file, 'content', 0o600), (e) => e === busy);
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  const rm = t.mock.method(fs, 'rmSync', () => { throw new Error('EACCES'); });
  assert.throws(() => writeAtomic(file, 'content', 0o600), (e) => e === busy, 'not the failure to clean up');
  rm.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), '{}\n');
});

test('writeAtomic never replaces the file with part of the content when the disk takes only part of it', { skip: IS_WINDOWS && 'needs a POSIX file size limit' }, () => {
  const dir = tmpdir();
  const target = path.join(dir, 'settings.json');
  fs.writeFileSync(target, '{"old":1}\n');
  const script = `import { writeAtomic } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src', 'fsutil.js')).href)};
    try { writeAtomic(process.env.TARGET, 'x'.repeat(5000), 0o600); console.log('written'); } catch (e) { console.log(e.code); }`;
  // A file size limit acts like a disk with little room left: the first write stores what
  // fits and says so with a short count, and only the next one fails. A coverage file would
  // be cut off too, so the child writes none; an empty value, because Node hands its own
  // NODE_V8_COVERAGE to a child whose env merely lacks it.
  const r = spawnSync('sh', ['-c', 'trap "" XFSZ; ulimit -f 1; exec "$NODE" --input-type=module -e "$SCRIPT"'], {
    encoding: 'utf8',
    env: { ...process.env, NODE_V8_COVERAGE: '', NODE: process.execPath, SCRIPT: script, TARGET: target },
  });
  assert.equal(r.stdout.trim(), 'EFBIG', r.stderr);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"old":1}\n');
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
});

test('backup never overwrites an earlier backup made in the same millisecond', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 26, 12, 0, 0, 0) });
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, 'now');
  const taken = `${file}.bak-${stamp()}`;
  fs.writeFileSync(taken, 'earlier');
  fs.writeFileSync(`${taken}-1`, 'earlier too');
  const bak = backup(file);
  assert.equal(bak, `${taken}-2`);
  assert.equal(fs.readFileSync(bak, 'utf8'), 'now');
  assert.equal(fs.readFileSync(taken, 'utf8'), 'earlier');
  assert.equal(backup(path.join(dir, 'missing.json')), null);
});

test('writeAtomic reports the write\'s own error even when removing its temp file fails too', () => {
  const dir = tmpdir();
  const target = path.join(dir, 'settings.json');
  fs.writeFileSync(target, '{}\n');
  const writeError = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  const write = mock.method(fs, 'writeFileSync', () => { throw writeError; });
  const rm = mock.method(fs, 'rmSync', () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); });
  try {
    assert.throws(() => writeAtomic(target, 'content', 0o600), (e) => e === writeError);
    assert.equal(rm.mock.callCount(), 1);
  } finally {
    write.mock.restore();
    rm.mock.restore();
  }
  for (const f of fs.readdirSync(dir)) if (f !== 'settings.json') fs.rmSync(path.join(dir, f));
});

/** A file `settings.json` in a fresh directory. */
function settingsFile() {
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{}\n', { mode: 0o600 });
  return { dir, file };
}
const refused = (re) => (e) => e instanceof RewriteError && re.test(e.message);

test('a refusal over a mode says how to fix it', { skip: IS_WINDOWS && 'POSIX permissions' }, (t) => {
  const { dir, file } = settingsFile();
  fs.chmodSync(file, 0o664);
  assert.throws(() => readForRewrite(file), refused(new RegExp(`it is group- or world-writable \\(mode 664\\)\\. Fix it with: chmod go-w .*settings\\.json$`)));
  fs.chmodSync(file, 0o600);
  fs.chmodSync(dir, 0o775);
  t.after(() => fs.chmodSync(dir, 0o700));
  assert.throws(() => writeAtomic(file, 'x', 0o600), refused(/\(mode 775\), so someone else could replace the file\. Fix it with: chmod go-w /));
  // A directory further up counts too.
  const below = path.join(dir, 'below');
  assert.throws(() => ensureDirectory(below), refused(/chmod go-w /));
  assert.equal(fs.existsSync(below), false);
});

/** A fresh directory with `mode`, such as 0o1777 for one like /tmp. */
function sharedDirectory(t, mode) {
  const dir = tmpdir();
  fs.chmodSync(dir, mode);
  t.after(() => fs.chmodSync(dir, 0o700));
  return dir;
}

test('a new directory below a sticky one is created for the user alone', { skip: IS_WINDOWS && 'POSIX permissions' }, (t) => {
  const shared = sharedDirectory(t, 0o1777);
  const dir = path.join(shared, 'new', 'below');
  ensureDirectory(dir);
  for (const d of [path.dirname(dir), dir]) assert.equal(fs.statSync(d).mode & 0o777, 0o700);
  ensureDirectory(dir); // it is there now
  writeAtomic(path.join(dir, 'servers.json'), '{}', 0o600);
  assert.equal(fs.readFileSync(path.join(dir, 'servers.json'), 'utf8'), '{}');
});

test('a sticky directory is refused as the place of the file itself, without advice to change its mode', { skip: IS_WINDOWS && 'POSIX permissions' }, (t) => {
  const shared = sharedDirectory(t, 0o1777);
  for (const write of [() => ensureDirectory(shared), () => writeAtomic(path.join(shared, 'servers.json'), 'x', 0o600)]) {
    assert.throws(write, (e) => refused(/\(mode 1777\), because it is shared with other users\. Use a path in a directory of your own/)(e) && !/chmod/.test(e.message));
  }
  assert.deepEqual(fs.readdirSync(shared), []);
});

test('a new directory below one that others can write to, without the sticky bit, is not created', { skip: IS_WINDOWS && 'POSIX permissions' }, (t) => {
  for (const mode of [0o777, 0o775]) {
    const shared = sharedDirectory(t, mode);
    assert.throws(() => ensureDirectory(path.join(shared, 'new')), refused(/so someone else could replace the file\. Fix it with: chmod go-w /));
    assert.deepEqual(fs.readdirSync(shared), []);
  }
});

test('a directory that somebody else puts below a sticky one first is refused', { skip: IS_WINDOWS && 'POSIX permissions' }, (t) => {
  const shared = sharedDirectory(t, 0o1777);
  const elsewhere = tmpdir();
  const { mkdirSync, lstatSync } = fs;
  const theirs = path.join(fs.realpathSync(shared), 'theirs');
  t.mock.method(fs, 'lstatSync', (p, ...rest) => (p === theirs ? Object.assign(lstatSync(p, ...rest), { uid: 4242 }) : lstatSync(p, ...rest)));
  // Each appears between the check and the creation.
  const first = {
    theirs: () => mkdirSync(theirs),
    open: () => { mkdirSync(path.join(shared, 'open')); fs.chmodSync(path.join(shared, 'open'), 0o777); },
    link: () => fs.symlinkSync(elsewhere, path.join(shared, 'link')),
  };
  const why = { theirs: /is owned by uid 4242/, open: /\(mode 777\)/, link: /\(mode 1777\)/ };
  for (const [name, plant] of Object.entries(first)) {
    const mkdir = t.mock.method(fs, 'mkdirSync', (...args) => { plant(); return mkdirSync(...args); });
    assert.throws(() => ensureDirectory(path.join(shared, name)), refused(why[name]), name);
    mkdir.mock.restore();
  }
});

test('nothing is created in a directory that somebody else puts in the middle of the path', { skip: IS_WINDOWS && 'POSIX permissions' }, (t) => {
  const shared = sharedDirectory(t, 0o1777);
  const { mkdirSync, lstatSync } = fs;
  const team = path.join(fs.realpathSync(shared), 'team');
  t.mock.method(fs, 'lstatSync', (p, ...rest) => (p === team ? Object.assign(lstatSync(p, ...rest), { uid: 4242 }) : lstatSync(p, ...rest)));
  // It appears between the check and the creation.
  t.mock.method(fs, 'mkdirSync', (...args) => {
    if (!fs.existsSync(team)) mkdirSync(team);
    return mkdirSync(...args);
  });
  assert.throws(() => ensureDirectory(path.join(shared, 'team', 'new', 'below')), refused(/team is owned by uid 4242, not by you or root$/));
  assert.deepEqual(fs.readdirSync(team), []);
});

test('a directory that somebody else creates first is used when it passes the checks, and other errors are passed on', (t) => {
  const dir = tmpdir();
  const { mkdirSync } = fs;
  const mkdir = t.mock.method(fs, 'mkdirSync', (p, o) => { mkdirSync(p, o); return mkdirSync(p, o); });
  ensureDirectory(path.join(dir, 'a', 'b'));
  assert.ok(fs.statSync(path.join(dir, 'a', 'b')).isDirectory());
  mkdir.mock.mockImplementation(() => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); });
  assert.throws(() => ensureDirectory(path.join(dir, 'c')), { code: 'EACCES' });
});

test('a file or directory that belongs to somebody else is refused', { skip: IS_WINDOWS && 'POSIX owners' }, (t) => {
  const { dir, file } = settingsFile();
  const lstat = fs.lstatSync;
  const real = fs.realpathSync(dir);
  let theirs = '';
  t.mock.method(fs, 'lstatSync', (p, ...rest) => (p === theirs ? Object.assign(lstat(p, ...rest), { uid: 4242 }) : lstat(p, ...rest)));
  theirs = file;
  assert.throws(() => writeAtomic(file, 'x', 0o600), refused(/it is owned by uid 4242, not by you or root$/));
  theirs = real;
  assert.throws(() => writeAtomic(file, 'x', 0o600), refused(/the directory .* is owned by uid 4242, not by you or root$/));
  assert.equal(fs.readFileSync(file, 'utf8'), '{}\n');
});

test('what is not a regular file in a real directory is refused', () => {
  const { dir, file } = settingsFile();
  const folder = path.join(dir, 'folder');
  fs.mkdirSync(folder);
  assert.throws(() => writeAtomic(folder, 'x', 0o600), refused(/it is not a regular file$/));
  if (IS_WINDOWS) return;
  assert.throws(() => writeAtomic(path.join(file, 'x'), 'x', 0o600), refused(/settings\.json is not a directory$/));
  assert.throws(() => writeAtomic(path.join(dir, 'gone', 'x'), 'x', 0o600), refused(/^cannot check the directory of .*: ENOENT$/));
  const link = path.join(dir, 'link.json');
  fs.symlinkSync(path.join(dir, 'nowhere'), link);
  assert.throws(() => writeAtomic(link, 'x', 0o600), refused(/^cannot follow the symlink .*: ENOENT$/));
  assert.ok(fs.lstatSync(link).isSymbolicLink());
});

test('a path through a linked directory is accepted when the link is in a private directory', { skip: IS_WINDOWS && 'creating a symlink needs extra privileges on Windows' }, (t) => {
  const { dir, file } = settingsFile();
  const links = tmpdir();
  fs.symlinkSync(dir, path.join(links, 'linked'));
  const through = path.join(links, 'linked', 'settings.json');
  writeAtomic(through, 'new', 0o600);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new');
  fs.chmodSync(links, 0o777);
  t.after(() => fs.chmodSync(links, 0o700));
  assert.throws(() => writeAtomic(through, 'newer', 0o600), refused(/group- or world-writable/));
  assert.equal(fs.readFileSync(file, 'utf8'), 'new');
});

test('a file that is swapped during the work is not read or replaced', (t) => {
  const { dir, file } = settingsFile();
  const other = path.join(dir, 'other.json');
  fs.writeFileSync(other, 'other', { mode: 0o600 });
  const fstat = t.mock.method(fs, 'fstatSync', () => fs.statSync(other));
  assert.throws(() => readForRewrite(file), refused(/it changed while it was being checked$/));
  fstat.mock.restore();

  const swap = t.mock.method(fs, 'fsyncSync', () => fs.renameSync(other, file));
  assert.throws(() => writeAtomic(file, 'mine', 0o600), refused(/it changed in the meantime$/));
  swap.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), 'other');
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
});

test('a file that was saved after it was read is left alone, whichever way it was saved', () => {
  const { dir, file } = settingsFile();
  const saves = {
    'in place': () => fs.writeFileSync(file, 'editor'),
    'by a rename': () => { fs.writeFileSync(`${file}.new`, 'editor', { mode: 0o600 }); fs.renameSync(`${file}.new`, file); },
    'by a rename, with the same content': () => { fs.writeFileSync(`${file}.new`, '{}\n', { mode: 0o600 }); fs.renameSync(`${file}.new`, file); },
    'as a removal': () => fs.rmSync(file),
  };
  for (const [how, save] of Object.entries(saves)) {
    fs.writeFileSync(file, '{}\n', { mode: 0o600 });
    const before = readForRewrite(file);
    save();
    const saved = fs.existsSync(file) && fs.readFileSync(file, 'utf8');
    assert.throws(() => writeAtomic(file, 'mine', 0o600, before), refused(/it changed in the meantime$/), how);
    assert.equal(fs.existsSync(file) && fs.readFileSync(file, 'utf8'), saved, how);
  }
  // There was no file when it was looked for, and now there is one.
  const none = snapshot(file);
  assert.equal(none, null);
  fs.writeFileSync(file, 'editor', { mode: 0o600 });
  assert.throws(() => writeAtomic(file, 'mine', 0o600, none), refused(/it changed in the meantime$/));
  assert.equal(fs.readFileSync(file, 'utf8'), 'editor');
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
});

test('a backup holds what was read, and a failed one leaves nothing', (t) => {
  const { dir, file } = settingsFile();
  const read = readForRewrite(file);
  fs.writeFileSync(file, 'changed since');
  const bak = /** @type {string} */ (backup(file, undefined, read));
  assert.equal(fs.readFileSync(bak, 'utf8'), '{}\n');
  fs.rmSync(bak);
  const full = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  t.mock.method(fs, 'writeFileSync', () => { throw full; });
  assert.throws(() => backup(file), (e) => e === full);
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
});
