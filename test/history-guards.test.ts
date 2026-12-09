// Block 4 review fixes: compaction rebase before restore, the stamp's guards and error
// path, corrupt origin history, and `/clm reset` against a pending history write.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ClmSession } from "../src/clm.ts";
import { HISTORY_DIR, loadHistory, type HistoryEntry } from "../src/history.ts";
import type { OcMessage } from "../src/opencode.ts";
import { assistant, conversation, SESSION, settings, tempDir, toolOutput, user } from "./fixtures.ts";
import { blockId, replaceBody } from "./helpers.ts";
import { loadSession, ocToV2 } from "./v2-session.ts";

const eventsOf = (directory: string) => {
	const path = join(directory, "events.jsonl");
	return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>) : [];
};

async function editToolResult(clm: ClmSession, raw: OcMessage[], nth: number, body: string) {
	await clm.transform(structuredClone(raw));
	writeFileSync(clm.mirrorPath, replaceBody(readFileSync(clm.mirrorPath, "utf8"), blockId(clm.baseline!.snapshot, "toolResult", nth), body));
}

/** r1 over conversation(), r2 over that plus msg_a3. */
async function twoRevisions(clm: ClmSession) {
	const raw1 = conversation();
	await editToolResult(clm, raw1, 0, "first");
	const raw2 = [...structuredClone(raw1), assistant("msg_a3", "More.", [{ callID: "call_3", output: "y".repeat(300) }])];
	await editToolResult(clm, raw2, 2, "second");
	await clm.transform([...structuredClone(raw2), assistant("msg_a4", "Done.")]);
	expect(clm.state.revision).toBe(2);
	return { raw1, raw2 };
}

function forkOf(raw: OcMessage[], sessionID: string): OcMessage[] {
	const ids = new Map(raw.map((message, index) => [message.info.id, `msg_f${index}`]));
	return raw.map((message) => ({
		info: { ...structuredClone(message.info), id: ids.get(message.info.id)!, sessionID },
		parts: message.parts.map((part, index) => ({ ...structuredClone(part), id: `prt_g${message.info.id}_${index}`, sessionID, messageID: ids.get(message.info.id)! })),
	}));
}

describe("restore guards", () => {
	test("a reported compaction rebases even when an older checkpoint would still fit", async () => {
		const clm = await ClmSession.open(SESSION, settings());
		const { raw1 } = await twoRevisions(clm);
		// The summarized history still starts with r1's source, but it is a compaction.
		const summary = assistant("msg_c2", "Summary of work.");
		summary.info.summary = true;
		clm.compacted = true;
		const result = await clm.transform([...structuredClone(raw1), summary, user("msg_c3", "Continue.")]);
		expect(clm.state.lastOutcome?.kind).toBe("compacted");
		expect(clm.state.checkpoint).toBeUndefined();
		expect(result.notices.join("\n")).not.toContain("restored");
		expect(eventsOf(clm.store.directory).some((event) => event.event === "restored")).toBe(false);
		expect(toolOutput(result.messages[1], "call_1")).toStartWith("big output");
	});

	test("a reset between an accept and its history write keeps the reset edit out of the history", async () => {
		const clm = await ClmSession.open(SESSION, settings());
		await twoRevisions(clm);
		const entry = (await loadHistory(clm.store.directory)).entries[0]!;
		await clm.resetProjection("/clm reset");
		// The write that was still pending when the user reset.
		await (clm as unknown as { remember(entry: HistoryEntry): Promise<void> }).remember(entry);
		expect(existsSync(join(clm.store.directory, HISTORY_DIR))).toBe(false);
	});

	test("the restore notice puts the reason after a colon, without nested parentheses", async () => {
		const clm = await ClmSession.open(SESSION, settings());
		const { raw1 } = await twoRevisions(clm);
		const result = await clm.transform([...structuredClone(raw1), assistant("msg_a5", "x")]);
		const notice = result.notices.find((candidate) => candidate.includes("restored revision 1"))!;
		expect(notice).toContain("no longer matches OpenCode's history: ");
		expect(notice).not.toContain(".)");
		expect(notice).not.toContain(".;");
	});

	test("corrupt files in the origin's history are logged during a fork restore", async () => {
		const base = settings();
		const origin = await ClmSession.open(SESSION, base);
		const { raw2 } = await twoRevisions(origin);
		writeFileSync(join(origin.store.directory, HISTORY_DIR, "r9.json"), "{broken");
		const fork = await ClmSession.open("ses_fork", base);
		fork.forkOrigin = { sessionID: SESSION, directory: origin.store.directory };
		const result = await fork.transform(forkOf(raw2, "ses_fork"));
		expect(toolOutput(result.messages[1], "call_1")).toBe("first");
		expect(eventsOf(fork.store.directory).find((event) => event.event === "history-ignored")).toMatchObject({ origin: SESSION, files: ["r9.json"] });
	});
});

describe("stamp guards and errors", () => {
	async function load(session: Parameters<typeof loadSession>[0]) {
		const h = await loadSession(session);
		return { ...h, transform: (messages: OcMessage[]) => h.transform(ocToV2(messages)), sessionDir: join(h.mirrorDir, `clm-${SESSION}`) };
	}

	test("a child (subagent) session is not stamped", async () => {
		const h = await load({ get: async () => ({ id: SESSION, parentID: "ses_parent", metadata: {} }) });
		await h.transform(conversation());
		expect(h.updates).toEqual([]);
	});

	test("a session with CLM off is not stamped until CLM is turned on", async () => {
		let gets = 0;
		const h = await load({ get: async () => { gets++; return { id: SESSION }; } });
		mkdirSync(h.sessionDir, { recursive: true });
		writeFileSync(join(h.sessionDir, "overrides.json"), JSON.stringify({ version: 1, overrides: { editing: false } }));
		await h.transform(conversation());
		expect([gets, h.updates.length]).toEqual([0, 0]);
		writeFileSync(join(h.sessionDir, "overrides.json"), JSON.stringify({ version: 1, overrides: {} }));
		await h.transform(conversation());
		expect([gets, h.updates.length]).toEqual([1, 1]);
	});

	test("a failed GET or update is logged as stamp-error and the request goes on", async () => {
		const failedGet = await load({ get: async () => { throw new Error("NotFoundError"); } });
		await failedGet.transform(conversation());
		expect(failedGet.updates).toEqual([]);
		expect(eventsOf(failedGet.sessionDir).find((event) => event.event === "stamp-error")).toMatchObject({ stage: "get" });
		expect(eventsOf(failedGet.sessionDir).some((event) => event.event === "request")).toBe(true);

		const missing = await load({ get: async () => undefined });
		await missing.transform(conversation());
		expect(eventsOf(missing.sessionDir).find((event) => event.event === "stamp-error")).toMatchObject({ stage: "get" });

		const thrownUpdate = await load({ get: async () => ({ id: SESSION }), update: async () => { throw new Error("offline"); } });
		await thrownUpdate.transform(conversation());
		expect(eventsOf(thrownUpdate.sessionDir).find((event) => event.event === "stamp-error")).toMatchObject({ stage: "update", error: "offline" });
	});
});
