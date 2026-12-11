# opencode-clm architecture

opencode-clm gives an OpenCode agent write access to its own context. The context the model
will see on its next request is mirrored to a file; the model edits that file with ordinary
tools; the plugin validates the result and uses it for the next request. OpenCode's stored
session history is never rewritten.

This document describes the system as implemented for OpenCode 2 (checked against
2.1.1); §11 holds the design notes and known limitations. Up to 0.5.0 the package also ran
on OpenCode 1.18 with a TUI panel; PORTING.md maps the old hooks to the new ones.

## 1. Three representations of one conversation

```text
OpenCode session history (raw)
             │  session.hook("context"): provider-level messages → { info, parts }
             ▼
Effective context — the messages actually sent to the provider
             │  rendered before every request
             ▼
Mirror file  — LIVE_CONTEXT.md, model-editable
             │  parsed and validated at the start of the next transform
             ▼
Revision checkpoint — persisted in the session's state.json
```

- **Raw history** is the source of truth and audit log. The plugin never deletes or
  rewrites it.
- **Effective context** is what the model sees. It equals the pinned task (everything up
  to and including the first user message), then the latest accepted revision plus every
  raw message appended since that revision was anchored.
- **Mirror** is a text rendering of the effective context after the pinned task. Editing
  it is the only way the model changes its context. It is not byte-for-byte the provider
  input: the system prompt, the pinned task, the continuity note and the one-request
  notices are added outside it.
- **Revision checkpoint** records an accepted edit: which raw prefix it replaces (by
  count, OpenCode message ids and SHA-256 digest), the resulting messages, size estimates,
  and a per-message edit trace.

`src/opencode-v2.ts` converts the provider-level messages of OpenCode 2's `context` event
to the `{ info, parts }` messages the core works on (the shape OpenCode 1 stored) and back:
user and assistant messages carry the stored message id, an assistant message absorbs the
`role: "tool"` messages after it, and `system`, id-less and unconvertible messages stay out
of the core's view and go back next to the message they followed. A message the core
returns untouched maps back to the original OpenCode 2 objects. `src/opencode.ts` converts
between `{ info, parts }` messages and the flat message list the core works on. OpenCode keeps a tool call and its result in one `tool` part; `flatten` splits
each assistant message into an assistant message with tool calls followed by one
`toolResult` message per call, so every tool result is its own mirror block. `flatten`
follows OpenCode's own `toModelMessages` rules (skipped failed replies, the
"[Old tool result content cleared]" text for pruned output, and so on). `unflatten` maps
each untouched block back to the current raw OpenCode object, so untouched messages reach
the provider exactly as OpenCode would send them.

## 2. Request lifecycle

```text
context hook         prepare: model limits from model.list(), tool schema sizes from the
                     event's tool definitions, the editing protocol + mirror path (+ steering)
                     appended to the system parts (notices-only: steering only)
                     0. re-read overrides.json if it changed; activate the settings
                     1. commit: read the mirror; changed → parse, gate, persist a new revision
                     2. measure the newest provider-reported input (calibration, fixed overhead)
                     3. effective = checkpoint.messages ++ raw suffix; rebase after a
                        compaction; drop the checkpoint on any other prefix mismatch
                     4. hide reasoning if configured; observation cap; overflow guard
                     5. render effective → mirror file (atomic write)
                     6. append notices: last edit outcome, reset, overflow, continuity size,
                        budget reminder
                     7. write pinned ++ effective ++ continuity ++ notices back into the
                        event's messages in place; replace snapshot.json; log a `request` event
provider request     the model sees the effective context
assistant step       the model may rewrite the mirror with shell/edit/write/patch
tool execute.after   a tool call that wrote the mirror gets a dry-run verdict appended
```

`mode notices-only` skips steps 1 and 5 and the checkpoint part of step 3: nothing is
committed or rendered, the accepted checkpoint (if any) stays in `state.json` but is not
applied, and the effective context is the raw history (reasoning view, cap and guard
still apply). There is no baseline, so the mirror verdict stays silent and `/clm-compact`
refuses. Notices use wording without the mirror (`budgetNoticeText` and the overflow,
too-small and compaction notices take a notices-only variant). Ignoring the checkpoint
rather than dropping it makes the mode switch reversible: back in `edit` the checkpoint
applies again while it still matches the history, and a compaction signal received
meanwhile is held until then so the rebase can still happen.

