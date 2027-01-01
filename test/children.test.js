// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// ChildProcessTransport and Child on their own, driven by small scripted children: the paths the
// end-to-end suites do not reach (broken pipes, oversized output, pagination, requests the
// patchbay's client must refuse).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AUTH_MARKER, Child, ChildProcessTransport, isMcpRemote, MAX_TOOLS, MAX_TOOLS_BYTES, MAX_TOOLS_DEPTH } from '../src/children.js';
import { validateConfig } from '../src/config.js';
import { createLogger } from '../src/log.js';
import { POSIX_ONLY, ROOT, tmpdir } from './helpers.js';

const SCRIPTED = path.join(ROOT, 'test', 'fixtures', 'scripted-server.mjs');
const OAUTH = { configDir: '', authTimeoutSeconds: 30 };

/** A transport running `node -e <code>`. */
function nodeTransport(code, extra = {}) {
  return new ChildProcessTransport({ command: process.execPath, args: ['-e', code], env: { ...process.env }, secrets: [], ...extra });
}

/** Resolves once `check()` is true, polling every 20 ms; rejects after `ms`. */
async function until(check, ms = 10000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A validated stdio entry running the scripted server with `env`. */
function scriptedEntry(env, extra = {}) {
  return validateConfig({ version: 1, servers: { scripted: { policy: 'allow', command: process.execPath, args: [SCRIPTED], env, ...extra } } }).servers.scripted;
}

/** A Child with a debug logger whose lines are collected in `lines`. */
function childOf(entry, o = {}) {
  const lines = [];
  const log = createLogger({ debug: true, write: (s) => lines.push(s) });
  const child = new Child({ entry, oauth: { ...OAUTH, configDir: path.join(tmpdir(), 'oauth') }, clientCapabilities: {}, log, ...o });
  return { child, lines };
}

test('isMcpRemote: an entry with no command, and a runner with no args, are not mcp-remote', () => {
  assert.equal(isMcpRemote({ kind: 'stdio' }), false);
  assert.equal(isMcpRemote({ kind: 'stdio', command: 'npx' }), false);
  assert.equal(isMcpRemote({ kind: 'stdio', command: 'npx', args: ['-y', 'mcp-remote@0.15.2'] }), true);
});

test('a command spawn refuses outright (a NUL byte) rejects start', async () => {
  const t = new ChildProcessTransport({ command: 'no\0such', args: [], env: { ...process.env }, secrets: [] });
  await assert.rejects(t.start(), (e) => /** @type {any} */ (e).code === 'ERR_INVALID_ARG_VALUE');
});

test('a transport that never started: send rejects, killNow is 0, and close still reports closed', async () => {
  const t = nodeTransport('');
  let closed = 0;
  t.onclose = () => { closed++; };
  await assert.rejects(t.send({ jsonrpc: '2.0', method: 'ping', id: 1 }), /child is not running/);
  assert.equal(t.killNow(), 0);
  await t.close();
  assert.equal(closed, 1);
});

test('a child that closes its stdin: writes fail with EPIPE, reported once through onerror, never thrown', { skip: POSIX_ONLY }, async () => {
  // Closing fd 0 itself, not process.stdin, leaves the pipe with no reader.
  const t = nodeTransport('require("fs").closeSync(0); process.stderr.write("closed\\n"); setInterval(() => {}, 1e5)');
  const errors = [];
  t.onerror = (e) => errors.push(e.message);
  await t.start();
  try {
    await until(() => t.stderr.lines(5).includes('closed'));
    await assert.rejects(t.send({ jsonrpc: '2.0', method: 'ping', id: 1 }), (e) => /** @type {any} */ (e).code === 'EPIPE');
    await until(() => errors.length > 0);
    assert.deepEqual(errors, ['stdin: EPIPE']);
    // The child stays alive. The wait for its exit is over, so the next write fails at once.
    const next = t.send({ jsonrpc: '2.0', method: 'ping', id: 2 }).catch((e) => e.message);
    assert.equal(await Promise.race([next, new Promise((r) => setTimeout(r, 500, 'it waited again'))]), 'child is not running');
  } finally {
    await t.close();
  }
});

test('a write that fails because the child is ending is reported once its exit and its last stderr line are there', { skip: POSIX_ONLY }, async () => {
  // It ends only when the test says so, after the write has failed.
  const t = nodeTransport('require("fs").closeSync(0); process.on("SIGUSR2", () => { process.stderr.write("bye\\n"); process.exit(3); }); process.stderr.write("closed\\n"); setInterval(() => {}, 1e5)');
  const errors = [];
  t.onerror = (e) => errors.push(e.message);
  await t.start();
  try {
    await until(() => t.stderr.lines(5).includes('closed'));
    /** What was known when a write was reported as failed. */
    const failed = () => t.send({ jsonrpc: '2.0', method: 'ping', id: 1 }).then(() => assert.fail('it should fail'), (e) => [e.message, t.exitInfo?.code, t.stderr.lines(1)[0]]);
    const first = failed();
    await until(() => errors.length > 0);
    assert.equal(t.exited, false, 'the write fails first, the exit comes later');
    const second = failed(); // the pipe is known to be closed now
    process.kill(/** @type {number} */ (t.pid), 'SIGUSR2');
    assert.deepEqual(await first, ['write EPIPE', 3, 'bye']);
    assert.deepEqual(await second, ['child is not running', 3, 'bye']);
  } finally {
    await t.close();
  }
});

test('stdout: blank lines are skipped, and a line over the limit is discarded, with or without its newline', async () => {
  const code = [
    'const w = (s) => new Promise((r) => process.stdout.write(s, () => setTimeout(r, 150)));',
    // Two unterminated writes: even if the first shares a read with the line before it, the
    // second arrives on its own and finds the buffer over the limit with no newline.
    '(async () => { await w("\\n\\n"); await w("y".repeat(300) + "\\n"); await w("x".repeat(300)); await w("x".repeat(300)); })();',
  ].join('\n');
  const t = nodeTransport(code, { maxLine: 100 });
  await t.start();
  await until(() => t.closed);
  const noise = t.noise.lines(5);
  assert.deepEqual(noise, ['[discarded a line of 300 bytes]', '[discarded a line of more than 100 bytes]'], 'the blank lines left nothing');
});

test('stdout: an answer of exactly the limit is read, also when its line ending comes in two pieces', async () => {
  const answer = { jsonrpc: '2.0', id: 1, result: { text: 'ok' } };
  const line = JSON.stringify(answer);
  const t = nodeTransport('process.stdin.resume()', { maxLine: line.length });
  const seen = [];
  t.onmessage = (m) => seen.push(m.error ? 'refused' : m);
  await t.start();
  try {
    const stdout = /** @type {any} */ (t.proc).stdout;
    for (const pieces of [[`${line}\r`, '\n'], [line, '\r', '\n'], [`${line}\r\n`], [`${line}\n`]]) {
      for (const piece of pieces) stdout.emit('data', piece);
      assert.deepEqual(seen.splice(0), [answer], JSON.stringify(pieces));
    }
    // One character more is too long, whether it is a letter or a carriage return that ends nothing.
    for (const pieces of [[`${line} \r`, '\n'], [`${line}\r`, ' \n']]) {
      for (const piece of pieces) stdout.emit('data', piece);
      assert.deepEqual(seen.splice(0), ['refused'], JSON.stringify(pieces));
    }
  } finally {
    await t.close();
  }
});

test('stdout: the limit counts bytes, and an answer just over it is refused when it arrives in one piece too', async () => {
  // 60 characters of two bytes each: under the limit in characters, over it in bytes.
  const code = `process.stdout.write(${JSON.stringify([
    `{"jsonrpc":"2.0","id":1,"result":{"text":"${'é'.repeat(60)}"}}`,
    `{"jsonrpc":"2.0","id":2,"result":{"text":"${'e'.repeat(60)}"}}`,
    '',
  ].join('\n'))})`;
  const t = nodeTransport(code, { maxLine: 120 });
  const seen = [];
  t.onmessage = (m) => seen.push(m.error?.message ?? m.id);
  await t.start();
  await until(() => t.closed);
  assert.deepEqual(seen, ['the server sent an answer longer than 120 bytes, which was discarded', 2]);
});

test('stdout: an answer over the limit becomes an error for its request, wherever its id is', async () => {
  const big = 'x'.repeat(300);
  const inner = '\\"id\\":77}';
  const lines = [
    // The TypeScript SDK's order, other servers' order, an error, and the id before jsonrpc.
    `{"result":{"text":"${big}"},"jsonrpc":"2.0","id":1}`,
    `{"jsonrpc":"2.0","id":2,"result":{"text":"${big}"}}`,
    `{ "error" : {"code":-1,"message":"${big}"}, "id" : 3, "jsonrpc" : "2.0" }\r`,
    // Ids sent back as strings, which the SDK takes as numbers.
    `{"jsonrpc":"2.0","id":"7","result":{"text":"${big}"}}`,
    `{"result":{"text":"${big}"},"jsonrpc":"2.0","id":"8"}`,
    // An id inside the result or inside a text is not the answer's own.
    `{"jsonrpc":"2.0","result":{"text":"${big}","id":77}}`,
    `{"jsonrpc":"2.0","result":"${big}${inner}"}`,
    // Not answers: a request of the server's own, a notification, and plain output.
    `{"method":"m","params":{"text":"${big}"},"jsonrpc":"2.0","id":4}`,
    `{"jsonrpc":"2.0","id":5,"method":"m","params":{"text":"${big}"}}`,
    `{"jsonrpc":"2.0","method":"m","params":{"text":"${big}"}}`,
    `${big},"id":6}`,
    // The line after a discarded one is read as usual.
    '{"jsonrpc":"2.0","id":9,"result":{}}',
  ];
  // Each line in pieces, the newline together with the start of the next line.
  const code = [
    'const w = (s) => new Promise((r) => process.stdout.write(s, () => setTimeout(r, 30)));',
    `const all = ${JSON.stringify(lines)}.join("\\n") + "\\n";`,
    '(async () => { for (let i = 0; i < all.length; i += 90) await w(all.slice(i, i + 90)); })();',
  ].join('\n');
  const t = nodeTransport(code, { maxLine: 100 });
  const seen = [];
  t.onmessage = (m) => seen.push(m);
  await t.start();
  await until(() => t.closed);
  const error = { code: -32603, message: 'the server sent an answer longer than 100 bytes, which was discarded' };
  assert.deepEqual(seen, [
    ...[1, 2, 3, 7, 8].map((id) => ({ jsonrpc: '2.0', id, error })),
    { jsonrpc: '2.0', id: 9, result: {} },
  ]);
  assert.equal(t.noise.lines(20).length, 11, 'one note for each discarded line, and nothing of what followed it');
});

test('a message handler that throws is reported through onerror and the transport goes on', async () => {
  const t = nodeTransport('process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/one" }) + "\\n" + JSON.stringify({ jsonrpc: "2.0", method: "notifications/two" }) + "\\n")');
  const seen = [];
  const errors = [];
  t.onmessage = (m) => {
    seen.push(m.method);
    if (m.method === 'notifications/one') throw new Error('handler failed');
  };
  t.onerror = (e) => errors.push(e.message);
  await t.start();
  await until(() => t.closed);
  assert.deepEqual(seen, ['notifications/one', 'notifications/two']);
  assert.deepEqual(errors, ['handler failed']);
});

test('stderr past 1 MiB without a newline keeps only its last 4 KiB; with a newline in it, the line is whole', async () => {
  const MiB = 1024 * 1024;
  const code = [
    'const w = (s) => new Promise((r) => process.stderr.write(s, () => setTimeout(r, 100)));',
    `(async () => { await w("a".repeat(${MiB - 10})); await w("b".repeat(20) + "\\n"); await w("c".repeat(${MiB + 10})); await w("\\n"); })();`,
  ].join('\n');
  const raws = [];
  const t = nodeTransport(code, { onStderrLine: (raw) => raws.push(raw.length) });
  await t.start();
  await until(() => t.closed);
  assert.equal(raws.length, 2);
  assert.equal(raws[0], MiB + 10, 'a buffer over 1 MiB that holds a newline is not cut');
  assert.ok(raws[1] <= 4096 + 64 * 1024, `the second line was cut to its tail (${raws[1]} characters)`);
});

test('a Child that never started has no pid, no noise, nothing to kill, and declares no capabilities', async () => {
  const entry = scriptedEntry({});
  const child = new Child({ entry, oauth: OAUTH, log: createLogger({ write: () => {} }) });
  assert.equal(child.pid, 0);
  assert.deepEqual(child.noiseTail(), []);
  assert.deepEqual(child.stderrTail(), []);
  assert.equal(child.killNow(), 0);
  assert.deepEqual(child.childCapabilities(), {});
  await child.close();
});

test('a Child given no client capabilities starts declaring none to its child', async (t) => {
  const child = new Child({ entry: scriptedEntry({ SCRIPTED_PAGES: 'a' }), oauth: OAUTH, log: createLogger({ write: () => {} }) });
  t.after(() => child.close());
  await child.start(10000);
  assert.deepEqual((await child.listTools(10000)).map((x) => x.name), ['a']);
  assert.deepEqual(child.childCapabilities(), {});
});

test('a configured cwd that does not exist is refused before spawning', async () => {
  const dir = tmpdir();
  const { child } = childOf(scriptedEntry({}, { cwd: path.join(dir, 'gone') }));
  await assert.rejects(child.start(5000), /the configured cwd does not exist or is not a directory/);
  const file = path.join(dir, 'file');
  fs.writeFileSync(file, '');
  const { child: second } = childOf(scriptedEntry({}, { cwd: file }));
  await assert.rejects(second.start(5000), /the configured cwd does not exist or is not a directory/);
});

test('stdout: a very long line is read in one pass, whatever the number of pieces', async () => {
  const MiB = 1024 * 1024;
  const code = `process.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"text":"' + 'x'.repeat(${48 * MiB}) + '"}}\\n{"jsonrpc":"2.0","id":2,"result":{}}\\n')`;
  const t = nodeTransport(code, { maxLine: 64 * MiB });
  const seen = [];
  t.onmessage = (m) => seen.push([m.id, m.result.text?.length]);
  await t.start();
  const began = Date.now();
  await until(() => seen.length === 2, 60000);
  // It took about 10 s when every piece searched the whole line again, and takes well under 1 s.
  assert.ok(Date.now() - began < 5000, `took ${Date.now() - began} ms`);
  assert.deepEqual(seen, [[1, 48 * MiB], [2, undefined]]);
});

test('stderrReason is the last line that names an error, else the last line', async () => {
  const reason = async (...lines) => {
    const { child } = childOf(scriptedEntry({}));
    child.transport = /** @type {any} */ ({ stderr: { lines: () => lines } });
    return child.stderrReason();
  };
  assert.equal(await reason('/path/to/x.js:1', 'throw new Error("no key")', '^', '', 'Error: no key', '    at x.js:1:7', '', 'Node.js v24.24.0'), 'Error: no key');
  assert.equal(await reason('TypeError [ERR_X]: first', 'node:fs.Error: second', 'bye'), 'TypeError [ERR_X]: first');
  assert.equal(await reason('Traceback (most recent call last):', '  File "x.py", line 1', 'json.decoder.JSONDecodeError: Expecting value'), 'json.decoder.JSONDecodeError: Expecting value');
  assert.equal(await reason('starting', 'cannot open the port'), 'cannot open the port');
  assert.equal(await reason(), undefined);
});

test('listTools follows nextCursor across pages and stops on a cursor that repeats', async (t) => {
  const { child } = childOf(scriptedEntry({ SCRIPTED_PAGES: 'a,b|c|d' }));
  t.after(() => child.close());
  await child.start(10000);
  assert.deepEqual((await child.listTools(10000)).map((x) => x.name), ['a', 'b', 'c', 'd']);

  const { child: looping } = childOf(scriptedEntry({ SCRIPTED_PAGES: 'a|b|c', SCRIPTED_SAME_CURSOR: '1' }));
  t.after(() => looping.close());
  await looping.start(10000);
  assert.deepEqual((await looping.listTools(10000)).map((x) => x.name), ['a', 'b']);
});

test('listTools ends a list that comes back to a page it had, and warns once', async () => {
  const cases = {
    'the last page again': [{ 'a': 'p1', 'b': 'p1' }, ['a', 'b']],
    'a cycle of two': [{ 'a': 'p1', 'b': 'p2', 'c': 'p1' }, ['a', 'b', 'c']],
  };
  for (const [what, [pages, want]] of Object.entries(cases)) {
    const { child, lines } = childOf(scriptedEntry({}));
    let asked = 0;
    const names = Object.keys(pages);
    child.client = /** @type {any} */ ({ request: async () => {
      const name = names[asked++ % names.length];
      return { tools: [{ name }], nextCursor: pages[name] };
    } });
    for (let i = 0; i < 2; i++) assert.deepEqual((await child.listTools(10000)).map((x) => x.name), want, what);
    assert.equal(asked, 2 * names.length, `${what}: each page once per list`);
    const warnings = lines.filter((l) => l.includes(' warn: '));
    assert.equal(warnings.length, 1, what);
    assert.match(warnings[0], new RegExp(`warn: scripted: its tool list names a page it already gave .* with ${want.length} tools`));
  }
});

test('listTools: the time limit also holds on the last page, and on one that names an earlier page', async (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  for (const last of [{}, { nextCursor: 'again' }]) {
    for (const [took, ok] of [[29, true], [30, false]]) {
      const { child } = childOf(scriptedEntry({}));
      let asked = 0;
      child.client = /** @type {any} */ ({ request: async () => { now += took; return { tools: [], ...(asked++ ? last : { nextCursor: 'again' }) }; } });
      if (ok) assert.deepEqual(await child.listTools(60), []);
      else await assert.rejects(child.listTools(60), { message: "the server's tool list did not end within 0.06 s" });
      assert.equal(asked, 2);
    }
  }
});

test('listTools refuses a list that does not end, or is far too long', async () => {
  /** A child whose tools/list answers come from `page`, by page number. @param {(n: number) => any} page */
  const answering = (page) => {
    const { child } = childOf(scriptedEntry({}));
    let asked = 0;
    child.client = /** @type {any} */ ({ request: async () => { await new Promise((r) => setTimeout(r, 1)); return page(asked++); } });
    return { list: (ms) => child.listTools(ms), asked: () => asked };
  };
  const tools = (n) => Array.from({ length: n }, (_, i) => ({ name: `t${i}`, inputSchema: { type: 'object' } }));

  const endless = answering((n) => ({ tools: [], nextCursor: `page-${n}` }));
  await assert.rejects(endless.list(100), { message: "the server's tool list did not end within 0.1 s" });

  const many = answering((n) => ({ tools: tools(MAX_TOOLS / 5), nextCursor: `page-${n}` }));
  await assert.rejects(many.list(20000), { message: 'the server lists more than 5000 tools' });
  assert.equal(many.asked(), 6);
  assert.equal((await answering((n) => ({ tools: tools(MAX_TOOLS / 5), ...(n < 4 ? { nextCursor: `page-${n}` } : {}) })).list(20000)).length, MAX_TOOLS);

  const big = answering((n) => ({ tools: [{ name: 'a', description: 'x'.repeat(MAX_TOOLS_BYTES / 2) }], nextCursor: `page-${n}` }));
  await assert.rejects(big.list(20000), { message: "the server's tool list is longer than 8388608 bytes" });
  assert.equal(big.asked(), 2);

  // The client counts bytes: half as many characters of three bytes each are too much for it.
  const wide = answering((n) => ({ tools: [{ name: 'a', description: '\u65e5'.repeat(MAX_TOOLS_BYTES / 4) }], nextCursor: `page-${n}` }));
  await assert.rejects(wide.list(20000), { message: "the server's tool list is longer than 8388608 bytes" });
  assert.equal(wide.asked(), 2);

  // The page, its tools and the tool are three levels.
  const nested = (levels) => answering(() => ({ tools: [{ name: 'a', x: JSON.parse('['.repeat(levels) + ']'.repeat(levels)) }] }));
  assert.equal((await nested(MAX_TOOLS_DEPTH - 3).list(20000)).length, 1);
  for (const levels of [MAX_TOOLS_DEPTH - 2, 7000]) {
    await assert.rejects(nested(levels).list(20000), { message: "the server's tool list is nested more than 128 levels deep" });
  }
});

test('listTools: a page that never comes is a list that did not end, and another error stays as it is', async (t) => {
  const { child } = childOf(scriptedEntry({ SCRIPTED_PAGES: 'a', SCRIPTED_LIST_DELAY_MS: '5000' }));
  t.after(() => child.close());
  await child.start(10000);
  await assert.rejects(child.listTools(200), { message: "the server's tool list did not end within 0.2 s" });

  const { child: failing } = childOf(scriptedEntry({ SCRIPTED_PAGES: 'a', SCRIPTED_LIST_FAIL: '1' }));
  t.after(() => failing.close());
  await failing.start(10000);
  await failing.listTools(10000);
  await assert.rejects(failing.listTools(10000), /scripted: cannot list/);
});

test('requests the patchbay\'s client did not declare, or does not know, are refused as method not found', async (t) => {
  const { child } = childOf(scriptedEntry({ SCRIPTED_REQUESTS: 'elicitation/create,custom/thing' }));
  t.after(() => child.close());
  await child.start(10000);
  await until(() => child.stderrTail(10).filter((l) => l.startsWith('answer ')).length === 2);
  const answers = Object.fromEntries(child.stderrTail(10).filter((l) => l.startsWith('answer ')).map((l) => {
    const [, method, json] = /^answer (\S+) (.*)$/.exec(l) ?? [];
    return [method, JSON.parse(json)];
  }));
  assert.equal(answers['elicitation/create'].code, -32601);
  assert.match(answers['elicitation/create'].message, /elicitation\/create is not available: the patchbay's client did not declare the elicitation capability/);
  assert.equal(answers['custom/thing'].code, -32601);
  assert.match(answers['custom/thing'].message, /Method not found: custom\/thing/);
});

test('a protocol error from the child is logged at debug level, with the server name', async (t) => {
  const { child, lines } = childOf(scriptedEntry({ SCRIPTED_STRAY: '1' }));
  t.after(() => child.close());
  await child.start(10000);
  await until(() => lines.some((l) => l.includes('client error')));
  assert.ok(lines.some((l) => l.startsWith('[mcp-patchbay] debug: [scripted] client error: ')), lines.join(''));
});

test('rootsListChanged notifies a running child, and only logs when the child is gone', async () => {
  const { child, lines } = childOf(scriptedEntry({}), { clientCapabilities: { roots: {} }, handlers: { roots: async () => ({ roots: [] }) } });
  await child.start(10000);
  await child.rootsListChanged();
  assert.ok(!lines.some((l) => l.includes('roots list_changed not sent')));
  await child.close();
  await child.rootsListChanged();
  assert.ok(lines.some((l) => /debug: \[scripted\] roots list_changed not sent: /.test(l)), lines.join(''));
});

test('a sign-in line without its URL waits up to three non-blank lines for it', async () => {
  const dir = tmpdir();
  const remote = path.join(dir, 'remote.mjs');
  fs.writeFileSync(remote, [
    `console.error(${JSON.stringify(AUTH_MARKER)});`,
    'console.error("");',
    'console.error("noise before the url");',
    'console.error("https://auth.example.com/authorize?state=one");',
    `console.error(${JSON.stringify(AUTH_MARKER)});`,
    'console.error("a"); console.error("b"); console.error("c");',
    'console.error("https://auth.example.com/authorize?state=too-late");',
  ].join('\n'));
  const entry = validateConfig({ version: 1, servers: { remote: { policy: 'allow', url: 'https://mcp.example.com/mcp' } } }).servers.remote;
  const { child } = childOf(entry, { env: { ...process.env, MCP_PATCHBAY_MCP_REMOTE_BIN: remote } });
  const urls = [];
  child.on('auth-url', (u) => urls.push(u));
  await assert.rejects(child.start(10000));
  await child.close();
  assert.deepEqual(urls, ['https://auth.example.com/authorize?state=one']);
});
