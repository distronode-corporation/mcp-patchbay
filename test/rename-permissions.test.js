// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CLI, IS_WINDOWS, tmpdir, writeConfig } from './helpers.js';
import { computeAdditions, runRenamePermissions } from '../src/rename-permissions.js';

const settings = {
  model: 'example',
  permissions: {
    allow: [
      'Bash(npm test)',
      'mcp__example-files__read_file',
      'mcp__example-remote',
      'mcp__example-files__*',
      'mcp__claude-in-chrome__navigate',
      'mcp__plugin_example_tool__x',
      'mcp__claude_ai_Example__search',
      'mcp__example-files__write_file(path:/tmp)',
      'mcp__patchbay__example-files__read_file',
      'mcp__under_score__do',
    ],
    ask: ['mcp__example-remote__create_item'],
    deny: ['mcp__example-remote__delete_item'],
  },
};

test('computeAdditions maps tool and server rules and skips what cannot be proxied', () => {
  const { additions, skipped } = computeAdditions(JSON.parse(JSON.stringify(settings)));
  // read_file already has its patchbay twin in the list, so it adds nothing.
  assert.deepEqual(additions.allow, [
    'mcp__patchbay__example-remote__*',
    'mcp__patchbay__example-files__*',
    'mcp__patchbay__under_score__do',
  ]);
  assert.deepEqual(additions.ask, ['mcp__patchbay__example-remote__create_item']);
  assert.deepEqual(additions.deny, ['mcp__patchbay__example-remote__delete_item']);
  const skippedRules = skipped.map((s) => s.rule);
  for (const r of ['mcp__claude-in-chrome__navigate', 'mcp__plugin_example_tool__x', 'mcp__claude_ai_Example__search', 'mcp__example-files__write_file(path:/tmp)']) {
    assert.ok(skippedRules.includes(r), r);
  }
});

test('existing patchbay rules are not duplicated; read_file and wildcard rules map once', () => {
  const s = { permissions: { allow: ['mcp__example-files__read_file', 'mcp__example-files__*'] } };
  const { additions } = computeAdditions(s);
  assert.deepEqual(additions.allow, ['mcp__patchbay__example-files__read_file', 'mcp__patchbay__example-files__*']);
});

test('--config maps server names to their prefix alias', () => {
  const s = { permissions: { allow: ['mcp__example-files__read_file'] } };
  const { additions } = computeAdditions(s, { segmentFor: (name) => (name === 'example-files' ? 'files' : name) });
  assert.deepEqual(additions.allow, ['mcp__patchbay__files__read_file']);
});

// No config at the default location, so these runs never depend on the developer's own config.
const noConfig = () => {
  const home = tmpdir();
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.MCP_PATCHBAY_CONFIG;
  return env;
};

test('CLI dry run prints a diff and changes nothing; --write backs up then writes', () => {
  const env = noConfig();
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  const original = JSON.stringify(settings, null, 2) + '\n';
  fs.writeFileSync(file, original, { mode: 0o644 });

  const dry = spawnSync(process.execPath, [CLI, 'rename-permissions', file], { encoding: 'utf8', env });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^\+ permissions\.ask: mcp__patchbay__example-remote__create_item$/m);
  assert.match(dry.stdout, /^\+ permissions\.allow: mcp__patchbay__example-remote__\*$/m);
  assert.match(dry.stdout, /dry run/i);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.readdirSync(dir).length, 1);

  const wr = spawnSync(process.execPath, [CLI, 'rename-permissions', file, '--write'], { encoding: 'utf8', env });
  assert.equal(wr.status, 0, wr.stderr);
  const backups = fs.readdirSync(dir).filter((f) => f.startsWith('settings.json.bak-'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), original);
  const updated = JSON.parse(fs.readFileSync(file, 'utf8'));
  // every existing rule kept, in order, followed by the additions
  assert.deepEqual(updated.permissions.allow.slice(0, settings.permissions.allow.length), settings.permissions.allow);
  assert.ok(updated.permissions.allow.includes('mcp__patchbay__example-remote__*'));
  assert.deepEqual(updated.permissions.deny, ['mcp__example-remote__delete_item', 'mcp__patchbay__example-remote__delete_item']);
  assert.equal(updated.model, 'example');
  if (!IS_WINDOWS) assert.equal(fs.statSync(file).mode & 0o777, 0o644);

  // idempotent: a second run adds nothing
  const again = spawnSync(process.execPath, [CLI, 'rename-permissions', file], { encoding: 'utf8', env });
  assert.match(again.stdout, /nothing to add/i);
});

