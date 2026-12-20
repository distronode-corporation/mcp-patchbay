# Review instructions

Failure in mcp-patchbay means a `deny` server starts, a `confirm` server starts without a person's yes (an `autostart` entry is that yes), or patchbay itself puts a hosted server's credential in its output or a log. That's always Important. These are examples, not the whole list.

- A claim about behavior needs a file and a line as evidence.
- If a bug is part of a pattern, say so, so every case gets fixed.
- When the policy gate (`src/server.js`) or redaction (`src/redact.js`) changes, check that confirm still waits for the person, autostart stays the only exception, and deny never starts.
- Read SECURITY.md and SECURITY-MODEL.md before judging anything security-shaped; they state what this repo protects.
- Skip lockfiles (but flag a new package, a changed source or integrity, or an install script in one), and findings that only repeat what a CI check already reports.
- Style and naming are a Nit. Report five of those at most.
