# Security model

`mcp-patchbay` brokers process execution on behalf of an AI agent. This document says what it
protects, what it trusts, and where its guarantees stop. For the protocol details, see
[SPEC.md](SPEC.md).

## Assets

- **Your machine.** Every hosted server runs as you, with your environment.
- **Credentials.** These live in server `env`, in `headers`, in mcp-remote's OAuth tokens under
  `oauth.configDir`, and in whatever the servers themselves can reach.
- **Your consent.** The meaning of "a person approved this".

## Threat model

Who can do what, and which part of the patchbay stands in their way:

| Actor | What they can do | What stops them |
|---|---|---|
| The agent, wrong or prompt-injected | Call the patchbay's tools with any arguments, as often as it likes, and ask the person to approve things. | It can only name configured servers: no tool adds a server, changes a command or runs anything else. `deny` is final, and `confirm` needs a person (below). |
| A hosted server (a child) | Return any tool result, tool description or instructions; send requests to the client; print anything on stderr; crash or hang. | Its requests are attributed (`[<server>]`) and sampling is refused; its stderr is redacted before the patchbay repeats it; a crash marks only that server `failed`; startup has timeouts, and calls can be capped with `timeoutMs`. What its own code does with your privileges is out of scope (see Known gaps). |
| A remote endpoint behind mcp-remote | Drive mcp-remote's sign-in flow and choose its sign-in URL. | Only mcp-remote, and only while it starts, can raise a sign-in prompt, and the prompt is labelled with the server's name. |
| Another local user | Read the process list, write to shared directories such as `/tmp`. | Header values stay out of argv; the config and its directory are refused when others can write them (POSIX); pidfiles live in a directory private to you (mode 0700, or on Windows an access list with only you in it), and leftovers are killed only when pid, command line hash, process group (POSIX) and start time (Linux and Windows) all match. |

Out of scope: a person who approves a server they should not, permission rules that approve
`enable_confirm` without asking (`doctor` warns about them), and an attacker who can already
write your config or run code as you.

## Trust boundaries

| Party | Trusted? | Why |
|---|---|---|
| The config file | **Yes** | It is your decision about what may run. Because of that, the patchbay refuses (exit 78) a file that is group- or world-writable, or owned by someone other than you or root, or that sits in a directory that is group- or world-writable or owned by someone else (POSIX). A symlinked config is accepted only if its target, and the target's directory, pass the same checks. The file is opened once, and checked and read through that one descriptor. |
| The person at the client | Yes | They answer elicitations, and with `confirmVia: "host"` the host's permission prompt for `enable_confirm`. |
| The MCP client (for example Claude Code) | Yes, for transport and UI | The patchbay relies on it to show elicitations faithfully and to enforce per-tool permission rules. With `confirmVia: "host"` the `confirm` guarantee rests on its permission prompt. |
| The agent (the model) | **No** | It may be wrong, or steered by prompt injection from any content it reads. |
| Hosted servers (children) | **No** | They are third-party code. Their output, tool descriptions, instructions and requests may be hostile. |
| Remote MCP endpoints | No | They are reached through mcp-remote. |

## What the agent can and cannot do

The agent can:

- list the configured servers;
- enable an `allow` server;
- *ask* to enable a `confirm` server;
- disable, restart or inspect a configured server;
- call the tools of servers that are on, subject to the client's own permission rules.

The agent cannot:

- add a server, or change a command, its arguments, env, URL or headers. The config is read once
  at startup, and no tool writes it.
- run an arbitrary command. There is no generic `call` or `exec` tool. A hosted server's tools
  are reachable only under their own names.
- enable a `deny` server, through any path (`enable`, `restart` or autostart). `deny` servers in
  `autostart` are rejected at load time.
- enable a `confirm` server without a person, unless the host's permission settings approve
  `enable_confirm` for it (`confirmVia: "host"` only; see below).

## What `confirm` guarantees

`confirmVia` decides who asks the person. With `"elicitation"` (the default) the patchbay asks,
as described first below. With `"host"` the host asks, as described after that.

- **A person answers.** Before spawning a `confirm` server, the patchbay sends an
  `elicitation/create` request in form mode to the client, with the message
  `Allow the agent to turn on <name> (<description>)?` and one boolean field. The text comes from
  your config, never from the agent.
- **It fails closed.** Only `action: "accept"` with `allow: true` proceeds. Decline, cancel, a
  malformed answer, a timeout, a transport error, or a client that did not declare elicitation
  support all mean "no".
- **It covers every path to a spawn.** `restart` of a server that is off goes through the same
  check. Concurrent enables share one pending question rather than racing past it.
- **Autostart is the documented exception.** Listing a server in `autostart` is your own consent,
  given in the trusted config.

### With `confirmVia: "host"`