test('CLI --config uses prefixes', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ permissions: { allow: ['mcp__example-files__read_file'] } }));
  const cfg = writeConfig(dir, { version: 1, servers: { 'example-files': { command: 'x', prefix: 'files' } } });
  const r = spawnSync(process.execPath, [CLI, 'rename-permissions', file, '--config', cfg], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /mcp__patchbay__files__read_file/);
});

test('CLI without --config loads the default config and applies its prefixes', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ permissions: { deny: ['mcp__github__delete_repo'] } }));
  const cfg = writeConfig(dir, { version: 1, servers: { github: { command: 'x', prefix: 'gh' } } });
  const viaEnv = spawnSync(process.execPath, [CLI, 'rename-permissions', file], { encoding: 'utf8', env: { ...noConfig(), MCP_PATCHBAY_CONFIG: cfg } });
  assert.equal(viaEnv.status, 0, viaEnv.stderr);
  assert.match(viaEnv.stdout, /^\+ permissions\.deny: mcp__patchbay__gh__delete_repo$/m);
  assert.ok(!viaEnv.stdout.includes('mcp__patchbay__github__'));
  assert.equal(viaEnv.stderr, '', 'no warning when the config was found');

  const home = tmpdir();
  fs.mkdirSync(path.join(home, '.config', 'mcp-patchbay'), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(home, '.config', 'mcp-patchbay'), 0o700); // independent of the umask
  writeConfig(path.join(home, '.config', 'mcp-patchbay'), { version: 1, servers: { github: { command: 'x', prefix: 'gh' } } });
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.MCP_PATCHBAY_CONFIG;
  const viaHome = spawnSync(process.execPath, [CLI, 'rename-permissions', file], { encoding: 'utf8', env });
  assert.equal(viaHome.status, 0, viaHome.stderr);
  assert.match(viaHome.stdout, /mcp__patchbay__gh__delete_repo/);
});

test('CLI without --config and without a config file warns that prefixes are unknown', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ permissions: { deny: ['mcp__github__delete_repo'] } }));
  const r = spawnSync(process.execPath, [CLI, 'rename-permissions', file], { encoding: 'utf8', env: noConfig() });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /mcp__patchbay__github__delete_repo/);
  assert.match(r.stderr, /warning/i);
  assert.match(r.stderr, /prefix/);
  assert.match(r.stderr, /as-is|as they are/);
});

test('a JSON syntax error in settings.json does not echo its contents', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{"env": {"API_TOKEN": sk_live_SECRETSECRET}, "permissions": {}}');
  const r = spawnSync(process.execPath, [CLI, 'rename-permissions', file], { encoding: 'utf8', env: noConfig() });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not valid JSON.*line 1, column 23/);
  assert.ok(!r.stderr.includes('SECRET') && !r.stderr.includes('sk_live') && !r.stderr.includes('TOKEN'), r.stderr);
});

