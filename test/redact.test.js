// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyRules, redact, RingBuffer, secretsFor } from '../src/redact.js';

test('URL query strings and userinfo are redacted', () => {
  assert.equal(redact('see https://mcp.example.com/mcp?token=abc&x=1 now'), 'see https://mcp.example.com/mcp?[redacted] now');
  assert.equal(redact('https://user:pw@mcp.example.com/a'), 'https://[redacted]@mcp.example.com/a');
  assert.equal(redact('"https://a.example.com/cb?code=1#frag"'), '"https://a.example.com/cb?[redacted]#frag"');
  assert.equal(redact('https://mcp.example.com/mcp'), 'https://mcp.example.com/mcp');
});

test('token shapes are redacted', () => {
  const cases = {
    'Authorization: Bearer abc.def-ghi': 'Authorization: Bearer [redacted]',
    'key sk-proj-abcdefghij1234567890 end': 'key [redacted] end',
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789': '[redacted]',
    'github_pat_11ABCDEFG0123456789_abcdefghijklmnop': '[redacted]',
    'xoxb-1234567890-abcdefghij': '[redacted]',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl': 'jwt [redacted]',
    'hex 0123456789abcdef0123456789abcdef01': 'hex [redacted]',
    'b64 QWxhZGRpbjpvcGVuIHNlc2FtZQ9876543210abcdefXYZ==': 'b64 [redacted]',
    'api_key=hunter2hunter2': 'api_key=[redacted]',
    '"password": "correct horse"': '"password": "[redacted]"',
    'AKIAABCDEFGHIJKLMNOP': '[redacted]',
  };
  for (const [input, want] of Object.entries(cases)) assert.equal(redact(input), want, input);
});

test('a sentence that starts with Token or Basic survives, a credential after them does not', () => {
  for (const s of ['Token expired, sign in again', 'Token expired.', 'Basic authentication failed', 'Token Invalid', 'Basic implementations', 'Basic Implementations']) assert.equal(redact(s), s);
  const cases = {
    'Basic dXNlcjpwYXNz': 'Basic [redacted]',
    'Basic dXNlcjpwYXNzdw==': 'Basic [redacted]',
    'Token abc123': 'Token [redacted]',
    'Token abcdefghijklmnopqrst': 'Token [redacted]',
    'Token some-value': 'Token [redacted]',
    'Bearer expired': 'Bearer [redacted]',
    'Basic implementationss': 'Basic [redacted]', // 16 letters
    'Basic Implementationss': 'Basic [redacted]',
  };
  for (const [input, want] of Object.entries(cases)) assert.equal(redact(input), want, input);
});

test('a line with the word authorization ends at its first scheme, however it is printed', () => {
  // What is printed before the scheme, and after it.
  const forms = {
    plain: ['Authorization: ', ' abcdefgh'],
    'more after it': ['authorization=', ' abcdefgh, status 401: try again'],
    aligned: ['Authorization                                 ', '          abcdefgh'],
    tabs: ['HTTP_AUTHORIZATION\t\t\t\t\t\t\t\t\t\t\t\t\t\t', '\t\tabcdefgh'],
    quoted: ['{"Authorization": "', ' abcdefgh", "Accept": "*/*"}'],
    'quoted, single': ["{'authorization': '", " abcdefgh', 'Accept': '*/*'}"],
    escaped: ['{\\"Authorization\\":\\"', ' abcdefgh\\",\\"Accept\\":\\"*/*\\"}'],
    'bracketed pair': ["[('Proxy-Authorization', '", " abcdefgh'), ('Accept', '*/*')]"],
    'Python bytes': ["{b'Authorization': b'", " abcdefgh', b'Accept': b'*/*'}"],
    parameter: ['Authorization: ', ' token="abcdefgh"'],
    'parameter with spaces': ['Authorization: ', ' token = "abcdefgh"'],
    'the word comes last': ['sent ', ' abcdefgh as authorization'],
  };
  for (const scheme of ['Token', 'token', 'Basic', 'BASIC', 'Bearer', 'bearer']) {
    for (const [form, [before, after]] of Object.entries(forms)) {
      // The name goes where the rules alone hide it, as the value of a key they know.
      const value = form === 'quoted' || (/^token$/i.test(scheme) && ['plain', 'more after it', 'parameter', 'parameter with spaces'].includes(form));
      const want = `${before}${value ? '' : `${scheme} `}[redacted]`;
      assert.equal(redact(before + scheme + after), want, form);
      assert.equal(redact(want), want, `${form}, a second time`);
      for (const end of ['\n', '\r\n']) {
        const next = `${end}Token expired, see /path/to/log${end}`;
        assert.equal(redact(before + scheme + after + next), want + next, `${form}: the next line is untouched`);
      }
    }
  }
  assert.equal(redact('"Authorization": "Token abcdefgh",\n"password": "hunter"'), '"Authorization": "[redacted]\n"password": "[redacted]"', 'and read by the other rules');
  assert.equal(redact('password=hunter authorization: Token'), 'password=[redacted] authorization: [redacted]', 'nothing after the scheme');
});

