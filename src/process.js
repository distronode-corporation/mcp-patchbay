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

// Windows ignores POSIX modes. Harden an owned directory to one explicit inheritable ACE for
// the current user, then verify the resulting descriptor. The owner check happens before the
// rewrite: an attacker who pre-created the predictable directory must not be allowed to turn
// their directory into trusted state merely because they granted us WRITE_DAC.
const WINDOWS_PID_DIR_ACL = String.raw`
$ErrorActionPreference = 'Stop'
$path = $env:MCP_PATCHBAY_PID_DIRECTORY
$item = Get-Item -LiteralPath $path -Force
if (-not $item.PSIsContainer -or (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) { throw 'not a plain directory' }
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
function Test-PrivateAcl($descriptor, $sid) {
  $descriptorOwner = $descriptor.GetOwner([Security.Principal.SecurityIdentifier])
  $descriptorRules = @($descriptor.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if (-not $descriptorOwner.Equals($sid) -or -not $descriptor.AreAccessRulesProtected -or $descriptorRules.Count -ne 1) { return $false }
  $descriptorRule = $descriptorRules[0]
  $inheritance = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
  return $descriptorRule.IdentityReference.Equals($sid) -and $descriptorRule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and (($descriptorRule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl) -and (($descriptorRule.InheritanceFlags -band $inheritance) -eq $inheritance)
}
function Assert-AncestorsPreventReplacement($directory, $sid) {
  $ancestors = @()
  $ancestor = $directory.Parent
  while ($null -ne $ancestor) {
    $ancestors += $ancestor
    $ancestor = $ancestor.Parent
  }
  [array]::Reverse($ancestors)
  $trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
  foreach ($entry in $ancestors) {
    if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'ancestor is a reparse point' }
    $entryAcl = Get-Acl -LiteralPath $entry.FullName
    foreach ($entryRule in @($entryAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))) {
      $inheritOnly = ($entryRule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0
      $canReplaceChild = ($entryRule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles) -ne 0
      if (-not $inheritOnly -and $entryRule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and $canReplaceChild -and $trusted -notcontains $entryRule.IdentityReference.Value) { throw 'ancestor permits replacement by another user' }
    }
  }
}
$acl = Get-Acl -LiteralPath $path
$owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
if (-not $owner.Equals($me)) { throw ('owned by ' + $owner.Value) }
Assert-AncestorsPreventReplacement $item $me
if ($env:MCP_PATCHBAY_PID_DIRECTORY_HARDEN -eq '1' -and -not (Test-PrivateAcl $acl $me)) {
  $private = [Security.AccessControl.DirectorySecurity]::new()
  $private.SetOwner($me)
  $private.SetAccessRuleProtection($true, $false)
  $inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
  $rule = [Security.AccessControl.FileSystemAccessRule]::new($me, [Security.AccessControl.FileSystemRights]::FullControl, $inherit, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
  $private.AddAccessRule($rule)
  Set-Acl -LiteralPath $path -AclObject $private
  foreach ($child in @(Get-ChildItem -LiteralPath $path -Force)) {
    if ($child.PSIsContainer -or (($child.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) { throw 'untrusted directory is not empty' }
    Remove-Item -LiteralPath $child.FullName -Force
  }
  $remaining = @(Get-ChildItem -LiteralPath $path -Force)
  if ($remaining.Count -ne 0) { throw 'untrusted directory is not empty' }
}
$item = Get-Item -LiteralPath $path -Force
if (-not $item.PSIsContainer -or (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) { throw 'not a plain directory' }
$acl = Get-Acl -LiteralPath $path
if (-not (Test-PrivateAcl $acl $me)) { throw 'not private' }
`;

/** @param {string} dir @param {boolean} harden */
function checkWindowsPidDirectory(dir, harden) {
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PID_DIR_ACL], {
    encoding: 'utf8',
    env: {
      ...process.env,
      MCP_PATCHBAY_PID_DIRECTORY: dir,
      MCP_PATCHBAY_PID_DIRECTORY_HARDEN: harden ? '1' : '0',
    },
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 10000,
    windowsHide: true,
  });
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
 * The command line of a running process as the OS reports it, or null.
 * @param {number} pid
 * @returns {string | null}
 */
