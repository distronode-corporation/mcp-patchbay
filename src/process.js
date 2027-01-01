// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Process-tree killing, pidfiles and reaping of leftovers. See SPEC.md §9.
import { createHash } from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const IS_WINDOWS = process.platform === 'win32';

// Windows ignores POSIX modes, so the pidfile directory is made private through its access list:
// one inheritable full-control entry for the current user. The owner is checked before that; a
// directory somebody else made is refused, not taken over. The owner may also be the one Windows
// gives to what this user creates (the Administrators group, in an administrator's session).
// Records in a directory that was not private before are discarded. Only .NET calls: the cmdlets
// for access lists sit in a module that does not load when PSModulePath comes from PowerShell 7.
const WINDOWS_PID_DIR_CHECK = String.raw`
$ErrorActionPreference = 'Stop'
try {
  $allow = [Security.AccessControl.AccessControlType]::Allow
  $full = [Security.AccessControl.FileSystemRights]::FullControl
  $deleteChild = [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles
  $inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
  $inheritOnly = [Security.AccessControl.PropagationFlags]::InheritOnly
  $link = [IO.FileAttributes]::ReparsePoint
  $sidType = [Security.Principal.SecurityIdentifier]
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $me = $identity.User
  function Test-Private($acl) {
    $rules = @($acl.GetAccessRules($true, $true, $sidType))
    if (-not $acl.GetOwner($sidType).Equals($me) -or -not $acl.AreAccessRulesProtected -or $rules.Count -ne 1) { return $false }
    $r = $rules[0]
    return $r.IdentityReference.Equals($me) -and $r.AccessControlType -eq $allow -and ($r.FileSystemRights -band $full) -eq $full -and ($r.InheritanceFlags -band $inherit) -eq $inherit
  }
  $dir = [IO.DirectoryInfo]::new($env:MCP_PATCHBAY_PID_DIRECTORY)
  if (-not $dir.Exists -or ($dir.Attributes -band $link) -ne 0) { throw 'not a plain directory' }
  $acl = $dir.GetAccessControl()
  $owner = $acl.GetOwner($sidType)
  if (-not $owner.Equals($me) -and -not $owner.Equals($identity.Owner)) { throw ('owned by ' + $owner.Value) }
  # This user, SYSTEM, Administrators and TrustedInstaller.
  $trusted = @($me.Value, 'S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
  for ($up = $dir.Parent; $null -ne $up; $up = $up.Parent) {
    if (($up.Attributes -band $link) -ne 0) { throw ($up.FullName + ' is a link') }
    foreach ($r in @($up.GetAccessControl().GetAccessRules($true, $true, $sidType))) {
      if (($r.PropagationFlags -band $inheritOnly) -eq 0 -and $r.AccessControlType -eq $allow -and ($r.FileSystemRights -band $deleteChild) -ne 0 -and $trusted -notcontains $r.IdentityReference.Value) {
        throw ('others may replace directories in ' + $up.FullName)
      }
    }
  }
  if (-not (Test-Private $acl)) {
    if ($env:MCP_PATCHBAY_PID_DIRECTORY_HARDEN -ne '1') { throw 'no longer private' }
    # The first list also names Administrators, so it does not count as private yet: when something in
    # the directory cannot be deleted, the next start finds that and does not trust what is left.
    foreach ($sids in @(($me.Value, 'S-1-5-32-544'), (, $me.Value))) {
      $private = [Security.AccessControl.DirectorySecurity]::new()
      $private.SetOwner($me)
      $private.SetAccessRuleProtection($true, $false)
      foreach ($sid in $sids) {
        $private.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid), $full, $inherit, [Security.AccessControl.PropagationFlags]::None, $allow))
      }
      $dir.SetAccessControl($private)
      foreach ($entry in $dir.GetFileSystemInfos()) {
        if ($entry.Attributes -band [IO.FileAttributes]::ReadOnly) { $entry.Attributes = [IO.FileAttributes]::Normal }
        $entry.Delete()
      }
    }
    $dir.Refresh()
    if (-not (Test-Private $dir.GetAccessControl())) { throw 'it cannot be made private' }
  }
} catch {
  [Console]::Out.Write($_.Exception.Message)
  exit 1
}
`;

