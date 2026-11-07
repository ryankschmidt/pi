import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { carryClaudeSession, type PersonClassifier } from "../src/carry-claude.ts";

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

const classify: PersonClassifier = async (texts) => ({ requestId: "f10", noul: texts.map(() => 0.9) });

test("a merged assistant message takes usage and stop_reason from its last block record", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-f10-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	const usage = (output: number) => ({ input_tokens: 10, output_tokens: output, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 });
	const records = [
		{
			type: "assistant",
			uuid: "a1",
			timestamp: "2026-11-06T20:00:00.000Z",
			message: { id: "msg_1", role: "assistant", model: "claude-test", content: [{ type: "thinking", thinking: "plan", signature: "sig" }], usage: usage(2), stop_reason: null },
		},
		{
			type: "assistant",
			uuid: "a2",
			timestamp: "2026-11-06T20:00:01.000Z",
			message: { id: "msg_1", role: "assistant", model: "claude-test", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }], usage: usage(40), stop_reason: "tool_use" },
		},
		{
			type: "user",
			uuid: "r1",
			timestamp: "2026-11-06T20:00:02.000Z",
			message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
		},
	];
	writeFileSync(session, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
	const opened = await open(root);
	await carryClaudeSession(opened.harness, opened.conversation, session, root, classify, BACKGROUND_CONTEXT);
	const page = await opened.conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT);
	const assistant = page.items.find((e) => e.kind === "pi.assistant")!;
	const message = assistant.model![0] as { usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number }; stopReason: string; timestamp: number };
	assert.equal(message.usage.output, 40);
	assert.equal(message.usage.totalTokens, 10 + 40 + 100 + 5);
	assert.equal(message.stopReason, "toolUse");
	// The entry keeps the first record's identity and time.
	assert.equal((assistant.data as { claudeUuid?: string }).claudeUuid, "a1");
	assert.equal(message.timestamp, Date.parse("2026-11-06T20:00:00.000Z"));
	await opened.harness.close(BACKGROUND_CONTEXT);
});

test("stopReason comes from the last record, not inference, when only the last record carries it", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-f10b-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	const records = [
		{
			type: "assistant",
			uuid: "b1",
			timestamp: "2026-11-06T20:00:00.000Z",
			message: { id: "msg_2", role: "assistant", model: "claude-test", content: [{ type: "text", text: "hi" }], usage: { output_tokens: 1 }, stop_reason: null },
		},
		{
			type: "assistant",
			uuid: "b2",
			timestamp: "2026-11-06T20:00:01.000Z",
			message: { id: "msg_2", role: "assistant", model: "claude-test", content: [{ type: "text", text: " there" }], usage: { output_tokens: 7 }, stop_reason: "max_tokens" },
		},
	];
	writeFileSync(session, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
	const opened = await open(root);
	await carryClaudeSession(opened.harness, opened.conversation, session, root, classify, BACKGROUND_CONTEXT);
	const page = await opened.conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT);
	const message = page.items.find((e) => e.kind === "pi.assistant")!.model![0] as { usage: { output: number }; stopReason: string };
	assert.equal(message.usage.output, 7);
	assert.equal(message.stopReason, "length");
	await opened.harness.close(BACKGROUND_CONTEXT);
});
