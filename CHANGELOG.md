# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## Unreleased

### Fixed

- On Windows, the clean-up of servers left over from an earlier run uses only records in a folder
  that is private to the current user. The patchbay makes its own folder private at startup, and
  discards what was in it if it was not. If that is not possible it keeps no records, stops
  nothing, and says so in its log; a folder that could not be emptied is not used at the next
  start either. A record now also holds the process's creation time, so a reused process id is not
  mistaken for a leftover.
- `import` and `rename-permissions --write` check, on macOS and Linux, that nobody else can change
  the file or replace it through one of the folders above it. If somebody can, the command stops,
  changes nothing and says how to fix it. `~/.claude` can be such a folder on systems
  where new folders are writable by your group. The backup holds exactly what was read, a
  file that an editor saved in the meantime is left alone, and an
  error while writing is one line instead of a stack trace.
- The `examples/write-gate` hook, on POSIX, uses its state directory only when it is a real
  directory that the current user owns and nobody else can write to, keeps it at mode 0700, and
  writes session state through a new temporary file each time. Otherwise it asks every time, and
  the question says why. The default is now `$XDG_RUNTIME_DIR/write-gate/` where that is set,
  and on Windows `%LOCALAPPDATA%\write-gate\`.
- A server whose tool list never ends no longer keeps `enable` waiting for up to 1,000 pages of 60
  seconds each. The whole list gets 60 seconds, 5,000 tools, 8 MiB and 128 levels of nesting. Above
  that the server fails to start with an error that says which, and one that is on already keeps the
  tools it had.
- A server whose tool list goes round in a circle of pages is asked for each page once, and the log
  warns about it. The tools up to there are used, as they were for a server that repeats its last
  page.
- `doctor` gives a server's tool list 60 seconds, as a session does. For a remote server it waited
  longer, and could report a server as good that then failed to start.
- A server that announces a changed tool list every time it is asked for it is asked once a
  second. It used to be asked again at once, without end.
- A long answer from a hosted server is read in one pass. A line of 60 MiB took about 15 seconds,
  in which no other server was served.
- A client that sends `initialize` a second time no longer gets every autostart server twice.
- A session that ends while a server is being switched off no longer leaves that server's process
  running until the next start. The same goes for a process that the server had started and that
  outlives it.
- `doctor` stops the server it is testing when it is interrupted, for example with Ctrl-C.
- The error of a server that crashes at startup quotes the line that names the error. For Node
  servers it was always the last line, `Node.js v24.24.0`.
- A server that crashes just before the patchbay writes to it is reported with its exit code and its
  error, at its start and during a call. Sometimes the message was only `could not start: EPIPE` (#89).
- `import` lists the settings of a server that it could not copy, such as `headersHelper` and
  `oauth`. It used to leave them out without a word.
- The config, and the Claude Code files that `import`, `rename-permissions` and `doctor` read, may
  start with a byte order mark, which some Windows editors write. They were refused as not valid
  JSON.
- Messages such as `Token expired` and `Basic authentication failed` are no longer shown as
  `Token [redacted]` and `Basic [redacted] failed`. A line with the word `authorization` now ends
  at its first `Bearer`, `Basic` or `Token`, with `[redacted]`.
- One answer of more than 10 MiB no longer ends the whole session in clients built on the MCP SDK.
  Every message to the client is measured as it is sent, the patchbay's own answers and the list of
  all tools too. An answer that is longer than 9.5 MiB, or nested too deeply to be sent, is replaced
  by an error. Such a question from a server is refused, and such a notification is dropped. The
  session goes on.
- A server that exits while it starts is shown as failed, also if its tool list still arrived.

### Changed

- A message from a hosted server may be at most 9 MiB long. The limit was 64 Mi characters. A tool
  call whose answer is longer fails with an error that says so, and the server stays on.
- The report of a skipped tool shows at most 128 characters of its name.

## 0.2.0 - 2026-12-26

This version holds fixes only. There is no new command or setting.

### Fixed

- `rename-permissions` now reports a usage error when `--config` is not followed by a path,
  instead of falling back to the default config or treating another flag as a path.
- `import` and `rename-permissions` no longer replace a complete file with a truncated one when
  the disk has room for only part of it. The command now fails and the file stays as it was (#62).
- The write-gate example knows the patchbay's own `enable_confirm` tool. It used to ask about
  every call to it, saying that it could not parse the tool name (#60).
- A tool call whose answer is one line longer than 64 Mi characters now fails with an error that
  says so, when the line shows which call it answers. The call was left open, so it never ended,
  and `disable` and `restart` refused the server while it waited (#61).
- `import` no longer writes nothing when two Claude Code servers have names that differ only in
  case: it keeps the first, and lists the other as skipped with the reason (#63).
- A pidfile whose content is valid JSON but not a record no longer stops the clean-up of the
  servers that an earlier run left behind (#37).

### Changed

- mcp-remote, which the package installs, is 0.17.4 (from 0.15.2).

### New Contributors

- @ImagineNotChetng made their first contribution in #54

## 0.1.2 - 2026-11-18

### Added

- The release workflow attests the Claude Desktop bundle (`.mcpb`) with a build provenance
  attestation; the README's "Verify a release" says how to check it with `gh attestation verify`.

- A Claude Code plugin, `patchbay`, in `plugins/claude-code`: one MCP server that runs
  `npx -y mcp-patchbay@<version>`, with the directory listing fields (icon, documentation,
  support and privacy policy URLs). Its README explains the plugin tool prefix
  `mcp__plugin_patchbay_patchbay__` and what in 0.1.2 still assumes `mcp__patchbay__`.
- `glama.json`, which names the GitHub account that maintains the server's listing in the
  Glama MCP directory.

## 0.1.1 - 2026-11-16

### Added

- Zero-config first run. When the default config, `~/.config/mcp-patchbay/servers.json`, does
  not exist, the patchbay creates it with no servers (`{"version": 1, "servers": {}}`; on POSIX
  the file at mode 600 and, if it has to create it, the directory at mode 700), logs one stderr
  line saying where and how to add servers, and serves its own tools. Before, it exited 78. An existing group- or
  world-writable directory is still refused before anything is written, and a missing
  `--config` or `$MCP_PATCHBAY_CONFIG` file anywhere else is still an error (exit 78).
- A leading `~` or `${HOME}` in `--config` and `$MCP_PATCHBAY_CONFIG` is expanded. An empty
  `--config=` is now a usage error (exit 64) instead of meaning the default.
- MCP Registry listing as `io.github.distronode-corporation/mcp-patchbay`: `server.json`, the
  `mcpName` field in `package.json`, and a release step that publishes it with
  `mcp-publisher` through GitHub OIDC once the npm version is out.
- A Claude Desktop extension bundle, `mcp-patchbay-<version>.mcpb`, built and validated with
  the MCPB CLI, smoke-tested on macOS, Windows and Linux, and attached to each GitHub release.
- PRIVACY.md and a Privacy Policy section in the README: the patchbay collects and sends
  nothing.

### Documentation

- README Quick start: `claude mcp add` comes first and works on its own; adding connectors is
  the next step.

## 0.1.0 - 2026-11-14

### Added

- An MCP server over stdio that hosts configured MCP servers as child processes, with the tools
  `servers`, `enable`, `disable`, `restart` and `info`. Each carries
  `_meta: {"anthropic/alwaysLoad": true}`.
- Policies `allow`, `confirm` and `deny`. `confirm` asks a person through a form-mode
  elicitation, and fails closed when the client has no elicitation support.
- Live tool publishing with `notifications/tools/list_changed`. `enable` waits up to 2 s for the
  client's re-list.
- Proxying:
  - pass-through tool definitions and results, with `outputSchema` not enforced;
  - cancellation and progress (original progress tokens);
  - `roots/list` and elicitation forwarding, and roots `list_changed` fan-out;
  - sampling refused;
  - merging of children's own `list_changed`;
  - a per-server `timeoutMs`.
- Children:
  - full env inheritance with per-entry `env`;
  - a process group per child on POSIX;
  - tolerance of non-JSON stdout;
  - redacted stderr ring buffers;
  - crash isolation;
  - pidfiles, and reaping of leftovers after a crash.
- Remote servers through mcp-remote 0.15.2:
  - header values kept out of argv;
  - `MCP_REMOTE_CONFIG_DIR` at 0700;
  - sign-in detection with a URL-mode elicitation (or a form fallback);
  - the state `waiting-for-sign-in`.
- Autostart per project (`CLAUDE_PROJECT_DIR`), and instructions folded into the patchbay's own,
  capped at 4,096 characters.
- Redaction of tokens, URL query strings, and entries' own env, args and headers in everything
  the patchbay emits.
- CLI: `import` (from a Claude Code config), `doctor`, and `rename-permissions`.
- The `examples/write-gate` PreToolUse hook example, with tests.
- `confirmVia`, a top-level config setting: `"elicitation"` (the default, unchanged behaviour) or
  `"host"`. With `"host"`, `enable` and `restart` refuse to start a `confirm` server and point to
  a new tool, `enable_confirm {name}`. The host's own permission prompt for that tool is the
  person's approval. This makes `confirm` servers usable in clients that do not show form
  elicitation to the person, such as the Claude Code VS Code extension, which answers it
  `decline`. `enable_confirm` refuses `allow` and `deny` servers and is listed only in host mode.
- `import` writes `confirmVia: "host"`.
- `doctor` prints `confirmVia` and warns about Claude Code allow rules that would approve
  `enable_confirm` without asking (the exact name, `mcp__patchbay__*`, `mcp__patchbay`, `*` and
  other wildcards) and about `defaultMode: "bypassPermissions"`, in the user's settings and, with
  `--project <dir>`, the project's. In host mode a warning exits 1. `--no-start` skips starting
  servers.
- `rename-permissions` never writes a rule that matches `enable_confirm`.

### Fixed

- Shutdown no longer orphans children that ignore SIGTERM. A detached helper sends SIGKILL to the
  remaining process groups after 500 ms, without delaying the patchbay's exit. Pidfiles are kept
  until a child's exit is observed, and the startup reaper now escalates to SIGKILL. After a
  crash, the leftover group members also get a SIGKILL follow-up.
- A remote server's `url` is now treated as a secret. The whole url, each path segment, each
  query value and any userinfo (6+ characters) are redacted from `info`, `lastError` and logs.
  mcp-remote logs the url to stderr, and many endpoints carry their key in the path. The url
  is still on mcp-remote's argv (mcp-remote has no other way to take it), which is now
  documented.
- Only mcp-remote children (`url` entries, an `mcp-remote` command, or `npx mcp-remote`) can
  trigger the sign-in prompt, and only while they are starting. The prompt is always labelled
  `[<server>] `. A re-auth request while a server is on is logged instead of prompting. The
  sign-in URL is no longer written to the log, not even in redacted form.
- `rename-permissions` without `--config` now loads the default config (`$MCP_PATCHBAY_CONFIG`
  or `~/.config/mcp-patchbay/servers.json`) and applies server prefixes. Before, deny rules for
  prefixed servers silently stopped matching. Without a config file, it warns that names were
  mapped as they are.
- A `restart` racing a `disable` no longer turns a `confirm` server back on: the disable cancels
  the restart. An `enable` in that window joins the restart instead of showing a prompt whose
  answer was ignored. A crash marks the server `failed` at once (it used to wait 20 ms), so a
  restart right after a crash asks a person again.
- Autostart names that are inherited object keys (`constructor`, `toString`, `__proto__`) are
  now rejected as unknown servers at load time (exit 78); before, they crashed `initialize`.
  The same `hasOwn` check now covers `import --project` and `rename-permissions`' prefix lookup.
  An env key named `__proto__` is now kept as a key instead of being dropped.
- A JSON syntax error in the config, in `import --from <claude.json>`, or in the
  `rename-permissions` settings file is reported as the file path plus line and column. Node's
  parser message quoted the surrounding text, which could include a token.
- Kills can no longer hit an unrelated process through a reused pid. Post-exit cleanup and the
  startup reaper never fall back to signalling a bare pid. Pidfiles now record the process start
  time (Linux, `v: 2`), and the reaper requires it to match and requires the pid to still lead
  its own process group. A pidfile without a start time is not trusted on Linux.
- The config permission check is now complete (POSIX). The file is opened once, `fstat`ed and
  read through that descriptor (no check-then-read race). A group- or world-writable (or
  foreign-owned) parent directory is refused. A symlinked config is accepted only if its target
  and the target's directory pass the same checks. A FIFO is refused without blocking.

### Documentation

- SECURITY-MODEL.md, SPEC.md and README now say exactly what happens to tool results: they are
  parsed with `CallToolResultSchema`, which drops unknown keys inside content blocks and
  rejects unknown content types. The docs no longer claim "unchanged".
- The redaction guarantee now states its 6-character minimum and covers the url. The sign-in
  URL text matches the code.
- README: `npm test` takes about 20 s, not 40 s.
