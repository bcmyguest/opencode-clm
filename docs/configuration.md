# Configuration

Everything is optional; with no configuration, the budget is 50% of the model window minus
its output limit (32,000 tokens while the window is unknown), so CLM steps in only once the
context is large. The edit gate is `fit`, and the overflow guard and the reminders (at 25,
50 and 75% and at budget − reserve) are on.

Plugin options in `opencode.json` set the defaults for every session; an environment
variable applies where the option is absent. `/clm config` prints them and
`/clm config <setting> <value>` changes one for the current session.
Those changes are saved in `overrides.json` in the session directory
(`<mirrorDir>/clm-<session id>/`), so they survive a restart; they apply from the next
request, and `/clm config reset` drops them.

```json
{ "plugins": [{ "package": "opencode-clm", "options": { "budget": "64k", "gate": "shrink" } }] }
```

## Settings

`/clm config <setting> <value>` changes one setting; `/clm config <setting>` shows it;
`/clm budget [value]` is short for `/clm config budget [value]`, and `/clm on|off` for
`/clm config editing on|off`.
Values keep their case (paths), names do not. Relative paths resolve against the project.

| setting          | what it controls                                                                                         | `/clm config` values                                          | default     |
|------------------|----------------------------------------------------------------------------------------------------------|---------------------------------------------------------------|-------------|
| `editing`        | whether the session renders the mirror and applies the model's edits; same as `/clm on` and `/clm off`   | `on`, `off`                                                   | `on`        |
| `budget`         | token budget the reminders, the edit gate and the overflow guard measure against, system prompt and tool schemas included | `50%` (1–100% of the model window), `32k`, `1.5m`, `32000`, or `window` | `50%`       |
| `reserve`        | generation headroom kept below the budget; the last reminder and the guard act at budget − reserve       | `2048`, `2k`                                                  | `2048`      |
| `reminders`      | budget fractions at which a `[CLM BUDGET]` note reaches the model; `off` also drops the budget − reserve one | `25/50/75%`, `50/75/90%`, `75/90%`, `90%`, `off`           | `25/50/75%` |
| `reminder-cooldown` | after an accepted edit, percentage reminders wait until the context grows by this share of the budget (see Notes); alias `cooldown` | `10%`, `0.1`, `25%`, `off` | `10%` |
| `gate`           | edits that grow the context: `fit` accepts them within budget − reserve, `shrink` never, `none` without a check | `fit`, `shrink`, `none`                                  | `fit`       |
| `guard`          | overflow guard: above budget − reserve, withhold the oldest tool results                                 | `on`, `off`                                                   | `on`        |
| `compaction`     | OpenCode's automatic compaction: `auto` keeps requests below its threshold; `on` leaves the threshold in play; `off` has no effect (see Notes) | `auto`, `off`, `on`                                       | `auto`      |
| `cap`            | max characters kept per tool result (head + tail), at least 200                                          | `10k`, `10000`, `10k:0.5` (head fraction), `off`              | off         |
| `steering`       | markdown file with your context-management strategy, appended to the system prompt                      | `house` (the bundled `steering/house-brief.md`), a path, `none` | none      |
| `mode`           | `edit`: the model edits its context through the mirror; `notices-only`: budget notices and the guard without a mirror or edits (see Notes) | `edit`, `notices-only` (alias `notices`) | `edit` |
| `one-tool`       | run only the first tool call of each model response; later ones fail with a note to repeat them          | `on`, `off`                                                   | `off`       |
| `trailer`        | end each successful tool result with `[context: ~N of B tokens after this result]`                      | `on`, `off`                                                   | `off`       |
| `compact-prompt` | markdown template `/clm-compact` sends instead of the built-in prompt                                    | a path, `default`                                             | built in    |
| `reasoning`      | show the assistant's reasoning in the mirror                                                             | `on`, `off`                                                   | `on`        |

## Plugin options and environment variables

These are read once, when the plugin loads. A plugin option wins over its environment
variable; an empty variable counts as unset. A value the parser does not accept stops the
plugin from loading, with a message naming the setting. Flags accept `true`/`false`,
`1`/`0`, `on`/`off` and `yes`/`no`.

