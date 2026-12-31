// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Redaction of secrets in text that the patchbay itself emits: logs, errors, `servers`/`info`
// output, doctor output. Pass-through content (tool results, tool lists, child instructions) is
// not touched. See SPEC.md §6.

const R = '[redacted]';

/** Minimum length for an exact-match secret (entry env values, args, header values). */
export const MIN_SECRET_LENGTH = 6;

const SECRET_KEY = '(?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|client[_-]?secret|password|passwd|api[_-]?key|apikey|authorization|cookie|session(?:[_-]?id)?)';

/** @type {Array<[RegExp, string | ((...m: string[]) => string)]>} */
const RULES = [
  // URL userinfo: scheme://user:pass@host. The scheme is bounded: unbounded, it rescanned the
  // rest of a long run such as `a.a.a.` from every word boundary (quadratic).
  [/\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@'"<>]+@/gi, `$1${R}@`],
  // URL query strings: keep the path, drop everything from ? to whitespace, quote or #. The
  // query is optional so a url without one is consumed whole, not rescanned from each scheme.
  [/\b((?:https?|wss?|ftp|file):\/\/[^\s?#'"<>]*)(\?[^\s#'"<>]*)?/gi, (m, url, query) => (query ? `${url}?${R}` : m)],
  // Authorization schemes. "Basic" and "Token" also start ordinary sentences ("Token expired"), so a
  // short word of letters alone after them is left alone. Lines with the word authorization do not
  // get here with a value: redact cuts them.
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/g, `$1 ${R}`],
  [/\b(Basic|Token)\s+(?![A-Z]?[a-z]{1,14}\.?(?![A-Za-z0-9._~+/=-]))[A-Za-z0-9._~+/=-]+/g, `$1 ${R}`],
  // "key": "value" in JSON-ish text
  [new RegExp(`("${SECRET_KEY}"\\s*:\\s*")[^"]*(")`, 'gi'), `$1${R}$2`],
  // key=value / key: value
  [new RegExp(`\\b(${SECRET_KEY})(\\s*[=:]\\s*)(?!\\[redacted\\])(?!Bearer\\b|Basic\\b)[^\\s,;&'"]+`, 'gi'), `$1$2${R}`],
  // Well-known token prefixes
  [/\b(?:sk|pk|rk)-(?:[A-Za-z0-9]+-)*[A-Za-z0-9_-]{16,}/g, R],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/g, R],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, R],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, R],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, R],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, R],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, R],
  // JWT-shaped
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, R],
  // long hex runs
  [/\b[0-9a-fA-F]{32,}\b/g, R],
];

// Long base64 / base64url runs with mixed character classes. Runs that start with "/" are left
// alone, which spares most absolute paths.
const B64 = /(^|[^A-Za-z0-9+/_=-])([A-Za-z0-9+_-][A-Za-z0-9+/_-]{39,}={0,2})/g;

/**
 * `input` as text. Never throws: callers pass whatever was thrown or rejected (cli.js), and
 * String() throws for values such as `{ toString: 0 }` or `Object.create(null)`.
 * @param {unknown} input
 * @returns {string}
 */
function toText(input) {
  try {
    if (input instanceof Error) return `${input.name}: ${input.message}`;
    return typeof input === 'string' ? input : String(input);
  } catch {
    try { return Object.prototype.toString.call(input); } catch { return '[unprintable value]'; }
  }
}

/**
 * Redacts secrets from `input`. Never throws.
 * @param {unknown} input
 * @param {string[]} [secrets] exact strings to scrub (already filtered by length)
 * @returns {string}
 */
