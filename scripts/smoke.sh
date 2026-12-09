#!/usr/bin/env bash
# Local verification harness for opencode-clm on OpenCode 2. Runs offline; prompts no model.
#
#   1. npm pack --dry-run: the tarball holds exactly the shipped files, and zod is the only
#      runtime dependency.
#   2. opencode loads the plugin from file:// and the plugin registers /clm, /clm-compact and
#      the clm-context skill. Proof comes from `opencode serve` and its HTTP API
#      (GET /api/plugin, /api/command, /api/skill), which list what the server loaded.
#   3. zod (the one runtime dependency) resolution: from the repo's node_modules, from a bare
#      extracted tarball (expected to fail to load), from an offline `npm install` of the
#      tarball, and from opencode's own install of `opencode-clm@file:<tarball>`.
#
# Every opencode call runs with temp HOME and XDG_* dirs, so ~/.config/opencode and
# ~/.local/share/opencode stay untouched. npm runs offline against ~/.npm.
# Exit status is non-zero on any failure. --strict turns SKIP into FAIL.
set -euo pipefail

STRICT=0
[[ ${1:-} == --strict ]] && STRICT=1

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
NPM_CACHE=${npm_config_cache:-$HOME/.npm}
TMP=$(mktemp -d -t opencode-clm-smoke.XXXXXX)
trap 'rm -rf "$TMP"' EXIT
export npm_config_logs_dir=$TMP/npm-logs

FAILURES=0
PASSES=0
pass() { printf '  PASS %s\n' "$*"; PASSES=$((PASSES + 1)); }
fail() { printf '  FAIL %s\n' "$*"; FAILURES=$((FAILURES + 1)); }
EXPECTED_PASSES=20
# $1 = number of PASS checks the skipped step would have produced.
skip() {
	local n=$1; shift
	if ((STRICT)); then fail "(strict) $*"; else printf '  SKIP %s\n' "$*"; EXPECTED_PASSES=$((EXPECTED_PASSES - n)); fi
}

# The probe serve_plugin runs: start `opencode serve`, wait until the plugin is listed in a
# settled state (active or failed), save the three listings, stop the server.
cat > "$TMP/serve.mjs" << 'EOF'
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";

const [root, match] = process.argv.slice(2);
const port = await new Promise((resolve) => {
	const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});