test('a cut never shows more than the rules alone', () => {
  const cases = [
    // The cut would take the closing quote away from the rule that hides the password.
    ['{"password":"orchard-token-value","Authorization":"Basic example"}', '[redacted]'],
    ['{"Authorization":"Basic example","password":"orchard-token-value"}', '{"Authorization":"[redacted]'],
    // The rules do not know single quotes: what they show stays.
    ["{'password':'orchard-token-value','Authorization':'Basic example'}", "{'password':'orchard-[redacted]"],
    ["{'Authorization':'Basic example','password':'orchard-token-value'}", "{'Authorization':'Basic [redacted]"],
    // Only the line itself is lost.
    ['starting\n{"password":"orchard-token-value","Authorization":"Basic example"}\ndone', 'starting\n[redacted]\ndone'],
    // A secret that goes on in the next line.
    ['{"secret":"one authorization token two\nthree"}', '[redacted]'],
    ['https://user:token-value@mcp.example.com/authorization', '[redacted]'],
    ['password=tokenvalue for authorization', 'password=[redacted]'],
    // A sentence keeps its beginning.
    ['invalid authorization token', 'invalid authorization token'],
    ['invalid authorization token: try again', 'invalid authorization token [redacted]'],
  ];
  for (const [input, want] of cases) assert.equal(redact(input), want, input);
});

test('every visible part of a redacted line is visible in that line with the rules alone too', () => {
  const words = ['authorization', 'Authorization: ', '"Authorization":"', "'authorization': '", 'Token ', 'Token', 'basic ', 'Basic', 'Bearer x', 'Bearer', '"password":"', '"token": "', 'secret=', '"', "'", '",', '\\"', ' ', '\n', '\r\n', 'orchard-', 'plum', 'https://user:', '@mcp.example.com/', '?key=', 'Orchard1'.repeat(6), '{', '}'];
  // A fixed pseudo-random sequence, so that a failure can be repeated.
  let seed = 42;
  const next = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  let cut = 0;
  let whole = 0;
  for (let i = 0; i < 20000; i++) {
    const text = Array.from({ length: 2 + next(12) }, () => words[next(words.length)]).join('');
    const alone = applyRules(text).split(/\r\n|\r|\n/);
    const result = redact(text).split(/\r\n|\r|\n/);
    const about = `${JSON.stringify(text)}, alone ${JSON.stringify(alone)}, result ${JSON.stringify(result)}`;
    if (result.length === 1 && result[0] === '[redacted]') { whole++; continue; }
    assert.equal(result.length, alone.length, about);
    for (const [n, line] of result.entries()) {
      if (line === alone[n]) continue;
      cut++;
      let at = 0;
      for (const part of line.split('[redacted]')) {
        // A space may stand between the name of the scheme and [redacted].
        const found = [part, part.trimEnd()].map((p) => alone[n].indexOf(p, at)).find((p) => p !== -1);
        assert.notEqual(found, undefined, about);
        at = /** @type {number} */ (found);
      }
    }
  }
  assert.ok(cut > 2000, `${cut} lines were cut`);
  assert.ok(whole < 2000, `${whole} texts were hidden whole`);
});

