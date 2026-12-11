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

/** Room the compaction turn needs above the context it carries: the prompt and the model's reply. */
export const AUTO_COMPACT_HEADROOM = 4096;

/**
 * OpenCode 2's automatic-compaction threshold with no `compaction.buffer` set: window −
 * max(15%, 16k), the 16k only for windows of 32k or more; the window is min(input, context)
 * (opencode 2.2.6 session compaction, read from its bundled JS).
 */
export function nativeCompactionThreshold(limits: { context?: number; input?: number }): number | undefined {
	const window = nativeWindow(limits);
	if (!window || window <= 0) return undefined;
	return window - Math.max(Math.floor(window * 0.15), window >= 32_000 ? 16_000 : 0);
}

/** The window OpenCode 2 compacts against: min(input, context) when both are set. */
export function nativeWindow(limits: { context?: number; input?: number }): number | undefined {
	return limits.input && limits.context ? Math.min(limits.input, limits.context) : limits.input || limits.context;
}

/** Provider-reported size of a reply's request plus the reply, as OpenCode 2 measures it. */
export function reportedTokens(tokens: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }): number {
	return (tokens.input ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0) + (tokens.output ?? 0) + (tokens.reasoning ?? 0);
}

/**
 * Per-session request sizes. OpenCode 2 decides to compact before the context hook runs, from
 * the last reply's usage plus what came after it, so CLM must prompt one step early: it adds
 * the largest growth seen between two requests (at least the headroom, at most half the
 * threshold) to the current size.
 */
export class RequestGrowth {
	private readonly sessions = new Map<string, { last: number; growth: number }>();

	/** Records this request's size and returns the margin to keep below the threshold. */
	observe(sessionID: string, size: number, threshold: number): number {
		const previous = this.sessions.get(sessionID);
		const growth = Math.max(previous?.growth ?? 0, previous ? size - previous.last : 0);
		this.sessions.set(sessionID, { last: size, growth });
		return Math.max(AUTO_COMPACT_HEADROOM, Math.min(growth, Math.floor(threshold / 2)));
	}

	/** Forgets a session's growth once its context shrank (a compaction or an accepted edit). */
	reset(sessionID: string): void {
		this.sessions.delete(sessionID);
	}
}
