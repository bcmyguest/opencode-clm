// M1: no usable mirror directory. pi-clm keeps continuity annotations and their size notice
// without a mirror store; here the session runs from a private temporary directory instead.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { COMPACT_COMMAND, STATUS_COMMAND } from "../index.ts";
import { buildPanelModel } from "../src/panel/model.ts";
import { readSessionDirectory } from "../src/session-files.ts";
import { initialLiveContextState, saveLiveContextState } from "../src/state.ts";
import { ClmSession } from "../src/clm.ts";
import { ANNOTATE_TOOL, ANNOTATIONS_FILE, AnnotationStore, PERSISTED_ANNOTATIONS_BYTES, persistAnnotations, restorePersisted } from "../src/continuity.ts";
import { copyPrivateFile, MirrorDirectoryError } from "../src/mirror-store.ts";
import type { V2Message } from "../src/opencode-v2.ts";
import { setup, type V2Context } from "../src/v2.ts";
import { conversation, SESSION, settings, tempDir } from "./fixtures.ts";
import { conversation as v2Conversation } from "./v2-harness.ts";

type Callback = (event: any) => Promise<void> | void;

/** `setup` with a project directory prepared first and a session store whose reads can be slow. */
interface Harness {
	directory: string;
	hooks: Map<string, Callback>;
	commands: Map<string, { execute(input: any): Promise<void> }>;
	tools: Map<string, any>;
	synthetic: Array<{ text: string }>;
	prompts: Array<Record<string, unknown>>;
}

interface LoadOptions {
	prepare?: (directory: string) => void;
	/** The session's metadata, read and replaced in place. */
	metadata?: Record<string, unknown>;
	/** The session's creation time. */
	created?: number;
	/** The stored messages `session.context` returns (ids and times). */
	stored?: unknown[];
	/** Delay of each `session.get` answer in turn (ms); 2 after the list runs out. */
	getDelays?: number[];
}

async function load(options: Record<string, unknown>, extra: LoadOptions = {}): Promise<Harness> {
	const directory = tempDir("clm-mirrorless-");
	extra.prepare?.(directory);
	const metadata = extra.metadata ?? {};
	const h: Harness = { directory, hooks: new Map(), commands: new Map(), tools: new Map(), synthetic: [], prompts: [] };
	const registration = { dispose: async () => undefined };
	const ctx: V2Context = {
		location: { directory },
		options,
		session: {
			get: async ({ sessionID }) => {
				// Read when the request arrives, answered later.
				const info = { id: sessionID, metadata: structuredClone(metadata), time: { created: extra.created ?? 1 } };
				await Bun.sleep(extra.getDelays?.shift() ?? 2);
				return info;
			},
			context: async () => extra.stored ?? [],
			update: async ({ metadata: next }) => {
				await Bun.sleep(2);
				for (const key of Object.keys(metadata)) delete metadata[key];
				Object.assign(metadata, structuredClone(next ?? {}));
			},
			prompt: async (input) => void h.prompts.push(input),
			synthetic: async (input) => (h.synthetic.push(input), { id: `msg_display${h.synthetic.length}` }),
			hook: async (name, callback) => (h.hooks.set(name, callback), registration),
		},
		tool: {
			transform: async (callback) => (callback({ add: (definition) => h.tools.set(String(definition.name), definition) }), registration),
			hook: (async (name: string, callback: Callback) => (h.hooks.set(`tool.${name}`, callback), registration)) as never,
		},
		command: { transform: async (callback) => (callback({ add: (definition) => h.commands.set(definition.name, definition) }), registration) },
		skill: { transform: async (callback) => (callback({ add: () => undefined, get: () => undefined }), registration) },
		model: { list: async () => ({ data: [{ providerID: "p", id: "m", limit: { context: 100_000, output: 8_000 } }] }) },
		event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
	};
	await setup(ctx);
	return h;
}

