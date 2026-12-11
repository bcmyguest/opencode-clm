/**
 * The plugin's `setup`, wired to OpenCode 2's plugin API (`@opencode/plugin`, packages/plugin/src/promise).
 *
 * Hook mapping, checked against OpenCode 2.1.1:
 * - `session.hook("context")` carries the system parts, the provider-level messages
 *   (src/opencode-v2.ts converts them) and the tool definitions in one event. It fires for
 *   the agent loop only; titles and other helper requests have their own hooks.
 * - `session.hook("compaction")`: the pending edit is committed, the accepted revision
 *   applied to the history being summarized, and the annotations go in as a system part.
 * - Commands registered through `command.transform` run plugin code instead of sending a
 *   template. Their text is posted with `session.synthetic` and `resume: false`: shown at
 *   once, with no model turn (the model reads it at its next turn). The `description` is
 *   what makes OpenCode 2 draw the message at all.
 * - `tool.hook("execute.before")` enforces `one-tool`; `tool.hook("execute.after")` adds
 *   mirror receipts and the size trailer.
 * - Events come from `event.subscribe`: `session.step.ended` carries the provider's token
 *   count, `session.compaction.ended` marks a compaction.
 *
 * The `compaction` setting: OpenCode 2's settings are internal, so `auto` prompts for a CLM
 * edit near the native threshold; `on` leaves native compaction as fallback without that
 * prompt; `off` cannot be done by a plugin and is logged. Server plugins have no toasts: problems
 * and OpenCode's compactions go to `<mirrorDir>/plugin.log`, compactions also to `/clm status`.
 * The TUI panel (tui.ts) reads and changes settings through the RPC channel registered below.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import { ClmSession, pinnedCount } from "./clm.ts";
import { COMPACT_COMMAND, STATUS_COMMAND } from "./commands.ts";
import { AUTO_COMPACT_HEADROOM, nativeCompactionThreshold, nativeWindow, oneToolText, reportedTokens, RequestGrowth, ToolCallCounter } from "./compaction.ts";
import { buildCompactPrompt, loadCompactPrompt } from "./compact.ts";
import { annotateArgs, ANNOTATE_DESCRIPTION, ANNOTATE_TOOL, continuityTools, recallArgs, RECALL_DESCRIPTION, RECALL_TOOL } from "./continuity.ts";
import { CHANNEL, type ChannelReply } from "./channel.ts";
import { channelHandler } from "./channel-server.ts";
import { checkSessionID, createHost, describe, type SessionRecord, type ToastVariant } from "./host.ts";
import { flatten } from "./opencode.ts";
import { fromV2, messageTimes, openCodeEstimate, toV2, type V2Message, type V2Tokens } from "./opencode-v2.ts";
import { systemGuidance } from "./presentation.ts";
import { resolveSettings, SKILLS_DIR } from "./settings.ts";
import { loadSteeringDocument, steeringPromptSection, type SteeringDocument } from "./steering.ts";

export const PLUGIN_ID = "opencode-clm";

/** Longest description OpenCode 2's desktop draws (1024, kept under it with the ellipsis). */
const DESCRIPTION_MAX = 1000;