| option           | variable              | accepted values                                                                                      | sets             |
|------------------|-----------------------|------------------------------------------------------------------------------------------------------|------------------|
| `enabled`        | `CLM_ENABLED`         | a flag (default on); `false` registers no hooks, and `/clm config editing on` cannot override it     | —                |
| `budget`         | `CLM_BUDGET`          | a percentage of the model window, `1%` to `100%` (default `50%`); tokens, e.g. `32000`, `32k`, `1.5m`; `window` for the whole model window | `budget` |
| `reserve`        | `CLM_RESERVE`         | tokens, e.g. `2048` or `2k`                                                                          | `reserve`        |
| `remindAt`       | `CLM_REMIND_AT`       | fractions or percentages separated by commas, spaces or `/`, e.g. `0.25,0.5,0.75` or `25/50/75%`; `off` or `none` for no reminders | `reminders` |
| `reminderCooldown` | `CLM_REMINDER_COOLDOWN` | a share of the budget between 0 and 1, as a percentage or fraction, e.g. `10%` or `0.1` (default `10%`); `off`, `none` or `0` for no cooldown | `reminder-cooldown` |
| `gate`           | `CLM_EDIT_GATE`       | `fit`, `shrink` or `none`                                                                            | `gate`           |
| `guard`          | `CLM_OVERFLOW`        | `withhold`, `on` or `true`; `off` or `false`                                                         | `guard`          |
| `compaction`     | `CLM_NATIVE_COMPACTION` | `auto`, `off` or `on`                                                                              | `compaction`     |
| `oneTool`        | `CLM_ONE_TOOL_PER_TURN` | a flag (default off)                                                                               | `one-tool`       |
| `trailer`        | `CLM_SIZE_TRAILER`    | a flag (default off)                                                                                 | `trailer`        |
| `mode`           | `CLM_MODE`            | `edit` (default) or `notices-only`; `notices` is accepted for `notices-only`                         | `mode`           |
| `observationCap` | `CLM_OBSERVATION_CAP` | a number of characters, e.g. `10000` (no `k`), or `10000:0.5` with the head fraction (default 0.8); `off` or `0` | `cap` |
| `steering`       | `CLM_STEERING`        | a path to a markdown file, or `house`; `none` or `off`                                               | `steering`       |
| `compactPrompt`  | `CLM_COMPACT_PROMPT`  | a path to a markdown template; `default`, `none` or `off` for the built-in prompt                    | `compact-prompt` |
| `reasoning`      | `CLM_REASONING`       | a flag (default on)                                                                                  | `reasoning`      |
| `mirrorDir`      | `CLM_MIRROR_DIR`      | parent of the session directories (default `<project>/.opencode/clm`)                                | —                |
| `estimateFactor` | `CLM_ESTIMATE_FACTOR` | a number from 1 to 4 (default 1): a multiplier on the size estimate (dense data: `2`)                | —                |
| `dumpRequests`   | `CLM_DUMP_REQUESTS`   | a flag (default off): write each transformed request to `<session dir>/requests/nN.json`             | —                |
| `skill`          | —                     | a flag (default on): register the `clm-context` skill                                                | —                |
| `commands`       | —                     | a flag (default on): register `/clm` and `/clm-compact`                                              | —                |

## Notes

- **Budget.** The budget counts the whole request, OpenCode's system prompt and tool
  schemas included; `/clm status` shows their measured size. A percentage budget is that
  share of the model window minus its output limit, and 32,000 tokens while the model
  window is unknown (`window` then has no budget until the window is known). The model's
  limits reach the plugin one request late, so the first request after a restart reads the
  fallback; on that request the overflow guard withholds nothing, the fit gate accepts any
  size, reminders stay silent and the size trailer is omitted. A model that reports no
  window keeps the 32,000 fallback, which then applies in full. An explicit token budget
  applies from the first request. The model window minus its output limit caps a token
  budget. When budget − reserve leaves less than 8,000 tokens after the measured overhead,
  the session raises its effective budget to make room, logs a warning to
  `<mirrorDir>/plugin.log` and tells the model once.
- **Reminder cooldown.** An edit that drops the context below a reminder tier re-arms it.
  So the model is not reminded again a few steps after each edit, an accepted edit starts
  a cooldown: until the context grows by the cooldown share of the budget beyond its size
  after the edit, percentage reminders stay silent, and tiers crossed meanwhile are
  skipped, not saved for later. The budget − reserve reminder always fires. A later edit
  restarts the cooldown; changing the budget, reserve or reminders, `/clm reset`, a
  restored or dropped revision, and turning editing off or on clear it.
