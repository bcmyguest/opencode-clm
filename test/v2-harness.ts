// Drives the plugin's `setup` the way OpenCode 2.1.1 calls it, with a hand-built context.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { V2Message } from "../src/opencode-v2.ts";
import { setup, type V2Context } from "../src/v2.ts";
import { SESSION, tempDir } from "./fixtures.ts";

export type Callback = (event: any) => Promise<void> | void;

export interface Harness {
	directory: string;
	hooks: Map<string, Callback>;
	commands: Map<string, { execute(input: any): Promise<void> }>;
	tools: Map<string, any>;
	skills: any[];
	synthetic: Array<{ sessionID: string; text: string; description?: string; resume?: boolean }>;
	prompts: Array<Record<string, unknown>>;
	metadata: Map<string, Record<string, unknown>>;
	emit(event: { type: string; data: Record<string, unknown> }): Promise<void>;
	/** RPC handlers by definition id (`ctx.rpc.register`). */
	rpc: Map<string, Record<string, (input: unknown) => Promise<unknown>>>;
	cleanup: (() => void) | void;
}

export async function load(options: Record<string, unknown> = {}, limit: { context: number; output: number; input?: number } = { context: 100_000, output: 8_000 }): Promise<Harness> {
	const directory = tempDir("clm-v2-");
	const hooks = new Map<string, Callback>();
	const commands = new Map<string, any>();
	const tools = new Map<string, any>();
	const skills: any[] = [];
	const synthetic: Harness["synthetic"] = [];
	const prompts: Harness["prompts"] = [];
	const metadata = new Map<string, Record<string, unknown>>();
	const queue: Array<{ type: string; data: Record<string, unknown> }> = [];
	let wake: (() => void) | undefined;
	let posted = 0;
	const registration = { dispose: async () => undefined };
	const rpc: Harness["rpc"] = new Map();
	const ctx: V2Context = {
		location: { directory },
		options: { mirrorDir: join(directory, "mirrors"), ...options },
		session: {
			get: async ({ sessionID }) => ({ id: sessionID, time: { created: 1 }, metadata: metadata.get(sessionID) ?? {} }),
			update: async ({ sessionID, metadata: next }) => void metadata.set(sessionID, next ?? {}),
			context: async () => [],
			prompt: async (input) => void prompts.push(input),
			synthetic: async (input) => {
				synthetic.push(input);
				return { id: `msg_display${++posted}` };
			},
			hook: async (name, callback) => (hooks.set(name, callback), registration),
		},
		tool: {
			transform: async (callback) => (callback({ add: (definition) => tools.set(String(definition.name), definition) }), registration),
			hook: (async (name: string, callback: Callback) => (hooks.set(`tool.${name}`, callback), registration)) as never,
		},
		command: {
			transform: async (callback) => (callback({ add: (definition) => commands.set(definition.name, definition) }), registration),
		},
		skill: {
			transform: async (callback) => (callback({ add: (skill) => skills.push(skill), get: () => undefined }), registration),
		},
		rpc: {
			register: async (definition, handlers) => (rpc.set(definition.id, handlers as never), registration),
		},
		model: { list: async () => ({ data: [{ providerID: "p", id: "m", limit }] }) },
		event: {
			subscribe: ({ signal }) => ({
				async *[Symbol.asyncIterator]() {
					while (!signal.aborted) {
						while (queue.length > 0) yield queue.shift()!;
						await new Promise<void>((resolve) => (wake = resolve));
					}
				},
			}),
		},
	};
	const cleanup = await setup(ctx);
	const emit = async (event: { type: string; data: Record<string, unknown> }) => {
		queue.push(event);
		wake?.();
		await Bun.sleep(5);
	};
	return { directory, hooks, commands, tools, skills, synthetic, prompts, metadata, emit, cleanup, rpc };
}

export function conversation(big = "x".repeat(400)): V2Message[] {
	return [
		{ id: "msg_u1", role: "user", content: [{ type: "text", text: "Inspect the repository and report." }] },
		{
			id: "msg_a1",
			role: "assistant",
			content: [
				{ type: "text", text: "Looking at files." },
				{ type: "tool-call", id: "call_1", name: "read", input: { path: "/repo/big.txt" } },
			],
		},
		{ role: "tool", content: [{ type: "tool-result", id: "call_1", name: "read", result: { type: "text", value: `big output\n${big}` } }] },
		{ id: "msg_a2", role: "assistant", content: [{ type: "text", text: "Found what I need." }] },
	];
}

export async function request(h: Harness, messages: V2Message[], name = "context") {
	const event = {
		sessionID: SESSION,
		agent: "build",
		model: { providerID: "p", id: "m" },
		system: [{ type: "text" as const, text: "You are OpenCode." }],
		messages,
		tools: { read: { description: "Read a file", input: { type: "object" } } },
	};
	await h.hooks.get(name)!(event);
	return event;
}

export const mirrorPath = (h: Harness) => join(h.directory, "mirrors", `clm-${SESSION}`, "LIVE_CONTEXT.md");

/** The request rows of the session's events log. */
export const requestRows = (h: Harness) =>
	readFileSync(join(h.directory, "mirrors", `clm-${SESSION}`, "events.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line))
		.filter((row) => row.event === "request");

