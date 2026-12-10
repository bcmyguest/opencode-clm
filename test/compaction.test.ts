// The `one-tool` and `trailer` settings: pure decisions (src/compaction.ts), setting
// descriptors, and the hooks of src/v2.ts driven as OpenCode 2 calls them.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ClmSession } from "../src/clm.ts";
import { AUTO_COMPACT_HEADROOM, nativeCompactionThreshold, oneToolText, reportedTokens, RequestGrowth, sizeTrailer, ToolCallCounter } from "../src/compaction.ts";
import { resolveSettings } from "../src/settings.ts";
import { applyOverrides, sanitizeOverrides, settingDescriptor, settingsAsOverrides } from "../src/settings-table.ts";
import { conversation, SESSION, settings, toolOutput } from "./fixtures.ts";
import { blockId, replaceBody } from "./helpers.ts";
import { conversation as v2Conversation, load, request, type Harness } from "./v2-harness.ts";

describe("one tool per response", () => {
	test("the counter counts per session and resets per request", () => {
		const counter = new ToolCallCounter();
		expect([counter.next("a"), counter.next("a"), counter.next("b"), counter.next("a")]).toEqual([1, 2, 1, 3]);
		counter.reset("a");
		expect([counter.next("a"), counter.next("b")]).toEqual([1, 2]);
	});

	test("the blocked call's text names the tool and its position", () => {
		expect(oneToolText("bash", 2)).toBe("[CLM] One tool call per response (setting one-tool): this bash call was #2 in the response and did not run. Call it again on its own in your next response.");
	});
});

describe("size trailer", () => {
	test("text", () => {
		expect(sizeTrailer(12_000, 345, 32_000)).toBe("\n[context: ~12,345 of 32,000 tokens after this result]");
	});

	test("ClmSession: only when on, editing and a budget resolves", async () => {
		const off = await ClmSession.open(SESSION, settings({ budget: "32k" }));
		expect(off.sizeTrailer("x".repeat(400))).toBeUndefined();
		const on = await ClmSession.open(SESSION, settings({ budget: "32k", trailer: true }));
		expect(on.sizeTrailer("x".repeat(400))).toBe("\n[context: ~100 of 32,000 tokens after this result]");
		const window = await ClmSession.open(SESSION, settings({ trailer: true, budget: "window" }));
		expect(window.sizeTrailer("x")).toBeUndefined(); // budget "window" without a known window
	});
});

describe("settings", () => {
	test("options, environment and defaults", () => {
		const defaults = resolveSettings({}, {}, "/p");
		expect([defaults.compaction, defaults.oneTool, defaults.trailer]).toEqual(["auto", false, false]);
		const env = resolveSettings({}, { CLM_NATIVE_COMPACTION: "off", CLM_ONE_TOOL_PER_TURN: "1", CLM_SIZE_TRAILER: "on" }, "/p");
		expect([env.compaction, env.oneTool, env.trailer]).toEqual(["off", true, true]);
		const options = resolveSettings({ compaction: "ON", oneTool: false, trailer: "no" }, { CLM_NATIVE_COMPACTION: "off", CLM_ONE_TOOL_PER_TURN: "1" }, "/p");
		expect([options.compaction, options.oneTool, options.trailer]).toEqual(["on", false, false]);
		expect(() => resolveSettings({ compaction: "sometimes" }, {}, "/p")).toThrow("compaction must be auto, off or on");
		expect(() => resolveSettings({}, { CLM_SIZE_TRAILER: "maybe" }, "/p")).toThrow("trailer must be true or false");
	});

	test("descriptors: names, aliases, parse, format, overrides", () => {
		for (const [alias, key] of [["compaction", "compaction"], ["native-compaction", "compaction"], ["one-tool", "oneTool"], ["ONETOOL", "oneTool"], ["one-tool-per-turn", "oneTool"], ["trailer", "trailer"], ["size-trailer", "trailer"], ["sizetrailer", "trailer"]] as const) {
			expect([alias, settingDescriptor(alias)?.key]).toEqual([alias, key]);
		}
		const context = { directory: "/p" };
		expect(settingDescriptor("compaction")!.parse("Off", context)).toEqual({ compaction: "off" });
		expect(() => settingDescriptor("compaction")!.parse("never", context)).toThrow("auto, off or on");
		expect(settingDescriptor("one-tool")!.parse("on", context)).toEqual({ oneTool: true });
		expect(settingDescriptor("trailer")!.parse("off", context)).toEqual({ trailer: false });
		const base = resolveSettings({}, {}, "/p");
		const changed = applyOverrides(base, { compaction: "on", oneTool: true, trailer: true });
		const values = { editing: true, settings: changed };
		expect(["compaction", "one-tool", "trailer"].map((name) => settingDescriptor(name)!.format(values))).toEqual(["on", "on", "on"]);
		expect(settingsAsOverrides(changed)).toMatchObject({ compaction: "on", oneTool: true, trailer: true });
		expect(sanitizeOverrides({ compaction: "never", oneTool: "yes", trailer: true })).toEqual({ overrides: { trailer: true }, ignored: ["compaction", "oneTool"] });
	});
});

