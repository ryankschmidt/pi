import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { carryClaudeSession, type PersonClassifier } from "../src/carry-claude.ts";

const fixture = fileURLToPath(new URL("./fixtures/claude-f1.jsonl", import.meta.url));
const roots: string[] = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

async function open(storeDir: string) {
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(storeDir, "store.sqlite")),
		{ models: createModels(), registry: createRegistry(), env: () => new NodeExecutionEnv({ cwd: storeDir }) },
		BACKGROUND_CONTEXT,
	);
	return { harness, conversation: await harness.root(BACKGROUND_CONTEXT, { agent: { cwd: storeDir } }) };
}

// Stands in for JEV: every unmarked text reads as typed by a person.
const classify: PersonClassifier = async (texts) => ({ requestId: "f1", noul: texts.map(() => 0.9) });

type Part = { type: string; id?: string };
type Msg = { role: string; content: unknown; toolCallId?: string; isError?: boolean };

/** Every toolCall id of an assistant message is answered by the toolResult messages right after it, and no result stands alone. */
function assertPaired(messages: readonly Msg[]) {
	messages.forEach((message, index) => {
		if (message.role === "toolResult") {
			const before = messages[index - 1]?.role;
			assert.ok(before === "assistant" || before === "toolResult", `toolResult at message ${index} follows ${before}`);
		}
		if (message.role !== "assistant") return;
		const calls = (message.content as Part[]).filter((part) => part.type === "toolCall").map((part) => part.id);
		const answered = messages.slice(index + 1, index + 1 + calls.length).map((m) => (m.role === "toolResult" ? m.toolCallId : undefined));
		assert.deepEqual(answered, calls, `tool calls at message ${index} are not answered immediately after`);
	});
}

async function carry(lines: readonly object[] | null) {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-f1-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	if (lines === null) copyFileSync(fixture, session);
	else writeFileSync(session, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
	const opened = await open(root);
	const summary = await carryClaudeSession(opened.harness, opened.conversation, session, root, classify, BACKGROUND_CONTEXT);
	// Durable's context() reorders tool results at read time, which hides a bad stored order; the carried entries
	// themselves, in append order, must already be a valid request for any other reader.
	const page = await opened.conversation.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT);
	const messages = page.items.flatMap((entry) => (entry.model ?? []) as unknown as Msg[]);
	const view = await opened.conversation.context(BACKGROUND_CONTEXT);
	await opened.harness.close(BACKGROUND_CONTEXT);
	assert.deepEqual(
		(view.messages as unknown as Msg[]).map((m) => m.role),
		messages.map((m) => m.role),
		"the stored order already equals Durable's read-time order",
	);
	return { summary, messages };
}

const at = (second: number) => `2026-11-06T22:00:${String(second).padStart(2, "0")}.000Z`;
const user = (uuid: string, second: number, content: unknown) => ({
	type: "user",
	uuid,
	isSidechain: false,
	timestamp: at(second),
	message: { role: "user", content },
});
const assistant = (uuid: string, second: number, id: string | undefined, content: unknown[]) => ({
	type: "assistant",
	uuid,
	isSidechain: false,
	timestamp: at(second),
	message: { ...(id !== undefined ? { id } : {}), role: "assistant", model: "claude-opus-5-5", content, stop_reason: "end_turn", usage: {} },
});
const result = (id: string, text: string) => ({ type: "tool_result", tool_use_id: id, content: text });

test("a user message typed between two tool calls and their results is placed after the results", async () => {
	const { summary, messages } = await carry(null);
	assert.deepEqual(
		messages.map((m) => m.role),
		["user", "assistant", "toolResult", "toolResult", "user", "assistant"],
	);
	assertPaired(messages);
	assert.match(JSON.stringify(messages[4]), /also check the logs/);
	assert.equal(summary.runtimeReasons["record:queue-operation"], 1);
	assert.equal(summary.runtimeReasons["record:attachment"], 1);
});

test("a tool result with no open call is kept as data, not sent to the model", async () => {
	const { summary, messages } = await carry([
		user("o1", 0, "list the folder"),
		assistant("o2", 1, "msg_o2", [{ type: "tool_use", id: "toolu_c", name: "Bash", input: { command: "ls" } }]),
		user("o3", 2, [result("toolu_c", "a.ts")]),
		user("o4", 3, [result("toolu_gone", "stale output")]),
		assistant("o5", 4, "msg_o5", [{ type: "text", text: "one file" }]),
	]);
	assert.deepEqual(
		messages.map((m) => m.role),
		["user", "assistant", "toolResult", "assistant"],
	);
	assertPaired(messages);
	assert.equal(summary.runtimeReasons["orphan-tool-result"], 1);
	assert.doesNotMatch(JSON.stringify(messages), /stale output/);
});

test("when the next assistant message arrives with a call unanswered, a synthetic error result closes it", async () => {
	const { messages } = await carry([
		user("n1", 0, "run the build"),
		assistant("n2", 1, undefined, [{ type: "tool_use", id: "toolu_d", name: "Bash", input: { command: "make" } }]),
		user("n3", 2, "never mind, stop"),
		assistant("n4", 3, "msg_n4", [{ type: "text", text: "stopped" }]),
	]);
	assert.deepEqual(
		messages.map((m) => m.role),
		["user", "assistant", "toolResult", "user", "assistant"],
	);
	assertPaired(messages);
	assert.equal(messages[2]!.isError, true);
	assert.match(JSON.stringify(messages[2]), /toolu_d/);
	assert.match(JSON.stringify(messages[3]), /never mind, stop/);
});
