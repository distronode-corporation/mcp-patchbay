// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// process.js on its own: process lookups for pids that are gone or were never valid, and the
// pidfile directory and reaper when the file system says no. Each system takes its own
// branches here (/proc on Linux, ps on macOS, PowerShell and taskkill on Windows); CI merges
// the coverage of all three.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createLogger } from '../src/log.js';
import {
  commandLineOf,
  commandLineOfAsync,
  hashCommandLine,
  killGroupsLater,
  killTree,
  pidAlive,
  pidDirFor,
  PidFiles,
  processGroupOf,
  processStartTime,
  procStat,
} from '../src/process.js';
import { IS_WINDOWS, isAlive, POSIX_ONLY, tmpdir, waitFor, WINDOWS_ONLY } from './helpers.js';

/** A valid pid that no system hands out. */
const GONE = 2147483646;
const BAD_PIDS = [0, -1, 1.5, Number.NaN];
const ROOT_IGNORES_MODES = process.getuid?.() === 0 && 'root ignores directory modes';

/** Resolves once `check()` is true, polling every 20 ms; rejects after `ms`. */
async function until(check, ms = 10000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** PidFiles in a fresh directory, with its warnings collected. */
function pidFiles(dir = path.join(tmpdir(), 'pids')) {
  const warnings = [];
  const pf = new PidFiles(dir, createLogger({ write: (s) => warnings.push(s) }));
  return { pf, dir, warnings };
}

/** A sleeping node child, killed after the test. */
function sleeper(t, o = {}) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore', ...o });
  t.after(() => { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } });
  return child;
}

test('pidDirFor: XDG_RUNTIME_DIR when set, else the temporary directory, with a per-user name', () => {
  const tag = process.getuid?.() ?? os.userInfo().username.replace(/[^A-Za-z0-9_-]/g, '_');
  assert.equal(pidDirFor({ XDG_RUNTIME_DIR: '/run/user/example' }), path.join('/run/user/example', `mcp-patchbay-${tag}`));
  assert.equal(pidDirFor({}), path.join(os.tmpdir(), `mcp-patchbay-${tag}`));
});

test('lookups of a pid that is gone, or not a pid at all, find nothing', async () => {
  for (const pid of [GONE, ...BAD_PIDS]) {
    assert.equal(commandLineOf(pid), null, String(pid));
    assert.equal(await commandLineOfAsync(pid), null, String(pid));
    assert.equal(procStat(pid), null, String(pid));
    assert.equal(processStartTime(pid), undefined, String(pid));
  }
  assert.equal(processGroupOf(GONE), null);
  assert.equal(pidAlive(GONE), false);
  for (const pid of BAD_PIDS) assert.equal(killTree(pid), false, String(pid));
});

test('lookups of this process find its command line, and on POSIX its process group', async () => {
  const cmd = commandLineOf(process.pid);
  assert.ok(cmd && cmd.includes(path.basename(process.execPath).replace(/\.exe$/i, '')), String(cmd));
  assert.equal(await commandLineOfAsync(process.pid), cmd);
  if (IS_WINDOWS) assert.equal(processGroupOf(process.pid), null);
  else assert.ok(Number.isInteger(processGroupOf(process.pid)) && /** @type {number} */ (processGroupOf(process.pid)) > 0);
  if (process.platform === 'linux') {
    const st = /** @type {{start: string, pgid: number}} */ (procStat(process.pid));
    assert.match(st.start, /^\d+$/);
    assert.equal(processStartTime(process.pid), st.start);
  } else {
    assert.equal(procStat(process.pid), null, 'Linux only');
  }
});

/** Linux outside a PID namespace: pid 2 is kthreadd, a kernel thread with no command line. */
function kthreadd() {
  try { return fs.readFileSync('/proc/2/comm', 'utf8').trim() === 'kthreadd'; } catch { return false; }
}

test('a process with no command line reads as null', {
  skip: (process.platform === 'darwin' && 'every macOS process has a command line ps can show')
    || (process.platform === 'linux' && !kthreadd() && 'pid 2 is not kthreadd here (a PID namespace)'),
}, async () => {
  // Linux: kthreadd (pid 2), with an empty /proc/2/cmdline. Windows: the System process (pid 4),
  // which has no CommandLine.
  const pid = IS_WINDOWS ? 4 : 2;
  assert.equal(commandLineOf(pid), null);
  assert.equal(await commandLineOfAsync(pid), null);
});

test('killTree of a pid that is gone signals nothing on POSIX; Windows leaves it to taskkill', () => {
  assert.equal(killTree(GONE), IS_WINDOWS, 'taskkill runs detached, so Windows reports it as started');
  if (!IS_WINDOWS) assert.equal(killTree(GONE, 'SIGTERM', { bare: false }), false);
});

