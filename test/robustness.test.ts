// Robustness (parity block 5): user reports for mirror and checkpoint failures (T4, R6), a
// steering file that does not load (S7), and a mirror directory that cannot be created (M1).
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { STATUS_COMMAND } from "../index.ts";
import { ClmSession } from "../src/clm.ts";
import type { V2Message } from "../src/opencode-v2.ts";
import { buildPanelModel } from "../src/panel/model.ts";
import { initialPanelState, settingsPage } from "../src/panel/view.ts";
import { readSessionDirectory } from "../src/session-files.ts";
import type { OcMessage } from "../src/opencode.ts";
import { conversation, SESSION, settings, tempDir, toolOutput } from "./fixtures.ts";
import { blockId, replaceBody } from "./helpers.ts";
import { load as loadV2, request, type Harness as V2Harness } from "./v2-harness.ts";
import { ocToV2 } from "./v2-session.ts";

interface Harness extends V2Harness {
	/** What the plugin reported to the user: its stderr lines (warnings and errors; plugin.log holds the same). */
	reports: string[];
}

/** OpenCode 2 has no toasts: the plugin reports warnings and errors on stderr and in `<mirrorDir>/plugin.log`. */
async function load(options: Record<string, unknown>): Promise<Harness> {
	const reports: string[] = [];
	const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => void reports.push(args.map(String).join(" ")));
	try {
		return { ...(await loadV2(options)), reports };
	} finally {
		// Keep collecting: the spy stays until the test file ends, each harness its own list.
		spies.push(spy);
	}
}

const spies: Array<ReturnType<typeof spyOn>> = [];
afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
});

const errors = (h: Harness) => h.reports.filter((line) => line.startsWith("[opencode-clm] error: "));
const warnings = (h: Harness) => h.reports.filter((line) => line.startsWith("[opencode-clm] warn: "));
const pluginLog = (h: Harness, mirrorDir = join(h.directory, "mirrors")) => readFileSync(join(mirrorDir, "plugin.log"), "utf8");

async function transform(h: Harness, messages: OcMessage[]): Promise<V2Message[]> {
	return (await request(h, ocToV2(messages))).messages;
}

/** The system prompt of a request (the protocol section and steering go in there). */
async function systemPrompt(h: Harness): Promise<string> {
	return (await request(h, ocToV2(conversation()))).system.map((part) => part.text).join("\n");
}

async function command(h: Harness, text: string): Promise<string> {
	await h.commands.get(STATUS_COMMAND)!.execute({ sessionID: SESSION, prompt: { text }, delivery: "queue" });
	return h.synthetic.at(-1)!.text;
}

const status = (h: Harness) => command(h, "status");

describe("T4/R6: failures reach the user, not only the model", () => {
	test("a mirror that cannot be read or rewritten: model notice and user error", async () => {
		const clm = await ClmSession.open(SESSION, settings());
		await clm.transform(structuredClone(conversation()));
		// The mirror path becomes a directory: reading and rewriting it fail.
		rmSync(clm.mirrorPath);
		mkdirSync(clm.mirrorPath);
		writeFileSync(join(clm.mirrorPath, "x"), "");
		const result = await clm.transform(structuredClone(conversation()));
		expect(result.notices.join("\n")).toContain("[CLM] Could not refresh the mirror");
		expect(result.errors?.some((error) => error.startsWith("could not refresh the mirror"))).toBe(true);
		// Errors are reported once.
		rmSync(clm.mirrorPath, { recursive: true });
		expect((await clm.transform(structuredClone(conversation()))).errors).toBeUndefined();
	});

	test("an edit whose checkpoint cannot be saved: model notice and user error", async () => {
		const clm = await ClmSession.open(SESSION, settings());
		const raw = conversation();
		await clm.transform(structuredClone(raw));
		writeFileSync(clm.mirrorPath, replaceBody(readFileSync(clm.mirrorPath, "utf8"), blockId(clm.baseline!.snapshot, "toolResult", 0), "short"));
		// state.json becomes a directory: the atomic write's rename fails.
		const state = join(clm.store.directory, "state.json");
		rmSync(state, { force: true });
		mkdirSync(state);
		writeFileSync(join(state, "x"), "");
		const result = await clm.transform(structuredClone(raw));
		expect(result.notices.join("\n")).toContain("Revision 1 was not applied: it could not be saved");
		expect(result.errors?.some((error) => error.startsWith("revision 1 could not be saved"))).toBe(true);
		expect(toolOutput(result.messages[1], "call_1")).not.toBe("short");
	});

	test("the plugin reports and logs transform errors", async () => {
		const h = await load({});
		await transform(h, structuredClone(conversation()));
		const mirror = join(h.directory, "mirrors", `clm-${SESSION}`, "LIVE_CONTEXT.md");
		rmSync(mirror);
		mkdirSync(mirror);
		writeFileSync(join(mirror, "x"), "");
		await transform(h, structuredClone(conversation()));
		expect(errors(h).join("\n")).toContain("could not refresh the mirror");
		expect(pluginLog(h)).toContain("could not refresh the mirror");
	});
});

