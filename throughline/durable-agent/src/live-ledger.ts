// Live Ledger as a native Durable add-on (its specification of Nov 11, 2026, sections 4, 9 and 10). The behavior lives
// in the shipped live-ledger logic module, copied by the installer into `capabilities/live-ledger/` beside this program
// and pinned with it; this file only translates between Pi Durable and that module:
//   - one document per conversation holds the ledger (`liveledger.ledger`), so it survives a restart and forks with a rewind;
//   - history from before Live Ledger first loaded on a store is never sent to JEV (the lead's ruling of Nov 21, 2026,
//     after the measure of round 7). The first start with Live Ledger records, once, the newest entry the store holds;
//     every ledger of the store begins there: nothing at or below it is folded or asked about, and the messages typed
//     before it are carried whole at a cut and at a rewind, under their own heading;
//   - the fold runs in the background. Each run end starts a task whose only act is one commit: it writes the run into
//     a queue document and, when no fold is live, creates the fold as a background task the conversation owns. A run
//     end gets one pass: the run that just ended is read first, then runs an earlier pass left unread, oldest first,
//     until rule 16's size; what is left waits for the next run end. The run and the next message never wait for the
//     broker;
//   - `beforeCompact` hands Pi Durable the account as the text of the cut, so no model writes a summary. The account is
//     the committed ledger plus, whole, every message no fold has read yet;
//   - `beforeRequest` adds one unstored message: for a note before a cut, and "what jumps out" after one;
//   - two tools, `ledger_view` and `ledger_note` (the page's third, search_history, is history-tool.ts);
//   - a rewind's fork gets the calling conversation's ledger and the rewind account in the commit that creates it;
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
// after a cut, and guidance sent with a model call without being stored — adapt (row 8): a tool that saves the note in
// the agent's ledger document, and Durable's beforeRequest hook, because Durable agents have no Pi event bus and state
// lives in the store. Dan, durable-pi addons.ts: a JEV verdict stored as a memo of the task that asked — adopt (rows 6
// and 7).

import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Message } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	CompactionTask,
	type Conversation,
	type ConversationId,
	type ConversationInit,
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
	runEndTask,
	type TaskId,
	type TaskRuntime,
	type ToolExecutionApi,
	type Tx,
} from "@earendil-works/pi-durable";
import { isAttachmentNote } from "./attachments.ts";
import { Binding } from "./binding.ts";
import type { SubmitSender } from "./protocol.ts";
import { type CutSettings, cutLine } from "./setup.ts";

/** Where the installed copy of the logic module sits, relative to this program. */
export const LIVE_LEDGER_MODULE_DIR = fileURLToPath(new URL("../capabilities/live-ledger/", import.meta.url));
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
/** Pi Durable's own blocking line below the window, used when `autoCut` is off (specification 9.3 and 9.4). */
const DURABLE_RESERVE = 16384;
const PAGE = 500;
/** Why a run is pending when no fold has asked JEV about it yet (the reason of a run JEV failed on is the failure). */
const NOT_READ = "not read by JEV yet: this run ended before the fold reached it; it is read at a later run end";

// ─── The logic module, as this program reads it ─────────────────────────────

