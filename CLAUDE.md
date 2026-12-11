# Repository notes

`opencode-clm` ports [pi-clm](https://github.com/lolipopshock/pi-clm) to OpenCode.
`PORTING.md` maps upstream modules to this repository and records intentional differences.

The plugin targets OpenCode 2 only (`engines.opencode >=2.1`): `index.ts` exports
`{ id, setup }` and `src/v2.ts` wires OpenCode 2's hooks. Types come from the
`@opencode/plugin` 2.x dev dependency. `tui.ts` (`exports["./tui"]`, loaded from the same
`plugins` entry) is the TUI plugin: the `/clm` panel in `src/tui/`, which talks to the server
over a plugin RPC channel (`src/channel.ts`, served by `src/channel-server.ts`). The core still uses the
`{ info, parts }` message shape that `src/opencode-v2.ts` converts to and from.

The overflow guard is retired: new sessions leave tool results in context, and legacy `guard`
and `CLM_OVERFLOW` settings are ignored. Automatic CLM compaction prompts for a mirror edit
near OpenCode's threshold and stops prompting after four requests without an accepted edit.

`.agents/skills/sync-pi-clm/SKILL.md` guides upstream syncs. Its `upstream.sha` file records
the last incorporated pi-clm commit. A local weekly timer invokes the skill through
the ChatGPT-signed-in Codex CLI with a Luna orchestrator and builder plus a Sol reviewer;
the timer itself is not in this repo.
