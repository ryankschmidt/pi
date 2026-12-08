// Who sent a message that T3 Code hands the RPC program (src/rpc.ts), read from the message's own text. T3 Code knows
// the sender when the message is made (createdBy, creationSource, senderThreadId, scheduledTaskId), and Pi's RPC carries
// only the text, so the text is all that reaches here. Tested on real messages and against upstream's own code
// (test/t3code-sender.test.ts).

export type T3CodeSender = { by: "user" | "agent" | "system"; source: string; threadId: string | null; scheduledTaskId: string | null; messageId: null };

const sender = (by: T3CodeSender["by"], source: string, threadId: string | null = null, scheduledTaskId: string | null = null): T3CodeSender => ({ by, source, threadId, scheduledTaskId, messageId: null });

/**
 * Who sent a message, read from the line T3 Code itself puts before the text of a message nobody typed
 * (withMessageSenderNote, packages/contracts/src/orchestrationV2.ts lines 725 to 748 at upstream 1432414a5d). With no
 * such line a person typed the message in one of T3 Code's apps; T3 Code does not say which, and it is recorded as
 * "web", the source Live Ledger counts as Ryan. One case reads wrong: T3 Code leaves the line off a message that starts
 * with a slash or skill command, whoever sent it.
 *
 * T3 Code's server also writes messages of its own and puts no line before them (createdBy "agent", creationSource
 * "server"). Two kinds are known by how they begin:
 *
 * - After a restart or a lost Pi process (apps/server/src/orchestration-v2/RestartContinuation.ts, CONTINUE_PROMPT, and
 *   RestartBackgroundNote.ts, restartCancelledBackgroundWorkNote). Until Dec 8, 2026, 3:17 AM PST they were recorded as
 *   typed by a person: the restart test of 2:35 AM that day left T3 Code's "Continue where you left off." in the store
 *   as Ryan's message. Recorded as the system's.
 * - When a delegated task finishes or asks its parent a question (Orchestrator.ts delegatedCompletionWakeDetail,
 *   ProviderContinuationService.ts delegatedCompletionText, DelegatedTaskQuestionReactor.ts). Every one begins
 *   "Delegated task" or "Delegated tasks" and the task's id. Until Dec 8, 2026, 8:15 AM PST they were recorded as typed
 *   by a person: nine results in thread 158a6648's store that morning, which Live Ledger then listed as Ryan's and the
 *   agent program recorded as work Ryan asked for. Recorded as T3 Code's own record has them, an agent's from the
 *   server: the pair work.ts reads as a delegated child's result (settleDelegationMessage) and, with no thread named,
 *   does not record as work owed (owedFrom).
 *
 * Still recorded as typed, because nothing in their text tells them from a person's: T3 Code's "Continue where you left
 * off." after a usage limit, the text of a pull request monitor's or background task's wake, and a workflow's prompt.
 */
export function senderOf(text: string): T3CodeSender {
	const first = text.split("\n", 1)[0] ?? "";
	const fromThread = /^\[T3 Code: the agent in T3 thread "([^"]+)"(?: on linked environment "[^"]+")? sent this message/.exec(first);
	if (fromThread) return sender("agent", "mcp", fromThread[1]!);
	const fromTask = /^\[T3 Code: scheduled task "([^"]+)" sent this prompt/.exec(first);
	if (fromTask) return sender("system", "scheduled-task", null, fromTask[1]!);
	if (first.startsWith("[T3 Code: this message came through T3 Code's tools")) return sender("agent", "mcp");
	if (first.startsWith("Continue where you left off. Your last turn was cut short") || /^Note: (the agent runtime process exited|the T3 server restarted), and this background work was cancelled/.test(first)) return sender("system", "t3code-restart");
	if (/^Delegated tasks? node:delegated-task:\S/.test(first)) return sender("agent", "server");
	return sender("user", "web");
}
