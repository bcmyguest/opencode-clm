// The settings page as plain values: the budget fallback and the rows and summary lines
// `/clm settings` prints. Written for this package.

import { resolveBudget } from "../budget.ts";
import type { PanelModel, PanelSettings, SettingRow } from "./model.ts";
import { formatTokenCount, type TimelinePoint } from "./timeline.ts";
import type { ClmSettings } from "../settings.ts";
import { changedSettings, SETTINGS_TABLE, type FormatContext, type SettingsValues } from "../settings-table.ts";

/** Budget for sessions without snapshot.json, resolved as the server resolves it. */
export function fallbackBudget(settings: ClmSettings, limits: { context?: number; output?: number }) {
	const resolved = resolveBudget(settings.budget, limits.context, limits.output);
	if (!resolved) return undefined;
	const cap = limits.context !== undefined
		? limits.context - (limits.output !== undefined && limits.output > 0 && limits.output < limits.context ? limits.output : 0)
		: undefined;
	return { budget: resolved.budget, reserve: resolved.reserve, source: resolved.source, ...(cap !== undefined ? { cap } : {}) };
}

/**
 * Settings page rows from the settings table: the values in force (base + this session's
 * overrides.json), marked when changed, with choices or a placeholder so Enter cycles or
 * prompts. `base` is what the session would use without overrides.
 */
export function settingsView(
	values: { base: SettingsValues; effective: SettingsValues },
	model: Pick<PanelModel, "budgetInfo" | "timeline" | "mirrorPath"> & Partial<Pick<PanelModel, "calibration" | "steering" | "annotations">>,
	options: { format?: FormatContext; warning?: string } = {},
): PanelSettings {
	const changed = new Set<string>(changedSettings(values.base, values.effective));
	const rows: SettingRow[] = SETTINGS_TABLE.map((item) => ({
		key: item.name,
		label: item.label,
		value: item.format(values.effective, options.format),
		description: `${item.description} Default: ${item.format(values.base, options.format)}.`,
		...(changed.has(item.key) ? { changed: true } : {}),
		...(item.choices ? { choices: item.choices } : {}),
		...(item.placeholder ? { placeholder: item.placeholder } : {}),
	}));
	const latest = model.timeline.points.at(-1);
	const summary: string[] = [];
	if (latest) summary.push(sizeLine(latest, model.budgetInfo?.budget));
	const info = model.budgetInfo;
	if (info?.overhead !== undefined) summary.push(`Fixed overhead ~${formatTokenCount(info.overhead)} · usable ${formatTokenCount(info.usable ?? 0)}`);
	summary.push(...detailLines(values.effective, model));
	summary.push(`Files mirror ${model.mirrorPath}`);
	return {
		rows,
		summary,
		changed: SETTINGS_TABLE.filter((item) => changed.has(item.key)).map((item) => item.name),
		...(options.warning ? { warning: options.warning } : {}),
	};
}

/**
 * pi's settings-page Size line ("next request ~E of B · last request M (provider count)").
 * pi's "next request" is the estimate of the request built last, here the newest request.
 * The line shows its provider count and the logged estimate side by side. The budget is
 * today's, so after a budget change it is off until the next request.
 */
export function sizeLine(latest: Pick<TimelinePoint, "tokens" | "measured" | "estimated">, budget?: number): string {
	const of = budget !== undefined ? ` of ${formatTokenCount(budget)}` : "";
	if (!latest.measured) return `Size last request ~${formatTokenCount(latest.tokens)}${of} (estimate)`;
	const estimate = latest.estimated !== undefined ? ` · estimated ~${formatTokenCount(latest.estimated)}` : "";
	return `Size last request ${formatTokenCount(latest.tokens)}${of} (provider count)${estimate}`;
}

/**
 * Settings-page details after the size lines (pi's settings summary): calibration, the
 * overflow guard's limit, the steering document with its hash, annotation counts.
 */
export function detailLines(
	effective: SettingsValues,
	model: Pick<PanelModel, "budgetInfo"> & Partial<Pick<PanelModel, "calibration" | "steering" | "annotations">>,
): string[] {
	const lines: string[] = [];
	const calibration = model.calibration;
	if (calibration) {
		lines.push(calibration.samples === 0
			? "Estimate not calibrated yet (characters ÷ 4 until the provider reports a size)"
			: `Estimate ×${calibration.factor.toFixed(2)}, calibrated from ${calibration.samples} provider count${calibration.samples === 1 ? "" : "s"}`);
	}
	if (effective.settings.mode === "notices-only") {
		lines.push(effective.editing
			? "Mode notices-only: budget notices and the guard run; no mirror, the model cannot edit its context"
			: "Mode notices-only (CLM editing is off, so nothing runs)");
	}
	const limit = model.budgetInfo?.limit;
	lines.push(effective.settings.guard === "off"
		? "Guard off"
		: `Guard withholds the oldest tool results above ${limit === undefined ? "budget − reserve" : formatTokenCount(limit)}`);
	// pi appends the native-compaction state; a plugin cannot turn OpenCode 2's off.
	if (effective.settings.compaction === "off") lines[lines.length - 1] += " · compaction off has no effect (set compaction.auto false in opencode.json)";
	// The hash prefix identifies an experiment arm (compare with sha256sum).
	if (model.steering) lines.push(`Steering ${model.steering.name} (sha256 ${model.steering.hash}…)`);
	const counts = model.annotations;
	if (counts) {
		lines.push(counts.total === 0
			? "Annotations none"
			: `Annotations ${counts.active} continuity/pin · ${counts.archived} archive · ${counts.total} total`);
	}
	return lines;
}

