// opentui adapter for the `/clm` panel: one Text renderable holding the frame as
// StyledText, the key layer of its own input mode, and the effects of the pure reducer
// (close, reload, settings prompt/apply). Everything else is in src/panel/*. Written for this package.
//
// `@opentui/core` must stay a static ESM import: the host rewrites it to its own instance.

import { BoxRenderable, RGBA, StyledText, TextAttributes, TextRenderable } from "@opentui/core";
import type { CliRenderer, TextChunk } from "@opentui/core";
import type { Plugin } from "@opencode/plugin/tui";

import type { Page } from "../panel/command.ts";
import { reduce, withMessage, type Effect, type Key } from "../panel/keys.ts";
import type { Line, Tone } from "../panel/lines.ts";
import type { PanelModel } from "../panel/model.ts";
import { initialPanelState, renderPanel, type PanelSize, type PanelState } from "../panel/view.ts";

type Context = Plugin.Context;
type Theme = Context["theme"];
type KeymapLayer = ReturnType<Parameters<Context["keymap"]["layer"]>[0]>;

export const PANEL_MODE = "opencode-clm.panel";

/** Host key names (opentui keymap) → panel keys. */
export const KEY_BINDINGS: ReadonlyArray<readonly [string, Key]> = [
	["1", "1"], ["2", "2"], ["3", "3"], ["4", "4"],
	["tab", "tab"], ["shift+tab", "shift+tab"],
	["left", "left"], ["right", "right"], ["up", "up"], ["down", "down"],
	["pageup", "pageup"], ["pagedown", "pagedown"],
	["home", "home"], ["end", "end"], ["g", "g"], ["shift+g", "G"],
	["return", "enter"], ["space", "space"],
	["a", "a"], ["z", "z"], ["r", "r"], ["q", "q"], ["escape", "escape"], ["ctrl+c", "q"],
	["j", "j"], ["k", "k"], ["[", "["], ["]", "]"],
];

type ToneStyle = { color: (theme: Theme) => RGBA; attributes?: number };

const TONES: Record<Tone, ToneStyle> = {
	text: { color: (theme) => theme.text.base },
	muted: { color: (theme) => theme.text.muted },
	dim: { color: (theme) => theme.text.faint },
	accent: { color: (theme) => theme.text.action.primary.base },
	edit: { color: (theme) => theme.markdown.link },
	warning: { color: (theme) => theme.text.feedback.warning.base },
	error: { color: (theme) => theme.text.feedback.error.base },
	success: { color: (theme) => theme.text.feedback.success.base },
	diffAdd: { color: (theme) => theme.diff.text.added },
	diffDel: { color: (theme) => theme.diff.text.removed },
	diffAddEm: { color: (theme) => theme.diff.text.added, attributes: TextAttributes.BOLD },
	diffDelEm: { color: (theme) => theme.diff.text.removed, attributes: TextAttributes.BOLD },
	border: { color: (theme) => theme.border.base },
};

/** A theme colour, or none when the theme lacks it. */
function colour(style: ToneStyle, theme: Theme): RGBA | undefined {
	try {
		const value = style.color(theme);
		return value instanceof RGBA ? value : undefined;
	} catch {
		return undefined;
	}
}

/** Lines → one StyledText, tones resolved against the theme. */
export function toStyledText(lines: readonly Line[], theme: Theme): StyledText {
	const chunks: TextChunk[] = [];
	lines.forEach((line, index) => {
		if (index > 0) chunks.push({ __isChunk: true, text: "\n" });
		for (const part of line) {
			const style = TONES[part.tone ?? "text"];
			const fg = colour(style, theme);
			const attributes = (style.attributes ?? 0) | (part.bold ? TextAttributes.BOLD : 0);
			chunks.push({ __isChunk: true, text: part.text, ...(fg ? { fg } : {}), ...(attributes ? { attributes } : {}) });
		}
	});
	return new StyledText(chunks);
}

/** What the panel and the footer draw with: the renderer and the theme in force. */
export interface HostView {
	renderer: CliRenderer;
	theme(): Theme;
}

/** A one-line text renderable for a host slot (the footer), restyled on each `set`. */
export function createFooter(host: HostView, id: string): { renderable: TextRenderable; set(text: string | undefined): void } {
	const renderable = new TextRenderable(host.renderer, { id, content: "", wrapMode: "none" });
	return {
		renderable,
		set(text) {
			renderable.content = toStyledText(text ? [[{ text, tone: "muted" }]] : [[]], host.theme());
		},
	};
}

/**
 * The panel's key layer: every binding in PANEL_MODE, sent to `dispatch`. Registered once per
 * plugin (OpenCode 2 layers have no disposer); `enabled` follows the open panel.
 */