OpenCode has no end-of-turn hook, so the edit the model made during step *k* is committed
at the start of step *k+1*'s transform, right before the request it affects. The file
content at that moment wins.

Other registrations (src/v2.ts): `session.hook("compaction")` handles OpenCode's
compaction (§6); `tool.hook("execute.before")` enforces `one-tool`;
`command.transform` adds `/clm` and `/clm-compact`, whose replies are posted with
`session.synthetic` (`resume: false`: shown at once, no model turn); `skill.transform` adds
the bundled `clm-context` skill; `tool.transform` adds the `clm_annotate` and `clm_recall`
tools, which manage continuity annotations. `event.subscribe` delivers
`session.step.ended` (the provider's token count per assistant message),
`session.compaction.started`/`ended` and `session.execution.*`.

The `context` event carries the session id, the model, the system parts, the messages and
the tool definitions of one request, so model limits and system-prompt and tool sizes are
known before the transform runs. It fires for the agent loop only; titles and other
helper requests have their own hooks. Transforms of one session run one at a time. A
transform that throws fails open: the request goes out with the raw history and the error
goes to `<mirrorDir>/plugin.log`.

The server plugin has no toasts (OpenCode 2 gives server plugins no toast API): warnings and
errors go to stderr and to `<mirrorDir>/plugin.log`, informational messages are dropped.

## 3. Mirror format

```text
[[LIVE_CONTEXT version=1 revision=3 document=<nonce> baseline=<digest>]]

# Edit bodies or delete editable CTX_TURN blocks. Keep metadata/header lines intact.

[[CTX_TURN document=<nonce> index=1 role=assistant id=1-b1ba26e534cb protected=false]]
I will count the lines of both commands.

[[CTX_TURN document=<nonce> index=2 role=notes id=new-tracker protected=false]]
TASK TRACKER
- ...
```

- Every structural line carries the document nonce. It is derived from the session id, a
  random value drawn when the session opens in this process, the active checkpoint's
  source digest and the revision number, so it is **stable between accepted edits** even
  as new messages arrive: ids a model reads on one call are valid on the next, and a
  metadata line copied from an earlier read is accepted (only version, revision and nonce
  must match; the ever-changing `baseline=` digest is informational). Because the nonce is
  stable, lines inside bodies that start with `[[CTX_TURN ` or `[[LIVE_CONTEXT ` are
  escaped with a leading backslash at render time and restored when an edited body is
  turned back into a message; a `head LIVE_CONTEXT.md` tool result can therefore never
  inject blocks.
- `id` binds a block to a specific rendered message. `index` is descriptive.
- `protected` is always `false`: every block is editable. The task statement is protected
  by staying outside the mirror instead.
- A block whose id starts with `new-` inserts a message. Any role label is accepted.
- With the `reasoning` setting off, reasoning is hidden from the mirror view only; the
  digest a checkpoint stores still covers it.

## 4. Applying an edit

The apply step is identity-preserving: rendering and re-applying an untouched mirror
yields the original messages, so the plugin's own serialization never counts as change.

| block state                         | result                                                        |
|-------------------------------------|---------------------------------------------------------------|
| unchanged                           | original OpenCode message reused (parts, files, tool calls, reasoning intact) |
| assistant body edited (role kept)   | text-only assistant message; its tool calls are dropped and their results become notes |
| user body edited (role kept)        | user message with the new text                                 |
| tool result body edited (role kept) | the tool part keeps its call; only the output text changes     |
| a block whose role label was changed | a note carrying the text                                      |
| new block (`id=new-*`), any role — including `assistant` or `system` | a note labelled with the requested role; reaches the provider as synthetic user text, never as an assistant or system role |
| removed                             | omitted                                                        |
| text outside any block              | becomes a note at that position                                |

Notes are `clm-note` messages in the core and synthetic user text parts in the request.

Blocks are emitted in document order, so reordering is an edit like any other.

**Tool-call group repair.** OpenCode allows parallel tool calls. An assistant message keeps
its structured tool calls only if every retained call has its tool result retained; a tool
result is kept only if its call is retained. Broken groups are flattened to notes rather
than rejecting the edit.

## 5. Validation

An edit is accepted when:

1. the metadata line matches the rendered one (version, revision and nonce);
2. every header carries the current nonce and refers to a rendered id or a `new-` id, with
   no duplicates and no malformed current headers;
3. the lowered message sequence has legal tool-call structure after repair;
4. the edit gate passes (below);
5. the revision can be serialized as a checkpoint and saved to `state.json`.

A file with no current block headers is accepted as a whole-context rewrite: every block is
removed and the text becomes one `notes` block after the pinned task. A file with no
current headers but with headers or a metadata line from another copy of the mirror is an
old copy written back, and is rejected. Metadata rejections quote the exact first line
expected.

**Edit gate.** The `gate` setting decides whether an edit that grows the context is
accepted. `fit` (the default) accepts growth while the edited context stays within its
share of budget − reserve (the system prompt, tool schemas, pinned task and continuity
note take theirs first). `shrink` rejects any growth. `none` performs no size check, as
pi-clm's CLM mode does. Under every gate, same-size rewrites, insertion, reordering,
deletion and edits to any block are valid.

Persistence completes before a revision is activated; a failed write leaves the previous
revision in force. An edit made against a render that is no longer current (after
`/clm reset`, `/clm on|off`, or a process restart) is dropped without a notice: the next
render overwrites it.

## 6. Persistence, revert and compaction

Each session's state lives in `state.json` in its session directory (§9): the enabled
flag, the revision counter, the active checkpoint, the last outcome and the budget check.
Every change goes through one save queue: the next state is computed, saved atomically,
then activated. Every accepted revision also writes `revisions/rN.md` (the mirror text)
and `revisions/rN.json` (each row's text before and after). Continuity annotations are
lines in `annotations.jsonl`; every request, edit, rejection, reset, compaction, notice and
error is a line in `events.jsonl`.

- Session open (start or resume): `state.json` is loaded, and the checkpoint applies only
  if its raw prefix still validates. An unusable state file starts the session clean with
  a warning in `plugin.log`.
- **Anchor.** The digest covers the flattened raw prefix with tool-result content left
  out, plus each message's OpenCode id and a per-message stamp (its digest and the
  `time.updated` captured with it). OpenCode's prune (which clears old tool output in
  place) therefore does not discard a checkpoint; a revert removes messages, changes the
  ids, and drops it.