test('computeAdditions: no settings, a twin over the length limit, and a twin that would match enable_confirm', () => {
  for (const empty of [null, {}, { permissions: null }]) {
    assert.deepEqual(computeAdditions(empty), { additions: { allow: [], ask: [], deny: [] }, skipped: [] });
  }
  const long = `mcp__example-files__${'x'.repeat(128)}`;
  assert.deepEqual(computeAdditions({ permissions: { deny: [long] } }).skipped, [
    { list: 'deny', rule: long, reason: 'the patchbay name would exceed 128 characters' },
  ]);
  // No configured segment can do this (they never hold "(" or "*"); a caller's segmentFor can,
  // and the guard keeps such a twin from ever approving enable_confirm.
  for (const segment of ['enable_confirm(', 'enable_*(']) {
    const r = computeAdditions({ permissions: { allow: ['mcp__example-files'] } }, { segmentFor: () => segment });
    assert.deepEqual(r.additions.allow, [], segment);
    assert.deepEqual(r.skipped, [{ list: 'allow', rule: 'mcp__example-files', reason: 'its patchbay twin would match enable_confirm' }], segment);
  }
});

test('CLI usage errors exit 64: an unknown flag, a second settings file, no settings file', () => {
  for (const args of [['settings.json', '--bogus'], ['a.json', 'b.json'], [], ['--write']]) {
    const r = spawnSync(process.execPath, [CLI, 'rename-permissions', ...args], { encoding: 'utf8', env: noConfig() });
    assert.equal(r.status, 64, args.join(' '));
  }
  const unknown = spawnSync(process.execPath, [CLI, 'rename-permissions', 'a.json', 'b.json'], { encoding: 'utf8', env: noConfig() });
  assert.match(unknown.stderr, /^rename-permissions: unknown argument b\.json$/m);
  const none = spawnSync(process.execPath, [CLI, 'rename-permissions'], { encoding: 'utf8', env: noConfig() });
  assert.match(none.stderr, /^Usage: mcp-patchbay rename-permissions /);
});

test('CLI rejects --config without a path before reading or writing files', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  const original = '{}\n';
  fs.writeFileSync(file, original);
  const cfg = writeConfig(dir, { version: 2, servers: {} });
  const env = { ...noConfig(), MCP_PATCHBAY_CONFIG: cfg };

  for (const args of [[], ['--write'], ['']]) {
    const r = spawnSync(process.execPath, [CLI, 'rename-permissions', file, '--config', ...args], { encoding: 'utf8', env });
    assert.equal(r.status, 64, r.stderr);
    assert.equal(r.stderr, 'rename-permissions: --config needs a value\n');
    assert.equal(r.stdout, '');
  }

  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(cfg), path.basename(file)].sort());
});

test('CLI: an invalid config exits 78, and only the default one gets the --config hint', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{}');
  const cfg = writeConfig(dir, { version: 2, servers: {} });
  const explicit = spawnSync(process.execPath, [CLI, 'rename-permissions', file, '--config', cfg], { encoding: 'utf8', env: noConfig() });
  assert.equal(explicit.status, 78);
  assert.match(explicit.stderr, /version must be 1\n$/);
  const viaEnv = spawnSync(process.execPath, [CLI, 'rename-permissions', file], { encoding: 'utf8', env: { ...noConfig(), MCP_PATCHBAY_CONFIG: cfg } });
  assert.equal(viaEnv.status, 78);
  assert.match(viaEnv.stderr, /version must be 1 \(pass --config <servers\.json> to use another file\)\n$/);
});

test('CLI: a settings file that cannot be read exits 1 with its error code', () => {
  const dir = tmpdir();
  const missing = path.join(dir, 'missing.json');
  const r = spawnSync(process.execPath, [CLI, 'rename-permissions', missing], { encoding: 'utf8', env: noConfig() });
  assert.equal(r.status, 1);
  assert.equal(r.stderr.split('\n').filter((l) => l.startsWith('rename-permissions: cannot read'))[0], `rename-permissions: cannot read ${missing}: ENOENT`);
});

