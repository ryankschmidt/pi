// The Pi Durable agent program: one process per agent store. It takes the store's lock, opens Pi Durable's Harness on
// SQLite, installs the same extensions every start, resumes what the last process left, and serves Pi Durable calls
// to one client as JSON lines (stdin and stdout on the Mac; the cell socket on the tower carries the same messages).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type AgentChange,
	type Conversation,
	type ConversationId,
	type ConversationWatch,
	defineDoc,
	type EntryId,
	Harness,
	type HarnessOptions,
	type JsonObject,
	type SubmissionDraft,
	type SubmissionId,
	type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { imageLimits, isAttachmentNote, prepareAttachedImages } from "./attachments.ts";
import { Binding } from "./binding.ts";
import { carrySession } from "./carry.ts";
import { lockStore, markStore, StoreAlreadyOwned, type StoreLock } from "./lock.ts";
import { type AddressedNow, type OwnerReads, type OwnerStatus, serveOwnerReads } from "./owner-read.ts";
import { reapLeftovers, startReaper } from "./reaper.ts";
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
import { rewind } from "./rewind.ts";
import { BUILD } from "./shipped.ts";
import { markShown } from "./shown-conversation.ts";
import type { ApprovalAnswer, Approvals, RuntimeMode, ToolDescriptor, ToolLink } from "./throughline-extensions.ts";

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

/** Tools the user accepted for the session in ThroughLine, so a restart keeps them. */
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
 */
