# Contributing

Thank you for helping. Some ground rules keep the patchbay small and trustworthy.

New here? Issues labelled [good first issue](https://github.com/distronode-corporation/mcp-patchbay/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) are small, well scoped and need no access beyond this repository.

## Principles

- **No generic call or exec tool, ever.** The patchbay's own tool surface is `servers`, `enable`,
  `disable`, `restart` and `info`, plus `enable_confirm` with `confirmVia: "host"`.
- **Fail closed.** Anything about consent (`confirm`, elicitation) must refuse when in doubt.
- **The naming contract is public.** Changes to how tool names are formed (see the README) are
  breaking changes.
- **Runtime dependencies are pinned exactly.** Today they are `@modelcontextprotocol/sdk`, its
  `zod` peer, and `mcp-remote`. Adding one needs a very good reason, written down in
  `DECISIONS.md`.
- **Plain JavaScript with JSDoc types, ESM, no build step.**
- **stdout is for MCP only.** Log to stderr, through `src/log.js`, which redacts.

## Setup

The patchbay runs on Node 22 or later; working on it needs Node 22.12 or later, which c8
(the coverage tool) requires.

```sh
npm ci
npm run lint
npm test
npm run test:coverage   # the suite under c8: this system's share of the coverage
python3 -m unittest discover -s examples/write-gate -v
```

The tests use `node:test` and spawn real processes: the patchbay itself, a fake MCP server in
`test/fixtures/fake-server.js`, and the real mcp-remote against a local HTTP server. They take
about 40 seconds.

## Style

Code follows oxlint's `correctness` rules (oxlint's own rules and its ports of the ESLint and
unicorn rules, for code that is outright wrong), configured in `.oxlintrc.json`, plus the
principles above. Formatting follows `.editorconfig`. CI runs `npm run lint` (warnings fail it
too) in every test job, and a pull request that fails it does not merge. A rule is never switched
off for one line to make a change pass; fix the code, or argue for changing the config in the
pull request.

## Tests

- A pull request that adds or changes functionality adds tests for it to the automated suite, and
  a bug fix adds a test that fails without the fix.
- Coverage of `src/` is 100% of lines, statements, branches and functions, per file, and CI
  fails below it (the floors in `.c8rc.json`). Each system takes its own platform branches, so
  no single run reaches 100: every CI test leg records V8 coverage
  (`scripts/v8-coverage.mjs collect`), and the `coverage` job merges all six legs and checks
  them with c8. `npm run test:coverage` shows your own system's share. A branch no system can
  reach is dead code and is deleted; never lower a floor, exclude a file or add a coverage
  pragma to get a change through.
- The tests run with `--throw-deprecation`, so a call to a deprecated Node.js API fails them.
- Tests that rely on POSIX process groups or signals are skipped on Windows, with a reason.
- A flaky test is a bug. Fix the cause. Do not add retries or loosen assertions.

## Changes

- Update `SPEC.md` when behaviour changes, and `CHANGELOG.md` for anything user-visible.
- Use only synthetic examples: `example-files`, `https://mcp.example.com/mcp`, `/path/to/...`.
  Never include real hosts, account ids, tokens or names.
- Security issues go through private vulnerability reporting (see `SECURITY.md`), not public
  issues.

## Dependencies

Runtime dependencies are pinned exactly in `package.json` and locked in `package-lock.json`,
which CI installs with `npm ci`; [DECISIONS.md](DECISIONS.md#dependencies) says why each one is
there. Dependabot proposes npm and GitHub Actions updates weekly, once a release is 14 days old
(a security update skips that wait once a fixed version exists). `audit.yml` runs `npm audit` and
OSV-Scanner, and `supply-chain.yml` runs GitHub's dependency review. Choosing, pinning and
tracking a dependency follows the organization's
[dependency policy](https://github.com/distronode-corporation/.github/blob/main/GOVERNANCE.md#dependencies).

## Commits and pull requests

By opening a pull request you agree that your contribution is licensed under the Apache License,
Version 2.0, as section 5 of that licence describes.

Every commit carries a [Developer Certificate of Origin](https://developercertificate.org/)
sign-off: a `Signed-off-by:` line that matches the commit author's name and email exactly,
apart from letter case. A plain `git commit -s` writes one from your git `user.name` and
`user.email`, so it matches when those are the author's; when they differ, the `dco` check
fails. A commit someone else wrote needs their sign-off, not yours. It certifies that you wrote
the change, or otherwise have the right to submit it under the project's licence. The `dco`
check fails a pull request with a commit that lacks one; to fix your own commits, set
`user.name` and `user.email` to yours and run
`git commit --amend --no-edit --allow-empty -s --reset-author` for the last commit, when it is
the only one without a sign-off, or, when every commit on the branch is yours and none is a
merge, fix them all, where `<base>` is the base commit the failed check prints: run
`git fetch https://github.com/distronode-corporation/mcp-patchbay.git <base>` (with
`--unshallow` after `fetch` if your clone is shallow), then
`git rebase --reapply-cherry-picks --empty=keep --exec 'git commit --amend --no-edit --allow-empty -s --reset-author' <base>`
(it keeps a commit even when its patch is already upstream, resets the author of every commit
it replays, and drops merge commits with any change made inside one), then
`git push --force-with-lease`. Dependabot's commits in its own
pull requests are exempt, and so is a merge commit that only joins its parents, as GitHub's
"Update branch" makes. The organization's
[CONTRIBUTING.md](https://github.com/distronode-corporation/.github/blob/main/CONTRIBUTING.md#sign-off-developer-certificate-of-origin)
has the details.

Documentation moves with the code: a pull request that changes behaviour changes the README,
`SPEC.md` or `SECURITY-MODEL.md` that describes it in the same pull request. A known mismatch
between the docs and the code is a bug; open an issue for it.

The project's roles, and how a change is accepted, are in the organization's
[GOVERNANCE.md](https://github.com/distronode-corporation/.github/blob/main/GOVERNANCE.md).

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).
