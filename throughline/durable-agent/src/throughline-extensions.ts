// ThroughLine's parts of every Pi Durable agent, in Durable form (map v3 section 4, rows 4-4 to 4-6):
//   - approvals: a beforeTool hook that asks the connected client a keyed question and waits for its answer; the
//     answer is stored in the tool task's memo before the client is told it matched, so a rerun never asks again;
//   - ThroughLine's tools, one Durable tool per tool ThroughLine lists, deferred behind tool_search except the three
//     T3 keeps direct; each call travels over the program's own link and ThroughLine's server makes it;
//   - ThroughLine's orchestration instructions as one section.
// They replace T3 Code's injected coding-agent extension (packages/provider-pi/src/server/mcpExtensionSource.ts in
// the ThroughLine fork), keeping its rules: full access asks nothing, read-only tools pass, auto-accept-edits passes
// edit and write, and a declined call is blocked with "<tool> was declined in ThroughLine."

import type { Context } from "@earendil-works/chord/context";
import { awaitWithContext } from "@earendil-works/chord/context";
import {
	type ConversationId,
	defineDoc,
	defineExtension,
	defineTool,
	type Extension,
	type Harness,
	hook,
	type JsonObject,
	section,
	type ToolExecutionApi,
	ToolTask,
	type Tx,
} from "@earendil-works/pi-durable";
import { delegationAnswer, recordDelegation, settleDelegation } from "./work.ts";

export type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "tool_search"]);
const FILE_CHANGE_TOOLS = new Set(["edit", "write"]);
/** Names the agent sees for ThroughLine's tools; ThroughLine maps them to the stock screen's names. */
export const TOOL_PREFIX = "throughline__";
const DIRECT_TOOLS = new Set(["orchestrator_capabilities", "delegate_task", "task_status"]);
/** The tool task's memo holding the client's decision on its call; a hook and its task share memos. */
const APPROVAL_MEMO = "throughline.approval";

/**
 * A conversation's permission mode, as ThroughLine last sent it in `configure`: stored with the conversation, because
 * one program serves a thread and its forks, each with its own mode, and a call resumed after a restart is decided
 * before any client has configured anything. A rewind's fork keeps its thread's mode: the program writes it in the
 * fork's creating commit (`carryThreadSettings`), because Pi Durable's own fork rule reads the conversation that owns
 * the fork entry, which after a rewind is an older branch. A fork for another thread takes none: that thread's first
 * turn sets its own, and until then it asks.
 */
export const RuntimeModeDoc = defineDoc<{ mode: RuntimeMode | null }>({
	kind: "throughline.runtime-mode",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: () => true,
	initial: () => ({ mode: null }),
});

/**
 * Tools the user accepted "for the session" in one conversation. Stored with the conversation: a thread and the threads
 * forked from it share a store, and an approval given in one must never open the tool in another. A rewind's fork
 * keeps its thread's list (`carryThreadSettings`); a fork for another thread starts with none.
 */
export const ConversationApprovals = defineDoc<{ tools: string[] }>({
	kind: "throughline.conversation-approvals",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: () => true,
	initial: () => ({ tools: [] }),
});

/**
 * What a rewind's fork keeps of its thread, written in the fork's creating commit: the permission mode and the session
 * approvals of the conversation it is made from. Returns the writer for `forkConversation` (rewind.ts).
 */
export async function carryThreadSettings(harness: Pick<Harness, "snapshot">, from: ConversationId, context: Context): Promise<(tx: Tx, id: number) => Promise<void>> {
	const mode = (await harness.snapshot(RuntimeModeDoc, from, context))?.mode ?? null;
	const tools = (await harness.snapshot(ConversationApprovals, from, context))?.tools ?? [];
	return async (tx, id) => {
		if (mode !== null) (await tx.doc(RuntimeModeDoc, id as ConversationId)).mode = mode;
		if (tools.length > 0) (await tx.doc(ConversationApprovals, id as ConversationId)).tools = [...tools];
	};
}

/**
 * Which of ThroughLine's tools pass approvals as read-only in one conversation: the ones its own thread's tool list
 * marks so, as `configure` last brought it. Kept per conversation because the threads of a store share one tool
 * registry, and one thread's list must never decide what another thread is asked about. A conversation with no record
 * (not configured since this record exists, or just forked) is asked about every ThroughLine tool.
 */
export const ConversationReadOnlyTools = defineDoc<{ tools: string[] }>({
	kind: "throughline.conversation-read-only-tools",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: () => true,
	initial: () => ({ tools: [] }),
});

