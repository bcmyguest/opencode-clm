// Component test for src/tui/panel.ts: a real opentui test renderer and a fake host api
// that records the key layer, mode and dialogs.

import { afterEach, describe, expect, test } from "bun:test";
import { RGBA } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import type { Key } from "../../src/panel/keys.ts";
import { createPanel, KEY_BINDINGS, PANEL_MODE, panelLayer, toStyledText, type PanelController, type PanelHost } from "../../src/tui/panel.ts";
import { richModel } from "../panel/model-fixture.ts";

let setup: TestRendererSetup | undefined;

afterEach(() => {
	setup?.renderer.destroy();
	setup = undefined;
});

const grey = RGBA.fromHex("#cccccc");
const amber = RGBA.fromHex("#ffaa00");
/** The parts of an OpenCode 2 ResolvedTheme the panel reads. */
const theme = {
	text: { base: grey, muted: grey, faint: grey, action: { primary: { base: grey } }, feedback: { warning: { base: amber }, error: { base: grey }, success: { base: grey } } },
	markdown: { link: grey },
	diff: { text: { added: grey, removed: grey } },
	border: { base: grey },
};

function fakeApi(renderer: TestRendererSetup["renderer"]) {
	const calls = { modes: [] as string[], popped: 0, dialogs: 0 };
	let panel: PanelController | undefined;
	const layer = panelLayer((key) => panel?.dispatch(key), () => panel !== undefined && !panel.disposed);
	const api: PanelHost = {
		renderer,
		theme: () => theme as never,
		pushMode: (mode: string) => {
			calls.modes.push(mode);
			return () => {
				calls.popped++;
			};
		},
		prompt: async () => {
			calls.dialogs++;
			return undefined;
		},
	};
	return { api, calls, layer, attach: (controller: PanelController) => (panel = controller) };
}

/** Presses a host key through the panel's key layer, as the host dispatches a binding. */
function press(h: ReturnType<typeof fakeApi>, hostKey: string) {
	const command = h.layer.commands!.find((item) => item.bind === hostKey);
	if (!command) throw new Error(`no binding for ${hostKey}`);
	const enabled = typeof h.layer.enabled === "function" ? h.layer.enabled() : h.layer.enabled ?? true;
	if (enabled) void command.run();
}

describe("tui panel", () => {
	test("renders the overview, switches pages through the key layer, closes cleanly", async () => {
		setup = await createTestRenderer({ width: 100, height: 30 });
		const h = fakeApi(setup.renderer);
		const { api, calls } = h;
		let closed = 0;
		const panel = h.attach(createPanel(api, {
			page: "overview",
			load: async () => richModel(),
			apply: async () => "not yet",
			onClose: () => closed++,
		}));
		setup.renderer.root.add(panel.renderable);
		await panel.reload();
		await setup.renderOnce();
		await setup.renderOnce();
		let frame = setup.captureCharFrame();
		expect(frame).toContain("Live Context Viewer · r2");
		expect(frame).toContain("[1:overview]");
		expect(frame).toContain("Context size · 4 requests");
		expect(frame).toContain("fixed overhead ~9.0k");
		expect(calls.modes).toEqual([PANEL_MODE]);
		expect(h.layer.mode).toBe(PANEL_MODE);

		press(h, "left");
		press(h, "left");
		press(h, "left");
		await setup.renderOnce();
		expect(setup.captureCharFrame()).toContain("▼");

		press(h, "4");
		await setup.renderOnce();
		frame = setup.captureCharFrame();
		expect(frame).toContain("[4:settings]");
		expect(frame).toMatch(/› CLM editing +on/);

		press(h, "down");
		press(h, "return");
		expect(calls.dialogs).toBe(1); // budget has no choices: text prompt

		press(h, "up");
		press(h, "return"); // editing: apply → stub error message
		await Bun.sleep(10);
		await setup.renderOnce();
		expect(setup.captureCharFrame()).toContain("⚠ not yet");

		press(h, "3");
		press(h, "down");
		press(h, "return");
		await setup.renderOnce();
		expect(setup.captureCharFrame()).toMatch(/2 old answer +~ 2 new answer/);

		press(h, "q");
		expect(closed).toBe(1);
		expect(calls.popped).toBe(1);
		// The layer switches off with the panel: keys no longer reach it.
		press(h, "q");
		expect([closed, calls.popped]).toEqual([1, 1]);
	});

	test("ctrl+c closes; removing the panel from the screen releases its key mode", async () => {
		setup = await createTestRenderer({ width: 100, height: 30 });
		const h = fakeApi(setup.renderer);
		const { api, calls } = h;
		let closed = 0;
		let disposed = 0;
		const panel = h.attach(createPanel(api, { page: "overview", load: async () => richModel(), apply: async () => undefined, onClose: () => closed++, onDispose: () => disposed++ }));
		setup.renderer.root.add(panel.renderable);
		await panel.reload();
		press(h, "ctrl+c");
		expect([closed, calls.popped, panel.disposed, disposed]).toEqual([1, 1, true, 1]);

		const second = fakeApi(setup.renderer);
		const other = second.attach(createPanel(second.api, { page: "overview", load: async () => richModel(), apply: async () => undefined, onClose: () => closed++, onDispose: () => disposed++ }));
		setup.renderer.root.add(other.renderable);
		await other.reload();
		// The host unmounts the route without q/Esc (another navigate): no close, but the mode goes.
		setup.renderer.root.remove(other.renderable);
		expect([closed, second.calls.popped, other.disposed, disposed]).toEqual([1, 1, true, 2]);
	});

	test("settings apply: Enter cycles the value through apply, reloads, and confirms the value in force", async () => {
		setup = await createTestRenderer({ width: 100, height: 30 });
		const h = fakeApi(setup.renderer);
		const { api } = h;
		const applied: Array<[string, string]> = [];
		let editing = "on";
		const panel = h.attach(createPanel(api, {
			page: "settings",
			load: async () => {
				const model = richModel();
				model.settings = { ...model.settings, rows: model.settings.rows.map((row) => (row.key === "editing" ? { ...row, value: editing, changed: editing === "off" } : row)) };
				return model;
			},
			apply: async (setting, value) => {
				applied.push([setting, value]);
				editing = value;
				return undefined;
			},
			onClose: () => undefined,
		}));
		setup.renderer.root.add(panel.renderable);
		await panel.reload();
		press(h, "return");
		await Bun.sleep(10);
		await setup.renderOnce();
		expect(applied).toEqual([["editing", "off"]]);
		const frame = setup.captureCharFrame();
		expect(frame).toContain("✓ CLM editing: off");
		expect(frame).toMatch(/› CLM editing • +off/);
	});

	test("every panel key has a host binding", () => {
		const keys = new Set<Key>(KEY_BINDINGS.map(([, key]) => key));
		for (const key of ["1", "2", "3", "4", "tab", "shift+tab", "left", "right", "up", "down", "pageup", "pagedown", "home", "end", "g", "G", "enter", "space", "a", "z", "r", "q", "escape"] as Key[]) {
			expect(keys.has(key)).toBe(true);
		}
	});

	test("tones map to theme colours and attributes", () => {
		const styled = toStyledText([[{ text: "a", tone: "warning", bold: true }, { text: "b" }], [{ text: "c", tone: "dim" }]], theme as never);
		expect(styled.chunks.map((chunk) => chunk.text)).toEqual(["a", "b", "\n", "c"]);
		expect(styled.chunks[0]!.attributes).toBeGreaterThan(0);
		expect(styled.chunks[0]!.fg).toBeInstanceOf(RGBA);
	});
});
