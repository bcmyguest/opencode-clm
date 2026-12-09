/**
 * Drives the real opencode TUI in a pty (Bun.spawn `terminal`, Bun ≥ 1.3.14) for the panel
 * e2e cases. Output goes into a headless xterm; `screen()` is the visible text. OpenCode 2
 * loads the TUI side from the same `plugins` entry as the server (`exports["./tui"]`), so
 * the case's opencode.json is all it needs. Uses the case's temp HOME/XDG directories
 * (harness.ts), never the user's.
 */
import { Terminal } from "@xterm/headless";

import { OPENCODE, type Case } from "./harness.ts";

export class TuiDriver {
	private readonly term: Terminal;
	private readonly proc: ReturnType<typeof Bun.spawn>;

	/** `args` follow `opencode` (`--standalone -s <id>` or `--server <url> -s <id>`); `env` is merged over the case's environment (e.g. a TUI-only CLM_MIRROR_DIR). */
	constructor(c: Case, args: string[], readonly cols = 120, readonly rows = 34, env: Record<string, string> = {}) {
		this.term = new Terminal({ cols, rows, allowProposedApi: true });
		const term = this.term;
		this.proc = Bun.spawn([OPENCODE, ...args], {
			cwd: c.project,
			env: { ...c.env(), TERM: "xterm-256color", ...env },
			terminal: { cols, rows, data: (_terminal: unknown, data: Uint8Array) => term.write(data) },
		} as never);
	}

	screen(): string {
		const buffer = this.term.buffer.active;
		const lines: string[] = [];
		for (let index = 0; index < this.term.rows; index++) lines.push(buffer.getLine(buffer.viewportY + index)?.translateToString(true) ?? "");
		return lines.join("\n");
	}

	async waitFor(pattern: RegExp, ms = 15_000): Promise<boolean> {
		const end = Date.now() + ms;
		while (Date.now() < end) {
			if (pattern.test(this.screen())) return true;
			await Bun.sleep(150);
		}
		// The screen at the timeout, for the failing assertion's log.
		console.error(`waitFor ${pattern} timed out; screen:\n${this.screen()}`);
		return false;
	}

	async write(data: string, pause = 250): Promise<void> {
		(this.proc as unknown as { terminal: { write(data: string): void } }).terminal.write(data);
		await Bun.sleep(pause);
	}

	async type(text: string): Promise<void> {
		for (const char of text) await this.write(char, 40);
	}

	kill(): void {
		try {
			this.proc.kill("SIGKILL");
		} catch {
			// already gone
		}
	}
}
