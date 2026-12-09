// The turn-free TUI ↔ server channel: request and reply checks and the client (src/channel.ts),
// and the server plugin's RPC handler (src/channel-server.ts) as src/v2.ts registers it.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { channelHandler } from "../src/channel-server.ts";
import { CHANNEL, ChannelTimeout, createChannelClient, parseReply, parseRequest, type ChannelOperation, type ChannelReply, type ChannelRequest } from "../src/channel.ts";
import { STATUS_COMMAND } from "../src/commands.ts";
import { ocToV2 } from "./v2-session.ts";
import { assistant, conversation, SESSION, tempDir } from "./fixtures.ts";
import { load as loadV2, type Harness } from "./v2-harness.ts";

describe("channel messages", () => {
	test("requests and replies parse back to themselves", () => {
		const requests: ChannelRequest[] = [
			{ session: SESSION, op: "locate" },
			{ session: SESSION, op: "set", setting: "budget", value: "20k with spaces" },
			{ session: SESSION, op: "settings-reset" },
			{ session: SESSION, op: "reset" },
			{ session: SESSION, op: "read", path: "revisions/r1.json" },
			{ session: SESSION, op: "list", path: "" },
		];
		for (const request of requests) expect(parseRequest(JSON.parse(JSON.stringify(request)))).toEqual(request);
		const reply: ChannelReply = { ok: true, text: "", directory: "/p/.opencode/clm/clm-x", root: "/p" };
		expect(parseReply(JSON.parse(JSON.stringify(reply)))).toEqual(reply);
		const content: ChannelReply = { ok: true, text: "", content: "{\"a\": 1}\n", names: ["r1.json"] };
		expect(parseReply(content)).toEqual(content);
	});

	test("malformed requests and replies parse to nothing", () => {
		for (const value of [undefined, 42, "reset", [1], {}, { session: SESSION, op: "delete" }, { session: SESSION, op: "set", setting: "budget" }, { session: "", op: "reset" }, { op: "reset" }, { session: SESSION, op: "read" }]) {
			expect(parseRequest(value)).toBeUndefined();
		}
		for (const value of [undefined, "ok", { ok: "yes", text: "" }, { ok: true }]) expect(parseReply(value)).toBeUndefined();
		expect(parseReply({ ok: true, text: "", names: ["a", 1] })).toEqual({ ok: true, text: "" });
	});

	test("the client sends the session with the operation and checks the reply", async () => {
		const sent: ChannelRequest[] = [];
		const client = createChannelClient({
			call: async (request) => {
				sent.push(request);
				return request.op === "reset" ? { ok: true, text: "done" } : { nonsense: true };
			},
			timeoutMs: 50,
		});
		expect(await client.request(SESSION, { op: "reset" })).toEqual({ ok: true, text: "done" });
		expect(sent).toEqual([{ session: SESSION, op: "reset" }]);
		await expect(client.request(SESSION, { op: "locate" })).rejects.toThrow("malformed reply");
	});

	test("no answer times out; a refused call rejects at once with its reason", async () => {
		const silent = createChannelClient({ call: () => new Promise(() => undefined), timeoutMs: 30 });
		await expect(silent.request(SESSION, { op: "reset" })).rejects.toBeInstanceOf(ChannelTimeout);
		const refused = createChannelClient({ call: async () => Promise.reject({ code: "rpc.method_not_found" }), timeoutMs: 10_000 });
		const started = performance.now();
		await expect(refused.request(SESSION, { op: "reset" })).rejects.toThrow("rpc.method_not_found");
		expect(performance.now() - started).toBeLessThan(2_000);
		const offline = createChannelClient({ call: async () => { throw new Error("offline"); } });
		await expect(offline.request(SESSION, { op: "reset" })).rejects.toThrow("offline");
	});
});

async function load() {
	const h = await loadV2();
	const handlers = h.rpc.get(CHANNEL.id);
	if (!handlers?.request) throw new Error("the server registered no channel");
	const mirror = join(h.directory, "mirrors");
	const send = async (operation: ChannelOperation, session = SESSION) => (await handlers.request!({ ...operation, session })) as ChannelReply;
	return { h, mirror, send };
}

const overrides = (mirror: string, sessionID = SESSION) => {
	const path = join(mirror, `clm-${sessionID}`, "overrides.json");
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
};

