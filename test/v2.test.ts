// Plugin wiring tests for OpenCode 2: `setup` driven the way OpenCode 2.1.1 calls it.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import plugin, { checkSessionID } from "../index.ts";
import { ClmSession } from "../src/clm.ts";
import { COMPACT_COMMAND, STATUS_COMMAND } from "../src/commands.ts";
import type { V2Message } from "../src/opencode-v2.ts";
import { SKILLS_DIR } from "../src/settings.ts";
import { SESSION } from "./fixtures.ts";
import { replaceBody } from "./helpers.ts";
import { conversation, load, mirrorPath, request, requestRows, type Harness } from "./v2-harness.ts";

describe("module shape", () => {
	test("the default export is an OpenCode 2 plugin: id + setup", () => {
		expect(plugin.id).toBe("opencode-clm");
		expect(Object.keys(plugin).sort()).toEqual(["id", "setup"]);
	});

	test("enabled: false registers nothing", async () => {
		const h = await load({ enabled: false });
		expect(h.hooks.size).toBe(0);
		expect(h.commands.size).toBe(0);
	});

	test("registers /clm, /clm-compact, the continuity tools and the bundled skill", async () => {
		const h = await load();
		expect([...h.commands.keys()]).toEqual([STATUS_COMMAND, COMPACT_COMMAND]);
		expect([...h.tools.keys()]).toEqual(["clm_annotate", "clm_recall"]);
		expect(h.skills.map((skill) => skill.id)).toEqual(["clm-context"]);
		expect(h.skills[0].content).toContain("Editing the CLM context mirror");
		expect([...h.hooks.keys()]).toEqual(expect.arrayContaining(["context", "compaction", "tool.execute.before", "tool.execute.after"]));
	});
});

