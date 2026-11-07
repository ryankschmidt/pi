import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { brokerJev, createReadGuardExtension, DEFAULT_SETTINGS, guardRead, type JevSelect, outline } from "../src/read-guard.ts";

const dir = mkdtempSync(join(tmpdir(), "read-guard-"));
const small = join(dir, "small.md");
writeFileSync(small, "# Title\n\nshort file\n");
const bigLines: string[] = ["# Guide", ""];
for (let s = 1; s <= 12; s++) {
	bigLines.push(`## Section ${s}`);
	for (let i = 0; i < 60; i++) bigLines.push(s === 7 ? `To run the tests, use npm test (line ${i}).` : `filler text for section ${s}, line ${i}`);
}
const big = join(dir, "big.md");
writeFileSync(big, bigLines.join("\n"));

test("a small read passes through untouched", async () => {
	const decision = await guardRead({ path: "small.md", absolute: small, reason: "anything" }, undefined);
	assert.equal(decision.action, "pass");
});

test("a ranged read of a big file passes through untouched (offset=1 limit=N is the explicit full read)", async () => {
	const decision = await guardRead({ path: "big.md", absolute: big, offset: 1, limit: bigLines.length }, undefined);
	assert.equal(decision.action, "pass");
});

test("a big read returns the outline plus the JEV-picked passage with exact line ranges", async () => {
	let sentQuery: unknown;
	const jev: JevSelect = async (state, criteria) => {
		sentQuery = state.query;
		const target = Object.entries(criteria).find(([, label]) => label.includes("Section 7"))![0];
		return { requestId: "req-1", where: { choice: target, probabilities: { [target]: 0.9 } }, exists: 0.95 };
	};
	const decision = await guardRead({ path: "big.md", absolute: big, reason: "How do I run the tests?" }, jev);
	assert.equal(decision.action, "replace");
	if (decision.action !== "replace") return;
	assert.equal(sentQuery, "How do I run the tests?");
	assert.match(decision.text, /Outline \(13 headings and symbols\)/);
	assert.match(decision.text, /L369 {2}## Section 7/);
	assert.match(decision.text, /Lines 369-429 \(JEV 0\.90\)/);
	assert.match(decision.text, /To run the tests, use npm test/);
	assert.doesNotMatch(decision.text, /filler text for section 3/);
	assert.ok(decision.text.length < bigLines.join("\n").length / 4, "the guarded result is far smaller than the file");
	assert.equal(decision.record.verdict, "outline-and-passages");
});

test("a JEV refusal falls back to the outline only, never the whole file", async () => {
	const jev: JevSelect = async () => {
		throw new Error("broker refused (rate_limited): try later");
	};
	const decision = await guardRead({ path: "big.md", absolute: big, reason: "How do I run the tests?" }, jev);
	assert.equal(decision.action, "replace");
	if (decision.action !== "replace") return;
	assert.match(decision.text, /Outline/);
	assert.match(decision.text, /JEV did not answer \(broker refused \(rate_limited\): try later\)/);
	assert.doesNotMatch(decision.text, /To run the tests, use npm test/);
	assert.doesNotMatch(decision.text, /filler text/);
	assert.equal(decision.record.verdict, "outline-only");
});

test("the broker client turns a refused envelope into a rejection the guard records", async () => {
	const jev = brokerJev(async () => ({ status: 200, text: JSON.stringify({ status: "REFUSED", state: "down", reason: "no model" }) }));
	await assert.rejects(jev({}, { W1: "x", none: "none" }), /broker refused \(down\): no model/);
	const decision = await guardRead({ path: "big.md", absolute: big, reason: "tests" }, jev);
	assert.equal(decision.action === "replace" && decision.record.verdict, "outline-only");
});

test("no stated reason gives the outline only", async () => {
	const decision = await guardRead({ path: "big.md", absolute: big }, async () => assert.fail("JEV must not be asked"));
	assert.equal(decision.action === "replace" && decision.record.why, "no stated reason");
});

test("outline finds code symbols and markdown headings, not headings inside fences", () => {
	const entries = outline(["# Top", "```", "# not a heading", "```", "export function run() {", "}", "class Store {"]);
	assert.deepEqual(entries.map((e) => e.line), [1, 5, 7]);
});

// ==== A: range rule (H1 offset/limit escape, L2 line count, L4 executed arguments) ====
// Agent A adds its tests directly below this line.

// ==== B: result replacement (H2 truncation diagnostic, M3 structuredOutput and nested calls) ====
// Agent B adds its tests directly below this line.

// ==== C: path resolution (H3 '~', '@', unicode paths; unmeasurable paths fall back to the observed output) ====
// Agent C adds its tests directly below this line.

// ==== D: throw safety (M1 any hook error gives an outline, async capped read) ====
// Agent D adds its tests directly below this line.

test("a file above jevMaxBytes is never read whole: outline from the read tool's output, bytes from stat", async () => {
	const settings = { ...DEFAULT_SETTINGS, jevMaxBytes: 30_000 };
	const huge = join(dir, "huge.md");
	const hugeText = `# Huge\n${"x".repeat(60_000)}\nLATE MARKER\n`;
	writeFileSync(huge, hugeText);
	const decision = await guardRead({ path: "huge.md", absolute: huge, reason: "tests", observed: { text: "# Huge\nxxxx" } }, async () => assert.fail("JEV must not be asked"), settings);
	assert.equal(decision.action, "replace");
	if (decision.action !== "replace") return;
	assert.equal(decision.record.verdict, "outline-only");
	assert.equal(decision.record.source, "observed-output");
	assert.equal(decision.record.bytes, statSync(huge).size);
	assert.doesNotMatch(decision.text, /LATE MARKER/);
});

test("a throw inside the hook becomes an outline, never the unreplaced result", async () => {
	const jev: JevSelect = async () => ({}) as unknown as Awaited<ReturnType<JevSelect>>;
	const extension = createReadGuardExtension({ cwd: dir, jev });
	const handlers = extension.hooks![0]!.handlers as {
		afterTool: (call: unknown, result: unknown, api: unknown, context: unknown) => Promise<{ output?: ReadonlyArray<{ text?: string }>; details?: { readGuard?: Record<string, unknown> } } | undefined>;
	};
	const call = { name: "read", id: "call-1", arguments: { path: "big.md" } };
	const result = { output: [{ type: "text", text: bigLines.slice(0, 50).join("\n") }] };
	const api = { entries: async () => ({ items: [{ model: [{ role: "assistant", content: [{ type: "text", text: "How do I run the tests?" }, { type: "toolCall", id: "call-1" }] }] }] }) };
	const replaced = await handlers.afterTool(call, result, api, {});
	assert.notEqual(replaced, undefined);
	assert.match(replaced?.output?.[0]?.text ?? "", /read guard error: /);
	assert.equal(replaced?.details?.readGuard?.verdict, "outline-only");
});

// ==== E: binary files (M2) ====
// Agent E adds its tests directly below this line.

// ==== F: JEV abort and timeout (M4) ====
// Agent F adds its tests directly below this line.

// ==== G: reason lookup paging (L1) ====
// Agent G adds its tests directly below this line.

// ==== H: passage quoting for very large files (L3) ====
// Agent H adds its tests directly below this line.

// ==== end of sections ====
