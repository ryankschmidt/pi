// The Pi Durable agent program: one process per agent store. It takes the store's lock, opens Pi Durable's Harness on
// SQLite, installs the same extensions every start, resumes what the last process left, and serves Pi Durable calls
// to one client as JSON lines (stdin and stdout on the Mac; the cell socket on the tower carries the same messages),
// and to any other process of the same user that reaches its control socket (owner-control.ts) for a thread of the
// same store: in the new T3 Code each thread is its own process.
// A store holds one thread and the threads forked from it (threads.ts), so that one client, ThroughLine's server, may
// speak for several threads on the one link: every conversation-scoped call names its conversation, and so does every
// question and ThroughLine tool call the program sends.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
	type AgentChange,
	type Conversation,
	ConversationBusy,
	type ConversationId,
	ConversationIdle,
	type ConversationWatch,
	defineDoc,
	type EntryId,
	Harness,
	type HarnessOptions,
	type JsonObject,
	type SubmissionDraft,
	type SubmissionId,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { imageLimits, isAttachmentNote, prepareAttachedImages } from "./attachments.ts";
import { Binding } from "./binding.ts";
import { carrySession } from "./carry.ts";
import { lockStore, markStore, StoreAlreadyOwned, type StoreLock } from "./lock.ts";
import { type OwnerControl, serveOwnerControl } from "./owner-control.ts";
import { type AddressedNow, type OwnerReads, type OwnerStatus, READ_LIMITS, serveOwnerReads } from "./owner-read.ts";
import { openParentView } from "./parent-view.ts";
import { reapLeftovers, startReaper } from "./reaper.ts";
import { createSpanLog } from "./span-log.ts";
import { initializeConversationWork, initializeExistingWork, followAdmission, planOwedWork, recordOwedWork } from "./work.ts";
import { observeWork, type WorkObservation } from "./work-observation.ts";
import {
	type Call,
	CONVERSATION_METHODS,
	ENGINE,
	encode,
	isClientMessage,
	lineSplitter,
	METHODS,
	type Method,
	PROTOCOL_VERSION,
	type ProgramMessage,
	Refused,
	type SubmitSender,
	submitSender,
	viewUpdate,
	type WireView,
} from "./protocol.ts";
import { type ForkPoint, forkConversation } from "./rewind.ts";
import { BUILD } from "./shipped.ts";
import { markShown } from "./shown-conversation.ts";
import { ConversationThreadMap, ConversationThreads } from "./threads.ts";
import { type ApprovalAnswer, type Approvals, carryThreadSettings, ConversationApprovals, ConversationReadOnlyTools, type RuntimeMode, RuntimeModeDoc, TOOL_PREFIX, type ToolDescriptor, type ToolLink } from "./throughline-extensions.ts";

export const DURABLE_VERSION: string = BUILD?.durableVersion ?? (() => {
	const entry = createRequire(import.meta.url).resolve("@earendil-works/pi-durable");
	let directory = dirname(entry);
	for (let i = 0; i < 4; i++) {
		try {
			const pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
			if (pkg.name === "@earendil-works/pi-durable") return String(pkg.version);
		} catch {}
		directory = dirname(directory);
	}
	return "unknown";
})();

/**
 * Tools the user accepted for the session before Nov 25, 2026, when the record was one per store. Read at start and no
 * longer written: they stay accepted in the store's own thread; since then each conversation keeps its own
 * (throughline-extensions.ts, `ConversationApprovals`), so a thread forked into this store is never opened by them.
 */
const SessionApprovals = defineDoc<{ tools: string[] }>({
	kind: "throughline.session-approvals",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({ tools: [] }),
});

/** ThroughLine's tool list as it last sent it, so a restarted program has the tools before it resumes a call. */
const ThroughLineTools = defineDoc<{ tools: JsonObject[] }>({
	kind: "throughline.tools",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({ tools: [] }),
});

/** The entry that records who sent a message: data only, never seen by the model, written in the commit that admits it. */
export const SENDER_ENTRY = "throughline.sender";

/**
 * The sha256 a sender entry carries for its message: of the content when it is a string, else of its text parts joined
 * with newlines. The lines this program adds for an attached image (attachments.ts) are left out, so the hash is of
 * the sender's own text, which is also what Live Ledger hashes when it looks a message's sender up.
 */
export function textSha256(content: unknown): string {
	const text =
		typeof content === "string"
			? content
			: Array.isArray(content)
				? content
						.filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string" && !isAttachmentNote(part.text))
						.map((part) => part.text)
						.join("\n")
				: "";
	return createHash("sha256").update(text).digest("hex");
}

/**
 * Admit a submission. With a sender, an input is admitted in a commit that also stores who sent it (a
 * `throughline.sender` entry: the request id, the submission, the hash of the message's text, the sender), so the fact
 * exists exactly when the message does. A request id seen before is the same submission: nothing is admitted and no
 * second sender entry is written. A failure to store the sender never costs the message: when that commit fails, the
 * input is admitted the way it is without a sender (a refusal of the input itself then repeats and is the answer), and
 * `senderLost` hears why; the message is then read as sent by a sender that was not recorded.
 * `own` false: the conversation belongs to another thread than the store's own (threads.ts), so the store's shown
 * conversation is left as it is.
 * `owed` (the program passes it; Order A, Dec 6, 2026): what the message owes is recorded in the same commit
 * (work.ts `planOwedWork`, `recordOwedWork`), so it exists exactly when the message does, queued or placed. That part can
 * never cost the message or its sender: when the commit holding it fails, `owed.lost` hears why and the message is
 * admitted with its sender as before.
 */
