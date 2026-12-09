// The TUI's session-data source (src/tui/remote.ts): local disk first, else the server
// plugin over the channel, through a fake `ask` that answers as src/channel-server.ts does
// (missing file → no content; missing directory → no names).
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { readSessionDirectory } from "../../src/session-files.ts";
import { channelReader, insideRoot, outsideMessage, resolveSource, sourceOverrides, type ChannelAsk } from "../../src/tui/remote.ts";
import { tempDir } from "../fixtures.ts";

const ROOT = "/srv/project";
const DIR = `${ROOT}/.opencode/clm/clm-ses_remote`;

/** The server plugin over a file tree keyed by path relative to the session directory. */
function fakeAsk(tree: Record<string, string>): ChannelAsk & { calls: string[] } {
	const calls: string[] = [];
	const ask = async (operation: Parameters<ChannelAsk>[0]) => {
		calls.push(`${operation.op} ${operation.path}`);
		if (operation.op === "read") return tree[operation.path] !== undefined ? { content: tree[operation.path] } : {};
		const prefix = operation.path === "" ? "" : `${operation.path}/`;
		const names = [...new Set(Object.keys(tree).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length).split("/")[0]!))];
		return names.length > 0 ? { names } : {};
	};
	return Object.assign(ask, { calls });
}

const rel = DIR.slice(ROOT.length + 1);
const revision = { version: 1, revision: 1, sourceRevision: 0, at: "2026-10-01T00:00:00.000Z", beforeTokens: 10, afterTokens: 5, rows: [] };
const TREE = {
	[`${rel}/events.jsonl`]: `${JSON.stringify({ at: "2026-10-01T00:00:00.000Z", event: "request", request: 1 })}\n${JSON.stringify({ at: "2026-10-01T00:00:01.000Z", event: "accepted", revision: 1 })}\n`,
	[`${rel}/state.json`]: `${JSON.stringify({ version: 1, enabled: true, revision: 1 })}\n`,
	[`${rel}/snapshot.json`]: JSON.stringify({ at: "2026-10-01T00:00:01.000Z", revision: 1 }),
	[`${rel}/overrides.json`]: JSON.stringify({ version: 1, overrides: { budget: 20_000 } }),
	[`${rel}/revisions/r1.json`]: JSON.stringify(revision),
	[`${rel}/revisions/r2.md`]: "# r2\n",
};

/** TREE as the channel sees it: relative to the session directory. */
const SESSION_TREE: Record<string, string> = Object.fromEntries(Object.entries(TREE).map(([key, value]) => [key.slice(rel.length + 1), value]));

describe("channel reader", () => {
	test("reads a session directory over the channel", async () => {
		const files = await readSessionDirectory(DIR, "ses_remote", channelReader(fakeAsk(SESSION_TREE), DIR));
		expect(files.found).toBe(true);
		expect(files.events.map((event) => event.event)).toEqual(["request", "accepted"]);
		expect(files.skippedEventLines).toBe(0);
		expect(files.state).toEqual({ version: 1, enabled: true, revision: 1 });
		expect(files.revisions.get(1)).toEqual(revision);
		expect(files.revisionTexts.get(2)).toBe("# r2\n");
		expect(files.mirrorPath).toBe(`${DIR}/LIVE_CONTEXT.md`);
		expect(files.warnings).toEqual([]);
	});

	test("a missing directory is not found, without warnings", async () => {
		const files = await readSessionDirectory(`${ROOT}/.opencode/clm/clm-ses_none`, "ses_none", channelReader(fakeAsk({}), `${ROOT}/.opencode/clm/clm-ses_none`));
		expect([files.found, files.warnings]).toEqual([false, []]);
	});

	test("revision files are read once", async () => {
		const ask = fakeAsk({ ...SESSION_TREE, "revisions/r1.json": JSON.stringify({ ...revision, beforeTokens: 11 }) });
		const reader = { ...channelReader(ask, DIR), name: "channel:cache-test" };
		await readSessionDirectory(DIR, "ses_remote", reader);
		await readSessionDirectory(DIR, "ses_remote", reader);
		expect(ask.calls.filter((call) => call.endsWith("r1.json"))).toHaveLength(1);
	});

	test("a refused read becomes a warning", async () => {
		const ask = fakeAsk(SESSION_TREE);
		const refusing: ChannelAsk = async (operation) => {
			if (operation.op === "read") throw new Error("boom");
			return ask(operation);
		};
		const files = await readSessionDirectory(DIR, "ses_remote", channelReader(refusing, DIR));
		expect(files.found).toBe(true);
		expect(files.warnings.join("\n")).toContain("boom");
	});

	test("overrides.json over the channel", async () => {
		const located = async () => ({ directory: DIR, root: ROOT });
		const source = await resolveSource({ ownDirectory: DIR, serverRoot: ROOT, ask: fakeAsk(SESSION_TREE), locate: located, isLocalDirectory: async () => false });
		expect(await sourceOverrides(source)).toEqual({ overrides: { budget: 20_000 } });
		const bad = await resolveSource({ ownDirectory: DIR, serverRoot: ROOT, ask: fakeAsk({ ...SESSION_TREE, "overrides.json": "{" }), locate: located, isLocalDirectory: async () => false });
		expect((await sourceOverrides(bad)).warning).toContain("not valid JSON");
	});
});