export function commandLineOf(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'linux') {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`);
      const s = raw.toString('utf8').split('\0').filter((x) => x !== '').join(' ');
      return s || null;
    }
    if (IS_WINDOWS) return windowsProcessOf(pid)?.cmd ?? null;
    const c = commandLineQuery(pid);
    return execFileSync(c.file, c.args, { ...c.opts, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * commandLineOf without blocking the event loop on ps / PowerShell (slow on Windows).
 * @param {number} pid
 * @returns {Promise<string | null>}
 */
export function commandLineOfAsync(pid) {
  if (process.platform === 'linux' || !Number.isInteger(pid) || pid <= 0) return Promise.resolve(commandLineOf(pid));
  if (IS_WINDOWS) return windowsProcessOfAsync(pid).then((p) => p?.cmd ?? null);
  const c = commandLineQuery(pid);
  // execFile reports most failures (ps missing, a timeout) to the callback, but throws others
  // from spawn (ELOOP, for a symlink loop on PATH).
  return new Promise((resolve) => {
    try {
      execFile(c.file, c.args, c.opts, (err, out) => resolve(err ? null : String(out).trim() || null));
    } catch {
      resolve(null);
    }
  });
}

/** The ps query for a process's command line (used on non-Linux POSIX). @param {number} pid */
function commandLineQuery(pid) {
  return { file: 'ps', args: ['-ww', '-o', 'command=', '-p', String(pid)], opts: { encoding: /** @type {const} */ ('utf8'), timeout: 5000 } };
}

/** @param {number} pid */
function windowsProcessQuery(pid) {
  const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($null -ne $p -and $null -ne $p.CommandLine -and $null -ne $p.CreationDate) { [pscustomobject]@{ cmd = [string]$p.CommandLine; start = $p.CreationDate.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture) } | ConvertTo-Json -Compress }`;
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', script],
    opts: { encoding: /** @type {const} */ ('utf8'), windowsHide: true, timeout: 10000 },
  };
}

/** @param {string} out @returns {{cmd: string, start: string} | null} */
function parseWindowsProcess(out) {
  try {
    const p = JSON.parse(out);
    if (p === null || typeof p !== 'object' || Array.isArray(p)) return null;
    if (typeof p.cmd !== 'string' || typeof p.start !== 'string' || !/^\d+$/.test(p.start)) return null;
    const cmd = p.cmd.trim();
    return cmd ? { cmd, start: p.start } : null;
  } catch {
    return null;
  }
}