export async function admit(
	conversation: Conversation,
	draft: SubmissionDraft,
	sender: SubmitSender | undefined,
	context: Context,
	senderLost?: (error: unknown) => void,
	own = true,
	owed?: { lost: (error: unknown) => void },
): Promise<SubmissionId> {
	if (draft.type !== "input") return (await conversation.submit(draft, context)).id;
	if (owed !== undefined && sender !== undefined) {
		try {
			return await admitWithSender(conversation, draft, sender, own, context, true);
		} catch (error) {
			// A refusal of the input itself is the answer on every path; anything else was this commit's extra part.
			if (!(error instanceof ConversationBusy) && !(error instanceof ConversationIdle)) owed.lost(error);
		}
	}
	try {
		return await admitWithSender(conversation, draft, sender, own, context, false);
	} catch (error) {
		const id = (await conversation.submit(draft, context)).id;
		if (sender !== undefined) senderLost?.(error);
		return id;
	}
}

/** One commit: the input, who sent it, the shown conversation, and (with `recordOwed`) what it owes. */
async function admitWithSender(conversation: Conversation, draft: Extract<SubmissionDraft, { type: "input" }>, sender: SubmitSender | undefined, own: boolean, context: Context, recordOwed: boolean): Promise<SubmissionId> {
	return conversation.commit(async (tx) => {
		const requestId = draft.requestId === undefined ? undefined : String(draft.requestId);
		const seen = sender === undefined || requestId === undefined ? undefined : await tx.submissionByRequest(conversation.id, requestId);
		// Reads only, before the admission; a request seen before was recorded with its first admission.
		const plan = recordOwed && seen === undefined ? await planOwedWork(tx, conversation.id, sender, draft.content) : undefined;
		// The admission comes before this commit's own table write.
		const id = await conversation.admit(tx, draft);
		if (sender !== undefined && seen === undefined) {
			await tx.appendEntry(conversation.id, {
				kind: SENDER_ENTRY,
				data: { requestId: requestId ?? "", submissionId: Number(id), textSha256: textSha256(draft.content), sender },
			});
		}
		// The conversation the store's own thread admits an input on is the one it shows (shown-conversation.ts).
		if (own) await markShown(tx, Number(conversation.id));
		if (plan !== undefined) await recordOwedWork(tx, conversation.id, plan, id);
		return id;
	}, context);
}

export type ProgramOptions = {
	/** Folder holding the store and its lock. */
	storeDir: string;
	agentId: string;
	/** What the root conversation starts with when the store is new. */
	initialAgent: AgentChange;
	harness: Omit<HarnessOptions, "onReport">;
	input: Readable;
	output: Writable;
	/** Diagnostics; never the client's channel. */
	log?: (line: string) => void;
	/** What the program loaded at its start (component-check.ts, `loadedAtStart`); the read socket's status reports it. */
	loaded?: readonly unknown[];
	/** ThroughLine approvals: the beforeTool hook asks through this object; the program carries its questions. */
	approvals?: Approvals;
	/**
	 * ThroughLine's tools: their calls leave on `link` as `tool` messages and return as `toolResult`; `install` puts a
	 * list in the registry, with the stored list before resume and with each changed list `configure` brings.
	 */
	tools?: { link: ToolLink; install: (descriptors: ToolDescriptor[]) => void };
	/** Which other thread each conversation belongs to (threads.ts); the program loads it from the store and keeps it current. */
	threads?: ConversationThreadMap;
	/** Prepares the images of a submitted message for the conversation's model (attachments.ts); absent: stored as sent. */
	images?: ImageProcessor;
	/** Aborted to stop the program as closing its input does (main.ts: the first SIGTERM or SIGINT). */
	stop?: AbortSignal;
	/**
	 * Aborted when a ship has put a new build in place (main.ts: SIGUSR2, sent by `ryan ship durable`): the program closes,
	 * as a stop does, once it is between turns, so its next turn starts on the new build. Between turns: no submission
	 * open and no live task but background ones; an agent waiting on an approval is in a turn and closes after it.
	 */
	closeBetweenTurns?: AbortSignal;
	/** A stock Pi session file to carry into the root conversation before resuming (see carry.ts). */
	carryFrom?: string;
	/** Kill commands an earlier killed program left running, and watch this one's (see reaper.ts). */
	reap?: boolean;
	/**
	 * Writes Live Ledger's file beside the store for the conversation the thread shows when it is missing or behind
	 * (live-ledger.ts): called once the store is open, before anything resumes, and after each rewind.
	 */
	syncThreadFile?: (harness: Harness, context: Context) => Promise<void>;
	/**
	 * Records where Live Ledger's ledgers begin on this store, the first time it runs here (live-ledger.ts): called
	 * once the store is open, before anything resumes, so nothing typed after it can be taken for earlier history.
	 */
	beginLedger?: (harness: Harness, context: Context) => Promise<void>;
	/**
	 * Live Ledger's carry for a fork for another thread (live-ledger.ts, `carryToFork`): the source's ledger as it is now,
	 * when it has read nothing past the fork entry. Absent: the fork's ledger is Pi Durable's `asOf` copy.
	 */
	carryLedgerToFork?: (harness: Harness, from: ConversationId, at: number, context: Context) => Promise<((tx: Tx, id: ConversationId) => Promise<void>) | undefined>;
	/** Called when the read socket (owner-read.ts) cannot be created; the program runs on without it. */
	onReadsUnavailable?: (reason: string) => void;
	/** Called once the program has stopped, with its exit code. */
	onExit?: (code: number) => void;
};

