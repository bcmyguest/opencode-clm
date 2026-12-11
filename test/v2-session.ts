// `{ info, parts }` fixtures as OpenCode 2 request messages, and a `setup` driver whose
// session record and metadata update each test supplies.
import { join } from "node:path";

import type { OcMessage } from "../src/opencode.ts";
import type { V2Message } from "../src/opencode-v2.ts";
import { setup, type V2Context } from "../src/v2.ts";
import { SESSION, tempDir } from "./fixtures.ts";
import type { Callback } from "./v2-harness.ts";

/** The request OpenCode 2 sends for a stored `{ info, parts }` history (to-llm-message.ts). */
export function ocToV2(messages: readonly OcMessage[]): V2Message[] {
	const out: V2Message[] = [];
	for (const message of messages) {
		if (message.info.role === "user") {
			out.push({ id: message.info.id, role: "user", content: message.parts.filter((part) => part.type === "text").map((part) => ({ type: "text", text: part.text })) });
			continue;
		}
		const content: V2Message["content"] = [];
		const results: V2Message[] = [];
		for (const part of message.parts) {
			if (part.type === "text") content.push({ type: "text", text: part.text });
			if (part.type !== "tool") continue;
			content.push({ type: "tool-call", id: part.callID, name: part.tool, input: part.state?.input ?? {} });
			results.push({ role: "tool", content: [{ type: "tool-result", id: part.callID, name: part.tool, result: { type: "text", value: String(part.state?.output ?? "") } }] });
		}
		out.push({ id: message.info.id, role: "assistant", content }, ...results);
	}
	return out;
}

/** The text of a tool result in a request, by call id. */
export function v2ToolOutput(messages: readonly V2Message[], callID: string): unknown {
	for (const message of messages) {
		for (const part of message.content) {
			if (part.type === "tool-result" && part.id === callID) return part.result?.value;
		}
	}
	return undefined;
}

export interface SessionHarness {
	directory: string;
	mirrorDir: string;
	updates: Array<{ sessionID: string; metadata?: Record<string, unknown> }>;
	/** One context request for SESSION; returns the messages as sent. */
	transform(messages: V2Message[]): Promise<V2Message[]>;
}

/** `setup` with a session record from `get` and an `update` that may throw. */
export async function loadSession(session: {
	get(input: { sessionID: string }): Promise<any>;
	update?(input: { sessionID: string; metadata?: Record<string, unknown> }): Promise<unknown>;
	/** The stored messages `session.context` returns (ids and times); none when omitted. */
	context?(input: { sessionID: string }): Promise<unknown[]>;
}): Promise<SessionHarness> {
	const directory = tempDir("clm-v2-session-");
	const mirrorDir = join(directory, "mirrors");
	const hooks = new Map<string, Callback>();
	const updates: SessionHarness["updates"] = [];
	const registration = { dispose: async () => undefined };
	const ctx: V2Context = {
		location: { directory },
		options: { mirrorDir },
		session: {
			get: session.get,
			update: async (input) => {
				updates.push(input);
				return session.update?.(input);
			},
			context: session.context ?? (async () => []),
			prompt: async () => undefined,
			synthetic: async () => ({}),
			hook: async (name, callback) => (hooks.set(name, callback), registration),
		},
		tool: {
			transform: async () => registration,
			hook: (async () => registration) as never,
		},
		command: { transform: async () => registration },
		skill: { transform: async () => registration },
		model: { list: async () => ({ data: [{ providerID: "p", id: "m", limit: { context: 100_000, output: 8_000 } }] }) },
		event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
	};
	await setup(ctx);
	const transform = async (messages: V2Message[]) => {
		const event = { sessionID: SESSION, agent: "build", model: { providerID: "p", id: "m" }, system: [{ type: "text" as const, text: "You are OpenCode." }], messages, tools: {} };
		await hooks.get("context")!(event);
		return event.messages;
	};
	return { directory, mirrorDir, updates, transform };
}
