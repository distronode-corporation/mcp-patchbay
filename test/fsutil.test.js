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
import { RewriteError, backup, readFileForRewrite, stamp, writeAtomic } from '../src/fsutil.js';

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
    () => readFileForRewrite(file),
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

test('writeAtomic removes its temp file when the write fails', () => {
  const dir = tmpdir();
  const target = path.join(dir, 'busy');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'x'), 'x'); // a non-empty directory cannot be renamed over
  assert.throws(() => writeAtomic(target, 'content', 0o600));
  assert.deepEqual(fs.readdirSync(dir), ['busy']);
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
