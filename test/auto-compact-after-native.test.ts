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