- **Tail re-anchoring.** OpenCode keeps writing message objects after the transform returns
  (an assistant message being finalized) and appends or removes `<system-reminder>`
  mode-change blocks on user messages, so a checkpoint can digest content that changes
  without a revert. When the whole-prefix digest no longer matches but every changed
  message is explained by OpenCode itself — its write time (`time.completed`/`updated`)
  moved past the captured stamp, or the change is confined to `<system-reminder>` blocks
  (verified against a reminder-stripped per-message fingerprint) — the anchor is trimmed to
  the last stable message and the trimmed tail flows as ordinary suffix, with a
  `reanchored` event. This is the same contract as pi-clm's rebasing for appended messages;
  the revision is not dropped and the model gets no notice. Anything else (a revert, a
  compaction, another plugin rewriting in memory, which moves no write time and is not a
  reminder-only edit) still fails closed. On OpenCode 2 the converted messages carry no
  write time (src/opencode-v2.ts sets `time.created` only), so only the reminder rule
  applies.
- **Revert and fork.** Each accepted checkpoint is also kept in `checkpoints/rN.json` (the
  newest 8). When the active revision no longer fits (a revert cut into its prefix), the
  newest older checkpoint that still fits becomes the next revision, with a notice and a
  `restored` event. The plugin stamps `metadata.clm.origin` on each OpenCode session; a fork
  copies the metadata, and OpenCode 2 also names a fork's origin in `fork.sessionID`; a
  fork's first request restores the origin's newest checkpoint
  whose source the fork starts with (compared without message ids). `/clm reset` clears
  the history. The fork's first request also copies the origin's annotations made up to the
  fork point, their sources re-pointed at the fork's copies of the messages.