export async function admit(
	conversation: Conversation,
	draft: SubmissionDraft,
	sender: SubmitSender | undefined,
	context: Context,
	senderLost?: (error: unknown) => void,
): Promise<SubmissionId> {
	if (draft.type !== "input") return (await conversation.submit(draft, context)).id;
	try {
		return await conversation.commit(async (tx) => {
			const requestId = draft.requestId === undefined ? undefined : String(draft.requestId);
			const seen = sender === undefined || requestId === undefined ? undefined : await tx.submissionByRequest(conversation.id, requestId);
			// The admission comes before this commit's own table write.
			const id = await conversation.submit(tx, draft);
			if (sender !== undefined && seen === undefined) {
				await tx.appendEntry(conversation.id, {
					kind: SENDER_ENTRY,
					data: { requestId: requestId ?? "", submissionId: Number(id), textSha256: textSha256(draft.content), sender },
				});
			}
			// The conversation an input is admitted on is the one the thread shows (shown-conversation.ts).
			await markShown(tx, Number(conversation.id));
			return id;
		}, context);
	} catch (error) {
		const id = (await conversation.submit(draft, context)).id;
		if (sender !== undefined) senderLost?.(error);
		return id;
	}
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
			await reads?.close();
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
			started = await serveOwnerReads(options.storeDir, addressed, status, context);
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
		harness = await Harness.open(
			storage,
			{ ...options.harness, onReport: (report) => log(`durable report: ${report.kind} ${String(report.error)}`) },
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
		// Which conversation the thread shows is ThroughLine's record; the program only follows, in memory, the conversation
		// its client last named, for the read socket: a cache refreshed on every named call, never a second record. A read never waits on a change of it (owner-read.ts): the generation moves at each
		// change, reads in flight are abandoned with REWOUND, and a read whose generation moved is never answered. Nothing
		// is followed until the client names a conversation, so a restarted program never guesses the root.
		let generation = 0;
		let followed: Conversation | undefined;
		const follow = (next: Conversation) => {
			if (followed?.id === next.id) return;
			generation += 1;
			reads?.abandon();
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
				waiting: options.approvals?.waiting() ?? [],
				program: { pid: process.pid, started_at: startedAt, build: BUILD === undefined ? null : { commit: BUILD.commit, durable_version: BUILD.durableVersion } },
				loaded: options.loaded ?? [],
			};
		};
		// Before resume and before carrying: the socket is serving (or recorded unavailable) before anything else can fail late.
		reads = await startReads({ generation: () => generation, conversation: () => followed }, ownerStatus);
		if (options.carryFrom !== undefined) {
			const summary = await carrySession(opened, root, options.carryFrom, options.storeDir, context);
			log(`carried ${JSON.stringify(summary.carried)} from ${summary.path} (${summary.alreadyCarried} already carried)`);
		}
		const approvals = options.approvals;
		if (approvals) {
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
		opened.resume();

		send({
			kind: "hello",
			protocol: PROTOCOL_VERSION,
			engine: ENGINE,
			version: DURABLE_VERSION,
			store: options.storeDir,
			agent: options.agentId,
			pid: process.pid,
			rootConversationId: Number(root.id),
		});
		approvals?.connect((question) => send({ kind: "question", question }));
		options.tools?.link.connect((call) => send({ kind: "tool", ...call }));

		let greeted = false;
		let watchSerial = 0;
		const handle = async (call: Call): Promise<unknown> => {
			const params = call.params ?? {};
			if (!CONVERSATION_METHODS.includes(call.method)) return await handleStoreWide(call.method, params);
			const conversation = await named(params);
			follow(conversation);
			return await handleConversation(call.method, conversation, params);
		};

		/** A call on the conversation the client named. */
		const handleConversation = async (method: Method, conversation: Conversation, params: Record<string, unknown>): Promise<unknown> => {
			switch (method) {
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
					const submissionId = await admit(conversation, draft, submitSender(params.sender), context, (error) =>
						log(`a message's sender was not stored: ${error instanceof Error ? error.message : String(error)}`),
					);
					const submission = await opened.submission(submissionId, context);
					if (submission === undefined) throw new Error("SUBMISSION_NOT_FOUND");
					// An idle input is placed in its admitting commit: the client learns the turn's user entry, its rewind point,
					// before any view, so a run cut off by a restart already carries it. Queued input has none yet.
					const record = await submission.status(context);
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
					// Wire input: the turn ref ThroughLine recorded for the first turn to remove, verbatim.
					if (typeof params.before !== "string") throw new Refused("REWIND_POINT_REQUIRED", "name the first turn to remove in params.before");
					// The fork is the whole rewind: Live Ledger adds nothing to it. Its ledger comes with the fork, as it was stored at
					// the entry the fork is made at (live-ledger.ts, the ledger document's `fork: "asOf"`).
					const rewound = await rewind(opened, conversation, params.before, context);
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
					// The whole view once; after that only what each commit changed (protocol.ts, `ViewUpdate`).
					let sent: WireView = watch.value as unknown as WireView;
					send({ kind: "view", watch: id, value: sent });
					watch.start(async (update) => {
						if (update.kind !== "value") return;
						const next = update.value as unknown as WireView;
						const change = viewUpdate(sent, next);
						sent = next;
						if (change !== undefined) send({ kind: "view", watch: id, ...change });
					});
					return { watch: id };
				}
				case "entries":
					return await readEntries(conversation, params);
				case "configure": {
					if (approvals && typeof params.runtimeMode === "string") approvals.mode = params.runtimeMode as RuntimeMode;
					if (params.tools !== undefined) await configureTools(params.tools);
					const change: { model?: { provider: string; modelId: string }; thinkingLevel?: string; instructions?: string } = {};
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
		const configureTools = async (value: unknown): Promise<void> => {
			// Wire input: every entry is an object naming its tool.
			if (!Array.isArray(value) || !value.every((entry) => typeof entry === "object" && entry !== null && typeof entry.name === "string")) {
				throw new Refused("TOOLS_INVALID", "params.tools is a list of tools, each with a name");
			}
			const tools = value as JsonObject[];
			const current = (await opened.snapshot(ThroughLineTools, context))?.tools ?? [];
			if (JSON.stringify(current) === JSON.stringify(tools)) return;
			await opened.commit(async (tx) => {
				(await tx.doc(ThroughLineTools)).tools = tools;
			}, context);
			options.tools?.install(tools as ToolDescriptor[]);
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
					const matched = await approvals.answer(String(params.key), answer);
					if (answer === "acceptForSession") {
						await opened.commit(async (tx) => {
							const stored = await tx.doc(SessionApprovals);
							stored.tools = approvals.sessionTools();
						}, context);
					}
					return { matched };
				}
			}
		};

		const onLine = (line: string) => {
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
					void stop(EXIT.protocol);
					return;
				}
				greeted = true;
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
			if (!greeted) {
				send({ kind: "error", id: message.id, code: "HELLO_REQUIRED", message: "send hello first" });
				return;
			}
			if (!METHODS.includes(message.method)) {
				send({ kind: "error", id: message.id, code: "UNKNOWN_METHOD", message: String(message.method) });
				return;
			}
			handle(message).then(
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

		const feed = lineSplitter(onLine);
		options.input.setEncoding("utf8");
		options.input.on("data", (chunk: string) => feed(chunk));
		// Closing the input stops the program, as closing stdin stops Pi's RPC mode.
		options.input.on("end", () => void stop(EXIT.ok));
		// A signal is a close too: Durable puts a waiting call back to pending without counting a restart.
		if (options.stop?.aborted) void stop(EXIT.ok);
		options.stop?.addEventListener("abort", () => void stop(EXIT.ok), { once: true });
		const closeBetweenTurns = async () => {
			log("a new build was shipped: closing once between turns");
			while (!stopping) {
				const inspection = await opened.inspect(context);
				if (inspection.submissions.length === 0 && inspection.tasks.every((task) => task.record.background)) {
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
