import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { carryClaudeSession, type PersonClassifier, toDrafts } from "../src/carry-claude.ts";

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

const classify: PersonClassifier = async (texts) => ({ requestId: "f6", noul: texts.map(() => 0.9) });

const line = (record: object) => `${JSON.stringify(record)}\n`;
const user = line({ type: "user", uuid: "u1", isSidechain: false, timestamp: "2026-11-06T20:00:00.000Z", message: { role: "user", content: "list the files" } });
const assistantBlock = (uuid: string, block: object, stop: string | null) =>
	line({
		type: "assistant",
		uuid,
		isSidechain: false,
		timestamp: "2026-11-06T20:00:01.000Z",
		message: { id: "msg_x", role: "assistant", model: "claude-opus-5-5", content: [block], stop_reason: stop, usage: { input_tokens: 1, output_tokens: 1 } },
	});
const thinking = assistantBlock("a1", { type: "thinking", thinking: "check", signature: "sig" }, null);
const toolUse = (uuid: string, stop: string | null) => assistantBlock(uuid, { type: "tool_use", id: "toolu_x", name: "Bash", input: { command: "ls" } }, stop);
const result = line({ type: "user", uuid: "t1", isSidechain: false, timestamp: "2026-11-06T20:00:02.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_x", content: "a.ts" }] } });

async function carryTwice(root: string, firstPart: string, secondPart: string) {
	const session = join(root, "session.jsonl");
	writeFileSync(session, firstPart);
	const first = await open(root);
	const one = await carryClaudeSession(first.harness, first.conversation, session, root, classify, BACKGROUND_CONTEXT);
	await first.harness.close(BACKGROUND_CONTEXT);
	appendFileSync(session, secondPart);
	const second = await open(root);
	const two = await carryClaudeSession(second.harness, second.conversation, session, root, classify, BACKGROUND_CONTEXT);
	const view = await second.conversation.context(BACKGROUND_CONTEXT);
	const page = await second.conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT);
	await second.harness.close(BACKGROUND_CONTEXT);
	return { one, two, view, page };
}

function assertWhole(view: { messages: readonly { role: string; content?: unknown; toolName?: string; toolCallId?: string }[] }) {
	assert.deepEqual(
		view.messages.map((m) => m.role),
		["user", "assistant", "toolResult"],
	);
	const assistant = view.messages[1]!.content as { type: string; id?: string }[];
	const call = assistant.find((p) => p.type === "toolCall")!;
	assert.equal(view.messages[2]!.toolCallId, call.id);
	assert.equal(view.messages[2]!.toolName, "Bash");
}

test("one API message whose block records straddle two carries becomes one pi.assistant entry", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-f6-"));
	roots.push(root);
	const { one, view, page } = await carryTwice(root, user + thinking, toolUse("a2", "tool_use") + result);
	assert.deepEqual(one.carried, { "pi.user": 1 });
	const assistants = page.items.filter((e) => e.kind === "pi.assistant");
	assert.equal(assistants.length, 1);
	assert.equal((assistants[0]!.data as { claudeMessageId?: string }).claudeMessageId, "msg_x");
	assert.deepEqual(
		(view.messages[1]!.content as { type: string }[]).map((p) => p.type),
		["thinking", "toolCall"],
	);
	assert.equal(page.items.filter((e) => e.kind === "pi.user").length, 1);
	assert.equal(page.items.filter((e) => e.kind === "pi.tool-result").length, 1);
	assertWhole(view);
});

test("a tool call whose result is not written yet waits for the next carry", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-f6-pending-"));
	roots.push(root);
	const { one, two, view } = await carryTwice(root, user + toolUse("a1", "tool_use"), result);
	assert.deepEqual(one.carried, { "pi.user": 1 });
	assert.deepEqual(two.carried, { "pi.assistant": 1, "pi.tool-result": 1 });
	assert.equal(two.alreadyCarried, 1);
	assertWhole(view);
});

test("a tool_result answering a tool_use from an earlier pass keeps the real tool name", () => {
	const [toolRecord, resultRecord] = [JSON.parse(toolUse("a1", "tool_use")), JSON.parse(result)];
	const drafts = toDrafts([resultRecord], ["t1"], new Map(), [toolRecord]);
	assert.match(JSON.stringify(drafts[0]!.model), /"toolName":"Bash"/);
});