- Any other prefix mismatch (or a mismatch on a checkpoint without stamps) drops the
  revision: the next request carries the stored history, and the model gets a notice. Two
  consecutive drops add a warning that edits keep being dropped until the start of the
  history stops changing.
- **OpenCode compaction.** `session.hook("compaction")` commits a pending mirror edit,
  marks the session, appends an instruction plus the active annotations as a system part,
  asking the summarizer to copy them word for word, and applies the accepted revision to
  the history it summarizes, so the summary reads the model's edited context, not the raw
  history. The rebase signal is set in that hook, because OpenCode 2 starts the follow-up
  request before `session.compaction.ended` reaches the event stream; that event also
  logs the compaction and records it for `/clm status`. The summary arrives as a
  `<conversation-checkpoint>` user message, marked as the summary, and the next transform
  rebases on it: the revision number moves on, the checkpoint goes, and the model gets no
  drop note.

A checkpoint anchors to the digest of the messages this plugin receives. Another plugin that
rewrites the messages before this one and varies its output between calls invalidates the
checkpoint, which fails closed. After two consecutive drops the plugin logs a warning once
per session to `plugin.log`, naming that cause.

## 7. Budget and reminders

`src/budget.ts`. The budget is the `budget` setting (`CLM_BUDGET`): a share of the model
window minus its output limit (`contextFraction`, default 50%; `FALLBACK_BUDGET`, 32,000,
while the window is unknown), a token count capped by that same base, or `window` for all
of it; the reserve (default 2,048) is generation headroom. A fallback reading
(`source: "fallback"`) taken while `model.list()` has not reported the request's model
(`limitsKnown` false) is a placeholder that the next request replaces: the overflow guard
withholds nothing against it (`guardLimit()` is undefined), the fit gate measures against
no limit, the size trailer is omitted, and `BudgetTracker` is not consulted, so no reminder
fires and no tier is marked fired. A model that reports no window keeps the fallback,
which then applies in full. Reminders fire at 25/50/75% of
the budget (`remindAt`) and at budget − reserve, once per tier, re-arming when usage drops.
An accepted edit starts a cooldown (`reminderCooldown`, default 10% of the budget): the
first reading after it records the size E, and until the estimate reaches E + cooldown ×
budget, `BudgetTracker` marks crossed percentage tiers fired without a notice (logged as
`budget-notice-suppressed`). The budget − reserve tier is exempt. A later accepted edit
restarts the cooldown; a tracker reset (budget or reminder change, `/clm reset`,
compaction, a restored revision) and an editing toggle clear it. Without the cooldown an edit that drops the
context below a tier re-arms it, and the model hears the same reminder soon after.

Two numbers are measured and always labelled separately:

- **estimated next request** — system prompt + tool schemas + pinned task + effective
  messages + continuity + notices, using chars/4 × `estimateFactor` × the calibration
  factor;
