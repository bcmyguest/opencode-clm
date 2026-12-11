// Tests for src/tui/data.ts (settingsView, sizeLine and fallbackBudget: test/panel/settings-view.test.ts).

import { describe, expect, test } from "bun:test";

import { buildPanelModel } from "../../src/panel/model.ts";
import { resolveSettings } from "../../src/settings.ts";
import { footerText, latestUsage, modelLimits, overridesNewer, resetRow, RESET_NOW, serverBase } from "../../src/tui/data.ts";
import { settingsAsOverrides } from "../../src/settings-table.ts";
import { statusSummary } from "../../src/tui/plugin.ts";
import { basicEvents, files } from "../panel/fixtures.ts";

describe("host messages", () => {
	// OpenCode 2 session messages (`data.session.message.list`).
	const messages = [
		{ type: "user" },
		{ type: "assistant", model: { id: "m", providerID: "p" }, time: { created: 10, completed: 20 }, tokens: { input: 100, output: 50, reasoning: 5, cache: { read: 1000, write: 10 } } },
		{ type: "assistant", model: { id: "m", providerID: "p" }, time: { created: 30 }, error: { type: "x" }, tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
		{ type: "compaction" },
	];

	test("latestUsage skips errors and sizes like observedPrevious (no output)", () => {
		expect(latestUsage(messages)).toEqual({ tokens: 1110, outputTokens: 50, completedAt: 20 });
		expect(latestUsage([{ type: "assistant", time: { created: 5 }, tokens: { input: 7 } }])).toEqual({ tokens: 7 });
		expect(latestUsage([{ role: "assistant", tokens: { input: 7 } }])).toBeUndefined();
		expect(latestUsage([])).toBeUndefined();
	});

	test("modelLimits matches the newest assistant's model by provider and id", () => {
		const models = [
			{ id: "m", modelID: "m", providerID: "other", limit: { context: 1, output: 1 } },
			{ id: "m", modelID: "m", providerID: "p", limit: { context: 200_000, output: 32_000 } },
		];
		expect(modelLimits(messages, models)).toEqual({ context: 200_000, output: 32_000 });
		expect(modelLimits(messages, [{ id: "p/m", modelID: "m", providerID: "p", limit: { context: 9, output: 1 } }])).toEqual({ context: 9, output: 1 });
		expect(modelLimits(messages, [])).toEqual({ context: undefined, output: undefined });
		expect(modelLimits([{ type: "user" }], models)).toEqual({});
	});
});

describe("footer, reset row and status", () => {
	test("footer text", () => {
		const model = buildPanelModel(files({ events: basicEvents }));
		expect(footerText(model)).toBe("clm ~6.8k · r2");
		expect(footerText({ ...model, budget: 20_000, noticesOnly: true })).toBe("clm notices-only ~6.8k / 20k · r2");
		expect(footerText({ ...model, enabled: false })).toBe("clm off · r2");
		expect(footerText(buildPanelModel(files({ found: false })))).toBeUndefined();
	});

	test("the reset row offers a reset only when something changed", () => {
		expect(resetRow(0).choices).toEqual(["nothing changed"]);
		expect(resetRow(2)).toMatchObject({ value: "2 changed", choices: ["2 changed", RESET_NOW] });
	});

	test("status toast text", () => {
		expect(statusSummary(buildPanelModel(files({ events: basicEvents })))).toBe("CLM on · revision 2 · last request ~6.8k");
		expect(statusSummary(buildPanelModel(files({ found: false })))).toMatch(/^No CLM data/);
	});
});

describe("server authority over the settings base", () => {
	test("snapshot.json's base replaces the TUI's own resolution; mirrorDir stays the TUI's", () => {
		const own = resolveSettings({ mirrorDir: "/m" }, { CLM_BUDGET: "50k" }, "/tmp");
		const server = resolveSettings({ budget: "16k", compaction: "off" }, {}, "/tmp");
		const result = serverBase(own, { base: settingsAsOverrides(server) });
		expect(result.source).toBe("server");
		expect(result.base.budget.contextBudget).toBe(16_000);
		expect(result.base.compaction).toBe("off");
		expect(result.base.mirrorDir).toBe("/m");
		expect(serverBase(own, {}).source).toBe("tui");
		expect(serverBase(own, undefined).base).toBe(own);
		expect(serverBase(own, { base: { reserve: -5 } }).base.budget.reserve).toBe(own.budget.reserve);
	});

	test("overrides newer than the snapshot", () => {
		const at = "2026-10-03T10:00:00.000Z";
		expect(overridesNewer(Date.parse(at) + 1, { at })).toBe(true);
		expect(overridesNewer(Date.parse(at) - 1, { at })).toBe(false);
		expect(overridesNewer(undefined, { at })).toBe(false);
		expect(overridesNewer(1, undefined)).toBe(true);
	});
});