/** One `context` request; returns the messages as sent and the system parts. */
async function transform(h: Harness, messages: V2Message[], sessionID = SESSION) {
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

/** Runs a command; returns the prompt sent to the model, or else the text posted to the session. */
async function command(h: Harness, args: string, name = STATUS_COMMAND): Promise<string> {
	const posted = h.synthetic.length;
	const prompted = h.prompts.length;
	await h.commands.get(name)!.execute({ sessionID: SESSION, prompt: { text: args }, delivery: "queue" });
	const prompt = h.prompts.slice(prompted).at(-1);
	return prompt ? String(prompt.text) : h.synthetic.slice(posted).at(-1)!.text;
}

const annotateTool = (h: Harness, input: Record<string, unknown>) => h.tools.get(ANNOTATE_TOOL)!.execute(input, { sessionID: SESSION });

// OpenCode 2 has no toasts: warnings and errors go to stderr (and to plugin.log, which a
// session without a mirror directory cannot write).
let stderr: string[] = [];
let spy: ReturnType<typeof spyOn> | undefined;
beforeEach(() => {
	stderr = [];
	spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => void stderr.push(args.join(" ")));
});
afterEach(() => spy?.mockRestore());
const errors = () => stderr.filter((line) => line.includes("] error: "));
const warnings = () => stderr.filter((line) => line.includes("] warn: "));

function text(messages: unknown): string {
	return JSON.stringify(messages);
}

async function annotate(directory: string, title: string, content: string, retention: "pin" | "continuity" = "continuity") {
	return await new AnnotationStore(directory).create({
		sessionId: SESSION,
		blockId: "2-0123456789ab",
		revision: 0,
		message: { role: "user", content, timestamp: 1 } as never,
		title,
		reason: "needed later",
		futureAction: "check it",
		retention,
	});
}

/** A session opened normally, then marked as having no mirror. */
async function mirrorless(extra: Record<string, unknown> = {}): Promise<ClmSession> {
	const clm = await ClmSession.open(SESSION, settings(extra));
	clm.mirrorUnavailable = "/blocked: EACCES";
	return clm;
}

describe("ClmSession without a mirror", () => {
	test("raw history plus the continuity message; no mirror is written and no edit is read", async () => {
		const clm = await mirrorless();
		await annotate(clm.store.directory, "Keep the deploy steps", "Deploy with make ship.");
		clm.queueNotice("[CLM] a notice that names the mirror");
		const raw = conversation();
		const result = await clm.transform(structuredClone(raw));
		expect(result.messages.slice(0, raw.length)).toEqual(raw);
		expect(result.messages).toHaveLength(raw.length + 1);
		expect(text(result.messages.slice(raw.length))).toContain("Keep the deploy steps");
		expect(text(result.messages)).not.toContain("a notice that names the mirror");
		expect(result.notices).toEqual([]);
		expect(existsSync(clm.mirrorPath)).toBe(false);
		expect(clm.baseline).toBeUndefined();
		expect(clm.sizeTrailer("x".repeat(4000))).toBeUndefined();
		expect(clm.status().mirrorPath).toContain("unavailable");
		expect(clm.status().mirrorPath).toContain("/blocked: EACCES");
	});

	test("no annotations: the request is the raw history", async () => {
		const clm = await mirrorless();
		const raw = conversation();
		expect((await clm.transform(structuredClone(raw))).messages).toEqual(raw);
	});

	test("the continuity size notice fires once when annotations grow past the threshold", async () => {
		// estimateFactor inflates every estimate, so one pin crosses the 8k warning.
		const clm = await mirrorless({ estimateFactor: 4 });
		await annotate(clm.store.directory, "Big pin", "p".repeat(12_000), "pin");
		const first = await clm.transform(structuredClone(conversation()));
		expect(first.notices).toHaveLength(1);
		expect(first.notices[0]).toContain("annotations");
		expect(text(first.messages)).toContain(first.notices[0]!.slice(0, 40));
		expect((await clm.transform(structuredClone(conversation()))).notices).toEqual([]);
	});

	test("compaction input is passed through; the summary still gets the annotations", async () => {
		const clm = await mirrorless();
		await annotate(clm.store.directory, "Carry me", "Carry this through compaction.");
		clm.compacting = true;
		const raw = conversation();
		expect((await clm.transform(structuredClone(raw))).messages).toEqual(raw);
		expect(await clm.compactionContext()).toContain("Carry me");
	});

	test("CLM off for the session: raw history, no continuity", async () => {
		const clm = await mirrorless({ enabled: true });
		await annotate(clm.store.directory, "Hidden", "Not sent.");
		clm.state = { ...clm.state, enabled: false };
		const raw = conversation();
		expect((await clm.transform(structuredClone(raw))).messages).toEqual(raw);
	});
});