const child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs", "--log-level", "debug"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
let logs = "";
child.stdout.on("data", (chunk) => { logs += chunk; });
child.stderr.on("data", (chunk) => { logs += chunk; });
const stop = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} writeFileSync(`${root}/logs.txt`, logs); };
const auth = { authorization: `Basic ${Buffer.from("opencode:smoke").toString("base64")}` };
const get = async (path) => {
	const response = await fetch(`http://127.0.0.1:${port}${path}?location%5Bdirectory%5D=${encodeURIComponent(`${root}/proj`)}`, { headers: auth });
	if (!response.ok) throw new Error(`GET ${path}: ${response.status}`);
	return (await response.json()).data;
};
const ours = (plugin) => plugin.source?.path === match || plugin.source?.target === match;
try {
	const deadline = Date.now() + 90_000;
	let plugin;
	for (;;) {
		if (Date.now() > deadline) throw new Error(`no settled plugin entry for ${match} within 90 s`);
		if (/listening on/i.test(logs)) {
			plugin = (await get("/api/plugin")).find(ours);
			if (plugin && ["active", "failed"].includes(plugin.state?.status)) break;
		}
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	writeFileSync(`${root}/plugin.json`, JSON.stringify(plugin));
	writeFileSync(`${root}/commands.json`, JSON.stringify(await get("/api/command")));
	writeFileSync(`${root}/skills.json`, JSON.stringify(await get("/api/skill")));
	stop();
} catch (error) {
	stop();
	console.error(String(error));
	process.exit(1);
}
EOF

# Writes a project under $1 whose opencode.json loads plugin $2, runs the serve probe in a
# sandbox rooted at $1. $3 names the plugin's source as the server reports it (a local path,
# or the package spec). Leaves $1/plugin.json, commands.json, skills.json and logs.txt.
serve_plugin() {
	local root=$1 spec=$2 match=$3 rc=0
	mkdir -p "$root"/{home,cfg,data,state,cache,proj}
	printf '{"$schema":"https://opencode.ai/config.json","plugins":[{"package":"%s"}]}\n' "$spec" > "$root/proj/opencode.json"
	(cd "$root/proj" && env -u OPENCODE_CONFIG -u OPENCODE_CONFIG_CONTENT -u OPENCODE_CONFIG_DIR \
		HOME="$root/home" XDG_CONFIG_HOME="$root/cfg" XDG_DATA_HOME="$root/data" \
		XDG_STATE_HOME="$root/state" XDG_CACHE_HOME="$root/cache" \
		npm_config_cache="$NPM_CACHE" npm_config_offline=true \
		OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_CLAUDE_CODE=1 \
		OPENCODE_SERVER_PASSWORD=smoke \
		timeout 120 node "$TMP/serve.mjs" "$root" "$match" > "$root/serve.txt" 2>&1) || rc=$?
	((rc == 0)) || { fail "opencode serve probe exited $rc:"; tail -5 "$root/serve.txt"; }
}

# Prints one "ok"/"missing" line per registration and the plugin state; $2 = skill dir.
registrations() {
	node -e '
		const fs = require("fs");
		const [root, skills] = process.argv.slice(1);
		const read = (name) => JSON.parse(fs.readFileSync(`${root}/${name}`, "utf8"));
		const plugin = read("plugin.json");
		const commands = read("commands.json").map((c) => c.name);
		const skill = read("skills.json").find((s) => s.name === "clm-context");
		console.log(plugin?.state?.status === "active" ? `ok plugin ${plugin.id} active` : `missing active plugin (state ${JSON.stringify(plugin?.state)})`);
		console.log(commands.includes("clm") ? "ok /clm" : "missing /clm");
		console.log(commands.includes("clm-compact") ? "ok /clm-compact" : "missing /clm-compact");
		console.log(skill?.path === `${skills}/SKILL.md` ? `ok skill clm-context at ${skill.path}` : `missing skill clm-context at ${skills}/SKILL.md (found ${skill?.path})`);
	' "$1" "$2"
}

# Asserts the four registrations and clean logs (5 PASS lines).
check_loaded() {
	local root=$1 skills=$2 out line
	[[ -s $root/plugin.json ]] || { fail "no plugin listing in $root"; return; }
	out=$(registrations "$root" "$skills") || { fail "unparsable listings in $root"; return; }
	while IFS= read -r line; do
		case $line in ok*) pass "${line#ok }" ;; *) fail "$line" ;; esac
	done <<< "$out"
	if grep -q 'level=ERROR' "$root/logs.txt"; then
		fail "ERROR lines in opencode logs:"; grep 'level=ERROR' "$root/logs.txt" | head -5 | cut -c1-300
	else
		pass "no ERROR lines in logs"
	fi
}

# Asserts the plugin is listed as failed for want of zod and registered nothing (1 PASS line).
check_absent() {
	local root=$1 state
	[[ -s $root/plugin.json ]] || { fail "no plugin listing in $root"; return; }
	state=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))?.state?.status' "$root/plugin.json")
	if [[ $state == failed ]] && grep -q "Cannot find package 'zod'" "$root/logs.txt" &&
		! grep -q '"clm"' "$root/commands.json" && ! grep -q '"clm-context"' "$root/skills.json"; then
		pass "plugin listed as failed (zod missing), nothing registered, as expected"
	else
		fail "plugin state $state without zod installed; expected failed, with no /clm and no clm-context"
	fi
}

echo "== 1. npm pack --dry-run"
PACK_JSON=$TMP/pack.json
(cd "$REPO" && npm pack --dry-run --json --offline) > "$PACK_JSON" 2> "$TMP/pack.err" ||
	{ fail "npm pack --dry-run:"; cat "$TMP/pack.err"; exit 1; }