// Structural types for the parts of OpenCode 2's plugin context (`Plugin.Context` in
// `@opencode/plugin`) this module uses, so tests can build a context by hand.
type Registration = { dispose(): Promise<void> };
interface ContextEvent {
	readonly sessionID: string;
	readonly agent: string;
	readonly model: { providerID: string; id: string };
	system: Array<{ type: "text"; text: string }>;
	messages: V2Message[];
	tools: Record<string, { description: string; input: unknown }>;
}
interface ToolBefore {
	tool: string;
	readonly sessionID: string;
	readonly id: string;
	input: unknown;
}
type ToolAfter = {
	readonly tool: string;
	readonly sessionID: string;
	readonly id: string;
	readonly input: unknown;
} & ({ readonly status: "completed"; result: { output?: unknown; content?: string | ReadonlyArray<{ type: string; text?: string }>; metadata?: Record<string, unknown> } } | { readonly status: "error"; error: unknown });
interface CommandInvocation {
	readonly sessionID: string;
	readonly prompt: { text: string; [key: string]: unknown };
	readonly delivery: "queue" | "steer";
}
interface V2Session {
	readonly sessionID: string;
}
export interface V2Context {
	readonly location: { directory: string };
	readonly options: Readonly<Record<string, any>>;
	readonly session: {
		get(input: { sessionID: string }): Promise<any>;
		update(input: { sessionID: string; metadata?: Record<string, unknown> }): Promise<unknown>;
		/** The stored messages OpenCode would send, with ids and times. */
		context(input: { sessionID: string }): Promise<readonly unknown[]>;
		prompt(input: Record<string, unknown>): Promise<unknown>;
		synthetic(input: { sessionID: string; text: string; description?: string; resume?: boolean; delivery?: "queue" | "steer" }): Promise<{ id?: string } | undefined>;
		hook(name: "context" | "compaction", callback: (event: ContextEvent) => Promise<void> | void): Promise<Registration>;
	};
	readonly tool: {
		transform(callback: (editor: { add(tool: Record<string, unknown>): void }) => void): Promise<Registration>;
		hook(name: "execute.before", callback: (event: ToolBefore) => Promise<void> | void): Promise<Registration>;
		hook(name: "execute.after", callback: (event: ToolAfter) => Promise<void> | void): Promise<Registration>;
	};
	readonly command: {
		transform(callback: (editor: { add(command: { name: string; description?: string; execute(input: CommandInvocation): Promise<void> }): void }) => void): Promise<Registration>;
	};
	readonly skill: {
		transform(callback: (editor: { add(skill: Record<string, unknown>): void; get(id: string): unknown }) => void): Promise<Registration>;
	};
	readonly model: { list(): Promise<{ data?: Array<{ providerID: string; id: string; limit?: { context?: number; input?: number; output?: number } }> } | undefined> };
	readonly event: { subscribe(options: { signal: AbortSignal }): AsyncIterable<{ type?: string; created?: number; data?: Record<string, any> }> };
	/** Plugin RPC: the TUI channel (src/channel.ts). Absent in hosts without it. */
	readonly rpc?: { register(definition: typeof CHANNEL, handlers: { request(input: unknown): Promise<ChannelReply> }): Promise<unknown> };
}

/** The bundled skill as an OpenCode 2 `Skill.Info`. */
function bundledSkill(): Record<string, unknown> | undefined {
	const path = `${SKILLS_DIR}/SKILL.md`;
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
	const fields = new Map<string, string>();
	for (const line of (match?.[1] ?? "").split(/\r?\n/)) {
		const field = /^([a-zA-Z_-]+):\s*(.*)$/.exec(line);
		if (field) fields.set(field[1]!, field[2]!.trim());
	}
	const name = fields.get("name") ?? "clm-context";
	return { id: name, name, description: fields.get("description"), path, content: match?.[2] ?? text };
}

/** Text of a completed tool result's content (a string or a list of content items). */
function contentText(content: string | ReadonlyArray<{ type: string; text?: string }> | undefined): string {
	if (typeof content === "string") return content;
	return (content ?? []).filter((item) => item.type === "text").map((item) => item.text ?? "").join("\n");
}

/** `content` with `text` appended as its own text item (a string stays a string). */
function appendContent(content: string | ReadonlyArray<{ type: string; text?: string }> | undefined, text: string) {
	if (typeof content === "string" || content === undefined) {
		const current = content ?? "";
		return current ? `${current}${current.endsWith("\n") ? "\n" : "\n\n"}${text}` : text;
	}
	return [...content, { type: "text", text }];
}