- **The host's permission prompt is the approval.** `enable` and `restart` refuse to start a
  `confirm` server and the patchbay never elicits. The only way to start one (autostart aside)
  is the `enable_confirm` tool, and the patchbay treats every call that reaches it as approved.
  So the guarantee rests entirely on the host asking the person before it runs that tool. The
  model cannot answer that prompt; the patchbay cannot see whether it was shown.
- **`enable_confirm` only starts `confirm` servers.** It refuses `allow` and `deny` servers, so a
  prompt for it always means a `confirm` server is about to start, and the prompt shows the
  server name the agent chose. It is annotated `destructiveHint: true`, so a host that
  auto-approves read-only or non-destructive tools still asks.
- **Anything that skips the prompt approves automatically.** In Claude Code that is:
  - the `bypassPermissions` mode;
  - the `dontAsk` mode with the tool allowed;
  - an allow rule that matches `mcp__patchbay__enable_confirm`: the exact name,
    `mcp__patchbay__*`, `mcp__patchbay`, or `*`.

  In any of these, the agent can turn on every `confirm` server without a person, exactly as if
  they were `allow`. `mcp-patchbay doctor` reads your user settings, and a project's with
  `--project <dir>`, and warns (exit 1) about such rules and about `bypassPermissions`. It
  cannot see modes chosen on the command line or in a session. `rename-permissions` never writes
  such a rule.
- **Fails closed where it can.** Everything that decides a refusal (`deny`, unknown names, the
  `enable` refusal) is in the patchbay. With `confirmVia: "elicitation"` the tool is not listed,
  and a call to it is an unknown-tool error.

## What `confirm` does not guarantee

- **It does not vet calls.** Once a server is on, each of its tools is governed only by the
  client's permission rules. If you allow `mcp__patchbay` as a whole, you approve every tool of
  every server the patchbay hosts, including ones you have not yet looked at. Allow individual
  `mcp__patchbay__<server>__<tool>` rules instead (`rename-permissions` helps).
- **It cannot stop the agent from asking.** A prompt-injected agent may ask you repeatedly to
  enable a server. The prompt always names the real server and your own description.
- **It lasts for the session.** Approval covers that server until it is disabled, crashes, or the
  patchbay exits. A later `restart` of a server that is on does not ask again. A `disable` that
  arrives while that restart is stopping the old child cancels it, so the server stays off. A
  crash marks the server `failed` as soon as the exit is observed, so a restart after that asks
  again.
- **It trusts the client's UI.** The guarantee is only as strong as the client's elicitation UI
  (or, with `confirmVia: "host"`, its permission prompt and your permission rules) and the
  person's attention.

## Prompt injection

