// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The patchbay: an MCP server whose tools are its own five (six with confirmVia "host") plus those
// of the children that are switched on. See SPEC.md §3-§5 and §8.
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ElicitResultSchema,
  ErrorCode,
  InitializeRequestSchema,
  ListToolsRequestSchema,
  McpError,
  RootsListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { Child, NO_CAP_MS } from './children.js';
import { autostartFor } from './config.js';
import { buildInstructions, truncate } from './instructions.js';
import { mapTools, splitExposed } from './naming.js';
import { killGroupsLater, processStartTime } from './process.js';
import { redact } from './redact.js';
import { VERSION } from './version.js';

export const LIST_WAIT_MS = 2000;
export const AUTOSTART_WAIT_MS = 15000;
const STDIO_START_TIMEOUT_MS = 120000;
const REMOTE_START_GRACE_MS = 60000;
const CLIENT_READY_WAIT_MS = 30000;
const ENABLE_INSTRUCTIONS_MAX = 2000;
/** The most characters of a server's own error that a failed start quotes. */
const START_ERROR_MAX = 2000;
const SAMPLE_TOOLS = 10;
const ALWAYS_LOAD = { 'anthropic/alwaysLoad': true };
/** The pause after a re-list. A server can announce a change every time it is asked for its tools. */
const RELIST_PAUSE_MS = 1000;

/**
 * @typedef {'off'|'starting'|'waiting-for-sign-in'|'on'|'failed'} State
 * @typedef {{
 *   name: string, entry: import('./config.js').ServerEntry, state: State,
 *   child: Child | null, lastChild?: Child, published: import('./naming.js').Published[],
 *   skipped: import('./naming.js').Skipped[], lastError?: string, exitError?: () => string,
 *   inFlight: number, startPromise: Promise<{ok: boolean, error?: string}> | null,
 *   confirmPromise: Promise<{ok: boolean, message?: string}> | null,
 *   authUrls: Set<string>, urlElicitationId?: string, startAbort?: AbortController,
 *   relisting: Child | null, relistAgain: boolean, lastNotify?: Promise<boolean>,
 *   restart: {promise: Promise<any>} | null
 * }} Slot
 */

/** @param {unknown} data */
const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
/** @param {string} message @param {Record<string, unknown>} [extra] */
const fail = (message, extra = {}) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: message, ...extra }, null, 2) }] });

/**
 * The longest message to the client, in bytes. A client built on the MCP SDK drops the connection,
 * and with it every server, at 10 MiB, and the start of the next message can count there too. It is
 * more than one message from a server may hold, so that what a server may send gets through.
 */
const MAX_TO_CLIENT = 9.5 * 1024 * 1024;

/** @param {unknown} message */
function fits(message) {
  try {
    return Buffer.byteLength(JSON.stringify(message)) <= MAX_TO_CLIENT;
  } catch {
    return false; // nested too deeply to be written
  }
}

/**
 * `message` if it can go to the client. In place of an answer or error that cannot, a short error for
 * the same request. Throws for a question or notification, which its sender then learns.
 * A server's limit is not enough: text inside an answer of our own is escaped twice, a hidden value
 * can be shorter than `[redacted]`, and a number like 1e20 is written with all its digits.
 * @param {any} message
 */
function sendable(message) {
  if (fits(message)) return message;
  const why = 'is too long or too deeply nested to pass on';
  if (message.method) throw new Error(`${message.method} ${why}`);
  const { jsonrpc, id, error } = message;
  const short = { code: error?.code ?? ErrorCode.InternalError, message: `the ${error ? 'error' : 'answer'} ${why}` };
  const withData = { jsonrpc, id, error: { ...short, data: error?.data } };
  return fits(withData) ? withData : { jsonrpc, id, error: short };
}

export class Patchbay {
  /**
   * @param {import('./config.js').Config} config
   * @param {object} o
   * @param {import('./log.js').Logger} o.log
   * @param {import('./process.js').PidFiles | null} [o.pidFiles]
   * @param {NodeJS.ProcessEnv} [o.env]
   * @param {string} [o.projectDir]
   * @param {number} [o.startTimeoutMs] how long a stdio child may take to start (default 120 s)
   */
  constructor(config, o) {
    this.config = config;
    this.log = o.log;
    this.pidFiles = o.pidFiles ?? null;
    this.env = o.env ?? process.env;
    this.projectDir = o.projectDir ?? this.env.CLAUDE_PROJECT_DIR ?? process.cwd();
    this.startTimeoutMs = o.startTimeoutMs ?? STDIO_START_TIMEOUT_MS;
    /** @type {Map<string, Slot>} */
    this.slots = new Map();
    /** @type {Map<string, Slot>} */
    this.bySegment = new Map();
    for (const name of config.order) {
      const entry = config.servers[name];
      /** @type {Slot} */
      const slot = {
        name, entry, state: 'off', child: null, published: [], skipped: [], inFlight: 0,
        startPromise: null, confirmPromise: null, authUrls: new Set(), relisting: null, relistAgain: false,
        restart: null,
      };
      this.slots.set(name, slot);
      this.bySegment.set(entry.segment, slot);
    }
    /** @type {Map<string, {slot: Slot, original: string, child: Child}>} */
    this.routes = new Map();
    /** @type {Set<() => void>} */
    this.listWaiters = new Set();
    /** @type {string[]} */
    this.autostarted = [];
    this.autostartRan = false;
    /** Every child whose process has not been seen to exit, the ones being stopped included. @type {Set<Child>} */
    this.children = new Set();
    this.initialized = false;
    this.closed = false;
    const ready = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
    this.clientReady = ready.promise;
    this.markReady = ready.resolve;

    this.server = new Server({ name: 'mcp-patchbay', version: VERSION }, { capabilities: { tools: { listChanged: true } } });
    this.server.onerror = (e) => this.log.debug(`protocol: ${e.message}`);
    this.server.oninitialized = () => {
      this.initialized = true;
      this.markReady();
    };
    this.#registerHandlers();
  }