describe("S7: a steering file that does not load", () => {
	test("the plugin keeps running protocol-only and says why", async () => {
		const h = await load({ steering: "/nonexistent/brief.md" });
		expect(h.reports.join("\n")).toContain("/nonexistent/brief.md");
		expect(h.reports.join("\n")).toContain("steering document not loaded");
		const prompt = await systemPrompt(h);
		expect(prompt).toContain("Editable context");
		expect(prompt).not.toContain("Context-management guidance");
		await transform(h, structuredClone(conversation()));
		expect(readFileSync(join(h.directory, "mirrors", `clm-${SESSION}`, "LIVE_CONTEXT.md"), "utf8")).toContain("LIVE_CONTEXT");
		expect(await status(h)).toContain("steering document not loaded");
	});
});

describe("S7 review fixes", () => {
	test("`/clm config steering <path>` recovers a session whose base file did not load", async () => {
		const h = await load({ steering: "/nonexistent/brief.md" });
		await transform(h, structuredClone(conversation()));
		const brief = join(h.directory, "brief.md");
		writeFileSync(brief, "# Brief\n\nKeep the newest test output.\n");
		await command(h, `config steering ${brief}`);
		expect(await status(h)).not.toContain("steering document not loaded");
		expect(await systemPrompt(h)).toContain("Keep the newest test output.");
	});
});

describe("M1: a mirror directory that cannot be created", () => {
	test("an explicit mirrorDir that fails: the session uses the project default and says so", async () => {
		const blocked = join(tempDir("clm-blocked-"), "file");
		writeFileSync(blocked, "not a directory");
		const h = await load({ mirrorDir: join(blocked, "mirrors") });
		await transform(h, structuredClone(conversation()));
		const fallback = join(h.directory, ".opencode", "clm", `clm-${SESSION}`);
		expect(readFileSync(join(fallback, "LIVE_CONTEXT.md"), "utf8")).toContain("LIVE_CONTEXT");
		expect(await systemPrompt(h)).toContain(join(fallback, "LIVE_CONTEXT.md"));
		const warning = warnings(h).find((line) => line.includes("could not use the configured mirrorDir"));
		expect(warning).toContain(join(blocked, "mirrors"));
		expect(warning).toContain(fallback);
		expect(readFileSync(join(fallback, "events.jsonl"), "utf8")).toContain("mirror-dir-fallback");
	});

	test("the default itself fails: raw history, and one error report however many requests", async () => {
		const h = await load({ mirrorDir: undefined });
		// <project>/.opencode is a file: the default cannot be created.
		writeFileSync(join(h.directory, ".opencode"), "");
		const raw = ocToV2(conversation());
		expect(await transform(h, structuredClone(conversation()))).toEqual(raw);
		expect(await transform(h, structuredClone(conversation()))).toEqual(raw);
		const notActive = errors(h).filter((line) => line.includes("not active"));
		expect(notActive).toHaveLength(1);
		expect(notActive[0]).toContain("raw history");
		expect(h.reports.some((line) => line.includes("could not use the configured mirrorDir"))).toBe(false);
	});

	test("a failure that is not about the directory does not move the session", async () => {
		const h = await load({});
		const sessionDir = join(h.directory, "mirrors", `clm-${SESSION}`);
		mkdirSync(sessionDir, { recursive: true });
		// overrides.json as a directory: reading it fails inside ClmSession.open, after the store.
		mkdirSync(join(sessionDir, "overrides.json"));
		await transform(h, structuredClone(conversation()));
		expect(h.reports.some((line) => line.includes("could not use the configured mirrorDir"))).toBe(false);
		expect(existsSync(join(h.directory, ".opencode", "clm", `clm-${SESSION}`))).toBe(false);
	});
});

