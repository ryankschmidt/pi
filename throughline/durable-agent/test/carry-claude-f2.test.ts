import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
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

const fixture = fileURLToPath(new URL("./fixtures/claude-f2.jsonl", import.meta.url));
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

const classify: PersonClassifier = async (texts) => ({ requestId: "f2", noul: texts.map(() => 0.9) });

function textOf(message: { content: unknown }): string {
	const content = message.content;
	if (typeof content === "string") return content;
	return (content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("");
}

test("a compacted Claude session carries the summary as the live context and keeps pre-boundary entries in the store", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-f2-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	copyFileSync(fixture, session);
	const opened = await open(root);
	const summary = await carryClaudeSession(opened.harness, opened.conversation, session, root, classify, BACKGROUND_CONTEXT);
	assert.equal(summary.carried["pi.compaction"], 1);

	const view = await opened.conversation.context(BACKGROUND_CONTEXT);
	const texts = view.messages.map((m) => [m.role, textOf(m as { content: unknown })]);
	assert.equal(texts[0]![0], "user");
	assert.match(texts[0]![1]!, /^This session is being continued from a previous conversation/);
	assert.doesNotMatch(JSON.stringify(texts), /pre-boundary/);
	assert.deepEqual(texts.slice(-2), [
		["user", "post-boundary question"],
		["assistant", "post-boundary answer"],
	]);
	assert.equal(texts.length, 3);

	const page = await opened.conversation.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT);
	const kept = page.items
		.filter((e) => e.kind === "pi.user" || e.kind === "pi.assistant")
		.map((e) => textOf(e.model![0] as { content: unknown }));
	assert.deepEqual(kept.slice(0, 4), [
		"pre-boundary question one",
		"pre-boundary answer one",
		"pre-boundary question two",
		"pre-boundary answer two",
	]);
	const compaction = page.items.find((e) => e.kind === "pi.compaction")!;
	assert.deepEqual(compaction.data, { reason: "threshold", claudeUuid: "c1", compactMetadata: { trigger: "auto", preTokens: 170000 } });
	assert.ok(
		page.items.some(
			(e) => e.kind === "throughline.carried-claude-record" && (e.data as { record?: { uuid?: string } }).record?.uuid === "b1",
		),
	);
	await opened.harness.close(BACKGROUND_CONTEXT);
});

test("with two compactions in one file the last one decides the live context", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-f2-twice-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	copyFileSync(fixture, session);
	const lines = [
		{ type: "system", subtype: "compact_boundary", uuid: "b2", parentUuid: null, logicalParentUuid: "q2", isSidechain: false, timestamp: "2026-11-06T20:00:08.000Z", compactMetadata: { trigger: "manual", preTokens: 90000 } },
		{ type: "user", uuid: "c2", parentUuid: "b2", isSidechain: false, isCompactSummary: true, timestamp: "2026-11-06T20:00:09.000Z", message: { role: "user", content: "This session is being continued from a previous conversation. Second summary." } },
		{ type: "user", uuid: "r1", parentUuid: "c2", isSidechain: false, timestamp: "2026-11-06T20:00:10.000Z", message: { role: "user", content: "after the second compaction" } },
	];
	appendFileSync(session, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
	const opened = await open(root);
	const summary = await carryClaudeSession(opened.harness, opened.conversation, session, root, classify, BACKGROUND_CONTEXT);
	assert.equal(summary.carried["pi.compaction"], 2);
	const view = await opened.conversation.context(BACKGROUND_CONTEXT);
	const texts = view.messages.map((m) => textOf(m as { content: unknown }));
	assert.deepEqual(texts, ["This session is being continued from a previous conversation. Second summary.", "after the second compaction"]);
	const page = await opened.conversation.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT);
	const reasons = page.items.filter((e) => e.kind === "pi.compaction").map((e) => (e.data as { reason: string }).reason);
	assert.deepEqual(reasons, ["threshold", "manual"]);
	await opened.harness.close(BACKGROUND_CONTEXT);
});