describe("copyPrivateFile", () => {
	test("copies a regular file from a private directory, mode 0600, never overwriting", async () => {
		const from = tempDir();
		const to = tempDir();
		writeFileSync(join(from, "a.jsonl"), "one\n");
		expect(await copyPrivateFile(from, to, "a.jsonl")).toBe(true);
		expect(readFileSync(join(to, "a.jsonl"), "utf8")).toBe("one\n");
		expect(statSync(join(to, "a.jsonl")).mode & 0o777).toBe(0o600);
		writeFileSync(join(from, "a.jsonl"), "two\n");
		expect(await copyPrivateFile(from, to, "a.jsonl")).toBe(false);
		expect(readFileSync(join(to, "a.jsonl"), "utf8")).toBe("one\n");
		expect(await copyPrivateFile(from, to, "missing.jsonl")).toBe(false);
	});

	test("refuses a symlinked source directory and a non-file entry", async () => {
		const real = tempDir();
		writeFileSync(join(real, "a.jsonl"), "one\n");
		const link = join(tempDir(), "link");
		symlinkSync(real, link);
		const to = tempDir();
		expect(await copyPrivateFile(link, to, "a.jsonl")).toBe(false);
		mkdirSync(join(real, "dir.jsonl"));
		expect(await copyPrivateFile(real, to, "dir.jsonl")).toBe(false);
	});
});

