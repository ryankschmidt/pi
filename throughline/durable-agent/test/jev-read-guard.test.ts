import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import mountReadGuard from "../../extensions/jev-read-guard/jev-read-guard.ts";
import { installPiReadGuard, type PiReadHost, type PiResultReplacement, type PiToolResult, type ReadGuardRecord, SESSION_ENTRY_TYPE } from "../../extensions/jev-read-guard/read-guard-pi.ts";
import type { JevSelect } from "../src/read-guard.ts";

const dir = mkdtempSync(join(tmpdir(), "jev-read-guard-"));
const bigLines: string[] = ["# Guide", ""];
for (let s = 1; s <= 12; s++) {
	bigLines.push(`## Section ${s}`);
	for (let i = 0; i < 60; i++) bigLines.push(s === 7 ? `To run the tests, use npm test (line ${i}).` : `filler text for section ${s}, line ${i}`);
}
const bigText = bigLines.join("\n");
writeFileSync(join(dir, "big.md"), bigText);
writeFileSync(join(dir, "small.md"), "# Title\n\nshort file\n");

type Handler = (...args: never[]) => unknown;

/** A fake stock Pi host: records handlers, session entries and UI warnings, and fires events the way Pi does. */
function fakePi() {
	const handlers = new Map<string, Handler>();
	const entries: Array<{ type: string; data: unknown }> = [];
	const notices: string[] = [];
	const host = {
		on(event: string, handler: Handler) {
			handlers.set(event, handler);
		},
		appendEntry(type: string, data?: unknown) {
			entries.push({ type, data });
		},
	};
	const fire = {
		agentStart: () => (handlers.get("agent_start") as () => void)(),
		assistant: (text: string, callId: string) =>
			(handlers.get("message_end") as (e: { message: { role: string; content: unknown } }) => void)({
				message: { role: "assistant", content: [...(text ? [{ type: "text", text }] : []), { type: "toolCall", id: callId, name: "read" }] },
			}),
		result: (event: PiToolResult) =>
			(handlers.get("tool_result") as (e: PiToolResult, ctx: unknown) => Promise<PiResultReplacement | undefined>)(event, {
				cwd: dir,
				ui: { notify: (m: string) => notices.push(m) },
			}),
	};
	return { host: host as unknown as PiReadHost, handlers, entries, notices, fire };
}

function readResult(id: string, input: Record<string, unknown>, text = bigText): PiToolResult {
	return { toolCallId: id, toolName: "read", input, content: [{ type: "text", text }], details: undefined, isError: false };
}

const sectionSeven: JevSelect = async (_state, criteria) => {
	const target = Object.entries(criteria).find(([, label]) => label.includes("Section 7"))![0];
	return { requestId: "req-pi-1", where: { choice: target, probabilities: { [target]: 0.9 } }, exists: 0.95 };
};

test("stock Pi tool_result on an unranged big read is replaced by the outline and the passage JEV picked for the stated reason", async () => {
	const pi = fakePi();
	const records: ReadGuardRecord[] = [];
	let sentQuery: unknown;
	installPiReadGuard(pi.host, {
		jev: async (state, criteria) => {
			sentQuery = state.query;
			return sectionSeven(state, criteria);
		},
		record: (r) => records.push(r),
	});
	pi.fire.agentStart();
	pi.fire.assistant("How do I run the tests?", "c1");
	const out = await pi.fire.result(readResult("c1", { path: "big.md" }));
	assert.ok(out, "the result is replaced");
	assert.equal(sentQuery, "How do I run the tests?");
	const text = out.content[0]!.text;
	assert.match(text, /Lines 369-429 \(JEV 0\.90\)/);
	assert.match(text, /To run the tests, use npm test/);
	assert.doesNotMatch(text, /filler text for section 3/);
	assert.ok(text.length < bigText.length / 4);
	assert.equal((out.details as { readGuard: { verdict: string } }).readGuard.verdict, "outline-and-passages");
	assert.equal(records.length, 1);
	assert.equal(records[0]!.hook, "tool_result");
	assert.equal(records[0]!.call_id, "c1");
	assert.equal((records[0]!.jev as { request_id: string }).request_id, "req-pi-1");
	assert.deepEqual(pi.entries.map((e) => e.type), [SESSION_ENTRY_TYPE], "the decision record is appended to the Pi session, as Dan's report() does");
});