/**
 * Windows: throws unless `dir` is private to the current user. It waits for PowerShell, so it is
 * used at startup only, never when a child exits or the patchbay shuts down.
 * @param {string} dir
 * @param {boolean} harden make it private first, discarding what is in it
 */
function checkWindowsPidDirectory(dir, harden) {
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PID_DIR_CHECK], {
      encoding: 'utf8',
      env: { ...process.env, MCP_PATCHBAY_PID_DIRECTORY: dir, MCP_PATCHBAY_PID_DIRECTORY_HARDEN: harden ? '1' : '0' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10000,
      windowsHide: true,
    });
  } catch (e) {
    // The script prints its reason. The error's own message would quote the whole script.
    const err = /** @type {any} */ (e);
    throw new Error(err.stdout || `cannot run PowerShell: ${err.code}`);
  }
}

/** A per-user id usable in a directory name. */
function userTag() {
  const uid = process.getuid?.();
  if (uid !== undefined) return String(uid);
  // Only Windows gets here. os.userInfo() throws when it cannot read the user's profile; a
  // username it returns is never empty, and the replacement keeps its length.
  let name;
  try { name = os.userInfo().username; } catch { return 'user'; }
  return name.replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * `${XDG_RUNTIME_DIR or os.tmpdir()}/mcp-patchbay-<uid>`
 * @param {NodeJS.ProcessEnv} [env]
 */
export function pidDirFor(env = process.env) {
  const base = env.XDG_RUNTIME_DIR || os.tmpdir();
  return path.join(base, `mcp-patchbay-${userTag()}`);
}

/**
 * @typedef {{cmd: string, start?: string}} ProcessInfo the command line as the OS reports it, and
 *   on Windows the creation time (Linux reads its start time with processStartTime)
 */

/** @param {string} out what processQuery's program printed @returns {ProcessInfo | null} */
function parseProcess(out) {
  const text = out.trim();
  if (!text) return null;
  if (!IS_WINDOWS) return { cmd: text };
  const [start, ...cmd] = text.split('\n');
  return { cmd: cmd.join('\n').trim(), start: start.trim() };
}

/** @param {number} pid @returns {ProcessInfo | null} */
function processOf(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'linux') {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`);
      const cmd = raw.toString('utf8').split('\0').filter((x) => x !== '').join(' ');
      return cmd ? { cmd } : null;
    }
    const c = processQuery(pid);
    return parseProcess(execFileSync(c.file, c.args, { ...c.opts, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return null;
  }
}

/**
 * processOf without blocking the event loop on ps / PowerShell (slow on Windows).
 * @param {number} pid
 * @returns {Promise<ProcessInfo | null>}
 */
function processOfAsync(pid) {
  if (process.platform === 'linux' || !Number.isInteger(pid) || pid <= 0) return Promise.resolve(processOf(pid));
  const c = processQuery(pid);
  // execFile reports most failures (ps or PowerShell missing, a timeout) to the callback, but
  // throws others from spawn (ELOOP, for a symlink loop on PATH).
  return new Promise((resolve) => {
    try {
      execFile(c.file, c.args, c.opts, (err, out) => resolve(err ? null : parseProcess(String(out))));
    } catch {
      resolve(null);
    }
  });
}

/**
 * The command line of a running process as the OS reports it, or null.
 * @param {number} pid
 * @returns {string | null}
 */
export function commandLineOf(pid) {
  return processOf(pid)?.cmd ?? null;
}

/**
 * commandLineOf without blocking the event loop.
 * @param {number} pid
 * @returns {Promise<string | null>}
 */
export async function commandLineOfAsync(pid) {
  return (await processOfAsync(pid))?.cmd ?? null;
}

/** The ps / PowerShell query behind processOf (not used on Linux). @param {number} pid */
function processQuery(pid) {
  if (IS_WINDOWS) {
    // The creation time on the first line, then the command line; nothing if either is missing.
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; `
      + 'if ($p.CommandLine -and $p.CreationDate) { [Console]::Out.Write([string]$p.CreationDate.ToUniversalTime().Ticks + "`n" + $p.CommandLine) }';
    return {
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', script],
      opts: { encoding: /** @type {const} */ ('utf8'), windowsHide: true, timeout: 10000 },
    };
  }
  return { file: 'ps', args: ['-ww', '-o', 'command=', '-p', String(pid)], opts: { encoding: /** @type {const} */ ('utf8'), timeout: 5000 } };
}