// ---- hooks -------------------------------------------------------------------------------

const before = (h: Harness, tool: string, sessionID = SESSION) =>
	h.hooks.get("tool.execute.before")!({ tool, sessionID, id: `c_${tool}`, input: {} });

describe("hooks", () => {
	test("a pending mirror edit is committed before OpenCode compacts", async () => {
		const clm = await ClmSession.open(SESSION, settings());
		const raw = conversation();
		await clm.transform(structuredClone(raw));
		// The model edits the mirror in its final step; the user runs /compact next.
		writeFileSync(clm.mirrorPath, replaceBody(readFileSync(clm.mirrorPath, "utf8"), blockId(clm.baseline!.snapshot, "toolResult", 0), "short"));
		await clm.commitBeforeCompaction();
		expect([clm.state.revision, clm.state.lastOutcome?.kind]).toEqual([1, "applied"]);
		// The compaction's transform then sends the edited context.
		clm.compacting = true;
		const result = await clm.transform(structuredClone(raw));
		expect(toolOutput(result.messages[1], "call_1")).toBe("short");
		// Editing off: nothing is committed.
		const off = await ClmSession.open("ses_off", settings());
		await off.transform(structuredClone(raw));
		writeFileSync(off.mirrorPath, replaceBody(readFileSync(off.mirrorPath, "utf8"), blockId(off.baseline!.snapshot, "toolResult", 0), "short"));
		writeFileSync(join(off.store.directory, "overrides.json"), JSON.stringify({ version: 1, overrides: { editing: false } }));
		await off.commitBeforeCompaction();
		expect(off.state.revision).toBe(0);
	});

	test("one-tool: the second call of a response fails with the explanation", async () => {
		const h = await load({ budget: "32k", oneTool: true });
		await request(h, v2Conversation());
		await before(h, "read");
		await expect(before(h, "bash")).rejects.toThrow(oneToolText("bash", 2));
		// Another session counts on its own; a new request starts again at one.
		await before(h, "read", "ses_other");
		await request(h, v2Conversation());
		await before(h, "read");
		await expect(before(h, "glob")).rejects.toThrow("#2");
	});

	test("one-tool: parallel calls are counted on arrival, before any await", async () => {
		const h = await load({ budget: "32k", oneTool: true });
		await request(h, v2Conversation());
		const results = await Promise.allSettled([before(h, "a"), before(h, "b"), before(h, "c")]);
		expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected", "rejected"]);
	});

	test("one-tool off: every call runs", async () => {
		const h = await load({ budget: "32k" });
		await request(h, v2Conversation());
		await before(h, "a");
		await before(h, "b");
	});

	test("trailer: appended after the result, receipts included", async () => {
		const after = (h: Harness, content: string, input: Record<string, unknown>) => {
			const event = { tool: "bash", sessionID: SESSION, id: "c1", input, status: "completed" as const, result: { content } };
			return Promise.resolve(h.hooks.get("tool.execute.after")!(event)).then(() => event.result.content);
		};
		const h = await load({ budget: "32k", trailer: true });
		await request(h, v2Conversation());
		expect(await after(h, "x".repeat(400), { command: "ls" })).toMatch(/^x{400}\n\[context: ~[\d,]+ of 32,000 tokens after this result\]$/);
		const plain = await load({ budget: "32k" });
		await request(plain, v2Conversation());
		expect(await after(plain, "y", {})).toBe("y");
	});
});

describe("automatic compaction trigger", () => {
	test("OpenCode 2.2.6's threshold: window − max(15%, 16k for windows of 32k or more), window = min(input, context)", () => {
		expect(nativeCompactionThreshold({ context: 40_000 })).toBe(24_000);
		expect(nativeCompactionThreshold({ context: 200_000 })).toBe(170_000);
		expect(nativeCompactionThreshold({ context: 20_000 })).toBe(17_000);
		expect(nativeCompactionThreshold({ context: 200_000, input: 100_000 })).toBe(84_000);
		expect(nativeCompactionThreshold({})).toBeUndefined();
	});

	test("reported tokens add input, cache, output and reasoning, as OpenCode measures", () => {
		expect(reportedTokens({ input: 1000, output: 20, reasoning: 5, cache: { read: 300, write: 40 } })).toBe(1365);
		expect(reportedTokens({})).toBe(0);
	});

	test("the margin is the largest growth between requests, at least the headroom, at most half the threshold", () => {
		const growth = new RequestGrowth();
		expect(growth.observe("a", 6_000, 24_000)).toBe(AUTO_COMPACT_HEADROOM);
		expect(growth.observe("a", 16_000, 24_000)).toBe(10_000);
		expect(growth.observe("a", 9_000, 24_000)).toBe(10_000);
		expect(growth.observe("a", 40_000, 24_000)).toBe(12_000);
		expect(growth.observe("b", 1_000, 24_000)).toBe(AUTO_COMPACT_HEADROOM);
	});
});
