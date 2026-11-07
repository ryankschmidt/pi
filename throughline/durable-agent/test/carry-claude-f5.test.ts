import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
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

const fixture = fileURLToPath(new URL("./fixtures/claude-f5.jsonl", import.meta.url));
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

const classify: PersonClassifier = async (texts) => ({ requestId: "f5", noul: texts.map(() => 0.9) });

test("a rewound branch stays in the store as off-chain data; only the active chain reaches the model", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-f5-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	copyFileSync(fixture, session);
	const opened = await open(root);
	const summary = await carryClaudeSession(opened.harness, opened.conversation, session, root, classify, BACKGROUND_CONTEXT);
	assert.deepEqual(summary.runtimeReasons, { "off-chain": 2 });
	const view = await opened.conversation.context(BACKGROUND_CONTEXT);
	assert.deepEqual(
		view.messages.map((m) => [m.role, JSON.stringify(m.content).match(/start the task|ready|second try|answer to second try|first try/)?.[0]]),
		[
			["user", "start the task"],
			["assistant", "ready"],
			["user", "second try"],
			["assistant", "answer to second try"],
		],
	);
	const page = await opened.conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT);
	const offChain = page.items
		.filter((e) => e.kind === "throughline.carried-claude-record")
		.map((e) => e.data as { reason: string; text?: string; record: { uuid: string } })
		.sort((x, y) => x.record.uuid.localeCompare(y.record.uuid));
	assert.deepEqual(
		offChain.map((d) => [d.record.uuid, d.reason]),
		[
			["a2", "off-chain"],
			["u2", "off-chain"],
		],
	);
	assert.equal(offChain[1]!.text, "first try");
	assert.equal(JSON.stringify(offChain[0]!.record).includes("answer to first try"), true);
	await opened.harness.close(BACKGROUND_CONTEXT);
});