/** @param {string} s */
export function hashCommandLine(s) {
  return createHash('sha256').update(s).digest('hex');
}

/**
 * Linux: the process start time (field 22 of /proc/<pid>/stat, clock ticks since boot) and its
 * process group id (field 5). Elsewhere, or if the process is gone: null.
 * @param {number} pid
 * @returns {{start: string, pgid: number} | null}
 */
export function procStat(pid) {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name (field 2) is in parentheses and may contain spaces; fields after it are
    // plain. parts[0] is field 3.
    const parts = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { pgid: Number(parts[2]), start: parts[19] };
  } catch {
    return null;
  }
}

/** @param {number} pid @returns {string | undefined} Linux only */
export function processStartTime(pid) {
  return procStat(pid)?.start;
}

/** @param {number} pid */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return /** @type {any} */ (e).code === 'EPERM';
  }
}

/**
 * Kills a child's whole tree, synchronously as far as the OS allows.
 * POSIX: signal the process group (the child leads its own group, spawned detached).
 * Windows: a detached, unref'd `taskkill /T /F /PID` (it outlives us if we exit next).
 * @param {number} pid
 * @param {NodeJS.Signals} [signal]
 * @param {{bare?: boolean, spawn?: typeof spawn}} [o] bare: false never falls back to signalling
 *   the bare pid. The fallback is only safe for a child we have not reaped yet (its pid cannot be
 *   reused); post-exit cleanup and the reaper pass false. spawn: what starts taskkill on Windows
 *   (default: node's spawn).
 * @returns {boolean} whether anything was signalled
 */