describe("block 5 review fixes", () => {
	test("an unwritable mirror is reported once until a write succeeds again", async () => {
		const clm = await ClmSession.open(SESSION, settings());
		await clm.transform(structuredClone(conversation()));
		const block = () => {
			rmSync(clm.mirrorPath, { recursive: true, force: true });
			mkdirSync(clm.mirrorPath);
			writeFileSync(join(clm.mirrorPath, "x"), "");
		};
		const refreshErrors = async () =>
			((await clm.transform(structuredClone(conversation()))).errors ?? []).filter((error) => error.startsWith("could not refresh the mirror"));
		block();
		expect(await refreshErrors()).toHaveLength(1);
		expect(await refreshErrors()).toHaveLength(0);
		// The model notice still says so on every request.
		expect((await clm.transform(structuredClone(conversation()))).notices.join("\n")).toContain("Could not refresh the mirror");
		rmSync(clm.mirrorPath, { recursive: true });
		expect(await refreshErrors()).toHaveLength(0);
		block();
		expect(await refreshErrors()).toHaveLength(1);
	});

	test("a per-session steering file that does not load reaches snapshot.json and the panel's settings page", async () => {
		const h = await load({});
		const directory = join(h.directory, "mirrors", `clm-${SESSION}`);
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "overrides.json"), JSON.stringify({ version: 1, overrides: { steering: "/nonexistent/session-brief.md" } }));
		await transform(h, structuredClone(conversation()));
		const snapshot = JSON.parse(readFileSync(join(directory, "snapshot.json"), "utf8"));
		expect(snapshot.steeringError).toContain("/nonexistent/session-brief.md");
		const model = buildPanelModel(await readSessionDirectory(directory, SESSION));
		expect(model.steeringError).toContain("/nonexistent/session-brief.md");
		const page = settingsPage(model, initialPanelState("settings"), 100).lines.map((line) => line.map((part) => part.text).join("")).join("\n");
		expect(page).toContain("steering document not loaded");
		// Fixed again: the snapshot drops the error.
		writeFileSync(join(directory, "overrides.json"), JSON.stringify({ version: 1, overrides: {} }));
		await transform(h, structuredClone(conversation()));
		expect(JSON.parse(readFileSync(join(directory, "snapshot.json"), "utf8")).steeringError).toBeUndefined();
	});

	test("the base steering error reaches snapshot.json and the panel's settings page", async () => {
		const h = await load({ steering: "/nonexistent/brief.md" });
		await transform(h, structuredClone(conversation()));
		const directory = join(h.directory, "mirrors", `clm-${SESSION}`);
		const snapshot = JSON.parse(readFileSync(join(directory, "snapshot.json"), "utf8"));
		expect(snapshot.steeringError).toContain("/nonexistent/brief.md");
		const model = buildPanelModel(await readSessionDirectory(directory, SESSION));
		expect(model.steeringError).toContain("/nonexistent/brief.md");
		const page = settingsPage(model, initialPanelState("settings"), 100).lines.map((line) => line.map((part) => part.text).join("")).join("\n");
		expect(page).toContain("steering document not loaded");
		expect(page).toContain("/nonexistent/brief.md");
	});
});
