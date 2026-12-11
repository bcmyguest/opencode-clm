// Server side of the TUI channel (src/channel.ts): locates, reads and lists a session's CLM
// files, and applies setting changes and `/clm reset`, all without a model turn. Reads stay
// inside the session directory. Written for this package.

import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { MAX_READ_BYTES, parseRequest, type ChannelReply, type ChannelRequest } from "./channel.ts";
import type { ClmHost } from "./host.ts";
import { checkSessionID, describe } from "./host.ts";
import { sessionDirectory } from "./session-files.ts";

export interface ChannelServerDeps {
	host: Pick<ClmHost, "opened" | "session" | "setSetting" | "clearSettings" | "dropRevision">;
	mirrorDir: string;
	/** The server's project directory (`locate`'s `root`). */
	directory: string;
	/** True when this server knows the session; a rejection counts as unknown. */
	exists(sessionID: string): Promise<boolean>;
}

function missing(error: unknown): undefined {
	if ((error as { code?: unknown })?.code === "ENOENT" || (error as { code?: unknown })?.code === "ENOTDIR") return undefined;
	throw error;
}

/**
 * `path` inside the session directory, else a refusal; undefined when it does not exist.
 * Checked lexically, then with symlinks resolved on both sides, so a link the model created
 * in the mirror directory cannot point a `read` elsewhere.
 */
export async function insideSession(directory: string, path: string): Promise<string | undefined> {
	const outside = (root: string, target: string) => {
		const rel = relative(root, target);
		return isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`);
	};
	const target = resolve(directory, path);
	if (outside(directory, target)) throw new Error(`${path} lies outside the session directory`);
	const realRoot = await realpath(directory).catch(missing);
	const realTarget = await realpath(target).catch(missing);
	if (realRoot === undefined || realTarget === undefined) return undefined;
	if (outside(realRoot, realTarget)) throw new Error(`${path} lies outside the session directory`);
	return realTarget;
}

/** The RPC handler: a reply for every input, `ok: false` with the reason on failure. */
export function channelHandler(deps: ChannelServerDeps): (input: unknown) => Promise<ChannelReply> {
	/** Session ids the server confirmed; a panel reload sends several requests per session. */
	const known = new Set<string>();
	const knownSession = async (sessionID: string) => {
		if (known.has(sessionID) || (await deps.host.opened(sessionID))) return true;
		const exists = await deps.exists(sessionID).catch(() => false);
		if (exists) known.add(sessionID);
		return exists;
	};

	const apply = async (request: ChannelRequest): Promise<ChannelReply> => {
		const sessionID = checkSessionID(request.session);
		if (!(await knownSession(sessionID))) throw new Error(`no session ${sessionID} on this server`);
		// A session that fell back from the configured mirrorDir lives elsewhere.
		const opened = await deps.host.opened(sessionID);
		const directory = opened?.store.directory ?? sessionDirectory(deps.mirrorDir, sessionID);
		switch (request.op) {
			case "locate":
				return { ok: true, text: "", directory, root: deps.directory };
			case "read": {
				const path = await insideSession(directory, request.path);
				if (path === undefined) return { ok: true, text: "" };
				const size = (await stat(path).catch(missing))?.size;
				if (size === undefined) return { ok: true, text: "" };
				if (size > MAX_READ_BYTES) return { ok: false, text: `${request.path} is ${size} bytes, more than the ${MAX_READ_BYTES} a channel reply carries` };
				const content = await readFile(path, "utf8").catch(missing);
				return { ok: true, text: "", ...(content !== undefined ? { content } : {}) };
			}
			case "list": {
				const path = await insideSession(directory, request.path);
				if (path === undefined) return { ok: true, text: "" };
				const names = await readdir(path).catch(missing);
				return { ok: true, text: "", ...(names !== undefined ? { names } : {}) };
			}
		}
		const clm = await deps.host.session(sessionID);
		await clm.refreshSettings();
		switch (request.op) {
			case "set":
				return { ok: true, text: await deps.host.setSetting(clm, request.setting, request.value) };
			case "settings-reset":
				await deps.host.clearSettings(clm);
				return { ok: true, text: "CLM settings reset to the defaults." };
			case "reset":
				await deps.host.dropRevision(clm);
				return { ok: true, text: "CLM revision dropped" };
		}
	};

	return async (input) => {
		const request = parseRequest(input);
		if (!request) return { ok: false, text: "malformed opencode-clm channel request" };
		try {
			return await apply(request);
		} catch (error) {
			return { ok: false, text: describe(error) };
		}
	};
}