test('a value that starts like a scheme is hidden from its first letter', () => {
  for (const scheme of ['Token', 'Basic', 'Bearer', 'token']) {
    for (const [before, after] of [['Authorization: ', ''], ['authorization=', ''], ['{"Authorization":"', '"}'], ["{'authorization': '", "'}"], ['sent authorization ', ' today']]) {
      for (const rest of ['Orchard42', '-orchard', '_42']) {
        assert.equal(redact(`${before}${scheme}${rest}${after}`), `${before}[redacted]`);
      }
    }
  }
});

test('what one line shows does not count for another line with the same beginning', () => {
  // The rules hide the password of the first line only: the second has no closing quote.
  const open = '{"password":"orchard for authorization ';
  assert.equal(redact(`${open}token x"}\n${open}`), `[redacted]\n${open}`);
  assert.equal(redact(`${open}token x"}\n${open}token y"}\nready`), '[redacted]\n[redacted]\nready');
  assert.equal(redact('authorization: Bearer x\nauthorization: Bearer y'), 'authorization: Bearer [redacted]\nauthorization: Bearer [redacted]');
});

test('ordinary messages of several lines keep their lines', () => {
  const stack = '\n    at verify (/app/server.js:10:5)\n    at main (/app/server.js:20:3)';
  const rest = '\n    [redacted] verify (/app/server.js:10:5)\n    at main (/app/server.js:20:3)';
  assert.equal(redact(`Error: Invalid authorization token${stack}`), `Error: Invalid authorization token${stack}`);
  assert.equal(redact(`Error: Unsupported token type: Bearer${stack}`), `Error: Unsupported token type: Bearer${rest}`);
  assert.equal(redact(`Error: authorization must be Basic or Bearer${stack}`), `Error: authorization must be Basic [redacted]${rest}`);
  const json = (password, scheme) => JSON.stringify({ error: 'unauthorized', password, headers: { Authorization: scheme }, status: 401 }, null, 2);
  assert.equal(redact(json('orchard', 'Bearer x')), json('[redacted]', '[redacted]').replace('"[redacted]"\n  }', '"[redacted]\n  }'));
  // Without a line to cut, a secret of several lines costs only itself.
  assert.equal(redact('{\n  "secret": "one\ntwo",\n  "status": 401\n}'), '{\n  "secret": "[redacted]",\n  "status": 401\n}');
});

test('ordinary text and absolute paths survive', () => {
  for (const s of [
    'Server started on port 8080',
    '/path/to/project/src/components/SomethingLong2024Component.tsx',
    'Allowed directories: /path/to/project',
    'Error: ENOENT: no such file or directory',
  ]) assert.equal(redact(s), s);
});

test('exact secrets (entry env, args, header values) are scrubbed, short ones are not', () => {
  const entry = { args: ['--root', '/path/to/secret-root'], env: { API_TOKEN: 'plainsecretvalue', LEVEL: 'info' }, headers: { 'X-Key': 'headervalue123' } };
  const secrets = secretsFor(entry);
  assert.ok(secrets.includes('plainsecretvalue'));
  assert.ok(!secrets.includes('info'), 'short values are not treated as secrets');
  const out = redact('failed with plainsecretvalue in /path/to/secret-root (headervalue123) level info', secrets);
  assert.equal(out, 'failed with [redacted] in [redacted] ([redacted]) level info');
});

test('RingBuffer keeps the last N lines', () => {
  const rb = new RingBuffer(3);
  for (const l of ['a', 'b', 'c', 'd']) rb.push(l);
  assert.deepEqual(rb.lines(), ['b', 'c', 'd']);
  assert.equal(rb.last(), 'd');
  assert.deepEqual(rb.lines(2), ['c', 'd']);
});

test('non-string input is stringified', () => {
  assert.equal(redact(new Error('boom https://x.example.com/?a=b')), 'Error: boom https://x.example.com/?[redacted]');
  assert.equal(redact(undefined), '');
});

