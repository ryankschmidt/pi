// The Pi Durable agent program: one process per agent store. It takes the store's lock, opens Pi Durable's Harness on
// SQLite, installs the same extensions every start, resumes what the last process left, and serves Pi Durable calls
// to one client as JSON lines (stdin and stdout on the Mac; the cell socket on the tower carries the same messages).

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Context } from "@earendil-works/chord";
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
	type SubmissionDraft,
	type SubmissionId,
	type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type CarrySummary, carryDurable, carrySession } from "./carry.ts";
import { brokerClassifier as claudeBroker, carryClaudeSession, type PersonClassifier } from "./carry-claude.ts";
import { brokerClassifier as codexBroker, carryCodexSession, JEV_BROKER_URL, type TypedClassifier } from "./carry-codex.ts";
import { lockStore, StoreAlreadyOwned, type StoreLock } from "./lock.ts";
import { reapLeftovers, startReaper } from "./reaper.ts";
import {
	type Call,
	ENGINE,
	encode,
	type Hello,
	isClientMessage,
	lineSplitter,
	METHODS,
	PROTOCOL_VERSION,
	type ProgramMessage,
} from "./protocol.ts";
import type { ApprovalAnswer, Approvals, RuntimeMode, ToolLink } from "./throughline-extensions.ts";
import { attachTranscript, type TranscriptWriter } from "./transcript.ts";
import { brokerJudge, type TurnJudge } from "./turn-check.ts";