export function killTree(pid, signal = 'SIGTERM', o = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (IS_WINDOWS) {
    // spawn reports a missing taskkill through 'error', but throws others (EPERM, for a launch
    // Windows denies).
    try {
      const k = (o.spawn ?? spawn)('taskkill', ['/T', '/F', '/PID', String(pid)], { detached: true, stdio: 'ignore', windowsHide: true });
      k.on('error', () => {});
      k.unref();
      return true;
    } catch {
      return false;
    }
  }
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    if (o.bare === false) return false;
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

/** Delay before the shutdown helper SIGKILLs the groups that survived SIGTERM. */
export const SHUTDOWN_KILL_DELAY_MS = 500;

// Runs in a detached `node -e` helper: argv[1] is the delay, argv[2] a JSON list of
// {pid, start, file, leaderExited}. After the delay it SIGKILLs each group whose leader is either gone
// (then the id is still reserved by the group's members, or unused) or still the same process
// (same start time, Linux). Then it removes the pidfiles of leaders that are gone.
const KILL_HELPER = `
const fs = require('fs');
const stat = (pid) => { try { const s = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' ')[19]; } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const items = JSON.parse(process.argv[2]);
setTimeout(() => {
  for (const it of items) {
    if (it.leaderExited && alive(it.pid)) continue;
    if (alive(it.pid) && it.start && stat(it.pid) !== it.start) continue;
    try { process.kill(-it.pid, 'SIGKILL'); } catch {}
  }
  setTimeout(() => {
    for (const it of items) if (it.file && !alive(it.pid)) { try { fs.rmSync(it.file, { force: true }); } catch {} }
  }, 200);
}, Number(process.argv[1]));
`;

/**
 * POSIX: starts a detached helper that SIGKILLs the given process groups after `delayMs`, so
 * children that ignore SIGTERM do not outlive the patchbay. Returns at once; the helper is
 * unref'd and survives our exit.
 * @param {Array<{pid: number, start?: string, file?: string, leaderExited?: boolean}>} items leaderExited: the
 *   group's leader was seen to exit, so a process with its pid is a new one and is left alone
 * @param {number} [delayMs]
 */
export function killGroupsLater(items, delayMs = SHUTDOWN_KILL_DELAY_MS) {
  if (IS_WINDOWS || !items.length) return;
  // A failed launch is reported through 'error', or thrown from spawn (E2BIG, for a list too
  // long for one argument). Either way the reaper of the next start is the fallback, except for a
  // group whose leader has exited, which it does not look for: we stop that one, if we still run.
  const failed = () => {
    const t = setTimeout(() => {
      for (const it of items) if (it.leaderExited && !pidAlive(it.pid)) killTree(it.pid, 'SIGKILL', { bare: false });
    }, delayMs);
    t.unref();
  };
  try {
    const h = spawn(process.execPath, ['-e', KILL_HELPER, String(delayMs), JSON.stringify(items)], { detached: true, stdio: 'ignore' });
    h.on('error', failed);
    h.unref();
  } catch {
    failed();
  }
}

/** How long the reaper waits after SIGTERM before it sends SIGKILL. */
export const REAP_GRACE_MS = 1000;

/**
 * The process group id of `pid` (POSIX), or null.
 * @param {number} pid
 * @returns {number | null}
 */
export function processGroupOf(pid) {
  if (IS_WINDOWS) return null;
  if (process.platform === 'linux') return procStat(pid)?.pgid ?? null;
  try {
    const out = execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    // ps prints the group id of a live process, or exits non-zero (a pid it cannot show).
    return Number(out.trim());
  } catch {
    return null;
  }
}

/**
 * Is `pid` still the process a pidfile recorded? Its command line must hash to the recorded
 * value; on Linux and Windows its start time must equal the recorded one (a pidfile without it is
 * not trusted); on POSIX it must still lead its own process group, as the children we spawn do.
 * @param {number} pid
 * @param {any} rec
 */
function isLeftover(pid, rec) {
  if (!pidAlive(pid)) return false;
  if (process.platform === 'linux') {
    const st = procStat(pid);
    if (!st || typeof rec.start !== 'string' || st.start !== rec.start || st.pgid !== pid) return false;
  } else if (!IS_WINDOWS && processGroupOf(pid) !== pid) {
    return false;
  }
  const p = processOf(pid);
  if (IS_WINDOWS && (typeof rec.start !== 'string' || p?.start !== rec.start)) return false;
  return Boolean(p && typeof rec.cmd === 'string' && hashCommandLine(p.cmd) === rec.cmd);
}

/** Pidfiles for the children of this patchbay process. */
export class PidFiles {
  /**
   * @param {string} dir
   * @param {import('./log.js').Logger} log
   */
  constructor(dir, log) {
    this.dir = dir;
    this.log = log;
    this.enabled = this.#prepare();
    /** @type {Set<string>} */
    this.mine = new Set();
    /** Pids whose command line is still being looked up, with the lookup's number; remove() drops them. */
    /** @type {Map<number, number>} */
    this.pending = new Map();
    this.lookups = 0;
  }

  #prepare() {
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const st = fs.lstatSync(this.dir);
      if (!st.isDirectory()) throw new Error('not a directory');
      if (IS_WINDOWS) {
        checkWindowsPidDirectory(this.dir, true);
      } else {
        const uid = process.getuid?.();
        if (uid !== undefined && st.uid !== uid) throw new Error(`owned by uid ${st.uid}`);
        if ((st.mode & 0o777) !== 0o700) fs.chmodSync(this.dir, 0o700);
      }
      return true;
    } catch (e) {
      this.log.warn(`pidfiles disabled: cannot use ${this.dir} (${/** @type {Error} */ (e).message})`);
      return false;
    }
  }

  /** Looked at again before a leftover is killed on its record's word (Windows; POSIX modes hold). */
  #stillPrivate() {
    if (!IS_WINDOWS) return true;
    try {
      checkWindowsPidDirectory(this.dir, false);
      return true;
    } catch (e) {
      this.enabled = false;
      this.log.warn(`pidfiles disabled: cannot use ${this.dir} (${/** @type {Error} */ (e).message})`);
      return false;
    }
  }

  /** @param {number} pid */
  file(pid) {
    return path.join(this.dir, `${process.pid}-${pid}.json`);
  }

  /**
   * Records a freshly spawned child. Reads its command line from the OS so the reaper can later
   * compare like with like; only the hash is stored. A file that is already there is never
   * replaced, unless this process wrote it.
   * @param {number} pid
   */
  record(pid) {
    if (!this.enabled) return;
    /** @param {ProcessInfo | null} p */
    const write = (p) => {
      if (!p) return;
      const f = this.file(pid);
      try {
        const start = p.start ?? processStartTime(pid);
        fs.writeFileSync(f, JSON.stringify({ v: 2, owner: process.pid, pid, cmd: hashCommandLine(p.cmd), ...(start ? { start } : {}), created: new Date().toISOString() }), { flag: this.mine.has(f) ? 'w' : 'wx', mode: 0o600 });
        this.mine.add(f);
      } catch (e) {
        this.log.warn(`cannot write pidfile: ${/** @type {Error} */ (e).message}`);
      }
    };
    if (process.platform === 'linux') {
      write(processOf(pid));
    } else {
      // ps / PowerShell are slow; do not block the event loop for them. A child removed
      // meanwhile (it exited) gets no pidfile, and only the latest lookup for a pid is written.
      const n = ++this.lookups;
      this.pending.set(pid, n);
      processOfAsync(pid).then((p) => {
        if (this.pending.get(pid) !== n) return;
        this.pending.delete(pid);
        write(p);
      });
    }
  }

  /**
   * Records a child again once it is serving. A `#!/usr/bin/env node` script (npx and most
   * Node CLIs) still shows `env`'s command line when it is spawned, which the reaper would
   * later never match. Also covers a spawn-time read that found no command line (mid-exec).
   * The caller passes only a child that is still running.
   * @param {number} pid
   */
  refresh(pid) {
    this.record(pid);
  }

  /** @param {number} pid */
  remove(pid) {
    this.pending.delete(pid);
    const f = this.file(pid);
    this.mine.delete(f);
    try { fs.rmSync(f, { force: true }); } catch { /* already gone */ }
  }

  /**
   * Kills leftovers of patchbay processes that died without cleaning up. A leftover is killed only
   * if its owner is gone, it is still alive, and it is the process the record describes.
   * It gets SIGTERM, then SIGKILL after REAP_GRACE_MS if it is still the same process; its
   * pidfile is removed only after that, so a patchbay that dies meanwhile leaves it for the next.
   * @param {number} [graceMs]
   * @returns {number} how many trees were signalled
   */
  reap(graceMs = REAP_GRACE_MS) {
    if (!this.enabled) return 0;
    let killed = 0;
    let files = [];
    try { files = fs.readdirSync(this.dir); } catch { return 0; }
    for (const f of files) {
      const m = /^(\d+)-(\d+)\.json$/.exec(f);
      if (!m) continue;
      const full = path.join(this.dir, f);
      let rec;
      try {
        rec = JSON.parse(fs.readFileSync(full, 'utf8'));
      } catch {
        continue;
      }
      // Valid JSON that is not a record (null, a number, a list) is as unreadable as a parse error.
      if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) continue;
      const owner = Number(m[1]);
      const pid = Number(m[2]);
      // The file's name says which process it is about; a record that says otherwise is not ours.
      if (rec.owner !== owner || rec.pid !== pid) continue;
      if (owner === process.pid || pidAlive(owner)) continue;
      // The directory first: the check takes a moment on Windows, and the kill must follow the look
      // at the process at once, or its pid can be another one's by then.
      if (pidAlive(pid) && !this.#stillPrivate()) return killed;
      if (isLeftover(pid, rec)) {
        killTree(pid, 'SIGTERM', { bare: false });
        killed++;
        this.log.info(`reaped leftover child pid ${pid} of dead patchbay pid ${owner}`);
        const t = setTimeout(() => {
          // Windows: taskkill /F was final, and another look would wait for PowerShell while the
          // patchbay serves. A process that is somehow still there keeps its record for next time.
          if (IS_WINDOWS && pidAlive(pid)) return;
          if (!IS_WINDOWS && isLeftover(pid, rec)) {
            killTree(pid, 'SIGKILL', { bare: false });
            this.log.info(`leftover child pid ${pid} ignored SIGTERM; sent SIGKILL`);
          }
          try { fs.rmSync(full, { force: true }); } catch { /* ignore */ }
        }, graceMs);
        t.unref?.();
        continue;
      }
      try { fs.rmSync(full, { force: true }); } catch { /* ignore */ }
    }
    return killed;
  }
}