- **Notices-only mode.** `mode notices-only` exists to measure what budget notices achieve
  without editing: everything runs as in `edit` except the mirror. No `LIVE_CONTEXT.md` is
  written, the system prompt carries no protocol section, and no edit is validated or
  applied (a bash command that writes an old mirror gets no receipt). Requests carry the
  raw history. These still run as in `edit`: the budget and its too-small check, the
  `[CLM BUDGET]` reminders (worded without any invitation to edit), the overflow guard,
  the observation cap, the size trailer, `one-tool`, the `compaction` setting, the
  steering document, and the continuity annotations with `clm_annotate` and `clm_recall`.
  `clm_annotate create` needs a block id from the mirror, so it fails; listing, resolving
  and recalling existing annotations work. `/clm-compact` refuses. A revision accepted
  earlier in `edit` stays in `state.json` but is not applied; switching back to `edit`
  applies it again while it still matches the history (otherwise the usual restore or
  reset follows). `/clm status` and the `/clm` pages show `notices-only`.
  `editing off` still bypasses CLM entirely, in either mode. The `clm-context` skill is
  registered at load, not per session, so a notices-only session still lists it (its
  description invites mirror edits on a `[CLM BUDGET]` note); set the `skill` option to
  `false` to keep it out of a benchmark.
- **Calibration.** Sizes are estimated at four characters per token, then corrected with
  the provider's own count of each request. Dense content (code, random strings) can be
  twice as many tokens as the estimate; for a run that starts with such data,
  `CLM_ESTIMATE_FACTOR=2` avoids one oversized first request.
- **Steering.** The harness text stays protocol-only; a steering document is the one place
  for strategy. `/clm status` shows the document's name and SHA-256 prefix, so an
  experiment can record which brief was used.
- **Compaction.** OpenCode 2's compaction settings are internal to it, so a plugin cannot
  switch compaction on or off. OpenCode compacts once the provider's count of a request
  reaches the window minus max(15% of the window, 16,000 tokens). Under `auto` (pi-clm's
  and the paper's default) the session takes that reserve as its output share, so a
  `window` budget and the overflow guard keep the context below the threshold and only a
  provider overflow lets OpenCode compact. `on` leaves OpenCode's threshold in play. `off`
  has no effect and is logged; set `"compaction": { "auto": false }` in opencode.json
  instead. Manual `/compact` always works.
- **Compact prompt.** A template may use `{{mirror}}`, `{{current}}`, `{{budget}}` and
  `{{instructions}}`; unknown placeholders stay as written, and text typed after
  `/clm-compact` is always included. The plugin rereads the template on every use.
- **Session changes.** A change back to the base value is dropped, and a change that fails
  (an invalid value, a steering file that does not load) is reported and not saved. The
  server never fails a request over `overrides.json`: it skips bad entries and shows a
  `settings warning:` line in `/clm status`.
- **Mirror directory.** The default lies inside the project; the plugin writes a
  `.gitignore` of `*` into it when it creates it. When a configured `mirrorDir`
  cannot be created, the session uses the project default `.opencode/clm` instead and
  `plugin.log` names both.
- **No usable mirror directory.** When the default fails too, the session runs without a
  mirror, as pi-clm does: no protocol prompt and no edits; requests carry the raw history
  plus the continuity annotations and their size notice. `/clm-compact` refuses, the tool
  output size line is off, and the `compaction` setting is not applied (OpenCode's
  compaction is the only way to shrink). The session's files go to a private directory
  under the OS temp directory, removed when the server exits normally; `state.json`,
  `overrides.json` and `annotations.jsonl` still readable in the failed session directory
  are copied there first. The annotations are also kept in OpenCode's session metadata
  (at most 64 KiB of UTF-8 JSON, open ones first) after each change, and restored when the
  session runs without a mirror again; a session that has its mirror back drops that copy,
  and a fork keeps only the annotations made up to the fork point. One error in `plugin.log` names the directories that failed. Only when
  the temp directory fails too do requests carry the bare raw history.
