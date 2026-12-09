// Where the TUI reads a session's CLM files from. Local disk first (the TUI and the server
// share a file system); otherwise the server plugin's copy over the channel (src/channel.ts),
// which reads inside the session directory only. Written for this package.

import { dirname, isAbsolute, join, relative, sep } from "node:path";

import { OVERRIDES_FILE, parseOverridesText, readOverrides, type OverridesRead } from "../overrides.ts";
import { localReader, type SessionReader } from "../session-files.ts";

export type SessionSource =
	| { kind: "local"; directory: string; reader: SessionReader }
	/** On the server's disk only: the server plugin reads it and answers over the channel. */
	| { kind: "channel"; directory: string; root: string; reader: SessionReader }
	/** Not on this disk and no server plugin answering: unreadable from here. */
	| { kind: "outside"; directory: string; root: string };

/** `path` relative to `root`, or undefined when it lies outside. */
export function insideRoot(root: string, path: string): string | undefined {
	const rel = relative(root, path);
	if (rel === "") return ".";
	if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return undefined;
	return rel;
}

/** Asks the server plugin (src/channel.ts) for one operation on this session; throws on refusal. */
export type ChannelAsk = (operation: { op: "read"; path: string } | { op: "list"; path: string }) => Promise<{ content?: string; names?: string[] }>;

/**
 * A reader that asks the server plugin over the channel: for a session directory not on this
 * TUI's disk. Paths go relative to the session directory; the server refuses anything outside it.
 */
export function channelReader(ask: ChannelAsk, directory: string): SessionReader {
	const rel = (path: string): string => {
		const inside = insideRoot(directory, path);
		if (inside === undefined) throw new Error(`${path} lies outside the session directory ${directory}`);
		return inside === "." ? "" : inside;
	};
	const list = async (path: string) => (await ask({ op: "list", path: rel(path) })).names;
	return {
		name: `channel:${directory}`,
		async isDirectory(path) {
			return (await list(path)) !== undefined;
		},
		async readText(path) {
			return (await ask({ op: "read", path: rel(path) })).content;
		},
		async list(path) {
			return (await list(path)) ?? [];
		},
		async stamp() {
			return "channel";
		},
	};
}

export interface SourceDeps {
	/** The session directory as this TUI resolves it (its own settings and environment). */
	ownDirectory: string;
	/** The server's project directory (`ctx.location.directory`). */
	serverRoot: string;
	/** The server's answer to `locate`, if it gave one. */
	locate(): Promise<{ directory: string; root: string } | undefined>;
	/**
	 * A fresh cached `locate` answer, without asking. With `relocate`, a TUI that shares the
	 * server's disk skips the wait: see `resolveSource`.
	 */
	located?(): { directory: string; root: string } | undefined;
	/** Starts a `locate` in the background (its answer serves the next resolve). */
	relocate?(): void;
	/** The server plugin, for a located directory not on this disk. */
	ask?: ChannelAsk;
	/** Local check; defaults to the disk. */
	isLocalDirectory?(path: string): Promise<boolean>;
}

/**
 * Local when this TUI's own session directory exists on its disk. Otherwise the server says
 * where the directory is (`locate`) and reads it over the channel; without an answer the
 * files cannot be read from here.
 */
export async function resolveSource(deps: SourceDeps, options: { write?: boolean } = {}): Promise<SessionSource> {
	const isLocal = deps.isLocalDirectory ?? ((path: string) => localReader.isDirectory(path).catch(() => false));
	if (await isLocal(deps.ownDirectory)) return { kind: "local", directory: deps.ownDirectory, reader: localReader };
	const sameDisk = async () => (await isLocal(dirname(deps.ownDirectory))) && (await isLocal(deps.serverRoot));
	// A write creates the directory it writes to, and the server must read it: no guessing.
	// Locally only when the server names this TUI's own directory, or does not answer (CLM
	// disabled there) on the server's own disk; otherwise wherever the server keeps the files.
	if (options.write) {
		const answer = await deps.locate().catch(() => undefined);
		if ((answer === undefined || answer.directory === deps.ownDirectory) && (await sameDisk())) {
			return { kind: "local", directory: deps.ownDirectory, reader: localReader };
		}
		return placed(deps, answer);
	}
	// Same disk as the server (its directory and this TUI's mirror parent both exist here), and
	// no answer cached yet: most likely a session before its first request, or a server with
	// CLM disabled. Read the (empty) local directory now instead of waiting for `locate`,
	// which runs in the background and corrects the source on the next load if the server
	// keeps the files elsewhere.
	if (deps.relocate && !deps.located?.() && (await sameDisk())) {
		deps.relocate();
		return { kind: "local", directory: deps.ownDirectory, reader: localReader };
	}
	return placed(deps, await deps.locate().catch(() => undefined));
}

/** The source for the server's answer to `locate` (or this TUI's own path without one). */
function placed(deps: SourceDeps, located: { directory: string; root: string } | undefined): SessionSource {
	const directory = located?.directory ?? deps.ownDirectory;
	const root = located?.root ?? deps.serverRoot;
	if (located && deps.ask) return { kind: "channel", directory, root, reader: channelReader(deps.ask, directory) };
	return { kind: "outside", directory, root };
}

/** overrides.json of a source. */
export async function sourceOverrides(source: SessionSource): Promise<OverridesRead> {
	if (source.kind === "local") return readOverrides(source.directory);
	if (source.kind === "outside") return { overrides: {} };
	const path = join(source.directory, OVERRIDES_FILE);
	let text: string | undefined;
	try {
		text = await source.reader.readText(path);
	} catch (error) {
		return { overrides: {}, warning: `could not read ${path}: ${error instanceof Error ? error.message : String(error)}` };
	}
	return text === undefined ? { overrides: {} } : parseOverridesText(text, path);
}

/** Panel text for a session directory the attached TUI cannot read. */
export function outsideMessage(source: { directory: string; root: string }): string {
	return `The CLM files of this session would be at ${source.directory}, which is not on this TUI's disk, ` +
		`and the opencode-clm server plugin of ${source.root} did not answer to read them. ` +
		"Check that the server loads opencode-clm at this version with CLM enabled.";
}
