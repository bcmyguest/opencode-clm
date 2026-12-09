/**
 * The `compaction`, `one-tool` and `trailer` settings against real opencode 2.2.6 and the
 * scripted mock. Gated like clm.e2e.test.ts (OPENCODE_CLM_E2E=1).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Case, CASE_TIMEOUT_MS, cleanup, DEFAULT_LIMIT, ENABLED, toolTexts } from "./harness.ts";
import { shell, steps, text } from "./mock-server.ts";

afterAll(cleanup);

/** Reported usage near the window: OpenCode compacts before the next step when allowed. */
const NEAR_WINDOW = { prompt_tokens: DEFAULT_LIMIT.context - 100, completion_tokens: 10 };
const COMPACTION = { compaction: { keep: { tokens: 0 } } };

function pluginLog(c: Case): string {
	const path = join(c.mirror, "plugin.log");
	return existsSync(path) ? readFileSync(path, "utf8") : "";
}

describe.skipIf(!ENABLED)("opencode-clm settings: compaction, one-tool, trailer", () => {
	test("compaction on: OpenCode compacts as its config allows", async () => {
		const c = new Case("setting-compaction-on", steps(
			shell("echo FIRST_$((1+1))", "first", NEAR_WINDOW),
			text("E2E_DONE"),
		), { plugin: { compaction: "on" }, autocompact: true, config: COMPACTION });
		await c.run(["Run the e2e script."]);
		expect(c.mock.ofKind("compaction")).toHaveLength(1);
		expect(c.events().filter((event) => event.event === "opencode-compaction")).toMatchObject([{ reason: "auto" }]);
		expect(pluginLog(c)).toContain(`OpenCode compacted session ${c.sessionID()} (automatic)`);
	}, CASE_TIMEOUT_MS);

	test("compaction off: a plugin cannot switch OpenCode 2's compaction off, so plugin.log says so", async () => {
		const c = new Case("setting-compaction-off", steps(
			shell("echo FIRST_$((1+1))", "first"),
			text("E2E_DONE"),
		), { plugin: { compaction: "off" }, autocompact: true, config: COMPACTION });
		await c.run(["Run the e2e script."]);
		expect(c.mock.main()).toHaveLength(2);
		expect(pluginLog(c)).toMatch(/ warn "compaction: off" has no effect on OpenCode 2 \(plugins cannot change its compaction settings\); set "compaction": \{ "auto": false \} in opencode\.json instead\.\n/);
	}, CASE_TIMEOUT_MS);

	// A 40k window. Each command prints 40,000 characters, about 10,000 tokens; the mock reports
	// each request's own size as its usage, as a provider would. The raw history outgrows the
	// window by the fourth request.
	const WINDOW = { context: 40_000, output: 2_048 };
	const big = (letter: string) => shell(`python3 -c "print(('${letter}'*99+'\\n')*400, end='')"`, `big output ${letter}`, "measured");
	const bigScript = () => steps(big("a"), big("b"), big("c"), text("E2E_DONE", "measured"));

	test("compaction auto: the guard keeps every request under OpenCode's threshold, so OpenCode never compacts", async () => {
		const c = new Case("setting-compaction-auto", bigScript(), { limit: WINDOW, autocompact: true, config: COMPACTION });
		await c.run(["Run the e2e script."]);
		expect(c.mock.ofKind("compaction")).toHaveLength(0);
		const main = c.mock.main();
		expect(main).toHaveLength(4);
		// auto gives the core OpenCode's 16,000-token reserve (src/v2.ts `prepare`): the sent
		// context stays below window - reserve, where OpenCode 2 starts compacting.
		for (const request of main) expect(request.measured).toBeLessThan(WINDOW.context - 16_000);
		expect(c.events().filter((event) => event.event === "overflow-guard").length).toBeGreaterThan(0);
	}, CASE_TIMEOUT_MS);

	test("compaction on, same script: OpenCode compacts at its threshold", async () => {
		const c = new Case("setting-compaction-on-window", bigScript(), { plugin: { compaction: "on" }, limit: WINDOW, autocompact: true, config: COMPACTION });
		await c.run(["Run the e2e script."]);
		expect(c.mock.ofKind("compaction").length).toBeGreaterThanOrEqual(1);
		expect(c.events().some((event) => event.event === "opencode-compaction")).toBe(true);
	}, CASE_TIMEOUT_MS);

	test("one-tool: the second call of a response fails; the model sees why", async () => {
		const c = new Case("setting-one-tool", steps(
			{ tools: [
				{ name: "shell", args: { command: "echo ONE_$((0+1))", description: "one" } },
				{ name: "shell", args: { command: "echo TWO_$((1+1))", description: "two" } },
			] },
			text("E2E_DONE"),
		), { plugin: { oneTool: true } });
		await c.run(["Run the e2e script."]);
		const results = toolTexts(c.mock.main()[1]!);
		expect(results).toHaveLength(2);
		expect(results.filter((result) => result.includes("ONE_1") || result.includes("TWO_2"))).toHaveLength(1);
		const blocked = results.find((result) => !result.includes("ONE_1") && !result.includes("TWO_2"))!;
		// The model-visible result of the blocked call, exactly: OpenCode 2 sends a failed call
		// as a JSON error record with the hook's message.
		expect(JSON.parse(blocked)).toEqual({
			error: { type: "unknown", message: "[CLM] One tool call per response (setting one-tool): this shell call was #2 in the response and did not run. Call it again on its own in your next response." },
			content: [],
		});
		expect(c.events().filter((event) => event.event === "tool-blocked")).toMatchObject([{ tool: "shell", position: 2 }]);
	}, CASE_TIMEOUT_MS);

	test("trailer: the next request's tool result ends with the size line", async () => {
		const c = new Case("setting-trailer", steps(
			shell("echo TRAILED_$((2+3))", "trailed"),
			text("E2E_DONE"),
		), { plugin: { trailer: true, budget: "16k" } });
		await c.run(["Run the e2e script."]);
		const [result] = toolTexts(c.mock.main()[1]!);
		expect(result).toContain("TRAILED_5");
		expect(result).toMatch(/\n\[context: ~[\d,]+ of 16,000 tokens after this result\]$/);
	}, CASE_TIMEOUT_MS);
});