export function redact(input, secrets = []) {
  if (input === undefined || input === null) return '';
  let s = toText(input);
  if (secrets.length) {
    const sorted = [...new Set(secrets)].sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (secret.length >= MIN_SECRET_LENGTH) s = s.split(secret).join(R);
    }
  }
  // A line with the word authorization ends at its first scheme: a credential can be printed there
  // in more ways than a pattern can list. A cut can take away what a rule needs to see a secret,
  // such as its closing quote. So what is left on either side of it is kept only as the rules alone
  // show it, in the same order.
  const visible = applyRules(s);
  let at = 0;
  /** @param {string} part @returns {string | undefined} */
  const shown = (part) => {
    const text = applyRules(part);
    const found = visible.indexOf(text, at);
    if (found === -1) return undefined;
    at = found + text.length;
    return text;
  };
  let out = '';
  let from = 0;
  for (const { 0: line, index } of s.matchAll(/[^\r\n]+/g)) {
    const scheme = /authorization/i.test(line) && /(Bearer|Basic|Token)[^]/i.exec(line);
    if (!scheme) continue;
    const before = s.slice(from, index + scheme.index);
    const text = shown(before);
    if (text === undefined) {
      out += `${shown(s.slice(from, index)) ?? ''}${R}`; // the lines before this one, if they can stay
    } else {
      // The name right after the header's is no secret; elsewhere it may be a part of one.
      const named = /authorization[^a-z0-9]*$/i.test(text) || visible.startsWith(scheme[1], at);
      out += `${text}${named ? `${scheme[1]} ` : ''}${R}`;
    }
    from = index + line.length;
  }
  return from ? out + (shown(s.slice(from)) ?? R) : visible;
}

/** The rules alone, without the cut of redact. @param {string} s */
export function applyRules(s) {
  for (const [re, rep] of RULES) s = s.replace(re, /** @type {any} */ (rep));
  return s.replace(B64, (m, pre, run) => {
    if (/[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run)) return `${pre}${R}`;
    return m;
  });
}

/**
 * The parts of a remote url that may carry a credential: the whole url, each path segment, each
 * query value and the userinfo, raw and decoded. Hosted endpoints often put the key in the path
 * (https://host/s/<token>/mcp).
 * @param {string} url
 * @returns {string[]}
 */
function urlSecrets(url) {
  const out = [url];
  let u;
  try { u = new URL(url); } catch { return out; }
  const dec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
  for (const seg of u.pathname.split('/')) out.push(seg, dec(seg));
  for (const pair of u.search.slice(1).split('&')) {
    const v = pair.slice(pair.indexOf('=') + 1);
    out.push(v, dec(v.replace(/\+/g, ' ')));
  }
  out.push(u.username, dec(u.username), u.password, dec(u.password));
  return out;
}

/**
 * The exact strings to scrub for one server entry: its env values, args, header values and url.
 * @param {{args?: string[], env?: Record<string,string>, headers?: Record<string,string>, url?: string}} entry
 * @returns {string[]}
 */
export function secretsFor(entry) {
  const out = [];
  if (typeof entry.url === 'string') out.push(...urlSecrets(entry.url));
  for (const v of entry.args ?? []) out.push(v);
  for (const v of Object.values(entry.env ?? {})) out.push(v);
  for (const v of Object.values(entry.headers ?? {})) {
    out.push(v);
    // "Bearer xyz": also the bare credential
    const parts = v.split(/\s+/);
    if (parts.length > 1) out.push(parts.slice(1).join(' '));
  }
  return out.filter((v) => typeof v === 'string' && v.length >= MIN_SECRET_LENGTH);
}

/** A fixed-size buffer of the most recent lines. */
export class RingBuffer {
  /** @param {number} size */
  constructor(size) {
    this.size = size;
    /** @type {string[]} */
    this.buf = [];
  }

  /** @param {string} line */
  push(line) {
    this.buf.push(line);
    if (this.buf.length > this.size) this.buf.splice(0, this.buf.length - this.size);
  }

  /** @param {number} [n] */
  lines(n) {
    return n === undefined ? [...this.buf] : this.buf.slice(-n);
  }

  last() {
    return this.buf[this.buf.length - 1];
  }
}
