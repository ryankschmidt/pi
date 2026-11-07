import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { brokerJev, guardRead, type JevSelect, outline } from "../src/read-guard.ts";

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
import { applyDecision, isGuardedCall } from "../src/read-guard.ts";

const head3000 = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`).join("\n");
const readResult3000 = {
	output: [{ type: "text", text: head3000 }],
	structuredOutput: head3000,
	details: { truncation: { truncated: true, truncatedBy: "lines", totalLines: 3000, totalBytes: 30_000, outputLines: 2000, outputBytes: 20_000 } },
	diagnostics: [
		{ severity: "info", code: "truncated", message: "Showing lines 1-2000 of 3000. Use offset=2001 to continue." },
		{ severity: "info", message: "1000 more lines in file. Use offset=2001 to continue." },
		{ severity: "warn", code: "other", message: "unrelated warning" },
	],
	isError: false,
	usage: { input: 1 },
	control: { stop: false },
};
const guardText = "Read guard: big.txt is 3000 lines. Outline: L1 line 1";

test("a replaced read drops read's continue-at-offset diagnostics and keeps the others", () => {
	const replaced = applyDecision(readResult3000, { action: "replace", text: guardText, record: { verdict: "outline-only" } });
	assert.ok(replaced !== undefined);
	const all = JSON.stringify(replaced);
	assert.doesNotMatch(all, /Showing lines/);
	assert.doesNotMatch(all, /Use offset=/);
	assert.doesNotMatch(all, /line 1999/);
	assert.deepEqual(replaced.diagnostics, [{ severity: "warn", code: "other", message: "unrelated warning" }]);
	assert.deepEqual(replaced.output, [{ type: "text", text: guardText }]);
	assert.deepEqual(replaced.details, { readGuard: { verdict: "outline-only" } });
	assert.equal(replaced.isError, false);
	assert.deepEqual(replaced.usage, { input: 1 });
	assert.deepEqual(replaced.control, { stop: false });
});

test("a replaced read gives nested callers the guard text as structuredOutput, never the file", () => {
	const replaced = applyDecision(readResult3000, { action: "replace", text: guardText, record: {} });
	assert.equal(replaced?.structuredOutput, guardText);
});

test("a pass with a record keeps the read result and adds readGuard beside truncation", () => {
	const passed = applyDecision(readResult3000, { action: "pass", why: "explicit full read", record: { verdict: "explicit-full-read" } });
	assert.ok(passed !== undefined);
	assert.deepEqual(passed.details, { ...readResult3000.details, readGuard: { verdict: "explicit-full-read" } });
	assert.deepEqual(passed.output, readResult3000.output);
	assert.equal(passed.structuredOutput, readResult3000.structuredOutput);
	assert.deepEqual(passed.diagnostics, readResult3000.diagnostics);
	assert.equal(applyDecision(readResult3000, { action: "pass", why: "small file" }), undefined);
});

test("a nested (code-mode) read is guarded", () => {
	assert.equal(isGuardedCall({ name: "read", id: "c1", arguments: { path: "big.txt" }, parent: { taskId: "t0" } }, readResult3000), true);
});

// ==== C: path resolution (H3 '~', '@', unicode paths; unmeasurable paths fall back to the observed output) ====
// Agent C adds its tests directly below this line.

// ==== D: throw safety (M1 any hook error gives an outline, async capped read) ====
// Agent D adds its tests directly below this line.

// ==== E: binary files (M2) ====
// Agent E adds its tests directly below this line.

// ==== F: JEV abort and timeout (M4) ====
// Agent F adds its tests directly below this line.

// ==== G: reason lookup paging (L1) ====
// Agent G adds its tests directly below this line.

// ==== H: passage quoting for very large files (L3) ====
// Agent H adds its tests directly below this line.

// ==== end of sections ====
