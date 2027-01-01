---
name: sync-pi-clm
description: Port recent commits from lolipopshock/pi-clm into opencode-clm with separate Claude builder and reviewer passes. Use for upstream parity checks and syncs.
---

# Sync pi-clm

This repository ports [pi-clm](https://github.com/lolipopshock/pi-clm) to OpenCode.
`PORTING.md` maps upstream files and records intentional differences. `upstream.sha`
contains the last upstream commit incorporated on this branch.

Fetch upstream and inspect every commit in `upstream.sha..HEAD`, including its diff.
Record which commits need a port and why any Pi-only changes do not apply.

Use separate Claude passes, each a fresh session. The runner gives them file tools only: no
shell, no web, and nothing outside the worktree. It puts its inputs in `.pi-clm-sync/`.

1. **Orchestrator, read-only.** Inspect every upstream commit, map each change through
   `PORTING.md`, and write a concrete build plan. Identify Pi-only work and the tests that
   would prove the port. Hand that plan to the builder.
2. **Builder.** Port the applicable behavior, tests, and documentation.
   Match upstream semantics while respecting OpenCode's architecture and MIT-only
   wording. Keep the change focused; avoid generic abstractions, speculative features,
   duplicated helpers, filler comments, and docs unsupported by the code.
3. The runner runs `bun run check`. If it fails, the builder gets one repair pass.
4. **Reviewer, read-only.** Independently compare every upstream commit
   with the port and review the local diff. Look for missed behavior, regressions,
   weak tests, needless code, and inaccurate documentation. Report concrete findings
   with file and line references. Approve only when the port is faithful and focused.
5. Give findings to the builder for one repair pass, rerun `bun run check`, and have a new
   reviewer review the result. If material findings remain, leave the worktree for review
   and do not advance the baseline.
6. **Orchestrator, read-only.** Reconcile the plan, tests, and the final
   review. Advance the baseline only if every upstream commit has an explained outcome
   and the reviewer approved. Summarize the result for the human reviewer.

Update `PORTING.md`, `README.md`, and `CLAUDE.md` when their facts change. Advance
`upstream.sha` only after the checks and the review pass. Leave the result for human
review; do not publish or merge automatically. If separate model passes are unavailable,
say so and do not mark the sync complete.
