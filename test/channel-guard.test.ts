// Server side of the channel (src/channel-server.ts): symlinks cannot lead a read out of the
// session directory, large files are refused, and confirmed session ids are not asked for again.
import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { channelHandler } from "../src/channel-server.ts";
import { MAX_READ_BYTES, type ChannelOperation, type ChannelReply } from "../src/channel.ts";
import { SESSION, tempDir } from "./fixtures.ts";

function load() {
	const directory = tempDir("clm-channel-guard-");
	const mirror = join(directory, "mirrors");
	let gets = 0;
	const host = { opened: async () => undefined } as never;
	const handle = channelHandler({
		host,
		mirrorDir: mirror,
		directory,
		exists: async (id) => {
			gets++;
			return id === SESSION;
		},
	});
	const sessionDir = join(mirror, `clm-${SESSION}`);
	mkdirSync(sessionDir, { recursive: true });
	const send = async (operation: ChannelOperation, session = SESSION) => (await handle({ ...operation, session })) as ChannelReply;
	return { directory, sessionDir, send, gets: () => gets };
}

describe("channel read guard", () => {
	test("a symlink in the session directory cannot reach a file outside it", async () => {
		const h = load();
		const secret = join(h.directory, "secret.txt");
		writeFileSync(secret, "SECRET");
		symlinkSync(secret, join(h.sessionDir, "link.json"));
		symlinkSync(h.directory, join(h.sessionDir, "linkdir"));
		const read = await h.send({ op: "read", path: "link.json" });
		expect(read.ok).toBe(false);
		expect(read.text).toContain("outside the session directory");
		expect(read.content).toBeUndefined();
		const list = await h.send({ op: "list", path: "linkdir" });
		expect([list.ok, list.names]).toEqual([false, undefined]);
		// A link that stays inside is fine.
		writeFileSync(join(h.sessionDir, "state.json"), "{}");
		symlinkSync(join(h.sessionDir, "state.json"), join(h.sessionDir, "alias.json"));
		expect(await h.send({ op: "read", path: "alias.json" })).toMatchObject({ ok: true, content: "{}" });
		// A dangling link reads as missing.
		symlinkSync(join(h.sessionDir, "gone.json"), join(h.sessionDir, "dangling.json"));
		expect(await h.send({ op: "read", path: "dangling.json" })).toEqual({ ok: true, text: "" });
	});

	test("a file over the reply cap is refused, not sent", async () => {
		const h = load();
		writeFileSync(join(h.sessionDir, "events.jsonl"), "x".repeat(MAX_READ_BYTES + 1));
		const reply = await h.send({ op: "read", path: "events.jsonl" });
		expect(reply.ok).toBe(false);
		expect(reply.text).toContain(`${MAX_READ_BYTES + 1} bytes`);
		expect(reply.content).toBeUndefined();
		writeFileSync(join(h.sessionDir, "events.jsonl"), "x".repeat(MAX_READ_BYTES));
		expect((await h.send({ op: "read", path: "events.jsonl" })).content).toHaveLength(MAX_READ_BYTES);
	});

	test("a confirmed session id is not looked up again; an unknown one is, every time", async () => {
		const h = load();
		for (let index = 0; index < 3; index++) expect((await h.send({ op: "list", path: "" })).ok).toBe(true);
		expect(h.gets()).toBe(1);
		await h.send({ op: "locate" }, "ses_other");
		await h.send({ op: "locate" }, "ses_other");
		expect(h.gets()).toBe(3);
	});
});