test('values String() cannot convert do not make redact throw', () => {
  // redact never throws, whatever it is given (its contract); String() throws for these.
  assert.equal(redact({ toString: 0 }), '[object Object]');
  assert.equal(redact(Object.create(null)), '[object Object]');
  const err = new Error('x');
  Object.defineProperty(err, 'name', { get() { throw new Error('getter'); } });
  assert.equal(redact(err), '[object Error]');
  const hostile = new Proxy({}, {
    get() { throw new Error('get'); },
    getPrototypeOf() { throw new Error('getPrototypeOf'); },
  });
  assert.equal(redact(hostile), '[unprintable value]');
  assert.equal(redact({ toString: () => 'token=abcdef123' }), 'token=[redacted]');
});

test('a remote url is a secret: whole, each path segment of 6+ chars, and each query value', () => {
  const entry = { url: 'https://mcp.example.com/s/Zk3aQ9xLm2Pq7/mcp?team=acme-team&k=v' };
  const secrets = secretsFor(entry);
  assert.ok(secrets.includes(entry.url));
  assert.ok(secrets.includes('Zk3aQ9xLm2Pq7'));
  assert.ok(secrets.includes('acme-team'));
  assert.ok(!secrets.includes('mcp') && !secrets.includes('s'), 'short segments are not secrets');
  assert.equal(redact(`Connecting to remote server: ${entry.url}`, secrets), 'Connecting to remote server: [redacted]');
  assert.equal(redact('Connecting to remote server: https://mcp.example.com/s/Zk3aQ9xLm2Pq7/mcp', secrets), 'Connecting to remote server: https://mcp.example.com/s/[redacted]/mcp');
  assert.equal(redact('GET /s/Zk3aQ9xLm2Pq7/mcp 401', secrets), 'GET /s/[redacted]/mcp 401');
});

test('redaction stays linear on long runs that look like the start of a url', () => {
  // Each took tens of seconds at this size before the url rules were bounded.
  for (const s of ['a.'.repeat(131072), 'http://'.repeat(37449), 'ab://'.repeat(52428), 'authorization '.repeat(18724), 'authorization Token '.repeat(13107), 'authorization Token x\n'.repeat(11915), '"password":"x authorization token y"\n'.repeat(7084)]) {
    const t = Date.now();
    redact(s);
    assert.ok(Date.now() - t < 3000, `${s.slice(0, 8)}... took ${Date.now() - t} ms`);
  }
  assert.equal(redact('see https://h.example/p?key=abc and http://h.example/q'), `see https://h.example/p?[redacted] and http://h.example/q`);
});

test('the time redaction takes grows with the length of the text, not with its square', () => {
  const time = (s) => { const t = performance.now(); redact(s); return performance.now() - t; };
  for (const line of ['"password":"x authorization token y"\n', 'authorization Token x\n', 'authorization: Bearer\n']) {
    const short = line.repeat(4000);
    const long = line.repeat(32000);
    time(short); // warm up
    // 8 times the length: about 8 when linear, about 64 when quadratic. Another process can disturb
    // a round, so one good round is enough; a quadratic search has none.
    const ratios = [];
    do ratios.push(time(long) / time(short)); while (ratios.at(-1) >= 24 && ratios.length < 10);
    assert.ok(ratios.at(-1) < 24, `${JSON.stringify(line)}: ${ratios.map((r) => r.toFixed(1)).join(', ')} times as long`);
  }
});

test('a long base64-shaped run without upper case, lower case and digits all present survives', () => {
  const words = 'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz';
  const digits = '1234567890123456789012345678901234567890123';
  assert.equal(redact(`see ${words} here`), `see ${words} here`);
  assert.equal(redact(`id ${words.toUpperCase()}${digits}`), `id ${words.toUpperCase()}${digits}`);
  assert.equal(redact(`k ${words}A1`), 'k [redacted]');
});

test('secretsFor: a url that does not parse is still a secret whole, and a malformed escape is kept raw', () => {
  assert.deepEqual(secretsFor({ url: 'not a url at all' }), ['not a url at all']);
  const url = 'https://mcp.example.com/s/tok%E0%A4zz-value/mcp?key=a%ZZbcdef';
  const out = secretsFor({ url });
  assert.ok(out.includes('tok%E0%A4zz-value'), 'the segment as written, since it cannot be decoded');
  assert.ok(out.includes('a%ZZbcdef'), 'the query value as written');
  assert.equal(redact(`failed at ${url}`, out), 'failed at [redacted]');
});