export type ApprovalQuestion = {
	/** The conversation whose tool call asks; ThroughLine shows the question in that conversation's thread. */
	conversationId: number;
	/** The tool call's id: stable across restarts, so a re-asked question reattaches to the same card. */
	key: string;
	tool: string;
	title: string;
	message: string;
};
export type ApprovalAnswer = "accept" | "acceptForSession" | "decline" | "cancel";
/** Stores the decision with the call it decided and returns the stored one (the first stored wins). */
export type RecordAnswer = (answer: ApprovalAnswer) => Promise<ApprovalAnswer>;

type Waiting = {
	readonly question: ApprovalQuestion;
	readonly record: RecordAnswer;
	readonly decided: Promise<ApprovalAnswer>;
	readonly resolve: (answer: ApprovalAnswer) => void;
	waiters: number;
};

/**
 * The program's side of approvals. `ask` sends the question to the connected client and waits for an `answer` with
 * the same key, or for its run to stop. Nothing is kept for a key nobody asks: the question lives only while its tool
 * task waits, and a task stopped by a close or a crash asks again when it runs again.
 */
export class Approvals {
	/** The mode of a conversation of the store's own thread that ThroughLine has not configured yet (the program's `--runtime-mode`). */
	mode: RuntimeMode = "approval-required";
	/** The program's own read-only tools (the image tools, search_history, the tool modules'); never ThroughLine's, which are each conversation's own (`ConversationReadOnlyTools`). */
	readOnly: ReadonlySet<string> = new Set();
	readonly #pending = new Map<string, Waiting>();
	/**
	 * Tools accepted for the session before approvals were kept per conversation (the store-wide document
	 * `throughline.session-approvals`, read and no longer written). They stay accepted in the store's own thread only.
	 */
	readonly #storeWide = new Set<string>();
	/** Whether a conversation belongs to the store's own thread; set by the program (threads.ts). */
	ownThread: (conversationId: number) => boolean = () => true;
	#send: ((question: ApprovalQuestion) => void) | undefined;

