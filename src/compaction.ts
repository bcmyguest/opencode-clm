// The `one-tool` and `trailer` settings: pure decisions for src/v2.ts. Semantics follow
// pi-clm's `oneToolPerTurn` and `sizeTrailer` (pi-clm src/index.ts, MIT, Copyright 2026
// Emanuel Casco); texts are this package's.

/**
 * Per-session count of tool calls since the session's last model request. `next` must run
 * synchronously at the start of `tool.execute.before`: parallel calls of one response
 * reach the hook concurrently, so "first" means first to arrive, not first in the response.
 */
export class ToolCallCounter {
	private readonly counts = new Map<string, number>();

	/** Called for every model request of the session. */
	reset(sessionID: string): void {
		this.counts.delete(sessionID);
	}

	/** This call's position (1-based) in the current response. */
	next(sessionID: string): number {
		const count = (this.counts.get(sessionID) ?? 0) + 1;
		this.counts.set(sessionID, count);
		return count;
	}
}

/** The error a blocked call returns to the model. */
export function oneToolText(tool: string, position: number): string {
	return `[CLM] One tool call per response (setting one-tool): this ${tool} call was #${position} in the response and did not run. Call it again on its own in your next response.`;
}

/** `\n[context: ~N of B tokens after this result]`, appended to a tool result. */
export function sizeTrailer(estimated: number, resultTokens: number, budget: number): string {
	const format = (value: number) => value.toLocaleString("en-US");
	return `\n[context: ~${format(estimated + resultTokens)} of ${format(budget)} tokens after this result]`;
}
