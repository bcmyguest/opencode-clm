/**
 * opencode-clm TUI plugin: the `/clm` panel (context size, input, edits, settings).
 * OpenCode 2 loads it from the same plugin entry as the server plugin (`exports["./tui"]`).
 */
import { setup } from "./src/tui/plugin.ts";

export default { id: "opencode-clm", setup };