test('killGroupsLater with nothing to kill starts no helper', () => {
  assert.equal(killGroupsLater([]), undefined);
});

test('a pidfile directory that is a file disables pidfiles, with a warning', () => {
  const file = path.join(tmpdir(), 'not-a-dir');
  fs.writeFileSync(file, '');
  const { pf, warnings } = pidFiles(file);
  assert.equal(pf.enabled, false);
  assert.match(warnings.join(''), /warn: pidfiles disabled: cannot use .*not-a-dir \(/);
  pf.record(process.pid);
  assert.equal(pf.reap(), 0);
  assert.deepEqual(fs.readFileSync(file, 'utf8'), '', 'nothing was written');
});

test('a pidfile directory that is a symlink or a junction is refused', () => {
  const real = path.join(tmpdir(), 'real');
  fs.mkdirSync(real, { mode: 0o700 });
  const link = path.join(tmpdir(), 'link');
  fs.symlinkSync(real, link, IS_WINDOWS ? 'junction' : undefined);
  const linked = pidFiles(link);
  assert.equal(linked.pf.enabled, false);
  assert.match(linked.warnings.join(''), /\(not a directory\)/);
});

test('a pidfile directory owned by someone else is refused', { skip: POSIX_ONLY }, (t) => {
  const dir = path.join(tmpdir(), 'theirs');
  const lstat = fs.lstatSync;
  const other = /** @type {number} */ (process.getuid?.()) + 1;
  t.mock.method(fs, 'lstatSync', (p, ...rest) => (p === dir ? Object.assign(lstat(p, ...rest), { uid: other }) : lstat(p, ...rest)));
  const theirs = pidFiles(dir);
  assert.equal(theirs.pf.enabled, false);
  assert.match(theirs.warnings.join(''), new RegExp(`\\(owned by uid ${other}\\)`));
});

test('an existing pidfile directory open to others is narrowed to 0700', { skip: POSIX_ONLY }, () => {
  const dir = path.join(tmpdir(), 'wide');
  fs.mkdirSync(dir, { mode: 0o755 });
  fs.chmodSync(dir, 0o755);
  const { pf } = pidFiles(dir);
  assert.equal(pf.enabled, true);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

/** Gives everyone `right` (icacls letters) on `dir`. */
const letEveryone = (dir, right) => execFileSync('icacls', [dir, '/grant', `*S-1-1-0:${right}`], { stdio: 'ignore' });

/** The entries of a directory's access list, as icacls prints them. */
const accessList = (dir) => execFileSync('icacls', [dir], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(':(')).map((l) => l.replace(dir, '').trim());

test('on Windows the pidfile directory is made private, and what was in it is discarded', { skip: WINDOWS_ONLY }, () => {
  const dir = path.join(tmpdir(), 'wide');
  fs.mkdirSync(dir);
  letEveryone(dir, '(OI)(CI)F');
  fs.writeFileSync(path.join(dir, `${GONE}-4.json`), '{}');
  const first = pidFiles(dir);
  assert.equal(first.pf.enabled, true, first.warnings.join(''));
  assert.deepEqual(fs.readdirSync(dir), []);
  const list = accessList(dir);
  assert.equal(list.length, 1, list.join('\n'));
  assert.match(list[0], /:\(OI\)\(CI\)\(F\)$/);
  assert.ok(list[0].toLowerCase().includes(os.userInfo().username.toLowerCase()), list[0]);

  // Private already: the next patchbay keeps the records it finds.
  fs.writeFileSync(path.join(dir, `${GONE}-4.json`), '{}');
  assert.equal(pidFiles(dir).pf.enabled, true);
  assert.deepEqual(fs.readdirSync(dir), [`${GONE}-4.json`]);
});

test('on Windows a directory that could not be emptied is not trusted at the next start either', { skip: WINDOWS_ONLY }, () => {
  const dir = path.join(tmpdir(), 'wide');
  const blocker = path.join(dir, 'a-folder');
  const record = path.join(dir, `${GONE}-4.json`);
  fs.mkdirSync(blocker, { recursive: true });
  letEveryone(dir, '(OI)(CI)F');
  fs.writeFileSync(path.join(blocker, 'file'), '');
  fs.writeFileSync(record, '{}');
  fs.chmodSync(record, 0o444); // read-only, which a plain delete refuses
  for (const start of ['first', 'second']) {
    const { pf, warnings } = pidFiles(dir);
    assert.equal(pf.enabled, false, `${start} start`);
    assert.match(warnings.join(''), /pidfiles disabled: cannot use /);
  }
  fs.rmSync(blocker, { recursive: true });
  const { pf, warnings } = pidFiles(dir);
  assert.equal(pf.enabled, true, warnings.join(''));
  assert.deepEqual(fs.readdirSync(dir), [], 'the read-only record is gone too');
  assert.equal(accessList(dir).length, 1);
});

test('on Windows a pidfile directory whose parent lets others replace it is refused', { skip: WINDOWS_ONLY }, () => {
  const parent = path.join(tmpdir(), 'shared');
  fs.mkdirSync(parent);
  letEveryone(parent, '(DC)');
  const { pf, warnings } = pidFiles(path.join(parent, 'pids'));
  assert.equal(pf.enabled, false);
  assert.match(warnings.join(''), /pidfiles disabled: cannot use .*others may replace directories in /);
});

test('without PowerShell, Windows keeps no pidfiles and says why', { skip: WINDOWS_ONLY }, (t) => {
  const saved = process.env.PATH;
  t.after(() => { process.env.PATH = saved; });
  process.env.PATH = tmpdir();
  const { pf, warnings } = pidFiles();
  assert.equal(pf.enabled, false);
  assert.match(warnings.join(''), /cannot run PowerShell: ENOENT/);
  assert.equal(commandLineOf(process.pid), null);
});

test('no pidfile is written for a process that is gone before its command line is read', async () => {
  const { pf, dir } = pidFiles();
  pf.record(GONE);
  await until(() => pf.pending.size === 0);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(pf.mine.size, 0);
});

test('recording a child does not replace a file that was already there', async (t) => {
  const { pf, warnings } = pidFiles();
  const child = sleeper(t);
  await new Promise((r) => child.once('spawn', r));
  const file = pf.file(child.pid);
  fs.writeFileSync(file, 'already there');
  pf.record(child.pid);
  await until(() => warnings.length === 1);
  assert.match(warnings[0], /cannot write pidfile: EEXIST/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'already there');
  assert.equal(pf.mine.has(file), false);
});

test('a pidfile whose content names another process than its file name is skipped', async (t) => {
  const { pf, dir } = pidFiles();
  const child = sleeper(t, { detached: !IS_WINDOWS });
  await new Promise((r) => child.once('spawn', r));
  const record = { owner: GONE, pid: child.pid, cmd: hashCommandLine(/** @type {string} */ (commandLineOf(child.pid))), start: processStartTime(child.pid) };
  const names = [`${GONE}-${child.pid + 1}.json`, `${GONE - 1}-${child.pid}.json`];
  for (const name of names) fs.writeFileSync(path.join(dir, name), JSON.stringify(record));
  assert.equal(pf.reap(50), 0);
  assert.deepEqual(fs.readdirSync(dir).sort(), names.sort());
  assert.equal(pidAlive(child.pid), true);
});

test('a pidfile that cannot be written, or removed, is a warning or nothing, never a throw', { skip: POSIX_ONLY || ROOT_IGNORES_MODES }, async (t) => {
  const { pf, dir, warnings } = pidFiles();
  const child = sleeper(t);
  await new Promise((r) => child.once('spawn', r));
  pf.record(child.pid);
  await until(() => pf.mine.size === 1);
  fs.chmodSync(dir, 0o500);
  t.after(() => fs.chmodSync(dir, 0o700));
  assert.doesNotThrow(() => pf.remove(child.pid));
  assert.equal(fs.readdirSync(dir).length, 1, 'still there: the directory is read-only');
  pf.record(process.pid);
  await until(() => warnings.some((w) => w.includes('cannot write pidfile')));
});

test('the reaper skips what is not a pidfile of a dead patchbay, and copes with a directory that went away', { skip: POSIX_ONLY || ROOT_IGNORES_MODES }, async (t) => {
  const { pf, dir } = pidFiles();
  const write = (name, rec) => fs.writeFileSync(path.join(dir, name), typeof rec === 'string' ? rec : JSON.stringify(rec));
  // Not ours to judge: a foreign file name, unreadable JSON, our own child, a live owner's child.
  write('notes.txt', 'x');
  write(`${GONE}-1.json`, '{not json');
  write(`${process.pid}-3.json`, { owner: process.pid, pid: 3 });
  write('1-4.json', { owner: 1, pid: 4 });
  // A dead owner's child that is not a leftover: a live process in our own group (no group of
  // its own), with the right command line. Its pidfile goes, and it is left alone.
  const child = sleeper(t);
  await new Promise((r) => child.once('spawn', r));
  const cmd = /** @type {string} */ (commandLineOf(child.pid));
  write(`${GONE}-${child.pid}.json`, { owner: GONE, pid: child.pid, cmd: hashCommandLine(cmd), start: processStartTime(child.pid) });
  assert.equal(pf.reap(50), 0);
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${GONE}-1.json`, `${process.pid}-3.json`, '1-4.json', 'notes.txt'].sort());
  assert.equal(pidAlive(child.pid), true);

  // The same, in a directory that is read-only by then: removing fails quietly.
  write(`${GONE}-${child.pid}.json`, { owner: GONE, pid: child.pid, cmd: hashCommandLine(cmd), start: processStartTime(child.pid) });
  fs.chmodSync(dir, 0o500);
  try {
    assert.equal(pf.reap(50), 0);
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  assert.ok(fs.existsSync(path.join(dir, `${GONE}-${child.pid}.json`)));

  fs.rmSync(dir, { recursive: true });
  assert.equal(pf.reap(), 0, 'a directory removed since startup');
});

test('pidfiles holding JSON that is not a record are skipped, and a leftover after them is still reaped (#37)', { skip: POSIX_ONLY }, async (t) => {
  const { pf, dir } = pidFiles();
  for (const [i, text] of ['null', '42', '"x"', 'true', '[]'].entries()) fs.writeFileSync(path.join(dir, `${GONE}-${i + 1}.json`), text);
  const child = sleeper(t, { detached: true });
  await new Promise((r) => child.once('spawn', r));
  const exited = new Promise((r) => child.once('exit', r));
  const cmd = /** @type {string} */ (commandLineOf(child.pid));
  fs.writeFileSync(path.join(dir, `${GONE}-${child.pid}.json`), JSON.stringify({ owner: GONE, pid: child.pid, cmd: hashCommandLine(cmd), start: processStartTime(child.pid) }));
  assert.equal(pf.reap(100), 1);
  await exited;
  // Skipped like unreadable JSON: left in place, not judged.
  await until(() => !fs.existsSync(path.join(dir, `${GONE}-${child.pid}.json`)));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['1', '2', '3', '4', '5'].map((n) => `${GONE}-${n}.json`).sort());
});

test('a leftover reaped while its directory turns read-only is still killed', { skip: POSIX_ONLY || ROOT_IGNORES_MODES }, async (t) => {
  const { pf, dir } = pidFiles();
  const child = sleeper(t, { detached: true });
  await new Promise((r) => child.once('spawn', r));
  const exited = new Promise((r) => child.once('exit', r));
  const cmd = /** @type {string} */ (commandLineOf(child.pid));
  const file = path.join(dir, `${GONE}-${child.pid}.json`);
  fs.writeFileSync(file, JSON.stringify({ owner: GONE, pid: child.pid, cmd: hashCommandLine(cmd), start: processStartTime(child.pid) }));
  assert.equal(pf.reap(100), 1);
  // Read-only before the grace timer fires, however long the child takes to go.
  fs.chmodSync(dir, 0o500);
  t.after(() => fs.chmodSync(dir, 0o700));
  await exited;
  await new Promise((r) => setTimeout(r, 250)); // past the grace period: the removal fails quietly
  assert.ok(fs.existsSync(file));
});

test('the Windows user tag falls back to "user" when the profile cannot be read', { skip: !IS_WINDOWS && 'only Windows has no getuid' }, (t) => {
  t.mock.method(os, 'userInfo', () => { throw Object.assign(new Error('uv_os_get_passwd returned ENOENT'), { code: 'ERR_SYSTEM_ERROR' }); });
  assert.equal(pidDirFor({}), path.join(os.tmpdir(), 'mcp-patchbay-user'));
});

test('a command line lookup that spawn refuses outright (a symlink loop for ps on PATH) is null', { skip: process.platform !== 'darwin' && 'ps is used on macOS only' }, async (t) => {
  const bin = tmpdir();
  fs.symlinkSync(path.join(bin, 'ps'), path.join(bin, 'ps'));
  const saved = process.env.PATH;
  t.after(() => { process.env.PATH = saved; });
  process.env.PATH = bin;
  assert.equal(await commandLineOfAsync(process.pid), null);
});

test('a group whose leader has exited is stopped even if the helper process cannot start', { skip: POSIX_ONLY }, async (t) => {
  const { execPath } = process;
  t.after(() => { process.execPath = execPath; });
  /** A process that ignores SIGTERM, in the group of a leader that is gone, or stays. */
  const group = async (after) => {
    const leader = spawn('sh', ['-c', `trap '' TERM; sleep 60 >/dev/null & echo $!; ${after}`], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const pid = /** @type {number} */ (leader.pid);
    t.after(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } });
    const exited = new Promise((r) => leader.once('exit', r));
    const member = Number(await new Promise((r) => leader.stdout.once('data', r)));
    if (after === 'exit') await exited;
    assert.ok(isAlive(member));
    return { pid, member };
  };
  // Too long for one argument, which spawn throws; the pids are ones no system hands out.
  const many = Array.from({ length: 40000 }, () => ({ pid: GONE, start: '1', file: '/nonexistent/pidfile.json' }));
  const thrown = await group('exit');
  killGroupsLater([{ pid: thrown.pid, leaderExited: true }, ...many], 50);
  await waitFor(() => !isAlive(thrown.member), 3000);

  process.execPath = '/nonexistent/node'; // reported through 'error'
  const reported = await group('exit');
  // A process that has the leader's pid is a new one.
  const reused = await group('sleep 60');
  killGroupsLater([{ pid: reported.pid, leaderExited: true }, { pid: reused.pid, leaderExited: true }], 50);
  await waitFor(() => !isAlive(reported.member), 3000);
  assert.ok(isAlive(reused.member));
});

test('a kill list too long for one argument is left to the next start\'s reaper', { skip: POSIX_ONLY }, () => {
  // Pids no system hands out: if the helper did start, it would signal nothing.
  const items = Array.from({ length: 40000 }, () => ({ pid: GONE, start: '1', file: '/nonexistent/pidfile.json' }));
  assert.doesNotThrow(() => killGroupsLater(items));
});

test('on Windows a leftover is stopped only if its creation time matches too, and never once the directory is open to others', { skip: WINDOWS_ONLY }, async (t) => {
  const { pf, dir, warnings } = pidFiles();
  /** A running child, and the pidfile it would have if its patchbay had died. */
  const leftover = async () => {
    const child = sleeper(t);
    await new Promise((r) => child.once('spawn', r));
    const exited = new Promise((r) => child.once('exit', r));
    pf.record(child.pid);
    await until(() => pf.mine.has(pf.file(child.pid)), 30000);
    const record = JSON.parse(fs.readFileSync(pf.file(child.pid), 'utf8'));
    pf.remove(child.pid);
    const file = path.join(dir, `${GONE}-${child.pid}.json`);
    const write = (o = {}) => fs.writeFileSync(file, JSON.stringify({ ...record, owner: GONE, ...o }));
    return { child, exited, file, record, write };
  };

  const one = await leftover();
  assert.match(one.record.start, /^\d+$/);
  for (const start of [undefined, String(BigInt(one.record.start) + 1n)]) {
    one.write({ start });
    assert.equal(pf.reap(50), 0);
    assert.equal(fs.existsSync(one.file), false, 'a stale pidfile goes');
  }
  assert.equal(pidAlive(one.child.pid), true);
  one.write();
  assert.equal(pf.reap(2000), 1);
  await one.exited;
  await until(() => !fs.existsSync(one.file));

  // taskkill did not get it: the record stays for the next start.
  const kept = await leftover();
  kept.write();
  assert.equal(pf.reap(0), 1);

  const two = await leftover();
  two.write();
  letEveryone(dir, '(OI)(CI)F');
  assert.equal(pf.reap(50), 0);
  assert.equal(pidAlive(two.child.pid), true);
  assert.equal(pf.enabled, false);
  assert.match(warnings.join(''), /no longer private/);
});

test('on Windows neither the end of a child nor a shutdown waits for another program', { skip: WINDOWS_ONLY }, async (t) => {
  const { pf } = pidFiles();
  const child = sleeper(t);
  await new Promise((r) => child.once('spawn', r));
  pf.record(child.pid);
  await until(() => pf.mine.has(pf.file(child.pid)), 30000);
  // Starting PowerShell takes 200 ms and more. What a shutdown does for each child, 20 times.
  const began = Date.now();
  for (let i = 0; i < 20; i++) {
    processStartTime(child.pid);
    pf.file(child.pid);
    pf.remove(child.pid);
  }
  assert.ok(Date.now() - began < 1000, `took ${Date.now() - began} ms`);
  assert.equal(fs.existsSync(pf.file(child.pid)), false);
});

test('a taskkill launch that Windows refuses outright signals nothing', { skip: !IS_WINDOWS && 'taskkill is used on Windows only' }, () => {
  const refuse = () => { throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM', syscall: 'spawn taskkill' }); };
  assert.equal(killTree(GONE, 'SIGTERM', { spawn: /** @type {any} */ (refuse) }), false);
});