// promptUnavailable is set by main.ts before runProgram: Claude Code's standard prompt could not be resolved.
export const EXIT = { ok: 0, failed: 1, alreadyOwned: 3, protocol: 4, promptUnavailable: 5 } as const;

export async function runProgram(options: ProgramOptions): Promise<number> {
	const startedAt = new Date().toISOString();
	const context: Context = BACKGROUND_CONTEXT;
	const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
	const send = (message: ProgramMessage) => {
		if (!options.output.writableEnded) options.output.write(encode(message));
	};

	let lock: StoreLock;
	try {
		lock = await lockStore(options.storeDir);
	} catch (error) {
		if (error instanceof StoreAlreadyOwned) {
			send({ kind: "error", code: error.code, message: error.message });
			return finish(EXIT.alreadyOwned);
		}
		throw error;
	}

	// An older agent's transcript.jsonl is never read, written, moved or removed here.
	if (options.reap) {
		const killed = reapLeftovers(options.storeDir);
		if (killed > 0) log(`stopped ${killed} command group(s) left by an earlier program`);
		startReaper(options.storeDir);
	}

	let harness: Harness | undefined;
	let reads: OwnerReads | undefined;
	let control: OwnerControl | undefined;
	let workObservation: WorkObservation | undefined;
	const watches = new Map<string, ConversationWatch>();
	let stopping: Promise<number> | undefined;

	function finish(code: number): number {
		options.onExit?.(code);
		return code;
	}

	async function stop(code: number): Promise<number> {
		if (stopping) return stopping;
		stopping = (async () => {
			for (const watch of watches.values()) await watch.stop().catch(() => undefined);
			watches.clear();
			await control?.close();
			await reads?.close();
			workObservation?.close();
			if (harness) await harness.close(context);
			await lock.release();
			return finish(code);
		})();
		return stopping;
	}

	/**
	 * The read socket is an add-on: if it cannot be created the agent runs on, the owner record says reads are unavailable
	 * and why (show-me refuses with that reason instead of reading anything), the thread's prompt says so, and it is logged.
	 */
	async function startReads(addressed: AddressedNow, status: OwnerStatus): Promise<OwnerReads | undefined> {
		let started: OwnerReads | undefined;
		try {
			started = await serveOwnerReads(options.storeDir, addressed, status, context, READ_LIMITS, (conversationId, readContext) => openParentView(harness!, conversationId as ConversationId, readContext));
			await lock.setReads({ state: "ready", socket: started.socket });
			return started;
		} catch (error) {
			await started?.close();
			const reason = `the read socket could not be created: ${error instanceof Error ? error.message : String(error)}`;
			log(`show-me cannot read this thread from the agent: ${reason}`);
			options.onReadsUnavailable?.(reason);
			await lock.setReads({ state: "unavailable", reason }).catch((failure: unknown) => log(`owner record not updated: ${String(failure)}`));
			return undefined;
		}
	}

	try {
		const storage = await openNodeSqliteStorage(join(options.storeDir, "store.sqlite"));
		const telemetry = options.harness.telemetry ?? createSpanLog(options.storeDir, log);
		harness = await Harness.open(
			storage,
			{
				...options.harness,
				telemetry,
				conversationCreated: async (tx, conversation) => {
					await initializeConversationWork(tx, conversation);
					await options.harness.conversationCreated?.(tx, conversation);
				},
				onReport: (report) => log(`durable report: ${report.kind} ${String(report.error)}`),
			},
			context,
		);
		const opened = harness;
		const binding = await opened.snapshot(Binding, context);
		if (binding?.agentId != null && binding.agentId !== options.agentId) {
			throw new Error(`STORE_BINDING_MISMATCH: store belongs to agent ${binding.agentId}`);
		}
		const root = await opened.root(context, {
			agent: options.initialAgent,
			init: async (tx) => {
				(await tx.doc(Binding)).agentId = options.agentId;
			},
		});
		const threads = options.threads ?? new ConversationThreadMap();
		threads.load((await opened.snapshot(ConversationThreads, context))?.threads);
		// Which conversation the thread shows is ThroughLine's record; the program only follows, in memory, the conversation
		// its client last named for the store's own thread (never one of a thread forked into the store), for the read socket: a cache refreshed on every named call, never a second record. A read never waits on a change of it (owner-read.ts): the generation moves at each
		// change, reads in flight are abandoned with REWOUND, and a read whose generation moved is never answered. Nothing
		// is followed until the client names a conversation, so a restarted program never guesses the root.
		let generation = 0;
		let followed: Conversation | undefined;
		const follow = (next: Conversation) => {
			if (followed?.id === next.id) return;
			generation += 1;
			reads?.abandon(Number(next.id));
			followed = next;
		};
		/** The program's status: the stdin `status` call and the read socket's `status` give these same fields. */
		const statusNow = async () => {
			const inspection = await opened.inspect(context);
			return {
				wake: opened.wake(),
				rootConversationId: Number(root.id),
				scheduling: inspection.scheduling,
				liveTasks: inspection.tasks.length,
				openSubmissions: inspection.submissions.length,
				work: { observedConversations: workObservation?.conversations ?? 0, graphObserved: workObservation?.graphObserved ?? false, commitsObserved: workObservation?.commitsObserved ?? false, telemetryErrors: workObservation?.telemetryErrors ?? 0 },
			};
		};
		// The read socket's `status` (Interface-Owner-Status.md): the status above, the named conversation's live document
		// as a watch shows it (read once, the watch stopped at once), and what this program is and loaded at its start.
		const ownerStatus: OwnerStatus = async (conversation, readContext) => {
			const watch = await conversation.watch(readContext);
			const live = (watch.value as unknown as WireView).docs["pi.live"] ?? null;
			await watch.stop();
			return {
				status: await statusNow(),
				live,
				waiting: options.approvals?.waiting(Number(conversation.id)) ?? [],
				program: { pid: process.pid, started_at: startedAt, build: BUILD === undefined ? null : { commit: BUILD.commit, durable_version: BUILD.durableVersion } },
				loaded: options.loaded ?? [],
			};
		};
		// Before resume and before carrying: the socket is serving (or recorded unavailable) before anything else can fail late.
		reads = await startReads(
			{
				generation: () => generation,
				conversation: () => followed,
				// A reader that names a conversation of another thread reads that one; the store's own thread is only ever the followed one.
				other: async (id) => (threads.of(id) === undefined ? undefined : await opened.conversation(id as ConversationId, context)),
			},
			ownerStatus,
		);
		if (options.carryFrom !== undefined) {
			const summary = await carrySession(opened, root, options.carryFrom, options.storeDir, context);
			log(`carried ${JSON.stringify(summary.carried)} from ${summary.path} (${summary.alreadyCarried} already carried)`);
		}
		const approvals = options.approvals;
		if (approvals) {
			approvals.ownThread = (conversationId) => threads.of(conversationId) === undefined;
			const stored = await opened.snapshot(SessionApprovals, context);
			for (const tool of stored?.tools ?? []) approvals.allowForSession(tool);
		}
		// Before resume: a ThroughLine tool call left waiting by the last program resolves its tool again.
		// The stored entries were checked at the wire when `configure` wrote them.
		const storedTools = ((await opened.snapshot(ThroughLineTools, context))?.tools ?? []) as ToolDescriptor[];
		options.tools?.install(storedTools);
		/** The conversation a conversation-scoped call names; never the root by default, never created by a call. */
		const named = async (params: Record<string, unknown>): Promise<Conversation> => {
			const id = params.conversationId;
			// Wire input: a forgotten parameter must not act on the root silently.
			if (typeof id !== "number" || !Number.isSafeInteger(id)) throw new Refused("CONVERSATION_REQUIRED", "name the conversation in params.conversationId");
			const found = await opened.conversation(id as ConversationId, context);
			if (found === undefined) throw new Refused("CONVERSATION_MISSING", `this store has no conversation ${id}`);
			return found;
		};
		const readEntries = (shown: Conversation, params: Record<string, unknown>) =>
			shown.entries(
				{
					order: params.order === "descending" ? "descending" : "ascending",
					...(typeof params.minEntryId === "number" ? { minEntryId: params.minEntryId as EntryId } : {}),
					...(typeof params.maxEntryId === "number" ? { maxEntryId: params.maxEntryId as EntryId } : {}),
				},
				typeof params.limit === "number" ? params.limit : 100,
				params.cursor as never,
				context,
			);
		// The agent has fully started and its socket is serving: only now is the store marked, just before it can serve a
		// turn or a rewind, so a start that fails at any earlier step leaves an older agent's store read exactly as today.
		await markStore(options.storeDir);
		// Where Live Ledger begins on this store is recorded the first time it runs here, before anything resumes.
		await options.beginLedger?.(opened, context).catch((error: unknown) => log(`live ledger: ${error instanceof Error ? error.message : String(error)}`));
		// A kill can leave Live Ledger's file behind its document; it is written again here, before anything resumes.
		await options.syncThreadFile?.(opened, context).catch((error: unknown) => log(`thread file: ${error instanceof Error ? error.message : String(error)}`));
		const workConversations = await initializeExistingWork(opened, context);
		workObservation = await observeWork(opened, workConversations, telemetry, context, log);
		opened.resume();

		const hello: ProgramMessage = {
			kind: "hello",
			protocol: PROTOCOL_VERSION,
			engine: ENGINE,
			version: DURABLE_VERSION,
			store: options.storeDir,
			agent: options.agentId,
			pid: process.pid,
			rootConversationId: Number(root.id),
			threadForks: true,
		};
		send(hello);

		// The clients: the one on stdin and stdout, which started the program and whose closing stops it, and any that reach
		// the control socket (owner-control.ts). A question or a ThroughLine tool call goes to the client that last named its
		// conversation, so each thread's process answers its own; a conversation no client has named goes to stdin.
		type Client = { send: (message: ProgramMessage) => void; greeted: boolean; open: boolean; primary: boolean; watches: Set<string> };
		const primary: Client = { send, greeted: false, open: true, primary: true, watches: new Set() };
		const routes = new Map<number, Client>();
		const clientFor = (conversationId: number): Client => {
			const found = routes.get(conversationId);
			return found !== undefined && found.open ? found : primary;
		};
		/** `client` named the conversation: what it is waiting on goes to that client from now, and calls still waiting are sent to it again. */
		const route = (conversationId: number, client: Client) => {
			const before = clientFor(conversationId);
			routes.set(conversationId, client);
			if (before !== client) for (const call of options.tools?.link.pendingFor(conversationId) ?? []) client.send({ kind: "tool", ...call });
		};
		approvals?.connect((question) => clientFor(Number(question.conversationId)).send({ kind: "question", question }));
		options.tools?.link.connect((call) => clientFor(call.conversationId).send({ kind: "tool", ...call }));

		let watchSerial = 0;
		const handle = async (call: Call, client: Client): Promise<unknown> => {
			const params = call.params ?? {};
			if (!CONVERSATION_METHODS.includes(call.method)) return await handleStoreWide(call.method, params);
			const conversation = await named(params);
			if (threads.of(Number(conversation.id)) === undefined) follow(conversation);
			route(Number(conversation.id), client);
			return await handleConversation(call.method, conversation, params, client);
		};

		/**
		 * The entry that answered the turn submission `id` began. Pi Durable settles every input of a run, the first and
		 * each message steered into it, at the run's one answer, so this is where the whole turn ended. Refuses a turn that
		 * was never answered: it has no end to fork at.
		 */
		const answerOf = async (id: SubmissionId): Promise<number> => {
			const record = await (await opened.submission(id, context))?.status(context);
			if (record === undefined || record.type !== "input") throw new Refused("FORK_TURN_UNKNOWN", `this store has no turn submission ${String(id)}`);
			if (record.status !== "done") throw new Refused("FORK_TURN_NOT_ANSWERED", "the turn to fork at has no answer in the store (it is running, or it ended without one)");
			return Number(record.answer);
		};

		/** A call on the conversation the client named. */
		const handleConversation = async (method: Method, conversation: Conversation, params: Record<string, unknown>, client: Client): Promise<unknown> => {
			switch (method) {
				case "contextUsage": {
					const view = await conversation.context(context, typeof params.at === "number" ? { at: params.at as EntryId } : undefined);
					const ref = (await conversation.agent(context)).model;
					const models = typeof options.harness.models === "function" ? options.harness.models() : options.harness.models;
					const model = ref === undefined ? undefined : models.getModel(ref.provider, ref.modelId);
					if (model === undefined || model.contextWindow <= 0) return null;
					// Pi's public estimator rejects usage measured before a newer summary prefix and estimates the retained messages.
					return { usedTokens: estimateContextTokens(view.messages).tokens, maxTokens: model.contextWindow };
				}
				case "submit": {
					if (options.images !== undefined && params.type !== "continue") {
						const ref = (await conversation.agent(context)).model;
						const models = typeof options.harness.models === "function" ? options.harness.models() : options.harness.models;
						const model = ref === undefined ? undefined : models.getModel(ref.provider, ref.modelId);
						params.content = await prepareAttachedImages(params.content, options.images, imageLimits(model));
					}
					const draft = (
						params.type === "continue"
							? { type: "continue", requestId: params.requestId }
							: {
									type: "input",
									content: params.content,
									requestId: params.requestId,
									...(params.whenBusy === undefined ? {} : { whenBusy: params.whenBusy }),
									...(params.whenIdle === undefined ? {} : { whenIdle: params.whenIdle }),
								}
					) as SubmissionDraft;
					// Who sent it is stored with the admission, after the images were prepared (the hash is of the text as stored).
					const submissionId = await admit(
						conversation,
						draft,
						submitSender(params.sender),
						context,
						(error) => log(`a message's sender was not stored: ${error instanceof Error ? error.message : String(error)}`),
						threads.of(Number(conversation.id)) === undefined,
						{ lost: (error) => log(`what a message owes was not recorded with it: ${error instanceof Error ? error.message : String(error)}`) },
					);
					const submission = await opened.submission(submissionId, context);
					if (submission === undefined) throw new Error("SUBMISSION_NOT_FOUND");
					// An idle input is placed in its admitting commit: the client learns the turn's user entry, its rewind point,
					// before any view, so a run cut off by a restart already carries it. Queued input has none yet.
					const record = await submission.status(context);
					// What the message owes learns its entry; a delegated child's result settles its step (work.ts).
					if (draft.type === "input") await followAdmission(opened, conversation.id, submitSender(params.sender), draft.content, submissionId, record.entry !== undefined, context, log);
					return { submissionId, ...(record.entry === undefined ? {} : { entry: Number(record.entry) }) };
				}
				case "abort":
					await conversation.abort(context);
					return { aborted: true };
				case "compact": {
					const taskId = await conversation.compact(params.instructions as string | undefined, context);
					// With `wait`, answer once the compaction task is no longer live, so the client can end its turn.
					if (params.wait === true) {
						for (;;) {
							const inspection = await opened.inspect(context);
							if (!inspection.tasks.some((task) => task.record.id === taskId)) break;
							await new Promise((resolve) => setTimeout(resolve, 250));
						}
					}
					return { taskId };
				}
				case "fork": {
					// Wire input. `before`: the turn ref ThroughLine recorded for the first turn to leave out, verbatim (a rewind).
					// `after`: the submission of the turn to fork at (a fork into a new thread); the fork is made at the entry that
					// answered it, a fixed point of the store, so nothing a later turn wrote can be in it, whatever the source
					// thread has done since ThroughLine looked. A rewind and a fork into a new thread are this one call (rewind.ts).
					// `at`: an entry this conversation shows, the last the fork keeps (the new T3 Code's fork of a thread, rpc.ts,
					// names the end of the source's last answered turn by its entry; T3 Code keeps no submission ids).
					let point: ForkPoint;
					if (typeof params.after === "number") point = { at: await answerOf(params.after as SubmissionId) };
					else if (typeof params.before === "string") point = { before: params.before };
					else if (typeof params.at === "number" && Number.isSafeInteger(params.at)) point = { at: params.at };
					else throw new Refused("REWIND_POINT_REQUIRED", "name the first turn to leave out in params.before, the submission of the turn to fork at in params.after, or the entry to fork at in params.at");
					// `thread`: the fork is for another ThroughLine thread (a fork into a new thread). Without it the fork stays with
					// the thread of the conversation it is made from: a rewind inside a forked thread stays that thread's.
					const thread = typeof params.thread === "string" && params.thread.length > 0 ? params.thread : threads.of(Number(conversation.id));
					// A rewind keeps its thread's permission mode and session approvals: they are written into the fork. A fork for
					// another thread takes neither: that thread sets its own mode at its first turn, and a tool accepted for the
					// session in one thread is never accepted in another.
					const ledger = typeof params.thread === "string" && "at" in point ? await options.carryLedgerToFork?.(opened, conversation.id, point.at, context) : undefined;
					const carry = typeof params.thread === "string" ? (ledger === undefined ? undefined : (tx: Tx, id: number) => ledger(tx, id as ConversationId)) : await carryThreadSettings(opened, conversation.id, context);
					// A fork for another thread also starts with none of ThroughLine's tools: a fork takes its parent's agent as it
					// was at the fork entry, and which ThroughLine tools a thread has is that thread's own list to say, at its
					// first turn's `configure`.
					const ownTools = typeof params.thread === "string" ? options.harness.registry.snapshot().tools().map(({ tool }) => tool).filter((tool) => !tool.name.startsWith(TOOL_PREFIX)) : undefined;
					const rewound = await forkConversation(opened, conversation, point, context, thread, carry, ownTools as AgentChange["tools"]);
					if (thread !== undefined) {
						threads.set(rewound.conversationId, thread);
						return rewound;
					}
					// The client moves its thread to the fork with this answer; reads follow it at once.
					const fork = await named({ conversationId: rewound.conversationId });
					follow(fork);
					// The file beside the store now describes the fork; a failure there is logged and changes nothing else.
					await options.syncThreadFile?.(opened, context).catch((error: unknown) => log(`after rewind: ${error instanceof Error ? error.message : String(error)}`));
					return rewound;
				}
				case "watch": {
					const id = `w${++watchSerial}`;
					const watch = await conversation.watch(context);
					watches.set(id, watch);
					client.watches.add(id);
					// The whole view once; after that only what each commit changed (protocol.ts, `ViewUpdate`). To the client that opened it.
					let sent: WireView = watch.value as unknown as WireView;
					client.send({ kind: "view", watch: id, value: sent });
					watch.start(async (update) => {
						if (update.kind !== "value") return;
						const next = update.value as unknown as WireView;
						const change = viewUpdate(sent, next);
						sent = next;
						if (change !== undefined) client.send({ kind: "view", watch: id, ...change });
					});
					// `asking`: the questions this conversation is waiting on now, so a client that starts watching it after they
					// were asked (ThroughLine serves several threads on this link, each watching its own conversation) shows them.
					return { watch: id, asking: approvals?.asking(Number(conversation.id)) ?? [] };
				}
				case "entries":
					return await readEntries(conversation, params);
				case "configure": {
					// The mode is the conversation's own, stored with it (throughline-extensions.ts, `RuntimeModeDoc`).
					if (approvals && typeof params.runtimeMode === "string") {
						const mode = params.runtimeMode as RuntimeMode;
						if ((await opened.snapshot(RuntimeModeDoc, conversation.id, context))?.mode !== mode) {
							await conversation.commit(async (tx) => {
								(await tx.doc(RuntimeModeDoc, conversation.id)).mode = mode;
							}, context);
						}
					}
					if (params.tools !== undefined) await configureTools(conversation, params.tools);
					const change: { model?: { provider: string; modelId: string }; thinkingLevel?: string; instructions?: string; cwd?: string } = {};
					// The working folder is the conversation's own: a thread forked into this store may work in another folder.
					if (typeof params.cwd === "string" && params.cwd.length > 0 && (await conversation.agent(context)).cwd !== params.cwd) change.cwd = params.cwd;
					if (typeof params.model === "string") {
						const slash = params.model.indexOf("/");
						if (slash <= 0) throw new Error(`MODEL_NOT_PROVIDER_SLASH_MODEL: ${params.model}`);
						change.model = { provider: params.model.slice(0, slash), modelId: params.model.slice(slash + 1) };
					}
					if (typeof params.thinkingLevel === "string") change.thinkingLevel = params.thinkingLevel;
					if (typeof params.instructions === "string") change.instructions = params.instructions;
					if (Object.keys(change).length > 0) await conversation.configure(change as AgentChange, context);
					const agent = await conversation.agent(context);
					return { model: agent.model ?? null, thinkingLevel: agent.thinkingLevel };
				}
			}
		};

		/** ThroughLine's tool list from `configure`: stored for the session and installed, only when it changed. */
		/** What `configureTools` last set each conversation's enabled tools to, in this program: only to skip a repeat. */
		const toolChoice = new Map<number, string>();
		const configureTools = async (conversation: Conversation, value: unknown): Promise<void> => {
			// Wire input: every entry is an object naming its tool.
			if (!Array.isArray(value) || !value.every((entry) => typeof entry === "object" && entry !== null && typeof entry.name === "string")) {
				throw new Refused("TOOLS_INVALID", "params.tools is a list of tools, each with a name");
			}
			const tools = value as (JsonObject & { name: string })[];
			// The store keeps every ThroughLine tool any of its threads has listed (a thread's newer description of a tool
			// replaces the stored one), so a restarted program can resolve a call any of them left waiting.
			const current = ((await opened.snapshot(ThroughLineTools, context))?.tools ?? []) as (JsonObject & { name: string })[];
			const listed = new Map(tools.map((tool) => [tool.name, tool]));
			const all = [...current.map((tool) => listed.get(tool.name) ?? tool), ...tools.filter((tool) => !current.some((known) => known.name === tool.name))];
			// One tool name has one description and schema in a store: every thread of it lists its tools from the same
			// ThroughLine server, which also checks each call against its own definition and the calling thread's
			// credential. A listing that differs from the stored one is that server's newer definition and replaces it, said
			// here so a difference that is not an upgrade can be seen.
			for (const known of current) {
				const { readOnly: _was, ...before } = known;
				const { readOnly: _is, ...now } = listed.get(known.name) ?? known;
				if (JSON.stringify(before) !== JSON.stringify(now)) log(`ThroughLine tool ${known.name}: its description or schema changed in the list conversation ${String(conversation.id)} sent; the newer one is used by every thread of this store`);
			}
			if (JSON.stringify(current) !== JSON.stringify(all)) {
				await opened.commit(async (tx) => {
					(await tx.doc(ThroughLineTools)).tools = all;
				}, context);
				options.tools?.install(all as ToolDescriptor[]);
			}
			// Which of them this conversation has is its own: exactly the tools its thread listed, with every tool that is
			// not ThroughLine's. Another thread of the store listing more, or fewer, changes nothing here.
			const registered = options.harness.registry.snapshot().tools().map(({ tool }) => tool);
			const enabled = registered.filter((tool) => !tool.name.startsWith(TOOL_PREFIX) || listed.has(tool.name.slice(TOOL_PREFIX.length)));
			// Always the exact list, never "whatever is registered": a tool another thread lists later must not appear here.
			// Set again only when it changed since this program last set it (a fork starts with its parent's choice, so the
			// first configure of a conversation in a program always sets it).
			const readOnly = tools.filter((tool) => tool.readOnly === true).map((tool) => `${TOOL_PREFIX}${tool.name}`);
			const choice = JSON.stringify([enabled.map((tool) => tool.name), readOnly]);
			if (toolChoice.get(Number(conversation.id)) === choice) return;
			await conversation.configure({ tools: enabled } as AgentChange, context);
			// Which of its ThroughLine tools pass approvals as read-only is this conversation's own list's word, never the
			// shared registry's: another thread describing the same tool otherwise changes nothing here.
			if (JSON.stringify((await opened.snapshot(ConversationReadOnlyTools, conversation.id, context))?.tools ?? []) !== JSON.stringify(readOnly)) {
				await conversation.commit(async (tx) => {
					(await tx.doc(ConversationReadOnlyTools, conversation.id)).tools = readOnly;
				}, context);
			}
			toolChoice.set(Number(conversation.id), choice);
		};

		/** A call on the store as a whole. */
		const handleStoreWide = async (method: Method, params: Record<string, unknown>): Promise<unknown> => {
			switch (method) {
				case "wait": {
					const submission = await opened.submission(params.submissionId as SubmissionId, context);
					if (submission === undefined) throw new Error("SUBMISSION_NOT_FOUND");
					return await submission.wait(context);
				}
				case "unwatch": {
					const watch = watches.get(String(params.watch));
					watches.delete(String(params.watch));
					await watch?.stop();
					return { stopped: watch !== undefined };
				}
				case "abortTask":
					return { state: await opened.abortTask(params.taskId as TaskId, context) };
				case "status":
					return statusNow();
				case "drain":
					return { draining: true };
				case "answer": {
					if (!approvals) throw new Error("APPROVALS_NOT_INSTALLED");
					const answer = String(params.answer) as ApprovalAnswer;
					// Answers only once the decision is stored with its call, so ThroughLine never closes a card the agent lost.
					// A tool accepted for the session is accepted in the asking conversation only, and stored with it before
					// its waiting call goes on.
					const answered = await approvals.answer(String(params.key), answer, async (question) => {
						const asking = await opened.conversation(question.conversationId as ConversationId, context);
						await asking?.commit(async (tx) => {
							const stored = await tx.doc(ConversationApprovals, asking.id);
							if (!stored.tools.includes(question.tool)) stored.tools.push(question.tool);
						}, context);
					});
					return { matched: answered !== undefined };
				}
			}
		};

		const lineHandler = (client: Client, close: () => void) => (line: string) => {
			const send = client.send;
			let message: unknown;
			try {
				message = JSON.parse(line);
			} catch {
				send({ kind: "error", code: "BAD_MESSAGE", message: "a line was not JSON" });
				return;
			}
			if (!isClientMessage(message)) {
				send({ kind: "error", code: "BAD_MESSAGE", message: "unknown message kind" });
				return;
			}
			if (message.kind === "hello") {
				if (message.protocol !== PROTOCOL_VERSION || message.engine !== ENGINE) {
					send({
						kind: "error",
						code: "PROTOCOL_MISMATCH",
						message: `program speaks ${ENGINE} protocol ${PROTOCOL_VERSION}; client sent ${message.engine} ${message.protocol}`,
					});
					close();
					return;
				}
				client.greeted = true;
				return;
			}
			if (message.kind === "ping") {
				send({ kind: "pong", id: message.id });
				return;
			}
			if (message.kind === "toolResult") {
				options.tools?.link.answer(message.id, { content: message.content, ...(message.isError === undefined ? {} : { isError: message.isError }) });
				return;
			}
			if (message.kind === "cancel") {
				// Cancelling a wait never cancels the work; the client simply stops listening for that id.
				return;
			}
			if (!client.greeted) {
				send({ kind: "error", id: message.id, code: "HELLO_REQUIRED", message: "send hello first" });
				return;
			}
			if (!METHODS.includes(message.method)) {
				send({ kind: "error", id: message.id, code: "UNKNOWN_METHOD", message: String(message.method) });
				return;
			}
			// Only the client that started the program stops it: a thread forked into the store leaves by closing its socket.
			if (message.method === "drain" && !client.primary) {
				send({ kind: "error", id: message.id, code: "NOT_THE_OWNER_CLIENT", message: "only the client that started the program can drain it; close the control socket instead" });
				return;
			}
			handle(message, client).then(
				(value) => {
					send({ kind: "result", id: message.id, value: value ?? null });
					if (message.method === "drain") void stop(EXIT.ok);
				},
				(error: unknown) => {
					const code =
						typeof error === "object" && error !== null && "name" in error ? String(error.name) : "FAILED";
					send({ kind: "error", id: message.id, code, message: error instanceof Error ? error.message : String(error) });
				},
			);
		};

		// A second client on the control socket: greeted with the same hello, served by the same calls. Its watches stop and
		// its conversations go back to stdin when it closes; the program goes on.
		const serveClient = (socket: Socket) => {
			const client: Client = {
				send: (message) => {
					if (!socket.destroyed && socket.writable) socket.write(encode(message));
				},
				greeted: false,
				open: true,
				primary: false,
				watches: new Set(),
			};
			const feedClient = lineSplitter(lineHandler(client, () => socket.end()));
			socket.setEncoding("utf8");
			socket.on("data", (chunk: string) => feedClient(chunk));
			socket.on("close", () => {
				client.open = false;
				for (const id of client.watches) {
					void watches.get(id)?.stop().catch(() => undefined);
					watches.delete(id);
				}
				for (const [conversationId, owner] of [...routes]) if (owner === client) routes.delete(conversationId);
			});
			client.send(hello);
		};
		try {
			control = await serveOwnerControl(serveClient);
			await lock.setControl({ socket: control.socket });
		} catch (error) {
			log(`a second client cannot reach this store: the control socket could not be created: ${error instanceof Error ? error.message : String(error)}`);
		}

		const feed = lineSplitter(lineHandler(primary, () => void stop(EXIT.protocol)));
		options.input.setEncoding("utf8");
		options.input.on("data", (chunk: string) => feed(chunk));
		// Closing the input stops the program, as closing stdin stops Pi's RPC mode.
		options.input.on("end", () => void stop(EXIT.ok));
		// A signal is a close too: Durable puts a waiting call back to pending without counting a restart.
		if (options.stop?.aborted) void stop(EXIT.ok);
		options.stop?.addEventListener("abort", () => void stop(EXIT.ok), { once: true });
		// Shutdown uses fresh native ownership facts, not the health or last value of a diagnostic observer.
		const foregroundWork = async (inspection: Awaited<ReturnType<Harness["inspect"]>>): Promise<boolean> => {
			const tasks = new Map(inspection.tasks.map(({ record }) => [Number(record.id), record]));
			const conversations = new Set(inspection.tasks.filter(({ record }) => record.owner === undefined && !record.background).map(({ record }) => record.conversationId));
			const owners = await opened.commit(async (tx) => {
				const result = new Map<ConversationId, TaskId>();
				for (const id of conversations) { const owner = (await tx.conversation(id))?.owner; if (owner !== undefined) result.set(id, owner.taskId); }
				return result;
			}, context);
			return inspection.tasks.some(({ record }) => {
				let task = record;
				while (!task.background) {
					const owner = task.owner ?? owners.get(task.conversationId);
					const parent = owner === undefined ? undefined : tasks.get(Number(owner));
					if (parent === undefined) return true;
					task = parent;
				}
				return false;
			});
		};
		const closeBetweenTurns = async () => {
			log("a new build was shipped: closing once between turns");
			while (!stopping) {
				const inspection = await opened.inspect(context);
				// A background boundary covers its child tasks and owned conversations, not only the flagged root.
				if (inspection.submissions.length === 0 && !(await foregroundWork(inspection))) {
					log("between turns: closing so the next turn starts on the new build");
					void stop(EXIT.ok);
					return;
				}
				await new Promise((resolve) => setTimeout(resolve, 250));
			}
		};
		if (options.closeBetweenTurns?.aborted) void closeBetweenTurns();
		options.closeBetweenTurns?.addEventListener("abort", () => void closeBetweenTurns(), { once: true });
		return await new Promise<number>((resolve) => {
			const poll = setInterval(() => {
				if (stopping) {
					clearInterval(poll);
					stopping.then(resolve, () => resolve(EXIT.failed));
				}
			}, 50);
		});
	} catch (error) {
		log(`agent program failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
		send({ kind: "error", code: "PROGRAM_FAILED", message: error instanceof Error ? error.message : String(error) });
		return await stop(EXIT.failed);
	}
}