describe("context hook", () => {
	test("adds the protocol section, renders the mirror, and applies the model's edit on the next request", async () => {
		const h = await load();
		const first = await request(h, conversation());
		expect(first.system.at(-1)!.text).toContain(mirrorPath(h));
		expect(first.messages).toEqual(conversation());
		const mirror = readFileSync(mirrorPath(h), "utf8");
		expect(mirror).toContain("big output");

		const block = /role=toolResult id=(\S+)/.exec(mirror)?.[1];
		expect(block).toBeDefined();
		writeFileSync(mirrorPath(h), replaceBody(mirror, block!, "[summary: 400 x's]"));
		const after = { tool: "edit", sessionID: SESSION, id: "call_e", input: { path: mirrorPath(h) }, status: "completed", result: { content: "Edited." } };
		await h.hooks.get("tool.execute.after")!(after);
		expect(after.result.content).toContain("[CLM] Mirror edit valid");

		const next = await request(h, [...conversation(), { id: "msg_a3", role: "assistant", content: [{ type: "text", text: "Next." }] }]);
		const result = next.messages.find((message) => message.role === "tool")!;
		expect(result.content[0]!.result.value).toBe("[summary: 400 x's]");
		expect(JSON.stringify(next.messages.at(-1))).toContain("Applied revision 1");
	});

	test("CLM budget uses the provider output limit in auto and on modes", async () => {
		const auto = await load({ budget: "window" });
		await request(auto, conversation());
		await auto.commands.get(STATUS_COMMAND)!.execute({ sessionID: SESSION, prompt: { text: "" }, delivery: "steer" });
		expect(auto.synthetic.at(-1)!.text).toContain("92,000");
		const on = await load({ budget: "window", compaction: "on" });
		await request(on, conversation());
		await on.commands.get(STATUS_COMMAND)!.execute({ sessionID: SESSION, prompt: { text: "" }, delivery: "steer" });
		expect(on.synthetic.at(-1)!.text).toContain("92,000");
	});

	test("automatic compaction prompts at threshold minus headroom, repeats four times, then stops", async () => {
		const below = await load();
		expect(JSON.stringify((await request(below, conversation())).messages)).not.toContain("Compact your live context now");
		const h = await load();
		const large = () => conversation("x".repeat(340_000));
		const first = await request(h, large());
		expect(first.messages.at(-1)?.role).toBe("user");
		expect(JSON.stringify(first.messages.at(-1))).toContain("Compact your live context now");
		for (let i = 0; i < 3; i++) {
			const repeated = await request(h, large());
			expect(JSON.stringify(repeated.messages.at(-1))).toContain("Compact your live context now");
		}
		const stopped = await request(h, large());
		expect(JSON.stringify(stopped.messages.at(-1))).not.toContain("Compact your live context now");
	});

	test("automatic compaction prompts one request's growth before OpenCode's threshold", async () => {
		// Window 100k: OpenCode compacts at 84k. About 40k, then about 65k: the next step would cross.
		const h = await load();
		const first = await request(h, conversation("x".repeat(160_000)));
		expect(JSON.stringify(first.messages)).not.toContain("Compact your live context now");
		const second = await request(h, conversation("x".repeat(260_000)));
		expect(JSON.stringify(second.messages.at(-1))).toContain("Compact your live context now");
	});

	test("the growth counts from the first request, when only the task is in context", async () => {
		const h = await load();
		const task = await request(h, conversation().slice(0, 1));
		expect(JSON.stringify(task.messages)).not.toContain("Compact your live context now");
		const second = await request(h, conversation("x".repeat(260_000)));
		expect(JSON.stringify(second.messages.at(-1))).toContain("Compact your live context now");
	});

	test("automatic compaction measures as OpenCode does: the last reply's reported usage", async () => {
		const h = await load();
		await h.emit({ type: "session.step.ended", data: { sessionID: SESSION, assistantMessageID: "msg_a2", tokens: { input: 82_000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } } });
		const next = await request(h, conversation());
		expect(JSON.stringify(next.messages.at(-1))).toContain("Compact your live context now");
	});

	test("OpenCode's measure counts the measured reply's own tool results", async () => {
		// Window 100k, threshold 84k, first-request margin 4,096. Usage 50k and a 30k-token
		// result: neither alone reaches 79,904, together they do (OpenCode's own sum).
		const h = await load();
		const messages = conversation("x".repeat(120_000)).slice(0, 3);
		await h.emit({ type: "session.step.ended", data: { sessionID: SESSION, assistantMessageID: "msg_a1", finish: "tool-calls", tokens: { input: 50_000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } } });
		const next = await request(h, messages);
		expect(JSON.stringify(next.messages.at(-1))).toContain("Compact your live context now");
		expect(JSON.stringify(next.messages.at(-1))).toContain("opencode-clm sent this automatically");
		expect(JSON.stringify(next.messages.at(-1))).toContain("above 84,000 tokens");
	});

	test("a reply with an error, a zero-size request or another provider is not OpenCode's measure", async () => {
		const usage = { input: 82_000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } };
		const failed = await load();
		await failed.emit({ type: "session.step.ended", data: { sessionID: SESSION, assistantMessageID: "msg_a2", finish: "error", tokens: usage } });
		expect(JSON.stringify((await request(failed, conversation())).messages)).not.toContain("Compact your live context now");
		// A zero-size reply keeps the earlier measured one: 82k reported for msg_a1 still counts.
		const zero = await load();
		await zero.emit({ type: "session.step.ended", data: { sessionID: SESSION, assistantMessageID: "msg_a1", finish: "tool-calls", tokens: usage } });
		await zero.emit({ type: "session.step.ended", data: { sessionID: SESSION, assistantMessageID: "msg_a2", finish: "stop", tokens: { input: 0, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } } });
		expect(JSON.stringify((await request(zero, conversation())).messages.at(-1))).toContain("Compact your live context now");
		const other = await load();
		await other.emit({ type: "session.step.started", data: { sessionID: SESSION, assistantMessageID: "msg_a2", model: { providerID: "elsewhere", id: "m" } } });
		await other.emit({ type: "session.step.ended", data: { sessionID: SESSION, assistantMessageID: "msg_a2", finish: "stop", tokens: usage } });
		expect(JSON.stringify((await request(other, conversation())).messages)).not.toContain("Compact your live context now");
		const same = await load();
		await same.emit({ type: "session.step.started", data: { sessionID: SESSION, assistantMessageID: "msg_a2", model: { providerID: "p", id: "m" } } });
		await same.emit({ type: "session.step.ended", data: { sessionID: SESSION, assistantMessageID: "msg_a2", finish: "stop", tokens: usage } });
		expect(JSON.stringify((await request(same, conversation())).messages)).toContain("Compact your live context now");
	});

	test("the prompt must fit min(input, context), the window OpenCode compacts against", async () => {
		// Context 50k, input 100k: OpenCode's window is 50k, its threshold 34k.
		const limit = { context: 50_000, input: 100_000, output: 4_000 };
		const fits = await load({}, limit);
		expect(JSON.stringify((await request(fits, conversation("x".repeat(120_000)))).messages.at(-1))).toContain("Compact your live context now");
		// About 47k: past the threshold, but the prompt and its headroom no longer fit in 50k.
		const full = await load({}, limit);
		expect(JSON.stringify((await request(full, conversation("x".repeat(184_000)))).messages)).not.toContain("Compact your live context now");
	});

	test("after a revision change outside a request, the reported usage is stale and only the estimate counts", async () => {
		const usage = { input: 82_000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } };
		const run = async (reset: boolean) => {
			const h = await load();
			await request(h, conversation());
			if (reset) await status(h, "reset");
			await h.emit({ type: "session.step.ended", data: { sessionID: SESSION, assistantMessageID: "msg_a2", finish: "stop", tokens: usage } });
			return JSON.stringify((await request(h, conversation())).messages);
		};
		expect(await run(false)).toContain("Compact your live context now");
		expect(await run(true)).not.toContain("Compact your live context now");
	});

	test("an accepted edit ends automatic compaction prompts", async () => {
		const h = await load();
		await request(h, conversation("x".repeat(340_000)));
		const mirror = readFileSync(mirrorPath(h), "utf8");
		const id = /role=toolResult id=(\S+)/.exec(mirror)?.[1];
		expect(id).toBeDefined();
		writeFileSync(mirrorPath(h), replaceBody(mirror, id!, "short result"));
		const next = await request(h, conversation("x".repeat(340_000)));
		expect(JSON.stringify(next.messages)).not.toContain("Compact your live context now");
	});

	test("the compaction hook adds the CLM instruction and leaves the history as sent", async () => {
		const h = await load();
		await request(h, conversation());
		const event = await request(h, conversation(), "compaction");
		expect(event.system.at(-1)!.text).toContain("CLM note for the summary");
		expect(event.messages).toEqual(conversation());
	});

	test("after a compaction the accepted revision rebases onto the checkpoint instead of being dropped", async () => {
		const h = await load();
		await request(h, conversation());
		const mirror = readFileSync(mirrorPath(h), "utf8");
		writeFileSync(mirrorPath(h), replaceBody(mirror, /role=toolResult id=(\S+)/.exec(mirror)![1]!, "short"));
		const edited = await request(h, [...conversation(), { id: "msg_a3", role: "assistant", content: [{ type: "text", text: "Next." }] }]);
		expect(JSON.stringify(edited.messages.at(-1))).toContain("Applied revision 1");
		await request(h, [...conversation(), { id: "msg_a3", role: "assistant", content: [{ type: "text", text: "Next." }] }], "compaction");
		// The follow-up request comes before `session.compaction.ended` reaches the event stream.
		const checkpoint: V2Message = {
			id: "msg_c1",
			role: "user",
			content: [{ type: "text", text: "<conversation-checkpoint>\nThe following is a summary...\n<summary>\nRead big.txt.\n</summary>\n</conversation-checkpoint>" }],
		};
		const after = await request(h, [checkpoint, { id: "msg_u2", role: "user", content: [{ type: "text", text: "continue" }] }]);
		const sent = JSON.stringify(after.messages);
		expect(sent).not.toContain("was dropped");
		const events = readFileSync(join(h.directory, "mirrors", `clm-${SESSION}`, "events.jsonl"), "utf8");
		expect(events).toContain('"event":"compacted"');
		expect(events).not.toContain('"event":"projection-reset"');
	});

	test("an automatic compaction by OpenCode shows in /clm status and plugin.log", async () => {
		const h = await load();
		await request(h, conversation());
		await h.emit({ type: "session.compaction.started", data: { sessionID: SESSION, reason: "auto" } });
		await h.emit({ type: "session.compaction.ended", data: { sessionID: SESSION } });
		await h.commands.get(STATUS_COMMAND)!.execute({ sessionID: SESSION, prompt: { text: "" }, delivery: "steer" });
		expect(h.synthetic.at(-1)!.text).toMatch(/last compaction: OpenCode, automatic, at \d\d:\d\d/);
		expect(readFileSync(join(h.directory, "mirrors", "plugin.log"), "utf8")).toContain(`OpenCode compacted session ${SESSION} (automatic)`);
		await h.emit({ type: "session.compaction.started", data: { sessionID: SESSION, reason: "manual" } });
		await h.emit({ type: "session.compaction.ended", data: { sessionID: SESSION } });
		await h.commands.get(STATUS_COMMAND)!.execute({ sessionID: SESSION, prompt: { text: "" }, delivery: "steer" });
		expect(h.synthetic.at(-1)!.text).toContain("last compaction: OpenCode, /compact");
	});

	test("session.step.ended usage reaches the core as the provider count", async () => {
		const h = await load();
		await h.emit({ type: "session.step.ended", data: { sessionID: SESSION, assistantMessageID: "msg_a2", tokens: { input: 5000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } } });
		await request(h, conversation());
		const last = requestRows(h).at(-1)!;
		expect(last.observedMessage).toBe("msg_a2");
		expect(last.observedPrevious).toBeGreaterThan(0);
		if (typeof h.cleanup === "function") h.cleanup();
	});

	test("a count for a message outside the request is not used", async () => {
		const h = await load();
		await h.emit({ type: "session.step.ended", data: { sessionID: SESSION, assistantMessageID: "msg_gone", tokens: { input: 5000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } } });
		await request(h, conversation());
		expect(requestRows(h).at(-1)!.observedPrevious).toBeUndefined();
		if (typeof h.cleanup === "function") h.cleanup();
	});
});