test('CLI --write keeps a compact file compact, without a trailing newline it did not have, and maps unknown servers as-is', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{"permissions":{"allow":["mcp__example-other__read"],"deny":[]}}');
  const cfg = writeConfig(dir, { version: 1, servers: { 'example-files': { command: 'x', prefix: 'files' } } });
  const r = spawnSync(process.execPath, [CLI, 'rename-permissions', file, '--write', '--config', cfg], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), [
    '{',
    '  "permissions": {',
    '    "allow": [',
    '      "mcp__example-other__read",',
    '      "mcp__patchbay__example-other__read"',
    '    ],',
    '    "deny": []',
    '  }',
    '}',
  ].join('\n'));
});

test('CLI --write refuses settings in a shared directory before backup or replacement', { skip: IS_WINDOWS && 'POSIX permissions' }, (t) => {
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  const original = '{"permissions":{"allow":["mcp__example__read"]}}\n';
  fs.writeFileSync(file, original, { mode: 0o600 });
  fs.chmodSync(dir, 0o777);
  t.after(() => fs.chmodSync(dir, 0o700));

  const r = spawnSync(process.execPath, [CLI, 'rename-permissions', file, '--write'], { encoding: 'utf8', env: noConfig() });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /group- or world-writable/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
});

test('a byte order mark at the start of the settings is read over, and kept', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '\uFEFF{"permissions":{"allow":["mcp__example__read"]}}', { mode: 0o600 });
  const r = spawnSync(process.execPath, [CLI, 'rename-permissions', file, '--write'], { encoding: 'utf8', env: noConfig() });
  assert.equal(r.status, 0, r.stderr);
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text[0], '\uFEFF');
  assert.deepEqual(JSON.parse(text.slice(1)).permissions.allow, ['mcp__example__read', 'mcp__patchbay__example__read']);
});

test('--write leaves settings alone that an editor saved after they were read', async (t) => {
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{"permissions":{"allow":["mcp__example__read"]}}\n', { mode: 0o600 });
  const config = writeConfig(dir, { version: 1, servers: {} });
  const edited = '{"permissions":{"allow":["mcp__example__read","Bash(ls)"]}}\n';
  const err = [];
  t.mock.method(process.stderr, 'write', (s) => { err.push(s); return true; });
  // The backup is the first thing written after the settings were read: the editor saves just before it.
  const open = fs.openSync;
  const mocked = t.mock.method(fs, 'openSync', (p, ...rest) => {
    if (String(p).includes('.bak-')) fs.writeFileSync(file, edited);
    return open(p, ...rest);
  });
  assert.equal(await runRenamePermissions([file, '--write', '--config', config]), 1);
  mocked.mock.restore();
  assert.match(err.join(''), /^rename-permissions: refusing to write .*settings\.json: it changed in the meantime\n$/);
  assert.equal(fs.readFileSync(file, 'utf8'), edited);
});

test('--write reports a backup that cannot be made in one line, and leaves the file as it was', async (t) => {
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  const original = '{"permissions":{"allow":["mcp__example__read"]}}\n';
  fs.writeFileSync(file, original, { mode: 0o600 });
  const config = writeConfig(dir, { version: 1, servers: {} });
  const err = [];
  t.mock.method(process.stderr, 'write', (s) => { err.push(s); return true; });
  const full = t.mock.method(fs, 'fsyncSync', () => { throw new Error('ENOSPC: no space left on device'); });
  assert.equal(await runRenamePermissions([file, '--write', '--config', config]), 1);
  full.mock.restore();
  assert.deepEqual(err, ['rename-permissions: ENOSPC: no space left on device\n']);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['servers.json', 'settings.json']);
});

test('a config that fails to load for a reason other than its content is not reported as a config error', async (t) => {
  const dir = tmpdir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{}');
  const cfg = writeConfig(dir, { version: 1, servers: {} });
  const eio = Object.assign(new Error('EIO: i/o error, fstat'), { code: 'EIO' });
  const fstat = mock.method(fs, 'fstatSync', () => { throw eio; });
  t.after(() => fstat.mock.restore());
  await assert.rejects(runRenamePermissions([file, '--config', cfg]), (e) => e === eio);
});
