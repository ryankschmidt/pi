// Live Ledger as a native Durable add-on (its specification of Nov 11, 2026, sections 4, 9 and 10). The behavior lives
// in the live-ledger logic module Ship Warden ships (shipped.ts), loaded when the program starts; this file only
// translates between Pi Durable and that module:
//   - one document per conversation holds the ledger (`liveledger.ledger.rewindable`), so it survives a restart. It is
//     declared the way Pi Durable's own agent document is, `history: "rewindable"` and `fork: "asOf"`: a fork starts
//     from the ledger as it was stored at the entry it forks at;
//   - history from before Live Ledger first loaded on a store is never sent to JEV (the lead's ruling of Nov 21, 2026,
//     after the measure of round 7). The first start with Live Ledger records, once, the newest entry the store holds;
//     every ledger of the store begins there: nothing at or below it is folded or asked about, and the messages typed
//     before it are carried whole at a boundary, under their own heading;
//   - the fold runs in the background. Each run end starts a task whose only act is one commit: it writes the run into
//     a queue document and, when no fold is live, creates the fold as a background task the conversation owns. A run
//     end gets one pass: the run that just ended is read first, then runs an earlier pass left unread, oldest first,
//     until rule 16's size; what is left waits for the next run end. The run and the next message never wait for the
//     broker;
//   - `beforeCompact` hands Pi Durable the account as the text of the compaction, so the agent's own model writes no
//     summary. Since Nov 29, 2026 the account is the agent's note, Ryan's last message whole, the conversation as the
//     handoff reader read it with Ryan's re-entry template, and the documents to read again (the module's Boundary.ts).
//     Ryan, Nov 29, 2026, ThroughLine thread 708f03b5: "I want the main message an agent receives post-compact to match
//     the output of the obsidian web clipper". The reader (tools/handoff-reader) is one child process started with the
//     node that runs this program; this file writes the conversation for it, gives it the recorded sender of every
//     message, waits for it up to a limit, and says no reading was made, with the reason, when it gives nothing.
//     A thread's first reading is of the whole conversation. Every later one is given the message the agent received
//     at the compaction before, word for word, and everything since, and nothing older: Ryan, the same day, "I don't
//     want the entire conversation processed again by a Terra agent. A Terra agent has already processed everything
//     up to the last compacting." That message is the compaction's own entry, so no second copy of it is kept;
//   - JEV is switched off by default (`jev` in the settings file): the fold records each run by code alone (files,
//     the note's place, each compaction's record, which listed documents were opened) and sends no request. Ryan, the
//     same day, on the filing of each line of each message as an ask or a rule: "This is wrong. This is an improper use
//     of Jev." And: "I think it's a mistake for us to be trying to use Jev to answer whether an ask has been settled."
//     A retiring path, kept reachable by that one setting; removed when Ryan's own pass at JEV replaces the line
//     filing, which is not the design to return to;
//   - `beforeRequest` adds one unstored message: for a note before a boundary, and "what jumps out" after one;
//   - two tools, `ledger_view` and `ledger_note` (the page's third, search_history, is history-tool.ts);
//   - a rewind is Pi Durable's fork and nothing else (rewind.ts): this file has no part in it. Nothing is appended to
//     the fork, nothing is asked on its next request, and its ledger holds nothing from above the rewind point, because
//     the value Pi Durable copies was stored before any of that existed (the lead's order of Nov 22, 2026: Ryan rewinds
//     an agent to take work out of its context);
//   - `live-ledger.json` beside the store is written for the conversation the thread shows, read from the store.
// An absent, unloadable or incompatible copy never stops the agent: the extension carries no hook and no tool, the
// reason is logged once, and compaction stays what it is without Live Ledger (setup.ts, `compactionSettings`). Its two
// task names stay defined, as tasks that end at once, so a store that holds one from an earlier start is not left
// waiting for a definition.
//
// Why a background task (Nov 20, 2026): a task a run's `afterRun` hook asks for is a child of the generation, and the
// run, the conversation and the next message wait for it (pi-durable spec, section 5.5). A conversation-owned task
// created with `background: true` is checkpointed like any task and "does not keep the parent busy" (pi-durable README,
// "Owned work belongs to its owner"; `TaskOptions.background`). With the broker slow or down, a fold the run waited for
// held every next message through its retries.
//
// Dan (IndyDevDan), self-compact-pi-agent's self-compact.ts and prompts.ts: the agent's own note returned word for word
// after a compaction, and guidance sent with a model call without being stored — adapt (row 8): a tool that saves the note in
// the agent's ledger document, and Durable's beforeRequest hook, because Durable agents have no Pi event bus and state
// lives in the store. Dan, durable-pi addons.ts: a JEV verdict stored as a memo of the task that asked — adopt (rows 6
// and 7).

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	CompactionTask,
	type ConversationId,
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
	type EntryId,
	type EntryRecord,
	type Extension,
	GenerationTask,
	type Harness,
	type HookApi,
	hook,
	type JsonObject,
	ResetEntry,
	hookTask,
	type TaskId,
	type TaskRuntime,
	type ToolExecutionApi,
	ToolTask,
	type Tx,
	type YieldDecision,
} from "@earendil-works/pi-durable";
import { isAttachmentNote } from "./attachments.ts";
import { Binding } from "./binding.ts";
import { forChildren } from "./built-env.ts";
import type { SubmitSender } from "./protocol.ts";
import { type BoundarySettings, boundaryLine } from "./setup.ts";
import { LIVE_LEDGER_FEATURE } from "./shipped.ts";
import { WorkDoc } from "./work.ts";

/** Where the logic module sits: the folder Ship Warden ships it to. */
export const LIVE_LEDGER_MODULE_DIR = LIVE_LEDGER_FEATURE.folder;
const EXTENSION_NAME = "live-ledger";
export const LEDGER_VIEW_TOOL = "ledger_view";
export const LEDGER_NOTE_TOOL = "ledger_note";
const ACCOUNT_MEMO = "liveledger.account";
/**
 * Rule 16: one pass of the fold stops starting runs once the typed-line and answer-line requests it sent add up to
 * this many characters. A run end gets one pass; the runs it did not reach are read at later run ends, so a thread
 * with a long history is caught up over its next run ends and never all at once (specification, section 11).
 */
const CATCH_UP_CHARS = 1_440_000;
/** Pi Durable's own blocking line below the window, used when `autoCompact` is off (specification 9.3 and 9.4). */
const DURABLE_RESERVE = 16384;
const PAGE = 500;
/** Why a run is pending when no fold has asked JEV about it yet (the reason of a run JEV failed on is the failure). */
const NOT_READ = "not read by JEV yet: this run ended before the fold reached it; it is read at a later run end";

// ─── The logic module, as this program reads it ─────────────────────────────

/** The files of the module's `dist/` this add-on imports, and the names it needs from them. */
/** The module's files under dist/ (the features manifest's contract). */
const MODULE_FILES = LIVE_LEDGER_FEATURE.contract.module_files;
/** The thirteen JEV command files of the specification's section 6: nine for the fold, four for the reading list. */
export const LIVE_LEDGER_COMMANDS: readonly string[] = [
	"operator-lines",
	"agent-lines",
	"agreement",
	"item-status",
	"offer-objection",
	"done-objection",
	"question-answered",
	"item-replaced",
	"own-answer",
	"reading-shape",
	"reading-correction",
	"reading-lens",
	"design-work",
];

type Lite = {
	id: number;
	kind: string;
	at: number;
	texts: string[];
	calls: { id: string; name: string; args: Record<string, unknown> }[];
	usage?: { input: number; cacheRead: number; cacheWrite: number; output: number };
	data?: unknown;
};
type Group = { entries: Lite[]; answer: number | null; counts: boolean };
type Pending = { from: number; to: number; run: number; reason: string; senders: Record<string, SubmitSender> };
type SenderRecord = { requestId: string; submissionId: number; textSha256: string; sender: SubmitSender };
type Note = { words: string; callId: string; at: number; entry: number | null; tokens: number | null };
type BoundaryAnswer = { entry: number; asked: boolean };
type Boundary = {
	entry: number;
	byLiveLedger: boolean;
	secondAsk: "none" | "due" | "done";
	dueAt: number | null;
	answer: BoundaryAnswer | null;
	answer2: BoundaryAnswer | null;
	reading: { path: string; read: boolean }[];
};
/** The fields of the module's ledger this add-on reads; the module owns the rest. */
type Ledger = { began?: number; processedThrough: number; runs: number; pending: Pending[]; unplacedSenders: SenderRecord[]; note?: Note; boundaries: Boundary[] };
type Post = (url: string, body: string) => Promise<{ status: number; text: string }>;
type JevResult = { ok: boolean } & Record<string, JsonValue>;
type Memo = (name: string, run: () => Promise<JevResult>) => Promise<JevResult>;
type SendResult = { answers: unknown; failure: string | null; stats: { sentLineChars: number } | null };
type Send = (requests: unknown[]) => Promise<SendResult>;
type ReadingSettings = { shapes: string; corrections: string; lenses: string; designDocument: string };
/** A message the conversation received, with who sent it, as the module's Messages.ts gives it. */
type Received = { entry: number; at: number; kind: "message" | "compaction"; by: string; from: string | null; text: string };
/** What the handoff reader gave at a compaction: Ryan's template filled out, or why there is none. */
type TemplateReading =
	| { ok: true; text: string; model: string; turns: number; firstEntry: number; lastEntry: number; passes: number; seconds: number; folder: string | null; from: number | null }
	| { ok: false; reason: string };

type LedgerModule = {
	MARK: string;
	commandsDir: string;
	/** The refusals the module tries again: the broker unreachable, a timeout, a busy or failing gateway. */
	TRANSIENT: RegExp;
	emptyLedger(): Ledger;
	/** A ledger that carries no `began` takes it, once, and its `processedThrough` is raised to it. */
	begunAt(ledger: Ledger, began: number): Ledger;
	entryLite(record: Record<string, unknown>): Lite;
	splitRuns(entries: Lite[], last: { first: number; answer: number } | null): Group[];
	/** Rule 15 with `lines` null: step 1 is done, the run is counted and recorded as pending with `run.failure` as its reason. */
	applyNext(
		ledger: Ledger,
		run: { run: number; entries: Lite[]; answer: number | null; senders: Record<number, SubmitSender>; cwd: string; exists: (path: string) => boolean; accounts?: Record<number, string>; failure: string },
		lines: null,
		next: Record<string, never>,
	): Ledger;
	foldRun(
		ledger: Ledger,
		group: Group,
		ctx: { senders: Record<number, SubmitSender>; cwd: string; exists: (path: string) => boolean; accounts?: Record<number, string> },
		send: Send,
		runNumber?: number,
	): Promise<Ledger>;
	pickReading(ledger: Ledger, settings: ReadingSettings, lastAnswer: string, send: Send): Promise<string[]>;
	/** One run recorded by code alone: no request, no item, no pending run; the second ask after a compaction by the code check. */
	recordRun(ledger: Ledger, group: Group, ctx: { cwd: string; exists: (path: string) => boolean }): Ledger;
	/** Every message among the entries with its recorded sender (joined by the hash of its text), and each compaction. */
	messagesOf(entries: Lite[]): Received[];
	/** The recorded speaker of each turn, by "E<entry>", for the reader's --turn-facts file. */
	turnFacts(messages: Received[]): Record<string, { speaker: string; from: string | null }>;
	/** The message an agent receives after a compaction; its first line carries MARK. */
	renderBoundary(
		ledger: Ledger,
		extra: { reason: string; firstKept: number | null; last: number; instructions?: string; messages: Received[]; after: Lite[]; reading: TemplateReading; documents: string[]; cwd?: string; lens?: string | null },
	): string;
	/** The documents to read again, from the record: named in the note, named in a message, or kept by the agent. */
	documentsFromRecord(ledger: Ledger, extra: { messages: Received[]; after: Lite[]; cwd?: string; file: (path: string) => number | null; lens?: string | null; work?: { id: string; title: string; status: string; step: boolean; files: string[]; changed?: number | null }[]; thread?: string }): string[];
	/** The reading recorded in an account's own text (its READING line), or undefined for an account that has none. */
	parseReaderLine(account: string): { ok: boolean } | undefined;
	/** ledger_view's text: the thread's record as code keeps it, and JEV's sections after it when its filing is switched on. */
	renderLedgerView(ledger: Ledger, extra: { messages: Received[]; after: Lite[]; pendingEntries: Record<number, Lite[]>; cwd?: string; jev: boolean }): string;
	sendRequests(requests: unknown[], post: Post, memo?: Memo): Promise<{ answers: unknown; failures: { command: string; reason: string }[]; stats: { sentLineChars: number } }>;
	fetchPost(broker: string | null): Post;
	projection(ledger: Ledger, meta: { agentId: string; storeDir: string; conversationId: number; updatedAt: number; lastAccount: string | null }): JsonObject;
	listCommands(dir: string): string[];
	loadCommand(name: string, dir: string): { questions: unknown };
	checkQuestions(questions: unknown): string[];
};
/** The functions the module must export (the features manifest's contract). */
const MODULE_FUNCTIONS = LIVE_LEDGER_FEATURE.contract.function_exports;

/**
 * The logic module the copy at `dir` gives, through one boundary: an absent file, a failed load, a missing export, a
 * missing command file or a question the module's own `checkQuestions` rejects each become a reason, never a thrown
 * error. The agent's start and the installer's check both call this, so they agree on what a usable copy is.
 */
