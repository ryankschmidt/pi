import assert from "node:assert/strict";
import { test } from "node:test";
import { type CheckedMessage, type CheckedSourceRecord, checkContext } from "../src/carry-claude-check.ts";

const call = (id: string, name = "Read"): CheckedMessage => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: {} }] });
const result = (id: string, toolName = "Read"): CheckedMessage => ({ role: "toolResult", toolCallId: id, toolName, content: [{ type: "text", text: "ok" }] });
const user = (text: string): CheckedMessage => ({ role: "user", content: [{ type: "text", text }] });
const reply = (text: string): CheckedMessage => ({ role: "assistant", content: [{ type: "text", text }] });

test("a call answered by the toolResult right after it is valid", () => {
	const check = checkContext([user("read the file please"), call("a"), result("a"), reply("done")]);
	assert.equal(check.toolCalls, 1);
	assert.equal(check.unansweredToolCalls, 0);
	assert.equal(check.orphanToolResults, 0);
	assert.equal(check.valid, true);
});

test("a user message between a call and its result is flagged", () => {
	const check = checkContext([call("a"), user("are you there"), result("a")]);
	assert.equal(check.unansweredToolCalls, 1);
	assert.equal(check.userBetweenCallAndResult, 1);
	assert.equal(check.orphanToolResults, 1);
	assert.equal(check.valid, false);
});

test("a toolResult with no open call is an orphan", () => {
	const check = checkContext([user("hello there friend"), result("zz")]);
	assert.equal(check.orphanToolResults, 1);
	assert.equal(check.unansweredToolCalls, 0);
	assert.equal(check.valid, false);
});

test("a toolResult named unknown or empty is flagged", () => {
	const check = checkContext([call("a"), result("a", "unknown"), call("b"), result("b", "")]);
	assert.equal(check.unknownToolNames, 2);
	assert.equal(check.orphanToolResults, 0);
	assert.equal(check.valid, false);
});

test("a result Durable had to supply because the carried one came too late is flagged", () => {
	const filled: CheckedMessage = { role: "toolResult", toolCallId: "b", toolName: "Read", content: [{ type: "text", text: "Tool result unavailable: history ends before this call completed." }] };
	const check = checkContext([{ role: "assistant", content: [{ type: "toolCall", id: "a" }, { type: "toolCall", id: "b" }] }, result("a"), filled]);
	assert.equal(check.unansweredToolCalls, 0);
	assert.equal(check.placeholderToolResults, 1);
	assert.equal(check.valid, false);
});

test("an image part with empty data is flagged", () => {
	const check = checkContext([{ role: "user", content: [{ type: "image", data: "", mimeType: "image/png" }] }]);
	assert.equal(check.emptyImages, 1);
	assert.equal(check.valid, false);
});

const compacted: CheckedSourceRecord[] = [
	{ type: "user", message: { content: "please refactor the parser module" } },
	{ type: "assistant", message: { content: [{ type: "text", text: "done" }] } },
	{ type: "system", subtype: "compact_boundary" },
	{ type: "user", isCompactSummary: true, message: { content: "Summary: the parser was refactored." } },
	{ type: "user", message: { content: "now add tests for the parser" } },
];

test("a compacted source whose context still holds pre-boundary text is invalid", () => {
	const check = checkContext([user("please refactor the parser module"), reply("done"), user("now add tests for the parser")], compacted);
	assert.deepEqual(check.compaction, { boundaries: 1, startsWithSummary: false, preBoundaryUserTextsInContext: 1 });
	assert.equal(check.valid, false);
});

test("a compacted source whose context starts with the wrapped summary is valid", () => {
	const wrapped = user("The conversation history before this point was compacted:\n<summary>\nSummary: the parser was refactored.\n</summary>");
	const check = checkContext([wrapped, user("now add tests for the parser")], compacted);
	assert.deepEqual(check.compaction, { boundaries: 1, startsWithSummary: true, preBoundaryUserTextsInContext: 0 });
	assert.equal(check.valid, true);
});

test("a source with no compact_boundary reports no compaction check", () => {
	assert.equal(checkContext([user("hello there friend")], [{ type: "user", message: { content: "hello there friend" } }]).compaction, null);
});