/** The files of the module's `dist/` this add-on imports, and the names it needs from them. */
const MODULE_FILES = ["Types.js", "Fold.js", "Account.js", "Commands.js", "Reading.js", "Projection.js", "JevClient.js"];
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
	renderAccount(
		ledger: Ledger,
		extra: { reason: string; firstKept: number | null; last: number; instructions?: string; after: Lite[]; pendingEntries: Record<number, Lite[]>; reading: string[]; cwd?: string; before?: Lite[] },
	): string; // `before`: the entries at or below the ledger's `began`; their user messages are printed whole under their own heading
	renderView(ledger: Ledger, extra: { after: Lite[]; pendingEntries: Record<number, Lite[]>; cwd?: string }): string;
	renderRewind(
		ledger: Ledger,
		extra: {
			forkedAt: number;
			pendingEntries: Record<number, Lite[]>;
			removedPending: { from: number; to: number; senders: Record<string, SubmitSender>; entries: Lite[] }[];
			unread: { from: number; to: number; entries: Lite[] } | null;
			reading: string[];
			cwd?: string;
			before?: Lite[];
		},
	): string;
	pickReading(ledger: Ledger, settings: ReadingSettings, lastAnswer: string, send: Send, namedOnly?: boolean): Promise<string[]>;
	sendRequests(requests: unknown[], post: Post, memo?: Memo): Promise<{ answers: unknown; failures: { command: string; reason: string }[]; stats: { sentLineChars: number } }>;
	fetchPost(broker: string | null): Post;
	projection(ledger: Ledger, meta: { agentId: string; storeDir: string; conversationId: number; updatedAt: number; lastAccount: string | null }): JsonObject;
	listCommands(dir: string): string[];
	loadCommand(name: string, dir: string): { questions: unknown };
	checkQuestions(questions: unknown): string[];
};
const MODULE_FUNCTIONS = [
	"emptyLedger",
	"begunAt",
	"entryLite",
	"splitRuns",
	"applyNext",
	"foldRun",
	"renderAccount",
	"renderView",
	"renderRewind",
	"pickReading",
	"sendRequests",
	"fetchPost",
	"projection",
	"listCommands",
	"loadCommand",
	"checkQuestions",
] as const;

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
	autoCut: boolean;
	cutTokens: number;
	cutFraction: number;
	keepRecentTokens: number;
	noteWindowTokens: number;
	shapes: string;
	corrections: string;
	lenses: string;
	designDocument: string;
	jevBroker: string | null;
};

const VAULT = join(homedir(), "core-root/vault");
const LENSES = join(VAULT, "01_Projects/workbench/infra/workstream/onboarding-packs/packs/lenses");
export const DEFAULT_SETTINGS: LiveLedgerSettings = {
	enabled: true,
	autoCut: true,
	cutTokens: 500000,
	cutFraction: 0.75,
	keepRecentTokens: 20000,
	noteWindowTokens: 32768,
	shapes: join(VAULT, "00_Core/Architecture/Intent-Layer/foundation/shape-adapter/corpus"),
	corrections: join(VAULT, "00_Core/Architecture/Intent-Layer/foundation/calibration-adapter/corpus"),
	lenses: LENSES,
	designDocument: join(LENSES, "Lens-Your-Defensible-Design-Sucks-Antidote-Principles-Opus-5-5-2026-11-07.md"),
	jevBroker: null,
};

const isInteger = (value: unknown, min: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= min;
const RULES: { [K in keyof LiveLedgerSettings]: { ok: (value: unknown) => boolean; is: string } } = {
	enabled: { ok: (v) => typeof v === "boolean", is: "a boolean" },
	autoCut: { ok: (v) => typeof v === "boolean", is: "a boolean" },
	cutTokens: { ok: (v) => isInteger(v, 1000), is: "an integer of 1,000 or more" },
	cutFraction: { ok: (v) => typeof v === "number" && v > 0 && v <= 1, is: "a number above 0 and at most 1" },
	keepRecentTokens: { ok: (v) => isInteger(v, 100), is: "an integer of 100 or more" },
	noteWindowTokens: { ok: (v) => isInteger(v, 0), is: "an integer of 0 or more" },
	shapes: { ok: (v) => typeof v === "string", is: "a string" },
	corrections: { ok: (v) => typeof v === "string", is: "a string" },
	lenses: { ok: (v) => typeof v === "string", is: "a string" },
	designDocument: { ok: (v) => typeof v === "string", is: "a string" },
	jevBroker: { ok: (v) => typeof v === "string" || v === null, is: "a string or null" },
};

/**
 * The settings file, read once when the program starts. A missing file or key means the default; a file that is not
 * valid JSON means every default and one line; a value of the wrong type or out of range takes its default with one line.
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

// ─── What the add-on gives the program ──────────────────────────────────────

/** A run as Pi Durable reports it at its end: its first entry, its answer entry and its last entry. */
type RunFacts = { first: number; answer: number; last: number };
/**
 * The runs that ended and no fold has read yet, and the fold that is reading them. One per conversation; a fork starts
 * with an empty one (the old conversation's run ends are not the fork's), and the fork's first fold catches up from its
 * ledger's `processedThrough` by the entries themselves.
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

export type RewindInit = (harness: Harness, from: Conversation, forkedAt: number, context: Context) => Promise<ConversationInit | undefined>;

export type LiveLedger = {
	/**
	 * Always named `live-ledger`, so stored conversations resolve it after a restart. When Live Ledger is not running
	 * it has no hook and no tool; its two task names are still defined, as tasks that end at once.
	 */
	extension: Extension;
	/** Live Ledger's cut settings for `harnessSettings` (the program adds its model catalog); undefined when it is not running. */
	cut: Omit<CutSettings, "models"> | undefined;
	/** What a rewind adds to the commit that creates its fork: the calling conversation's ledger and the rewind account. */
	rewindInit: RewindInit | undefined;
	/** Writes `live-ledger.json` for the conversation the thread shows when the file is missing or behind its document. */
	syncFile: ((harness: Harness, context: Context) => Promise<void>) | undefined;
	/**
	 * Records, the first time Live Ledger runs on a store, the newest entry the store holds: its ledgers begin there.
	 * The program calls it once the store is open, before anything resumes. A failure is logged and changes nothing else.
	 */
	begin: ((harness: Harness, context: Context) => Promise<void>) | undefined;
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
};

