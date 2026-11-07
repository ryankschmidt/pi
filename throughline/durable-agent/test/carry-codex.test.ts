import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { transformMessages } from "../../../packages/ai/src/api/transform-messages.ts";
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

// One record per line of a subagent rollout: an incoming task from its parent, a <skill> block, a typed shell command, a
// reasoning item with an event record before its call, an outgoing report, then (second part) a compaction.
const at = (n: number) => `2026-11-05T10:00:${String(n).padStart(2, "0")}.000Z`;
const subagentPart1 = [
	{ type: "session_meta", payload: { id: "t-2", forked_from_id: "t-parent", source: { subagent: { thread_spawn: { agent_path: "/root/worker" } } } } },
	{ type: "turn_context", payload: { model: "gpt-6.1-sol" } },
	{ type: "response_item", payload: { type: "agent_message", id: "amsg_1", author: "/root", recipient: "/root/worker", content: [{ type: "input_text", text: "Message Type: NEW_TASK\nTask name: /root/worker\nSender: /root\nPayload:\n" }, { type: "encrypted_content", encrypted_content: "ENC0123456789" }] } },
	{ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<skill>\nname: design-concept\n</skill>" }] } },
	{ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<user_shell_command>\nls -la\n</user_shell_command>" }] } },
	{ type: "response_item", payload: { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "checking" }], encrypted_content: "gAAAA-enc" } },
	{ type: "event_msg", payload: { type: "item_completed", item: { type: "Reasoning" } } },
	{ type: "response_item", payload: { type: "function_call", id: "fc_1", name: "exec_command", namespace: "functions", arguments: '{"cmd":"ls"}', call_id: "call_9" } },
	{ type: "response_item", payload: { type: "function_call_output", call_id: "call_9", output: "x.txt" } },
	{ type: "response_item", payload: { type: "agent_message", id: "amsg_2", author: "/root/worker", recipient: "/root", content: [{ type: "input_text", text: "Message Type: MESSAGE\nTask name: /root\nSender: /root/worker\nPayload:\n" }, { type: "encrypted_content", encrypted_content: "ENCREPORT" }] } },
];
const subagentPart2 = [
	{
		type: "compacted",
		payload: {
			message: "summary of earlier work",
			replacement_history: [
				{ type: "message", role: "user", content: [{ type: "input_text", text: "summary of earlier work" }] },
				{ type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n<cwd>/tmp</cwd>\n</environment_context>" }] },
			],
		},
	},
	{ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "continue please" }] } },
];
const jsonl = (records: object[], from: number) => records.map((r, i) => `${JSON.stringify({ timestamp: at(from + i), ...r })}\n`).join("");

