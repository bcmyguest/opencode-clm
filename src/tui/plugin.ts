// TUI side of opencode-clm on OpenCode 2: the `/clm` panel route, the `/clm` slash command
// that runs typed `/clm …` lines in the TUI without a model turn, Tab completion for them,
// the prompt footer, and live reloads while the panel is open. Written for this package.

import type { Plugin } from "@opencode/plugin/tui";

import { CHANNEL, createChannelClient, type ChannelOperation, type ChannelReply, type ChannelRequest } from "../channel.ts";
import { STATUS_COMMAND } from "../commands.ts";
import { changeSetting, overridesValues, resetSettings, sessionValues, showSetting } from "../overrides.ts";
import { parseClmCommand, type ClmCommand, type Page } from "../panel/command.ts";
import type { SessionFiles } from "../panel/files.ts";
import type { Key } from "../panel/keys.ts";
import { buildPanelModel, type PanelModel } from "../panel/model.ts";
import { fallbackBudget, settingsView } from "../panel/settings-view.ts";
import { formatTokenCount } from "../panel/timeline.ts";
import { readSessionDirectory, sessionDirectory, type SessionReader } from "../session-files.ts";
import type { SettingsValues } from "../settings-table.ts";
import { resolveSettings, type ClmSettings } from "../settings.ts";
import { interceptTab } from "./complete.ts";
import { footerText, latestUsage, modelLimits, overridesNewer, RESET_NOW, RESET_ROW, resetRow, serverBase } from "./data.ts";
import { createLocator, resetSession } from "./locator.ts";
import { createFooter, createPanel, panelLayer, type HostView, type PanelController } from "./panel.ts";
import { outsideMessage, resolveSource, sourceOverrides, type SessionSource } from "./remote.ts";

type Context = Plugin.Context;

export const PANEL_ROUTE = "opencode-clm.panel";
const OPEN_COMMAND = "opencode-clm.panel.open";
const TAB_COMMAND = "opencode-clm.complete";
const RELOAD_DEBOUNCE_MS = 250;

const PAGES = new Set<Page>(["overview", "input", "edits", "settings"]);
/** `/clm path` names how this TUI reads the files. */
const SOURCE_LABEL: Record<SessionSource["kind"], string> = {
	local: "local disk",
	channel: "server plugin channel",
	outside: "unreadable from this TUI",
};
/** Reads nothing: a session directory the TUI cannot reach. */
const NO_READER: SessionReader = { name: "none", isDirectory: async () => false, readText: async () => undefined, list: async () => [], stamp: async () => undefined };

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The session id of an OpenCode 2 event (`{ data: { sessionID } }`). */
function eventSession(event: unknown): unknown {
	const record = event as { data?: { sessionID?: unknown }; properties?: { sessionID?: unknown } } | undefined;
	return record?.data?.sessionID ?? record?.properties?.sessionID;
}