describe("source resolution", () => {
	test("local disk first", async () => {
		const own = tempDir("clm-remote-");
		let located = 0;
		const source = await resolveSource({ ownDirectory: own, serverRoot: ROOT, locate: async () => { located++; return undefined; } });
		expect([source.kind, source.directory, located]).toEqual(["local", own, 0]);
		mkdirSync(join(own, "revisions"));
		writeFileSync(join(own, "overrides.json"), JSON.stringify({ version: 1, overrides: { guard: "off" } }));
		expect(await sourceOverrides(source)).toEqual({ overrides: { guard: "off" } });
	});

	test("absent locally: the server's location, read over the channel", async () => {
		const asked: string[] = [];
		const ask = fakeAsk(SESSION_TREE);
		const outside = "/var/clm/clm-ses_remote";
		const source = await resolveSource({
			ownDirectory: "/tui/elsewhere/clm-ses_remote",
			serverRoot: ROOT,
			locate: async () => ({ directory: outside, root: ROOT }),
			ask: async (operation) => (asked.push(`${operation.op} ${operation.path}`), ask(operation)),
			isLocalDirectory: async () => false,
		});
		expect([source.kind, source.directory]).toEqual(["channel", outside]);
		if (source.kind !== "channel") throw new Error("expected channel");
		const files = await readSessionDirectory(source.directory, "ses_remote", source.reader);
		expect([files.found, files.events.length, files.revisions.size, files.revisionTexts.get(2), files.warnings]).toEqual([true, 2, 1, "# r2\n", []]);
		expect(await sourceOverrides(source)).toEqual({ overrides: { budget: 20_000 } });
		expect(asked).toContain("list ");
		expect(asked).toContain("read revisions/r1.json");
		await expect(channelReader(ask, outside).readText("/etc/passwd")).rejects.toThrow("outside the session directory");
	});

	test("no answer from the server: unreadable, with a message", async () => {
		const source = await resolveSource({ ownDirectory: DIR, serverRoot: ROOT, ask: fakeAsk(SESSION_TREE), locate: async () => { throw new Error("timeout"); }, isLocalDirectory: async () => false });
		expect(source).toEqual({ kind: "outside", directory: DIR, root: ROOT });
		const message = outsideMessage({ directory: DIR, root: ROOT });
		expect(message).toContain(DIR);
		expect(message).toContain("did not answer");
		expect(await sourceOverrides(source)).toEqual({ overrides: {} });
	});

	test("insideRoot", () => {
		expect(insideRoot(ROOT, DIR)).toBe(rel);
		expect(insideRoot(ROOT, ROOT)).toBe(".");
		expect(insideRoot(ROOT, "/srv/project-other/x")).toBeUndefined();
		expect(insideRoot(ROOT, "/srv")).toBeUndefined();
		expect(insideRoot(ROOT, `${ROOT}/..x/y`)).toBe("..x/y");
	});

	test("same disk, session not started: local at once, locate in the background", async () => {
		const local = new Set(["/srv/project", "/srv/project/.opencode/clm"]);
		let asked = 0;
		let relocated = 0;
		const deps = {
			ownDirectory: DIR,
			serverRoot: ROOT,
			ask: fakeAsk(SESSION_TREE),
			locate: async () => { asked++; return { directory: DIR, root: ROOT }; },
			relocate: () => { relocated++; },
			isLocalDirectory: async (path: string) => local.has(path),
		};
		expect((await resolveSource(deps)).kind).toBe("local");
		expect([asked, relocated]).toEqual([0, 1]);
		// With a cached answer, that answer decides.
		const elsewhere = await resolveSource({ ...deps, located: () => ({ directory: DIR, root: ROOT }) });
		expect(elsewhere.kind).toBe("channel");
		// Another host (the server directory is not here): ask and wait, as before.
		local.delete("/srv/project");
		expect((await resolveSource(deps)).kind).toBe("channel");
		expect(asked).toBe(2);
	});
});