export function panelLayer(dispatch: (key: Key) => void, enabled: () => boolean): KeymapLayer {
	return {
		mode: PANEL_MODE,
		enabled,
		commands: KEY_BINDINGS.map(([bind, key], index) => ({
			id: `opencode-clm.panel.key${index}`,
			title: `CLM panel: ${key}`,
			group: "CLM panel",
			bind,
			run: () => dispatch(key),
		})),
	};
}

export interface PanelOptions {
	page: Page;
	/** Reads the session files and builds the model. Never rejects with a broken panel: errors become a model. */
	load: () => Promise<PanelModel>;
	/** Applies a setting; resolves to an error message, or undefined on success. */
	apply: (setting: string, value: string) => Promise<string | undefined>;
	/** Called once after the panel released its mode (q, Esc, ctrl+c). */
	onClose: () => void;
	/** Called once when the panel is disposed for any reason, including the host unmounting the route. */
	onDispose?: () => void;
}

export interface PanelController {
	readonly renderable: BoxRenderable;
	dispatch(key: Key): void;
	reload(): Promise<void>;
	setPage(page: Page): void;
	/** Current state and model, for tests. */
	snapshot(): { state: PanelState; model: PanelModel | undefined };
	readonly disposed: boolean;
	dispose(): void;
}

export interface PanelHost extends HostView {
	/** `ctx.keymap.mode.push`: the panel's mode until the returned function runs. */
	pushMode(mode: string): () => void;
	/** `ctx.ui.dialog.prompt`. */
	prompt(options: { title: string; placeholder?: string; value?: string }): Promise<string | undefined>;
}

export function createPanel(host: PanelHost, options: PanelOptions): PanelController {
	let state = initialPanelState(options.page);
	let model: PanelModel | undefined;
	let disposed = false;
	const box = new BoxRenderable(host.renderer, { id: "opencode-clm-panel", width: "100%", height: "100%", flexDirection: "column" });
	const text = new TextRenderable(host.renderer, { id: "opencode-clm-panel-text", content: "Loading CLM panel…", wrapMode: "none", width: "100%", height: "100%" });
	box.add(text);

	const size = (): PanelSize => ({
		width: Math.max(20, box.width || host.renderer.width),
		height: Math.max(10, box.height || host.renderer.height),
	});
	const render = () => {
		if (disposed || !model) return;
		text.content = toStyledText(renderPanel(model, state, size()), host.theme());
	};
	box.onSizeChange = render;
	// Leaving the route any other way (another navigate, a session event) removes or destroys
	// the box: release the key mode then, or the prompt's base-mode keys stay dead.
	const unmounted = () => controller.dispose();
	(box as unknown as { onRemove: () => void }).onRemove = unmounted;
	(box as unknown as { on?: (event: string, fn: () => void) => void }).on?.("destroyed", unmounted);

	const popMode = host.pushMode(PANEL_MODE);

	const perform = (effect: Effect | undefined) => {
		if (!effect) return;
		switch (effect.kind) {
			case "close":
				controller.dispose();
				options.onClose();
				return;
			case "reload":
				void controller.reload();
				return;
			case "apply":
				void applySetting(effect.setting, effect.value);
				return;
			case "prompt":
				void host
					.prompt({ title: `${effect.setting} · currently ${effect.current}`, ...(effect.placeholder ? { placeholder: effect.placeholder } : {}), value: effect.current })
					.then((value) => {
						if (value !== undefined && value.trim() !== "") void applySetting(effect.setting, value.trim());
					});
				return;
		}
	};

	const applySetting = async (setting: string, value: string) => {
		const error = await options.apply(setting, value).catch((cause: unknown) => (cause instanceof Error ? cause.message : String(cause)));
		await controller.reload();
		const row = model?.settings.rows.find((candidate) => candidate.key === setting);
		const shown = `${row?.label ?? setting}: ${row?.value ?? value}`;
		const message = error ? { text: error, warning: true } : { text: shown, warning: false };
		state = model ? withMessage(state, message, model, size()) : { ...state, message };
		render();
	};

	const controller: PanelController = {
		renderable: box,
		dispatch(key) {
			if (disposed) return;
			if (!model) {
				if (key === "q" || key === "escape") perform({ kind: "close" });
				return;
			}
			const result = reduce(state, key, model, size());
			state = result.state;
			render();
			perform(result.effect);
		},
		async reload() {
			const next = await options.load();
			if (disposed) return;
			model = next;
			render();
		},
		setPage(page) {
			state = { ...state, page, scroll: 0 };
			render();
		},
		snapshot: () => ({ state, model }),
		get disposed() {
			return disposed;
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			popMode();
			options.onDispose?.();
		},
	};
	void controller.reload();
	return controller;
}
