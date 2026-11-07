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

const classify: PersonClassifier = async (texts) => ({ requestId: "fixture", noul: texts.map(() => 0.9) });

const user = (uuid: string, text: string, at: string) =>
	JSON.stringify({ type: "user", uuid, isSidechain: false, timestamp: at, message: { role: "user", content: text } });
const assistant = (uuid: string, id: string, text: string, at: string) =>
	JSON.stringify({
		type: "assistant",
		uuid,
		isSidechain: false,
		timestamp: at,
		message: { id, role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
	});

test("a truncated final line is left for the next carry, then carried exactly once", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-f7-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	const last = user("u3", "and the third thing", "2026-11-06T20:00:04.000Z");
	writeFileSync(
		session,
		`${user("u1", "first", "2026-11-06T20:00:00.000Z")}\n${assistant("a1", "msg_1", "ok", "2026-11-06T20:00:01.000Z")}\n${user("u2", "second", "2026-11-06T20:00:02.000Z")}\n${last.slice(0, Math.floor(last.length / 2))}`,
	);
	const first = await open(root);
	const summary = await carryClaudeSession(first.harness, first.conversation, session, root, classify, BACKGROUND_CONTEXT);
	assert.deepEqual(summary.carried, { "pi.user": 2, "pi.assistant": 1 });
	assert.deepEqual(summary.runtimeReasons, {});

	writeFileSync(
		session,
		`${user("u1", "first", "2026-11-06T20:00:00.000Z")}\n${assistant("a1", "msg_1", "ok", "2026-11-06T20:00:01.000Z")}\n${user("u2", "second", "2026-11-06T20:00:02.000Z")}\n${last}\n`,
	);
	const again = await carryClaudeSession(first.harness, first.conversation, session, root, classify, BACKGROUND_CONTEXT);
	assert.equal(again.alreadyCarried, 3);
	assert.deepEqual(again.carried, { "pi.user": 1 });
	const view = await first.conversation.context(BACKGROUND_CONTEXT);
	const texts = view.messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content));
	assert.equal(texts.length, 3);
	assert.equal(texts.filter((t) => t.includes("and the third thing")).length, 1);
	const third = await carryClaudeSession(first.harness, first.conversation, session, root, classify, BACKGROUND_CONTEXT);
	assert.deepEqual(third.carried, {});
});

test("an unparseable line mid-file is kept as data with its raw text, and the carry continues", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-f7-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	writeFileSync(session, `${user("u1", "first", "2026-11-06T20:00:00.000Z")}\n{"type":"user", garbage here\n`);
	appendFileSync(session, `${user("u2", "after the garbage", "2026-11-06T20:00:02.000Z")}\n${assistant("a1", "msg_1", "done", "2026-11-06T20:00:03.000Z")}\n`);
	const first = await open(root);
	const summary = await carryClaudeSession(first.harness, first.conversation, session, root, classify, BACKGROUND_CONTEXT);
	assert.deepEqual(summary.carried, { "pi.user": 2, "throughline.carried-claude-record": 1, "pi.assistant": 1 });
	assert.deepEqual(summary.runtimeReasons, { unparseable: 1 });
	const held = (await first.conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT)).items.filter((e) => e.kind === "throughline.carried-claude-record");
	assert.equal(held.length, 1);
	assert.equal((held[0]!.data as { text?: string }).text, '{"type":"user", garbage here');
	const view = await first.conversation.context(BACKGROUND_CONTEXT);
	assert.ok(JSON.stringify(view.messages).includes("after the garbage"));
});