  /** The client's capabilities as recorded at initialize. */
  get clientCaps() {
    return this.server.getClientCapabilities() ?? {};
  }

  canElicitForm() {
    return Boolean(this.clientCaps.elicitation?.form);
  }

  /** confirmVia "host": the person approves a confirm server through the host's permission prompt for enable_confirm. */
  get hostConfirm() {
    return this.config.confirmVia === 'host';
  }

  async whenClientReady() {
    if (this.initialized) return true;
    let t;
    const r = await Promise.race([
      this.clientReady.then(() => true),
      new Promise((res) => { t = setTimeout(() => res(false), CLIENT_READY_WAIT_MS); }),
    ]);
    clearTimeout(t);
    return r;
  }

  /** @param {import('@modelcontextprotocol/sdk/shared/transport.js').Transport} transport */
  async connect(transport) {
    // Every message to the client passes here: answers, errors, questions and notifications.
    const send = transport.send.bind(transport);
    transport.send = async (message, options) => {
      const sent = sendable(message);
      if (sent !== message) this.log.warn(sent.error.message);
      return send(sent, options);
    };
    await this.server.connect(transport);
  }

  #registerHandlers() {
    const s = this.server;
    s.setRequestHandler(InitializeRequestSchema, async (request) => {
      // Let the SDK record the client's capabilities and negotiate the version, then autostart
      // (children's capabilities depend on the client's) and attach our instructions.
      const result = await /** @type {any} */ (s)._oninitialize(request);
      await this.autostart(AUTOSTART_WAIT_MS);
      result.instructions = this.instructionsText();
      return result;
    });
    s.setRequestHandler(ListToolsRequestSchema, async () => {
      const waiters = [...this.listWaiters];
      this.listWaiters.clear();
      // Resolve after this response has been written, so enable's answer follows it.
      if (waiters.length) setImmediate(() => { for (const w of waiters) w(); });
      return { tools: [...this.ownTools(), ...this.publishedTools()] };
    });
    s.setRequestHandler(CallToolRequestSchema, (request, extra) => this.#onCall(request, extra));
    s.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
      for (const slot of this.slots.values()) {
        if (slot.state === 'on' && slot.child) await slot.child.rootsListChanged();
      }
    });
  }

  ownTools() {
    const names = this.config.order;
    /** @param {string} what */
    const nameInput = (what) => ({
      type: 'object',
      properties: { name: { type: 'string', description: what, ...(names.length ? { enum: names } : {}) } },
      required: ['name'],
      additionalProperties: false,
    });
    const host = this.hostConfirm;
    const tools = [
      {
        name: 'servers',
        title: 'List hosted MCP servers',
        description: 'Lists every MCP server the patchbay can host: name, description, policy (allow, confirm, deny), state (off, starting, on, failed, waiting-for-sign-in), tool count when on, and which ones can be enabled.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true, openWorldHint: false },
        _meta: ALWAYS_LOAD,
      },
      {
        name: 'enable',
        title: 'Turn on a hosted MCP server',
        description: host
          ? 'Starts a hosted MCP server with policy allow and adds its tools, named <server>__<tool>. Servers with policy confirm are turned on with enable_confirm instead; deny servers cannot be enabled. Returns the tool count, sample tool names and the server\'s instructions.'
          : 'Starts a hosted MCP server and adds its tools, named <server>__<tool>. Servers with policy confirm ask a person first; deny servers cannot be enabled. Returns the tool count, sample tool names and the server\'s instructions.',
        inputSchema: nameInput('Server name, as listed by servers'),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        _meta: ALWAYS_LOAD,
      },
      {
        name: 'disable',
        title: 'Turn off a hosted MCP server',
        description: 'Stops a hosted MCP server and removes its tools. Refused while it still has calls in flight.',
        inputSchema: nameInput('Server name'),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        _meta: ALWAYS_LOAD,
      },
      {
        name: 'restart',
        title: 'Restart a hosted MCP server',
        description: 'Stops and starts a hosted MCP server. No new confirmation if it is already on; otherwise behaves like enable.',
        inputSchema: nameInput('Server name'),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        _meta: ALWAYS_LOAD,
      },
      {
        name: 'info',
        title: 'Details of a hosted MCP server',
        description: 'Shows a hosted server\'s description, policy, state, recent (redacted) stderr and, when on, its full instructions.',
        inputSchema: nameInput('Server name'),
        annotations: { readOnlyHint: true, openWorldHint: false },
        _meta: ALWAYS_LOAD,
      },
    ];
    if (host) {
      // destructiveHint: a host that auto-approves non-destructive tools must still ask. The
      // person's answer to that permission prompt is the approval (SECURITY-MODEL.md).
      tools.splice(2, 0, {
        name: 'enable_confirm',
        title: 'Turn on a hosted MCP server that needs a person\'s approval',
        description: 'Turns on a hosted MCP server whose policy is confirm, which needs the person\'s approval. The host asks the person before running this tool; their yes is the approval. Adds the server\'s tools, named <server>__<tool>, and returns the tool count, sample tool names and the server\'s instructions. Use enable for allow servers; deny servers cannot be enabled.',
        inputSchema: nameInput('Server name, as listed by servers (policy confirm)'),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
        _meta: ALWAYS_LOAD,
      });
    }
    return tools;
  }

  publishedTools() {
    const out = [];
    for (const name of this.config.order) {
      const slot = /** @type {Slot} */ (this.slots.get(name));
      if (slot.state === 'on') for (const p of slot.published) out.push(p.tool);
    }
    return out;
  }

  #rebuildRoutes() {
    this.routes.clear();
    for (const slot of this.slots.values()) {
      if (slot.state !== 'on' || !slot.child) continue;
      for (const p of slot.published) this.routes.set(p.exposed, { slot, original: p.original, child: slot.child });
    }
  }

  /**
   * @param {Slot} slot
   * @param {Array<Record<string, any>>} tools
   */
  #publish(slot, tools) {
    const { published, skipped } = mapTools(slot.entry.segment, tools);
    slot.published = published;
    slot.skipped = skipped;
    this.#rebuildRoutes();
  }

  /** @param {Slot} slot */
  #unpublish(slot) {
    slot.published = [];
    this.#rebuildRoutes();
  }

  /**
   * Sends tools/list_changed (once the client is initialized) and resolves when the client next
   * asks for tools/list, or after LIST_WAIT_MS.
   * @returns {Promise<boolean>}
   */
  notifyToolsChanged() {
    if (!this.initialized || this.closed) return Promise.resolve(false);
    const seen = new Promise((resolve) => {
      const done = () => { clearTimeout(t); resolve(true); };
      const t = setTimeout(() => { this.listWaiters.delete(done); resolve(false); }, LIST_WAIT_MS);
      this.listWaiters.add(done);
    });
    this.server.sendToolListChanged().catch((e) => this.log.debug(`list_changed not sent: ${e.message}`));
    return /** @type {Promise<boolean>} */ (seen);
  }

  // ---- own tools -------------------------------------------------------------------------

  /**
   * @param {any} request
   * @param {any} extra
   */
  async #onCall(request, extra) {
    const name = request.params.name;
    const args = request.params.arguments ?? {};
    switch (name) {
      case 'servers': return this.toolServers();
      case 'enable': return this.toolEnable(args.name, extra);
      case 'enable_confirm':
        // Not listed, and not callable, unless confirmVia is "host".
        if (this.hostConfirm) return this.toolEnableConfirm(args.name, extra);
        return this.#forward(request, extra);
      case 'disable': return this.toolDisable(args.name);
      case 'restart': return this.toolRestart(args.name, extra);
      case 'info': return this.toolInfo(args.name);
      default: return this.#forward(request, extra);
    }
  }

  /** @param {unknown} name */
  #slotOrError(name) {
    if (typeof name !== 'string' || !name) return { error: fail('name is required; call servers for the list') };
    const slot = this.slots.get(name);
    if (!slot) return { error: fail(`unknown server "${redact(name).slice(0, 80)}"; call servers for the list`) };
    return { slot };
  }

  /** @param {Slot} slot */
  #whyNot(slot) {
    if (slot.entry.policy === 'deny') return 'policy is deny';
    if (slot.state === 'on') return 'already on';
    if (slot.state === 'starting' || slot.state === 'waiting-for-sign-in') return `already ${slot.state}`;
    if (slot.entry.policy === 'confirm' && !this.hostConfirm && !this.canElicitForm()) {
      return "needs a person's approval, but this client cannot ask (no elicitation support); a person must add it to autostart or set policy: allow";
    }
    return undefined;
  }

  toolServers() {
    const servers = [];
    const canEnable = [];
    for (const slot of this.slots.values()) {
      const whyNot = this.#whyNot(slot);
      /** @type {Record<string, unknown>} */
      const s = { name: slot.name, description: slot.entry.description, policy: slot.entry.policy, state: slot.state };
      if (slot.state === 'on') {
        s.toolCount = slot.published.length;
        if (slot.skipped.length) s.skippedTools = slot.skipped;
      }
      if (slot.state === 'failed' && slot.lastError) s.lastError = slot.lastError;
      s.canEnable = !whyNot;
      if (whyNot) s.whyNot = whyNot;
      else canEnable.push(slot.name);
      if (!whyNot && this.hostConfirm && slot.entry.policy === 'confirm') s.enableWith = 'enable_confirm';
      servers.push(s);
    }
    const usage = this.hostConfirm
      ? 'enable {name} turns an allow server on; enable_confirm {name} turns a confirm server on after the host asks the person; disable {name} turns it off. Tools appear as <server>__<tool>.'
      : 'enable {name} turns a server on; disable {name} turns it off. Tools appear as <server>__<tool>.';
    return ok({ servers, canEnable, usage });
  }

  /** @param {Slot} slot @param {string} [message] */
  #summary(slot, message) {
    /** @type {Record<string, unknown>} */
    const out = { name: slot.name, state: slot.state };
    if (message) out.message = message;
    out.toolCount = slot.published.length;
    out.sampleTools = slot.published.slice(0, SAMPLE_TOOLS).map((p) => p.exposed);
    if (slot.skipped.length) out.skippedTools = slot.skipped;
    const instr = slot.child?.instructions;
    if (instr) out.instructions = truncate(instr, ENABLE_INSTRUCTIONS_MAX);
    return out;
  }

  /**
   * @param {unknown} name
   * @param {any} extra
   * @param {{skipConfirm?: boolean, approved?: boolean}} [o] skipConfirm: a restart of a server
   *   that is on; approved: enable_confirm, whose host permission prompt was the confirmation
   */
  async toolEnable(name, extra, o = {}) {
    const { slot, error } = this.#slotOrError(name);
    if (!slot) return error;
    if (slot.entry.policy === 'deny') return fail(`${slot.name} is denied by policy`);
    if (slot.restart && !o.skipConfirm) {
      // A restart of an approved server is stopping it; join that rather than asking a question
      // whose answer the restart would ignore. If a disable cancels it, decide afresh.
      await slot.restart.promise;
      return this.toolEnable(name, extra, o);
    }
    if (slot.state === 'on') return ok(this.#summary(slot, 'already on'));
    if (slot.startPromise && slot.state === 'off') {
      // Disabled while starting, and that start has not unwound yet: let it, then start afresh
      // (asking again: the disable ended the approval).
      await slot.startPromise;
      return this.toolEnable(name, extra, o);
    }
    if (!slot.startPromise && slot.entry.policy === 'confirm' && !o.skipConfirm && !o.approved) {
      const c = await this.#confirm(slot, extra);
      if (!c.ok) return fail(/** @type {string} */ (c.message));
    }
    if (slot.state === 'on') return ok(this.#summary(slot, 'already on'));
    const r = await (slot.startPromise ?? this.startSlot(slot));
    if (!r.ok) return fail(`${slot.name} failed to start: ${r.error}`, { name: slot.name, state: slot.state });
    if (slot.lastNotify) await slot.lastNotify;
    return ok(this.#summary(slot));
  }

  /**
   * enable_confirm (confirmVia "host" only). The host asked the person before running it, so
   * this is enable with the confirmation given. It refuses allow servers, so the host's prompt
   * for this tool always means "a confirm server is about to start".
   * @param {unknown} name
   * @param {any} extra
   */
  async toolEnableConfirm(name, extra) {
    const { slot, error } = this.#slotOrError(name);
    if (!slot) return error;
    if (slot.entry.policy === 'deny') return fail(`${slot.name} is denied by policy`);
    if (slot.entry.policy === 'allow') return fail(`${slot.name} has policy allow; turn it on with enable {"name": "${slot.name}"}`);
    this.log.info(`${slot.name}: approved through the host's permission prompt for enable_confirm`);
    return this.toolEnable(name, extra, { approved: true });
  }

  /**
   * Asks the person, through form elicitation, whether the agent may turn the server on.
   * Fails closed in every case but an explicit accept with allow === true. With confirmVia
   * "host" it never asks: the answer is to call enable_confirm.
   * @param {Slot} slot
   * @param {any} extra
   * @returns {Promise<{ok: boolean, message?: string}>}
   */
  #confirm(slot, extra) {
    if (this.hostConfirm) {
      return Promise.resolve({
        ok: false,
        message: `${slot.name} needs a person's approval: call enable_confirm with {"name": "${slot.name}"}, which asks the person through the host's permission prompt.`,
      });
    }
    if (!this.canElicitForm()) {
      return Promise.resolve({
        ok: false,
        message: `${slot.name} needs a person's approval, but this client cannot ask (no elicitation support). A person must add it to autostart in the patchbay config, or set policy: allow.`,
      });
    }
    if (slot.confirmPromise) return slot.confirmPromise;
    const desc = slot.entry.description ? ` (${slot.entry.description})` : '';
    const p = (async () => {
      try {
        const r = await this.server.elicitInput({
          mode: 'form',
          message: `Allow the agent to turn on ${slot.name}${desc}?`,
          requestedSchema: {
            type: 'object',
            properties: { allow: { type: 'boolean', title: 'Allow', description: `Turn on ${slot.name} for this session` } },
            required: ['allow'],
          },
        }, { signal: extra?.signal, timeout: NO_CAP_MS });
        if (r.action === 'accept' && r.content?.allow === true) return { ok: true };
        this.log.info(`${slot.name}: the person did not approve (${r.action})`);
        return { ok: false, message: `${slot.name} was not approved by the person (${r.action === 'accept' ? 'allow was not ticked' : r.action}).` };
      } catch (e) {
        return { ok: false, message: `${slot.name} was not approved: the confirmation failed (${redact(/** @type {Error} */ (e).message)}).` };
      }
    })();
    slot.confirmPromise = p;
    p.finally(() => { if (slot.confirmPromise === p) slot.confirmPromise = null; });
    return p;
  }

  /** @param {unknown} name */
  async toolDisable(name) {
    const { slot, error } = this.#slotOrError(name);
    if (!slot) return error;
    if (slot.restart) {
      // The approval ends here: the restart in progress must not turn the server back on.
      slot.restart = null;
      if (slot.state === 'off') return ok({ name: slot.name, state: 'off', message: 'was restarting; the restart is cancelled' });
    }
    if (slot.state === 'off') return ok({ name: slot.name, state: 'off', message: 'already off' });
    if (slot.state === 'failed') {
      slot.state = 'off';
      slot.lastError = undefined;
      return ok({ name: slot.name, state: 'off', message: 'was failed; reset to off' });
    }
    if (slot.inFlight > 0) {
      return fail(`${slot.name} has ${slot.inFlight} call(s) in flight; try again when they finish`, { name: slot.name, inFlight: slot.inFlight });
    }
    const wasOn = slot.state === 'on';
    await this.#stop(slot);
    if (wasOn) this.notifyToolsChanged();
    this.log.info(`${slot.name}: disabled`);
    return ok({ name: slot.name, state: 'off' });
  }

  /** @param {unknown} name @param {any} extra */
  async toolRestart(name, extra) {
    const { slot, error } = this.#slotOrError(name);
    if (!slot) return error;
    if (slot.entry.policy === 'deny') return fail(`${slot.name} is denied by policy`);
    if (slot.state === 'starting' || slot.state === 'waiting-for-sign-in') {
      return fail(`${slot.name} is ${slot.state}; wait for it, or disable it first`);
    }
    if (slot.state !== 'on' || slot.restart) return this.toolEnable(name, extra);
    if (slot.inFlight > 0) {
      return fail(`${slot.name} has ${slot.inFlight} call(s) in flight; try again when they finish`, { name: slot.name, inFlight: slot.inFlight });
    }
    // The approval of an "on" server carries over to its restart, unless a disable comes in
    // while the old child is stopping (state is "off" then): disable clears this token.
    const token = { promise: /** @type {Promise<any>} */ (Promise.resolve()) };
    slot.restart = token;
    token.promise = (async () => {
      await this.#stop(slot);
      if (slot.restart !== token) {
        this.log.info(`${slot.name}: restart cancelled by disable`);
        this.notifyToolsChanged(); // the stop took its tools away
        return fail(`the restart of ${slot.name} was cancelled by a disable; it is off`, { name: slot.name, state: slot.state });
      }
      this.log.info(`${slot.name}: restarting`);
      try {
        const r = await this.toolEnable(name, extra, { skipConfirm: true });
        // A start that worked announced the new tools; one that failed must still announce
        // that the old ones are gone.
        if (r.isError) this.notifyToolsChanged();
        return r;
      } finally {
        if (slot.restart === token) slot.restart = null;
      }
    })();
    return token.promise;
  }

  /** @param {unknown} name */
  toolInfo(name) {
    const { slot, error } = this.#slotOrError(name);
    if (!slot) return error;
    /** @type {Record<string, unknown>} */
    const out = {
      name: slot.name,
      description: slot.entry.description,
      policy: slot.entry.policy,
      kind: slot.entry.kind,
      state: slot.state,
      inFlight: slot.inFlight,
    };
    if (slot.state === 'on') {
      out.toolCount = slot.published.length;
      out.tools = slot.published.map((p) => p.exposed);
    }
    if (slot.skipped.length) out.skippedTools = slot.skipped;
    if (slot.lastError) out.lastError = slot.lastError;
    const child = slot.child ?? slot.lastChild;
    if (child) {
      out.stderrTail = child.stderrTail(5);
      const noise = child.noiseTail(20);
      if (noise.length) out.stdoutNoise = noise;
    }
    if (slot.state === 'on' && slot.child?.instructions) out.instructions = slot.child.instructions;
    return ok(out);
  }

  // ---- lifecycle of one child ------------------------------------------------------------

  /**
   * Starts a child (no policy checks here: callers have done them) and publishes its tools.
   * @param {Slot} slot
   * @returns {Promise<{ok: boolean, error?: string}>}
   */
  startSlot(slot) {
    if (slot.startPromise) return slot.startPromise;
    const entry = slot.entry;
    slot.state = 'starting';
    slot.lastError = undefined;
    slot.exitError = undefined;
    slot.authUrls = new Set();
    slot.urlElicitationId = undefined;
    slot.startAbort = new AbortController();
    slot.lastNotify = undefined;
    const child = new Child({
      entry,
      oauth: this.config.oauth,
      clientCapabilities: this.clientCaps,
      log: this.log,
      pidFiles: this.pidFiles,
      env: this.env,
      handlers: this.#childHandlers(slot),
    });
    slot.child = child;
    slot.lastChild = child;
    child.on('spawn', () => { this.children.add(child); });
    child.on('exit', () => { this.children.delete(child); });
    child.on('auth-url', (url) => this.#onAuthUrl(slot, child, url));
    child.on('exit', (info) => this.#onChildExit(slot, child, info));
    child.on('tools-changed', () => { void this.#relist(slot, child); });

    const timeout = entry.kind === 'url'
      ? this.config.oauth.authTimeoutSeconds * 1000 + REMOTE_START_GRACE_MS
      : this.startTimeoutMs;

    const p = (async () => {
      // The outcome is set in try or catch and returned after finally: with a return in both,
      // V8 counts the unreachable code after the statement as a branch never taken.
      /** @type {{ok: boolean, error?: string}} */
      let result;
      try {
        await child.start(timeout);
        if (slot.child !== child) throw new Error('stopped');
        const tools = await child.listTools();
        // The exit can be seen before the last answer is read: such a server is not on.
        if (slot.exitError) await child.settled(1000);
        if (slot.child !== child || slot.exitError) throw new Error('stopped');
        slot.state = 'on';
        this.#publish(slot, tools);
        this.log.info(`${slot.name}: on, ${slot.published.length} tools${slot.skipped.length ? `, ${slot.skipped.length} skipped` : ''}`);
        if (slot.urlElicitationId && this.clientCaps.elicitation?.url) {
          this.server.notification({ method: 'notifications/elicitation/complete', params: { elicitationId: slot.urlElicitationId } })
            .catch((e) => this.log.debug(`elicitation/complete not sent: ${e.message}`));
        }
        slot.lastNotify = this.notifyToolsChanged();
        result = { ok: true };
      } catch (e) {
        if (slot.child === child) {
          const msg = slot.exitError?.() ?? this.#describeStartError(slot, child, e, timeout);
          slot.state = 'failed';
          slot.lastError = msg;
          slot.child = null;
          this.#unpublish(slot);
          this.log.warn(`${slot.name}: failed to start: ${msg}`);
          await child.close().catch(() => {});
          result = { ok: false, error: msg };
        } else {
          result = { ok: false, error: slot.lastError ?? 'disabled while starting' };
        }
      } finally {
        /** @type {AbortController} */ (slot.startAbort).abort('start finished');
        slot.startPromise = null;
      }
      return result;
    })();
    slot.startPromise = p;
    return p;
  }

  /**
   * @param {Slot} slot
   * @param {Child} child
   * @param {unknown} e
   * @param {number} timeout
   */
  #describeStartError(slot, child, e, timeout) {
    // A start rejects only with Errors, and a url child is node running mcp-remote, which is
    // there: only a stdio command can be missing.
    const err = /** @type {any} */ (e);
    let msg;
    if (err.code === 'ENOENT') msg = 'could not start the command: not found (ENOENT)';
    else if (typeof err.code === 'string') msg = `could not start: ${err.code}`;
    else if (err instanceof McpError && err.code === ErrorCode.RequestTimeout) msg = `did not finish starting within ${Math.round(timeout / 1000)} s`;
    // No "exited during startup" here: an unexpected exit sets slot.exitError, used instead.
    else msg = err.message.replace(/^MCP error -?\d+: /, '');
    // Cut, because it goes into later answers too; the stderr line is cut already.
    msg = redact(msg, child.secrets).slice(0, START_ERROR_MAX);
    const last = child.stderrReason();
    return redact(last ? `${msg}; last stderr: ${last}` : msg, child.secrets);
  }

  /**
   * @param {Slot} slot
   * @param {Child} child
   * @param {{code: number|null, signal: string|null, expected: boolean}} info
   */
  #onChildExit(slot, child, info) {
    if (info.expected || slot.child !== child) return;
    const msg = info.signal ? `exited on signal ${info.signal}` : `exited with code ${info.code}`;
    const describe = () => {
      const last = child.stderrReason();
      return redact(last ? `${msg}; last stderr: ${last}` : msg, child.secrets);
    };
    if (slot.state !== 'on') {
      // Read when the start fails, after the transport has closed: stderr may still be
      // arriving when the exit event fires.
      slot.exitError = describe;
      return;
    }
    // Failed at once: the approval ends with the crash, so nothing may restart it without asking.
    slot.state = 'failed';
    slot.lastError = describe();
    slot.child = null;
    this.#unpublish(slot);
    this.notifyToolsChanged();
    // Give the last stderr lines a moment to arrive before quoting them.
    setTimeout(() => {
      if (slot.state === 'failed' && slot.lastChild === child) slot.lastError = describe();
      this.log.warn(`${slot.name}: ${describe()}`);
    }, 20);
  }

  /** @param {Slot} slot */
  async #stop(slot) {
    const child = slot.child;
    slot.child = null;
    slot.state = 'off';
    slot.lastError = undefined;
    this.#unpublish(slot);
    if (child) await child.close().catch(() => {});
  }

  /**
   * @param {Slot} slot
   * @param {Child} child
   */
  async #relist(slot, child) {
    if (slot.child !== child || slot.state !== 'on') return;
    if (slot.relisting === child) {
      slot.relistAgain = true;
      return;
    }
    slot.relisting = child;
    do {
      slot.relistAgain = false;
      try {
        const tools = await child.listTools();
        if (slot.child !== child) break;
        this.#publish(slot, tools);
        this.notifyToolsChanged();
      } catch (e) {
        this.log.warn(`${slot.name}: re-listing tools failed: ${/** @type {Error} */ (e).message}`, child.secrets);
      }
      // After a failure too: a server can announce a change with every error.
      await new Promise((r) => { setTimeout(r, RELIST_PAUSE_MS).unref(); });
    } while (slot.relistAgain && slot.child === child);
    // A restart in the meantime has its own child, and maybe its own re-list.
    if (slot.relisting === child) slot.relisting = null;
  }

  /** Handlers for requests a child sends to us. @param {Slot} slot */
  #childHandlers(slot) {
    return {
      roots: async (params, extra) => {
        await this.whenClientReady();
        return this.server.listRoots(params, { signal: extra.signal });
      },
      elicit: async (params, extra) => {
        await this.whenClientReady();
        const forwarded = { ...params, message: `[${slot.name}] ${params.message}` };
        return this.server.request({ method: 'elicitation/create', params: forwarded }, ElicitResultSchema, { signal: extra.signal, timeout: NO_CAP_MS });
      },
      elicitationComplete: (params) => {
        if (!this.clientCaps.elicitation?.url) return;
        this.server.notification({ method: 'notifications/elicitation/complete', params })
          .catch((e) => this.log.debug(`elicitation/complete not forwarded: ${e.message}`));
      },
    };
  }

  /**
   * mcp-remote printed a sign-in URL. Tell the person, through the client.
   * @param {Slot} slot
   * @param {Child} child
   * @param {string} url
   */
  #onAuthUrl(slot, child, url) {
    if (slot.child !== child || slot.authUrls.has(url)) return;
    if (slot.state !== 'starting' && slot.state !== 'waiting-for-sign-in') {
      // Only a start may ask the person to sign in; a child cannot raise the prompt later.
      this.log.warn(`${slot.name} asked for a sign-in while ${slot.state}; not shown. Restart it to sign in again.`, child.secrets);
      return;
    }
    slot.authUrls.add(url);
    slot.state = 'waiting-for-sign-in';
    this.log.info(`${slot.name}: waiting for sign-in`);
    void this.#askSignIn(slot, child, url);
  }

  /**
   * @param {Slot} slot
   * @param {Child} child
   * @param {string} url  sent unredacted, to the person only
   */
  async #askSignIn(slot, child, url) {
    await this.whenClientReady();
    if (slot.child !== child) return;
    const caps = this.clientCaps.elicitation;
    // The URL comes from the child, so the prompt is attributed like a child's own elicitation.
    const message = `[${slot.name}] Sign in to ${slot.name} to finish turning it on.`;
    const signal = slot.startAbort?.signal;
    try {
      let r;
      if (caps?.url) {
        const elicitationId = randomUUID();
        slot.urlElicitationId = elicitationId;
        r = await this.server.elicitInput({ mode: 'url', message, url, elicitationId }, { signal, timeout: NO_CAP_MS });
      } else if (caps?.form) {
        r = await this.server.elicitInput({
          mode: 'form',
          message: `${message} Open this link in your browser: ${url}`,
          requestedSchema: { type: 'object', properties: { done: { type: 'boolean', title: 'I have signed in' } } },
        }, { signal, timeout: NO_CAP_MS });
      } else {
        this.log.warn(`${slot.name} needs a sign-in, but the client cannot show a link (no elicitation support); mcp-remote tries to open a browser itself`);
        return;
      }
      if (r.action !== 'accept' && slot.child === child && slot.state !== 'on') {
        this.log.info(`${slot.name}: sign-in declined (${r.action})`);
        slot.lastError = 'sign-in declined';
        slot.state = 'failed';
        slot.child = null;
        this.#unpublish(slot);
        await child.close().catch(() => {});
      }
    } catch (e) {
      if (slot.child === child) this.log.debug(`${slot.name}: sign-in elicitation ended: ${/** @type {Error} */ (e).message}`);
    }
  }

  // ---- proxying ---------------------------------------------------------------------------

  /**
   * @param {any} request
   * @param {any} extra
   */
  async #forward(request, extra) {
    const name = request.params.name;
    const route = this.routes.get(name);
    if (!route) {
      const split = splitExposed(name);
      const slot = split ? this.bySegment.get(split.segment) : undefined;
      // An enabled server without that tool gets the protocol error, not advice to enable it.
      if (slot && slot.state !== 'on') return fail(`${slot.name} is not enabled; call enable with {"name": "${slot.name}"} first`, { state: slot.state });
      throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${redact(name).slice(0, 200)}`);
    }
    const { slot, original, child } = route;
    const params = { ...request.params, name: original };
    const token = request.params._meta?.progressToken;
    /** @type {{signal?: AbortSignal, timeout: number, onprogress?: (p: any) => void}} */
    const opts = { signal: extra.signal, timeout: slot.entry.timeoutMs || NO_CAP_MS };
    if (token !== undefined) {
      opts.onprogress = (p) => {
        extra.sendNotification({ method: 'notifications/progress', params: { ...p, progressToken: token } })
          .catch((e) => this.log.debug(`progress not forwarded: ${e.message}`));
      };
    }
    slot.inFlight++;
    let result;
    try {
      result = await child.call(params, opts);
    } catch (e) {
      // The connection closes only after the child has exited (the transport closes on exit),
      // so a ConnectionClosed error always comes with exited set.
      const transport = /** @type {import('./children.js').ChildProcessTransport} */ (child.transport);
      if (transport.exited) throw new McpError(ErrorCode.ConnectionClosed, `${slot.name} exited during the call`);
      // child.call rejects only with Errors (the SDK's, or the transport's write errors).
      const { code, data } = e instanceof McpError ? e : { code: ErrorCode.InternalError, data: undefined };
      const message = redact(/** @type {Error} */ (e).message.replace(/^MCP error -?\d+: /, ''), child.secrets);
      throw new McpError(code, message, data);
    } finally {
      slot.inFlight--;
    }
    return result;
  }

  // ---- autostart, instructions, shutdown -------------------------------------------------

  /** @param {number} waitMs */
  async autostart(waitMs) {
    // A client may initialize again; its servers run already, or were switched off since.
    if (this.autostartRan) return;
    this.autostartRan = true;
    const names = autostartFor(this.config, this.projectDir).filter((n) => this.slots.get(n)?.entry.policy !== 'deny');
    this.autostarted = names;
    if (!names.length) return;
    this.log.info(`autostart: ${names.join(', ')}`);
    const all = Promise.allSettled(names.map((n) => this.startSlot(/** @type {Slot} */ (this.slots.get(n)))));
    let t;
    await Promise.race([all, new Promise((r) => { t = setTimeout(r, waitMs); })]);
    clearTimeout(t);
  }

  instructionsText() {
    const servers = [...this.slots.values()].map((s) => ({ name: s.name, description: s.entry.description, policy: s.entry.policy, state: s.state }));
    const autostarted = this.autostarted
      .map((n) => /** @type {Slot} */ (this.slots.get(n)))
      .filter((s) => s.state === 'on' && s.child?.instructions)
      .map((s) => ({ name: s.name, instructions: /** @type {string} */ (s.child?.instructions) }));
    return buildInstructions(servers, autostarted, { confirmVia: this.config.confirmVia });
  }

  /**
   * Synchronous: SIGTERM every child's process group, and leave a detached helper that SIGKILLs
   * the groups that are still there after SHUTDOWN_KILL_DELAY_MS. Pidfiles of children whose
   * exit was not seen are kept, so if the helper fails the next start's reaper finishes the job.
   * Used on SIGINT/SIGTERM/stdin end.
   */
  shutdownSync() {
    this.closed = true;
    const pending = [];
    // None of these throw: killNow signals inside a try, and the others only read.
    for (const child of this.children) {
      const pid = child.killNow();
      if (pid) pending.push({ pid, start: processStartTime(pid), file: this.pidFiles?.enabled ? this.pidFiles.file(pid) : undefined });
    }
    killGroupsLater(pending);
  }
}
