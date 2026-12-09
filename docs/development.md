# Development

Bun 1.2 or later; the TUI e2e tests need Bun 1.3.14 or later (`Bun.spawn` with a
pseudo-terminal). `zod` is the only runtime dependency. `@opencode/plugin` (2.x) is a dev
dependency for its types; OpenCode 2 provides the plugin runtime and `@opentui/core` to the
TUI side. `@opentui/core` and `@xterm/headless` are dev dependencies for the TUI tests.

```sh
bun install --frozen-lockfile
bun run check      # tsc --noEmit + bun test
```

## Checks

- `bun test`: unit tests, including the `/clm` text pages (`test/panel`) and the OpenCode 2
  hooks driven through `setup` with a fake context (`test/v2-harness.ts`).
- `bun run typecheck`: `tsc --noEmit`.
- `scripts/smoke.sh`: offline, no model. Checks the `npm pack` file list and that `zod` is
  the only runtime dependency. It starts `opencode serve` and reads `/api/plugin`,
  `/api/command` and `/api/skill` to check that the plugin is active and registers `/clm`,
  `/clm-compact` and the clm-context skill: from the checkout, from an offline
  `npm install` of the tarball, and from OpenCode installing the tarball itself. A bare
  tarball without `zod` must fail to load. `--strict` turns skips into failures; the install
  steps need `zod` in the npm cache.
- `bun run test:e2e`: `test/e2e` against the real `opencode` binary (`OPENCODE_BIN`
  overrides it; `OPENCODE_CLM_E2E_KEEP=1` keeps the temp tree). Each case gets temporary
  HOME and XDG directories and a scripted OpenAI-compatible mock server, so your OpenCode
  config stays untouched.
  - `clm.e2e.test.ts`: command registration, the mirror re-rendered each turn, an
    accepted edit reaching the next request, a `shrink` gate refusal, budget nudges,
    auto-compaction with pins, receipts, the observation cap, and resuming a session with
    `opencode run --session`. Not covered: the overflow guard, the continuity tools and a
    manual `/compact`.
  - `tui.e2e.test.ts`: the TUI in a pseudo-terminal on a session with an accepted edit:
    `/clm` opens the panel, page switching, the edits page diff, a budget change from the
    settings page landing in `overrides.json`, and typed `/clm` subcommands handled with no
    model request. The driver runs `opencode --standalone -s <id>` in a pty and replays it
    into `@xterm/headless`.
  - `tui-surfaces`, `tui-complete` and `attach`: the footer and settings details, Tab
    completion, and the panel under `opencode --server <url>` reading the server's data
    through the RPC channel.

No automated test calls a model.

## Running a checkout in OpenCode

OpenCode 2 loads a local plugin only from a directory; a file path logs
`configured plugin path must be a directory` and skips the plugin. Name the checkout, and
OpenCode resolves `index.ts` through `package.json`. Edits apply on the next OpenCode start:

```jsonc
// opencode.json
{ "plugins": [{ "package": "file:///path/to/opencode-clm" }] }
```

The e2e harness (`test/e2e/harness.ts`) uses the same form.

## CI

`ci.yml` runs on pull requests and pushes to `main`: frozen install, typecheck,
`bun test`, `npm pack --dry-run`, `scripts/smoke.sh --strict` and `bun run test:e2e`
against `@opencode/cli@2.2.6`. `codeql.yml` runs CodeQL.

`.agents/skills/sync-pi-clm/SKILL.md` describes upstream syncs. The local weekly timer runs
the ChatGPT-signed-in Codex CLI with a Luna orchestrator and builder, then a Sol
reviewer, and leaves a tested local branch. The timer and its runner are under the user's home
directory, outside this repository. Review and merge the branch before the next sync.

## Commits

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org)
(`feat:`, `fix:`, `docs:`, `ci:`, `test:`, `refactor:`, `chore:`; `!` for breaking
changes). `pre-commit install` adds a commit-msg hook that checks them.

## Releasing

[git-cliff](https://git-cliff.org) (`cliff.toml`) derives the version from the commits
since the last tag: `feat` bumps minor, other commits except `chore` and `style` bump
patch, and a breaking change bumps minor below 1.0.0.

1. Actions → "Prepare release" → Run workflow on `main` (tick `dry_run` to preview). It
   bumps `package.json` if needed, commits `chore(release): vX.Y.Z`, tags, pushes and
   dispatches "Release".
2. "Release" checks the tag against `package.json`, runs CI on the tag, publishes to npm
   through trusted publishing (OIDC with provenance, no token), then creates the GitHub
   Release with git-cliff notes.

Preview locally with `git-cliff --bumped-version` and `git-cliff --unreleased --strip header`.
Users then install with `opencode plugin opencode-clm`; the tarball holds the TypeScript
sources (OpenCode loads them directly), the skills, the steering brief, the README and
CHANGELOG.md. Release notes from 0.1.1 on live in GitHub Releases; CHANGELOG.md holds 0.1.0.