Tool descriptions and server instructions from children pass through to the agent unchanged
(apart from the tool's `name`). Tool results pass through **unsanitised**, but not byte for byte.
They are parsed with the SDK's `CallToolResultSchema` (SDK 1.32.2), as any SDK client would parse
them:

- unknown top-level keys and `_meta` are kept;
- unknown keys inside a content block, inside its `annotations` and inside an embedded
  `resource` are dropped;
- a content block of an unknown `type` makes the whole call fail with a JSON-RPC error instead
  of a result;
- a missing `content` becomes `[]`.

None of this is a security filter. The patchbay does not, and cannot, sanitise content
semantically. Treat a hosted server exactly as you would treat it if it were connected directly.

Two specific mitigations:

- **Elicitations from children are attributed.** They are forwarded to you with the message
  prefixed `[<server>] `, so a child cannot pass its request off as the patchbay's own
  confirmation. The answer goes only to that child.
- **Only mcp-remote can trigger a sign-in prompt, and only while it starts.** The sign-in line
  detector runs only for `url` entries and for commands that are mcp-remote (including
  `npx mcp-remote`), and only while the server is `starting` or `waiting-for-sign-in`. The
  prompt is labelled `[<server>] `. So another child cannot show a patchbay "Sign in" prompt with
  a link of its choosing, and an mcp-remote child that is already on cannot raise one later. A
  url-mode elicitation still carries a URL chosen by the remote endpoint's sign-in flow; check
  the host before you sign in.
- **Sampling is refused.** `sampling/createMessage` from children is refused, so a hosted server
  cannot drive your model through the patchbay.

## Child environment

- **What a child gets.** A stdio child runs with `{...the patchbay's env, ...that entry's env}`,
  the same as Claude Code. Variables such as `PATH`, `HOME`, `DISPLAY` and
  `CLAUDE_PROJECT_DIR` therefore reach it. That means **every child sees every secret in the
  patchbay's own environment**. Keep secrets in the specific entry's `env`, not in the
  environment the patchbay is launched with.
- **Isolation between entries.** One entry's `env` is never given to another child.
- **Remote children.** mcp-remote additionally gets `MCP_REMOTE_CONFIG_DIR`, plus the header
  values as `MCP_PATCHBAY_HEADER_<n>` variables. Header values are kept **out of argv**, because
  argv is readable by other local users through `ps` or `/proc`. The environment of a process is
  readable only by the same user (and root).
- **The url is visible in the process list.** mcp-remote accepts the server url only as
  a command-line argument, so the `url` of a remote entry *is* on argv. Any local user can read
  it with `ps`. If your endpoint carries its key in the url (`https://host/s/<token>/mcp` or
  `?key=…`), that key is exposed to the other users of the machine. Prefer an endpoint that
  takes the key in a header. The patchbay's own output redacts the url (see Redaction).
- **Process groups.** Children are detached into their own process group on POSIX. When the
  patchbay stops, each group is sent SIGTERM synchronously. A detached helper sends SIGKILL to
  any group still there 500 ms later. The pidfiles stay until the exit is seen, so a child that
  survives both is reaped (SIGTERM, then SIGKILL) at the next start.

## OAuth tokens

- **Where they live.** Remote servers sign in through mcp-remote. Its tokens are stored
  under `oauth.configDir` (default `~/.config/mcp-patchbay/oauth`), which the patchbay creates at
  mode 0700.
- **The sign-in URL.** It is sent **unredacted** to the person, in a URL-mode elicitation, or in a
  form-mode message when URL mode is unavailable, because the sign-in needs it. The patchbay
  itself never writes it to its logs, errors, or `servers` and `info` output. The patchbay's
  log line says only that a sign-in is pending. mcp-remote's own stderr lines, which contain
  it, are kept in the redacted stderr ring buffer (`info.stderrTail`), so query parameters such
  as `state` and `code_challenge` show as `?[redacted]`. With `MCP_PATCHBAY_DEBUG=1` those
  redacted lines are also copied to the patchbay's stderr.
- **What mcp-remote does.** mcp-remote itself tries to open a browser. It also listens on a local
  callback port during sign-in.

## Redaction

Everything the patchbay itself produces about a child is redacted before it leaves the process:
stderr ring buffers, logs, `lastError`, `servers` and `info` output, doctor output, and error
messages relayed from children.

- **Patterns.** URL query strings and userinfo, `Bearer`/`Basic` credentials, `key=value` for
  token-like keys, `sk-…`, `ghp_…` and similar prefixes, `github_pat_…`, `xox…-`, AWS key ids,
  JWT-shaped strings, hex runs of 32 or more characters, and mixed-case base64 runs of 40 or more.
- **Exact values.** The entry's own env values, args and header values, and for remote entries
  the url (whole, each path segment, each query value, any userinfo), are replaced by
  `[redacted]`, but **only those 6 characters or longer**. The real guarantee is this: an env
  value, arg, header value or url part of 6+ characters never appears verbatim in the patchbay's
  errors, logs, `servers`/`info`/`enable` output or doctor output. Shorter values (a 5-character
  PIN, a short path segment such as `/mcp`) are not scrubbed. They pass through when a child
  prints them, unless a pattern above happens to match. Encoded forms (base64, URL-encoded
  except in the url itself, split across lines) are not matched either.
- **Not redacted:** tool results, tool lists and child instructions. They are the hosted server's
  own content, and changing them would break servers. A server that prints its own secret in a
  tool result discloses it, exactly as it would when connected directly.

Redaction is pattern-based. It reduces accidental disclosure; it is not a guarantee against a
child deliberately leaking data.

## Process and file hygiene

- Logs go to stderr only. stdout carries only MCP messages.
- Pidfiles live in `${XDG_RUNTIME_DIR or tmp}/mcp-patchbay-<uid>/`, at mode 0700 (on Windows,
  with an access list that names only you). The patchbay refuses a directory it does not own, and
  then keeps no pidfiles. Pidfiles hold a SHA-256 of the child's command line, not
  the command line itself.
- At startup, leftovers are killed only if their owning patchbay is gone **and** the pid still
  runs the recorded command line **and** (POSIX) it still leads its own process group **and** (Linux
  and Windows) it has the recorded start time. On POSIX only the process group is signalled, never
  a bare pid.
  This avoids killing a process that reused the pid. On macOS a reused pid that runs
  the identical command line as its own group leader would still match.
- `import` writes its output at 0600, and backs up any file it replaces.
- `rename-permissions` keeps the file's mode, and backs it up before writing.
- On POSIX both write only where nobody but you and root can change the file, or replace it through
  one of the directories above it. Otherwise they stop before writing anything.
- Neither prints env or header values.

## Known gaps

- On Windows, there are no config-permission checks, children are not process-group leaders,
  and tree kills are asynchronous (`taskkill`).
- A hosted server can still do anything its own code does, with your privileges. The patchbay
  limits *which* servers run, not *what they do*.
- Configuration mistakes are yours. A `policy: allow` server that can write files can be enabled
  by the agent without asking.

## Secure design principles applied

- **Least privilege.** The agent gets five small tools (six with `confirmVia: "host"`) and no
  generic call or exec tool (`server.js`; `test/enable.test.js`). A child gets the patchbay's
  environment plus its own entry's `env`, never another entry's (`test/isolation.test.js`).
  Files the patchbay writes are private: the starter config at 0600, its pidfile and OAuth
  directories at 0700. On Windows only the pidfile directory is made private.
- **Fail closed.** Only an explicit accept with `allow: true` turns on a `confirm` server;
  decline, cancel, a malformed answer, a timeout or a client without elicitation all mean no
  (`test/enable.test.js`). A config that others can write, has an unknown key, or names an
  unknown server is refused at startup (`config.js`; `test/config.test.js`).
- **Complete mediation.** Every path that can start a server, `enable`, `restart` and
  `enable_confirm`, goes through the same policy check, and concurrent enables share one pending
  question (`test/host-confirm.test.js`; an enable racing a restart joins it, `test/restart-race.test.js`).
- **Economy of mechanism.** Plain JavaScript, no build step, three runtime dependencies pinned
  exactly, a config read once and never written by the server ([DECISIONS.md](DECISIONS.md)).
- **Separation of trust.** The decision about what may run lives in the trusted config; the
  untrusted agent can only pick a name from it.

## Common weaknesses countered

Mapped to the CWE Top 25 and the OWASP Top 10. Each line names the mechanism and the tests that pin it.

| Weakness | How it is countered | Tests |
|---|---|---|
| OS command injection (CWE-78) | Children are spawned from the config's `command` and `args` as an argument vector with `shell: false` (`children.js`); the agent never supplies a command or an argument. | `test/enable.test.js`, `test/config.test.js` |
| Improper input validation (CWE-20) | The config is validated against a strict schema (unknown keys refused with their path); server names and prefixes follow `[A-Za-z0-9_-]`, and tool calls must name an exposed tool. | `test/config.test.js`, `test/naming.test.js`, `test/enable.test.js` |
| Missing authorization (CWE-862) | `deny` servers cannot be started by any path; `confirm` servers need a person; `enable_confirm` refuses `allow` and `deny` servers. | `test/enable.test.js`, `test/host-confirm.test.js`, `test/doctor.test.js` |
| Prototype pollution (CWE-1321) | Inherited object keys are not server names, and an env key named `__proto__` stays a plain key. | `test/config.test.js` |
| Insecure permissions and link following (CWE-276, CWE-59) | The config and its directory are refused when group- or world-writable or owned by someone else, a symlink is followed only to a target that passes the same checks, and the first run does not follow a dangling symlink (POSIX). | `test/config.test.js`, `test/first-run.test.js`, `test/fsutil.test.js` |
| Exposure of secrets (CWE-200, CWE-532, CWE-214) | Everything the patchbay emits is redacted (patterns plus the entry's own values); header values are kept out of argv; pidfiles hold a hash of the command line. | `test/redact.test.js`, `test/auth.test.js`, `test/isolation.test.js` |
| Inefficient regular expressions (CWE-1333) | The redaction patterns are bounded, and a test pins linear time on long inputs. | `test/redact.test.js` |
| Signalling the wrong process (CWE-283, pid reuse) | Leftovers are killed only by process group (POSIX), and only when owner, command line hash, process group and start time (Linux and Windows) match. | `test/lifecycle.test.js` |
| Resource exhaustion by a child (CWE-400) | Startup timeouts, limits on one message from it (9 MiB), on one message to the client (9.5 MiB) and on a tool list (60 s, 5,000 tools, 8 MiB, 128 levels of nesting), a pause of 1 s between re-lists, an optional per-server call cap (`timeoutMs`, off by default), a stderr ring buffer of the last 20 lines, and no automatic restarts. | `test/children.test.js`, `test/server.test.js`, `test/proxy.test.js`, `test/redact.test.js`, `test/isolation.test.js` |
| Confused deputy through a child (CWE-441) | Child elicitations are prefixed `[<server>]`, sign-in prompts come only from mcp-remote while it starts, and sampling is refused. | `test/proxy.test.js`, `test/auth.test.js` |
| Path traversal (CWE-22) | The agent never supplies a path; every path comes from the trusted config or the patchbay's own directories. | |
| Deserialization of untrusted data (CWE-502) | Only JSON is parsed (the config, Claude Code's files, MCP messages through the SDK's schemas), into plain data. | `test/config.test.js`, `test/import.test.js` |

## Reporting a vulnerability

Please use **GitHub private vulnerability reporting** on the repository: the **Security** tab,
then **Report a vulnerability**. Do not open a public issue for security problems.

Include the version, your OS, a minimal config (with synthetic names and values), and steps to
reproduce.