export async function liveLedgerModule(dir: string): Promise<LedgerModule | string> {
	const files = MODULE_FILES.map((name) => join(dir, "dist", name));
	const absent = files.filter((file) => !existsSync(file));
	if (absent.length > 0) return `live ledger unavailable: no installed copy at ${absent.join(", ")}`;
	let exports: Record<string, unknown>;
	try {
		// A dynamic import on purpose: the copy lives outside this program's source and its absence must not stop the start.
		exports = Object.assign({}, ...(await Promise.all(files.map((file) => import(pathToFileURL(file).href)))));
	} catch (error) {
		return `live ledger unavailable: the copy at ${dir} did not load (${message(error)})`;
	}
	const missing: string[] = [
		...MODULE_FUNCTIONS.filter((name) => typeof exports[name] !== "function"),
		...(["MARK", "commandsDir"] as const).filter((name) => typeof exports[name] !== "string"),
	];
	if (!(exports.TRANSIENT instanceof RegExp)) missing.push("TRANSIENT");
	if (missing.length > 0) return `live ledger unavailable: the copy at ${dir} does not export ${missing.join(", ")}`;
	const module = exports as unknown as LedgerModule;
	try {
		const problems = commandProblems(module);
		if (problems.length > 0) return `live ledger unavailable: the copy at ${dir} has command files that cannot be asked (${problems.join("; ")})`;
	} catch (error) {
		return `live ledger unavailable: the command files of the copy at ${dir} could not be read (${message(error)})`;
	}
	return module;
}

/** Every command file the fold and the reading list ask, checked with the module's own `checkQuestions`. */
function commandProblems(module: LedgerModule): string[] {
	const present = new Set(module.listCommands(module.commandsDir));
	const problems = LIVE_LEDGER_COMMANDS.filter((name) => !present.has(name)).map((name) => `${name}: no command file`);
	for (const name of LIVE_LEDGER_COMMANDS.filter((command) => present.has(command))) {
		for (const problem of module.checkQuestions(module.loadCommand(name, module.commandsDir).questions)) problems.push(`${name}: ${problem}`);
	}
	return problems;
}

// ─── Settings (specification, section 10) ───────────────────────────────────

export type LiveLedgerSettings = {
	enabled: boolean;
	autoCompact: boolean;
	boundaryTokens: number;
	boundaryFraction: number;
	modelBoundaryTokens: Record<string, number>;
	keepRecentTokens: number;
	noteWindowTokens: number;
	shapes: string;
	corrections: string;
	lenses: string;
	designDocument: string;
	jevBroker: string | null;
	/**
	 * JEV in Live Ledger: the filing of each line of each message as an ask or a rule, the scoring of the reading list,
	 * and the check of the agent's answer after a compaction. Off by default since Nov 29, 2026, on Ryan's words that
	 * day. A retiring path: true runs the three as 0.5.x did; the code it switches on is removed when Ryan's own pass at
	 * JEV replaces it.
	 */
	jev: boolean;
	/** The handoff reader the compaction step starts; an empty string means none, and the message then says no reading was made. */
	reader: string;
	/** How long one model call of the reader may take, in seconds (the reader's --pass-timeout-ms). */
	readerPassSeconds: number;
	/** How long the compaction waits for the reader in all, in seconds; the reader is stopped after it. */
	readerTotalSeconds: number;
};

const VAULT = join(homedir(), "core-root/vault");
const LENSES = join(VAULT, "01_Projects/workbench/infra/workstream/onboarding-packs/packs/lenses");
export const DEFAULT_SETTINGS: LiveLedgerSettings = {
	enabled: true,
	autoCompact: true,
	boundaryTokens: 500000,
	boundaryFraction: 0.75,
	modelBoundaryTokens: {},
	// Ryan, Nov 29, 2026: "I don't want the 20,000 tokens kept word for word and given to an agent post compact if we're
	// giving it the terra output." The reading, his last message whole and the agent's note carry the conversation, so the
	// only thing kept word for word is the last message: Pi Durable keeps whole messages from the end until it has kept this
	// many tokens, so 1 keeps exactly the newest message, and with it the result of a tool call that message made, which
	// the model's API refuses to receive without the call. In a compaction that fires in the middle of a step, that is the
	// step in progress.
	keepRecentTokens: 1,
	noteWindowTokens: 32768,
	shapes: join(VAULT, "00_Core/Architecture/Intent-Layer/foundation/shape-adapter/corpus"),
	corrections: join(VAULT, "00_Core/Architecture/Intent-Layer/foundation/calibration-adapter/corpus"),
	lenses: LENSES,
	designDocument: join(LENSES, "Lens-Choose-the-Strongest-Design-for-the-Outcome-Requested-Opus-5-5-2026-11-07.md"),
	jevBroker: null,
	jev: false,
	reader: join(homedir(), "core-root/src/tools/handoff-reader/dist/handoff-reader.js"),
	// Chosen Nov 29, 2026 from the reader's own log and four readings made that day with Ryan's template on the fast
	// tier: 59 to 69 seconds for conversations of about 390,000 characters, 80 seconds for one of 716,000 characters (91
	// turns, compacted three times); the slowest call on record is about 330 seconds. One call gets ten minutes. The
	// whole wait is twenty-five: two calls and the conversion, for a conversation too long for one call.
	readerPassSeconds: 600,
	readerTotalSeconds: 1500,
};

const isInteger = (value: unknown, min: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= min;
const RULES: { [K in keyof LiveLedgerSettings]: { ok: (value: unknown) => boolean; is: string } } = {
	enabled: { ok: (v) => typeof v === "boolean", is: "a boolean" },
	autoCompact: { ok: (v) => typeof v === "boolean", is: "a boolean" },
	boundaryTokens: { ok: (v) => isInteger(v, 1000), is: "an integer of 1,000 or more" },
	boundaryFraction: { ok: (v) => typeof v === "number" && v > 0 && v <= 1, is: "a number above 0 and at most 1" },
	modelBoundaryTokens: {
		ok: (v) => typeof v === "object" && v !== null && !Array.isArray(v) && Object.entries(v).every(([key, n]) => key.length > 0 && isInteger(n, 1000)),
		is: "an object of model names to integers of 1,000 or more",
	},
	keepRecentTokens: { ok: (v) => isInteger(v, 1), is: "an integer of 1 or more" },
	noteWindowTokens: { ok: (v) => isInteger(v, 0), is: "an integer of 0 or more" },
	shapes: { ok: (v) => typeof v === "string", is: "a string" },
	corrections: { ok: (v) => typeof v === "string", is: "a string" },
	lenses: { ok: (v) => typeof v === "string", is: "a string" },
	designDocument: { ok: (v) => typeof v === "string", is: "a string" },
	jevBroker: { ok: (v) => typeof v === "string" || v === null, is: "a string or null" },
	jev: { ok: (v) => typeof v === "boolean", is: "a boolean" },
	reader: { ok: (v) => typeof v === "string", is: "a string" },
	readerPassSeconds: { ok: (v) => isInteger(v, 1), is: "an integer of 1 or more" },
	readerTotalSeconds: { ok: (v) => isInteger(v, 1), is: "an integer of 1 or more" },
};

/**
 * The settings file as it is now. A missing file or key means the default; a file that is not valid JSON means every
 * default and one line; a value of the wrong type or out of range takes its default with one line.
 */
export function readLiveLedgerSettings(file: string, log: (line: string) => void): LiveLedgerSettings {
	const settings = { ...DEFAULT_SETTINGS };
	if (!existsSync(file)) return settings;
	let stored: unknown;
	try {
		stored = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		log(`live ledger settings: ${file} is not valid JSON; every default is used`);
		return settings;
	}
	if (typeof stored !== "object" || stored === null || Array.isArray(stored)) {
		log(`live ledger settings: ${file} is not a JSON object; every default is used`);
		return settings;
	}
	for (const key of Object.keys(RULES) as (keyof LiveLedgerSettings)[]) {
		const value = (stored as Record<string, unknown>)[key];
		if (value === undefined) continue;
		if (RULES[key].ok(value)) (settings as Record<string, unknown>)[key] = value;
		else log(`live ledger settings: ${key} is not ${RULES[key].is}; its default is used in ${file}`);
	}
	return settings;
}

/**
 * The settings file, read again whenever it changes: each call compares the file's modification time, size and inode
 * with the last read and reads it only when one differs, so an edit applies at the next request or threshold check of
 * every running agent, with no restart. A changed file that reads the same says nothing; one that changes a value
 * says so in one line. `enabled` and `jevBroker` decide what the program builds at start, so a change to them waits
 * for the next start, and the line says that too.
 */
export function watchLiveLedgerSettings(file: string, log: (line: string) => void): () => LiveLedgerSettings {
	const stamp = (): string => {
		try {
			const stat = statSync(file);
			return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
		} catch {
			return "absent";
		}
	};
	let seen = stamp();
	let current = readLiveLedgerSettings(file, log);
	const atStart = { enabled: current.enabled, jevBroker: current.jevBroker };
	return () => {
		const now = stamp();
		if (now === seen) return current;
		seen = now;
		const next = readLiveLedgerSettings(file, log);
		const changed = (Object.keys(next) as (keyof LiveLedgerSettings)[]).filter((key) => JSON.stringify(next[key]) !== JSON.stringify(current[key]));
		if (changed.length > 0) {
			const atNextStart = changed.filter((key) => key in atStart);
			log(`live ledger settings: ${file} changed ${changed.join(", ")}; in effect now${atNextStart.length > 0 ? `, except ${atNextStart.join(", ")}, which take effect at the next start` : ""}`);
		}
		current = { ...next, ...atStart };
		return current;
	};
}

// ─── What the add-on gives the program ──────────────────────────────────────

/** A run as Pi Durable reports it at its end: its first entry, its answer entry and its last entry. */
type RunFacts = { first: number; answer: number; last: number };
/**
 * The runs that ended and no fold has read yet, and the fold that is reading them. One per conversation; a fork starts
 * with an empty one (the old conversation's run ends are not the fork's), and the fork's first fold catches up from its
 * ledger's `processedThrough` by the entries themselves: a fork's ledger is the one stored at the entry it was made
 * at, so the runs whose fold had not been stored by then (as a rule the run that ends at that entry) are read there.
 */
type Queue = { runs: RunFacts[]; task: number | null };
const queueDoc = defineDoc<Queue>({
	kind: "liveledger.queue",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: () => true,
	initial: () => ({ runs: [], task: null }),
});

/**
 * Where the ledgers of this store begin: the newest entry the store held when Live Ledger first loaded on it, 0 when
 * it held none, null until then. One per store, written once. Entry ids come from one counter for the whole store, so
 * the one id serves the root, every rewind's fork and every sub-agent's conversation. Nothing at or below it is ever
 * sent to JEV.
 */
type Began = { entry: number | null };
const beganDoc = defineDoc<Began>({
	kind: "liveledger.began",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({ entry: null }),
});

type StartRuntime = TaskRuntime<RunFacts, { phase: "start" }, null, object>;
type FoldCheckpoint = { phase: "fold"; pass: number };
type FoldRuntime = TaskRuntime<null, FoldCheckpoint, null, object>;
const done = { status: "terminal", outcome: { status: "completed", result: null } } as const;

/**
 * `liveledger.fold-start`: the task a run's end asks for. The run waits for it, so its only act is one commit and it
 * never calls the broker (9.1, rebuilt Nov 20, 2026).
 */
function startTask(start: (run: RunFacts, runtime: StartRuntime, context: Context) => Promise<void>) {
	return defineTask<RunFacts, { phase: "start" }, null>({
		name: "liveledger.fold-start",
		version: 1,
		initial: () => ({ phase: "start" }),
		phases: { start: (running, runtime, context) => start(running.input, runtime, context) },
		abort: async (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }) as const, context),
	});
}

/**
 * `liveledger.fold`: a background task the conversation owns. Each phase invocation is one pass that ends in one
 * commit. A run end gets one pass: when another run ended while a pass worked, the commit sets the next pass's
 * checkpoint instead of ending the task. An explicit abort ends it as aborted; the runs it had not read stay in the
 * queue and the next run end starts a new fold.
 */
function foldTask(pass: (pass: number, runtime: FoldRuntime, context: Context) => Promise<void>) {
	return defineTask<null, FoldCheckpoint, null>({
		name: "liveledger.fold",
		version: 1,
		initial: () => ({ phase: "fold", pass: 1 }),
		phases: { fold: (running, runtime, context) => pass(running.state.checkpoint.pass, runtime, context) },
		abort: async (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }) as const, context),
	});
}

type KeepWorking = { compaction: number; words: string; request?: string };
type KeepRuntime = TaskRuntime<KeepWorking, { phase: "keep" }, YieldDecision, object>;
/**
 * `liveledger.keep-working`: the task the first answer after an automatic compaction asks for. Its one commit stores who
 * sends the next message and completes with it, and Pi Durable then continues the same run on that message. A task and
 * not the hook's own continuation, because only a commit can store the sender, and a message this program writes is
 * never left for a reader to take as someone's typing.
 */
function keepWorkingTask(keep: (input: KeepWorking, runtime: KeepRuntime, context: Context) => Promise<void>) {
	return defineTask<KeepWorking, { phase: "keep" }, YieldDecision>({
		name: "liveledger.keep-working",
		version: 1,
		initial: () => ({ phase: "keep" }),
		phases: { keep: (running, runtime, context) => keep(running.input, runtime, context) },
		abort: async (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }) as const, context),
	});
}
/**
 * What the agent is sent once its answer to Ryan's two questions is saved, after an automatic compaction. The account's
 * last line told it this message would come ("When your answer is saved you are told so in this same turn, every tool
 * runs again, and you go back to that message then."). Chosen by an agent, not dictated by Ryan (Linear WCC-462, WCC-497).
 */
