// Proof that `senderOf` (src/t3code-sender.ts) reads who sent a message as T3 Code's own record has it: on the nine real
// results of delegated tasks from thread 158a6648 of the new T3 Code (test/fixtures/t3code-delegated-results.json, Dec 8,
// 2026, each stored that morning as typed by a person), and on what upstream's own code puts before a message nobody
// typed. The upstream checks read the T3 Code checkout the new install is built from (T3CODE_CHECKOUT, else
// ~/throughline/t3code); they are skipped, and say so, where that checkout is absent, as on the tower.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { senderOf, type T3CodeSender } from "../src/t3code-sender.ts";

const here = dirname(fileURLToPath(import.meta.url));
const real = JSON.parse(readFileSync(join(here, "fixtures/t3code-delegated-results.json"), "utf8")) as {
	messages: { store_entry: number; stored_sender: { by: string; source: string }; first_line: string }[];
};
type UpstreamMessage = { createdBy: "user" | "agent" | "system"; creationSource: "web" | "mobile" | "mcp" | "provider" | "server"; scheduledTaskId?: string; senderThreadId?: string; linkedSender?: { threadId: string; environmentId: string } };
const UPSTREAM = process.env.T3CODE_CHECKOUT ?? "/Users/Admin/throughline/t3code";
const upstreamFile = join(UPSTREAM, "packages/contracts/src/orchestrationV2.ts");
const upstream = existsSync(upstreamFile) ? ((await import(upstreamFile)) as { withMessageSenderNote(message: UpstreamMessage, text: string): string }) : undefined;
const skip = upstream === undefined ? `no T3 Code checkout at ${UPSTREAM}` : false;

const from = (by: T3CodeSender["by"], source: string, threadId: string | null = null, scheduledTaskId: string | null = null): T3CodeSender => ({ by, source, threadId, scheduledTaskId, messageId: null });
const TASK = "node:delegated-task:command%3Amcp%3Af243fbe2-59da-44fb-a8d6-d076c31c8b94%3Adelegate-task%3Ad1f8542b-3eb6-4a97-89a5-ab27e21b2be7";

test("the nine real results of delegated tasks, each stored as typed by a person on Dec 8, 2026, are an agent's from the server", () => {
	assert.equal(real.messages.length, 9);
	for (const message of real.messages) {
		assert.deepEqual(message.stored_sender, { by: "user", source: "web" }, `entry ${message.store_entry} as it was stored`);
		assert.deepEqual(senderOf(`${message.first_line}\nThe child's answer.`), from("agent", "server"), `entry ${message.store_entry}`);
	}
});

test("each message T3 Code writes itself is known by how it begins, and a person's message that begins alike stays theirs", () => {
	const rows: [string, T3CodeSender][] = [
		// ProviderContinuationService.ts delegatedCompletionText, one task and several.
		[`Delegated task ${TASK} reached a terminal state. Use task_status with taskId ${TASK} to read the result.`, from("agent", "server")],
		[`Delegated tasks ${TASK}, ${TASK} reached terminal states. Use task_status with each taskId to read the results.`, from("agent", "server")],
		// DelegatedTaskQuestionReactor.ts, both situations.
		[`Delegated task ${TASK} asked a question and is still working. Read it with t3_pending_request action read.`, from("agent", "server")],
		[`Delegated task ${TASK} is blocked on a question and cannot continue until it is answered.`, from("agent", "server")],
		// RestartContinuation.ts and RestartBackgroundNote.ts.
		["Continue where you left off. Your last turn was cut short by a restart.", from("system", "t3code-restart")],
		["Note: the T3 server restarted, and this background work was cancelled: a build.", from("system", "t3code-restart")],
		["Note: the agent runtime process exited, and this background work was cancelled: a build.", from("system", "t3code-restart")],
		// A person's.
		["Delegated task lists are fine with me.", from("user", "web")],
		["Delegated tasks should be smaller.", from("user", "web")],
		["Continue where you left off.", from("user", "web")],
		["[Assistant quote](t3-citation://v1/a/b/c?text=x&comment=Delegated+task+node%3Adelegated-task%3Ax) and my words", from("user", "web")],
		["", from("user", "web")],
	];
	for (const [text, sender] of rows) assert.deepEqual(senderOf(text), sender, text.slice(0, 80));
});

test("upstream's own code: the line it writes for each kind of sender is read back as that sender, and a server message is still known by how it begins", { skip }, () => {
	const note = upstream!.withMessageSenderNote;
	const rows: [UpstreamMessage, string, T3CodeSender][] = [
		[{ createdBy: "user", creationSource: "web" }, "Ryan's words", from("user", "web")],
		[{ createdBy: "user", creationSource: "mobile" }, "Ryan's words", from("user", "web")],
		[{ createdBy: "agent", creationSource: "mcp", senderThreadId: "thread-1" }, "an agent's words", from("agent", "mcp", "thread-1")],
		[{ createdBy: "agent", creationSource: "mcp", linkedSender: { threadId: "thread-2", environmentId: "environment-1" } }, "an agent's words", from("agent", "mcp", "thread-2")],
		[{ createdBy: "agent", creationSource: "mcp" }, "an agent's words", from("agent", "mcp")],
		[{ createdBy: "system", creationSource: "server", scheduledTaskId: "task-9" }, "a scheduled prompt", from("system", "scheduled-task", null, "task-9")],
		// The day upstream writes a line of its own before a server message, this row fails and says so.
		[{ createdBy: "agent", creationSource: "server" }, `${real.messages[0]!.first_line}\nThe child's answer.`, from("agent", "server")],
	];
	for (const [message, text, sender] of rows) assert.deepEqual(senderOf(note(message, text)), sender, `${message.createdBy} from ${message.creationSource}`);
});
