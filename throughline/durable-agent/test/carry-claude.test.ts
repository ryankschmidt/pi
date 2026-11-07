import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { carryClaudeSession, type PersonClassifier, runtimeMark, runtimeReason } from "../src/carry-claude.ts";

const fixture = fileURLToPath(new URL("./fixtures/claude-session.jsonl", import.meta.url));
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

// Stands in for JEV: a relay line reads as software-made, anything else as typed by a person.
const asked: string[] = [];
const classify: PersonClassifier = async (texts) => {
	asked.push(...texts.map((t) => t.text));
	return { requestId: "fixture", noul: texts.map((t) => (t.text.startsWith("[relay") ? 0.1 : 0.9)) };
};

test("structure decides injections without JEV; only unmarked user text is asked", () => {
	assert.equal(runtimeReason("<system-reminder>x</system-reminder>"), "system-reminder");
	assert.equal(runtimeReason("<task-notification>x"), "task-notification");
	assert.equal(runtimeReason("Stop hook feedback:\nx"), "hook-feedback");
	assert.equal(runtimeReason("<teammate-message teammate_id=\"a\">x"), "teammate-message");
	assert.equal(runtimeReason("please fix it"), null);
});

test("a Claude Code session is carried: typed text, merged assistant messages, tool results, images, injections as data", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-test-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	copyFileSync(fixture, session);
	const first = await open(root);
	const summary = await carryClaudeSession(first.harness, first.conversation, session, root, classify, BACKGROUND_CONTEXT);
	assert.deepEqual(asked, [
		"look at this screenshot and fix the test",
		"[relay from worker-7] build finished, 12 tests passed",
		"also update the readme while you are there",
	]);
	assert.deepEqual(summary.carried, {
		"throughline.carried-claude-record": 8,
		"pi.user": 3,
		"pi.assistant": 2,
		"pi.tool-result": 1,
	});
	assert.deepEqual(summary.runtimeReasons, {
		"record:file-history-snapshot": 1,
		"system-reminder": 1,
		meta: 1,
		"task-notification": 2,
		sidechain: 1,
		"record:system": 1,
		"record:attachment": 1,
	});
	assert.equal(summary.images, 1);
	assert.deepEqual(
		summary.decisions.map((d) => [d.verdict, d.noul]),
		[
			["person", 0.9],
			["runtime", 0.1],
			["person", 0.9],
		],
	);
	const view = await first.conversation.context(BACKGROUND_CONTEXT);
	assert.deepEqual(
		view.messages.map((m) => m.role),
		["user", "assistant", "toolResult", "user", "assistant", "user"],
	);
	const assistant = view.messages[1]!.content as { type: string }[];
	assert.deepEqual(
		assistant.map((p) => p.type),
		["thinking", "toolCall"],
	);
	const userText = JSON.stringify(view.messages[0]);
	assert.doesNotMatch(userText, /system-reminder/);
	assert.match(userText, /iVBORw0KGgo=/);
	assert.match(JSON.stringify(view.messages[2]), /"toolName":"Bash"/);
	// A message typed while the agent was busy (a queued_command attachment) reaches the model as the person's message.
	assert.match(JSON.stringify(view.messages[5]), /update the readme/);
	assert.doesNotMatch(JSON.stringify(view.messages), /subagent turn|task-notification/);
	// A JEV "runtime" verdict never drops text: the relay stays in context, marked with its probability.
	assert.match(JSON.stringify(view.messages), /\[carried: JEV p\(typed by a person\)=0\.10; may be software-generated\]\\n\[relay from worker-7\]/);
	await first.harness.close(BACKGROUND_CONTEXT);

	appendFileSync(
		session,
		`${JSON.stringify({ type: "user", uuid: "u9", isSidechain: false, timestamp: "2026-11-06T20:01:00.000Z", message: { role: "user", content: "later" } })}\n`,
	);
	const second = await open(root);
	const again = await carryClaudeSession(second.harness, second.conversation, session, root, classify, BACKGROUND_CONTEXT);
	assert.deepEqual(again.carried, { "pi.user": 1 });
	assert.equal(again.alreadyCarried, 14);
	await second.harness.close(BACKGROUND_CONTEXT);
});

test("a compiled kickoff JEV scores as software-made stays in model context with a visible mark and its probability", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-kickoff-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	const kickoff = "Continue as the rewound seat. Read the handoff at /x/Handoff.md, then resume at step 4 of the plan.";
	writeFileSync(
		session,
		`${JSON.stringify({ type: "user", uuid: "k1", isSidechain: false, timestamp: "2026-11-06T20:00:00.000Z", message: { role: "user", content: kickoff } })}\n`,
	);
	const opened = await open(root);
	const scored: PersonClassifier = async (texts) => ({ requestId: "kickoff", noul: texts.map(() => 0.2) });
	const summary = await carryClaudeSession(opened.harness, opened.conversation, session, root, scored, BACKGROUND_CONTEXT);
	assert.deepEqual(summary.carried, { "pi.user": 1 });
	assert.deepEqual(summary.runtimeReasons, {});
	assert.deepEqual(
		summary.decisions.map((d) => [d.verdict, d.noul]),
		[["runtime", 0.2]],
	);
	const view = await opened.conversation.context(BACKGROUND_CONTEXT);
	assert.equal(view.messages.length, 1);
	assert.equal(view.messages[0]!.role, "user");
	const parts = view.messages[0]!.content as { type: string; text?: string }[];
	assert.equal(parts[0]!.text, `${runtimeMark(0.2)}${kickoff}`);
	assert.ok(parts[0]!.text!.startsWith("[carried: JEV p(typed by a person)=0.20; may be software-generated]\n"));
	const page = await opened.conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT);
	const user = page.items.find((e) => e.kind === "pi.user")!.data as { jevMarked?: { noul: number; requestId: string }[] };
	assert.deepEqual(
		user.jevMarked?.map((d) => [d.noul, d.requestId]),
		[[0.2, "kickoff"]],
	);
	await opened.harness.close(BACKGROUND_CONTEXT);
});

test("when JEV cannot answer, unmarked text is kept as the person's message and marked jev-unavailable", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-down-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	copyFileSync(fixture, session);
	const opened = await open(root);
	const down: PersonClassifier = async () => {
		throw new Error("broker unreachable");
	};
	const summary = await carryClaudeSession(opened.harness, opened.conversation, session, root, down, BACKGROUND_CONTEXT);
	assert.deepEqual(
		summary.decisions.map((d) => [d.verdict, d.source]),
		[
			["person", "jev-unavailable"],
			["person", "jev-unavailable"],
			["person", "jev-unavailable"],
		],
	);
	assert.equal(summary.carried["pi.user"], 3);
	await opened.harness.close(BACKGROUND_CONTEXT);
});
