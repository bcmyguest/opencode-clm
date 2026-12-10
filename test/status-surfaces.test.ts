// Parity block 6, server side: `/clm budget`, `/clm-compact` checks and size, the
// composition warning and the warning for ignored saved settings. OpenCode 2 has no toasts:
// warnings and errors go to stderr and <mirrorDir>/plugin.log; info toasts are dropped.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { COMPACT_COMMAND, STATUS_COMMAND } from "../index.ts";
import { ClmSession, COMPOSITION_WARNING } from "../src/clm.ts";
import { filterCompacted, type OcMessage } from "../src/opencode.ts";
import type { V2Message } from "../src/opencode-v2.ts";
import { CLM_USAGE, parseClmCommand } from "../src/panel/command.ts";
import { buildPanelModel } from "../src/panel/model.ts";
import { detailLines } from "../src/panel/settings-view.ts";
import { countAnnotations, readSessionDirectory } from "../src/session-files.ts";
import { resolveSettings } from "../src/settings.ts";
import { assistant, conversation, part, SESSION, settings, tempDir, user } from "./fixtures.ts";
import { blockId, replaceBody } from "./helpers.ts";
import { conversation as v2Conversation, load as loadV2, request, type Harness } from "./v2-harness.ts";

const load = (options: Record<string, unknown> = {}) => loadV2({ budget: "32k", ...options });
const mirrors = (h: Harness) => join(h.directory, "mirrors");

/** Runs a command; returns the prompt sent to the model, or else the text posted to the session. */
async function command(h: Harness, name: string, args = ""): Promise<string> {
	const posted = h.synthetic.length;
	const prompted = h.prompts.length;
	await h.commands.get(name)!.execute({ sessionID: SESSION, prompt: { text: args }, delivery: "queue" });
	const prompt = h.prompts.slice(prompted).at(-1);
	return prompt ? String(prompt.text) : h.synthetic.slice(posted).at(-1)!.text;
}

const userMessage = (id: string, text: string): V2Message => ({ id, role: "user", content: [{ type: "text", text }] });

/** Warning and error lines in plugin.log. */
const logged = (h: Harness) => {
	const file = join(mirrors(h), "plugin.log");
	return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
};

let stderr: string[] = [];
let spy: ReturnType<typeof spyOn> | undefined;
beforeEach(() => {
	stderr = [];
	spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => void stderr.push(args.join(" ")));
});
afterEach(() => spy?.mockRestore());

describe("/clm budget", () => {
	test("TUI parse: shorthand for /clm config budget", () => {
		expect(parseClmCommand("/clm budget")).toEqual({ kind: "config-show", setting: "budget" });
		expect(parseClmCommand("/clm budget 64k")).toEqual({ kind: "config-set", setting: "budget", value: "64k" });
		expect(parseClmCommand("/clm BUDGET window")).toEqual({ kind: "config-set", setting: "budget", value: "window" });
		expect(CLM_USAGE).toContain("budget [value]");
	});

	test("server command: shows and changes the budget", async () => {
		const h = await load();
		expect(await command(h, STATUS_COMMAND, "budget")).toContain("Budget: 32k");
		expect(await command(h, STATUS_COMMAND, "budget 64k")).toContain("CLM Budget: 64k.");
		const overrides = JSON.parse(readFileSync(join(mirrors(h), `clm-${SESSION}`, "overrides.json"), "utf8"));
		expect(overrides).toEqual({ version: 1, overrides: { budget: 64_000 } });
		expect(await command(h, STATUS_COMMAND, "budget lots")).toContain("failed");
	});

	test("server command: percentages and the default share", async () => {
		const h = await load({ budget: undefined });
		expect(await command(h, STATUS_COMMAND, "budget")).toContain("Budget: 50% — ");
		expect(await command(h, STATUS_COMMAND, "budget 25%")).toContain("CLM Budget: 25%.");
		const file = () => JSON.parse(readFileSync(join(mirrors(h), `clm-${SESSION}`, "overrides.json"), "utf8"));
		expect(file()).toEqual({ version: 1, overrides: { budget: "25%" } });
		expect(await command(h, STATUS_COMMAND, "config budget 100%")).toContain("CLM Budget: 100%.");
		expect(file()).toEqual({ version: 1, overrides: { budget: "100%" } });
		expect(await command(h, STATUS_COMMAND, "budget 101%")).toContain("failed");
		expect(file()).toEqual({ version: 1, overrides: { budget: "100%" } });
		expect(await command(h, STATUS_COMMAND, "budget 50%")).toContain("CLM Budget: 50%.");
		expect(file()).toEqual({ version: 1, overrides: {} });
	});
});

