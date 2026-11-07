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

test("A: an offset-only read of a big file is guarded", async () => {
	const decision = await guardRead({ path: "big.md", absolute: big, offset: 1 }, undefined);
	assert.equal(decision.action, "replace");
});

test("A: a limit above maxLines (or a negative limit) is guarded", async () => {
	assert.equal((await guardRead({ path: "big.md", absolute: big, limit: 100000 }, undefined)).action, "replace");
	assert.equal((await guardRead({ path: "big.md", absolute: big, limit: -1 }, undefined)).action, "replace");
});

test("A: a limit of maxLines passes as a bounded range", async () => {
	const decision = await guardRead({ path: "big.md", absolute: big, offset: 50, limit: 400 }, undefined);
	assert.deepEqual(decision, { action: "pass", why: "bounded range" });
});

test("A: offset=1 limit>=lines is the explicit full read and is recorded", async () => {
	const decision = await guardRead({ path: "big.md", absolute: big, offset: 1, limit: bigLines.length + 5 }, undefined);
	assert.equal(decision.action, "pass");
	if (decision.action !== "pass") return;
	assert.equal(decision.why, "explicit full read");
	assert.deepEqual(decision.record, { path: "big.md", verdict: "explicit-full-read", offset: 1, limit: bigLines.length + 5 });
	const short = await guardRead({ path: "big.md", absolute: big, offset: 1, limit: bigLines.length - 1 }, undefined);
	assert.equal(short.action, "replace");
});

