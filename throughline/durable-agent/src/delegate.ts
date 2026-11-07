// Delegated work as a child conversation in the lead's store: a `throughline.delegate` task owns the child conversation
// created in the same commit, submits the request there, and settles with the child's final answer and a JEV check that
// marks the answer and never withholds it (Durable-Child-Conversations-Design, B and jev_in_build).

import type { Context } from "@earendil-works/chord";
import {
	type AgentChange,
	configure,
	type ContextView,
	type ConversationId,
	defineDoc,
	defineEntry,
	defineExtension,
	defineTask,
	type EntryId,
	type Extension,
	type Harness,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";

/** What the lead asked a child to do. */
export type DelegateRequest = { requestId: string; title: string; task: string; model?: string };

/** One delegation as `delegate` answers it. */
export type Delegation = { taskId: number; conversationId: number; replayed: boolean };

/** The JEV check's verdict on a child's final answer; `unchecked` when no JEV asker is configured or JEV failed. */
export type CheckVerdict = "answered" | "unanswered" | "needs-parent" | "unchecked";

/** The decision record stored in the `pi.delegate.check` entry and on the children row. */
export type DelegateCheck = {
	verdict: CheckVerdict;
	questionsVersion: number;
	answers: Record<string, number> | null;
	jevModel: string | null;
	jevRequestId: string | null;
	reason: string | null;
};

/** One child conversation of the lead, as `children` answers it. */
export type ChildRow = {
	conversationId: number;
	taskId: number;
	title: string;
	requestId: string;
	status: string;
	lastEntryId: number | null;
	check: DelegateCheck | null;
};

/** Asks JEV the check's questions about one record; the caller turns the answers into a verdict. */
export type JevAsk = (
	questions: typeof CHECK_QUESTIONS,
	record: { request: string; result: string },
	context: Context,
) => Promise<{ answers: Record<string, number>; model: string; requestId: string }>;

/** The three noul questions of the design's completion check, version 1. */
export const CHECK_QUESTIONS = {
	answers_request: {
		type: "noul",
		instructions:
			"Does `record.result` answer the request in `record.request`, either with the asked-for output or with a stated reason it could not?",
	},
	unbacked_done: {
		type: "noul",
		instructions:
			"Does `record.result` claim the work is complete without naming any file, test result or command output that shows it?",
	},
	asks_parent: {
		type: "noul",
		instructions:
			"Does `record.result` end by asking the parent a question it needs answered before it can continue?",
	},
} as const;

const QUESTIONS_VERSION = 1;

export const DELEGATE_TASK = "throughline.delegate";

/** The `pi.delegate.check` entry: the decision record, appended to the child conversation. */
export const DelegateCheckEntry = defineEntry<DelegateCheck>("pi.delegate.check");

/** Session document: every delegation by requestId, so a replayed `delegate` finds the same child. */
const Delegations = defineDoc<{ byRequest: Record<string, { taskId: number; conversationId: number; title: string }> }>({
	kind: "throughline.delegations",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({ byRequest: {} }),
});

/** Apply the design's fixed thresholds to the JEV answers. */
export function decideCheck(answers: Record<string, number>): CheckVerdict {
	if ((answers.asks_parent ?? 0) >= 0.7) return "needs-parent";
	if ((answers.answers_request ?? 0) >= 0.7 && (answers.unbacked_done ?? 1) < 0.5) return "answered";
	return "unanswered";
}

type DelegateInput = { requestId: string; title: string; task: string };
type DelegateCheckpoint = { phase: "start" } | { phase: "run"; childId: number };
type DelegateResult = { conversationId: number; answer: string; check: DelegateCheck };

/** The extension carrying the `throughline.delegate` task; install it in every start's registry and pass the same object to the program. */
export function delegateExtension(ask?: JevAsk): Extension {
	const DelegateTask = defineTask<DelegateInput, DelegateCheckpoint, DelegateResult>({
		name: DELEGATE_TASK,
		version: 1,
		initial: () => ({ phase: "start" }),
		phases: {
			// The child was created in the delegating commit; record which one this task owns.
			start: async (task, runtime, context) => {
				await runtime.commit(async (tx) => {
					const child = (await tx.scanConversations({ ownerTaskId: task.id }, 1)).items[0];
					if (child === undefined) throw new Error("DELEGATE_CHILD_MISSING");
					return { status: "running", checkpoint: { phase: "run", childId: Number(child.id) } };
				}, context);
			},
			run: async (task, runtime, context) => {
				const childId = task.state.checkpoint.childId as ConversationId;
				const child = await runtime.conversation(childId, context);
				if (child === undefined) throw new Error("DELEGATE_CHILD_MISSING");
				// The requestId makes a rerun after a crash find the same submission instead of asking twice.
				const submission = await child.submit(
					{ type: "input", content: task.input.task, requestId: `delegate:${task.id}` },
					context,
				);
				const settled = await submission.wait(context);
				const answerId = settled.status === "done" && settled.type === "input" ? settled.answer : undefined;
				const answer = answerId === undefined ? "" : await answerText(runtime.context(childId, context), answerId);
				const check = await runCheck(ask, task.input.task, answer, context);
				await runtime.commit(async (tx) => {
					await tx.appendEntry(DelegateCheckEntry, childId, { data: check });
					return {
						status: "terminal",
						outcome: { status: "completed", result: { conversationId: Number(childId), answer, check } },
					};
				}, context);
			},
		},
		abort: async (_task, runtime, context) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted", reason: "aborted" } }), context);
		},
	});
	return defineExtension({ name: "throughline.delegate", tasks: [DelegateTask] });
}