describe("/clm-compact", () => {
	test("refused when CLM is off for the session", async () => {
		const h = await load();
		await request(h, v2Conversation());
		await command(h, STATUS_COMMAND, "off");
		const text = await command(h, COMPACT_COMMAND);
		expect(text).toContain("CLM is off for this session");
		expect(text).not.toContain("Compact your live context now.");
		expect(h.prompts).toEqual([]);
		expect(logged(h).some((line) => line.includes(" warn ") && line.includes("CLM is off"))).toBe(true);
	});

	test("refused when the context is empty", async () => {
		const h = await load();
		expect(await command(h, COMPACT_COMMAND)).toContain("Nothing to compact yet");
		await request(h, [userMessage("msg_u1", "only the task")]);
		expect(await command(h, COMPACT_COMMAND)).toContain("Nothing to compact yet");
		expect(h.prompts).toEqual([]);
	});

	test("the size is measured on the last request", async () => {
		const h = await load();
		await request(h, v2Conversation("x".repeat(40_000)));
		const text = await command(h, COMPACT_COMMAND, "keep the tests");
		expect(text).toStartWith("Compact your live context now.");
		// 40k characters of tool output ≈ 10k tokens; the old figure was 0 before any request.
		expect(text).toMatch(/1\d(\.\d)?k|10,\d{3}|1\d,\d{3}/);
		expect(text).toContain("keep the tests");
	});

	test("idleEstimate follows the accepted revision", async () => {
		const clm = await ClmSession.open(SESSION, settings());
		const raw = conversation("x".repeat(8_000));
		const before = clm.idleEstimate(raw)!;
		expect(before).toBeGreaterThan(2_000);
		await clm.transform(structuredClone(raw));
		writeFileSync(clm.mirrorPath, replaceBody(readFileSync(clm.mirrorPath, "utf8"), blockId(clm.baseline!.snapshot, "toolResult", 0), "short"));
		await clm.transform(structuredClone(raw));
		expect(clm.state.checkpoint?.revision).toBe(1);
		expect(clm.idleEstimate(raw)!).toBeLessThan(before - 1_500);
		expect(clm.idleEstimate([])).toBeUndefined();
	});
});

describe("toasts", () => {
	test("the composition warning is shown once per session", async () => {
		const clm = await ClmSession.open(SESSION, settings());
		const alerts: string[] = [];
		const notices: string[] = [];
		const send = async (raw: OcMessage[]) => {
			const result = await clm.transform(structuredClone(raw));
			alerts.push(result.alert ?? "");
			notices.push(result.notices.join(" "));
		};
		const edit = () => writeFileSync(clm.mirrorPath, replaceBody(readFileSync(clm.mirrorPath, "utf8"), blockId(clm.baseline!.snapshot, "toolResult", 0), "short"));
		const histories = ["a", "b", "c", "d"].map((tag) => [
			user(`msg_${tag}1`, `Task ${tag}.`),
			assistant(`msg_${tag}2`, "Looking.", [{ callID: `call_${tag}`, output: `output ${tag} ${"z".repeat(200)}` }]),
			assistant(`msg_${tag}3`, "Done."),
		]);
		// Each request commits the edit made on the previous one, and finds the history changed
		// under it before the revision was ever used: consecutive drops.
		for (const raw of histories) {
			await send(raw);
			edit();
		}
		expect(notices.filter((notice) => notice.includes("was dropped"))).toHaveLength(3);
		expect(alerts.filter((alert) => alert.includes(COMPOSITION_WARNING))).toHaveLength(1);
	});

	test("ignored saved settings are logged once, again only when the warning changes", async () => {
		const h = await load();
		await request(h, v2Conversation());
		const overrides = join(mirrors(h), `clm-${SESSION}`, "overrides.json");
		writeFileSync(overrides, JSON.stringify({ version: 1, overrides: { budget: "lots" } }));
		await request(h, v2Conversation());
		await request(h, v2Conversation());
		const shown = () => logged(h).filter((line) => line.includes("saved settings partly ignored"));
		expect(shown()).toHaveLength(1);
		expect(shown()[0]).toContain("budget");
		writeFileSync(overrides, JSON.stringify({ version: 1, overrides: { cap: 100 } }));
		await request(h, v2Conversation());
		expect(shown()).toHaveLength(2);
	});
});

