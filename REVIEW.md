# Review instructions

Failure in mcp-patchbay means a `deny` server starts, a `confirm` server starts without a person's yes, or a hosted server's credential reaches the agent or a log. That's always Important.

- A claim about behavior needs a file and a line as evidence.
- If a bug is part of a pattern, say so, so every case gets fixed.
- When the policy gate (`src/server.js`) or redaction (`src/redact.js`) changes, check that confirm still waits for the person and deny never starts.
- Read SECURITY.md before judging anything security-shaped; it states what this repo protects.
- Skip lockfiles and anything CI already checks.
- Style and naming are a Nit. Report five of those at most.