test("a read the tool gate already narrowed (limit=200) passes untouched and is still recorded", async () => {
	const pi = fakePi();
	const records: ReadGuardRecord[] = [];
	installPiReadGuard(pi.host, { jev: sectionSeven, record: (r) => records.push(r) });
	pi.fire.assistant("How do I run the tests?", "c2");
	const out = await pi.fire.result(readResult("c2", { path: "big.md", limit: 200 }));
	assert.equal(out, undefined);
	assert.equal(records[0]!.verdict, "pass");
	assert.equal(records[0]!.why, "ranged read");
});

test("non-read tools and error results are not guarded or recorded", async () => {
	const pi = fakePi();
	const records: ReadGuardRecord[] = [];
	installPiReadGuard(pi.host, { jev: sectionSeven, record: (r) => records.push(r) });
	assert.equal(await pi.fire.result({ ...readResult("c3", { command: "ls" }), toolName: "bash" }), undefined);
	assert.equal(await pi.fire.result({ ...readResult("c4", { path: "big.md" }), isError: true }), undefined);
	assert.equal(records.length, 0);
});

test("a tool-only message uses the agent's last stated text as the reason", async () => {
	const pi = fakePi();
	let sentQuery: unknown;
	installPiReadGuard(pi.host, {
		jev: async (state, criteria) => {
			sentQuery = state.query;
			return sectionSeven(state, criteria);
		},
		record: () => {},
	});
	pi.fire.agentStart();
	pi.fire.assistant("I need the test command.", "c5");
	pi.fire.assistant("", "c6");
	await pi.fire.result(readResult("c6", { path: "big.md" }));
	assert.equal(sentQuery, "I need the test command.");
});

test("a JEV outage gives the outline only, is shown as a UI warning and is recorded (no quiet failure)", async () => {
	const pi = fakePi();
	const records: ReadGuardRecord[] = [];
	installPiReadGuard(pi.host, {
		jev: async () => {
			throw new Error("broker refused (rate_limited): try later");
		},
		record: (r) => records.push(r),
	});
	pi.fire.assistant("How do I run the tests?", "c7");
	const out = await pi.fire.result(readResult("c7", { path: "big.md" }));
	assert.ok(out);
	assert.doesNotMatch(out.content[0]!.text, /To run the tests, use npm test/);
	assert.equal(records[0]!.verdict, "outline-only");
	assert.equal(pi.notices.length, 1);
	assert.match(pi.notices[0]!, /JEV did not answer for big\.md/);
});

test("a guard error never lets a large file through: it falls back to an outline of what the read tool returned", async () => {
	const pi = fakePi();
	const records: ReadGuardRecord[] = [];
	installPiReadGuard(pi.host, { jev: sectionSeven, record: (r) => records.push(r) });
	pi.fire.assistant("How do I run the tests?", "c8");
	// Readable to stat but not to read: guardRead's readFileSync throws, which Dan's hook would let through raw.
	const locked = join(dir, "locked.md");
	writeFileSync(locked, bigText);
	chmodSync(locked, 0o000);
	const out = await pi.fire.result(readResult("c8", { path: "locked.md" }));
	chmodSync(locked, 0o600);
	assert.ok(out, "the large observed text is replaced");
	assert.doesNotMatch(out.content[0]!.text, /To run the tests, use npm test/);
	assert.match(out.content[0]!.text, /Outline of the part the read tool returned/);
	assert.match(String(records[0]!.why), /^guard error: /);
	assert.match(pi.notices[0]!, /guard error/);
});

test("the extension entry mounts agent_start, message_end and tool_result on the stock ExtensionAPI", () => {
	const pi = fakePi();
	mountReadGuard(pi.host as never);
	assert.deepEqual([...pi.handlers.keys()].sort(), ["agent_start", "message_end", "tool_result"]);
});
