import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { carryCodexSession, type TypedClassifier } from "../src/carry-codex.ts";

const fixture = fileURLToPath(new URL("./fixtures/codex-rollout.jsonl", import.meta.url));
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

// Stands in for JEV: a relay message reads as not typed by a person, anything else as typed.
const asked: string[] = [];
const fakeJev: TypedClassifier = async (texts) => {
	asked.push(...texts);
	return { probabilities: texts.map((text) => (/seatmail/.test(text) ? 0.08 : 0.93)), requestIds: [`fake-${asked.length}`] };
};

test("a Codex rollout is carried: typed user text, reasoning, tool calls and outputs, images; relayed text stays in context marked", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-codex-test-"));
	roots.push(root);
	const session = join(root, "rollout.jsonl");
	copyFileSync(fixture, session);
	const first = await open(root);
	const summary = await carryCodexSession(first.harness, first.conversation, session, root, fakeJev, BACKGROUND_CONTEXT);
	assert.deepEqual(summary.carried, {
		"throughline.carried-record": 4,
		"throughline.carried-injected": 2,
		"pi.user": 2,
		"pi.assistant": 3,
		"pi.tool-result": 2,
	});
	// Every source line lands in exactly one entry.
	assert.equal(
		Object.values(summary.sourceLines).reduce((a, b) => a + b, 0),
		14,
	);
	// Code decided the developer and AGENTS.md messages (Pi supplies both again) and kept the opening task; JEV was asked
	// only about the relay, and its low score chose a mark, not removal.
	assert.deepEqual(asked, ["[seatmail from worker-7] build finished, results at /tmp/out.json"]);
	assert.deepEqual(
		summary.decisions.map((d) => [d.line, d.verdict, d.by, d.probability]),
		[
			[1, "resupplied", "developer-role", null],
			[2, "resupplied", "resupplied-by-pi", null],
			[4, "typed", "opening-task", null],
			[13, "injected", "jev", 0.08],
		],
	);

	const view = await first.conversation.context(BACKGROUND_CONTEXT);
	assert.deepEqual(
		view.messages.map((message) => message.role),
		["user", "assistant", "toolResult", "assistant", "toolResult", "assistant", "user"],
	);
	const text = JSON.stringify(view.messages);
	assert.doesNotMatch(text, /RUNTIME ENVELOPE|AGENTS\.md/);
	const relay = JSON.stringify(view.messages[6]!.content);
	assert.match(relay, /JEV p\(typed by a person\)=0\.08; may be software-generated/);
	assert.match(relay, /seatmail from worker-7\] build finished, results at \/tmp\/out\.json/);
	const userImage = (view.messages[0]!.content as { type: string; data?: string }[]).find((part) => part.type === "image");
	assert.equal(userImage?.data, "iVBORw0KGgo=");
	const call = (view.messages[1]!.content as { type: string; id?: string; name?: string; arguments?: unknown }[]).find((p) => p.type === "toolCall");
	assert.deepEqual([call?.id, call?.name, call?.arguments], ["call-1|fc-1", "shell", { command: ["ls"] }]);
	const toolImage = (view.messages[4]!.content as { type: string; mimeType?: string }[]).find((part) => part.type === "image");
	assert.equal(toolImage?.mimeType, "image/jpeg");
	const carriedFrom = JSON.parse(readFileSync(join(root, "carried-from.json"), "utf8"));
	assert.deepEqual([carriedFrom.kind, carriedFrom.path], ["codex", session]);
	await first.harness.close(BACKGROUND_CONTEXT);

	appendFileSync(
		session,
		`${JSON.stringify({ timestamp: "2026-11-04T09:35:00.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "later" }] } })}\n`,
	);
	const second = await open(root);
	const again = await carryCodexSession(second.harness, second.conversation, session, root, fakeJev, BACKGROUND_CONTEXT);
	assert.deepEqual(again.carried, { "pi.user": 1 });
	assert.equal(again.alreadyCarried, 14);
	await second.harness.close(BACKGROUND_CONTEXT);
});