const ledgerDoc = (module: LedgerModule) =>
	defineDoc<JsonObject>({
		kind: "liveledger.ledger",
		version: 1,
		scope: "conversation",
		history: "latest",
		fork: "current",
		checkpointWhen: () => true,
		initial: () => module.emptyLedger() as unknown as JsonObject,
	});

/**
 * The add-on. Absent, switched off or unusable: no hook, no tool, the reason logged, no cut settings; the two task
 * names end at once, so a fold or a starter a store still holds from an earlier start completes instead of waiting
 * for a definition (a waiting starter would hold its run, and the conversation, for good).
 */
export async function loadLiveLedger(options: LiveLedgerOptions): Promise<LiveLedger> {
	const off = (missing: string): LiveLedger => {
		options.log(missing);
		const start = startTask(async (_run, runtime, context) => runtime.commit(() => done, context));
		const fold = foldTask(async (_pass, runtime, context) => runtime.commit(() => done, context));
		return {
			extension: defineExtension({ name: EXTENSION_NAME, tasks: [start, fold] }),
			cut: undefined,
			rewindInit: undefined,
			syncFile: undefined,
			begin: undefined,
			readOnlyTools: [],
			missing,
			doc: undefined,
			queue: queueDoc,
			began: beganDoc,
			startTask: start,
			foldTask: fold,
		};
	};
	const settings = readLiveLedgerSettings(options.settingsFile ?? join(getAgentDir(), "live-ledger.json"), options.log);
	if (!settings.enabled) return off("live ledger is switched off in its settings file");
	const module = await liveLedgerModule(options.dir ?? LIVE_LEDGER_MODULE_DIR);
	if (typeof module === "string") return off(module);
	const parts = build(module, settings, options);
	return {
		extension: parts.extension,
		cut: { autoCut: settings.autoCut, cutTokens: settings.cutTokens, cutFraction: settings.cutFraction, keepRecentTokens: settings.keepRecentTokens },
		rewindInit: parts.rewindInit,
		syncFile: parts.syncFile,
		begin: parts.begin,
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
/** Rule 14 and 9.3: an answer after a cut is an assistant entry whose text blocks total 400 characters or more. */
const isLongAnswer = (entry: EntryRecord): boolean => entry.kind === "pi.assistant" && textBlocks(entry).reduce((sum, text) => sum + text.length, 0) >= 400;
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

function build(module: LedgerModule, settings: LiveLedgerSettings, options: LiveLedgerOptions) {
	const { log, storeDir } = options;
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
	 * has not begun yet begins there: the module raises its `processedThrough`, so the fold, the cut and the rewind all
	 * start above it, and the first commit that writes the ledger document writes `began` with it.
	 */
	const ledgerOf = (stored: Readonly<JsonObject> | undefined, mark?: Readonly<Began> | undefined): Ledger => {
		const ledger = stored === undefined ? module.emptyLedger() : (JSON.parse(JSON.stringify(stored)) as Ledger);
		return mark === undefined || mark.entry === null ? ledger : module.begunAt(ledger, mark.entry);
	};
	/** The messages typed before the ledger began (and the sender records among them), for the account to carry whole: read a page at a time, nothing else kept. */
	const earlier = async (read: Reader, ledger: Ledger): Promise<Lite[]> => {
		const began = ledger.began ?? 0;
		const kept: Lite[] = [];
		if (began <= 0) return kept;
		for await (const page of readPages(read, 1, began)) {
			for (const entry of page) if (entry.kind === "pi.user" || entry.kind === "throughline.sender") kept.push(lite(entry));
		}
		return kept;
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
	 * With `endAtFirstFailure` (the reading list at a cut, which the run waits for), the first request that fails after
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
	/**
	 * The file for the conversation the thread shows, from its stored document: called when the program starts and after
	 * a rewind, so a file a kill left behind its document, or one that still describes the conversation the thread left,
	 * is written again. It is a copy for Ryan's page; nothing here reads it back.
	 */
	const syncFile = async (harness: Harness, context: Context): Promise<void> => {
		try {
			const current = await harness.commit((tx) => threadConversation(tx), context);
			if (current === undefined) return;
			const stored = await harness.snapshot(doc, current as ConversationId, context);
			if (stored === undefined) return;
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
		const started = ledgerOf(await runtime.snapshot(doc, conversationId, context), await runtime.snapshot(beganDoc, context));
		const queued = [...((await runtime.snapshot(queueDoc, conversationId, context))?.runs ?? [])].sort((a, b) => a.last - b.last);
		// JEV did not answer a typed-line or answer-line request in this pass.
		let unanswered = false;
		// The run that just ended: the newest of the queued runs.
		const newest = queued.at(-1);
		let ledger = started;
		let unplaced = started.unplacedSenders;
		try {
			const agentCwd = (await runtime.agent(context)).cwd ?? options.cwd;
			// Rule 14: the account of a Live Ledger boundary recorded in an earlier fold lies outside this fold's entries.
			const accounts: Record<number, string> = {};
			for (const boundary of started.boundaries) {
				const scored = boundary.answer?.asked === true && boundary.secondAsk !== "due" && (boundary.answer2 === null || boundary.answer2.asked);
				if (boundary.byLiveLedger && !scored) accounts[boundary.entry] = entryText(await runtime.entry(boundary.entry as EntryId, context));
			}
			// Rule 3, for the entries this pass reads: who sent each message. A sender record is looked up by its submission.
			const senders: Record<number, SubmitSender> = {};
			const placed = new Map<SenderRecord, number>();
			const waiting: SenderRecord[] = [];
			const placeSenders = async (records: SenderRecord[]): Promise<void> => {
				if (records.length === 0) return;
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

			/** Records a run without asking JEV: its place in order, its code facts, and a pending record with its senders (rule 15). */
			const record = async (group: Group): Promise<void> => {
				if (!group.counts) ledger = await module.foldRun(ledger, group, { ...ctx, senders }, send);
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
					buffer.push(...page.map(lite));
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
				const groups = module.splitRuns([...carried, ...own.map(lite)], { first: run.first, answer: run.answer });
				carried = [];
				for (const group of groups) {
					if (run !== newest || unanswered) {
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
			if (!unanswered) {
				for (const pending of [...ledger.pending].sort((a, b) => a.run - b.run)) {
					if (sentChars >= CATCH_UP_CHARS) break;
					const run = (await readRange(read, pending.from, pending.to)).map(lite);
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
			unplaced = [...waiting, ...[...placed].filter(([, entry]) => entry > ledger.processedThrough).map(([sent]) => sent)];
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
				for (const [key, value] of Object.entries(result)) if (key !== "note") draft[key] = value;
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

	// ── 9.2: the cut ───────────────────────────────────────────────────────────
	const cutHook = hook(CompactionTask, {
		beforeCompact: async (compaction, api, context) => {
			try {
				const kept = await api.memo<string>(ACCOUNT_MEMO, context);
				if (kept !== undefined) return { summary: kept };
				const read: Reader = (query, limit, cursor) => api.entries(query, limit, cursor, context);
				const ledger = ledgerOf(await api.snapshot(doc, api.conversationId, context), await api.snapshot(beganDoc, context));
				// The committed ledger, and whole every message after it that no fold has read yet (section I of the account).
				const { after, pendingEntries } = await tail(read, ledger);
				// And whole every message typed before the ledger began on this thread, which JEV never reads.
				const before = await earlier(read, ledger);
				const newest = (await api.entries({ order: "descending" }, 1, undefined, context)).items[0];
				let list: string[];
				try {
					// The last final answer: the newest assistant entry with a text block at or below processedThrough, and above
					// where the ledger began: an answer from before it is never sent to JEV, not even as the work to score against.
					const began = ledger.began ?? 0;
					let lastAnswer = "";
					for (let max = ledger.processedThrough; max > began && lastAnswer === ""; ) {
						const page = (await api.entries({ order: "descending", minEntryId: (began + 1) as EntryId, maxEntryId: max as EntryId }, 50, undefined, context)).items;
						if (page.length === 0) break;
						const found = page.find((entry) => entry.kind === "pi.assistant" && textBlocks(entry).some((text) => text.trim().length > 0));
						if (found !== undefined) lastAnswer = entryText(found);
						max = Number(page.at(-1)!.id) - 1;
					}
					// The run may be waiting for this cut, so the asking ends at the first request JEV does not answer.
					const memo = memoWith({ get: (name) => api.memo<JsonValue>(name, context), put: (name, value) => api.memo<JsonValue>(name, value, context) }, true);
					list = await module.pickReading(ledger, reading, lastAnswer, sender(memo, context.abortSignal));
				} catch (error) {
					context.abortSignal?.throwIfAborted();
					// The account does not depend on the list: what was asked, corrected and promised is carried without it.
					log(`live ledger: the reading list was not picked for this cut: ${message(error)}`);
					list = [`reading list: not picked (${message(error)})`];
				}
				const text = module.renderAccount(ledger, {
					reason: compaction.reason,
					firstKept: Number(compaction.firstKept),
					last: Number(newest?.id ?? ledger.processedThrough),
					...(compaction.instructions === undefined || compaction.instructions.trim() === "" ? {} : { instructions: compaction.instructions }),
					after,
					pendingEntries,
					before,
					reading: list,
					cwd: options.cwd,
				});
				return { summary: await api.memo<string>(ACCOUNT_MEMO, text, context) };
			} catch (error) {
				// Pi Durable then writes its own summary, as without Live Ledger; the fold records the cut as not Live Ledger's.
				log(`live ledger: the account was not written, Pi Durable writes its own summary: ${message(error)}`);
				return undefined;
			}
		},
	});

	// ── 9.3: the two asks ──────────────────────────────────────────────────────
	const cutAtFor = (window: number): number => (settings.autoCut ? cutLine(window, settings) : window - DURABLE_RESERVE);
	const generationHook = hook(GenerationTask, {
		afterRun: (run) => ({ tasks: [runEndTask(start, { first: Number(run.first), answer: Number(run.answer), last: Number(run.last) })] }),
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
	async function ask(messages: readonly Message[], api: HookApi, context: Context): Promise<string | undefined> {
		const recent = (await api.entries({ order: "descending" }, 200, undefined, context)).items;
		const ledger = ledgerOf(await api.snapshot(doc, api.conversationId, context));
		const cut = recent.find((entry) => (entry.kind === "pi.compaction" || entry.kind === "liveledger.packet") && entryText(entry).includes(module.MARK));
		const answeredAfter = (id: number) => recent.some((entry) => Number(entry.id) > id && isLongAnswer(entry));
		if (cut !== undefined) {
			if (!answeredAfter(Number(cut.id))) {
				return "[live ledger] Your context was cut. The account above replaced everything before the entries that follow it. Before any other work: read each document under READ THESE in full. Then tell me what jumps out at you and how this material maps to the work you are doing. Use your own words, with no headings.";
			}
			const boundary = ledger.boundaries.at(-1);
			if (boundary !== undefined && boundary.entry === Number(cut.id) && boundary.secondAsk === "due" && boundary.dueAt !== null && !answeredAfter(boundary.dueAt)) {
				const unread = [...new Set(boundary.reading.filter((listed) => !listed.read).map((listed) => listed.path))];
				return `[live ledger] Your answer after the cut repeated the account, or came before you opened these listed documents: ${unread.length > 0 ? unread.join(", ") : "none"}. Read them, then say in your own words what jumps out at you and how it bears on the work. This is asked once more and not again.`;
			}
		}
		// For a note: the request's newest assistant message names the model; its usage plus what came after is the context.
		const at = messages.findLastIndex((item) => item.role === "assistant");
		const newest = at < 0 ? undefined : (messages[at] as Extract<Message, { role: "assistant" }>);
		if (newest === undefined) return undefined;
		const window = api.models.getModel(newest.provider, newest.model)?.contextWindow ?? 0;
		if (!(window > 0)) return undefined;
		const tokens = calculateContextTokens(newest.usage) + messages.slice(at + 1).reduce((sum, item) => sum + estimateMessageTokens(item), 0);
		const cutAt = cutAtFor(window);
		if (tokens < cutAt - settings.noteWindowTokens) return undefined;
		if (ledger.note === undefined) {
			return `[live ledger] Your context is at ${numbers(tokens)} tokens. At ${numbers(cutAt)} it is cut: you keep the last ${numbers(settings.keepRecentTokens)} tokens word for word and get the ledger's account of everything before them. The account already holds what Ryan asked, his corrections, what you said you would do, and the files you wrote and read; call ledger_view to see it. Write down what only you know and the account cannot hold: what you are in the middle of, what you worked out and have not written anywhere, what you would check first. Call ledger_note with it. It comes back to you word for word.`;
		}
		return `[live ledger] Your note is saved (${numbers(ledger.note.words.length)} characters). The cut comes at ${numbers(cutAt)} tokens. If your work has moved on since you wrote it, call ledger_note again; the newest note is the one that comes back.`;
	}

	// ── 9.6: the two tools ─────────────────────────────────────────────────────
	const scan = (api: ToolExecutionApi, context: Context): Reader => (query, limit, cursor) =>
		api.commit((tx) => tx.scanEntries({ conversationId: api.conversationId, ...query }, limit, cursor), context);
	const viewTool = defineTool({
		name: LEDGER_VIEW_TOOL,
		description:
			"See what the live ledger holds for this thread: what was asked and is still open, corrections and limits in force, what you said you would do, files you wrote and read. Call it before writing a note, and whenever you are unsure what is still owed.",
		parameters: { type: "object", properties: {}, additionalProperties: false } as const,
		replay: "safe",
		execute: async (_input: unknown, api: ToolExecutionApi, context: Context) => {
			const read = scan(api, context);
			const ledger = ledgerOf(await api.snapshot(doc, api.conversationId, context), await api.snapshot(beganDoc, context));
			const { after, pendingEntries } = await tail(read, ledger);
			const agent = await api.agent(context);
			// The view says where the ledger began in one line; the messages typed before it are not read or listed here.
			const text = module.renderView(ledger, { after, pendingEntries, cwd: agent.cwd ?? options.cwd });
			// Context size of the newest assistant entry: what the model was sent (input plus cache read plus cache write).
			let contextTokens: number | null = null;
			const newest = (await read({ order: "descending" }, 200, undefined as never)).items.map(lite).find((entry) => entry.kind === "pi.assistant" && entry.usage !== undefined);
			if (newest?.usage !== undefined) contextTokens = newest.usage.input + newest.usage.cacheRead + newest.usage.cacheWrite;
			const window = agent.model === undefined ? 0 : (api.models.getModel(agent.model.provider, agent.model.modelId)?.contextWindow ?? 0);
			const cutAt = window > 0 ? cutAtFor(window) : null;
			const facts = { context_tokens: contextTokens, note_asked_from: cutAt === null ? null : cutAt - settings.noteWindowTokens, cut_at: cutAt, note_saved_chars: ledger.note?.words.length ?? 0 };
			return { output: [{ type: "text", text: `${text}\n${JSON.stringify(facts)}` }] };
		},
	});
	const noteTool = defineTool({
		name: LEDGER_NOTE_TOOL,
		description:
			"Save a note to yourself for after your context is cut: what you are in the middle of, what you worked out and have not written anywhere, what you would check first. The live ledger already keeps what was asked, corrected, promised and written, so do not repeat those.",
		parameters: { type: "object", properties: { note: { type: "string", minLength: 1 } }, required: ["note"], additionalProperties: false } as const,
		replay: "safe",
		execute: async (input: unknown, api: ToolExecutionApi, context: Context) => {
			const note = (input as { note: string }).note;
			if (note.trim().length === 0) throw new Error("Note not saved: it was empty.");
			// The newest note wins. Its entry and context size are filled by the next fold (rule 19).
			await api.commit(async (tx) => {
				((await tx.doc(doc, api.conversationId)) as Record<string, JsonValue>).note = { words: note, callId: api.callId, at: api.now(), entry: null, tokens: null };
			}, context);
			return { output: [{ type: "text", text: `Note saved (${note.length} characters). It comes back to you word for word after the cut. Keep working; write a new one if your work moves on.` }] };
		},
	});

	// ── 9.5: a rewind ──────────────────────────────────────────────────────────
	/**
	 * What a rewind adds to the commit that creates its fork, so the fork, its ledger and its account are one
	 * transition: a kill leaves either no fork or a whole one. Inside that commit it reads the calling conversation's
	 * ledger as it stands, writes it into the fork (the fork was made from the conversation that owns the entry before
	 * the cut, which is not always the one the thread was in), and appends the rewind account. Every message above the
	 * rewind point that no fold has read (a pending run, a run that failed or was aborted, a run whose fold has not
	 * happened yet) is in that account whole, whether or not anything folded lies above the rewind point. A rewind asks
	 * JEV nothing.
	 *
	 * A rewind never fails and never waits because of Live Ledger. It reads only what the account prints: the entries
	 * above both the rewind point and the stored `processedThrough` (no fold has read them; `processedThrough` only
	 * grows), and the entries of each pending run. They are read just before the commit, because a commit that has
	 * created a conversation can no longer read tables. If a read fails, or the account cannot be rendered, the
	 * messages that were read are carried in a plain account built from the entries alone; if not even that can be
	 * made, the rewind goes on without an account and one line is logged. Nothing here throws into the rewind.
	 */
	const rewindInit: RewindInit = async (harness, from, forkedAt, context) => {
		let cwd = options.cwd;
		let stored: Readonly<JsonObject> | undefined;
		let above: EntryRecord[] = [];
		let before: Lite[] = [];
		let mark: Readonly<Began> | undefined;
		const pendingRead = new Map<number, EntryRecord[]>();
		// Why a read failed, when one did: the account is then the plain one, from whatever was read.
		let unread: string | undefined;
		try {
			stored = await harness.snapshot(doc, from.id, context);
			mark = await harness.snapshot(beganDoc, context);
		} catch (error) {
			// Without the calling conversation's ledger nothing can be carried: the rewind is made as it is without Live Ledger.
			log(`live ledger: the rewind goes on without an account: ${message(error)}`);
			return undefined;
		}
		try {
			const held = ledgerOf(stored, mark);
			const old: Reader = (query, limit, cursor) => from.entries(query, limit, cursor, context);
			above = await readRange(old, Math.max(forkedAt, held.processedThrough) + 1, undefined);
			for (const pending of held.pending) pendingRead.set(pending.run, await readRange(old, pending.from, pending.to));
			// The messages typed before the ledger began: the account prints them whole, also the ones above the rewind point.
			before = await earlier(old, held);
			cwd = (await from.agent(context)).cwd ?? options.cwd;
		} catch (error) {
			unread = message(error);
		}
		const isUser = (entry: { kind: string }) => entry.kind === "pi.user";
		return async (tx, id) => {
			try {
				// The calling conversation's ledger as it stands in this commit. When no fold has ever run there it has none,
				// and it is not given one here: a commit may not change the documents of the conversation it forks.
				const ledger = stored === undefined ? ledgerOf(undefined, mark) : ledgerOf((await tx.doc(doc, from.id)) as unknown as JsonObject, mark);
				const entriesOf = (pending: Pending): EntryRecord[] => pendingRead.get(pending.run) ?? above.filter((entry) => Number(entry.id) >= pending.from && Number(entry.id) <= pending.to);
				// A pending run that reaches past the rewind point cannot be retried in the new conversation: its messages are
				// printed whole and its record leaves the new document.
				const removed = ledger.pending.filter((pending) => pending.to > forkedAt);
				ledger.pending = ledger.pending.filter((pending) => pending.to <= forkedAt);
				// The ledger goes into the fork first, so it is carried also when no account can be made.
				const draft = (await tx.doc(doc, id)) as Record<string, JsonValue>;
				for (const key of Object.keys(draft)) if (!(key in ledger)) delete draft[key];
				for (const [key, value] of Object.entries(ledger as unknown as Record<string, JsonValue>)) draft[key] = value;
				// The calling conversation's entries above both the rewind point and processedThrough, which no fold will read.
				const unreadFrom = Math.max(forkedAt, ledger.processedThrough) + 1;
				const unreadEntries = above.filter((entry) => Number(entry.id) >= unreadFrom);
				let packet: string | undefined;
				try {
					if (unread !== undefined) throw new Error(unread);
					const removedPending = removed.map((pending) => ({ from: pending.from, to: pending.to, senders: pending.senders, entries: entriesOf(pending).map(lite) }));
					const unreadLite = unreadEntries.map(lite);
					const carries = ledger.processedThrough > forkedAt || unreadLite.some(isUser) || removedPending.some((pending) => pending.entries.some(isUser));
					if (carries) {
						const pendingEntries: Record<number, Lite[]> = {};
						for (const pending of ledger.pending) pendingEntries[pending.run] = entriesOf(pending).map(lite);
						const unreadBlock = unreadLite.length === 0 ? null : { from: unreadFrom, to: unreadLite.at(-1)!.id, entries: unreadLite };
						const list = await module.pickReading(ledger, reading, "", async () => ({ answers: {}, failure: "a rewind asks JEV nothing", stats: null }), true);
						packet = module.renderRewind(ledger, { forkedAt, pendingEntries, removedPending, unread: unreadBlock, reading: list, cwd, before });
					}
				} catch (error) {
					const lost = [...removed.flatMap(entriesOf), ...unreadEntries].filter(isUser);
					// With nothing read there is no message to carry plainly: the rewind goes on without an account.
					if (unread !== undefined && lost.length === 0) throw error;
					log(`live ledger: the rewind account was not rendered, the messages are carried plainly: ${message(error)}`);
					packet = [
						`${module.MARK} entry ${ledger.processedThrough} · rewound`,
						`You were rewound to entry ${forkedAt}.`,
						"Entries after it are no longer in your context; what was asked, promised and done in them still stands.",
						`The ledger's account could not be written (${message(error)}); ledger_view shows what the ledger holds. These messages were sent after that point and JEV has not read them:`,
						...lost.map((entry) => `[entry ${Number(entry.id)}] ${textBlocks(entry).filter((text) => !isAttachmentNote(text)).join("\n")}`),
						...(before.some(isUser) ? ["These were typed before the ledger began on this thread and JEV has not read them:"] : []),
						...before.filter(isUser).map((entry) => `[entry ${entry.id}] ${entry.texts.join("\n")}`),
					].join("\n");
				}
				if (packet !== undefined) {
					await tx.appendEntry(id, { kind: "liveledger.packet", model: [{ role: "user", content: [{ type: "text", text: packet }], timestamp: Date.now() }], data: { reason: "rewind", forkedAt } });
				}
			} catch (error) {
				// The fork is still created, as it is without Live Ledger, with the ledger as far as it was written above.
				log(`live ledger: the rewind goes on without an account: ${message(error)}`);
			}
		};
	};

	const extension = defineExtension({ name: EXTENSION_NAME, tools: [viewTool, noteTool], hooks: [generationHook, cutHook], tasks: [start, fold] });
	return { extension, rewindInit, syncFile, begin, doc, start, fold };
}