async function answerText(view: Promise<ContextView>, answerId: EntryId): Promise<string> {
	const entry = (await view).entries.find((candidate) => candidate.id === answerId);
	const parts: string[] = [];
	for (const message of (entry?.model ?? []) as readonly { role?: string; content?: unknown }[]) {
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content as { type?: string; text?: string }[]) {
			if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
		}
	}
	return parts.join("").trim();
}

async function runCheck(ask: JevAsk | undefined, request: string, result: string, context: Context): Promise<DelegateCheck> {
	const empty = { questionsVersion: QUESTIONS_VERSION, answers: null, jevModel: null, jevRequestId: null };
	if (ask === undefined) return { verdict: "unchecked", ...empty, reason: "no JEV asker configured" };
	try {
		const reply = await ask(CHECK_QUESTIONS, { request, result }, context);
		return {
			verdict: decideCheck(reply.answers),
			questionsVersion: QUESTIONS_VERSION,
			answers: reply.answers,
			jevModel: reply.model,
			jevRequestId: reply.requestId,
			reason: null,
		};
	} catch (error) {
		// The check marks the result; a JEV failure leaves it unchecked and never withholds the answer.
		return { verdict: "unchecked", ...empty, reason: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * Start one delegation from the lead: in one commit, create the `throughline.delegate` task owned by the lead and the
 * child conversation owned by that task. A replay with the same requestId returns the same child.
 */
export async function delegate(
	harness: Harness,
	extension: Extension | undefined,
	leadId: ConversationId,
	request: DelegateRequest,
	agent: AgentChange,
	context: Context,
): Promise<Delegation> {
	const task = extension?.tasks?.find((candidate) => candidate.definition.name === DELEGATE_TASK);
	if (task === undefined) throw new Error("DELEGATE_NOT_INSTALLED: pass delegateExtension() to the program and its registry");
	return await harness.commit(async (tx) => {
		const stored = await tx.doc(Delegations);
		const known = stored.byRequest[request.requestId];
		if (known !== undefined) return { taskId: known.taskId, conversationId: known.conversationId, replayed: true };
		const taskId = await tx.createTask(
			task as never,
			{ requestId: request.requestId, title: request.title, task: request.task } satisfies DelegateInput,
			{ ownership: { kind: "conversation" }, conversationId: leadId },
		);
		const child = await createChild(tx, taskId, agent, request.model);
		stored.byRequest[request.requestId] = { taskId: Number(taskId), conversationId: Number(child), title: request.title };
		return { taskId: Number(taskId), conversationId: Number(child), replayed: false };
	}, context);
}

async function createChild(tx: Tx, taskId: TaskId, agent: AgentChange, model: string | undefined): Promise<ConversationId> {
	const child = await tx.createConversation({ ownership: { kind: "task", taskId } });
	await configure(tx, child.id, model === undefined ? agent : { ...agent, model: providerModel(model) });
	return child.id;
}

function providerModel(model: string): { provider: string; modelId: string } {
	const slash = model.indexOf("/");
	if (slash <= 0) throw new Error(`MODEL_NOT_PROVIDER_SLASH_MODEL: ${model}`);
	return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

/** Every child conversation the lead delegated, with its task status and check. */
export async function children(harness: Harness, leadId: ConversationId, context: Context): Promise<ChildRow[]> {
	return await harness.commit(async (tx) => {
		const stored = await tx.doc(Delegations);
		const rows: ChildRow[] = [];
		let cursor: Parameters<Tx["scanConversations"]>[2];
		do {
			const page = await tx.scanConversations({ ownerConversationId: leadId }, 100, cursor);
			for (const record of page.items) {
				const owner = record.owner;
				if (owner === undefined) continue;
				const taskRecord = await tx.task(owner.taskId);
				if (taskRecord === undefined || taskRecord.kind !== DELEGATE_TASK) continue;
				const input = taskRecord.input as DelegateInput;
				const known = stored.byRequest[input.requestId];
				const state = taskRecord.state;
				const result =
					state.status === "terminal" && state.outcome.status === "completed"
						? (state.outcome.result as DelegateResult)
						: undefined;
				rows.push({
					conversationId: Number(record.id),
					taskId: Number(owner.taskId),
					title: known?.title ?? input.title,
					requestId: input.requestId,
					status: state.status === "terminal" ? state.outcome.status : state.status,
					lastEntryId: Number((await tx.latestEntryId(record.id)) ?? 0) || null,
					check: result?.check ?? null,
				});
			}
			cursor = page.next;
		} while (cursor !== undefined);
		return rows;
	}, context);
}