describe("commands", () => {
	test("/clm posts its text with a description and no model turn", async () => {
		const h = await load();
		await request(h, conversation());
		await h.commands.get(STATUS_COMMAND)!.execute({ sessionID: SESSION, prompt: { text: "path" }, delivery: "steer" });
		expect(h.synthetic).toHaveLength(1);
		expect(h.synthetic[0]).toMatchObject({ sessionID: SESSION, resume: false, description: expect.stringContaining("CLM mirror:") });
		expect(h.synthetic[0]!.text).toContain("CLM mirror:");
		expect(h.prompts).toHaveLength(0);
	});

	test("/clm caps the description at what OpenCode 2 draws", async () => {
		const h = await load();
		const many = Array.from({ length: 40 }, (_, i) => [
			{ id: `msg_u${i}`, role: "user" as const, content: [{ type: "text" as const, text: `question ${i}` }] },
			{ id: `msg_a${i}`, role: "assistant" as const, content: [{ type: "text" as const, text: `answer ${i}` }] },
		]).flat();
		await request(h, many);
		await h.commands.get(STATUS_COMMAND)!.execute({ sessionID: SESSION, prompt: { text: "input" }, delivery: "steer" });
		const posted = h.synthetic.at(-1)!;
		expect(posted.text.length).toBeGreaterThan(1000);
		expect(posted.description!.length).toBe(1000);
		expect(posted.description!.endsWith("…")).toBe(true);
	});

	test("/clm-compact sends the compaction prompt as a user prompt; a second one waits", async () => {
		const h = await load();
		await request(h, conversation());
		await h.commands.get(COMPACT_COMMAND)!.execute({ sessionID: SESSION, prompt: { text: "keep the plan" }, delivery: "steer" });
		expect(h.prompts).toHaveLength(1);
		expect(String(h.prompts[0]!.text)).toStartWith("Compact your live context now.");
		expect(String(h.prompts[0]!.text)).toContain("keep the plan");
		await h.commands.get(COMPACT_COMMAND)!.execute({ sessionID: SESSION, prompt: { text: "" }, delivery: "steer" });
		expect(h.prompts).toHaveLength(1);
		expect(h.synthetic.at(-1)!.text).toContain("already queued");
	});
});