const keepWorkingWords = (): string =>
	"[live ledger] Your answer is saved. Tools are available again. Resume the outcome Ryan asked for, not a plan your reflection ruled out. Check his original words and later changes against the next step. If you found a material conflict, withdraw the affected proposal and any request to approve it. Keep the useful work. Adopt the strongest alternative or investigate until you find one. Within your authority, change the work and test it against the failure before you ask for approval. Show what changed and what remains unproved. If the plan still serves the outcome, continue from the first unfinished step. Honor any hold or stop.";
/** The sender stored with that message: the program, never a person. Live Ledger lists it as the system's. */
const KEEP_WORKING_SENDER: SubmitSender = { by: "system", source: "live-ledger", threadId: null, scheduledTaskId: null, messageId: null };
/** How that sender record's request id begins; the compaction's entry follows. */
const KEEP_WORKING_REQUEST = "live-ledger:keep-working:";
/**
 * What the agent is sent when its message after a compaction is not taken as the answer to Ryan's two questions: it is
 * under 400 characters, or it came before every document on the readback list was opened (the account says so: "your
 * answer is not taken until you have opened every document on the list"). The number is said only here, to an agent that
 * fell under it: Ryan took it out of the message on Dec 8, 2026, after an agent's own reasoning showed it planning
 * around the number instead of the material. Chosen by an agent, not dictated by Ryan (Linear WCC-497).
 */
const answerOwedWords = (unopened: readonly string[] | null): string =>
	unopened === null
		? "[live ledger] Your message just now is not taken as your answer to Ryan's two questions: it is under 400 characters, and no answer that engages with the onboarding material is that short. His questions come before any other work. Read each document on your readback list, then answer both questions, at the end of the account, in one message."
		: `[live ledger] Your answer is not taken yet: you have not opened ${unopened.length === 1 ? "this document" : "these documents"} on your readback list: ${unopened.join(", ")}. Read ${unopened.length === 1 ? "it" : "them"} in full, then answer Ryan's two questions again in one message.`;
/** How the sender record of that message begins; the compaction's entry and the number of the try follow. */
const ANSWER_OWED_REQUEST = "live-ledger:answer-owed:";
/**
 * The circuit breaker on that message. Ryan, Dec 8, 2026, thread 076a04d0: "why would we allow a short answer?" and "The
 * strongest choice is every agent engaging with the lens, saying what jumps out at it, and not moving forward until it
 * does." So the agent is asked until it answers, and this number is not a count of allowed skips: it stops a model that
 * will never answer from being sent requests without end on Ryan's subscription. After it the run ends with every tool
 * but reading still refused and the question asked again at the next request. Chosen by an agent.
 */
const ANSWER_OWED_TRIES = 10;
/** How far back the checks after a compaction look: far enough that reading a long list in pieces does not lose the compaction. */
const AFTER_COMPACTION_ENTRIES = 600;
/** The words of the account that state the rule `unopenedSince` enforces (Live Ledger's module, `afterTheBoundary`, since 0.6.7). */
const OPENED_RULE = "your answer is not taken until you have opened every document on the list";
/** A row of the account's readback list, as Live Ledger's module writes it ("READ path | why | N characters"). */
const READBACK_ROW = /^READ (.+?)(?: lines \d+-\d+)? \| .+ \| \d+ characters$/;

export type LiveLedger = {
	/**
	 * Always named `live-ledger`, so stored conversations resolve it after a restart. When Live Ledger is not running
	 * it has no hook and no tool; its task names are still defined, as tasks that end at once.
	 */
	extension: Extension;
	/**
	 * Live Ledger's boundary settings as the settings file says now, for `harnessSettings` (the program adds its model
	 * catalog); undefined when it is not running.
	 */
	boundary: (() => Omit<BoundarySettings, "models">) | undefined;
	/** Writes `live-ledger.json` for the conversation the thread shows when the file is missing or behind its document. */
	syncFile: ((harness: Harness, context: Context) => Promise<void>) | undefined;
	/**
	 * Records, the first time Live Ledger runs on a store, the newest entry the store holds: its ledgers begin there.
	 * Until Dec 22, 2026 it also moves each ledger 0.5.0 or 0.5.1 stored into the document kind a fork starts from
	 * (`olderLedgerDoc`). The program calls it once the store is open, before anything resumes. A failure is logged and
	 * changes nothing else.
	 */
	begin: ((harness: Harness, context: Context) => Promise<void>) | undefined;
	/**
	 * For a fork for another thread made at entry `at` of conversation `from`: the writer that gives the fork its source's
	 * ledger as it is now, when that ledger has read nothing past `at`. Pi Durable's `asOf` gives the fork the ledger as
	 * it stood at the commit of entry `at`; the folds of the turns up to `at` land after that commit, in the background,
	 * so a fork made at the newest turn started several runs behind (the first real fork, Nov 26, 2026: run 12 of 16),
	 * and read those turns again. A ledger that has read past `at` (a rewind, an older turn) keeps `asOf`: it holds what
	 * the fork does not. Undefined when nothing is to be carried.
	 */
	carryToFork: ((harness: Harness, from: ConversationId, at: number, context: Context) => Promise<((tx: Tx, id: ConversationId) => Promise<void>) | undefined>) | undefined;
	/** `ledger_view` and `ledger_note`: they write nothing but the agent's own ledger document, so approvals pass them like read. */
	readOnlyTools: readonly string[];
	/** Why Live Ledger is not running, when it is not. */
	missing: string | undefined;
	/** The documents and tasks, for tests and proofs. */
	doc: ReturnType<typeof ledgerDoc> | undefined;
	queue: typeof queueDoc;
	began: typeof beganDoc;
	startTask: ReturnType<typeof startTask>;
	foldTask: ReturnType<typeof foldTask>;
};

export type LiveLedgerOptions = {
	/** The store folder; `live-ledger.json` is written beside the store. */
	storeDir: string;
	/** The program's working folder: where relative paths in tool calls resolve when a conversation names no folder. */
	cwd: string;
	log: (line: string) => void;
	/** The module copy; default the pinned one. */
	dir?: string;
	/** The settings file; default `live-ledger.json` in pi's agent folder. */
	settingsFile?: string;
	/** Sends one request to the JEV broker; default the module's own fetch with its 30-second timeout. */
	post?: Post;
	/**
	 * The other thread a conversation belongs to (threads.ts), as bash gets it in PI_SESSION_ID; a conversation with none
	 * is the store's own thread, named by the store's folder. Live Ledger 0.6.15 reads what that thread's shared workspace
	 * saved before Dec 10, 2026 by this name.
	 */
	threadOf?: (conversationId: number) => string | undefined;
	/** Where a newly installed module copy is copied before it is loaded in place; default `~/.local/state/live-ledger/loaded`. */
	loadedCopies?: string;
};

/**
 * A copy of the installed module folder under `root`, one per installed version and stamp, shared by every program on
 * the machine. Loading from a new folder gives every file of the module a new URL, so the whole module is fresh: an ES
 * module re-imported from the same folder would load its entry files again and keep the files they import from the
 * first load, two versions mixed. The folder holds only `dist`, `commands` and `package.json` (no dependencies).
 */
function moduleCopy(dir: string, root: string, stamp: string): string {
	let version = "unknown";
	try {
		version = String((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version?: unknown }).version ?? "unknown");
	} catch {
		// the stamp alone names the copy
	}
	const copy = join(root, `${version}-${createHash("sha256").update(stamp).digest("hex").slice(0, 12)}`);
	if (existsSync(join(copy, "package.json"))) return copy;
	mkdirSync(root, { recursive: true });
	const making = `${copy}.making-${process.pid}`;
	cpSync(dir, making, { recursive: true, filter: (from) => basename(from) !== "node_modules" });
	try {
		renameSync(making, copy);
	} catch (error) {
		// Another program made the same copy first; that one is used.
		rmSync(making, { recursive: true, force: true });
		if (!existsSync(join(copy, "package.json"))) throw error;
	}
	return copy;
}

/**
 * The ledger of one conversation. Its history is kept and a fork starts from the value stored at the entry it forks at
 * (pi-durable spec, section 3.7), as Pi Durable's own `pi.agent` document does: that is the whole of what Live Ledger
 * does at a rewind. A whole copy is stored every 32 writes (the number in pi-durable's README) and only what a write
 * changed in between; the fold writes with `assign`, because a write that set every field again would store the whole
 * ledger at every fold (measured Nov 22, 2026: 500 folds of a ledger that ends at 686 KB take 174 MB that way and
 * 10 MB this way; the document that kept no history took 1.6 MB).
 */
const ledgerDoc = (module: LedgerModule) =>
	defineDoc<JsonObject>({
		kind: "liveledger.ledger.rewindable",
		version: 1,
		scope: "conversation",
		history: "rewindable",
		fork: "asOf",
		checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 31,
		initial: () => module.emptyLedger() as unknown as JsonObject,
	});
/**
 * A retiring path, removal date Dec 22, 2026: the ledger document as 0.5.0 and 0.5.1 declared it (only its current
 * value kept, copied whole into every fork, which is how a rewind's fork came to hold what lay above the rewind
 * point). Pi Durable refuses a definition whose history or fork setting differs from the stored document's ("a kind
 * change requires explicit copy and retirement", its spec, section 12), so the ledger has a new kind and `begin`
 * moves each stored one into it once. Used for nothing else.
 */
const olderLedgerDoc = defineDoc<JsonObject>({
	kind: "liveledger.ledger",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	checkpointWhen: () => true,
	initial: () => ({}),
});

const isRecord = (value: unknown): value is Record<string, JsonValue> => value !== null && typeof value === "object" && !Array.isArray(value);
/**
 * Sets `holder[key]` to `to` by changing only what differs: a field of an object, an element of a list, never the
 * whole of either when part of it stays. What the document stores for a write is what the write changed.
 */
function assign(holder: Record<string, JsonValue> | JsonValue[], key: string | number, to: JsonValue): void {
	const from = (holder as Record<string | number, JsonValue>)[key];
	if (isRecord(from) && isRecord(to)) {
		for (const name of Object.keys(from)) if (!(name in to)) delete from[name];
		for (const [name, value] of Object.entries(to)) assign(from, name, value);
	} else if (Array.isArray(from) && Array.isArray(to)) {
		if (from.length > to.length) from.length = to.length;
		to.forEach((value, index) => (index < from.length ? assign(from, index, value) : from.push(value)));
	} else if (from !== to && JSON.stringify(from) !== JSON.stringify(to)) (holder as Record<string | number, JsonValue>)[key] = to;
}

/**
 * The add-on. Absent, switched off or unusable: no hook, no tool, the reason logged, no boundary settings; the two task
 * names end at once, so a fold or a starter a store still holds from an earlier start completes instead of waiting
 * for a definition (a waiting starter would hold its run, and the conversation, for good).
 */
export async function loadLiveLedger(options: LiveLedgerOptions): Promise<LiveLedger> {
	const off = (missing: string): LiveLedger => {
		options.log(missing);
		const start = startTask(async (_run, runtime, context) => runtime.commit(() => done, context));
		const fold = foldTask(async (_pass, runtime, context) => runtime.commit(() => done, context));
		const keepWorking = keepWorkingTask(async (_input, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: {} } }) as const, context));
		return {
			extension: defineExtension({ name: EXTENSION_NAME, tasks: [start, fold, keepWorking] }),
			boundary: undefined,
			syncFile: undefined,
			begin: undefined,
			carryToFork: undefined,
			readOnlyTools: [],
			missing,
			doc: undefined,
			queue: queueDoc,
			began: beganDoc,
			startTask: start,
			foldTask: fold,
		};
	};
	const current = watchLiveLedgerSettings(options.settingsFile ?? join(getAgentDir(), "live-ledger.json"), options.log);
	if (!current().enabled) return off("live ledger is switched off in its settings file");
	const module = await liveLedgerModule(options.dir ?? LIVE_LEDGER_MODULE_DIR);
	if (typeof module === "string") return off(module);
	// Said once at start, so a missing reader is known before the first compaction needs it.
	const reader = current().reader;
	if (reader !== "" && !existsSync(reader)) options.log(`live ledger: the handoff reader is not at ${reader}; until it is, the message after a compaction has no reading of the conversation with Ryan's re-entry template`);
	const parts = build(module, current, options);
	return {
		extension: parts.extension,
		boundary: () => {
			const settings = current();
			return {
				autoCompact: settings.autoCompact,
				boundaryTokens: settings.boundaryTokens,
				boundaryFraction: settings.boundaryFraction,
				modelBoundaryTokens: settings.modelBoundaryTokens,
				keepRecentTokens: settings.keepRecentTokens,
			};
		},
		syncFile: parts.syncFile,
		begin: parts.begin,
		carryToFork: parts.carryToFork,
		readOnlyTools: [LEDGER_VIEW_TOOL, LEDGER_NOTE_TOOL],
		missing: undefined,
		doc: parts.doc,
		queue: queueDoc,
		began: beganDoc,
		startTask: parts.start,
		foldTask: parts.fold,
	};
}

