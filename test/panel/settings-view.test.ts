// Tests for src/panel/settings-view.ts (moved from test/tui/data.test.ts and size-line.test.ts).
import { describe, expect, test } from "bun:test";

import { buildPanelModel, buildTimeline } from "../../src/panel/model.ts";
import { detailLines, fallbackBudget, settingsView, sizeLine } from "../../src/panel/settings-view.ts";
import { resolveSettings } from "../../src/settings.ts";
import { basicEvents, files, latest, request } from "./fixtures.ts";

describe("fallbackBudget", () => {
	test("a fixed budget is capped by window minus output; window needs limits", () => {
		const settings = resolveSettings({ budget: "40k" }, {}, "/tmp");
		expect(fallbackBudget(settings, { context: 200_000, output: 32_000 })).toMatchObject({ budget: 40_000, source: "config", cap: 168_000 });
		expect(fallbackBudget(resolveSettings({ budget: "window" }, {}, "/tmp"), {})).toBeUndefined();
	});

	test("percentage budgets follow the share of window minus output", () => {
		const settings = resolveSettings({}, {}, "/tmp");
		expect(fallbackBudget(settings, { context: 200_000, output: 32_000 })).toEqual({ budget: 84_000, reserve: 2048, source: "window-fraction", cap: 168_000 });
		expect(fallbackBudget(settings, {})).toEqual({ budget: 32_000, reserve: 2048, source: "fallback" });
	});
});

describe("settingsView", () => {
	test("rows come from the settings table, carry choices or placeholders, and mark changes", () => {
		const model = buildPanelModel(files({ events: basicEvents }));
		const base = { editing: true, settings: resolveSettings({}, {}, "/tmp") };
		const view = settingsView({ base, effective: base }, model);
		expect(view.rows.map((row) => row.key)).toEqual(["editing", "budget", "reserve", "reminders", "reminder-cooldown", "gate", "compaction", "cap", "steering", "mode", "one-tool", "trailer", "compact-prompt", "reasoning"]);
		expect(view.rows[0]).toMatchObject({ value: "on", choices: ["on", "off"] });
		expect(view.rows[1]?.placeholder).toBeDefined();
		expect(view.summary.at(-1)).toMatch(/^Files mirror /);
		expect(view.changed).toEqual([]);

		const effective = { editing: false, settings: resolveSettings({ budget: "20k" }, {}, "/tmp") };
		const changed = settingsView({ base, effective }, model, { warning: "w" });
		expect(changed.changed).toEqual(["editing", "budget"]);
		expect(changed.rows.find((row) => row.key === "budget")).toMatchObject({ value: "20k", changed: true });
		expect(changed.rows.find((row) => row.key === "budget")!.description).toContain("Default: 50%.");
		expect(changed.warning).toBe("w");
	});

	test("a percentage budget row shows its resolved size", () => {
		const model = buildPanelModel(files({ events: basicEvents }));
		const base = { editing: true, settings: resolveSettings({}, {}, "/tmp") };
		const effective = { editing: true, settings: resolveSettings({ budget: "25%" }, {}, "/tmp") };
		const view = settingsView({ base, effective }, model, { format: { modelWindow: 200_000, modelOutput: 32_000 } });
		const row = view.rows.find((item) => item.key === "budget")!;
		expect(row).toMatchObject({ value: "25% (42k)", changed: true });
		expect(row.description).toContain("Default: 50% (84k).");
	});
});

describe("settings size line", () => {
	test("a measured request keeps its logged estimate beside the provider count", () => {
		const points = buildTimeline(basicEvents, latest(7000, 6)).points;
		expect(points.map((p) => p.estimated)).toEqual([2800, 5900, 3900, 6800]);
		expect(sizeLine(points.at(-1)!, 32_000)).toBe("Size last request 7.0k of 32k (provider count) · estimated ~6.8k");
	});

	test("an unmeasured request shows the estimate only, and no field is added", () => {
		const point = buildTimeline([request(900, 1)]).points[0]!;
		expect(point.estimated).toBeUndefined();
		expect(sizeLine(point, 32_000)).toBe("Size last request ~900 of 32k (estimate)");
		expect(sizeLine(point)).toBe("Size last request ~900 (estimate)");
	});

	test("the compaction line states the mode", () => {
		const detail = (compaction: "auto" | "on" | "off") => detailLines({ editing: true, settings: resolveSettings({ compaction }, {}, "/tmp") }, { budgetInfo: { limit: 30_000, tooSmall: false } });
		expect(detail("auto")).toEqual(["Compact at OpenCode's threshold the model compacts first, OpenCode's compaction is the fallback"]);
		expect(detail("on")).toEqual(["Compact OpenCode's automatic compaction, unchanged"]);
		expect(detail("off")).toEqual([
			"Compact OpenCode's automatic compaction off has no effect (set compaction.auto false in opencode.json)",
		]);
	});
});
