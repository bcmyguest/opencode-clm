/**
 * opencode-clm: Context Language Model mode for OpenCode 2.
 *
 * Before every model request the plugin writes the model-visible conversation to a mirror
 * file. The model may rewrite that file with its ordinary tools, and what it leaves there
 * is what it is sent on the following request. OpenCode's stored history is never
 * rewritten: the edit is applied in the `context` session hook, which OpenCode calls before
 * every LLM request. src/v2.ts wires the hooks.
 *
 * Port of pi-clm (https://github.com/lolipopshock/pi-clm, MIT, Copyright 2026 Emanuel
 * Casco), whose src/index.ts registers the Pi equivalents of these hooks.
 */
import type { Plugin } from "@opencode/plugin";

import { PLUGIN_ID, setup, type V2Context } from "./src/v2.ts";

export { PLUGIN_ID };
export { COMPACT_COMMAND, STATUS_COMMAND } from "./src/commands.ts";
export { checkSessionID } from "./src/host.ts";

// src/v2.ts types only the subset of `Plugin.Context` it reads, so tests can build one by hand.
export default { id: PLUGIN_ID, setup: (context: Plugin.Context) => setup(context as unknown as V2Context) } satisfies Plugin.Plugin;
