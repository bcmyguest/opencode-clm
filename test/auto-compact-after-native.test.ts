import { expect, test } from "bun:test";
import { conversation, load, request } from "./v2-harness.ts";
import type { V2Message } from "../src/opencode-v2.ts";
import { SESSION } from "./fixtures.ts";
test("no compaction prompt after OpenCode compacts the context itself", async () => {
	const h = await load();
	const first = await request(h, conversation("x".repeat(340_000)));
	expect(JSON.stringify(first.messages.at(-1))).toContain("Compact your live context now");
	await h.emit({ type: "session.compaction.started", data: { sessionID: SESSION, reason: "auto" } });
	await h.emit({ type: "session.compaction.ended", data: { sessionID: SESSION } });
	const small: V2Message[] = [
		{ id: "msg_u1", role: "user", content: [{ type: "text", text: "Inspect the repository and report." }] },
		{ id: "msg_s", role: "user", content: [{ type: "text", text: "<conversation-checkpoint>summary</conversation-checkpoint>" }] },
		{ id: "msg_a9", role: "assistant", content: [{ type: "text", text: "Continuing." }] },
	];
	const after = await request(h, small);
	expect(JSON.stringify(after.messages.at(-1))).not.toContain("Compact your live context now");
});

const user = (text: string): V2Message[] => [{ id: "msg_u1", role: "user", content: [{ type: "text", text }] }];
const PROMPT = "Compact your live context now";

test("one large growth keeps the trigger early until a compaction resets it", async () => {
	const control = await load();
	await request(control, user("Inspect the repository and report."));
	expect(JSON.stringify((await request(control, conversation("x".repeat(160_000)))).messages.at(-1))).not.toContain(PROMPT);
	// About 45k tokens plus the 39k growth seen before reaches the 84k threshold.
	expect(JSON.stringify((await request(control, conversation("x".repeat(180_000)))).messages.at(-1))).toContain(PROMPT);

	const h = await load();
	await request(h, user("Inspect the repository and report."));
	await request(h, conversation("x".repeat(160_000)));
	await h.emit({ type: "session.compaction.started", data: { sessionID: SESSION, reason: "auto" } });
	await h.emit({ type: "session.compaction.ended", data: { sessionID: SESSION } });
	expect(JSON.stringify((await request(h, conversation("x".repeat(180_000)))).messages.at(-1))).not.toContain(PROMPT);
});