describe("revision cache over a constant stamp", () => {
	test("a restarted revision count drops the cached rN files", async () => {
		const tree: Record<string, string> = { ...SESSION_TREE, "state.json": JSON.stringify({ version: 1, enabled: true, revision: 5 }) };
		const reader = { ...channelReader(fakeAsk(tree), DIR), name: "channel:restart-test" };
		expect((await readSessionDirectory(DIR, "ses_remote", reader)).revisions.get(1)).toEqual(revision);
		// state.json was corrupt: the session started over, and its new r1 replaced the old one.
		tree["state.json"] = JSON.stringify({ version: 1, enabled: true, revision: 1 });
		tree["revisions/r1.json"] = JSON.stringify({ ...revision, beforeTokens: 99 });
		expect((await readSessionDirectory(DIR, "ses_remote", reader)).revisions.get(1)).toMatchObject({ beforeTokens: 99 });
		// Same revision again: served from the cache.
		tree["revisions/r1.json"] = JSON.stringify({ ...revision, beforeTokens: 7 });
		expect((await readSessionDirectory(DIR, "ses_remote", reader)).revisions.get(1)).toMatchObject({ beforeTokens: 99 });
	});

	test("write mode skips the same-disk guess and goes where the server keeps the files", async () => {
		const local = new Set(["/srv/project", "/srv/project/.opencode/clm"]);
		const own = `${ROOT}/.opencode/clm/clm-ses_remote_tui`;
		let relocated = 0;
		const deps = (answer: { directory: string; root: string } | undefined) => ({
			ownDirectory: own,
			serverRoot: ROOT,
			ask: fakeAsk(SESSION_TREE),
			locate: async () => answer,
			relocate: () => { relocated++; },
			isLocalDirectory: async (path: string) => local.has(path),
		});
		// Reads still take the shortcut.
		expect((await resolveSource(deps({ directory: DIR, root: ROOT }))).kind).toBe("local");
		expect(relocated).toBe(1);
		// A write asks and follows the server's answer.
		const write = await resolveSource(deps({ directory: DIR, root: ROOT }), { write: true });
		expect([write.kind, write.directory]).toEqual(["channel", DIR]);
		expect(relocated).toBe(1);
		// The server names this TUI's own directory, or does not answer on its own disk: local.
		expect((await resolveSource(deps({ directory: own, root: ROOT }), { write: true })).kind).toBe("local");
		expect((await resolveSource(deps(undefined), { write: true })).kind).toBe("local");
		// No answer and not the server's disk: unreadable.
		local.delete("/srv/project");
		expect((await resolveSource(deps(undefined), { write: true })).kind).toBe("outside");
	});
});