if node -e '
	const fs = require("fs");
	const [p] = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
	const manifest = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
	const files = p.files.map((f) => f.path).sort();
	const required = ["index.ts", "tui.ts", ".agents/skills/clm-context/SKILL.md", "steering/house-brief.md", "LICENSE", "NOTICE", "README.md", "CHANGELOG.md", "package.json"];
	const isSrc = (f) => /^src\/((panel|tui)\/)?[^/]+\.ts$/.test(f) && !/\.test\.ts$/.test(f);
	const bad = required.filter((f) => !files.includes(f)).map((f) => `missing ${f}`);
	for (const dir of ["src/", "src/panel/", "src/tui/"]) if (!files.some((f) => isSrc(f) && f.startsWith(dir) && !f.slice(dir.length).includes("/"))) bad.push(`missing ${dir}*.ts`);
	for (const f of files) if (!required.includes(f) && !isSrc(f)) bad.push(`unexpected file shipped: ${f}`);
	const deps = Object.keys(manifest.dependencies ?? {});
	if (deps.join() !== "zod") bad.push(`runtime dependencies are ${JSON.stringify(deps)}, expected ["zod"]`);
	console.log(`  ${p.name}@${p.version}: ${p.entryCount} files, ${p.size} B packed, ${p.unpackedSize} B unpacked`);
	for (const f of files) console.log(`    ${f}`);
	for (const b of bad) console.log(`  FAIL ${b}`);
	process.exit(bad.length ? 1 : 0);
' "$PACK_JSON" "$REPO/package.json"; then pass "file list (exact allowlist), zod the only dependency"; else fail "file list or dependencies"; fi

echo "== 2. plugin load from file://$REPO"
serve_plugin "$TMP/repo" "file://$REPO" "$REPO"
check_loaded "$TMP/repo" "$REPO/.agents/skills/clm-context"

echo "== 3. zod resolution (the one runtime dependency)"
if v=$(node -p 'require(process.argv[1]).version' "$REPO/node_modules/zod/package.json" 2> /dev/null); then
	pass "file:// load resolves zod from $REPO/node_modules (zod $v)"
else
	fail "$REPO/node_modules/zod absent: run bun install"
fi

mkdir -p "$TMP/pkg"
(cd "$REPO" && npm pack --offline --pack-destination "$TMP/pkg") > /dev/null 2> "$TMP/pack.err" ||
	{ fail "npm pack:"; cat "$TMP/pack.err"; exit 1; }
TGZS=("$TMP"/pkg/*.tgz)
TGZ=${TGZS[0]}

echo "-- 3a. extracted tarball, no node_modules (dependency absent)"
BARE=$TMP/bare/node_modules/opencode-clm
mkdir -p "$BARE" && tar -xzf "$TGZ" -C "$BARE" --strip-components=1
serve_plugin "$TMP/bare" "file://$BARE" "$BARE"
check_absent "$TMP/bare"

echo "-- 3b. npm install --offline of the tarball"
mkdir -p "$TMP/inst" && echo '{"private":true}' > "$TMP/inst/package.json"
if (cd "$TMP/inst" && HOME="$TMP/inst-home" npm_config_cache="$NPM_CACHE" \
	npm install --offline --no-audit --no-fund --ignore-scripts "$TGZ" > "$TMP/npm.log" 2>&1); then
	dep=$(node -p 'require(process.argv[1]).version' "$TMP/inst/node_modules/zod/package.json" 2> /dev/null || echo none)
	pass "npm install --offline (zod: $dep)"
	INST=$TMP/inst/node_modules/opencode-clm
	serve_plugin "$TMP/inst" "file://$INST" "$INST"
	check_loaded "$TMP/inst" "$INST/.agents/skills/clm-context"
else
	skip 6 "npm install --offline failed (npm cache lacks a package?):"; tail -3 "$TMP/npm.log"
fi

echo "-- 3c. opencode installs opencode-clm@file:<tarball> itself"
SPEC="opencode-clm@file:$TGZ"
serve_plugin "$TMP/ocinst" "$SPEC" "$SPEC"
PKGDIR=$(find "$TMP/ocinst/cache/opencode/npm" -type d -path '*/node_modules/opencode-clm' 2> /dev/null | head -1 || true)
if [[ -n $PKGDIR ]]; then
	if [[ -e $(dirname "$PKGDIR")/zod/package.json ]]; then pass "opencode installed zod beside the plugin"; else fail "opencode did not install zod"; fi
	check_loaded "$TMP/ocinst" "$PKGDIR/.agents/skills/clm-context"
else
	skip 6 "opencode did not install the tarball (offline npm cache miss?)"
fi

echo
((PASSES == EXPECTED_PASSES)) || fail "expected $EXPECTED_PASSES PASS lines, got $PASSES"
echo "smoke: $PASSES passed, $FAILURES failed"
((FAILURES == 0))