describe("TUI surfaces (pure parts)", () => {
	const base = { editing: true, settings: resolveSettings({ budget: "32k" }, {}, "/tmp") };
	const timeline = (tokens: number, measured: boolean) => ({ points: [{ tokens, measured }], markers: [], peakTokens: tokens, turnStarts: [] }) as never;

	test("detail lines: calibration, compaction, steering, annotations", () => {
		expect(detailLines(base, { budgetInfo: { limit: 30_000, tooSmall: false }, calibration: { factor: 1.234, samples: 3 }, steering: { name: "brief.md", hash: "abcd1234", path: "/x/brief.md" }, annotations: { active: 2, archived: 1, total: 4 } })).toEqual([
			"Estimate ×1.23, calibrated from 3 provider counts",
			"Compact at OpenCode's threshold the model compacts first, OpenCode's compaction is the fallback",
			"Steering brief.md (sha256 abcd1234…)",
			"Annotations 2 continuity/pin · 1 archive · 4 total",
		]);
		const off = { editing: true, settings: resolveSettings({ compaction: "on" }, {}, "/tmp") };
		expect(detailLines(off, { calibration: { factor: 1, samples: 0 }, annotations: { active: 0, archived: 0, total: 0 } })).toEqual([
			"Estimate not calibrated yet (characters ÷ 4 until the provider reports a size)",
			"Compact OpenCode's automatic compaction, unchanged",
			"Annotations none",
		]);
		expect(detailLines(base, {})).toEqual(["Compact at OpenCode's threshold the model compacts first, OpenCode's compaction is the fallback"]);
	});

	test("annotation counts come from annotations.jsonl as the server reconstructs them", async () => {
		const clm = await ClmSession.open(SESSION, settings());
		const raw = conversation();
		await clm.transform(structuredClone(raw));
		const id = blockId(clm.lastSnapshot!, "toolResult", 0);
		const source = clm.blockSource(id)!;
		const create = (title: string, retention: "continuity" | "archive" | "pin") => clm.annotations.create({
			sessionId: SESSION, blockId: id, revision: source.revision, message: source.message,
			title, reason: "r", futureAction: "f", retention,
		});
		await create("one", "continuity");
		await create("two", "archive");
		await create("three", "pin");
		const files = await readSessionDirectory(clm.store.directory, SESSION);
		expect(files.annotations).toEqual({ active: 2, archived: 1, total: 3 });
		expect(buildPanelModel(files).annotations).toEqual({ active: 2, archived: 1, total: 3 });
		expect(countAnnotations("not json\n")).toEqual({ active: 0, archived: 0, total: 0 });
	});
});

/** `history` after an OpenCode compaction: compaction request, its summary, a new user turn. */
function compactedHistory(history: OcMessage[], tailStart?: string): OcMessage[] {
	const request: OcMessage = {
		info: { ...user("msg_c1", "").info },
		parts: [part("msg_c1", { type: "compaction", auto: false, ...(tailStart ? { tail_start_id: tailStart } : {}) })],
	};
	const summary = assistant("msg_s1", "Summary: the repository was inspected.");
	summary.info = { ...summary.info, parentID: "msg_c1", summary: true };
	return [...history, request, summary, user("msg_u9", "Continue.")];
}

/** A size as `formatTokens` prints it ("900", "10,046", "12k", "1.2k"), in tokens. */
function tokenFigure(text: string | undefined): number {
	if (!text) return Number.NaN;
	return text.endsWith("k") ? Number(text.slice(0, -1)) * 1_000 : Number(text.replaceAll(",", ""));
}