export async function setup(ctx: Context): Promise<() => void> {
	let active: { controller: PanelController; sessionID: string } | undefined;
	let reloadTimer: ReturnType<typeof setTimeout> | undefined;

	/** The project directory the server runs in. */
	const projectDirectory = () => ctx.location?.directory ?? process.cwd();
	/** Settings as the server resolves them: the options of the same plugin entry. */
	const settings = (): ClmSettings => resolveSettings((ctx.options ?? {}) as Record<string, unknown>, process.env, projectDirectory());
	const host: HostView = { renderer: ctx.renderer, theme: () => ctx.theme };

	// ---- the channel to the server plugin (src/channel.ts) --------------------------------
	const rpc = ctx.client.rpc(CHANNEL as never) as unknown as { request(input: ChannelRequest): Promise<unknown> };
	const channel = createChannelClient({ call: (request) => rpc.request(request) });

	/** Sends one operation; throws the server's error text, or a timeout. */
	const ask = async (sessionID: string, operation: ChannelOperation, timeoutMs?: number): Promise<ChannelReply> => {
		const reply = await channel.request(sessionID, operation, timeoutMs);
		if (!reply.ok) throw new Error(reply.text);
		return reply;
	};

	/** Where the server keeps each session's files (`locate`), cached; see locator.ts. */
	const locator = createLocator({ ask });

	/** When this TUI last changed a session's overrides through the channel (no mtime remotely). */
	const channelWrites = new Map<string, number>();

	/** `write`: the source a setting change goes to (never the read-only same-disk guess). */
	const source = (sessionID: string, options: { write?: boolean } = {}): Promise<SessionSource> => resolveSource({
		ownDirectory: sessionDirectory(settings().mirrorDir, sessionID),
		serverRoot: projectDirectory(),
		locate: () => locator.locate(sessionID),
		located: () => locator.fresh(sessionID),
		relocate: () => {
			const own = sessionDirectory(settings().mirrorDir, sessionID);
			// The server keeps this session's files elsewhere: show them.
			locator.relocate(sessionID, (value) => {
				if (value.directory !== own) refreshPanel(sessionID);
			});
		},
		ask: (operation) => ask(sessionID, operation),
	}, options);

	const readFiles = async (sessionID: string, from: SessionSource): Promise<SessionFiles> => {
		if (from.kind === "outside") {
			const files = await readSessionDirectory(from.directory, sessionID, NO_READER);
			files.warnings.push(outsideMessage(from));
			return files;
		}
		const files = await readSessionDirectory(from.directory, sessionID, from.reader);
		// A read through the server failed: ask where the files are again next time.
		if (from.kind !== "local" && files.warnings.some((warning) => warning.startsWith("Could not"))) locator.forget(sessionID);
		return files;
	};

	/**
	 * Base and effective settings of a session. Once the server wrote snapshot.json, the base is
	 * the server's (`serverBase`), so a TUI whose environment resolves differently still merges
	 * and validates as the server would. Editing base = state.json's `enabled`. Effective = base
	 * + the session's overrides.json.
	 */
	const sessionSettings = async (sessionID: string, from: SessionSource, files: Pick<SessionFiles, "state" | "snapshot">) => {
		const { base } = serverBase(settings(), files.snapshot);
		const stored = files.state && typeof files.state === "object" ? (files.state as { enabled?: unknown }).enabled : undefined;
		const baseEditing = typeof stored === "boolean" ? stored : true;
		const read = from.kind === "local"
			? await sessionValues(from.directory, base, baseEditing)
			: overridesValues(await sourceOverrides(from), base, baseEditing, channelWrites.get(sessionID));
		const values: { base: SettingsValues; effective: SettingsValues } = { base: { editing: baseEditing, settings: base }, effective: read.values };
		return { base, baseEditing, directory: from.directory, values, ...(read.warning ? { warning: read.warning } : {}), ...(read.mtimeMs !== undefined ? { overridesAt: read.mtimeMs } : {}) };
	};

	/** The session's messages; synced once when the TUI holds none yet. */
	const messages = async (sessionID: string): Promise<unknown[]> => {
		const list = ctx.data.session.message.list(sessionID);
		if (list.length > 0) return list;
		await ctx.data.session.message.sync(sessionID).catch(() => undefined);
		return ctx.data.session.message.list(sessionID);
	};

	const loadModel = async (sessionID: string): Promise<PanelModel> => {
		const from = await source(sessionID);
		const files = await readFiles(sessionID, from);
		const history = await messages(sessionID);
		const latest = latestUsage(history);
		const limits = modelLimits(history, ctx.data.location.model.list() ?? []);
		const current = await sessionSettings(sessionID, from, files);
		const budget = fallbackBudget(current.values.effective.settings, limits);
		// overrides.json written after the last request: its budget is in force from the next
		// request, so the panel shows it rather than the snapshot's.
		const preferSettings = overridesNewer(current.overridesAt, files.snapshot);
		const model = buildPanelModel(files, { ...(latest ? { latest } : {}), ...(budget ? { budget } : {}), ...(preferSettings ? { preferSettings } : {}) });
		model.enabled = current.values.effective.editing;
		if (current.values.effective.settings.mode === "notices-only") model.noticesOnly = true;
		model.settings = settingsView(current.values, model, {
			format: { ...(limits.context ? { modelWindow: limits.context } : {}), ...(limits.output ? { modelOutput: limits.output } : {}) },
			...(current.warning ? { warning: current.warning } : {}),
		});
		model.settings.rows.push(resetRow(model.settings.changed.length));
		return model;
	};

	/** Drops the session's settings changes, locally or through the server. */
	const resetSessionSettings = async (sessionID: string): Promise<void> => {
		const from = await source(sessionID, { write: true });
		if (from.kind === "local") {
			await resetSettings(from.directory);
			return;
		}
		await ask(sessionID, { op: "settings-reset" });
		channelWrites.set(sessionID, Date.now());
	};

	/**
	 * Validates and saves one setting; returns `Label: value`. Local files: written here
	 * (overrides.json, which the server reads before each request). Otherwise the server
	 * applies it over the channel.
	 */
	const applySetting = async (sessionID: string, name: string, value: string): Promise<string> => {
		const from = await source(sessionID, { write: true });
		if (from.kind !== "local") {
			const reply = await ask(sessionID, { op: "set", setting: name, value });
			channelWrites.set(sessionID, Date.now());
			return reply.text;
		}
		const files = await readFiles(sessionID, from);
		const current = await sessionSettings(sessionID, from, files);
		const result = await changeSetting({
			sessionDirectory: current.directory,
			base: current.base,
			baseEditing: current.baseEditing,
			projectDirectory: projectDirectory(),
		}, name, value);
		return result.text;
	};

	/** False when `/clm` is not this package's: `commands: false`. */
	const owned = (): boolean => settings().commands;

	const currentSessionID = (): string | undefined => {
		const route = ctx.ui.router.current();
		if (route.type === "session") return route.sessionID;
		if (route.type === "plugin" && route.name === PANEL_ROUTE) return active?.sessionID;
		return undefined;
	};

	const toast = (message: string, variant: "info" | "warning" = "info") => ctx.ui.toast.show({ variant, title: "CLM", message });

	const open = (page: Page) => {
		const sessionID = currentSessionID();
		if (!sessionID) {
			toast("Open a session first.", "warning");
			return;
		}
		const route = ctx.ui.router.current();
		if (active && !active.controller.disposed && active.sessionID === sessionID && route.type === "plugin" && route.name === PANEL_ROUTE) {
			active.controller.setPage(page);
			return;
		}
		ctx.ui.router.navigate({ type: "plugin", name: PANEL_ROUTE, data: { sessionID, page } });
	};

	const disposeRoute = ctx.ui.router.register({
		name: PANEL_ROUTE,
		render: ({ data }) => {
			const sessionID = typeof data?.sessionID === "string" ? data.sessionID : "";
			const page = typeof data?.page === "string" && PAGES.has(data.page as Page) ? (data.page as Page) : "overview";
			active?.controller.dispose();
			const controller = createPanel({
				...host,
				pushMode: (mode) => ctx.keymap.mode.push(mode),
				prompt: (options) => ctx.ui.dialog.prompt(options),
			}, {
				page,
				// The footer of this session takes the panel's model instead of reading the files again.
				load: () => loadModel(sessionID).then(
					(model) => {
						showFooter(sessionID, model);
						return model;
					},
					(error: unknown) => {
						showFooter(sessionID, undefined);
						return errorModel(sessionID, error);
					},
				),
				apply: async (setting, value) => {
					try {
						if (setting === RESET_ROW) {
							if (value === RESET_NOW) await resetSessionSettings(sessionID);
						} else {
							await applySetting(sessionID, setting, value);
						}
						refreshFooter(sessionID);
						return undefined;
					} catch (error) {
						return describe(error);
					}
				},
				onDispose: () => {
					if (active?.controller === controller) active = undefined;
				},
				onClose: () => {
					if (active?.controller === controller) active = undefined;
					ctx.ui.router.navigate(sessionID ? { type: "session", sessionID } : { type: "home" });
				},
			});
			active = { controller, sessionID };
			// A raw renderable is accepted by the host's Solid insert.
			return controller.renderable as never;
		},
	});

	/** After a change: refresh an open panel so it shows the new value. */
	const refreshPanel = (sessionID: string) => {
		if (active?.sessionID === sessionID) void active.controller.reload();
		refreshFooter(sessionID);
	};

	/** Every typed `/clm …` line, run here with no model turn (`/clm reset` goes to the server over the channel). */
	const handle = async (command: ClmCommand): Promise<void> => {
		if (command.kind === "open") {
			open(command.page);
			return;
		}
		if (command.kind === "usage") {
			toast(command.text, "warning");
			return;
		}
		const sessionID = currentSessionID();
		if (!sessionID) {
			toast("Open a session first.", "warning");
			return;
		}
		switch (command.kind) {
			case "path": {
				const from = await source(sessionID);
				toast(`${from.directory} (${SOURCE_LABEL[from.kind]})`);
				return;
			}
			case "status":
				toast(statusSummary(await loadModel(sessionID)));
				return;
			case "config-show": {
				const from = await source(sessionID);
				const current = await sessionSettings(sessionID, from, await readFiles(sessionID, from));
				toast(showSetting(command.setting, current.values.effective));
				return;
			}
			case "config-set":
				try {
					toast(`CLM ${await applySetting(sessionID, command.setting, command.value)}.`);
				} catch (error) {
					toast(describe(error), "warning");
				}
				refreshPanel(sessionID);
				return;
			case "config-reset":
				await resetSessionSettings(sessionID);
				toast("CLM settings reset to the defaults.");
				refreshPanel(sessionID);
				return;
			case "enable":
				// The same override as the server's `/clm on|off` and `/clm config editing`.
				await applySetting(sessionID, "editing", command.enabled ? "on" : "off");
				toast(`CLM ${command.enabled ? "on" : "off"} for this session`);
				refreshPanel(sessionID);
				return;
			case "server":
				// `/clm reset`: the server owns state.json; it drops the revision.
				if (await resetSession({ sessionID, ask, command: (input) => ctx.client.session.command(input), toast }) === "channel") toast("CLM revision dropped");
				refreshPanel(sessionID);
				return;
		}
	};

	/** Runs a typed `/clm` line; reports a failure as a toast. */
	const run = (input: string | undefined) => {
		const command = parseClmCommand(`/${STATUS_COMMAND} ${input ?? ""}`) ?? { kind: "open", page: "overview" };
		void handle(command).catch((error: unknown) => toast(`CLM: ${describe(error)}`, "warning"));
	};

	ctx.keymap.layer(() => ({
		enabled: owned,
		commands: [
			{
				id: OPEN_COMMAND,
				title: "CLM panel",
				description: "Context size, input, edits and settings of CLM",
				group: "CLM",
				palette: true,
				// The TUI's `/clm` takes the typed line before the server's `/clm` command.
				slash: { name: STATUS_COMMAND, arguments: true },
				run,
			},
			{
				id: TAB_COMMAND,
				title: "CLM: complete /clm",
				bind: "tab",
				// Tab on a `/clm …` line completes it inline; anywhere else the host's Tab runs.
				run: () => {
					const completion = interceptTab({ event: { name: "tab" }, consume: () => undefined }, {
						focused: () => ctx.renderer.currentFocusedRenderable as never,
						owned,
						show: (items) => toast(items.map((item) => `/clm ${item}`).join(" · ")),
					});
					if (!completion) return false;
				},
			},
		],
	}));

	ctx.keymap.layer(() => panelLayer((key: Key) => active?.controller.dispatch(key), () => active !== undefined && !active.controller.disposed));

	// ---- footer: `clm 12k / 32k · r2` in the prompt footer (pi's status line) -------------
	/**
	 * One footer per session, reused while it is alive: the host's slot calls the renderer
	 * again whenever its input changes, and returning the same renderable keeps it from piling
	 * up new ones. Leaving the session view destroys it; the next render makes a new one.
	 */
	const footers = new Map<string, ReturnType<typeof createFooter>>();
	const footerTimers = new Map<string, ReturnType<typeof setTimeout>>();
	/** The session's footer while it can still be drawn; the host destroys one it unmounts. */
	const liveFooter = (sessionID: string) => {
		const footer = footers.get(sessionID);
		if (footer?.renderable.isDestroyed) footers.delete(sessionID);
		return footer?.renderable.isDestroyed ? undefined : footer;
	};
	const showFooter = (sessionID: string, model: PanelModel | undefined) =>
		liveFooter(sessionID)?.set(model ? footerText(model) : undefined);
	const refreshFooter = (sessionID: string) => {
		if (!liveFooter(sessionID)) return;
		// An open panel for this session reloads its model and feeds the footer (above).
		if (active?.sessionID === sessionID) return;
		clearTimeout(footerTimers.get(sessionID));
		footerTimers.set(sessionID, setTimeout(() => {
			footerTimers.delete(sessionID);
			void loadModel(sessionID).then(
				(model) => showFooter(sessionID, model),
				() => showFooter(sessionID, undefined),
			);
		}, RELOAD_DEBOUNCE_MS));
	};
	const disposeSlot = ctx.ui.slot({
		append: "prompt.footer.status",
		render: (input) => {
			const sessionID = input.sessionID;
			if (typeof sessionID !== "string" || !settings().enabled) return null as never;
			let footer = liveFooter(sessionID);
			if (!footer) {
				footer = createFooter(host, `opencode-clm-footer-${sessionID}`);
				footers.set(sessionID, footer);
			}
			refreshFooter(sessionID);
			return footer.renderable as never;
		},
	});

	const scheduleReload = (sessionID: unknown) => {
		if (typeof sessionID === "string") refreshFooter(sessionID);
		if (!active || (typeof sessionID === "string" && sessionID !== active.sessionID)) return;
		clearTimeout(reloadTimer);
		reloadTimer = setTimeout(() => void active?.controller.reload(), RELOAD_DEBOUNCE_MS);
	};
	// Sizes change when a step ends; streaming updates in between are skipped.
	const offIdle = ctx.data.on("session.idle", (event) => scheduleReload(eventSession(event)));
	const offStep = ctx.data.on("session.step.ended", (event) => scheduleReload(eventSession(event)));

	return () => {
		clearTimeout(reloadTimer);
		for (const timer of footerTimers.values()) clearTimeout(timer);
		for (const footer of footers.values()) if (!footer.renderable.isDestroyed) footer.renderable.destroy();
		footers.clear();
		active?.controller.dispose();
		active = undefined;
		offIdle();
		offStep();
		disposeSlot();
		disposeRoute();
	};
}