test("a subagent rollout keeps agent messages in context, replays reasoning on the Codex model, and resumes from a compaction", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-codex-sub-"));
	roots.push(root);
	const session = join(root, "rollout.jsonl");
	writeFileSync(session, jsonl(subagentPart1, 0));
	const first = await open(root);
	const summary = await carryCodexSession(first.harness, first.conversation, session, root, fakeJev, BACKGROUND_CONTEXT);
	assert.deepEqual(summary.seat, { agentPath: "/root/worker", forkedFrom: "t-parent" });
	// M4: a subagent's task is its NEW_TASK agent message, so no user-role text is labelled as its opening task.
	assert.deepEqual(
		summary.decisions.map((d) => [d.line, d.verdict, d.by]),
		[
			[3, "injected", "runtime-prefix"],
			[4, "typed", "jev"],
		],
	);
	const view = await first.conversation.context(BACKGROUND_CONTEXT);
	// H1: the parent's order reaches the model as a marked user message; the seat's own report as its assistant text.
	assert.deepEqual(
		view.messages.map((m) => m.role),
		["user", "user", "user", "assistant", "toolResult", "assistant"],
	);
	const order = JSON.stringify(view.messages[0]!.content);
	assert.match(order, /<carried-agent-message author=\\"\/root\\" recipient=\\"\/root\/worker\\">/);
	assert.match(order, /NEW_TASK[\s\S]*payload encrypted by Codex \(13 bytes\)/);
	assert.match(JSON.stringify(view.messages[5]!.content), /carried-agent-message author=\\"\/root\/worker\\" recipient=\\"\/root\\"/);
	// H3: the <skill> block stays in context with a rule mark; the person's own shell command is not marked at all.
	assert.match(JSON.stringify(view.messages[1]!.content), /runtime text \(rule <skill>\); not typed by a person[\s\S]*design-concept/);
	assert.doesNotMatch(JSON.stringify(view.messages[2]!.content), /\[carried:/);
	// M2: the event record between the reasoning item and its call did not split the response.
	const assistant = view.messages[3] as unknown as { content: { type: string; id?: string; namespace?: string }[]; api: string; provider: string; model: string };
	assert.deepEqual(
		assistant.content.map((p) => p.type),
		["thinking", "toolCall"],
	);
	// M1: the call keeps its fc_ item id and namespace, and its result pairs with it.
	assert.deepEqual([assistant.content[1]!.id, assistant.content[1]!.namespace], ["call_9|fc_1", "functions"]);
	assert.equal((view.messages[4] as unknown as { toolCallId: string }).toolCallId, "call_9|fc_1");
	// H4: stamped as pi-ai's openai-codex provider, so a continuation on the same model keeps the encrypted reasoning.
	assert.deepEqual([assistant.provider, assistant.api, assistant.model], ["openai-codex", "openai-codex-responses", "gpt-6.1-sol"]);
	const codexModel = { provider: "openai-codex", api: "openai-codex-responses", id: "gpt-6.1-sol", input: ["text", "image"] } as unknown as Parameters<typeof transformMessages>[1];
	const replayed = transformMessages(view.messages as unknown as Parameters<typeof transformMessages>[0], codexModel);
	const thinking = (replayed[3]!.content as { type: string; thinkingSignature?: string }[]).find((p) => p.type === "thinking");
	assert.match(thinking?.thinkingSignature ?? "", /gAAAA-enc/);
	await first.harness.close(BACKGROUND_CONTEXT);

	// M3: a half-written last line is left for the next carry. H2: after a compaction the context is what Codex resumed from.
	appendFileSync(session, `${jsonl(subagentPart2, 10)}{"timestamp":"${at(12)}","type":"event_msg","payload":{"type":"tok`);
	const second = await open(root);
	const again = await carryCodexSession(second.harness, second.conversation, session, root, fakeJev, BACKGROUND_CONTEXT);
	assert.equal(again.tornLastLine, true);
	assert.equal(again.alreadyCarried, 10);
	assert.deepEqual(again.compactions, [{ line: 10, replacementItems: 2 }]);
	assert.equal(
		Object.values(again.sourceLines).reduce((a, b) => a + b, 0),
		2,
	);
	const resumed = await second.conversation.context(BACKGROUND_CONTEXT);
	const texts = resumed.messages.map((m) => JSON.stringify(m.content));
	assert.equal(resumed.messages.length, 3);
	assert.match(texts[0]!, /Codex compacted the conversation here \(source line 10\)/);
	assert.match(texts[1]!, /summary of earlier work/);
	assert.match(texts[2]!, /continue please/);
	assert.doesNotMatch(texts.join(""), /NEW_TASK|environment_context/);
	await second.harness.close(BACKGROUND_CONTEXT);
});

test("with no JEV answer the text stays an unmarked user message and the summary counts it", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-codex-nojev-"));
	roots.push(root);
	const session = join(root, "rollout.jsonl");
	copyFileSync(fixture, session);
	const { harness, conversation } = await open(root);
	const brokerDown: TypedClassifier = async (texts) => ({ probabilities: texts.map(() => null), requestIds: ["down-1"] });
	const summary = await carryCodexSession(harness, conversation, session, root, brokerDown, BACKGROUND_CONTEXT);
	assert.equal(summary.jev.unanswered, 1);
	assert.deepEqual(
		summary.decisions.filter((d) => d.line === 13).map((d) => [d.verdict, d.by, d.probability]),
		[["typed", "jev-unavailable", null]],
	);
	const view = await conversation.context(BACKGROUND_CONTEXT);
	const relay = JSON.stringify(view.messages.at(-1)!.content);
	assert.match(relay, /seatmail from worker-7/);
	assert.doesNotMatch(relay, /\[carried:/);
	await harness.close(BACKGROUND_CONTEXT);
});