describe("plugin: no mirror directory can be used", () => {
	// <project>/.opencode is a file: the project default cannot be created.
	const blockDefault = (directory: string) => writeFileSync(join(directory, ".opencode"), "");

	test("configured and default both fail: one error naming both, no protocol prompt, raw history", async () => {
		const blocked = join(tempDir("clm-blocked-"), "file");
		writeFileSync(blocked, "not a directory");
		const h = await load({ mirrorDir: join(blocked, "mirrors") }, { prepare: blockDefault });
		const raw = v2Conversation();
		const first = await transform(h, structuredClone(raw));
		expect(first.messages).toEqual(raw);
		expect((await transform(h, structuredClone(raw))).messages).toEqual(raw);
		expect(errors()).toHaveLength(1);
		expect(errors()[0]).toContain("no mirror directory could be used");
		expect(errors()[0]).toContain(join(blocked, "mirrors"));
		expect(errors()[0]).toContain(join(h.directory, ".opencode", "clm"));
		expect(errors()[0]).toContain("continuity annotations");

		expect(first.system).toEqual([{ type: "text", text: "base" }]);

		expect(await command(h, "path")).toContain("CLM mirror: unavailable (");
		expect(await command(h, "status")).toContain("mirror: unavailable");

		const parentMatch = /in (\S+) for this server process only/.exec(errors()[0]!);
		const sessionDir = parentMatch![1]!;
		expect(sessionDir.startsWith(tmpdir())).toBe(true);
		expect(statSync(join(sessionDir, "..")).mode & 0o777).toBe(0o700);
		expect(readFileSync(join(sessionDir, "events.jsonl"), "utf8")).toContain("mirror-unavailable");
		expect(existsSync(join(sessionDir, "LIVE_CONTEXT.md"))).toBe(false);
	});

	/** Fails the session's first open with an EROFS-like error (not reproducible here), then opens normally. */
	async function withFailedFirstOpen(h: Harness, run: () => Promise<void>): Promise<void> {
		const open = ClmSession.open.bind(ClmSession);
		const openSpy = spyOn(ClmSession, "open");
		openSpy.mockImplementationOnce(async () => {
			throw new MirrorDirectoryError(join(h.directory, ".opencode", "clm"), new Error("EROFS: read-only file system"));
		});
		openSpy.mockImplementation(open);
		try {
			await run();
		} finally {
			openSpy.mockRestore();
		}
	}

	const failedSessionDir = (directory: string) => join(directory, ".opencode", "clm", `clm-${SESSION}`);

	test("annotations still readable in a failed session directory are copied and sent", async () => {
		const h = await load({}, { prepare: (directory) => mkdirSync(failedSessionDir(directory), { recursive: true }) });
		const failedDir = failedSessionDir(h.directory);
		await annotate(failedDir, "Survives the failure", "Keep the release checklist.");
		await withFailedFirstOpen(h, async () => {
			const raw = v2Conversation();
			const sent = (await transform(h, structuredClone(raw))).messages;
			expect(sent.slice(0, raw.length)).toEqual(raw);
			expect(text(sent.slice(raw.length))).toContain("Survives the failure");
			const error = errors()[0]!;
			expect(error).toContain(`annotations.jsonl copied from ${failedDir}`);
			// Resolving changes the temporary copy only.
			const sessionDir = /stay in (\S+) for this server process only/.exec(error)![1]!;
			expect(sessionDir).not.toBe(failedDir);
			expect(existsSync(join(sessionDir, ANNOTATIONS_FILE))).toBe(true);
		});
	});

	test("state.json and overrides.json are carried before the session loads them", async () => {
		const h = await load({}, { prepare: (directory) => mkdirSync(failedSessionDir(directory), { recursive: true }) });
		const failedDir = failedSessionDir(h.directory);
		await annotate(failedDir, "Not sent while off", "Hidden.");
		await saveLiveContextState(failedDir, { ...initialLiveContextState(), enabled: false });
		writeFileSync(join(failedDir, "overrides.json"), JSON.stringify({ version: 1, overrides: { gate: "shrink" } }));
		await withFailedFirstOpen(h, async () => {
			const raw = v2Conversation();
			// CLM was off for this session: no continuity either.
			expect((await transform(h, structuredClone(raw))).messages).toEqual(raw);
			expect(errors()[0]).toContain(`state.json, overrides.json, annotations.jsonl copied from ${failedDir}`);
			expect(await command(h, "status")).toContain("gate shrink");
		});
	});

	test("a second session shares the process's temporary parent", async () => {
		const h = await load({}, { prepare: blockDefault });
		await transform(h, structuredClone(v2Conversation()));
		await transform(h, structuredClone(v2Conversation()), "ses_other");
		const dirs = errors().map((line) => /in (\S+) for this server process only/.exec(line)![1]!);
		expect(dirs).toHaveLength(2);
		expect(join(dirs[0]!, "..")).toBe(join(dirs[1]!, ".."));
	});

	test("/clm-compact refuses and /clm pages never show the temporary directory", async () => {
		const h = await load({}, { prepare: blockDefault });
		await transform(h, structuredClone(v2Conversation()));
		const sessionDir = /in (\S+) for this server process only/.exec(errors()[0]!)![1]!;
		const compact = await command(h, "keep the tests", COMPACT_COMMAND);
		expect(compact).toContain("[CLM] The context mirror is unavailable, so the model cannot edit its context.");
		expect(compact).not.toContain(sessionDir);
		expect(compact).not.toContain("LIVE_CONTEXT.md");
		expect(h.prompts).toEqual([]);
		expect(warnings().some((line) => line.includes("mirror is unavailable"))).toBe(true);
		for (const page of ["input", "overview", "edits", "settings"]) {
			const shown = await command(h, page);
			expect(shown).not.toContain(sessionDir);
		}
		expect(await command(h, "input")).toContain("No mirror");
		expect(await command(h, "overview")).toContain("No mirror");
		expect(await command(h, "off")).toBe("CLM is off for this session: requests carry the raw history.");
		// The panel model read from the same directory says so too.
		const model = buildPanelModel(await readSessionDirectory(sessionDir, SESSION));
		expect(model.mirrorUnavailable).toContain(join(h.directory, ".opencode", "clm"));
		expect(model.mirrorPath.startsWith("unavailable (")).toBe(true);
	});

	test("the temporary directory fails too: raw history, one error with every reason", async () => {
		const blocker = join(tempDir("clm-tmp-blocked-"), "file");
		writeFileSync(blocker, "not a directory");
		const h = await load({}, { prepare: blockDefault });
		const saved = process.env.TMPDIR;
		process.env.TMPDIR = blocker;
		try {
			const raw = v2Conversation();
			expect((await transform(h, structuredClone(raw))).messages).toEqual(raw);
			expect((await transform(h, structuredClone(raw))).messages).toEqual(raw);
		} finally {
			if (saved === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = saved;
		}
		expect(errors()).toHaveLength(1);
		expect(errors()[0]).toContain("not active");
		expect(errors()[0]).toContain("raw history");
		expect(errors()[0]).toContain(join(h.directory, ".opencode", "clm"));
		expect(errors()[0]).toContain("no temporary directory either");
	});
});

// ---- M1: annotations of a session without a mirror survive a restart (session metadata) ----

describe("annotations persisted in OpenCode's session metadata", () => {
	test("persistAnnotations: resolutions always, snapshots active first within the bound", async () => {
		const directory = tempDir();
		const active = await annotate(directory, "Active", "a".repeat(2_000));
		const done = await annotate(directory, "Done", "d".repeat(2_000));
		const store = new AnnotationStore(directory);
		await store.resolve(done.id, "finished");
		const all = await store.list();
		const full = persistAnnotations(all);
		expect(full.resolved).toEqual([{ id: done.id, resolvedAt: expect.any(String), resolution: "finished" }]);
		expect(full.annotations.map((annotation) => annotation.id)).toEqual([active.id, done.id]);
		// Room for one snapshot: the active one is kept, the resolution still recorded.
		const tight = persistAnnotations(all, 3_000);
		expect(JSON.stringify(tight).length).toBeLessThanOrEqual(3_000);
		expect(tight.annotations.map((annotation) => annotation.id)).toEqual([active.id]);
		expect(tight.resolved).toHaveLength(1);
		expect(JSON.stringify(persistAnnotations(all, PERSISTED_ANNOTATIONS_BYTES)).length).toBeLessThanOrEqual(PERSISTED_ANNOTATIONS_BYTES);
	});

	test("restorePersisted: adds missing snapshots, applies resolutions, ignores junk", async () => {
		const directory = tempDir();
		const keep = await annotate(directory, "Keep", "k");
		const gone = await annotate(directory, "Gone", "g");
		const store = new AnnotationStore(directory);
		await store.resolve(gone.id, "ok");
		const persisted = persistAnnotations(await store.list());
		// A store that only has `gone`, unresolved (the copy from the failed directory).
		const restored = restorePersisted([gone], persisted);
		expect(restored.map((annotation) => [annotation.id, annotation.resolvedAt !== undefined])).toEqual([[keep.id, false], [gone.id, true]]);
		expect(restorePersisted([], { version: 2 })).toEqual([]);
		expect(restorePersisted([], "x")).toEqual([]);
		expect(restorePersisted([], { version: 1, annotations: [{ id: "bad" }], resolved: [{ id: 1 }] })).toEqual([]);
	});

	/** The temporary session directory the error names. */
	const tempSessionDir = () => {
		const match = /(?:stay|files are) in (\S+) for this server process only/.exec(errors().join("\n"))!;
		return match[1]!;
	};
	const blocked = (directory: string) => writeFileSync(join(directory, ".opencode"), "");

	test("a resolution made without a mirror is still in force after a restart", async () => {
		const metadata: Record<string, unknown> = { other: 1 };
		const start = async () => {
			stderr = [];
			const h = await load({}, { prepare: blocked, metadata });
			const sent = (await transform(h, structuredClone(v2Conversation()))).messages;
			return { h, sent, sessionDir: tempSessionDir() };
		};
		// Process 1: two annotations (as copied from a failed directory); one is resolved.
		const first = await start();
		const keep = await annotate(first.sessionDir, "Still open", "Keep the release checklist.");
		const done = await annotate(first.sessionDir, "Already done", "Old task.");
		await annotateTool(first.h, { action: "resolve", id: done.id, resolution: "shipped" });
		const stamp = (metadata.clm ?? {}) as { annotations?: { resolved: unknown[]; annotations: unknown[] } };
		expect(metadata.other).toBe(1);
		expect(stamp.annotations!.resolved).toHaveLength(1);
		expect(stamp.annotations!.annotations).toHaveLength(2);
		// Process 2: a fresh temporary directory; the annotations come back from the metadata.
		const second = await start();
		expect(second.sessionDir).not.toBe(first.sessionDir);
		const continuity = text(second.sent);
		expect(continuity).toContain("Still open");
		expect(continuity).not.toContain("Already done");
		const restored = await new AnnotationStore(second.sessionDir).list();
		expect(restored.find((annotation) => annotation.id === done.id)!.resolution).toBe("shipped");
		expect(restored.find((annotation) => annotation.id === keep.id)!.resolvedAt).toBeUndefined();
		expect(readFileSync(join(second.sessionDir, "events.jsonl"), "utf8")).toContain('"annotations-restored"');
	});

	test("parallel changes and the fork stamp are written one after another (no lost update)", async () => {
		const metadata: Record<string, unknown> = { other: 1 };
		// The open's own read, then a slow read for the stamp, then fast ones.
		const h = await load({}, { prepare: blocked, metadata, getDelays: [1, 30] });
		await command(h, "status"); // opens the session, no stamp yet
		const one = await annotate(tempSessionDir(), "One", "1");
		const two = await annotate(tempSessionDir(), "Two", "2");
		const resolve = (id: string) => annotateTool(h, { action: "resolve", id });
		// The stamp's read is slow: unserialized, its update would land last and drop the annotations.
		await Promise.all([transform(h, structuredClone(v2Conversation())), resolve(one.id), resolve(two.id)]);
		const stamp = metadata.clm as { origin: string; annotations: { resolved: Array<{ id: string }> } };
		expect(stamp.origin).toBe(SESSION);
		expect(stamp.annotations.resolved.map((entry) => entry.id).sort()).toEqual([one.id, two.id].sort());
		expect(metadata.other).toBe(1);
	});

	test("the byte bound counts UTF-8 bytes", async () => {
		const directory = tempDir();
		await annotate(directory, "Wide", "é中".repeat(1_000));
		const all = await new AnnotationStore(directory).list();
		const json = JSON.stringify(all[0]);
		const bound = json.length + 200;
		// Fits by UTF-16 length, not by bytes: left out.
		expect(Buffer.byteLength(json)).toBeGreaterThan(bound);
		expect(persistAnnotations(all, bound).annotations).toEqual([]);
	});

	test("a session that has its mirror again drops the stale set", async () => {
		const persisted = persistAnnotations([]);
		const metadata: Record<string, unknown> = { clm: { origin: SESSION, annotations: persisted }, other: 1 };
		const h = await load({}, { metadata });
		await transform(h, structuredClone(v2Conversation()));
		expect(metadata).toEqual({ clm: { origin: SESSION }, other: 1 });
	});

	test("a fork without a mirror applies the fork-point cutoff to the origin's persisted set", async () => {
		const source = tempDir();
		const at = (ms: number) => new AnnotationStore(source, { now: () => new Date(ms) });
		const make = (ms: number, title: string) => at(ms).create({ sessionId: "ses_origin", blockId: "2-0123456789ab", revision: 0, message: { role: "user", content: title, timestamp: 1 } as never, title, reason: "r", futureAction: "n", retention: "continuity" });
		await make(2, "Before the fork");
		await make(10, "After the fork");
		const metadata: Record<string, unknown> = { clm: { origin: "ses_origin", annotations: persistAnnotations(await new AnnotationStore(source).list()) } };
		// The fork was created at 5 ms; its copied messages completed by 4 ms.
		const stored = [{ id: "msg_u1", time: { created: 1 } }, { id: "msg_a1", time: { created: 2, completed: 3 } }, { id: "msg_a2", time: { created: 3, completed: 4 } }];
		const h = await load({}, { prepare: blocked, metadata, created: 5, stored });
		const sent = text((await transform(h, structuredClone(v2Conversation()))).messages);
		expect(sent).toContain("Before the fork");
		expect(sent).not.toContain("After the fork");
		// The fork's own set replaces the clone, under its own stamp.
		const stamp = metadata.clm as { origin: string; annotations: { annotations: Array<{ title: string }> } };
		expect(stamp.origin).toBe(SESSION);
		expect(stamp.annotations.annotations.map((annotation) => annotation.title)).toEqual(["Before the fork"]);
	});
});