// ─── Reading the store as the module reads it ───────────────────────────────

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The text blocks of an entry's model messages; a string content is one block. */
function textBlocks(entry: EntryRecord): string[] {
	const blocks: string[] = [];
	for (const item of entry.model ?? []) {
		const content = (item as { content?: unknown }).content;
		if (typeof content === "string") blocks.push(content);
		else if (Array.isArray(content)) for (const part of content as { type?: string; text?: string }[]) if (part.type === "text") blocks.push(part.text ?? "");
	}
	return blocks;
}
const entryText = (entry: EntryRecord | undefined): string => (entry === undefined ? "" : textBlocks(entry).join("\n"));
/** Rule 14 and 9.3: an answer after a boundary is an assistant entry whose text blocks total 400 characters or more. */
const isLongAnswer = (entry: EntryRecord): boolean => entry.kind === "pi.assistant" && textBlocks(entry).reduce((sum, text) => sum + text.length, 0) >= 400;
/** The paths an assistant entry asked the `read` tool for, made absolute against the agent's folder. */
function readsOf(entry: EntryRecord, cwd: string): string[] {
	if (entry.kind !== "pi.assistant") return [];
	const paths: string[] = [];
	for (const item of entry.model ?? []) {
		const content = (item as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const part of content as { type?: string; name?: string; arguments?: { path?: unknown } }[]) {
			if (part.type !== "toolCall" || part.name !== "read" || typeof part.arguments?.path !== "string") continue;
			const path = part.arguments.path;
			paths.push(path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(cwd, path));
		}
	}
	return paths;
}
/**
 * The documents on a compaction's readback list that are files now and that no `read` call has opened since the
 * compaction, up to entry `before` when given. Entries are the newest first, as the checks read them.
 */
export function unopenedSince(recent: readonly EntryRecord[], compaction: EntryRecord, cwd: string, before?: number): string[] {
	// The rule binds only an account that states it. An account written before Live Ledger's module 0.6.7 never told its
	// agent that every listed document had to be opened, so an answer given to it stands on the 400 characters alone. For
	// 31 minutes on Dec 8, 2026 (programs 0.1.42 and 0.1.43, 6:39 to 7:10 AM PST) the rule was applied to every compaction still in view, and
	// an agent that had answered at 3:04 AM was locked again at 6:48 AM for a document its old account had listed.
	const account = entryText(compaction);
	if (!account.includes(OPENED_RULE)) return [];
	const listed = account.split("\n").map((line) => READBACK_ROW.exec(line)?.[1]).filter((path): path is string => path !== undefined);
	if (listed.length === 0) return [];
	const opened = new Set<string>();
	for (const entry of recent) {
		const id = Number(entry.id);
		if (id > Number(compaction.id) && (before === undefined || id < before)) for (const path of readsOf(entry, cwd)) opened.add(path);
	}
	return listed.filter((path) => !opened.has(resolve(cwd, path)) && isFile(resolve(cwd, path)));
}
/**
 * Whether this program has already told the agent, for this compaction, that its answer is saved (`keepWorking`'s
 * stored sender record). What it said stands: a rule added afterwards does not take a saved answer back. On Dec 8, 2026
 * this thread's record shows the message sent twice for one compaction, at entries 25112 and 27031, with a lock between.
 */
const saidSaved = (recent: readonly EntryRecord[], compaction: EntryRecord): boolean => {
	const request = `${KEEP_WORKING_REQUEST}${Number(compaction.id)}`;
	return recent.some((entry) => entry.kind === "throughline.sender" && (entry.data as { requestId?: unknown } | undefined)?.requestId === request);
};
/**
 * Whether Ryan's two questions have an answer after this compaction: this program already said so, or there is a
 * message of 400 characters or more, given once every listed document had been opened. The account tells the agent so
 * ("your answer is not taken until you have opened every document on the list"); the asks, the tool refusal and the
 * end-of-answer check all use this one rule.
 */
export const answeredSince = (recent: readonly EntryRecord[], compaction: EntryRecord, cwd: string): boolean =>
	saidSaved(recent, compaction) ||
	recent.some((entry) => Number(entry.id) > Number(compaction.id) && isLongAnswer(entry) && unopenedSince(recent, compaction, cwd, Number(entry.id)).length === 0);
/**
 * The tools an agent keeps between a compaction and its answer to Ryan's question: reading the documents its readback
 * list names, and looking back at its own record. Every other tool waits for the answer (`answerFirstHook`).
 */
export const BEFORE_THE_ANSWER_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls", "tool_search", "search_history", "ledger_view", "work_view", "file_query", "inspect_image"]);
/** Why a tool did not run before the answer: what the check is for and what is lost without it, as Ryan's rule for a refusal asks. */
const answerFirstWords = (tool: string, compaction: number): string =>
	`[live ledger] ${tool} did not run. Your context was compacted at entry ${compaction}, and Ryan's two questions at the end of the account have no answer from you yet. The answer comes before any other work: after a compaction you work from an account instead of the conversation itself, and your answer is how Ryan sees that you have got back what you lost. Without it he cannot tell whether what you do next rests on the account or on what you misremember; on Dec 6, 2026 an agent went on working for two hours without answering, until Ryan stopped it. Read what you need first (${[...BEFORE_THE_ANSWER_TOOLS].join(", ")}), then answer his two questions in one message of your own, text only. It is taken once you have opened every document on your readback list, and every tool works again after that.`;
const isFile = (path: string): boolean => {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
};
const numbers = (n: number) => n.toLocaleString("en-US");

type EntryQuery = { order: "ascending" | "descending"; minEntryId?: EntryId; maxEntryId?: EntryId };
type Reader = (query: EntryQuery, limit: number, cursor: never) => Promise<{ items: readonly EntryRecord[]; next?: unknown }>;

/** The entries a reader shows between two ids, ascending, 500 a page: one page is held at a time. */
async function* readPages(read: Reader, min: number, max: number | undefined): AsyncGenerator<readonly EntryRecord[]> {
	if (max !== undefined && max < min) return;
	const query: EntryQuery = { order: "ascending", minEntryId: min as EntryId, ...(max === undefined ? {} : { maxEntryId: max as EntryId }) };
	let page = await read(query, PAGE, undefined as never);
	yield page.items;
	while (page.next !== undefined && page.next !== null) {
		page = await read(query, PAGE, page.next as never);
		yield page.items;
	}
}
/** Every entry a reader shows between two ids, ascending: for a range that is one run, or what an account prints. */
async function readRange(read: Reader, min: number, max: number | undefined): Promise<EntryRecord[]> {
	const all: EntryRecord[] = [];
	for await (const page of readPages(read, min, max)) all.push(...page);
	return all;
}
/**
 * `work`, unless `signal` is aborted first: a close or an abort must not wait for a broker that is not answering.
 * What the broker still answers afterwards is dropped.
 */
async function unlessStopped<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	work.catch(() => undefined);
	if (signal === undefined) return await work;
	let stop = () => {};
	const stopped = new Promise<never>((_resolve, reject) => {
		stop = () => reject(new Error("stopped while waiting for JEV"));
	});
	if (signal.aborted) stop();
	else signal.addEventListener("abort", stop, { once: true });
	try {
		return await Promise.race([work, stopped]);
	} finally {
		signal.removeEventListener("abort", stop);
	}
}

/**
 * The conversation the thread shows, read from the store: among the conversations no task owns (the root and every
 * rewind's fork), the one with the newest sign of use, which is its own newest user message or, when it has none
 * yet, its creation. Ids come from one counter for the whole store, so they order these events. A fork that was just
 * made is the thread's until an older conversation gets a newer message (a rewind whose answer never reached the
 * client leaves such a fork behind); an old conversation's late fold or late summary is not a message and changes nothing.
 *
 * What it reads: no entry when the store holds one such conversation (no rewind was ever made). Otherwise a
 * conversation's own entries, newest first, back to its newest user message, and only for a conversation that could
 * still be the newest: one whose newest entry of any kind is older than the best found so far is not read.
 */
async function threadConversation(tx: Tx): Promise<number | undefined> {
	const open: { id: number; newest: number }[] = [];
	let page = await tx.scanConversations({}, 200);
	for (;;) {
		for (const conversation of page.items) {
			if (conversation.owner !== undefined) continue;
			open.push({ id: Number(conversation.id), newest: Math.max(Number(conversation.id), Number((await tx.latestEntryId(conversation.id)) ?? 0)) });
		}
		if (page.next === undefined || page.next === null) break;
		page = await tx.scanConversations({}, 200, page.next);
	}
	if (open.length <= 1) return open[0]?.id;
	let best: { id: number; mark: number } | undefined;
	for (const conversation of open.sort((a, b) => b.newest - a.newest)) {
		if (best !== undefined && conversation.newest < best.mark) break;
		const mark = Math.max(conversation.id, await newestOwnUserEntry(tx, conversation.id as ConversationId));
		if (best === undefined || mark > best.mark) best = { id: conversation.id, mark };
	}
	return best?.id;
}
/** The newest user entry a conversation itself holds (not one it inherits from the conversation it was forked from), or 0. */
async function newestOwnUserEntry(tx: Tx, conversationId: ConversationId): Promise<number> {
	// A conversation's own entries all have ids above its own id; the ones it inherits lie below it and are not read.
	const query = { conversationId, order: "descending" as const, minEntryId: (Number(conversationId) + 1) as EntryId };
	let page = await tx.scanEntries(query, 100);
	for (;;) {
		for (const entry of page.items) if (entry.kind === "pi.user") return Number(entry.id);
		if (page.next === undefined || page.next === null) return 0;
		page = await tx.scanEntries(query, 100, page.next);
	}
}