test("A: a 3000-line file ending in a newline is 3000 lines, as read counts it", async () => {
	const file = join(dir, "three-thousand.txt");
	writeFileSync(file, Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
	const decision = await guardRead({ path: "three-thousand.txt", absolute: file }, undefined);
	assert.equal(decision.action === "replace" && decision.record.lines, 3000);
	assert.equal((await guardRead({ path: "three-thousand.txt", absolute: file, offset: 1, limit: 3000 }, undefined)).action, "pass");
	assert.equal((await guardRead({ path: "three-thousand.txt", absolute: file, offset: 1, limit: 3000, observed: { text: "x", totalLines: 3000 } }, undefined)).action, "pass");
});

test("A: an observed small output passes whatever the arguments were", async () => {
	const decision = await guardRead({ path: "big.md", absolute: big, observed: { text: "# Guide\n\n## Section 1\n" } }, undefined);
	assert.deepEqual(decision, { action: "pass", why: "small output" });
});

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
import { homedir } from "node:os";
import { localPath } from "../src/read-guard.ts";

test("localPath expands '~/' to the home directory like the read tool", () => {
	assert.equal(localPath("~/x", dir), join(homedir(), "x"));
	assert.equal(localPath("~", dir), homedir());
});

test("localPath strips a leading '@' like the read tool", () => {
	assert.equal(localPath("@big.md", dir), big);
});

test("localPath finds a screenshot saved with a narrow no-break space before PM when given a plain space", () => {
	const saved = join(dir, "Screenshot 2026-11-06 at 3.04.05 PM.png");
	writeFileSync(saved, "x");
	assert.equal(localPath("Screenshot 2026-11-06 at 3.04.05 PM.png", dir), saved);
});

test("localPath finds a file saved with a plain space when given a narrow no-break space", () => {
	const saved = join(dir, "Shot at 4.05.06 AM.png");
	writeFileSync(saved, "x");
	assert.equal(localPath("Shot at 4.05.06 AM.png", dir), saved);
});

test("an unmeasurable path with a large observed read is outlined, never passed", async () => {
	const text = Array.from({ length: 3000 }, (_, i) => `observed line ${i}`).join("\n");
	const decision = await guardRead({ path: "/nowhere/big.txt", absolute: "/nowhere/big.txt", observed: { text } }, undefined);
	assert.equal(decision.action, "replace");
	if (decision.action !== "replace") return;
	assert.equal(decision.record.verdict, "outline-only");
	assert.equal(decision.record.source, "observed-output");
	assert.doesNotMatch(decision.text, /observed line 2999/);
});

test("an unmeasurable path with a small observed read passes", async () => {
	const decision = await guardRead({ path: "/nowhere/small.txt", absolute: "/nowhere/small.txt", observed: { text: "a\nb\n" } }, undefined);
	assert.equal(decision.action, "pass");
});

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
test("a large binary file is replaced by a short note, never its decoded text", async () => {
	const binary = join(dir, "blob.bin");
	writeFileSync(binary, `ab\u0000${"BINARYCONTENT".repeat(200_000 / 13)}`);
	const decision = await guardRead({ path: "blob.bin", absolute: binary, reason: "what is in it" }, undefined);
	assert.equal(decision.action, "replace");
	if (decision.action !== "replace") return;
	assert.equal(decision.record.verdict, "binary-not-shown");
	assert.doesNotMatch(decision.text, /BINARYCONTENT/);
	assert.match(decision.text, /blob\.bin is a binary file/);
});

test("binaryRule looks for a NUL byte only in the first 8192 characters", async () => {
	const { binaryRule } = await import("../src/read-guard.ts");
	assert.equal(binaryRule("late.txt", `${"x".repeat(9000)}\u0000`, 9001), undefined);
	assert.equal(binaryRule("early.txt", `x\u0000${"x".repeat(9000)}`, 9002)?.action, "replace");
});

// ==== F: JEV abort and timeout (M4) ====
// Agent F adds its tests directly below this line.

const hangsUntilAborted: JevSelect = (_state, _criteria, signal) =>
	new Promise((_resolve, reject) => {
		if (signal === undefined) return;
		if (signal.aborted) reject(signal.reason);
		else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
	});

test("a JEV call that never answers times out after jevTimeoutMs and gives the outline only", async () => {
	const started = Date.now();
	const decision = await guardRead({ path: "big.md", absolute: big, reason: "How do I run the tests?" }, hangsUntilAborted, { ...DEFAULT_SETTINGS, jevTimeoutMs: 50 });
	assert.ok(Date.now() - started < 1_000, "the guard does not wait past the timeout");
	assert.equal(decision.action, "replace");
	if (decision.action !== "replace") return;
	assert.equal(decision.record.verdict, "outline-only");
	assert.match(String(decision.record.why), /abort|timeout|timed out/i);
});

test("an already-aborted task signal gives the outline only without waiting", async () => {
	const started = Date.now();
	const decision = await guardRead({ path: "big.md", absolute: big, reason: "How do I run the tests?", signal: AbortSignal.abort() }, hangsUntilAborted);
	assert.ok(Date.now() - started < 1_000, "the guard does not wait for an aborted task");
	assert.equal(decision.action === "replace" && decision.record.verdict, "outline-only");
	assert.match(String(decision.action === "replace" && decision.record.why), /abort/i);
});

test("the broker client forwards the abort signal to the post function", async () => {
	let received: unknown;
	const jev = brokerJev(async (_url, _body, signal) => {
		received = signal;
		return { status: 200, text: JSON.stringify({ status: "REFUSED", state: "down", reason: "no model" }) };
	});
	await assert.rejects(jev({}, { W1: "x", none: "none" }, AbortSignal.timeout(1_000)));
	assert.ok(received instanceof AbortSignal);
});

// ==== G: reason lookup paging (L1) ====
// Agent G adds its tests directly below this line.
import { type EntryPages, findReason } from "../src/read-guard.ts";

type FakeEntry = { readonly model?: readonly unknown[] };
const toolResult = (i: number): FakeEntry => ({ model: [{ role: "toolResult", toolCallId: `other-${i}`, content: [] }] });
const assistant = (text: string, callIds: readonly string[]): FakeEntry => ({
	model: [{ role: "assistant", content: [{ type: "text", text }, ...callIds.map((id) => ({ type: "toolCall", id, name: "read", arguments: {} }))] }],
});

/** Newest first, served in pages of at most 8 with a numeric cursor; counts the entries it served. */
function fakeEntries(newestFirst: readonly FakeEntry[]): { api: EntryPages; served: () => number } {
	let served = 0;
	const api = {
		async entries(query: { readonly order?: string }, limit: number, cursor: Readonly<Record<string, unknown>> | undefined) {
			assert.equal(query.order, "descending");
			const at = typeof cursor?.at === "number" ? cursor.at : 0;
			const items = newestFirst.slice(at, at + Math.min(limit, 8));
			served += items.length;
			const nextAt = at + items.length;
			return { items, ...(nextAt < newestFirst.length ? { next: { at: nextAt } } : {}) };
		},
	};
	return { api: api as unknown as EntryPages, served: () => served };
}
const noContext = undefined as unknown as Parameters<EntryPages["entries"]>[3];

test("G: the reason is found behind 12 newer tool-result entries by paging with the cursor", async () => {
	const results = Array.from({ length: 12 }, (_, i) => toolResult(i));
	const { api } = fakeEntries([...results, assistant("Find how the tests are run.", ["call-9", "call-me"])]);
	assert.equal(await findReason(api, "call-me", noContext), "Find how the tests are run.");
});

test("G: an unrelated older assistant entry stops the lookup without paging further", async () => {
	const { api, served } = fakeEntries([...Array.from({ length: 10 }, (_, i) => toolResult(i)), assistant("unrelated reason", ["call-old"]), ...Array.from({ length: 20 }, (_, i) => toolResult(i + 10)), assistant("wrong", ["call-me"])]);
	assert.equal(await findReason(api, "call-me", noContext), undefined);
	assert.equal(served(), 16, "the page holding the older assistant entry is the last one read");
});

test("G: the lookup stops after 64 entries", async () => {
	const { api, served } = fakeEntries([...Array.from({ length: 100 }, (_, i) => toolResult(i)), assistant("too far back", ["call-me"])]);
	assert.equal(await findReason(api, "call-me", noContext), undefined);
	assert.equal(served(), 64);
});

// ==== H: passage quoting for very large files (L3) ====
// Agent H adds its tests directly below this line.
import { DEFAULT_SETTINGS, quotePassages } from "../src/read-guard.ts";

test("a picked window larger than the quote budget has its first lines quoted and the rest named by range", () => {
	const lines = Array.from({ length: 100_000 }, (_, i) => `line ${i + 1}`);
	const ranked = [
		{ w: { id: "W2", start: 401, end: 800, label: "" }, p: 0.9 },
		{ w: { id: "W6", start: 2001, end: 2400, label: "" }, p: 0.5 },
	];
	const parts = quotePassages(lines, ranked, DEFAULT_SETTINGS);
	assert.equal(parts.length, 2);
	const [first, second] = parts as [string, string];
	const firstLines = first.split("\n");
	assert.equal(firstLines[0], "Lines 401-800 (JEV 0.90): quoted 401-560 below; read offset=561 limit=240 for the rest");
	assert.equal(firstLines.length, 1 + DEFAULT_SETTINGS.quoteLines);
	assert.equal(firstLines[1], `${String(401).padStart(6)}  line 401`);
	assert.equal(firstLines[160], `${String(560).padStart(6)}  line 560`);
	assert.equal(second, "Lines 2001-2400 (JEV 0.50): read offset=2001 limit=400");
});

// ==== end of sections ====