describe("review fixes (block 6)", () => {
	const ids = (messages: OcMessage[]) => messages.map((message) => message.info.id);

	test("filterCompacted: no compaction leaves the history unchanged", () => {
		const raw = conversation();
		expect(ids(filterCompacted(raw))).toEqual(ids(raw));
	});

	test("filterCompacted: a completed compaction starts the history at its request", () => {
		expect(ids(filterCompacted(compactedHistory(conversation())))).toEqual(["msg_c1", "msg_s1", "msg_u9"]);
	});

	test("filterCompacted: an unfinished summary does not cut the history", () => {
		const raw = compactedHistory(conversation());
		const summary = raw.find((message) => message.info.id === "msg_s1")!;
		summary.info = { ...summary.info, finish: undefined };
		expect(ids(filterCompacted(raw))).toEqual(ids(raw));
	});

	test("filterCompacted: a retained tail follows the summary", () => {
		const raw = compactedHistory([...conversation(), user("msg_u5", "Next."), assistant("msg_a5", "Done next.")], "msg_u5");
		expect(ids(filterCompacted(raw))).toEqual(["msg_c1", "msg_s1", "msg_u5", "msg_a5", "msg_u9"]);
	});

	test("/clm-compact gives a size within range in the prompt", async () => {
		const h = await load();
		await request(h, v2Conversation("x".repeat(40_000)));
		const text = await command(h, COMPACT_COMMAND);
		const figure = /about ([\d.,k]+) tokens/.exec(text)?.[1];
		expect(tokenFigure(figure)).toBeGreaterThan(9_000);
		expect(tokenFigure(figure)).toBeLessThan(13_000);
	});

	test("/clm-compact reads the compact prompt the saved settings name", async () => {
		const h = await load();
		await request(h, v2Conversation());
		const template = join(tempDir("clm-template-"), "compact.md");
		writeFileSync(template, "Own compact prompt: {{current}}");
		writeFileSync(join(mirrors(h), `clm-${SESSION}`, "overrides.json"), JSON.stringify({ version: 1, overrides: { compactPrompt: template } }));
		expect(await command(h, COMPACT_COMMAND)).toStartWith("Own compact prompt:");
	});

	test("a base steering document that does not load is reported once, not as ignored saved settings", async () => {
		const h = await load({ steering: join(tempDir("clm-steer-"), "missing.md") });
		await request(h, v2Conversation());
		await request(h, v2Conversation());
		expect(stderr.filter((line) => line.includes("steering document not loaded"))).toHaveLength(1);
		expect(stderr.some((line) => line.includes("saved settings partly ignored"))).toBe(false);
		expect(await command(h, STATUS_COMMAND, "status")).toContain("steering document not loaded");
	});

	test("alerts raised while CLM is off are still shown", async () => {
		const h = await load();
		await request(h, v2Conversation());
		writeFileSync(join(mirrors(h), `clm-${SESSION}`, "overrides.json"), JSON.stringify({ version: 1, overrides: { editing: false, budget: "lots" } }));
		await request(h, v2Conversation());
		expect(logged(h).filter((line) => line.includes("saved settings partly ignored"))).toHaveLength(1);
	});

	test("a second /clm-compact is refused until the model receives the first", async () => {
		const h = await load();
		await request(h, v2Conversation("x".repeat(4_000)));
		const first = await command(h, COMPACT_COMMAND);
		expect(first).toStartWith("Compact your live context now.");
		const second = await command(h, COMPACT_COMMAND);
		expect(second).toContain("already queued");
		expect(second).not.toContain("Compact your live context now.");
		expect(h.prompts).toHaveLength(1);
		// A request without the prompt (the running step) keeps it pending.
		await request(h, v2Conversation("x".repeat(4_000)));
		expect(await command(h, COMPACT_COMMAND)).toContain("already queued");
		// The request that carries the prompt ends it.
		await request(h, [...v2Conversation("x".repeat(4_000)), userMessage("msg_u7", first)]);
		expect(await command(h, COMPACT_COMMAND)).toStartWith("Compact your live context now.");
	});

	test("two /clm-compact invocations at once: only one prompt is sent", async () => {
		const h = await load();
		await request(h, v2Conversation("x".repeat(4_000)));
		const replies = await Promise.all([command(h, COMPACT_COMMAND), command(h, COMPACT_COMMAND)]);
		expect(h.prompts).toHaveLength(1);
		expect(h.synthetic.filter((reply) => reply.text.includes("already queued"))).toHaveLength(1);
		expect(replies).toHaveLength(2);
	});

	test("a refused /clm-compact (CLM off) leaves nothing pending", async () => {
		const h = await load();
		await request(h, v2Conversation("x".repeat(4_000)));
		writeFileSync(join(mirrors(h), `clm-${SESSION}`, "overrides.json"), JSON.stringify({ version: 1, overrides: { editing: false } }));
		expect(await command(h, COMPACT_COMMAND)).toContain("CLM is off");
		rmSync(join(mirrors(h), `clm-${SESSION}`, "overrides.json"));
		expect(await command(h, COMPACT_COMMAND)).toStartWith("Compact your live context now.");
	});

	test("a pending /clm-compact ends when the session goes idle without it", async () => {
		const h = await load();
		await request(h, v2Conversation("x".repeat(4_000)));
		await command(h, COMPACT_COMMAND);
		expect(await command(h, COMPACT_COMMAND)).toContain("already queued");
		await h.emit({ type: "session.execution.succeeded", data: { sessionID: SESSION } });
		expect(await command(h, COMPACT_COMMAND)).toStartWith("Compact your live context now.");
	});
});