/** One `context` request, so the session has state to reset. */
async function request(h: Harness) {
	const messages = conversation();
	messages.push(assistant("a9", "done"));
	await h.hooks.get("context")!({ sessionID: SESSION, agent: "build", model: { providerID: "p", id: "m" }, system: [{ type: "text", text: "base" }], messages: ocToV2(messages), tools: {} });
}

describe("server channel handler", () => {
	test("the server registers the channel", async () => {
		const { h } = await load();
		expect([...h.rpc.keys()]).toEqual([CHANNEL.id]);
	});

	test("locate names the session directory and the server root", async () => {
		const { h, mirror, send } = await load();
		expect(await send({ op: "locate" })).toEqual({ ok: true, text: "", directory: join(mirror, `clm-${SESSION}`), root: h.directory });
	});

	test("set validates and writes overrides.json; settings-reset clears it", async () => {
		const { mirror, send } = await load();
		expect(await send({ op: "set", setting: "budget", value: "20k" })).toEqual({ ok: true, text: "Budget: 20k" });
		expect(overrides(mirror)).toEqual({ version: 1, overrides: { budget: 20_000 } });

		expect(await send({ op: "set", setting: "budget", value: "lots" })).toMatchObject({ ok: false });
		expect(overrides(mirror)).toEqual({ version: 1, overrides: { budget: 20_000 } });

		expect(await send({ op: "settings-reset" })).toMatchObject({ ok: true });
		expect(overrides(mirror)).toEqual({ version: 1, overrides: {} });
	});

	test("a change over the channel is what /clm reports next", async () => {
		const { h, send } = await load();
		await send({ op: "set", setting: "budget", value: "20k" });
		await h.commands.get(STATUS_COMMAND)!.execute({ sessionID: SESSION, prompt: { text: "config budget" }, delivery: "steer" });
		expect(h.synthetic.at(-1)!.text).toContain("20k");
	});

	test("reset drops the accepted revision", async () => {
		const { h, mirror, send } = await load();
		await request(h);
		expect(await send({ op: "reset" })).toEqual({ ok: true, text: "CLM revision dropped" });
		const state = JSON.parse(readFileSync(join(mirror, `clm-${SESSION}`, "state.json"), "utf8"));
		expect(state.lastOutcome).toMatchObject({ kind: "reset", message: "/clm reset" });
	});

	test("read and list answer from the session directory only", async () => {
		const { send } = await load();
		await send({ op: "set", setting: "budget", value: "20k" });
		expect((await send({ op: "list", path: "" })).names).toContain("overrides.json");
		expect(JSON.parse((await send({ op: "read", path: "overrides.json" })).content!)).toEqual({ version: 1, overrides: { budget: 20_000 } });
		expect(await send({ op: "read", path: "missing.json" })).toEqual({ ok: true, text: "" });
		expect(await send({ op: "list", path: "revisions" })).toEqual({ ok: true, text: "" });
		const up = await send({ op: "read", path: "../../opencode.json" });
		const absolute = await send({ op: "read", path: "/etc/hostname" });
		expect([up.ok, absolute.ok]).toEqual([false, false]);
		expect(up.text).toContain("outside the session directory");
	});

	test("refuses malformed requests, foreign sessions and bad session ids", async () => {
		const mirror = join(tempDir("clm-channel-"), "mirrors");
		const touched: string[] = [];
		const host = {
			opened: async () => undefined,
			session: async (id: string) => {
				touched.push(id);
				throw new Error("must not open");
			},
		} as never;
		const handle = channelHandler({ host, mirrorDir: mirror, directory: "/p", exists: async (id) => id === SESSION });
		expect(await handle("garbage")).toEqual({ ok: false, text: "malformed opencode-clm channel request" });
		const replies = await Promise.all([
			handle({ session: "ses_elsewhere", op: "set", setting: "budget", value: "20k" }),
			handle({ session: "ses_elsewhere", op: "reset" }),
			handle({ session: "../escape", op: "reset" }),
		]);
		expect(replies.map((reply) => reply.ok)).toEqual([false, false, false]);
		expect(replies[0]!.text).toContain("no session ses_elsewhere");
		expect(touched).toEqual([]);
		expect(existsSync(join(mirror, "clm-ses_elsewhere"))).toBe(false);
	});
});