- **observed previous request** — input + cache read + cache write tokens of the newest
  successful assistant message (the provider's own count). It is one call late and is
  marked stale after an accepted edit, when it no longer describes the current context.

The estimate alone governs reminders; the observed count is shown for reference.
Reminders are advisory; the plugin never rolls back or refuses a request and never
re-executes a tool.

**Fixed overhead.** Once per session the plugin measures the system prompt and tool
schemas as the provider counted them: the previous request's provider count minus its
conversation estimate, taken from a request whose conversation is at most a quarter of
that count. When the provider reports no usage, the sizes measured in the `context` event stand in until a
provider measurement replaces them. If budget − reserve − overhead leaves less than an
8,000-token working margin, the session's effective budget is raised to overhead + margin
+ reserve (capped by the model window), with a one-time warning in `plugin.log` and a notice. The overhead is
stored in `state.json`, so the raise survives a restart.

## 7a. Overflow guard

`src/overflow.ts`. Applied in the transform after the observation cap and before
rendering, when the estimated request (fixed overhead + pinned task + continuity + notices
+ effective messages) exceeds budget − reserve. Unlike pi-clm there is no
`window − 4096` ceiling: that one models a Pi `max_tokens` clamp OpenCode does not have.
The model's output limit is subtracted from the window instead (§7).

Tool results in the raw suffix (after the last accepted edit) are replaced, **oldest
first**, one at a time, by a note of the same `toolResult` role and `toolCallId` — so
tool-call pairing stays legal — until the estimate fits or no candidates remain. Oldest
first is essential: the result the model just requested (typically a re-read of a withheld
file) must stay visible, otherwise withholding becomes a loop. Each note states the tool,
call id, approximate tokens, the limit, and the path of a file under
`<session dir>/withheld/` holding the full text (uncapped, when the observation cap cut
it). Notes are cached per source message (identical objects across calls, never withheld
again), raw history is untouched, tools are never re-run, and a
`[CLM BUDGET] Overflow guard …` notice lists what happened. The model's accepted
projection is never withheld from; if the estimate is still over after all candidates,
the notice says so. `guard: off` (`CLM_OVERFLOW`) disables the guard.

**Calibration.** `EstimateCalibrator` (budget.ts) records the raw estimate of every
request sent and, when the provider reports that request's size, updates a factor
(≥ 1, EMA, capped at 4) applied to all subsequent estimates — reminders, guard, gate and
notices. It learns only from same-scope estimates: with the overhead measured, the
conversation against the provider count minus the overhead; otherwise only once both hook
sizes are known. It restarts at 1 when the provider-measured overhead arrives, and with
each process. `estimateFactor` (`CLM_ESTIMATE_FACTOR`, 1–4) is a separate fixed multiplier
on chars/4.

## 7b. Steering and observation cap

`src/steering.ts`: an optional markdown document (`CLM_STEERING`; `house` names the
shipped `steering/house-brief.md`) appended to the system prompt after the protocol
section as `## Context-management guidance (<name>)`. The base document is loaded when the
plugin loads (a missing or empty file leaves sessions protocol-only, with an error on
stderr and a warning in `/clm status`); a per-session
change is loaded when the setting is applied. It is hashed (SHA-256 prefix shown in
`/clm status`) and never part of the mirror. This is the only sanctioned channel for
strategy; the protocol text stays protocol-only.

`src/observation.ts`: an optional per-tool-result character cap (`CLM_OBSERVATION_CAP`)
applied to the *effective* messages in the transform, after the reasoning view and before
the overflow guard. Oversized results keep a head (80 % by default; `10000:0.5` is the
paper's 5k+5k) and a tail with an omission marker stating how much was cut; the minimum
cap is 200 characters. Capped objects are cached per source message so repeated
transforms yield identical objects; the stored tool part is untouched, and an unchanged
capped block is persisted in its capped form when an edit is accepted.

## 7c. Settings

`src/settings.ts` resolves the plugin options (the entry's `options` in the `plugins` list of `opencode.json`), then
environment variables, then defaults, once at load; an invalid value fails the plugin with
the setting's name. `src/settings-table.ts` is the one table of the fifteen settings a session
can change — editing, budget, reserve, reminders, reminder cooldown, edit gate, overflow guard, compaction,
observation cap, steering, mode, one-tool, trailer, compact prompt, reasoning — with each one's label, description, choices,
formatting and parsing; values parse with the same functions as options and environment
variables. `enabled`, `mirrorDir`, `estimateFactor`, `skill`, `commands` and
`dumpRequests` are load-time only.

A change from `/clm config <setting> <value>` or `/clm on|off` goes through
`changeSetting` (`src/overrides.ts`): parse, merge, drop values equal to the base, stage
(resolve the policies, load a steering document or compact prompt strictly), then write
`overrides.json` atomically as `{ "version": 1, "overrides": { … } }`. A change that fails
any step is reported and not written, so it never takes effect. The base is the server's
load-time settings; for `editing` it is `state.json`'s `enabled`. Before each request and
`/clm` command the plugin compares the file's mtime, size and inode
with the last read; on a change it re-reads and activates it from the next request. A
stored value that is malformed is dropped with a warning in `/clm status` and one warning
in `plugin.log` (again only when the warning changes; raised with the next request, also
while CLM is off); a steering document that no longer loads leaves the session
protocol-only, also with a warning. The base steering document failing again does not
repeat its load-time error.
`/clm config reset` writes an empty override set. Overrides are per session.

## 7d. Model-driven compaction (`/clm-compact`)

`src/compact.ts`. `/clm-compact [instructions]` is an OpenCode command, so the prompt's
autocomplete lists it beside `/compact`. Its `execute` (registered through
`command.transform`) sends a fixed prompt with `session.prompt`, as an ordinary user
message: compact the live context by editing the mirror, keeping the task, decisions, open
items and exact values, and dropping used tool output. Text after the command is appended
as "Also: …". The model decides how much to remove; its edit is validated and committed
before the next request like any other, and the plugin removes nothing itself.
(OpenCode's `/compact` instead summarizes the history with a separate model call, §6.) The
size in the prompt is the estimate of the session's last request: outside a request
OpenCode 2 offers no history in the core's form. A second `/clm-compact` is refused until
the model receives the first: the first request whose messages hold its prompt, or a
`session.execution.succeeded|failed|interrupted` event, ends the wait (after five minutes
a new one is accepted anyway). With CLM off for the session, notices-only mode, no mirror
or an empty context the command is refused: the refusal is posted to the session without a
model turn, and warnings go to `plugin.log`. The `compact prompt` setting
(`CLM_COMPACT_PROMPT`; `default` = built in) replaces the built-in text with a markdown
template using `{{mirror}}`, `{{current}}`, `{{budget}}` and `{{instructions}}` (typed
instructions are appended when the template has no `{{instructions}}`); the file is read
on every use.

## 8. `/clm` pages

`/clm` answers in the session through `session.synthetic` with `resume: false`: the reply
is shown at once and costs no model turn (the model reads it at its next turn). OpenCode 2
draws a synthetic message only when it carries a `description`; the description is capped
at 1,000 characters. `/clm` and `/clm status` print the status; `/clm overview`, `input`,
`edits` and `settings` print that page as text at width 72 (`src/panel/text.ts`), as
pi-clm does outside its TUI:

- **overview** — the size of every request in the session against the budget, and the
  edit, reset and compaction points.
- **input** — the fraction of the raw history the model currently sees and the effective
  message list, from `snapshot.json`.
- **edits** — per-revision, per-message rows from `revisions/rN.json`, with diffs from
  `src/panel/diff.ts` (line diff with word-level emphasis inside changed pairs). The
  display is bounded (400 rows for edited messages, 60 for removed or added, 2,000
  characters per line) with an explicit "diff preview truncated" row.
- **settings** — sizes, calibration, the guard limit, the steering document and the
  annotation counts (from `annotations.jsonl`) above the settings of §7c
  (`src/panel/settings-view.ts`).

`buildPanelModel` (`src/panel/model.ts`) builds the pages from the session files alone:
points from `request` events (a request's size is the next request's `observedPrevious`
unless that came from the same message as its own, else the estimate), markers from
`accepted`, `rejected`, `reset`, `projection-reset` and `compacted` events, revisions from
`revisions/rN.json`, input from `snapshot.json`, and the budget recomputed with
`budgetFit`. `src/session-files.ts` reads the directory: missing files are normal, torn
lines are skipped, revision files are cached by mtime and size.

The interactive panel is the TUI plugin (`tui.ts`, `src/tui/`). It registers a plugin route
for the four pages, a `/clm` slash command with arguments (the TUI's `/clm` takes typed lines
before the server's command, so they cost no turn), a key layer in its own mode, a Tab binding
that completes `/clm …` lines, and a `prompt.footer.status` slot. It reads the session files
from disk when they are on this machine; otherwise it asks the server plugin over the RPC
channel in `src/channel.ts` (`locate`, `read`, `list`, `set`, `settings-reset`, `reset`),
which `src/channel-server.ts` serves inside the session directory only. OpenCode 2 has no raw
key intercept and no server-side toasts, so the TUI toasts its own confirmations.

## 9. Storage and safety

- Session directory: `<mirrorDir>/clm-<session id>/`, where `mirrorDir` defaults to
  `.opencode/clm` in the project (`CLM_MIRROR_DIR`). The parent gets a `.gitignore` of `*`;
  directories are `0700`, files `0600`, writes are atomic temp-file-plus-rename. A session
  directory that is a symlink or owned by another user is refused, as is a session id
  containing `/`, `\` or `..`. Directories untouched for seven days are swept when another
  session opens.
- No usable session directory (configured `mirrorDir` and the project default both fail):
  the session runs without a mirror from a private `opencode-clm-*` directory under the OS
  temp directory, one per server process, removed on normal exit
  (`ClmSession.mirrorUnavailable`). The model gets no protocol prompt and no mirror;
  requests carry the raw history, the continuity message and its size notice. See
  configuration.md, "No usable mirror directory".

| file | written by | content |
|---|---|---|
| `LIVE_CONTEXT.md` | server | the mirror |
| `state.json` | server | enabled flag, revision, active checkpoint, last outcome, measured fixed overhead and budget decision |
| `annotations.jsonl` | server | continuity annotations |
| `events.jsonl` | server | one JSON line per request, edit, rejection, reset, compaction, notice and error |
| `revisions/rN.md` | server | the mirror text of each accepted revision |
| `revisions/rN.json` | server | each accepted revision row by row: kind, indexes, roles, tokens, text before and after |
| `checkpoints/rN.json` | server | the newest 8 accepted checkpoints, for restore after a revert or into a fork |
| `snapshot.json` | server | replaced on every request: sizes, budget, calibration, steering, the effective input with a preview per message, and the server's base settings |
| `overrides.json` | server | per-session setting changes (§7c) |
| `withheld/` | server | tool outputs held back by the overflow guard |
| `requests/nN.json` | server | transformed requests, with `dumpRequests` only |

- The session directory contains conversation data and should be treated as sensitive
  local data.
- Model-editable working memory is a prompt-injection surface: text that reaches the
  context can induce the model to rewrite its own constraints. opencode-clm keeps the real
  system prompt and the task statement outside the mirror and lowers every authored role
  to non-authoritative text, but it does not defend against a model that chooses to drop
  important context.
- `<mirrorDir>/plugin.log` collects the plugin's warnings and errors and OpenCode's
  compactions (written once the mirror parent exists).

## 10. Module map

```text
index.ts                     plugin entry: default export { id, setup }
src/v2.ts                    setup: OpenCode 2 hooks, commands, tools, skill, events, plugin.log
src/host.ts                  session registry, mirror fallbacks, fork stamps, persisted annotations, /clm and /clm-compact texts
src/opencode-v2.ts           OpenCode 2 provider-level messages ⇄ { info, parts } messages
src/clm.ts                   ClmSession: the per-request pipeline, commit, state queue, events
src/opencode.ts              { info, parts } messages ⇄ flat messages
src/context-document.ts      render / parse / apply, role lowering, tool-group repair
src/policy.ts                edit gate (fit, shrink, none)
src/projection.ts            digests, prefix validation, projection
src/history.ts               checkpoint history for restore after a revert or into a fork
src/state.ts                 state.json shape, validation, atomic save
src/continuity.ts            annotations, clm_annotate / clm_recall, continuity note
src/mirror-store.ts          session directory, atomic mirror writes, stale-directory sweep
src/mirror-guard.ts          classify tool calls that read or write the mirror
src/budget.ts                budget resolution, tiers, notices, budgetFit, calibration
src/observation.ts           per-tool-result cap in the effective context
src/overflow.ts              overflow guard: withhold the oldest tool results above the limit
src/compaction.ts            one-tool counter and text, size trailer
src/steering.ts              steering document loading and prompt section
steering/                    shipped steering documents (house-brief.md)
src/presentation.ts          system-prompt protocol section, status text
src/settings.ts              options → environment → defaults
src/settings-table.ts        the per-session settings; merge, sanitize, compare overrides
src/overrides.ts             overrides.json read, stage, change, reset
src/compact.ts               /clm-compact prompt and template loading
src/atomic.ts                atomic 0600 writes
src/commands.ts              command names
src/session-files.ts         read-only access to a session directory
src/panel/                   pure page code: model, timeline, diff, view, text, settings view, command parser, keys
src/channel.ts               TUI ↔ server RPC channel: operations, parsing, client
src/channel-server.ts        server side of the channel
src/tui/                     TUI plugin: panel route, /clm slash command, Tab completion, footer
tui.ts                       TUI plugin entry (exports["./tui"])
.agents/skills/clm-context/  editing recipes, registered as an OpenCode skill
test/                        unit tests; test/e2e/ drives a real OpenCode against a mock provider
```

Everything under `src/panel/` is pure TypeScript with no file access.

## 11. Design notes

**Validity is the plugin's job; strategy is the model's.** opencode-clm gives the model
write access to the context of its next request, following
[Context Language Models](https://github.com/RulinShao/Context-Language-Model). The plugin
guarantees that the result is *valid* — it can be sent to a provider, raw history is never
lost, revisions are atomic and attributable — and that the model is *budget-aware*: it
always knows how much room it has. When to compact, what to keep, whether to grow a
scratchpad or invent a role belongs to the model, or to a steering document the user
chooses. The one size rule is the edit gate, which the user picks: `fit` (default) keeps an
edit within the budget, `shrink` holds the line, `none` matches pi-clm's CLM mode.

**First user message pinned.** The task statement stays outside the mirror, so the model
cannot delete it. pi-clm instead renders it as an editable block.

**Commit at the next request, last write wins.** The model may write the mirror as often
as it likes during a step; only the content at the next transform is validated. The
verdict reaches the model earlier, appended to the output of the tool call that wrote the
mirror. Staleness is detected through the revision and nonce in the metadata line, not by
counting writes.

**Authored roles are lowered to non-authoritative text.** A `role=notes` block (or
`system`, or any other label) becomes synthetic user text. The real system prompt is never
part of the mirror. Trackers, ledgers and notes can therefore exist without inventing API
roles or granting them authority.

**One estimator, two size numbers.** chars/4 × `estimateFactor` × calibration, in tokens,
serves the gate, tiers, guard and notices. The provider's own count arrives one request
late. Both are shown and labelled, and the estimate is calibrated against the count (§7a).

**Checkpoints survive prune.** The digest excludes tool-result content (§6).

**Separate overrides file.** `state.json` belongs to the session's save queue;
`/clm config` writes only `overrides.json`.

**The timeline is derived from the event log.** Context size per request and edit points
come from `events.jsonl`, so the `/clm` pages work on resume without extra persistence.

### Known limitations

- The step that performs an edit — the tool call that wrote the mirror, and its result —
  stays in the context after the edit is accepted, until the model removes it in a later
  edit.
- Editing the body of an assistant message turns its tool results into notes; the
  structured tool calls are not kept.
- Accept and reject notices are shown to the model for one request only.
- `trailer` and the mirror receipt cover completed tool calls only: the
  `execute.after` handler skips calls whose status is `error`. `one-tool` counts calls in
  arrival order.
- When `model.list()` does not report the request's model, the model window does not cap
  the budget, a percentage budget (the default) is 32,000 tokens (the guard, the fit gate,
  reminders and the size trailer stand down); with `budget: "window"` the request has no
  budget reading.
- Tool sizes are estimated from each definition's name, description and JSON input
  schema; the provider-measured overhead replaces the estimate once it arrives.
- A checkpoint ignores changes to stored tool output inside the prefix it covers. An output
  rewritten by another plugin or an SDK client goes out with the new text, while the mirror
  and estimate keep the revision's.
- The calibration factor and the render an edit is checked against live in memory: a
  process restart resets the factor to 1 and drops an edit not yet committed.
- A subagent (task) session gets its own mirror and state.
- A setting changed while a request runs applies from the next request.
- Tool backends on another machine or in a container cannot see the mirror.
- The `compaction` setting cannot switch OpenCode 2's compaction: its settings are internal.
  OpenCode compacts once the provider's count of a request reaches window − max(15% of the
  window, 16,000 tokens) (`calculateCeiling`; a user `compaction.buffer` is not visible to
  plugins). Under `auto` the session takes that reserve as its output share, so a `window`
  budget and the guard keep requests below the threshold and only a provider overflow
  compacts, as in pi-clm. `on` leaves the threshold in play. `off` has no effect and is
  logged; `"compaction": { "auto": false }` in opencode.json turns compaction off.
- No server-side toasts: warnings go to `plugin.log`; the TUI plugin toasts its own
  confirmations.
- Not needed under OpenCode (pi-clm works around Pi behaviour OpenCode lacks): the
  `max_tokens` clamp lift and retry-error recovery (checked against OpenCode 1.18.34, where
  OpenCode sent `min(model output limit, 32000)` and dropped failed replies from the model
  input).