/** @param {number} pid @returns {{cmd: string, start: string} | null} */
function windowsProcessOf(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const c = windowsProcessQuery(pid);
    return parseWindowsProcess(execFileSync(c.file, c.args, { ...c.opts, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return null;
  }
}

/** @param {number} pid @returns {Promise<{cmd: string, start: string} | null>} */
function windowsProcessOfAsync(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  const c = windowsProcessQuery(pid);
  return new Promise((resolve) => {
    try {
      execFile(c.file, c.args, c.opts, (err, out) => resolve(err ? null : parseWindowsProcess(String(out))));
    } catch {
      resolve(null);
    }
  });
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

/** @param {number} pid @returns {string | undefined} Linux and Windows */
export function processStartTime(pid) {
  if (IS_WINDOWS) return windowsProcessOf(pid)?.start;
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
// {pid, start, file}. After the delay it SIGKILLs each group whose leader is either gone
// (then the id is still reserved by the group's members, or unused) or still the same process
// (same start time, Linux). Then it removes the pidfiles of leaders that are gone.
const KILL_HELPER = `
const fs = require('fs');
const stat = (pid) => { try { const s = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' ')[19]; } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const items = JSON.parse(process.argv[2]);
setTimeout(() => {
  for (const it of items) {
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
 * @param {Array<{pid: number, start?: string, file?: string}>} items
 * @param {number} [delayMs]
 */
export function killGroupsLater(items, delayMs = SHUTDOWN_KILL_DELAY_MS) {
  if (IS_WINDOWS || !items.length) return;
  // A failed launch is reported through 'error', or thrown from spawn (E2BIG, for a list too
  // long for one argument). Either way the reaper of the next start is the fallback.
  try {
    const h = spawn(process.execPath, ['-e', KILL_HELPER, String(delayMs), JSON.stringify(items)], { detached: true, stdio: 'ignore' });
    h.on('error', () => {});
    h.unref();
  } catch { /* the next start reaps them */ }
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
 * value; on Linux and Windows its start time must equal the recorded one (a pidfile without it
 * is not trusted); on POSIX it must still lead its own process group, as the children we spawn do.
 * @param {number} pid
 * @param {any} rec
 */
function isLeftover(pid, rec) {
  if (IS_WINDOWS) {
    const p = windowsProcessOf(pid);
    return Boolean(p && typeof rec.start === 'string' && p.start === rec.start && typeof rec.cmd === 'string' && hashCommandLine(p.cmd) === rec.cmd);
  }
  if (!pidAlive(pid)) return false;
  if (process.platform === 'linux') {
    const st = procStat(pid);
    if (!st || typeof rec.start !== 'string' || st.start !== rec.start || st.pgid !== pid) return false;
  } else if (processGroupOf(pid) !== pid) {
    return false;
  }
  const cmd = commandLineOf(pid);
  return Boolean(cmd && typeof rec.cmd === 'string' && hashCommandLine(cmd) === rec.cmd);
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

  #stillPrivate() {
    if (!this.enabled) return false;
    if (!IS_WINDOWS) return true;
    try {
      const st = fs.lstatSync(this.dir);
      if (!st.isDirectory()) throw new Error('not a directory');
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
   * compare like with like; only the hash is stored.
   * @param {number} pid
   */
  record(pid) {
    if (!this.enabled) return;
    const write = (p) => {
      if (!p?.cmd || (IS_WINDOWS && typeof p.start !== 'string')) return;
      if (!this.#stillPrivate()) return;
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
      const cmd = commandLineOf(pid);
      write(cmd ? { cmd, start: processStartTime(pid) } : null);
    } else {
      // ps / PowerShell are slow; do not block the event loop for them. A child removed
      // meanwhile (it exited) gets no pidfile, and only the latest lookup for a pid is written.
      const n = ++this.lookups;
      this.pending.set(pid, n);
      const lookup = IS_WINDOWS
        ? windowsProcessOfAsync(pid)
        : commandLineOfAsync(pid).then((cmd) => (cmd ? { cmd } : null));
      lookup.then((p) => {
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
    if (!this.#stillPrivate()) return;
    try { fs.rmSync(f, { force: true }); } catch { /* already gone */ }
  }

  /**
   * Kills leftovers of patchbay processes that died without cleaning up. A leftover is killed only
   * if its owner is gone, it is still alive, and its command line hashes to the recorded value.
   * It gets SIGTERM, then SIGKILL after REAP_GRACE_MS if it is still the same process; its
   * pidfile is removed only after that, so a patchbay that dies meanwhile leaves it for the next.
   * @param {number} [graceMs]
   * @returns {number} how many trees were signalled
   */
  reap(graceMs = REAP_GRACE_MS) {
    if (!this.#stillPrivate()) return 0;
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
      // The filename is part of the record's identity. Never reinterpret strings or allow JSON
      // fields to select a process other than the one named by the file we enumerated.
      if (!Number.isSafeInteger(owner) || owner <= 0 || !Number.isSafeInteger(pid) || pid <= 0 || rec.owner !== owner || rec.pid !== pid) continue;
      if (owner === process.pid || pidAlive(owner)) continue;
      if (!this.#stillPrivate()) return killed;
      if (isLeftover(pid, rec)) {
        killTree(pid, 'SIGTERM', { bare: false });
        killed++;
        this.log.info(`reaped leftover child pid ${pid} of dead patchbay pid ${owner}`);
        const t = setTimeout(() => {
          if (this.#stillPrivate() && isLeftover(pid, rec)) {
            killTree(pid, 'SIGKILL', { bare: false });
            this.log.info(`leftover child pid ${pid} ignored SIGTERM; sent SIGKILL`);
          }
          if (this.#stillPrivate()) {
            try { fs.rmSync(full, { force: true }); } catch { /* ignore */ }
          }
        }, graceMs);
        t.unref?.();
        continue;
      }
      try { fs.rmSync(full, { force: true }); } catch { /* ignore */ }
    }
    return killed;
  }
}
