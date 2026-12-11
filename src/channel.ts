// The turn-free channel between the TUI plugin and the server plugin: one OpenCode 2 plugin
// RPC method. The server registers it with `ctx.rpc.register(CHANNEL, …)` (src/v2.ts) and
// the TUI calls it with `ctx.client.rpc(CHANNEL).request(…)` (src/tui/plugin.ts). Both sides
// load from the same plugin entry, so the TUI always reaches its own server. Written for this package.

/** Operations the server applies for the TUI. */
export type ChannelOperation =
	| { op: "locate" }
	| { op: "set"; setting: string; value: string }
	| { op: "settings-reset" }
	| { op: "reset" }
	| { op: "read"; path: string }
	| { op: "list"; path: string };

/** Largest file a `read` reply carries; the session files stay far below it. */
export const MAX_READ_BYTES = 4 * 1024 * 1024;

export type ChannelRequest = ChannelOperation & { session: string };

export interface ChannelReply {
	ok: boolean;
	text: string;
	/** `locate`: the session's file directory on the server. */
	directory?: string;
	/** `locate`: the server's project directory. */
	root?: string;
	/** `read`: the file's text; absent when the file does not exist. */
	content?: string;
	/** `list`: the directory's entries; absent when it does not exist. */
	names?: string[];
}

/** The RPC definition both sides use; JSON schemas, checked again by `parseRequest` / `parseReply`. */
export const CHANNEL = {
	id: "opencode-clm",
	methods: {
		request: { input: { type: "object" }, output: { type: "object" } },
	},
	events: {},
} as const;

/** A request from the TUI, or undefined when it is malformed. */
export function parseRequest(value: unknown): ChannelRequest | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (typeof record.session !== "string" || record.session === "") return undefined;
	const session = record.session;
	switch (record.op) {
		case "locate":
		case "settings-reset":
		case "reset":
			return { session, op: record.op };
		case "read":
		case "list":
			if (typeof record.path !== "string") return undefined;
			return { session, op: record.op, path: record.path };
		case "set":
			if (typeof record.setting !== "string" || typeof record.value !== "string") return undefined;
			return { session, op: "set", setting: record.setting, value: record.value };
		default:
			return undefined;
	}
}

/** A reply from the server, or undefined when it is malformed. */
export function parseReply(value: unknown): ChannelReply | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (typeof record.ok !== "boolean" || typeof record.text !== "string") return undefined;
	return {
		ok: record.ok,
		text: record.text,
		...(typeof record.directory === "string" ? { directory: record.directory } : {}),
		...(typeof record.root === "string" ? { root: record.root } : {}),
		...(typeof record.content === "string" ? { content: record.content } : {}),
		...(Array.isArray(record.names) && record.names.every((name) => typeof name === "string") ? { names: record.names as string[] } : {}),
	};
}

export interface ChannelClientDeps {
	/** One RPC call: `ctx.client.rpc(CHANNEL).request(request)`. */
	call(request: ChannelRequest): Promise<unknown>;
	timeoutMs?: number;
}

export interface ChannelClient {
	request(session: string, operation: ChannelOperation, timeoutMs?: number): Promise<ChannelReply>;
}

/** No reply in time. */
export class ChannelTimeout extends Error {
	constructor(readonly timeoutMs: number) {
		super(
			`the opencode-clm server plugin did not answer within ${Math.round(timeoutMs / 100) / 10} s: the server does not load ` +
				"opencode-clm, loads an older version without the TUI channel, or has CLM disabled (enabled: false)",
		);
	}
}

export const CHANNEL_TIMEOUT_MS = 5_000;
/** `locate` runs before every panel read: a short wait, then the TUI reads its own guess. */
export const LOCATE_TIMEOUT_MS = 1_000;

/** An RPC failure (`rpc.method_not_found` when the server side is missing) as an Error. */
function rpcError(error: unknown): Error {
	if (error instanceof Error) return error;
	const record = error && typeof error === "object" ? (error as { code?: unknown; message?: unknown }) : undefined;
	const text = typeof record?.message === "string" ? record.message : typeof record?.code === "string" ? record.code : JSON.stringify(error);
	return new Error(`the opencode-clm server plugin refused the request: ${text}`);
}

export function createChannelClient(deps: ChannelClientDeps): ChannelClient {
	const defaultTimeoutMs = deps.timeoutMs ?? CHANNEL_TIMEOUT_MS;
	return {
		request(session, operation, timeoutMs = defaultTimeoutMs) {
			return new Promise<ChannelReply>((resolve, reject) => {
				const timer = setTimeout(() => reject(new ChannelTimeout(timeoutMs)), timeoutMs);
				Promise.resolve()
					.then(() => deps.call({ ...operation, session } as ChannelRequest))
					.then(
						(value) => {
							clearTimeout(timer);
							const reply = parseReply(value);
							if (reply) resolve(reply);
							else reject(new Error(`the opencode-clm server plugin sent a malformed reply: ${JSON.stringify(value)}`));
						},
						(error: unknown) => {
							clearTimeout(timer);
							reject(rpcError(error));
						},
					);
			});
		},
	};
}