function build(module: LedgerModule, current: () => LiveLedgerSettings, options: LiveLedgerOptions) {
	// A program loads Live Ledger once, at its start, so a ship of the module reached a running thread only when its program
	// started again: on Dec 11, 2026 Live Ledger 0.6.12 was installed at 9:05 AM PST and thread 076a04d0, whose program had
	// started at 5:41 AM, compacted at 9:06 AM with the old module and its 275 index rows; thread 27dc057f, signalled to
	// close between turns at 9:18 AM, was still in the same run when it compacted at 9:49 AM with the old module. At each
	// compaction the installed copy's package.json is compared with the one loaded; when it differs, the new copy is loaded
	// in place before the account is made, and every later use of the module in this program is the new copy's.
	const moduleDir = options.dir ?? LIVE_LEDGER_MODULE_DIR;
	const moduleStamp = (): string => {
		try {
			const stat = statSync(join(moduleDir, "package.json"));
			return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
		} catch {
			return "absent";
		}
	};
	let loadedStamp = moduleStamp();
	const refreshModule = async (): Promise<void> => {
		const now = moduleStamp();
		if (now === loadedStamp || now === "absent") return;
		loadedStamp = now;
		let fresh: LedgerModule | string;
		try {
			fresh = await liveLedgerModule(moduleCopy(moduleDir, options.loadedCopies ?? join(homedir(), ".local", "state", "live-ledger", "loaded"), now));
		} catch (error) {
			fresh = `its copy could not be made (${message(error)})`;
		}
		if (typeof fresh === "string") {
			options.log(`live ledger: a new copy is installed at ${moduleDir} and was not loaded: ${fresh}; this program keeps the copy it has`);
			return;
		}
		module = fresh;
		options.log(`live ledger: the copy newly installed at ${moduleDir} is loaded, from this compaction on`);
	};
	const { log, storeDir } = options;
	// The broker and the reading list are fixed at start; the boundary numbers below read `current()` at each use.
	const settings = current();
	const post = options.post ?? module.fetchPost(settings.jevBroker);
	const doc = ledgerDoc(module);
	const reading: ReadingSettings = { shapes: settings.shapes, corrections: settings.corrections, lenses: settings.lenses, designDocument: settings.designDocument };

	/** A stored entry as the module's rules read it. The lines this program added for an attached image are not the sender's. */
	const lite = (entry: EntryRecord): Lite => {
		const read = module.entryLite(entry as unknown as Record<string, unknown>);
		if (read.kind === "pi.user") read.texts = read.texts.filter((text) => !isAttachmentNote(text));
		return read;
	};
	/**
	 * A conversation's ledger as stored, or an empty one. With `mark` (the store's `liveledger.began`), a ledger that
	 * has not begun yet begins there: the module raises its `processedThrough`, so the fold and the compaction both
	 * start above it, and the first commit that writes the ledger document writes `began` with it.
	 */
	const ledgerOf = (stored: Readonly<JsonObject> | undefined, mark?: Readonly<Began> | undefined): Ledger => {
		const ledger = stored === undefined ? module.emptyLedger() : (JSON.parse(JSON.stringify(stored)) as Ledger);
		return mark === undefined || mark.entry === null ? ledger : module.begunAt(ledger, mark.entry);
	};
	/** The newest entry any conversation of the store holds, 0 when there is none. */
	const newestEntry = async (tx: Tx): Promise<number> => {
		let newest = 0;
		let page = await tx.scanConversations({}, 200);
		for (;;) {
			for (const conversation of page.items) newest = Math.max(newest, Number((await tx.latestEntryId(conversation.id)) ?? 0));
			if (page.next === undefined || page.next === null) return newest;
			page = await tx.scanConversations({}, 200, page.next);
		}
	};
	/**
	 * A retiring path, removal date Dec 22, 2026. Each conversation whose ledger 0.5.0 or 0.5.1 stored gets it as its
	 * ledger of today's kind, and the earlier document is retired, in one commit for each conversation. A conversation
	 * that already has a ledger of today's kind keeps it; the earlier one is retired all the same, so no fork copies it.
	 * Nothing else is running yet when this is called. A conversation that fails is logged and left as it was.
	 */
	const carryOlder = async (harness: Harness, context: Context): Promise<void> => {
		const ids: ConversationId[] = [];
		await harness.commit(async (tx) => {
			let page = await tx.scanConversations({}, 200);
			for (;;) {
				for (const conversation of page.items) ids.push(conversation.id);
				if (page.next === undefined || page.next === null) return;
				page = await tx.scanConversations({}, 200, page.next);
			}
		}, context);
		for (const id of ids) {
			try {
				const older = await harness.snapshot(olderLedgerDoc, id, context);
				if (older === undefined) continue;
				const present = (await harness.snapshot(doc, id, context)) !== undefined;
				await harness.commit(async (tx) => {
					if (!present) {
						const draft = (await tx.doc(doc, id)) as Record<string, JsonValue>;
						for (const key of Object.keys(draft)) delete draft[key];
						for (const [key, value] of Object.entries(JSON.parse(JSON.stringify(older)) as Record<string, JsonValue>)) draft[key] = value;
					}
					await tx.retireDoc(olderLedgerDoc, id);
				}, context);
			} catch (error) {
				log(`live ledger: the ledger an earlier version stored for conversation ${Number(id)} was not carried over: ${message(error)}`);
			}
		}
	};
	const begin = async (harness: Harness, context: Context): Promise<void> => {
		try {
			await harness.commit(async (tx) => {
				const mark = await tx.doc(beganDoc);
				if (mark.entry === null) mark.entry = await newestEntry(tx);
			}, context);
		} catch (error) {
			// The first run end records it instead (the run-end task), so the history is still never asked about.
			log(`live ledger: where the ledger begins was not recorded at start: ${message(error)}`);
		}
		try {
			await carryOlder(harness, context);
		} catch (error) {
			log(`live ledger: the ledgers an earlier version stored were not carried over: ${message(error)}`);
		}
	};

	/**
	 * A fork that begins with a reset shows the model nothing it inherited: rewind.ts makes one for a rewind to before
	 * the first message, because Pi Durable can only fork at an entry, so the fork's history holds that first message
	 * and then the reset. The ledger of such a fork reads nothing at or below the reset: its `processedThrough` is
	 * raised to it, so the fold, the compaction and ledger_view all start above it. One entry is read, and only while the
	 * ledger has not passed the conversation's own beginning (a conversation's own entries all have ids above its id).
	 */
	const aboveReset = async (read: Reader, conversationId: number, ledger: Ledger): Promise<Ledger> => {
		if (ledger.processedThrough >= conversationId) return ledger;
		const first = (await read({ order: "ascending", minEntryId: (conversationId + 1) as EntryId }, 1, undefined as never)).items[0];
		if (first === undefined || first.kind !== ResetEntry.kind) return ledger;
		const reset = Number(first.id);
		return { ...ledger, processedThrough: Math.max(ledger.processedThrough, reset), pending: ledger.pending.filter((pending) => pending.from > reset) };
	};

	/** The entries after processedThrough and the entries of each pending run, as 9.2 step 2 reads them. */
	const tail = async (read: Reader, ledger: Ledger) => {
		const after = (await readRange(read, ledger.processedThrough + 1, undefined)).map(lite);
		const pendingEntries: Record<number, Lite[]> = {};
		for (const pending of ledger.pending) pendingEntries[pending.run] = (await readRange(read, pending.from, pending.to)).map(lite);
		return { after, pendingEntries };
	};

	type MemoStore = { get: (name: string) => Promise<JsonValue | undefined>; put: (name: string, value: JsonValue) => Promise<JsonValue> };
	/**
	 * A JEV answer is stored as a memo of the task that asked, under the module's memo name, so a rerun never asks twice.
	 * With `endAtFirstFailure` (the reading list at a boundary, which the run waits for), the first request that fails after
	 * the module's own tries ends the asking: requests not yet started are not sent and count as not answered, so the
	 * wait is one request's tries, not one per batch. No number is added; the tries and their timeout are the module's.
	 */
	const memoWith = (memo: MemoStore, endAtFirstFailure = false): Memo => {
		let failed: string | undefined;
		return async (name, run) => {
			const stored = await memo.get(name);
			if (stored !== undefined) return stored as JevResult;
			if (failed !== undefined) return { ok: false, requestId: name, reason: `not sent: JEV did not answer an earlier request (${failed})`, status: null };
			const result = await run();
			if (result.ok) return (await memo.put(name, result)) as JevResult;
			if (endAtFirstFailure && module.TRANSIENT.test(String(result.reason))) failed = String(result.reason);
			return result;
		};
	};
	/** `onLines` hears, for each wave of a fold, how many characters of line requests went out and whether one of them failed. */
	const sender =
		(memo: Memo, signal: AbortSignal | undefined, onLines?: (chars: number, failed: boolean) => void): Send =>
		async (requests) => {
			const sent = await unlessStopped(module.sendRequests(requests, post, memo), signal);
			// Rule 15: a run fails on a typed-line or answer-line request; any other failed request leaves its questions out.
			const failure = sent.failures.find((f) => f.command === "operator-lines" || f.command === "agent-lines")?.reason ?? null;
			onLines?.(sent.stats.sentLineChars, failure !== null);
			return { answers: sent.answers, failure, stats: sent.stats };
		};

	// ── The thread's file ─────────────────────────────────────────────────────
	const file = join(storeDir, "live-ledger.json");
	/** Writes the file whole (a temporary file, then a rename) unless it already says the same; `updatedAt` is when it is written. */
	const writeFile = (ledger: Ledger, meta: { agentId: string; conversationId: number; lastAccount: string | null }): void => {
		const projection = module.projection(ledger, { ...meta, storeDir, updatedAt: Date.now() });
		const same = (text: string) => JSON.stringify({ ...(JSON.parse(text) as JsonObject), updatedAt: 0 }) === JSON.stringify({ ...projection, updatedAt: 0 });
		try {
			if (existsSync(file) && same(readFileSync(file, "utf8"))) return;
		} catch {
			// A file that cannot be read or parsed is written again.
		}
		const tmp = `${file}.tmp-${process.pid}`;
		writeFileSync(tmp, `${JSON.stringify(projection)}\n`);
		renameSync(tmp, file);
	};
	/** True when the file exists and describes a conversation other than `conversationId`. */
	const describesAnother = (conversationId: number): boolean => {
		try {
			return existsSync(file) && (JSON.parse(readFileSync(file, "utf8")) as { conversationId?: unknown }).conversationId !== conversationId;
		} catch {
			return false;
		}
	};
	/**
	 * The file for the conversation the thread shows, from its stored document: called when the program starts and after
	 * a rewind, so a file a kill left behind its document, or one that still describes the conversation the thread left,
	 * is written again. A rewind's fork that has no ledger yet (it was made at an entry stored before any fold) gets
	 * the file of an empty ledger, so the page stops showing the work that was rewound away. It is a copy for Ryan's
	 * page; nothing here reads it back.
	 */
	const syncFile = async (harness: Harness, context: Context): Promise<void> => {
		try {
			const current = await harness.commit((tx) => threadConversation(tx), context);
			if (current === undefined) return;
			const stored = await harness.snapshot(doc, current as ConversationId, context);
			if (stored === undefined && !describesAnother(current)) return;
			const ledger = ledgerOf(stored, await harness.snapshot(beganDoc, context));
			const newest = ledger.boundaries.findLast((boundary) => boundary.byLiveLedger);
			let lastAccount: string | null = null;
			if (newest !== undefined) {
				const conversation = await harness.conversation(current as ConversationId, context);
				const at = newest.entry as EntryId;
				lastAccount = entryText((await conversation?.entries({ order: "descending", minEntryId: at, maxEntryId: at }, 1, undefined, context))?.items[0]);
			}
			writeFile(ledger, { agentId: (await harness.snapshot(Binding, context))?.agentId ?? "", conversationId: current, lastAccount });
		} catch (error) {
			log(`live ledger: live-ledger.json was not written: ${message(error)}`);
		}
	};

	// ── 9.1: the fold, in the background ──────────────────────────────────────
	const fold = foldTask(async (pass, runtime, context) => {
		const conversationId = runtime.conversationId;
		const read: Reader = (query, limit, cursor) => runtime.entries(query, limit, cursor, context);
		const started = await aboveReset(read, Number(conversationId), ledgerOf(await runtime.snapshot(doc, conversationId, context), await runtime.snapshot(beganDoc, context)));
		const queued = [...((await runtime.snapshot(queueDoc, conversationId, context))?.runs ?? [])].sort((a, b) => a.last - b.last);
		// JEV did not answer a typed-line or answer-line request in this pass.
		let unanswered = false;
		// The run that just ended: the newest of the queued runs.
		const newest = queued.at(-1);
		let ledger = started;
		let unplaced = started.unplacedSenders;
		// JEV's filing as the settings file says now: off, this pass records every run by code alone and sends no request.
		const jev = current().jev;
		try {
			const agentCwd = (await runtime.agent(context)).cwd ?? options.cwd;
			// Rule 14: the account of a Live Ledger boundary recorded in an earlier fold lies outside this fold's entries.
			const accounts: Record<number, string> = {};
			for (const boundary of jev ? started.boundaries : []) {
				const scored = boundary.answer?.asked === true && boundary.secondAsk !== "due" && (boundary.answer2 === null || boundary.answer2.asked);
				if (boundary.byLiveLedger && !scored) accounts[boundary.entry] = entryText(await runtime.entry(boundary.entry as EntryId, context));
			}
			// Rule 3, for the entries this pass reads: who sent each message. A sender record is looked up by its submission.
			const senders: Record<number, SubmitSender> = {};
			const placed = new Map<SenderRecord, number>();
			const waiting: SenderRecord[] = [];
			const placeSenders = async (records: SenderRecord[]): Promise<void> => {
				// Senders are looked up for the items JEV files; with JEV off no item is made and the compaction reads them from the entries.
				if (records.length === 0 || !jev) return;
				await runtime.commit(async (tx) => {
					for (const record of records) {
						const submission = await tx.submission(record.submissionId as never);
						if (submission === undefined) continue;
						if (submission.entry !== undefined) {
							senders[Number(submission.entry)] = record.sender;
							placed.set(record, Number(submission.entry));
						}
						// Still queued in this conversation: its entry comes with a later run. Settled without an entry, or queued in
						// a conversation a rewind left behind: it will never have one here, and the record is dropped.
						else if (submission.status === "queued" && submission.conversationId === conversationId) waiting.push(record);
					}
					return undefined;
				}, context);
			};
			const sendersIn = (entries: readonly EntryRecord[]): SenderRecord[] =>
				entries
					.filter((entry) => entry.kind === "throughline.sender")
					.map((entry) => entry.data as unknown as SenderRecord)
					.filter((record) => typeof record?.submissionId === "number" && typeof record.sender === "object" && record.sender !== null);
			await placeSenders(started.unplacedSenders);
			// Each JEV request behind the task's memo. Rule 16 counts the characters of line requests this pass sent.
			let sentChars = 0;
			let lineFailed = false;
			const send = sender(
				memoWith({ get: (name) => runtime.memo<JsonValue>(name, context), put: (name, value) => runtime.memo<JsonValue>(name, value, context) }),
				runtime.signal,
				(chars, failed) => {
					sentChars += chars;
					lineFailed ||= failed;
				},
			);
			const ctx = { cwd: agentCwd, exists: isFile, accounts };
			// The message this program writes after an automatic compaction (keepWorking, below) is nobody's ask: the fold
			// neither files it nor takes it for the start of a run. It is told by its sender record, which is stored just
			// before it and so is always read first, not by its words.
			const ownMessages = new Set<string>();
			const liteOf = (entries: readonly EntryRecord[]): Lite[] => {
				for (const entry of entries) {
					const data = entry.kind === "throughline.sender" ? (entry.data as { requestId?: unknown; textSha256?: unknown } | undefined) : undefined;
					if (typeof data?.requestId === "string" && data.requestId.startsWith(KEEP_WORKING_REQUEST) && typeof data.textSha256 === "string") ownMessages.add(data.textSha256);
				}
				const kept = ownMessages.size === 0 ? entries : entries.filter((entry) => !(entry.kind === "pi.user" && ownMessages.has(createHash("sha256").update(entryText(entry)).digest("hex"))));
				return kept.map(lite);
			};

			/** Records a run without asking JEV: its place in order, its code facts, and a pending record with its senders (rule 15). */
			const record = async (group: Group): Promise<void> => {
				if (!jev) ledger = module.recordRun(ledger, group, ctx);
				else if (!group.counts) ledger = await module.foldRun(ledger, group, { ...ctx, senders }, send);
				else ledger = module.applyNext(ledger, { run: ledger.runs + 1, entries: group.entries, answer: group.answer, senders, ...ctx, failure: NOT_READ }, null, {});
			};
			/**
			 * Records, by rule 2, every run up to `upTo` that no fold has read: a history from before Live Ledger ran here,
			 * or runs that ended while it was absent. The entries are walked once, a page at a time, and not kept. What is
			 * left at the end and is not a run (a sender record, a note between runs) is returned, to go with the run after it.
			 */
			const walk = async (carried: Lite[], upTo: number): Promise<Lite[]> => {
				let buffer = carried;
				for await (const page of readPages(read, (buffer.at(-1)?.id ?? ledger.processedThrough) + 1, upTo)) {
					await placeSenders(sendersIn(page));
					buffer.push(...liteOf(page));
					// Every group but the last is complete: a later entry cannot change where an earlier run ended.
					const groups = module.splitRuns(buffer, null);
					for (const group of groups.slice(0, -1)) await record(group);
					buffer = groups.at(-1)?.entries ?? [];
					runtime.signal.throwIfAborted();
				}
				const rest = module.splitRuns(buffer, null);
				if (rest.length === 1 && !rest[0]!.counts) return buffer;
				for (const group of rest) await record(group);
				return [];
			};
			// 1 and 2. The queued runs in order, each read once. A run that ended while an earlier pass worked is recorded
			//    without a request. The run that just ended is asked about, first of all: the ledger is current for what
			//    was just said, however much lies unread before it.
			let carried: Lite[] = [];
			for (const run of queued) {
				if (run.last <= ledger.processedThrough) continue;
				carried = await walk(carried, run.first - 1);
				const own = await readRange(read, (carried.at(-1)?.id ?? ledger.processedThrough) + 1, run.last);
				await placeSenders(sendersIn(own));
				const groups = module.splitRuns([...carried, ...liteOf(own)], { first: run.first, answer: run.answer });
				carried = [];
				for (const group of groups) {
					if (run !== newest || unanswered || !jev) {
						await record(group);
						continue;
					}
					ledger = await module.foldRun(ledger, group, { ...ctx, senders }, send);
					runtime.signal.throwIfAborted();
					// The run is recorded as pending with its messages (rule 15), and the pass asks nothing more: asking about
					// another run would only wait on the same broker.
					if (lineFailed) unanswered = true;
				}
			}
			// 3. Runs an earlier pass left pending, oldest first, until rule 16's size; what is left waits for the next run
			//    end. A pending run is never asked about while the broker is not answering, and never ahead of the run that
			//    just ended. Each is read when it is folded.
			if (!unanswered && jev) {
				for (const pending of [...ledger.pending].sort((a, b) => a.run - b.run)) {
					if (sentChars >= CATCH_UP_CHARS) break;
					const run = liteOf(await readRange(read, pending.from, pending.to));
					// Rule 15: a pending run's final answer is its last assistant entry with a text block that is not blank.
					const answer = run.findLast((entry) => entry.kind === "pi.assistant" && entry.texts.some((text) => text.trim().length > 0))?.id ?? null;
					const own = Object.fromEntries(Object.entries(pending.senders).map(([entry, who]) => [Number(entry), who]));
					ledger = await module.foldRun(ledger, { entries: run, answer, counts: true }, { ...ctx, senders: own }, send, pending.run);
					runtime.signal.throwIfAborted();
					if (lineFailed) {
						unanswered = true;
						break;
					}
				}
			}
			// Rule 3: a sender stays unplaced while its message is still queued, or placed in a run that has not ended yet.
			unplaced = jev ? [...waiting, ...[...placed].filter(([, entry]) => entry > ledger.processedThrough).map(([sent]) => sent)] : [];
		} catch (error) {
			// A close or an abort ends this invocation: nothing is committed, and the task (reopened, or a new one the next
			// run end starts) folds again from the stored document, the queue and its memos.
			runtime.signal.throwIfAborted();
			// Rule 15: reading the entries or building the senders failed. Nothing is folded and nothing recorded.
			log(`live ledger: the fold of conversation ${Number(conversationId)} did nothing this pass: ${message(error)}`);
			ledger = started;
			unplaced = started.unplacedSenders;
		}
		runtime.signal.throwIfAborted();
		const result = { ...(ledger as unknown as Record<string, JsonValue>), unplacedSenders: unplaced as unknown as JsonValue };
		const changed = JSON.stringify(result) !== JSON.stringify(started);
		// Step 7's facts are read before the commit that may end the task: the newest account as the agent received it,
		// and whose store this is.
		const lastBoundary = ledger.boundaries.findLast((boundary) => boundary.byLiveLedger);
		const lastAccount = lastBoundary === undefined ? null : entryText(await runtime.entry(lastBoundary.entry as EntryId, context));
		const agentId = (await runtime.snapshot(Binding, context))?.agentId ?? "";
		let shown: number | undefined;
		// Step 6: every field of the result except the note, which only rule 19 clears or completes; the runs this pass
		// read or recorded leave the queue; and the task ends, or goes on to one more pass when another run ended
		// meanwhile, all in one commit.
		await runtime.commit(async (tx) => {
			if (changed) {
				const draft = (await tx.doc(doc, conversationId)) as Record<string, JsonValue>;
				const current = draft.note as unknown as Note | undefined;
				for (const [key, value] of Object.entries(result)) if (key !== "note") assign(draft, key, value);
				if (ledger.note !== undefined) {
					if (current?.callId === ledger.note.callId) draft.note = ledger.note as unknown as JsonValue;
				} else if (started.note !== undefined && current?.callId === started.note.callId) delete draft.note;
			}
			const queue = await tx.doc(queueDoc, conversationId);
			queue.runs = queue.runs.filter((run) => run.last > ledger.processedThrough);
			shown = await threadConversation(tx);
			// One pass for each run end: another pass only when a run ended while this one worked, JEV answered, and this
			// pass moved on. Otherwise the task ends, and runs still queued are read by the fold the next run end starts.
			const ended = queue.runs.some((run) => run.last > (newest?.last ?? 0));
			if (ended && !unanswered && ledger.processedThrough > started.processedThrough) return { status: "running", checkpoint: { phase: "fold", pass: pass + 1 } };
			queue.task = null;
			return done;
		}, context);
		// Step 7: the file beside the store, only from the conversation the thread shows. A sub-agent's conversation and a
		// conversation the thread left keep their own documents and never write it.
		if (shown !== Number(conversationId)) return;
		try {
			writeFile(ledger, { agentId, conversationId: Number(conversationId), lastAccount });
		} catch (error) {
			log(`live ledger: live-ledger.json was not written: ${message(error)}`);
		}
	});

	/** The run-end task: the run goes into the queue and, when no fold is live, one is created in the background. */
	const start = startTask(async (run, runtime, context) => {
		await runtime.commit(async (tx) => {
			// Where the ledger begins is recorded when the program starts. If that step failed, it is recorded here, before
			// this run: the first run end Live Ledger sees is then the first it reads, and nothing before it is asked about.
			const mark = await tx.doc(beganDoc);
			if (mark.entry === null) mark.entry = run.first - 1;
			const queue = await tx.doc(queueDoc, runtime.conversationId);
			if (!queue.runs.some((queued) => queued.last === run.last)) queue.runs.push({ first: run.first, answer: run.answer, last: run.last });
			const live = queue.task === null ? undefined : await tx.task(queue.task as TaskId);
			if (live === undefined || live.state.status === "terminal") {
				queue.task = Number(await tx.createTask(fold, null, { ownership: { kind: "conversation" }, background: true }));
			}
			return done;
		}, context);
	});

	// ── 9.2: the compaction ───────────────────────────────────────────────────────────
	/** A message as it is written for the reader: an attached image's bytes are not text and are left out; its marker stays. */
	const withoutImageBytes = (model: unknown): unknown => {
		const content = (model as { content?: unknown }).content;
		if (!Array.isArray(content)) return model;
		return { ...(model as object), content: content.map((part: { type?: string }) => (part?.type === "image" ? { ...part, data: "" } : part)) };
	};
	/**
	 * The conversation, read once, a page at a time. Two things come of it. The entries that say who sent what (each
	 * message, each sender record, each compaction) of the whole conversation, kept for the module. And `file`: what the
	 * reader is to read, in the form `ryan session show` gives the transcript converter (one JSON line per message, its
	 * entry id as the line's id). That is the whole conversation until a reading exists; from then on it starts at the
	 * newest compaction entry that carries one (`from`), which is the message the agent received then, and holds
	 * everything since and nothing older. A compaction whose text has no reading (the reader gave nothing, an account an
	 * earlier version wrote, a summary the model wrote) is not such a start: nothing has read what lies before it.
	 * A reset shows the model nothing from before it (rewind.ts), so everything starts again above one.
	 */
	const gather = async (read: Reader, file: string): Promise<{ kept: Lite[]; from: number | null; changed: Map<string, number> }> => {
		const header = `${JSON.stringify({ type: "session", version: 3, id: `durable:${basename(storeDir)}`, timestamp: new Date().toISOString(), cwd: options.cwd })}\n`;
		let fd = openSync(file, "w");
		let kept: Lite[] = [];
		let parent: string | null = null;
		let from: number | null = null;
		// The newest recorded change of each deliverable (work.ts appends a throughline.work-change entry naming the ids it
		// changed): Live Ledger 0.6.14 reads a deliverable's evidence again only at the compaction after it changed.
		const changed = new Map<string, number>();
		const again = () => {
			closeSync(fd);
			fd = openSync(file, "w");
			writeSync(fd, header);
			parent = null;
		};
		try {
			writeSync(fd, header);
			for await (const page of readPages(read, 1, undefined)) {
				for (const entry of page) {
					if (entry.kind === ResetEntry.kind) {
						again();
						kept = [];
						from = null;
						continue;
					}
					if (entry.kind === "pi.compaction" && module.parseReaderLine(entryText(entry))?.ok === true) {
						again();
						from = Number(entry.id);
					}
					if (entry.kind === "throughline.work-change") for (const id of ((entry.data as { ids?: unknown } | undefined)?.ids as unknown[] | undefined) ?? []) if (typeof id === "string") changed.set(id, Number(entry.id));
					if (entry.kind === "pi.user" || entry.kind === "throughline.sender" || entry.kind === "pi.compaction") kept.push(lite(entry));
					for (const model of entry.model ?? []) {
						const at = (model as { timestamp?: unknown }).timestamp;
						const line = { type: "message", id: String(Number(entry.id)), parentId: parent, ...(typeof at === "number" ? { timestamp: new Date(at).toISOString() } : {}), message: withoutImageBytes(model) };
						writeSync(fd, `${JSON.stringify(line)}\n`);
						parent = String(Number(entry.id));
					}
				}
			}
		} finally {
			closeSync(fd);
		}
		return { kept, from, changed };
	};
	/**
	 * Whether a file's first 8,000 bytes hold a zero byte: a program or other binary, which nobody reads back. The module
	 * leaves files out by their ending (`NOT_A_DOCUMENT`), and a program often has none: on Dec 8, 2026 thread 076a04d0's
	 * readback list told its agent to read `/opt/homebrew/opt/node/bin/node`, 64 MB priced at 16 million tokens, because
	 * the agent's note quoted a launcher line that names it.
	 */
	const isBinary = (path: string): boolean => {
		const fd = openSync(path, "r");
		try {
			const head = Buffer.alloc(8000);
			return head.subarray(0, readSync(fd, head, 0, head.length, 0)).includes(0);
		} finally {
			closeSync(fd);
		}
	};
	/**
	 * A file's length in characters, or null when the path is not a file now or is a binary; each path is looked at once
	 * for one list.
	 */
	const fileLengths = (): ((path: string) => number | null) => {
		const seen = new Map<string, number | null>();
		return (path) => {
			if (!seen.has(path)) {
				let length: number | null = null;
				try {
					const stat = statSync(path);
					// A file too large to be a document someone reads back is given by its bytes and is not opened here.
					if (stat.isFile() && !isBinary(path)) length = stat.size <= 4_000_000 ? readFileSync(path, "utf8").length : stat.size;
				} catch {
					length = null;
				}
				seen.set(path, length);
			}
			return seen.get(path) ?? null;
		};
	};
	/** One child process, waited for up to `limitMs`; ended at the limit, or when the compaction itself is aborted. */
	const child = (command: string, argv: string[], limitMs: number, signal: AbortSignal | undefined): Promise<{ code: number | null; stderr: string; atLimit: boolean }> =>
		new Promise((resolve) => {
			// The reader runs stock Pi: it gets the Pi package folder the program was started with, not the program's own (built-env.ts).
			const started = spawn(command, argv, { stdio: ["ignore", "ignore", "pipe"], env: forChildren() });
			const stderr: Buffer[] = [];
			let atLimit = false;
			const end = () => {
				started.kill("SIGTERM");
				setTimeout(() => started.kill("SIGKILL"), 5000).unref();
			};
			const timer = setTimeout(() => {
				atLimit = true;
				end();
			}, limitMs);
			signal?.addEventListener("abort", end, { once: true });
			started.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
			const done = (code: number | null) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", end);
				resolve({ code, stderr: Buffer.concat(stderr).toString("utf8"), atLimit });
			};
			started.on("error", (error) => {
				stderr.push(Buffer.from(String(error)));
				done(null);
			});
			started.on("close", done);
		});
	/**
	 * The conversation read with Ryan's re-entry template by the handoff reader: one child process, started with the
	 * node that runs this program, that converts `jsonl`, makes the model call through the governed Pi launcher by its
	 * absolute path, and writes the template filled out. Every way it can give nothing becomes a reason, never a thrown
	 * error: the message then says no reading was made, and why.
	 */
	const readWithTemplate = async (
		run: { dir: string; jsonl: string; messages: Received[]; note: string | undefined; title: string; source: string; from: number | null },
		now: LiveLedgerSettings,
		signal: AbortSignal | undefined,
	): Promise<TemplateReading> => {
		if (now.reader === "") return { ok: false, reason: "no reader is named in Live Ledger's settings file" };
		if (!existsSync(now.reader)) return { ok: false, reason: `the handoff reader is not at ${now.reader}` };
		// What the reader is given and what it writes stay in this one folder: the prompt exactly as it was sent
		// (Reader-Prompt-Pass-N.txt), the template filled out (Reentry.md), its answers and its run.
		const out = run.dir;
		const facts = join(run.dir, "turn-facts.json");
		writeFileSync(facts, `${JSON.stringify(module.turnFacts(run.messages))}\n`);
		const argv = [now.reader, "--transcript", run.jsonl, "--format", "pi", "--out-dir", out, "--turn-facts", facts, "--title", run.title, "--source", run.source, "--pass-timeout-ms", String(now.readerPassSeconds * 1000)];
		// The second and later readings of a thread: the file starts at the message of the compaction before.
		if (run.from !== null) argv.push("--continues");
		if (run.note !== undefined) {
			const note = join(run.dir, "note.txt");
			writeFileSync(note, run.note);
			argv.push("--account", note);
		}
		const started = Date.now();
		const ran = await child(process.execPath, argv, now.readerTotalSeconds * 1000, signal);
		signal?.throwIfAborted();
		// The reading copy the converter made is in the prompt the reader kept; it is not kept a second time.
		rmSync(join(out, "session-md"), { recursive: true, force: true });
		if (ran.atLimit) return { ok: false, reason: `the reader was stopped after ${numbers(now.readerTotalSeconds)} seconds without an answer` };
		if (ran.code !== 0) {
			const said = ran.stderr.trim().split("\n").pop()?.replace(/^ERROR: /, "").slice(0, 400) ?? "";
			return { ok: false, reason: `the reader exited ${ran.code === null ? "without a code" : ran.code}${said ? `: ${said}` : ""}` };
		}
		try {
			const record = JSON.parse(readFileSync(join(out, "Reader-Run.json"), "utf8")) as { model: string; effort: string; turns: number; first_turn: string; last_turn: string; passes: unknown[]; continues_from?: string | null };
			const entry = (turn: string) => Number(turn.replace(/^\D+/, ""));
			const text = readFileSync(join(out, "Reentry.md"), "utf8");
			// What is kept of a reading: what went in (the prompt as sent), what came out (Reentry.md, also the body of the
			// message the store keeps) and how it ran (Reader-Run.json). The reader's other files repeat these: Handoff.md is
			// Reentry.md under a header for /handoff, the answers files are the reading before it was put in the template's
			// places, the index file is in Reentry.md, and the note and the sender facts are in the store.
			for (const file of readdirSync(out)) if (!/^(Reader-Prompt-Pass-\d+\.txt|Reentry\.md|Reader-Run\.json)$/.test(file)) rmSync(join(out, file), { recursive: true, force: true });
			return {
				ok: true,
				text,
				model: `${record.model} at ${record.effort} effort`,
				turns: record.turns,
				firstEntry: entry(record.first_turn),
				lastEntry: entry(record.last_turn),
				passes: record.passes.length,
				seconds: Math.round((Date.now() - started) / 1000),
				folder: out,
				from: typeof record.continues_from === "string" ? entry(record.continues_from) : null,
			};
		} catch (error) {
			return { ok: false, reason: `the reader's output could not be read: ${message(error)}` };
		}
	};
	const compactionHook = hook(CompactionTask, {
		beforeCompact: async (compaction, api, context) => {
			try {
				const kept = await api.memo<string>(ACCOUNT_MEMO, context);
				if (kept !== undefined) return { kind: "summary", summary: kept };
				await refreshModule();
				const now = current();
				const read: Reader = (query, limit, cursor) => api.entries(query, limit, cursor, context);
				const ledger = await aboveReset(read, Number(api.conversationId), ledgerOf(await api.snapshot(doc, api.conversationId, context), await api.snapshot(beganDoc, context)));
				// The entries no fold has read yet: the files they wrote and read count, and the note's age is read from them.
				const { after } = await tail(read, ledger);
				const newest = Number((await api.entries({ order: "descending" }, 1, undefined, context)).items[0]?.id ?? ledger.processedThrough);
				// One folder for this reading beside the store, named by the last entry it reaches. A try a kill ended leaves
				// its folder; the next try makes its own, so a reader the kill left running never writes where the new one reads.
				const readings = join(storeDir, "live-ledger-reader");
				let dir = join(readings, `through-entry-${newest}`);
				for (let n = 2; existsSync(dir); n++) dir = join(readings, `through-entry-${newest}-try-${n}`);
				mkdirSync(dir, { recursive: true });
				const jsonl = join(dir, "conversation.jsonl");
				const gathered = await gather(read, jsonl);
				const messages = module.messagesOf(gathered.kept);
				// The documents to read again, from the record: named in the note, named in a message, or kept by the agent.
				// Ryan's design lens is first on every readback list (Ryan, Nov 30, 2026: "The lens is too important to hope it makes
				// it into every list"); the settings file's designDocument names it, and "" leaves it off.
				const lens = now.designDocument === "" ? null : now.designDocument;
				// The files this conversation's open or blocked deliverables name as evidence are listed with the deliverable as the
				// reason (Live Ledger 0.6.10; thread 27dc057f, Dec 11, 2026: its open work's files were left out). A failed read of the
				// work document lists nothing for it; the rest of the account is still written.
				let work: { id: string; title: string; status: string; step: boolean; files: string[]; changed: number | null }[] = [];
				try {
					const items = Object.values((await api.snapshot(WorkDoc, api.conversationId, context))?.items ?? {});
					work = items.map((item) => ({ id: item.id, title: item.title, status: item.status, step: item.parent !== null, files: item.evidence.filter((e) => e.kind === "file").map((e) => e.ref), changed: gathered.changed.get(item.id) ?? null }));
				} catch (error) {
					context.abortSignal?.throwIfAborted();
					log(`live ledger: the deliverables were not read for the readback list: ${message(error)}`);
				}
				// The thread's own name, so the list carries what its shared workspace saved (Ryan, Dec 11, 2026, thread 88ac3fb1:
				// "wire workspace objects into the readback list … everything i touched in the workspace"). A module older than
				// 0.6.15 does not read it.
				const thread = options.threadOf?.(Number(api.conversationId)) ?? basename(storeDir);
				const documents = module.documentsFromRecord(ledger, { messages, after, cwd: options.cwd, file: fileLengths(), lens, work, thread });
				if (now.jev) {
					// The retiring path: JEV's own picks follow the record's, each on its own line, when its filing is switched on.
					try {
						const began = ledger.began ?? 0;
						let lastAnswer = "";
						for (let max = ledger.processedThrough; max > began && lastAnswer === ""; ) {
							const page = (await api.entries({ order: "descending", minEntryId: (began + 1) as EntryId, maxEntryId: max as EntryId }, 50, undefined, context)).items;
							if (page.length === 0) break;
							const found = page.find((entry) => entry.kind === "pi.assistant" && textBlocks(entry).some((text) => text.trim().length > 0));
							if (found !== undefined) lastAnswer = entryText(found);
							max = Number(page.at(-1)!.id) - 1;
						}
						// The run may be waiting for this compaction, so the asking ends at the first request JEV does not answer.
						const memo = memoWith({ get: (name) => api.memo<JsonValue>(name, context), put: (name, value) => api.memo<JsonValue>(name, value, context) }, true);
						const listed = new Set(documents.map((line) => line.split(" | ")[0]));
						for (const line of await module.pickReading(ledger, reading, lastAnswer, sender(memo, context.abortSignal))) if (!listed.has(line.split(" | ")[0])) documents.push(line);
					} catch (error) {
						context.abortSignal?.throwIfAborted();
						log(`live ledger: JEV's reading list was not picked for this compaction: ${message(error)}`);
					}
				}
				const agentId = (await api.snapshot(Binding, context))?.agentId ?? "";
				// The thread's sidebar title is ThroughLine's and never reaches this program. A delegated thread's store id is a
				// long launch id nobody can read, so it is named by the thread that started it, which the first message's recorded
				// sender gives; any other thread by the start of its own id, as the sidebar's thread links show it.
				const opener = messages.find((m) => m.kind === "message");
				const short = (id: string) => { const bare = id.replace(/^pi-/, ""); return /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(bare) ? bare.slice(0, 8) : bare; };
				const title = opener !== undefined && opener.by === "other-agent" && opener.from
					? `A thread started by ThroughLine thread ${short(opener.from)}`
					: agentId === "" ? "This thread's conversation" : `ThroughLine thread ${short(agentId)}`;
				const template = await readWithTemplate(
					{ dir, jsonl, messages, note: ledger.note?.words, title, source: `Pi Durable store ${storeDir}, conversation ${Number(api.conversationId)}`, from: gathered.from },
					now,
					context.abortSignal,
				);
				rmSync(jsonl, { force: true });
				// A try that a kill or a restart ended left its own folder for this same entry; once a reading succeeded, they hold nothing.
				if (template.ok) for (const name of readdirSync(readings)) if (name !== basename(dir) && (name === `through-entry-${newest}` || name.startsWith(`through-entry-${newest}-try-`))) rmSync(join(readings, name), { recursive: true, force: true });
				if (!template.ok) log(`live ledger: no reading of the conversation was made at this compaction; ${template.reason}`);
				const text = module.renderBoundary(ledger, {
					reason: compaction.reason,
					firstKept: Number(compaction.firstKept),
					last: newest,
					...(compaction.instructions === undefined || compaction.instructions.trim() === "" ? {} : { instructions: compaction.instructions }),
					messages,
					after,
					reading: template,
					documents,
					cwd: options.cwd,
					lens,
				});
				return { kind: "summary", summary: await api.memo<string>(ACCOUNT_MEMO, text, context) };
			} catch (error) {
				// Pi Durable then writes its own summary, as without Live Ledger; the fold records the boundary as not Live Ledger's.
				log(`live ledger: the account was not written, Pi Durable writes its own summary: ${message(error)}`);
				return undefined;
			}
		},
	});

	// ── 9.3: the two asks ──────────────────────────────────────────────────────
	const boundaryAtFor = (model: { provider: string; id: string; contextWindow: number }): number => {
		const now = current();
		return now.autoCompact ? boundaryLine(model, now) : model.contextWindow - DURABLE_RESERVE;
	};
	// Ryan, Nov 30, 2026, thread 708f03b5, entry 3605: "If it's automatic compacting, we can keep trying where the agent keeps
	// moving and doesn't have to stop." The account says so ("NO HOLD ... answer the question first, then keep working"),
	// and in his environment the answer still ended the turn: of 7 automatic compactions read on Dec 4, 2026, the 6 with a
	// finished answer all stopped there until someone wrote to the agent (Linear WCC-462). A final answer ends a run, and
	// the question is the last thing the model was sent. So the first answer after an automatic compaction asks for the
	// task that continues the run. It can happen once for a compaction: after it the answer is a stored entry, and a later
	// answer is not the first. A compaction Ryan asked for with /compact holds, as its account says, and is left alone.
	const keepWorking = keepWorkingTask(async (input, runtime, context) => {
		await runtime.commit(async (tx) => {
			await tx.appendEntry(runtime.conversationId, {
				kind: "throughline.sender",
				data: { requestId: input.request ?? `${KEEP_WORKING_REQUEST}${input.compaction}`, submissionId: 0, textSha256: createHash("sha256").update(input.words).digest("hex"), sender: KEEP_WORKING_SENDER },
			});
			return { status: "terminal", outcome: { status: "completed", result: { continue: input.words } } } as const;
		}, context);
	});
	// Ryan, Dec 8, 2026, thread 076a04d0, on a conversation that answered its next message in one word after a compaction
	// and did no onboarding: "one skip is one too many." And, on a first design that asked once more and then let the run
	// end: "why would we allow a short answer?" "The strongest choice is every agent engaging with the lens, saying what
	// jumps out at it, and not moving forward until it does." A text with no tool call ends a run, the tool refusal
	// (`answerFirstHook`) never fires when no tool is called, and the question in `ask` reaches only the next request,
	// which someone has to send. So a message after a compaction that is not the answer (`answeredSince`: under 400
	// characters, or given before every listed document was opened) does not end the run: the run goes on, on a message
	// that says why the answer was not taken, until there is an answer. ANSWER_OWED_TRIES is a circuit breaker, not a
	// number of skips allowed. This holds for a compaction that was asked for too: its hold begins at the answer.
	const messageOfMine = (entry: EntryRecord): string | undefined => {
		if (entry.kind !== "throughline.sender") return undefined;
		const request = String((entry.data as { requestId?: unknown } | undefined)?.requestId ?? "");
		return request.startsWith(KEEP_WORKING_REQUEST) || request.startsWith(ANSWER_OWED_REQUEST) ? request : undefined;
	};
	async function afterCompactionAnswer(answer: AssistantMessage, api: HookApi, context: Context): Promise<KeepWorking | undefined> {
		// The same compaction, found the same way, as the one `ask` puts the onboarding question after.
		const recent = (await api.entries({ order: "descending" }, AFTER_COMPACTION_ENTRIES, undefined, context)).items;
		const compaction = recent.find((entry) => entry.kind === "pi.compaction" && entryText(entry).includes(module.MARK));
		if (compaction === undefined) return undefined;
		if (answeredSince(recent, compaction, options.cwd)) return undefined;
		// An account too large for the room under the line is compacted again at the next request. Following each of those
		// compactions would start the reader and the model again without end, so a compaction that comes after this
		// program's last message of either kind with no tool result in between is left to end the run, as every compaction
		// did before.
		const before = recent.filter((entry) => Number(entry.id) < Number(compaction.id));
		const last = before.find((entry) => messageOfMine(entry) !== undefined);
		if (last !== undefined && !before.some((entry) => entry.kind === "pi.tool-result" && Number(entry.id) > Number(last.id))) return undefined;
		// The answer being given is not a stored entry yet; the same rule decides whether it is taken.
		const short = answer.content.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0) < 400;
		const unopened = unopenedSince(recent, compaction, options.cwd);
		if (short || unopened.length > 0) {
			const mine = `${ANSWER_OWED_REQUEST}${Number(compaction.id)}:`;
			const tries = recent.filter((entry) => Number(entry.id) > Number(compaction.id) && messageOfMine(entry)?.startsWith(mine)).length;
			if (tries >= ANSWER_OWED_TRIES) return undefined;
			return { compaction: Number(compaction.id), words: answerOwedWords(short ? null : unopened), request: `${mine}${tries + 1}` };
		}
		// Pi Durable's own record of why it compacted. After a compaction that was asked for, or one whose reason this code
		// does not know, the answer ends the run as before.
		const reason = (compaction.data as { reason?: unknown } | undefined)?.reason;
		if (reason !== "threshold" && reason !== "overflow") return undefined;
		return { compaction: Number(compaction.id), words: keepWorkingWords() };
	}
	const generationHook = hook(GenerationTask, {
		onYield: async (answer, api, context) => {
			try {
				const keep = await afterCompactionAnswer(answer, api, context);
				return keep === undefined ? undefined : { kind: "tasks", tasks: [hookTask(keepWorking, keep)] };
			} catch (error) {
				log(`live ledger: an answer after a compaction was left to end its run: ${message(error)}`);
				return undefined;
			}
		},
		afterRun: (run) => ({ tasks: [hookTask(start, { first: Number(run.first), answer: Number(run.answer), last: Number(run.last) })] }),
		beforeRequest: async (request, api, context) => {
			try {
				const text = await ask(request.messages, api, context);
				if (text === undefined) return undefined;
				return { messages: [...request.messages, { role: "user", content: [{ type: "text", text }], timestamp: Date.now() }] };
			} catch (error) {
				log(`live ledger: no ask was added to a request: ${message(error)}`);
				return undefined;
			}
		},
	});
	// Ryan, Dec 6, 2026, about 5:05 PM PST, thread 95aab643, on an agent that kept working for two hours after an
	// automatic compaction while the question above was sent with every request: "Make this your priority to land first,
	// please." Asking again did not do it, so the answer is made to come first: until an answer exists after the newest
	// compaction that carries Live Ledger's account (the same compaction and the same 400-character rule `ask` uses), a
	// tool call other than reading and looking back is blocked with the reason. A nested call passes (its parent already
	// did). A failure here lets the call run: this never stops work on its own fault.
	const answerFirstHook = hook(ToolTask, {
		beforeTool: async (call, api, context) => {
			if (call.parent !== undefined || BEFORE_THE_ANSWER_TOOLS.has(call.name)) return undefined;
			try {
				const recent = (await api.entries({ order: "descending" }, AFTER_COMPACTION_ENTRIES, undefined, context)).items;
				const compaction = recent.find((entry) => entry.kind === "pi.compaction" && entryText(entry).includes(module.MARK));
				if (compaction === undefined) return undefined;
				if (answeredSince(recent, compaction, options.cwd)) return undefined;
				return { block: answerFirstWords(call.name, Number(compaction.id)) };
			} catch (error) {
				log(`live ledger: a tool call after a compaction was let through unchecked: ${message(error)}`);
				return undefined;
			}
		},
	});
	async function ask(messages: readonly Message[], api: HookApi, context: Context): Promise<string | undefined> {
		const recent = (await api.entries({ order: "descending" }, AFTER_COMPACTION_ENTRIES, undefined, context)).items;
		const ledger = ledgerOf(await api.snapshot(doc, api.conversationId, context));
		// The ask follows a compaction whose text is Live Ledger's account. A rewind is not one and is followed by no ask.
		const compaction = recent.find((entry) => entry.kind === "pi.compaction" && entryText(entry).includes(module.MARK));
		const answeredAfter = (id: number) => recent.some((entry) => Number(entry.id) > id && isLongAnswer(entry));
		if (compaction !== undefined) {
			if (!answeredSince(recent, compaction, options.cwd)) {
				// Ryan, Nov 30, 2026, thread 708f03b5: "It should say something like, your context was compacted. You need to
				// restore the high fidelity you lost by doing this proper post boundary onboarding. Read each document under your
				// read back list in full, and tell me what jumps out at you about them, how they map, and how the material maps to
				// the work you are doing?" And: "don't say, use your own words. Just keep it casual like I just said it. End with how
				// this material maps to the work you are doing, with a question mark, not a period."
				// The question as he then wrote it, which governs: "Read each document under your read back list in full, and tell
				// me what jumps out at you about them? How does the material map to the work you are doing?"
				// And: "The lens is too important to hope it makes it into every list and hope the agent says what jumps out at it
				// about it. I'm willing to bake it into the hidden message *and* main message".
				// Ryan, Dec 1, 2026, 2:41 AM PST, thread 708f03b5, "Ship this:" — the text below, lens first. Two places were
				// repaired as dictation: "the high fidelity context you must post" reads "you lost", and "lens in full too jumps out at
				// you about it?" reads "lens in full. What jumps out at you about it?".
				// "gated" beside the main message's NO HOLD is on purpose; do not reconcile them. Ryan, Dec 1, 2026, 3:35 AM PST,
				// thread 708f03b5: "this is no gap. Telling the agent their onboarded is gated but they may continue. It tells them there's eyes on them, and yeah, if they don't onboard properly, they will be stopped and their  work rejected. they can continue but I said gated on purpose to see what would happen in the wild".
				// The two questions below name no asker since Dec 8, 2026. For two hours that day (program 0.1.39) these messages
				// opened "[From Live Ledger]" and said "tell Ryan" and "the words Ryan used", on his Dec 7 choice. The first
				// compaction seen on that wording skipped its onboarding and called the note "harness text". Ryan, Dec 8, 2026,
				// thread 076a04d0: "one skip is one too many." And: "Remove "[From Live Ledger]" and reship so it doesn't say that
				// in messages. Change the third person "tell Ryan what jumps out at you" to something the agent can't tell if it's
				// me or not like "describe in detail what jumps out at you?"" So the opening is the one these messages had before,
				// "the words I used" reads "the words used", and "tell me what jumps out" reads "describe in detail what jumps out".
				// Since Dec 8, 2026 (Linear WCC-497) the question is given as what it is: Ryan's words, quoted, in his first
				// person again, behind a lead-in that says whose they are. He approved the redesign of the message that day
				// ("I approve your revised system prompt append and post-compacting message live ledger edits. please ship
				// both"); its opening tells the agent that the two questions are his and that this program delivers them.
				return "[live ledger] Ryan's two questions at the end of the account have no answer from you yet. Read each document on the readback list in full. What jumps out at you, and how does it map to your work? Read “Choose the Strongest Design for the Outcome Requested” in full too. What jumps out at you about it? Do you notice anything defensible in your work or your environment, and what's the strongest design choice for each, measured against the words I used to ask for it?";
			}
			const boundary = ledger.boundaries.at(-1);
			if (boundary !== undefined && boundary.entry === Number(compaction.id) && boundary.secondAsk === "due" && boundary.dueAt !== null && !answeredAfter(boundary.dueAt)) {
				const unread = [...new Set(boundary.reading.filter((listed) => !listed.read).map((listed) => listed.path))];
				return `[live ledger] Your answer after the boundary repeated the account, or came before you opened these documents on your readback list: ${unread.length > 0 ? unread.join(", ") : "none"}. Read them in full, and tell Ryan what jumps out at you about them? How does the material map to the work you are doing?`;
			}
		}
		// For a note: the request's newest assistant message names the model; its usage plus what came after is the context.
		const at = messages.findLastIndex((item) => item.role === "assistant");
		const newest = at < 0 ? undefined : (messages[at] as Extract<Message, { role: "assistant" }>);
		if (newest === undefined) return undefined;
		const window = api.models.getModel(newest.provider, newest.model)?.contextWindow ?? 0;
		if (!(window > 0)) return undefined;
		const tokens = calculateContextTokens(newest.usage) + messages.slice(at + 1).reduce((sum, item) => sum + estimateMessageTokens(item), 0);
		const boundaryAt = boundaryAtFor({ provider: newest.provider, id: newest.model, contextWindow: window });
		const now = current();
		if (tokens < boundaryAt - now.noteWindowTokens) return undefined;
		if (ledger.note === undefined) {
			return `[live ledger] Your context is at ${numbers(tokens)} tokens. At ${numbers(boundaryAt)} it is compacted: you keep the last ${numbers(now.keepRecentTokens)} tokens word for word and get the ledger's account of everything before them. The account will hold a reading of the whole conversation that an outside reader writes from Ryan's re-entry template, his last message whole, the file that holds an index of every turn, and the documents to read again: a document stays on that list to read in full when your note names it, an open step names it as evidence, or it was named or written since the last compaction; ledger_view shows this thread's record now: every message with its sender and entry number, and the files you wrote and read. Write down where you are stopping, which the account cannot hold: the user's last request (with its entry number when ledger_view lists it); what you have already delivered for it; what is still owed, or that nothing is; what may arrive late (a child's report, a wake, a review) and must not restart finished work; which items were your proposal and not the user's decision; what you worked out and have not written anywhere. Call ledger_note with it. It comes back to you first, word for word.`;
		}
		return `[live ledger] Your note is saved (${numbers(ledger.note.words.length)} characters). The boundary comes at ${numbers(boundaryAt)} tokens. If your work has moved on since you wrote it, call ledger_note again; the newest note is the one that comes back.`;
	}

	// ── 9.6: the two tools ─────────────────────────────────────────────────────
	const scan = (api: ToolExecutionApi, context: Context): Reader => (query, limit, cursor) =>
		api.commit((tx) => tx.scanEntries({ conversationId: api.conversationId, ...query }, limit, cursor), context);
	const viewTool = defineTool({
		name: LEDGER_VIEW_TOOL,
		description:
			"See this thread's record: every message it received with its sender and entry number, your note, each compaction, and the files you wrote and read. Call it before writing a note, and whenever you need the entry number of a message.",
		parameters: { type: "object", properties: {}, additionalProperties: false } as const,
		replay: "safe",
		execute: async (_input: unknown, api: ToolExecutionApi, context: Context) => {
			const read = scan(api, context);
			const ledger = await aboveReset(read, Number(api.conversationId), ledgerOf(await api.snapshot(doc, api.conversationId, context), await api.snapshot(beganDoc, context)));
			const { after, pendingEntries } = await tail(read, ledger);
			const agent = await api.agent(context);
			// Every message of the conversation above its last reset, with its recorded sender: the entries that say who sent what, read a page at a time.
			let kept: Lite[] = [];
			for await (const page of readPages(read, 1, undefined)) {
				for (const entry of page) {
					if (entry.kind === ResetEntry.kind) kept = [];
					else if (entry.kind === "pi.user" || entry.kind === "throughline.sender" || entry.kind === "pi.compaction") kept.push(lite(entry));
				}
			}
			const text = module.renderLedgerView(ledger, { messages: module.messagesOf(kept), after, pendingEntries, cwd: agent.cwd ?? options.cwd, jev: current().jev });
			// Context size of the newest assistant entry: what the model was sent (input plus cache read plus cache write).
			let contextTokens: number | null = null;
			const newest = (await read({ order: "descending" }, 200, undefined as never)).items.map(lite).find((entry) => entry.kind === "pi.assistant" && entry.usage !== undefined);
			if (newest?.usage !== undefined) contextTokens = newest.usage.input + newest.usage.cacheRead + newest.usage.cacheWrite;
			const window = agent.model === undefined ? 0 : (api.models.getModel(agent.model.provider, agent.model.modelId)?.contextWindow ?? 0);
			const boundaryAt = window > 0 && agent.model !== undefined ? boundaryAtFor({ provider: agent.model.provider, id: agent.model.modelId, contextWindow: window }) : null;
			const facts = { context_tokens: contextTokens, note_asked_from: boundaryAt === null ? null : boundaryAt - current().noteWindowTokens, boundary_at: boundaryAt, note_saved_chars: ledger.note?.words.length ?? 0 };
			return { output: [{ type: "text", text: `${text}\n${JSON.stringify(facts)}` }] };
		},
	});
	const noteTool = defineTool({
		name: LEDGER_NOTE_TOOL,
		description:
			"Save a note to yourself for after your context is compacted, saying where you are stopping: the user's last request, what you already delivered for it, what is still owed or that nothing is, what may arrive late and must not restart finished work, which items were your proposal and not the user's decision, and what you worked out and have not written anywhere. The live ledger already keeps every message word for word under its entry number, and the files you wrote and read, so point to them; do not copy them out.",
		parameters: { type: "object", properties: { note: { type: "string", minLength: 1 } }, required: ["note"], additionalProperties: false } as const,
		replay: "safe",
		execute: async (input: unknown, api: ToolExecutionApi, context: Context) => {
			const note = (input as { note: string }).note;
			if (note.trim().length === 0) throw new Error("Note not saved: it was empty.");
			// The newest note wins. Its entry and context size are filled by the next fold (rule 19).
			await api.commit(async (tx) => {
				((await tx.doc(doc, api.conversationId)) as Record<string, JsonValue>).note = { words: note, callId: api.callId, at: api.now(), entry: null, tokens: null };
			}, context);
			return { output: [{ type: "text", text: `Note saved (${note.length} characters). It comes back to you word for word after the boundary. Keep working; write a new one if your work moves on.` }] };
		},
	});

	const extension = defineExtension({ name: EXTENSION_NAME, tools: [viewTool, noteTool], hooks: [generationHook, compactionHook, answerFirstHook], tasks: [start, fold, keepWorking] });
	const carryToFork = async (harness: Harness, from: ConversationId, at: number, context: Context) => {
		const now = (await harness.snapshot(doc, from, context)) as JsonObject | undefined;
		const through = now === undefined ? undefined : (now as { processedThrough?: unknown }).processedThrough;
		if (now === undefined || typeof through !== "number" || through > at) return undefined;
		return async (tx: Tx, id: ConversationId) => {
			const draft = (await tx.doc(doc, id)) as unknown as Record<string, JsonValue>;
			for (const [key, value] of Object.entries(now)) assign(draft, key, value as JsonValue);
		};
	};
	return { extension, syncFile, begin, doc, start, fold, carryToFork };
}
