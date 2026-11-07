import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const classify: PersonClassifier = async (texts) => ({ requestId: "f8", noul: texts.map(() => 0.9) });

const lines = (records: readonly object[]) => records.map((record) => `${JSON.stringify(record)}\n`).join("");

// A parent session that launched one subagent through the Agent tool, in Claude Code's shape.
const session = [
	{ type: "user", uuid: "p1", isSidechain: false, timestamp: "2026-11-06T20:00:00.000Z", message: { role: "user", content: "review the diff" } },
	{
		type: "assistant",
		uuid: "p2",
		isSidechain: false,
		timestamp: "2026-11-06T20:00:01.000Z",
		message: { id: "msg_1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "toolu_task1", name: "Agent", input: { prompt: "look" } }], stop_reason: "tool_use" },
	},
	{
		type: "user",
		uuid: "p3",
		isSidechain: false,
		timestamp: "2026-11-06T20:00:09.000Z",
		message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_task1", content: "no bugs found" }] },
		toolUseResult: { status: "completed", agentId: "abc", content: [{ type: "text", text: "no bugs found" }] },
	},
];

const subagent = [
	{ type: "user", uuid: "s1", isSidechain: true, agentId: "abc", sessionId: "sess", timestamp: "2026-11-06T20:00:02.000Z", message: { role: "user", content: "look" } },
	{ type: "assistant", uuid: "s2", isSidechain: true, agentId: "abc", sessionId: "sess", timestamp: "2026-11-06T20:00:05.000Z", message: { id: "msg_s", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "subagent work" }] } },
	{ type: "assistant", uuid: "s3", isSidechain: true, agentId: "abc", sessionId: "sess", timestamp: "2026-11-06T20:00:08.000Z", message: { id: "msg_s2", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "no bugs found" }] } },
];

function writeSession(root: string, withSubagent: boolean): string {
	const path = join(root, "sess.jsonl");
	writeFileSync(path, lines(session));
	if (withSubagent) {
		mkdirSync(join(root, "sess", "subagents"), { recursive: true });
		writeFileSync(join(root, "sess", "subagents", "agent-abc.jsonl"), lines(subagent));
	}
	return path;
}

type SubagentData = { agentId: string; parentToolUseId?: string; file: string; record: { uuid?: string } };

test("a session's subagent transcript is carried as data-only entries linked to its agent, never reaching the model", async () => {
	const plainRoot = mkdtempSync(join(tmpdir(), "carry-claude-f8-plain-"));
	roots.push(plainRoot);
	const plain = await open(plainRoot);
	await carryClaudeSession(plain.harness, plain.conversation, writeSession(plainRoot, false), plainRoot, classify, BACKGROUND_CONTEXT);
	const plainView = await plain.conversation.context(BACKGROUND_CONTEXT);
	await plain.harness.close(BACKGROUND_CONTEXT);

	const root = mkdtempSync(join(tmpdir(), "carry-claude-f8-"));
	roots.push(root);
	const path = writeSession(root, true);
	const first = await open(root);
	const summary = await carryClaudeSession(first.harness, first.conversation, path, root, classify, BACKGROUND_CONTEXT);
	assert.equal(summary.carried["throughline.carried-claude-subagent-record"], 3);
	const page = await first.conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
	// The page lists newest first; order by entry id to compare with the file's order.
	const carried = page.items
		.filter((entry) => entry.kind === "throughline.carried-claude-subagent-record")
		.sort((a, b) => Number(a.id) - Number(b.id));
	assert.equal(carried.length, 3);
	for (const entry of carried) {
		const data = entry.data as SubagentData;
		assert.equal(data.agentId, "abc");
		assert.equal(data.parentToolUseId, "toolu_task1");
		assert.equal(data.file, join(root, "sess", "subagents", "agent-abc.jsonl"));
	}
	assert.deepEqual(
		carried.map((entry) => (entry.data as SubagentData).record.uuid),
		["s1", "s2", "s3"],
	);
	const view = await first.conversation.context(BACKGROUND_CONTEXT);
	assert.deepEqual(JSON.stringify(view.messages), JSON.stringify(plainView.messages));
	assert.doesNotMatch(JSON.stringify(view.messages), /subagent work/);
	await first.harness.close(BACKGROUND_CONTEXT);

	const second = await open(root);
	const again = await carryClaudeSession(second.harness, second.conversation, path, root, classify, BACKGROUND_CONTEXT);
	assert.equal(again.carried["throughline.carried-claude-subagent-record"], undefined);
	const after = await second.conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
	assert.equal(after.items.filter((entry) => entry.kind === "throughline.carried-claude-subagent-record").length, 3);
	await second.harness.close(BACKGROUND_CONTEXT);
});