// ---- cases carried over from the OpenCode 1 wiring tests ---------------------------------

const SKILL_FILE = join(SKILLS_DIR, "SKILL.md");

/** `/clm <args>` for a session; returns the posted text. */
async function status(h: Harness, args = "", sessionID = SESSION): Promise<string> {
	await h.commands.get(STATUS_COMMAND)!.execute({ sessionID, prompt: { text: args }, delivery: "steer" });
	return h.synthetic.at(-1)!.text;
}

/** A `context` request for any session. */
async function requestAs(h: Harness, sessionID: string, messages: V2Message[]) {
	const event = {
		sessionID,
		agent: "build",
		model: { providerID: "p", id: "m" },
		system: [{ type: "text" as const, text: "base" }],
		messages,
		tools: {},
	};
	await h.hooks.get("context")!(event);
	return event;
}

async function afterTool(h: Harness, tool: string, input: Record<string, unknown>, content = "ok\n") {
	const event = { tool, sessionID: SESSION, id: "call_x", input, status: "completed" as const, result: { content } };
	await h.hooks.get("tool.execute.after")!(event);
	return event.result.content;
}

const pluginLog = (h: Harness) => readFileSync(join(h.directory, "mirrors", "plugin.log"), "utf8");
const text = (message: V2Message | undefined) => (message?.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
const assistantV2 = (id: string, words: string): V2Message => ({ id, role: "assistant", content: [{ type: "text", text: words }] });

/** Task, one assistant step with two tool calls, then a final answer (fixtures.ts `conversation`). */
function twoTools(): V2Message[] {
	return [
		{ id: "msg_u1", role: "user", content: [{ type: "text", text: "Inspect the repository and report." }] },
		{
			id: "msg_a1",
			role: "assistant",
			content: [
				{ type: "text", text: "Looking at files." },
				{ type: "tool-call", id: "call_1", name: "read", input: {} },
				{ type: "tool-call", id: "call_2", name: "read", input: {} },
			],
		},
		{ role: "tool", content: [{ type: "tool-result", id: "call_1", name: "read", result: { type: "text", value: `big output\n${"x".repeat(400)}` } }] },
		{ role: "tool", content: [{ type: "tool-result", id: "call_2", name: "read", result: { type: "text", value: "small output" } }] },
		assistantV2("msg_a2", "Found what I need."),
	];
}

const toolValue = (messages: V2Message[], id: string) =>
	messages.flatMap((message) => message.content).find((part) => part.type === "tool-result" && part.id === id)?.result?.value;

describe("registration options", () => {
	test("commands: false and skill: false register nothing", async () => {
		const h = await load({ commands: false, skill: false });
		expect(h.commands.size).toBe(0);
		expect(h.skills).toHaveLength(0);
	});

	test("an unreadable steering file leaves the plugin running and names the path", async () => {
		const errors: string[] = [];
		const original = console.error;
		console.error = (...args: unknown[]) => void errors.push(args.join(" "));
		try {
			const h = await load({ steering: "/nonexistent/brief.md" });
			expect([...h.hooks.keys()]).toContain("context");
		} finally {
			console.error = original;
		}
		expect(errors.join("\n")).toContain("/nonexistent/brief.md");
	});
});

describe("continuity tools through the plugin", () => {
	test("annotations go to one store per session and ride as a user-role note", async () => {
		const h = await load();
		await request(h, conversation());
		const id = /^\[\[CTX_TURN [^\n]* role=toolResult id=(\S+) /m.exec(readFileSync(mirrorPath(h), "utf8"))![1]!;
		const annotate = h.tools.get("clm_annotate")!;
		const created = await annotate.execute(
			{ action: "create", source: id, title: "big output", reason: "needed", futureAction: "quote it", retention: "pin" },
			{ sessionID: SESSION },
		);
		const annotationId = /lc-[0-9a-f]+/.exec(created.content)![0];
		expect(existsSync(join(h.directory, "mirrors", `clm-${SESSION}`, "annotations.jsonl"))).toBe(true);

		const next = await request(h, conversation());
		const note = next.messages.find((message) => text(message).includes("[CLM CONTINUITY"));
		expect(note?.role).toBe("user");
		expect(text(note)).toContain(annotationId);
		expect(next.messages.indexOf(note!)).toBe(1); // after the pinned task and before editable history

		const recall = h.tools.get("clm_recall")!;
		expect((await recall.execute({ id: annotationId }, { sessionID: SESSION })).content).toContain("big output");
		// Another session sees none of it.
		await expect(recall.execute({ id: annotationId }, { sessionID: "ses_other" })).rejects.toThrow("does not exist");
	});

	test("session ids with a separator or .. are refused before any file is touched", async () => {
		const h = await load();
		const annotate = h.tools.get("clm_annotate")!;
		for (const bad of ["../x", "a/b", "a\\b", "..", ""]) {
			expect(() => checkSessionID(bad)).toThrow("CLM refuses session id");
			await expect(annotate.execute({ action: "list" }, { sessionID: bad })).rejects.toThrow();
		}
		expect(checkSessionID("ses_ABC123")).toBe("ses_ABC123");
		expect(existsSync(join(h.directory, "x"))).toBe(false);
	});
});

describe(".agents/skills/clm-context/SKILL.md", () => {
	const skill = readFileSync(SKILL_FILE, "utf8");

	test("front matter names the skill and its trigger", () => {
		expect(skill).toStartWith("---\nname: clm-context\ndescription: ");
		expect(skill).toContain("clm_annotate");
		expect(skill).toContain("clm_recall");
		expect(skill).toContain("pi-clm");
	});

	const python = spawnSync("python3", ["--version"]).status === 0;
	test.skipIf(!python)("its scripts list headers and apply an edit the plugin accepts", async () => {
		const scripts = [...skill.matchAll(/```bash\npython3 - "<mirror path>" <<'PY'\n([\s\S]*?)\nPY\n```/g)].map((match) => match[1]!);
		expect(scripts).toHaveLength(2);
		const h = await load();
		const path = mirrorPath(h);
		await request(h, twoTools());
		const listing = spawnSync("python3", ["-", path], { input: scripts[0], encoding: "utf8" });
		expect(listing.status).toBe(0);
		const rows = listing.stdout.trim().split("\n").map((line) => line.split(" "));
		expect(rows.map((row) => row[1])).toEqual(["assistant", "toolResult", "toolResult", "assistant"]);

		const edit = scripts[1]!
			.replace('"<block id>": "[summary: what the command showed, exact values, what it means]"', `"${rows[1]![2]}": "[summary: big output, 400 x]"`)
			.replace('remove = ["<block id>"]', `remove = ["${rows[3]![2]}"]`);
		const applied = spawnSync("python3", ["-", path], { input: edit, encoding: "utf8" });
		expect(applied.stderr).toBe("");
		expect(await afterTool(h, "bash", { command: `python3 - "${path}" <<'PY'\nopen(p, "w")\nPY` })).toContain("Mirror edit valid");
		const next = await request(h, [...twoTools(), assistantV2("msg_a3", "Next.")]);
		expect(text(next.messages.at(-1))).toContain("Applied revision 1");
		expect(toolValue(next.messages, "call_1")).toBe("[summary: big output, 400 x]");
		expect(toolValue(next.messages, "call_2")).toBe("small output");
		expect(next.messages.map((message) => message.id)).not.toContain("msg_a2");
	});
});

describe("fail open", () => {
	test("a throwing transform leaves the request as built and logs the error", async () => {
		const h = await load();
		const original = ClmSession.prototype.transform;
		ClmSession.prototype.transform = () => Promise.reject(new Error("boom"));
		try {
			const event = await request(h, conversation());
			expect(event.messages).toEqual(conversation());
			expect(pluginLog(h)).toMatch(/error transform failed: boom/);
		} finally {
			ClmSession.prototype.transform = original;
		}
	});

	test("a throwing receipt leaves the tool output untouched", async () => {
		const h = await load();
		await request(h, conversation());
		const original = ClmSession.prototype.receipt;
		ClmSession.prototype.receipt = () => {
			throw new Error("receipt boom");
		};
		try {
			expect(await afterTool(h, "bash", { command: `sed -i x ${mirrorPath(h)}` })).toBe("ok\n");
		} finally {
			ClmSession.prototype.receipt = original;
		}
		expect(readFileSync(join(h.directory, "mirrors", `clm-${SESSION}`, "events.jsonl"), "utf8")).toContain("receipt boom");
	});

	test("/clm-compact with a missing template file reports the error instead of failing the command", async () => {
		const h = await load({ compactPrompt: "/nonexistent/compact.md" });
		await h.commands.get(COMPACT_COMMAND)!.execute({ sessionID: SESSION, prompt: { text: "now" }, delivery: "steer" });
		expect(h.synthetic.at(-1)!.text).toContain("[CLM] /clm-compact failed: compactPrompt: cannot read /nonexistent/compact.md");
		expect(h.prompts).toHaveLength(0);
		expect(pluginLog(h)).toContain("/clm-compact failed");
	});

	test("/clm for a refused session id reports the error", async () => {
		const h = await load();
		expect(await status(h, "", "../x")).toContain("CLM refuses session id");
	});
});

describe("budget-too-small", () => {
	test("a budget below OpenCode's fixed overhead logs one warning and /clm shows the overhead", async () => {
		const h = await load({ budget: "12k" });
		const tokens = (input: number) => ({ input, output: 10, reasoning: 0, cache: { read: 0, write: 0 } });
		await request(h, conversation());
		const measured = [...conversation(), assistantV2("msg_a3", "ok")];
		await h.emit({ type: "session.step.ended", data: { sessionID: SESSION, assistantMessageID: "msg_a3", tokens: tokens(18_000) } });
		await request(h, measured);
		await h.emit({ type: "session.step.ended", data: { sessionID: SESSION, assistantMessageID: "msg_a4", tokens: tokens(18_500) } });
		await request(h, [...measured, assistantV2("msg_a4", "more")]);
		expect(pluginLog(h).split("\n").filter((line) => line.includes("is too small"))).toHaveLength(1);
		const shown = await status(h);
		expect(shown).toContain("fixed overhead (system prompt + tool schemas)");
		expect(shown).toContain("effective budget");
		if (typeof h.cleanup === "function") h.cleanup();
	});
});

describe("/clm config", () => {
	const overrides = (h: Harness) => JSON.parse(readFileSync(join(h.directory, "mirrors", `clm-${SESSION}`, "overrides.json"), "utf8"));

	test("prints, shows, changes and resets settings; status lists the changes; on/off write the override", async () => {
		const h = await load({ budget: "16k" });
		await request(h, conversation());
		const page = await status(h, "config");
		expect(page).toContain("CLM settings for this session");
		expect(page).toMatch(/Budget +16k/);
		expect(await status(h, "config budget 20k")).toContain("CLM Budget: 20k. It applies from the next request.");
		expect(await status(h, "config guard off")).toContain('Unknown setting "guard"');
		expect(overrides(h)).toEqual({ version: 1, overrides: { budget: 20_000 } });
		expect(await status(h, "config budget lots")).toContain("[CLM] /clm failed: budget must be a number of tokens");
		expect(await status(h, "config bogus 1")).toContain('Unknown setting "bogus"');
		expect(await status(h)).toContain("Changed: budget 20k");

		expect(await status(h, "off")).toContain("CLM is off");
		expect(overrides(h).overrides.editing).toBe(false);
		expect((await request(h, conversation())).messages).toEqual(conversation());
		expect(await status(h, "on")).toContain("CLM is on");
		expect(overrides(h).overrides.editing).toBeUndefined();

		expect(await status(h, "config reset")).toContain("reset to the defaults");
		expect(overrides(h)).toEqual({ version: 1, overrides: {} });
		expect(await status(h)).not.toContain("Changed:");
	});

	test("a steering override reaches this session's system prompt", async () => {
		const h = await load();
		writeFileSync(join(h.directory, "brief.md"), "BRIEF_TEXT");
		await request(h, conversation());
		await status(h, `config steering ${join(h.directory, "brief.md")}`);
		const system = (event: { system: Array<{ text: string }> }) => event.system.map((part) => part.text).join("\n");
		expect(system(await requestAs(h, SESSION, conversation()))).toContain("BRIEF_TEXT");
		expect(system(await requestAs(h, "ses_other", conversation()))).not.toContain("BRIEF_TEXT");
	});
});

describe("/clm pages as text", () => {
	test("overview, input, edits and settings print the panel page; no argument keeps the status", async () => {
		const h = await load({ budget: "16k" });
		await request(h, conversation());
		const overview = await status(h, "overview");
		expect(overview).toContain("CLM overview · r0");
		expect(overview).toContain("Context size · 1 request");
		expect(await status(h, "input")).toContain("Current input");
		expect(await status(h, "edits")).toContain("CLM edits");
		expect(await status(h, "Settings")).toMatch(/Budget +16k/);
		expect(await status(h)).toContain(`CLM status for session ${SESSION}`);
	});
});
