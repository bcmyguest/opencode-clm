/**
 * Parity block 6 server side against real opencode 2.2.6 and the scripted mock: `/clm
 * budget` and `/clm-compact` with a measured size, through `opencode serve`'s command API.
 * Gated like clm.e2e.test.ts (OPENCODE_CLM_E2E=1).
 */
import { afterAll, describe, expect, test } from "bun:test";

import { Case, CASE_TIMEOUT_MS, cleanup, ENABLED, userTexts } from "./harness.ts";
import { shell, steps, text } from "./mock-server.ts";

afterAll(cleanup);

describe.skipIf(!ENABLED)("opencode-clm status surfaces (server)", () => {
	test("/clm budget changes the budget; /clm-compact reports the measured size; off refuses it", async () => {
		const c = new Case("surfaces", steps(
			shell(`printf 'SIZE_%.0s' $(seq 1 3000)`, "big output"),
			text("E2E_DONE"),
			text("COMPACT_SENT"),
		), { plugin: { budget: "16k", reserve: 512 } });
		const server = await c.serve();
		try {
			const id = await server.session();
			await server.prompt(id, "Run the e2e script.");
			expect(c.mock.main()).toHaveLength(2);
			const replies = async () => (await server.inbox(id)).filter((item) => item.type === "synthetic").map((item) => item.payload.text ?? "");

			// `/clm` replies are posted to the session with no model turn.
			await server.command(id, "clm", "budget 24k");
			expect(c.mock.main()).toHaveLength(2);
			expect((await replies()).join("\n")).toContain("CLM Budget: 24k.");

			await server.command(id, "clm-compact", "keep the plan");
			expect(c.mock.main()).toHaveLength(3);
			const prompt = userTexts(c.mock.main().at(-1)!).join("\n");
			expect(prompt).toContain("Compact your live context now.");
			expect(prompt).toContain("(budget 24,000)");
			expect(prompt).toContain("keep the plan");
			// 3000 × "SIZE_" is about 15k characters, ~3,750 tokens: measured, not 0.
			const size = Number(/next request is about ([\d,]+) tokens/.exec(prompt)?.[1]?.replace(/,/g, ""));
			expect(size).toBeGreaterThan(3_000);

			const requestsBefore = c.mock.requests.length;
			await server.command(id, "clm", "off");
			await server.command(id, "clm-compact");
			// Both answers are posted replies: no model request, and the refusal is not a compaction prompt.
			expect(c.mock.requests).toHaveLength(requestsBefore);
			const last = (await replies()).at(-1)!;
			expect(last).toContain("CLM is off for this session");
			expect(last).not.toContain("Compact your live context now.");
		} finally {
			server.stop();
		}
	}, CASE_TIMEOUT_MS);
});