export async function setup(ctx: V2Context): Promise<(() => void) | void> {
	const directory = ctx.location.directory;
	const settings = resolveSettings(ctx.options ?? {}, process.env, directory);
	if (!settings.enabled) return;
	let steering: SteeringDocument | undefined;
	if (settings.steeringPath) {
		try {
			steering = loadSteeringDocument(settings.steeringPath);
		} catch (error) {
			console.error(`[${PLUGIN_ID}] steering document not loaded, sessions run without it: ${describe(error)}`);
		}
	}

	// No toast or log API for a server plugin: warnings and errors go to stderr and to
	// `<mirrorDir>/plugin.log` (the mirror parent is private and git-ignored).
	const logFile = join(settings.mirrorDir, "plugin.log");
	const log = (level: "info" | "warn" | "error", message: string) => {
		if (level !== "info") console.error(`[${PLUGIN_ID}] ${level}: ${message}`);
		try {
			appendFileSync(logFile, `${new Date().toISOString()} ${level} ${message}\n`, { mode: 0o600 });
		} catch {
			// the mirror parent may not exist yet (no session opened) or be unusable
		}
	};
	// Toasts are mostly status echoes of `/clm` replies the user already sees; only problems are logged.
	const toast = (message: string, variant: ToastVariant = "info") => {
		if (variant === "error" || variant === "warning") log(variant === "error" ? "error" : "warn", message);
	};
	if (settings.compaction === "off") {
		log("warn", `"compaction: off" has no effect on OpenCode 2 (plugins cannot change its compaction settings); set "compaction": { "auto": false } in opencode.json instead.`);
	}

	const record = async (sessionID: string): Promise<SessionRecord | undefined> => {
		const info = await ctx.session.get({ sessionID });
		if (!info) throw new Error("no data");
		const metadata = info.metadata;
		return {
			metadata: metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {},
			child: typeof info.parentID === "string" && info.parentID !== "",
			...(typeof info.time?.created === "number" ? { created: info.time.created } : {}),
			...(typeof info.fork?.sessionID === "string" ? { forkOf: info.fork.sessionID } : {}),
		};
	};
	const updateMetadata = async (sessionID: string, metadata: Record<string, unknown>) => {
		await ctx.session.update({ sessionID, metadata });
	};
	const host = createHost({ settings, steering, directory, toast, log, record, updateMetadata });

	/** Provider-reported tokens of the session's last assistant message (`session.step.ended`). */
	const usage = new Map<string, { id: string; tokens: V2Tokens; providerID?: string }>();
	/** Provider of each session's step in progress (`session.step.started`). */
	const stepProvider = new Map<string, { id: string; providerID: string }>();
	/** Whether the session's last request held a message after the pinned task (`idleEstimate`'s empty check). */
	const compactable = new Map<string, boolean>();
	const autoCompact = new Map<string, { revision: number; requests: number }>();
	const requestGrowth = new RequestGrowth();
	/** Revision each session's last request was sent with. */
	const sentRevision = new Map<string, number>();
	const automaticCompactPrompt = (clm: ClmSession, current: number, window: number, threshold: number): string | undefined => {
		try {
			const prompt = buildCompactPrompt(loadCompactPrompt(clm.settings.compactPromptPath), {
				mirror: clm.mirrorPath, current, budget: clm.resolvedBudget()?.budget,
				instructions:
					`opencode-clm sent this automatically: the context is near the model's window, where OpenCode compacts (above ${threshold.toLocaleString("en-US")} tokens). ` +
					"If the context stays above that, OpenCode's own summary will replace the older history.",
			});
			return current + clm.textTokens(prompt) + AUTO_COMPACT_HEADROOM <= window ? prompt : undefined;
		} catch (error) {
			log("warn", `automatic compaction prompt unavailable: ${describe(error)}`);
			return undefined;
		}
	};
	const openFailures = new Set<string>();
	const toolCalls = new ToolCallCounter();

	const openSession = async (sessionID: string): Promise<ClmSession | undefined> => {
		try {
			return await host.session(sessionID);
		} catch (error) {
			// The request goes out with the raw history; say so once per session, not per step.
			if (!openFailures.has(sessionID)) {
				openFailures.add(sessionID);
				log("error", `not active for session ${sessionID}, requests carry the raw history: ${describe(error)}`);
			}
			return undefined;
		}
	};

	/** Model limits, tool sizes and the system prompt section of one request. */
	const prepare = async (clm: ClmSession, event: ContextEvent) => {
		await clm.refreshSettings();
		const list = await ctx.model.list().catch(() => undefined);
		const limit = list?.data?.find((model) => model.providerID === event.model.providerID && model.id === event.model.id)?.limit;
		if (limit?.context) {
			clm.limits = { context: limit.context, output: limit.output || undefined, ...(limit.input ? { input: limit.input } : {}) };
			clm.limitsKnown = true;
		}
		let toolSize = 0;
		for (const [name, definition] of Object.entries(event.tools ?? {})) {
			toolSize += Math.ceil(((name.length + (definition.description?.length ?? 0) + JSON.stringify(definition.input ?? {}).length) / 4) * settings.estimateFactor);
		}
		clm.scope = { ...clm.scope, toolTokens: toolSize };
		// Without a mirror the model gets no protocol text (pi-clm's before_agent_start).
		if (!clm.enabled || clm.mirrorUnavailable !== undefined) return;
		// notices-only: no protocol section (there is no mirror); the steering document stays.
		const sections = clm.noticesOnly ? [] : [systemGuidance(clm.mirrorPath, clm.resolvedBudget()?.budget)];
		if (clm.steering) sections.push(steeringPromptSection(clm.steering));
		if (sections.length > 0) event.system.push({ type: "text", text: sections.join("\n\n") });
		clm.scope = { ...clm.scope, systemTokens: clm.textTokens(event.system.map((part) => part.text).join("\n")) };
	};

	/**
	 * A fork's first request: request messages carry no times, so the fork point comes from the
	 * stored messages (`session.context`). Unreadable, the fork's annotations are carried unbounded.
	 */
	const forkTimes = async (clm: ClmSession, sessionID: string) => {
		const origin = clm.forkOrigin;
		if (origin?.created === undefined) return;
		try {
			origin.times = messageTimes(await ctx.session.context({ sessionID }));
		} catch (error) {
			log("warn", `could not read the message times of fork ${sessionID}, so it carries all of its origin's annotations: ${describe(error)}`);
			delete origin.created;
		}
	};

	/** The core's transform over the event's messages, written back in place. */
	const transform = async (clm: ClmSession, event: ContextEvent, autoPrompt?: string) => {
		const sourceRevision = clm.state.revision;
		const observed = usage.get(event.sessionID);
		await forkTimes(clm, event.sessionID);
		const view = fromV2(event.messages, event.sessionID, (id) => (observed?.id === id ? observed.tokens : undefined));
		compactable.set(event.sessionID, flatten(view.messages.slice(pinnedCount(view.messages))).length > 0);
		const result = await clm.transform(view.messages);
		event.messages.splice(0, event.messages.length, ...toV2(view, result.messages));
		if (autoPrompt && clm.state.revision === sourceRevision) {
			event.messages.push({ role: "user", content: [{ type: "text", text: autoPrompt }] });
		} else if (autoPrompt) {
			autoCompact.delete(event.sessionID);
		}
		if (clm.annotationsImported) {
			clm.annotationsImported = false;
			await host.persistAnnotationsOf(event.sessionID);
		}
		if (result.alert) log("warn", result.alert);
		for (const error of result.errors ?? []) log("error", `${event.sessionID}: ${error}`);
	};

	/**
	 * Size of the request about to go out: CLM's estimate of what it sends, or OpenCode's own
	 * measure if larger (the last reply's reported usage plus OpenCode's estimate of the messages
	 * after it). After an edit accepted since that reply, or a reply from another provider, only
	 * the estimate (as upstream's `piRuleSize`).
	 */
	const requestSize = (clm: ClmSession, event: ContextEvent): number => {
		const estimate = clm.requestEstimate(fromV2(event.messages, event.sessionID).messages);
		const observed = usage.get(event.sessionID);
		if (!observed || (observed.providerID !== undefined && observed.providerID !== event.model.providerID)) return estimate;
		const sent = sentRevision.get(event.sessionID);
		if (sent !== undefined && sent !== clm.state.revision) return estimate;
		// Everything after the measured reply counts, its own tool results included.
		const index = event.messages.findIndex((message) => message.id === observed.id);
		if (index < 0) return estimate;
		return Math.max(estimate, reportedTokens(observed.tokens) + openCodeEstimate(event.messages.slice(index + 1)));
	};

	const holdsPrompt = (messages: readonly V2Message[], prompt: string) =>
		messages.some((message) => message.role === "user" && message.content.some((part) => part.type === "text" && part.text === prompt));

	await ctx.session.hook("context", async (event) => {
		const sessionID = event.sessionID;
		const pending = host.compactPending.get(sessionID)?.prompt;
		if (pending !== undefined && holdsPrompt(event.messages, pending)) host.compactPending.delete(sessionID);
		// A new model request: `one-tool` counts its tool calls from zero.
		toolCalls.reset(sessionID);
		const clm = await openSession(sessionID);
		if (!clm) return;
		try {
			// Stamp (and detect a fork) once per process, only while CLM edits this session.
			if (!host.linked.has(sessionID)) {
				await clm.refreshSettings().catch(() => undefined);
				if (clm.enabled) {
					host.linked.add(sessionID);
					await host.linkFork(clm);
				}
			}
			await prepare(clm, event);
			let autoPrompt: string | undefined;
			const state = autoCompact.get(sessionID);
			if (state && state.revision !== clm.state.revision) autoCompact.delete(sessionID);
			// An accepted edit shrank the context: a growth seen before it no longer predicts the next step.
			const sent = sentRevision.get(sessionID);
			if (sent !== undefined && sent !== clm.state.revision) requestGrowth.reset(sessionID);
			const window = nativeWindow(clm.limits);
			const threshold = nativeCompactionThreshold(clm.limits);
			if (clm.settings.compaction === "auto" && clm.enabled && !clm.noticesOnly && clm.mirrorUnavailable === undefined && window && threshold !== undefined) {
				const size = requestSize(clm, event);
				// Every request counts toward the growth, the pinned task alone included.
				const margin = requestGrowth.observe(sessionID, size, threshold);
				const compactable = clm.idleEstimate(fromV2(event.messages, sessionID).messages) !== undefined;
				const pending = compactable ? autoCompact.get(sessionID) : undefined;
				const near = size + margin >= threshold;
				// A native compaction can shrink the context without a new revision: stop prompting.
				if (pending && !near) autoCompact.delete(sessionID);
				if (pending && near && pending.revision === clm.state.revision && pending.requests < 4) {
					autoPrompt = automaticCompactPrompt(clm, size, window, threshold);
					if (autoPrompt) pending.requests++;
				} else if (compactable && !pending && near) {
					autoPrompt = automaticCompactPrompt(clm, size, window, threshold);
					if (autoPrompt) autoCompact.set(sessionID, { revision: clm.state.revision, requests: 1 });
				}
			}
			await transform(clm, event, autoPrompt);
			sentRevision.set(sessionID, clm.state.revision);
		} catch (error) {
			// Fail open: the request goes out with the raw history.
			await clm.log({ event: "error", message: describe(error), stack: error instanceof Error ? error.stack : undefined });
			log("error", `transform failed: ${describe(error)}`);
		}
	});

	await ctx.session.hook("compaction", async (event) => {
		const clm = await host.opened(event.sessionID);
		if (!clm) return;
		try {
			await clm.commitBeforeCompaction();
		} catch (error) {
			await clm.log({ event: "error", message: `commit before compaction: ${describe(error)}` });
		}
		// OpenCode 2 starts the follow-up request before `session.compaction.ended` reaches the
		// event stream, so the rebase signal is set here. A compaction that fails leaves the
		// history unchanged: the projection stays valid and no rebase happens.
		clm.compacted = true;
		try {
			const context = await clm.compactionContext();
			if (context) event.system.push({ type: "text", text: context });
			clm.compacting = true;
			await transform(clm, event);
		} catch (error) {
			clm.compacting = false;
			await clm.log({ event: "error", message: describe(error) });
		}
	});

	await ctx.tool.hook("execute.before", async (event) => {
		// Counted before any await: parallel calls of one response arrive concurrently.
		const position = toolCalls.next(event.sessionID);
		if (position < 2) return;
		const clm = await host.opened(event.sessionID);
		if (!clm || !clm.settings.enabled || !clm.enabled || !clm.settings.oneTool) return;
		await clm.log({ event: "tool-blocked", tool: event.tool, position });
		throw new Error(oneToolText(event.tool, position));
	});

	await ctx.tool.hook("execute.after", async (event) => {
		if (event.status !== "completed") return;
		const clm = await host.opened(event.sessionID);
		if (!clm) return;
		const input = event.input && typeof event.input === "object" ? (event.input as Record<string, unknown>) : {};
		let receipt: string | undefined;
		try {
			receipt = clm.receipt(event.tool, input, directory);
		} catch (error) {
			await clm.log({ event: "receipt-error", tool: event.tool, message: describe(error) });
		}
		let content = event.result.content;
		if (receipt) content = appendContent(content, receipt);
		// Last, so it measures the result as the model gets it.
		const trailer = clm.sizeTrailer(contentText(content));
		if (trailer) content = typeof content === "string" ? `${content}${trailer}` : appendContent(content, trailer.trimStart());
		if (content !== event.result.content) event.result = { ...event.result, content };
	});

	/**
	 * Posts `text` to the session: shown at once, with no model turn (`resume: false` defers
	 * only the model's reading to its next turn). OpenCode 2 draws a synthetic message only
	 * when it carries a `description`, and its desktop drops that row past 1024 characters.
	 */
	const display = async (sessionID: string, text: string) => {
		const description = text.length <= DESCRIPTION_MAX ? text : `${text.slice(0, DESCRIPTION_MAX - 1)}…`;
		await ctx.session.synthetic({ sessionID, text, description, resume: false });
	};

	if (settings.commands) {
		await ctx.command.transform((editor) => {
			editor.add({
				name: STATUS_COMMAND,
				description: "CLM: status of the editable context; /clm path | on | off | reset | config | budget",
				execute: async ({ sessionID, prompt }) => {
					let text: string;
					try {
						text = await host.statusCommand(await host.session(checkSessionID(sessionID)), (prompt.text ?? "").trim());
					} catch (error) {
						text = `[CLM] /${STATUS_COMMAND} failed: ${describe(error)}`;
						log("error", text);
					}
					try {
						await display(sessionID, text);
					} catch (error) {
						log("error", `/${STATUS_COMMAND}: could not post the reply: ${describe(error)}`);
					}
				},
			});
			editor.add({
				name: COMPACT_COMMAND,
				description: "CLM: ask the model to compact its context by editing the mirror",
				execute: async ({ sessionID, prompt, delivery }) => {
					try {
						const clm = await host.session(checkSessionID(sessionID));
						// OpenCode 2 has no history in the core's form outside a request: the last request's size stands in.
						const result = await host.compactCommand(clm, sessionID, (prompt.text ?? "").trim(), async () => ({
							current: compactable.get(sessionID) ? clm.lastReading?.estimated : undefined,
							busy: false,
						}));
						if ("prompt" in result) await ctx.session.prompt({ sessionID, text: result.prompt, delivery });
						else await display(sessionID, result.refused);
					} catch (error) {
						const text = `[CLM] /${COMPACT_COMMAND} failed: ${describe(error)}`;
						log("error", text);
						await display(sessionID, text);
					}
				},
			});
		});
	}

	// The TUI panel's channel (src/channel.ts): reads and setting changes with no model turn.
	await ctx.rpc?.register(CHANNEL, {
		request: channelHandler({
			host,
			mirrorDir: settings.mirrorDir,
			directory,
			exists: async (sessionID) => Boolean(await ctx.session.get({ sessionID })),
		}),
	});

	if (settings.skill) {
		const skill = bundledSkill();
		if (skill) {
			await ctx.skill.transform((editor) => {
				if (!editor.get(String(skill.id))) editor.add(skill);
			});
		}
	}

	const tools = continuityTools({
		store: async (sessionID) => (await host.session(sessionID)).annotations,
		block: async (sessionID, blockId) => (await host.session(sessionID)).blockSource(blockId),
		onChange: host.persistAnnotationsOf,
	});
	await ctx.tool.transform((editor) => {
		for (const [name, description, args] of [
			[ANNOTATE_TOOL, ANNOTATE_DESCRIPTION, annotateArgs()],
			[RECALL_TOOL, RECALL_DESCRIPTION, recallArgs()],
		] as const) {
			editor.add({
				name,
				description,
				input: z.object(args),
				execute: async (input: Record<string, unknown>, context: V2Session) => {
					const result = await tools[name]!.execute(input, { sessionID: context.sessionID });
					return { content: result.output };
				},
			});
		}
	});

	/** `session.compaction.started` reason per session, read when the compaction ends. */
	const compactionReasons = new Map<string, "auto" | "manual">();
	const controller = new AbortController();
	void (async () => {
		try {
			for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
				const data = event?.data ?? {};
				const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
				switch (event?.type) {
					case "session.step.started":
						if (sessionID && typeof data.assistantMessageID === "string" && typeof data.model?.providerID === "string") {
							stepProvider.set(sessionID, { id: data.assistantMessageID, providerID: data.model.providerID });
						}
						break;
					case "session.step.ended": {
						// OpenCode's measured reply: no error, and a request size above zero.
						if (!sessionID || typeof data.assistantMessageID !== "string" || !data.tokens || data.finish === "error") break;
						const tokens = data.tokens as V2Tokens;
						if ((tokens.input ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0) <= 0) break;
						const step = stepProvider.get(sessionID);
						const providerID = step?.id === data.assistantMessageID ? step.providerID : undefined;
						usage.set(sessionID, { id: data.assistantMessageID, tokens, ...(providerID ? { providerID } : {}) });
						break;
					}
					case "session.compaction.started":
						if (sessionID) compactionReasons.set(sessionID, data.reason === "manual" ? "manual" : "auto");
						break;
					case "session.compaction.ended": {
						if (!sessionID) break;
						const reason = compactionReasons.get(sessionID) ?? "auto";
						compactionReasons.delete(sessionID);
						autoCompact.delete(sessionID);
						requestGrowth.reset(sessionID);
						log("info", `OpenCode compacted session ${sessionID} (${reason === "auto" ? "automatic" : "/compact"})`);
						const clm = await host.opened(sessionID);
						if (!clm) break;
						clm.compacted = true;
						await clm.noteCompaction(reason, typeof event.created === "number" ? event.created : Date.now());
						break;
					}
					case "session.execution.succeeded":
					case "session.execution.failed":
					case "session.execution.interrupted":
						if (sessionID) host.compactPending.delete(sessionID);
						break;
				}
			}
		} catch (error) {
			if (!controller.signal.aborted) log("warn", `event stream ended: ${describe(error)}`);
		}
	})();
	return () => controller.abort();
}