/** A model that shows the read error on the overview instead of a broken panel. */
function errorModel(sessionID: string, error: unknown): PanelModel {
	return {
		sessionID,
		directory: "(unknown)",
		found: false,
		enabled: true,
		revision: 0,
		timeline: { points: [], markers: [], peakTokens: 0, turnStarts: [] },
		revisions: [],
		settings: { rows: [], summary: [], changed: [] },
		mirrorPath: "",
		warnings: [`Could not load the CLM files: ${describe(error)}`],
	};
}

/** Toast text for `/clm status` typed in the TUI. */
export function statusSummary(model: PanelModel): string {
	if (!model.found) return `No CLM data for this session (${model.directory}).`;
	const latest = model.timeline.points.at(-1);
	const parts = [
		`CLM ${model.enabled ? "on" : "off"}${model.enabled && model.noticesOnly ? " · mode notices-only" : ""} · revision ${model.revision}`,
		latest ? `last request ${latest.measured ? "" : "~"}${formatTokenCount(latest.tokens)}` : "no requests yet",
		model.budget !== undefined ? `budget ${formatTokenCount(model.budget)}` : undefined,
		model.budgetInfo?.overhead !== undefined ? `fixed overhead ~${formatTokenCount(model.budgetInfo.overhead)}` : undefined,
		model.lastOutcome ? `last: ${model.lastOutcome.kind}` : undefined,
	];
	return parts.filter(Boolean).join(" · ");
}