	connect(send: (question: ApprovalQuestion) => void): void {
		this.#send = send;
		for (const { question } of this.#pending.values()) send(question);
	}

	/** A tool accepted for the session under the old store-wide record; restored by the program from that document. */
	allowForSession(tool: string): void {
		this.#storeWide.add(tool);
	}

	/**
	 * `accepted`: the tools accepted for the session in the asking conversation (`ConversationApprovals`); `readOnly`:
	 * the ThroughLine tools that conversation's own thread lists as read-only (`ConversationReadOnlyTools`).
	 */
	needsApproval(tool: string, mode: RuntimeMode = this.mode, accepted: readonly string[] = [], conversationId?: number, readOnly: readonly string[] = []): boolean {
		if (mode === "full-access") return false;
		if (READ_ONLY_TOOLS.has(tool) || this.readOnly.has(tool) || readOnly.includes(tool)) return false;
		if (mode === "auto-accept-edits" && FILE_CHANGE_TOOLS.has(tool)) return false;
		if (accepted.includes(tool)) return false;
		return !(this.#storeWide.has(tool) && (conversationId === undefined || this.ownThread(conversationId)));
	}

	/** Ask the client: ends with the stored decision, or rejects when `context` is aborted (a close or an abort). */
	ask(question: ApprovalQuestion, record: RecordAnswer, context: Context): Promise<ApprovalAnswer> {
		let entry = this.#pending.get(question.key);
		if (entry === undefined) {
			let resolve: (answer: ApprovalAnswer) => void = () => undefined;
			const decided = new Promise<ApprovalAnswer>((settle) => {
				resolve = settle;
			});
			entry = { question, record, decided, resolve, waiters: 0 };
			this.#pending.set(question.key, entry);
			this.#send?.(question);
		}
		const waiting = entry;
		waiting.waiters += 1;
		return awaitWithContext(waiting.decided, context).finally(() => {
			waiting.waiters -= 1;
			// A stopped run takes its question with it; its rerun asks again.
			if (waiting.waiters === 0 && this.#pending.get(question.key) === waiting) this.#pending.delete(question.key);
		});
	}

	/** The questions `conversationId` is asking now; the program names them in its answer to a `watch` of that conversation. */
	asking(conversationId: number): ApprovalQuestion[] {
		return [...this.#pending.values()].map(({ question }) => question).filter((question) => question.conversationId === conversationId);
	}

	/**
	 * What the agent waits on now: each approval question still unanswered, with the tool, its call id (the question's
	 * key) and the title and message ThroughLine shows; with a conversation, only that conversation's. Read only; the
	 * read socket's status reports it.
	 */
	waiting(conversationId?: number): { tool: string; call_id: string; title: string; message: string }[] {
		return [...this.#pending.values()]
			.filter(({ question }) => conversationId === undefined || question.conversationId === conversationId)
			.map(({ question }) => ({ tool: question.tool, call_id: question.key, title: question.title, message: question.message }));
	}

	/**
	 * The client's answer: the question it answered, once the decision is stored with its call, and the decision stored
	 * (the first stored wins); undefined when nothing asks that key. `accepted` runs before the waiting call goes on, so
	 * a tool accepted for the session is stored with its conversation before that conversation's next call is decided.
	 */
	async answer(key: string, answer: ApprovalAnswer, accepted?: (question: ApprovalQuestion) => Promise<void>): Promise<{ question: ApprovalQuestion; decided: ApprovalAnswer } | undefined> {
		const entry = this.#pending.get(key);
		if (entry === undefined) return undefined;
		const decided = await entry.record(answer);
		if (decided === "acceptForSession") await accepted?.(entry.question);
		entry.resolve(decided);
		return { question: entry.question, decided };
	}
}

function summary(args: unknown): string {
	if (args && typeof args === "object") {
		const record = args as Record<string, unknown>;
		for (const key of ["command", "path", "file_path", "pattern", "url"]) {
			if (typeof record[key] === "string") return String(record[key]).slice(0, 2000);
		}
	}
	const text = JSON.stringify(args ?? {});
	return text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
}

/**
 * The approvals hook. The decision lives in the tool task's memo: the hook runs before the call's intent is stored, so
 * a call stopped while it waits runs this hook again on resume and asks again, and a call already decided never asks.
 */
export function createApprovalsExtension(approvals: Approvals): Extension {
	return defineExtension({
		name: "throughline-approvals",
		hooks: [
			hook(ToolTask, {
				beforeTool: async (call, api, context) => {
					// A conversation ThroughLine has not configured yet: the store's own thread starts in the program's mode (its
					// `--runtime-mode`, which ThroughLine passes only for that thread); a forked thread's asks.
					const mode =
						(await api.snapshot(RuntimeModeDoc, api.conversationId, context))?.mode ??
						(approvals.ownThread(Number(api.conversationId)) ? approvals.mode : "approval-required");
					const accepted = (await api.snapshot(ConversationApprovals, api.conversationId, context))?.tools ?? [];
					const readOnly = call.name.startsWith(TOOL_PREFIX) ? ((await api.snapshot(ConversationReadOnlyTools, api.conversationId, context))?.tools ?? []) : [];
					if (!approvals.needsApproval(call.name, mode, accepted, Number(api.conversationId), readOnly)) return undefined;
					const answer =
						(await api.memo<ApprovalAnswer>(APPROVAL_MEMO, context)) ??
						(await approvals.ask(
							{ conversationId: Number(api.conversationId), key: call.id, tool: call.name, title: `Allow ${call.name}?`, message: summary(call.arguments) },
							(decided) => api.memo<ApprovalAnswer>(APPROVAL_MEMO, decided, context),
							context,
						));
					if (answer === "accept" || answer === "acceptForSession") return undefined;
					return { block: `${call.name} was declined in ThroughLine.` };
				},
			}),
		],
	});
}

/**
 * The program's side of ThroughLine's tools. A tool call leaves as a `tool` message on the program's own link
 * (stdin and stdout on the Mac) and resolves when ThroughLine answers with a `toolResult` of the same id; ThroughLine's
 * server makes the call for the thread whose conversation made it (each call names its conversation), so no endpoint
 * or credential reaches the agent. Calls made before a client connects (a resumed tool task) are sent on connect.
 */
export class ToolLink {
	readonly #pending = new Map<string, { message: ToolCallRequest; settle: (result: ToolCallResult) => void }>();
	#send: ((message: ToolCallRequest) => void) | undefined;
	#serial = 0;

	connect(send: (message: ToolCallRequest) => void): void {
		this.#send = send;
		for (const { message } of this.#pending.values()) send(message);
	}

	call(name: string, args: unknown, conversationId: number): Promise<ToolCallResult> {
		const message: ToolCallRequest = { id: `tool-${++this.#serial}`, conversationId, name, arguments: args ?? {} };
		return new Promise((settle) => {
			this.#pending.set(message.id, { message, settle });
			this.#send?.(message);
		});
	}

	/** The calls of one conversation still waiting for an answer: sent again when another client takes that conversation. */
	pendingFor(conversationId: number): ToolCallRequest[] {
		return [...this.#pending.values()].map(({ message }) => message).filter((message) => message.conversationId === conversationId);
	}

	/** ThroughLine's answer; false when no call with that id is waiting. */
	answer(id: string, result: ToolCallResult): boolean {
		const entry = this.#pending.get(id);
		if (entry === undefined) return false;
		this.#pending.delete(id);
		entry.settle(result);
		return true;
	}
}

export type ToolCallRequest = { id: string; conversationId: number; name: string; arguments: unknown };
export type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export type ToolCallResult = { content: ToolContent[]; isError?: boolean };
/** One entry of the tool list ThroughLine hands the program in `configure` (`params.tools`); stored with the session. */
export type ToolDescriptor = {
	name: string;
	description?: string;
	inputSchema?: JsonObject;
	readOnly?: boolean;
};

/**
 * ThroughLine's tools as Durable tools, one per descriptor, named `throughline__<tool>` and deferred behind
 * tool_search except the three T3 keeps direct. An empty list still installs the extension under the same name; a
 * later list replaces it in place (`Registry.install`).
 */
export function createThroughLineToolsExtension(
	descriptors: readonly ToolDescriptor[],
	link: ToolLink,
): { extension: Extension; readOnly: Set<string> } {
	const readOnly = new Set<string>();
	const tools = descriptors.map((descriptor) => {
		const name = `${TOOL_PREFIX}${descriptor.name}`;
		if (descriptor.readOnly === true) readOnly.add(name);
		const schema = descriptor.inputSchema ?? {};
		const nestedOnly = descriptor.readOnly === true && ["t3_thread_read", "t3_thread_history"].includes(descriptor.name);
		return defineTool({
			name,
			description: descriptor.name === "t3_thread_read" || descriptor.name === "t3_thread_history"
				? "For session history or an audit, run `ryan session show '<thread id>' --json` and query result.record for tool activity or result.path for messages. Do not print the whole file. For live state or child-result delivery use this tool inside Code Mode, with small limit and maxCharsPerItem; return only the needed fields. Page with afterPosition=nextPosition; continue an item with itemId and textOffset=nextTextOffset. Reading a child's final result marks it delivered. Use its link verbatim."
				: descriptor.description ?? descriptor.name,
			parameters: { ...schema, type: "object", properties: schema.properties ?? {} } as never,
			...(nestedOnly ? { callers: ["tools"], structuredOutputSchema: {} } : DIRECT_TOOLS.has(descriptor.name) ? {} : { deferred: true }),
			execute: async (args: unknown, api: ToolExecutionApi, context: Context) => {
				const result = await link.call(descriptor.name, args, Number(api.conversationId));
				if (result.isError === true) {
					const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
					throw new Error(text.length > 0 ? text : `ThroughLine tool ${descriptor.name} returned an error`);
				}
				// A delegation is a step of the conversation's deliverables until its result is back (work.ts). Recording it
				// never costs the call its answer.
				if (descriptor.name === "delegate_task" || descriptor.name === "task_status") {
					const answer = delegationAnswer(result.content);
					const title = typeof (args as { title?: unknown } | null)?.title === "string" ? (args as { title: string }).title : (answer?.taskId ?? "");
					if (answer !== undefined) {
						await (descriptor.name === "delegate_task" ? recordDelegation(api, answer, title, context) : settleDelegation(api, answer, context)).catch(() => undefined);
					}
				}
				return { output: result.content, ...(nestedOnly ? { structuredOutput: result.content } : {}), details: { tool: descriptor.name } };
			},
		} as never);
	});
	return { extension: defineExtension({ name: "throughline-tools", tools }), readOnly };
}

/** ThroughLine's orchestration instructions, passed by the client in T3_CODE_ORCHESTRATION_INSTRUCTIONS. */
export function createOrchestrationExtension(env: NodeJS.ProcessEnv): Extension {
	const text = env.T3_CODE_ORCHESTRATION_INSTRUCTIONS?.trim().replace(
		"- Given a thread id, `t3_thread_read` it before you answer about it.",
		"- For session history, run `ryan session show '<thread id>' --json`, then query the returned files locally. For live state or child-result delivery, use a small `t3_thread_read` call inside Code Mode and return selected fields. If the export command is unavailable, use paged reads inside Code Mode.",
	);
	return defineExtension({
		name: "throughline-orchestration",
		sections: [section("t3_code_orchestration", () => (text && text.length > 0 ? text : undefined))],
	});
}

