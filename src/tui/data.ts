// Host data the TUI panel needs, extracted from plain values so it is testable without
// opentui: the newest provider count and model limits from OpenCode 2's session messages,
// the footer text, the settings page's reset row and the server's settings base. Written for this package.

import type { LatestUsage, PanelModel, SettingRow } from "../panel/model.ts";
import { formatTokenCount } from "../panel/timeline.ts";
import type { ClmSettings } from "../settings.ts";
import { applyOverrides, sanitizeOverrides } from "../settings-table.ts";

/** The fields of an OpenCode 2 session message (`data.session.message.list`) read here. */
interface MessageLike {
	type?: string;
	time?: { created?: number; completed?: number };
	error?: unknown;
	tokens?: { input?: number; output?: number; cache?: { read?: number; write?: number } };
	model?: { id?: string; providerID?: string };
}

/**
 * The newest assistant reply with usage, measured as clm.ts measures `observedPrevious`
 * (input + cache read + cache write). Errored messages are skipped.
 */
export function latestUsage(messages: ReadonlyArray<unknown>): LatestUsage | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index] as MessageLike;
		if (message?.type !== "assistant" || message.error || !message.tokens) continue;
		const tokens = Number(message.tokens.input ?? 0) + Number(message.tokens.cache?.read ?? 0) + Number(message.tokens.cache?.write ?? 0);
		if (!Number.isFinite(tokens) || tokens <= 0) continue;
		return { tokens, ...(typeof message.tokens.output === "number" ? { outputTokens: message.tokens.output } : {}), ...(message.time?.completed !== undefined ? { completedAt: message.time.completed } : {}) };
	}
	return undefined;
}

/** Context and output limits of the model of the newest assistant message (`data.location.model.list`). */
export function modelLimits(messages: ReadonlyArray<unknown>, models: ReadonlyArray<unknown>): { context?: number; output?: number } {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index] as MessageLike;
		const ref = message?.model;
		if (message?.type !== "assistant" || !ref?.id || !ref.providerID) continue;
		const model = models.find((item) => {
			const info = item as { id?: string; modelID?: string; providerID?: string } | undefined;
			return info?.providerID === ref.providerID && (info?.id === ref.id || info?.modelID === ref.id);
		}) as { limit?: { context?: number; output?: number } } | undefined;
		return { context: model?.limit?.context, output: model?.limit?.output };
	}
	return {};
}

/**
 * Footer text in the session prompt's right slot, as pi's status line:
 * `clm 12k / 32k · r2` (newest size against the budget in force), `clm off · r2`, or
 * undefined before the session has CLM data.
 */
export function footerText(model: Pick<PanelModel, "found" | "enabled" | "revision" | "timeline" | "budget"> & Partial<Pick<PanelModel, "noticesOnly">>): string | undefined {
	if (!model.found) return undefined;
	if (!model.enabled) return `clm off · r${model.revision}`;
	const mode = model.noticesOnly ? " notices-only" : "";
	const latest = model.timeline.points.at(-1);
	const size = latest === undefined
		? ""
		: ` ${latest.measured ? "" : "~"}${formatTokenCount(latest.tokens)}${model.budget !== undefined ? ` / ${formatTokenCount(model.budget)}` : ""}`;
	return `clm${mode}${size} · r${model.revision}`;
}

/** Key of the settings page's "Reset to defaults" row, and the choice that resets. */
export const RESET_ROW = "reset";
export const RESET_NOW = "reset now";

/**
 * pi's "Reset to defaults" row: Enter cycles to "reset now", which drops this session's
 * changes (the same as `/clm config reset`). With nothing changed Enter does nothing.
 */
export function resetRow(changed: number): SettingRow {
	const value = changed === 0 ? "nothing changed" : `${changed} changed`;
	return {
		key: RESET_ROW,
		label: "Reset to defaults",
		value,
		description: "Drop this session's changes; the plugin options, environment and defaults apply again from the next request. Same as /clm config reset. Enter on \"reset now\" resets at once.",
		choices: changed === 0 ? [value] : [value, RESET_NOW],
	};
}

/**
 * The server's base settings, from snapshot.json `base` (the server writes it each
 * request), applied over the TUI's own resolution so non-table settings (mirrorDir…) stay.
 * `tui` when there is no usable snapshot base yet.
 */
export function serverBase(own: ClmSettings, snapshot: unknown): { base: ClmSettings; source: "server" | "tui" } {
	const raw = snapshot && typeof snapshot === "object" ? (snapshot as { base?: unknown }).base : undefined;
	if (!raw || typeof raw !== "object") return { base: own, source: "tui" };
	const { overrides } = sanitizeOverrides(raw);
	try {
		return { base: applyOverrides(own, overrides), source: "server" };
	} catch {
		return { base: own, source: "tui" };
	}
}

/** True when overrides.json (mtime, ms) is newer than snapshot.json's `at`, or there is no snapshot. */
export function overridesNewer(overridesAt: number | undefined, snapshot: unknown): boolean {
	if (overridesAt === undefined) return false;
	const at = snapshot && typeof snapshot === "object" ? (snapshot as { at?: unknown }).at : undefined;
	const snapshotAt = typeof at === "string" ? Date.parse(at) : Number.NaN;
	return !Number.isFinite(snapshotAt) || overridesAt > snapshotAt;
}