export const DURABLE_VERSION: string = (() => {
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

/** Which conversation the agent's thread shows now: the root, or the newest fork after a rewind. */
type StoredBinding = { agentId: string | null; conversationId: number | null };
/** Tools the user accepted for the session in ThroughLine, so a restart keeps them. */
const SessionApprovals = defineDoc<{ tools: string[] }>({
	kind: "throughline.session-approvals",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({ tools: [] }),
});

const Binding = defineDoc<StoredBinding>({
	kind: "throughline.agent-binding",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({ agentId: null, conversationId: null }),
});

export type ProgramOptions = {
	/** Folder holding the store, its lock and transcript.jsonl. */
	storeDir: string;
	agentId: string;
	/** What the root conversation starts with when the store is new. */
	initialAgent: AgentChange;
	harness: Omit<HarnessOptions, "onReport">;
	input: Readable;
	output: Writable;
	/** Diagnostics; never the client's channel. */
	log?: (line: string) => void;
	/** ThroughLine approvals: the beforeTool hook asks through this object; the program carries its questions. */
	approvals?: Approvals;
	/** ThroughLine's tools: their calls leave on this link as `tool` messages and return as `toolResult`. */
	tools?: ToolLink;
	/** A session file to carry into the bound conversation before resuming; `carryKind` says which converter reads it. */
	carryFrom?: string;
	/** `pi` (default): a stock Pi session (carry.ts); `claude`: a Claude Code session; `codex`: a Codex rollout. */
	carryKind?: CarryKind;
	/** JEV classifiers for the claude and codex converters; the tower broker when absent. */
	carryClassifiers?: { claude?: PersonClassifier; codex?: TypedClassifier };
	/**
	 * Another Durable store to fork from at entry `upto` (see carry.ts): the new thread starts with exactly the source's
	 * history through that entry. `judge` answers the forked-turn check; the tower broker when absent.
	 */
	carryFromDurable?: { storeDir: string; upto: number; judge?: TurnJudge };
	/** Kill commands an earlier killed program left running, and watch this one's (see reaper.ts). */
	reap?: boolean;
	/** Called once the program has stopped, with its exit code. */
	onExit?: (code: number) => void;
};

export const EXIT = { ok: 0, failed: 1, alreadyOwned: 3, protocol: 4 } as const;

export async function runProgram(options: ProgramOptions): Promise<number> {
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

	if (options.reap) {
		const killed = reapLeftovers(options.storeDir);
		if (killed > 0) log(`stopped ${killed} command group(s) left by an earlier program`);
		startReaper(options.storeDir);
	}

	let harness: Harness | undefined;
	let transcript: TranscriptWriter | undefined;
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
			transcript?.detach();
			if (harness) await harness.close(context);
			await lock.release();
			return finish(code);
		})();
		return stopping;
	}

	try {
		const storage = await openNodeSqliteStorage(join(options.storeDir, "store.sqlite"));
		harness = await Harness.open(
			storage,
			{ ...options.harness, onReport: (report) => log(`durable report: ${report.kind} ${String(report.error)}`) },
			context,
		);
		// Before root() and resume(): nothing commits between the catch-up and the observer.
		transcript = await attachTranscript(harness, join(options.storeDir, "transcript.jsonl"), context);
		const opened = harness;
		const binding = await opened.snapshot(Binding, context);
		if (binding?.agentId != null && binding.agentId !== options.agentId) {
			throw new Error(`STORE_BINDING_MISMATCH: store belongs to agent ${binding.agentId}`);
		}
		let conversation: Conversation;
		if (binding?.conversationId != null) {
			const found = await opened.conversation(binding.conversationId as ConversationId, context);
			if (found === undefined) throw new Error("BOUND_CONVERSATION_MISSING");
			conversation = found;
		} else {
			conversation = await opened.root(context, { agent: options.initialAgent });
			await bind(conversation.id);
		}
		async function bind(id: ConversationId) {
			await opened.commit(async (tx) => {
				const stored = await tx.doc(Binding);
				stored.agentId = options.agentId;
				stored.conversationId = id;
			}, context);
		}
		if (options.carryFrom !== undefined) {
			const kind = options.carryKind ?? "pi";
			const summary = await carryFile(opened, conversation, options.carryFrom, kind, options.storeDir, options.carryClassifiers ?? {}, context);
			log(`carried ${kind} ${JSON.stringify(summary.carried)} from ${summary.path} (${summary.alreadyCarried} already carried)`);
		}
		if (options.carryFromDurable !== undefined) {
			const from = options.carryFromDurable;
			const summary = await carryDurable(opened, conversation, from.storeDir, from.upto, options.storeDir, from.judge ?? brokerJudge, context);
			log(`forked ${JSON.stringify(summary.carried)} from ${summary.source} at ${summary.upto} (turn check: ${summary.turnCheck?.verdict ?? "already carried"})`);
			// Success is reported only when code and JEV both found the forked turn equal to the source turn.
			if (summary.turnCheck !== null && summary.turnCheck.verdict !== "match") {
				throw new Error(`FORK_TURN_CHECK_FAILED: ${summary.turnCheck.verdict}: ${summary.turnCheck.reason ?? ""}`);
			}
		}
		const approvals = options.approvals;
		if (approvals) {
			const stored = await opened.snapshot(SessionApprovals, context);
			for (const tool of stored?.tools ?? []) approvals.allowForSession(tool);
		}
		opened.resume();

		const hello: Hello = {
			kind: "hello",
			protocol: PROTOCOL_VERSION,
			engine: ENGINE,
			version: DURABLE_VERSION,
			store: options.storeDir,
			agent: options.agentId,
			pid: process.pid,
			conversationId: Number(conversation.id),
		};
		send(hello);
		approvals?.connect((question) => send({ kind: "question", question }));
		options.tools?.connect((call) => send({ kind: "tool", ...call }));

		// A rewind moves the thread to another conversation; its watches end and the client opens new ones.
		async function stopWatches() {
			for (const watch of watches.values()) await watch.stop().catch(() => undefined);
			watches.clear();
		}
		let greeted = false;
		let watchSerial = 0;
		const handle = async (call: Call): Promise<unknown> => {
			const params = call.params ?? {};
			switch (call.method) {
				case "submit": {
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
					const submission = await conversation.submit(draft, context);
					return { submissionId: submission.id };
				}
				case "wait": {
					const submission = await opened.submission(params.submissionId as SubmissionId, context);
					if (submission === undefined) throw new Error("SUBMISSION_NOT_FOUND");
					return await submission.wait(context);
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
					const fork = await conversation.fork(
						params.entryId as EntryId,
						{ ownership: { kind: "ownerless" } },
						context,
					);
					await stopWatches();
					conversation = fork;
					await bind(fork.id);
					return { conversationId: fork.id };
				}
				case "watch": {
					const id = `w${++watchSerial}`;
					const watch = await conversation.watch(context);
					watches.set(id, watch);
					send({ kind: "view", watch: id, value: watch.value });
					watch.start(async (update) => {
						if (update.kind === "value") send({ kind: "view", watch: id, value: update.value, ops: update.ops });
					});
					return { watch: id };
				}
				case "unwatch": {
					const watch = watches.get(String(params.watch));
					watches.delete(String(params.watch));
					await watch?.stop();
					return { stopped: watch !== undefined };
				}
				case "entries":
					return await conversation.entries(
						{
							order: params.order === "descending" ? "descending" : "ascending",
							...(typeof params.minEntryId === "number" ? { minEntryId: params.minEntryId as EntryId } : {}),
							...(typeof params.maxEntryId === "number" ? { maxEntryId: params.maxEntryId as EntryId } : {}),
						},
						typeof params.limit === "number" ? params.limit : 100,
						params.cursor as never,
						context,
					);
				case "abortTask":
					return { state: await opened.abortTask(params.taskId as TaskId, context) };
				case "status": {
					const inspection = await opened.inspect(context);
					return {
						wake: opened.wake(),
						conversationId: conversation.id,
						scheduling: inspection.scheduling,
						liveTasks: inspection.tasks.length,
						openSubmissions: inspection.submissions.length,
					};
				}
				case "drain":
					return { draining: true };
				case "answer": {
					if (!approvals) throw new Error("APPROVALS_NOT_INSTALLED");
					const answer = String(params.answer) as ApprovalAnswer;
					const matched = approvals.answer(String(params.key), answer);
					if (answer === "acceptForSession") {
						await opened.commit(async (tx) => {
							const stored = await tx.doc(SessionApprovals);
							stored.tools = approvals.sessionTools();
						}, context);
					}
					return { matched };
				}
				case "configure": {
					if (approvals && typeof params.runtimeMode === "string") approvals.mode = params.runtimeMode as RuntimeMode;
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
				case "forkBefore": {
					// A rewind to just before an entry: fork at the entry before it, or start an empty conversation
					// when it was the first. The thread then shows the new conversation; nothing is deleted.
					const page = await conversation.entries(
						{ order: "descending", maxEntryId: (Number(params.entryId) - 1) as EntryId },
						1,
						undefined,
						context,
					);
					const previous = page.items[0];
					const agent = await conversation.agent(context);
					const next =
						previous === undefined
							? await opened.createConversation(
									{
										ownership: { kind: "ownerless" },
										agent: {
											...options.initialAgent,
											...(agent.model === undefined ? {} : { model: agent.model }),
											thinkingLevel: agent.thinkingLevel,
										},
									},
									context,
								)
							: await conversation.fork(previous.id, { ownership: { kind: "ownerless" } }, context);
					await stopWatches();
					conversation = next;
					await bind(next.id);
					return { conversationId: next.id, at: previous?.id ?? null };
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
				options.tools?.answer(message.id, { content: message.content, ...(message.isError === undefined ? {} : { isError: message.isError }) });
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

/** Which converter reads a carried session file. */
export type CarryKind = "pi" | "claude" | "codex";

/**
 * Carry one session file into the bound conversation with the converter for its kind. Every converter appends all of
 * the file's new records in one commit (Codex builds the drafts for all records first, because several Codex items
 * merge into one assistant message) and writes carried-from.json; a re-carry appends only what came after.
 */
async function carryFile(
	harness: Harness,
	conversation: Conversation,
	path: string,
	kind: CarryKind,
	storeDir: string,
	classifiers: { claude?: PersonClassifier; codex?: TypedClassifier },
	context: Context,
): Promise<CarrySummary> {
	switch (kind) {
		case "pi":
			return carrySession(harness, conversation, path, storeDir, context);
		case "claude":
			return carryClaudeSession(harness, conversation, path, storeDir, classifiers.claude ?? claudeBroker(), context);
		case "codex":
			return carryCodexSession(harness, conversation, path, storeDir, classifiers.codex ?? codexBroker(JEV_BROKER_URL, `carry-codex-${Date.now()}`), context);
	}
}
