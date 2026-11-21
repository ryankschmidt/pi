// Live Ledger as a native Durable add-on (its specification of Nov 11, 2026, sections 4, 9 and 10). The behavior lives
// in the shipped live-ledger logic module, copied by the installer into `capabilities/live-ledger/` beside this program
// and pinned with it; this file only translates between Pi Durable and that module:
//   - one document per conversation holds the ledger (`liveledger.ledger`), so it survives a restart and forks with a rewind;
//   - a run-end task (`liveledger.fold`) reads the run's entries, asks JEV through the module, and commits the result;
//   - `beforeCompact` hands Pi Durable the account as the text of the cut, so no model writes a summary;
//   - `beforeRequest` adds one unstored message: for a note before a cut, and "what jumps out" after one;
//   - two tools, `ledger_view` and `ledger_note` (the page's third, search_history, is history-tool.ts);
//   - `afterRewind` carries the calling conversation's ledger into a rewind's fork and adds its account.
// An absent, unloadable or incompatible copy never stops the agent: the extension is empty under the same name, the
// reason is logged once, and compaction stays what it is without Live Ledger (setup.ts, `compactionSettings`).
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
	type TaskRuntime,
	type ToolExecutionApi,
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
/** Rule 16: one fold stops starting runs once the typed-line and answer-line requests it sent add up to this many characters. */
const CATCH_UP_CHARS = 1_440_000;
/** Pi Durable's own blocking line below the window, used when `autoCut` is off (specification 9.3 and 9.4). */
const DURABLE_RESERVE = 16384;
const PAGE = 500;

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
type Ledger = { processedThrough: number; runs: number; pending: Pending[]; unplacedSenders: SenderRecord[]; note?: Note; boundaries: Boundary[] };
type Post = (url: string, body: string) => Promise<{ status: number; text: string }>;
type JevResult = { ok: boolean } & Record<string, JsonValue>;
type Memo = (name: string, run: () => Promise<JevResult>) => Promise<JevResult>;
type SendResult = { answers: unknown; failure: string | null; stats: { sentLineChars: number } | null };
type Send = (requests: unknown[]) => Promise<SendResult>;
type ReadingSettings = { shapes: string; corrections: string; lenses: string; designDocument: string };

type LedgerModule = {
	MARK: string;
	commandsDir: string;
	emptyLedger(): Ledger;
	entryLite(record: Record<string, unknown>): Lite;
	splitRuns(entries: Lite[], last: { first: number; answer: number } | null): Group[];
	foldRun(
		ledger: Ledger,
		group: Group,
		ctx: { senders: Record<number, SubmitSender>; cwd: string; exists: (path: string) => boolean; accounts?: Record<number, string> },
		send: Send,
		runNumber?: number,
	): Promise<Ledger>;
	renderAccount(
		ledger: Ledger,
		extra: { reason: string; firstKept: number | null; last: number; instructions?: string; after: Lite[]; pendingEntries: Record<number, Lite[]>; reading: string[]; cwd?: string },
	): string;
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
	"entryLite",
	"splitRuns",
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
	const missing = [
		...MODULE_FUNCTIONS.filter((name) => typeof exports[name] !== "function"),
		...(["MARK", "commandsDir"] as const).filter((name) => typeof exports[name] !== "string"),
	];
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

export type AfterRewind = (harness: Harness, from: Conversation, next: Conversation, forkedAt: number, context: Context) => Promise<void>;

export type LiveLedger = {
	/** Always named `live-ledger`, so stored conversations resolve it after a restart; empty when Live Ledger is not running. */
	extension: Extension;
	/** Live Ledger's cut settings for `harnessSettings` (the program adds its model catalog); undefined when it is not running. */
	cut: Omit<CutSettings, "models"> | undefined;
	afterRewind: AfterRewind | undefined;
	/** `ledger_view` and `ledger_note`: they write nothing but the agent's own ledger document, so approvals pass them like read. */
	readOnlyTools: readonly string[];
	/** Why Live Ledger is not running, when it is not. */
	missing: string | undefined;
	/** The ledger document and the run-end task, for tests and proofs. */
	doc: ReturnType<typeof ledgerDoc> | undefined;
	foldTask: ReturnType<typeof foldTask> | undefined;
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

/** The add-on. Absent, switched off or unusable: an empty extension of the same name, the reason logged, no cut settings. */
export async function loadLiveLedger(options: LiveLedgerOptions): Promise<LiveLedger> {
	const off = (missing: string): LiveLedger => {
		options.log(missing);
		return { extension: defineExtension({ name: EXTENSION_NAME }), cut: undefined, afterRewind: undefined, readOnlyTools: [], missing, doc: undefined, foldTask: undefined };
	};
	const settings = readLiveLedgerSettings(options.settingsFile ?? join(getAgentDir(), "live-ledger.json"), options.log);
	if (!settings.enabled) return off("live ledger is switched off in its settings file");
	const module = await liveLedgerModule(options.dir ?? LIVE_LEDGER_MODULE_DIR);
	if (typeof module === "string") return off(module);
	const parts = build(module, settings, options);
	return {
		extension: parts.extension,
		cut: { autoCut: settings.autoCut, cutTokens: settings.cutTokens, cutFraction: settings.cutFraction, keepRecentTokens: settings.keepRecentTokens },
		afterRewind: parts.afterRewind,
		readOnlyTools: [LEDGER_VIEW_TOOL, LEDGER_NOTE_TOOL],
		missing: undefined,
		doc: parts.doc,
		foldTask: parts.task,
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

/** Every entry a reader shows between two ids, ascending, 500 a page. */
async function readRange(read: Reader, min: number, max: number | undefined): Promise<EntryRecord[]> {
	if (max !== undefined && max < min) return [];
	const all: EntryRecord[] = [];
	const query: EntryQuery = { order: "ascending", minEntryId: min as EntryId, ...(max === undefined ? {} : { maxEntryId: max as EntryId }) };
	let page = await read(query, PAGE, undefined as never);
	all.push(...page.items);
	while (page.next !== undefined && page.next !== null) {
		page = await read(query, PAGE, page.next as never);
		all.push(...page.items);
	}
	return all;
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
	const ledgerOf = (stored: Readonly<JsonObject> | undefined): Ledger => (stored === undefined ? module.emptyLedger() : (structuredClone(stored) as unknown as Ledger));

	/** The entries after processedThrough and the entries of each pending run, as 9.2 step 2 reads them. */
	const tail = async (read: Reader, ledger: Ledger) => {
		const after = (await readRange(read, ledger.processedThrough + 1, undefined)).map(lite);
		const pendingEntries: Record<number, Lite[]> = {};
		for (const pending of ledger.pending) pendingEntries[pending.run] = (await readRange(read, pending.from, pending.to)).map(lite);
		return { after, pendingEntries };
	};

	/** A JEV answer is stored as a memo of the task that asked, under the module's memo name, so a rerun never asks twice. */
	const memoWith =
		(memo: { get: (name: string) => Promise<JsonValue | undefined>; put: (name: string, value: JsonValue) => Promise<JsonValue> }): Memo =>
		async (name, run) => {
			const stored = await memo.get(name);
			if (stored !== undefined) return stored as JevResult;
			const result = await run();
			return result.ok ? ((await memo.put(name, result)) as JevResult) : result;
		};
	const sender =
		(memo: Memo, onStats?: (chars: number) => void): Send =>
		async (requests) => {
			const sent = await module.sendRequests(requests, post, memo);
			onStats?.(sent.stats.sentLineChars);
			// Rule 15: a run fails on a typed-line or answer-line request; any other failed request leaves its questions out.
			const failure = sent.failures.find((f) => f.command === "operator-lines" || f.command === "agent-lines")?.reason ?? null;
			return { answers: sent.answers, failure, stats: sent.stats };
		};

	// ── 9.1: the run-end task ──────────────────────────────────────────────────
	const task = foldTask(async (input, runtime, context) => {
		const conversationId = runtime.conversationId;
		const read: Reader = (query, limit, cursor) => runtime.entries(query, limit, cursor, context);
		const stored = await runtime.snapshot(doc, conversationId, context);
		const started = ledgerOf(stored);
		let ledger = started;
		let unplaced = started.unplacedSenders;
		try {
			// Steps 2 and 3: the new entries, the entries of each pending run, and who sent each message.
			const fresh = await readRange(read, started.processedThrough + 1, input.last);
			const entries = fresh.map(lite);
			const pendingEntries: Record<number, Lite[]> = {};
			for (const pending of started.pending) pendingEntries[pending.run] = (await readRange(read, pending.from, pending.to)).map(lite);
			const records: SenderRecord[] = [
				...started.unplacedSenders,
				...fresh
					.filter((entry) => entry.kind === "throughline.sender")
					.map((entry) => entry.data as unknown as SenderRecord)
					.filter((record) => typeof record?.submissionId === "number" && typeof record.sender === "object" && record.sender !== null),
			];
			const placed = new Map<SenderRecord, number>();
			const waiting: SenderRecord[] = [];
			await runtime.commit(async (tx) => {
				for (const record of records) {
					const submission = await tx.submission(record.submissionId as never);
					if (submission === undefined) continue;
					if (submission.entry !== undefined) placed.set(record, Number(submission.entry));
					// Still queued in this conversation: its entry comes with a later run. Settled without an entry, or queued in
					// a conversation a rewind left behind: it will never have one here, and the record is dropped.
					else if (submission.status === "queued" && submission.conversationId === conversationId) waiting.push(record);
				}
				return undefined;
			}, context);
			const senders: Record<number, SubmitSender> = {};
			for (const [record, entry] of placed) senders[entry] = record.sender;
			const agentCwd = (await runtime.agent(context)).cwd ?? options.cwd;
			// Rule 14: the account of a Live Ledger boundary recorded in an earlier fold lies outside this fold's entries.
			const accounts: Record<number, string> = {};
			for (const boundary of started.boundaries) {
				const scored = boundary.answer?.asked === true && boundary.secondAsk !== "due" && (boundary.answer2 === null || boundary.answer2.asked);
				if (boundary.byLiveLedger && !scored) accounts[boundary.entry] = entryText(await runtime.entry(boundary.entry as EntryId, context));
			}
			// Steps 4 and 5: pending runs first, then the new runs, until rule 16's limit; each request behind the task's memo.
			let sentChars = 0;
			const send = sender(
				memoWith({ get: (name) => runtime.memo<JsonValue>(name, context), put: (name, value) => runtime.memo<JsonValue>(name, value, context) }),
				(chars) => {
					sentChars += chars;
				},
			);
			const ctx = { cwd: agentCwd, exists: isFile, accounts };
			for (const pending of [...started.pending].sort((a, b) => a.run - b.run)) {
				if (sentChars >= CATCH_UP_CHARS) break;
				const run = pendingEntries[pending.run] ?? [];
				// Rule 15: a pending run's final answer is its last assistant entry with a text block that is not blank.
				const answer = run.findLast((entry) => entry.kind === "pi.assistant" && entry.texts.some((text) => text.trim().length > 0))?.id ?? null;
				const own = Object.fromEntries(Object.entries(pending.senders).map(([entry, who]) => [Number(entry), who]));
				ledger = await module.foldRun(ledger, { entries: run, answer, counts: true }, { ...ctx, senders: own }, send, pending.run);
			}
			for (const group of module.splitRuns(entries, { first: input.first, answer: input.answer })) {
				if (sentChars >= CATCH_UP_CHARS) break;
				ledger = await module.foldRun(ledger, group, { ...ctx, senders }, send);
			}
			// Rule 3: a sender stays unplaced while its message is queued, or placed in a run this fold did not reach.
			unplaced = [...waiting, ...[...placed].filter(([, entry]) => entry > ledger.processedThrough).map(([record]) => record)];
		} catch (error) {
			// Rule 15: reading the entries or building the senders failed. Nothing is folded and nothing recorded; the next
			// run end starts from the same processedThrough. A fold never fails the run.
			runtime.signal.throwIfAborted();
			log(`live ledger: the fold of conversation ${Number(conversationId)} did nothing this run end: ${message(error)}`);
			ledger = started;
			unplaced = started.unplacedSenders;
		}
		// A close or an abort ends this invocation; the reopened task folds again from the stored document and its memos.
		runtime.signal.throwIfAborted();
		const result = { ...(ledger as unknown as Record<string, JsonValue>), unplacedSenders: unplaced as unknown as JsonValue };
		const changed = JSON.stringify(result) !== JSON.stringify(started);
		// Step 7's facts are read before the commit that ends the task: the newest account as the agent received it, and
		// whose store this is.
		const newest = ledger.boundaries.findLast((boundary) => boundary.byLiveLedger);
		const lastAccount = newest === undefined ? null : entryText(await runtime.entry(newest.entry as EntryId, context));
		const agentId = (await runtime.snapshot(Binding, context))?.agentId ?? "";
		let ownerless = false;
		// Step 6: every field of the result except the note, which only rule 19 clears or completes.
		await runtime.commit(async (tx) => {
			if (changed) {
				const draft = (await tx.doc(doc, conversationId)) as Record<string, JsonValue>;
				const current = draft.note as unknown as Note | undefined;
				for (const [key, value] of Object.entries(result)) if (key !== "note") draft[key] = value;
				if (ledger.note !== undefined) {
					if (current?.callId === ledger.note.callId) draft.note = ledger.note as unknown as JsonValue;
				} else if (started.note !== undefined && current?.callId === started.note.callId) delete draft.note;
			}
			// A conversation a task owns is a sub-agent's: it keeps its own ledger and never writes the thread's file.
			ownerless = (await tx.conversation(conversationId))?.owner === undefined;
			return { status: "terminal", outcome: { status: "completed", result: null } };
		}, context);
		// Step 7: the file beside the store, for the conversation a thread shows (the root or a rewind's fork), written
		// whole: a temporary file, then a rename. It is a copy for Ryan's page and is never read back here.
		if (!ownerless) return;
		try {
			const file = join(storeDir, "live-ledger.json");
			const tmp = `${file}.tmp-${process.pid}`;
			writeFileSync(tmp, `${JSON.stringify(module.projection(ledger, { agentId, storeDir, conversationId: Number(conversationId), updatedAt: Date.now(), lastAccount }))}\n`);
			renameSync(tmp, file);
		} catch (error) {
			log(`live ledger: live-ledger.json was not written: ${message(error)}`);
		}
	});

	// ── 9.2: the cut ───────────────────────────────────────────────────────────
	const cutHook = hook(CompactionTask, {
		beforeCompact: async (compaction, api, context) => {
			try {
				const kept = await api.memo<string>(ACCOUNT_MEMO, context);
				if (kept !== undefined) return { summary: kept };
				const read: Reader = (query, limit, cursor) => api.entries(query, limit, cursor, context);
				const ledger = ledgerOf(await api.snapshot(doc, api.conversationId, context));
				const { after, pendingEntries } = await tail(read, ledger);
				const newest = (await api.entries({ order: "descending" }, 1, undefined, context)).items[0];
				// The last final answer: the newest assistant entry with a text block at or below processedThrough.
				let lastAnswer = "";
				for (let max = ledger.processedThrough; max > 0 && lastAnswer === ""; ) {
					const page = (await api.entries({ order: "descending", maxEntryId: max as EntryId }, 50, undefined, context)).items;
					if (page.length === 0) break;
					const found = page.find((entry) => entry.kind === "pi.assistant" && textBlocks(entry).some((text) => text.trim().length > 0));
					if (found !== undefined) lastAnswer = entryText(found);
					max = Number(page.at(-1)!.id) - 1;
				}
				const send = sender(memoWith({ get: (name) => api.memo<JsonValue>(name, context), put: (name, value) => api.memo<JsonValue>(name, value, context) }));
				const list = await module.pickReading(ledger, reading, lastAnswer, send);
				const text = module.renderAccount(ledger, {
					reason: compaction.reason,
					firstKept: Number(compaction.firstKept),
					last: Number(newest?.id ?? ledger.processedThrough),
					...(compaction.instructions === undefined || compaction.instructions.trim() === "" ? {} : { instructions: compaction.instructions }),
					after,
					pendingEntries,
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
		afterRun: (run) => ({ tasks: [runEndTask(task, { first: Number(run.first), answer: Number(run.answer), last: Number(run.last) })] }),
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
			const ledger = ledgerOf(await api.snapshot(doc, api.conversationId, context));
			const { after, pendingEntries } = await tail(read, ledger);
			const agent = await api.agent(context);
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
	const afterRewind: AfterRewind = async (harness, from, next, forkedAt, context) => {
		try {
			const stored = await harness.snapshot(doc, from.id, context);
			// The calling conversation never had a ledger (Live Ledger was not running for it): nothing to carry.
			if (stored === undefined) return;
			const ledger = ledgerOf(stored);
			const old: Reader = (query, limit, cursor) => from.entries(query, limit, cursor, context);
			// A pending run that reaches past the rewind point cannot be retried in the new conversation: its messages are
			// printed whole and its record leaves the new document.
			const removed = ledger.pending.filter((pending) => pending.to > forkedAt);
			ledger.pending = ledger.pending.filter((pending) => pending.to <= forkedAt);
			let packet: string | undefined;
			if (ledger.processedThrough > forkedAt) {
				const pendingEntries: Record<number, Lite[]> = {};
				for (const pending of ledger.pending) pendingEntries[pending.run] = (await readRange(old, pending.from, pending.to)).map(lite);
				const removedPending = [];
				for (const pending of removed) removedPending.push({ from: pending.from, to: pending.to, senders: pending.senders, entries: (await readRange(old, pending.from, pending.to)).map(lite) });
				// The old conversation's entries above both the rewind point and processedThrough, which no fold will ever read.
				const unreadFrom = Math.max(forkedAt, ledger.processedThrough) + 1;
				const unreadEntries = (await readRange(old, unreadFrom, undefined)).map(lite);
				const unread = unreadEntries.length === 0 ? null : { from: unreadFrom, to: unreadEntries.at(-1)!.id, entries: unreadEntries };
				// A rewind is not a checkpointed task, so it asks JEV nothing: the list holds named documents only.
				const list = await module.pickReading(ledger, reading, "", async () => ({ answers: {}, failure: "a rewind asks JEV nothing", stats: null }), true);
				packet = module.renderRewind(ledger, { forkedAt, pendingEntries, removedPending, unread, reading: list, cwd: (await from.agent(context)).cwd ?? options.cwd });
			}
			await next.commit(async (tx) => {
				// The fork was made from the conversation that owns the entry before the cut (rewind.ts), which is not always
				// the one the thread was in; the calling conversation's ledger is the one that goes on.
				const draft = (await tx.doc(doc, next.id)) as Record<string, JsonValue>;
				for (const key of Object.keys(draft)) if (!(key in ledger)) delete draft[key];
				for (const [key, value] of Object.entries(ledger as unknown as Record<string, JsonValue>)) draft[key] = value;
				if (packet !== undefined) {
					// A document write may come before an admission; a table write may not.
					await next.submit(tx, {
						type: "write",
						entry: { kind: "liveledger.packet", model: [{ role: "user", content: [{ type: "text", text: packet }], timestamp: Date.now() }], data: { reason: "rewind", forkedAt } },
					});
				}
			}, context);
		} catch (error) {
			log(`live ledger: the rewind stands without an account: ${message(error)}`);
		}
	};

	const extension = defineExtension({ name: EXTENSION_NAME, tools: [viewTool, noteTool], hooks: [generationHook, cutHook], tasks: [task] });
	return { extension, afterRewind, doc, task };
}

type FoldInput = { first: number; answer: number; last: number };
type FoldRuntime = TaskRuntime<FoldInput, { phase: "fold" }, null, object>;

/** `liveledger.fold`: one checkpoint phase that folds and commits; an abort ends it as aborted (as Pi Durable's example 32). */
function foldTask(fold: (input: FoldInput, runtime: FoldRuntime, context: Context) => Promise<void>) {
	return defineTask<FoldInput, { phase: "fold" }, null>({
		name: "liveledger.fold",
		version: 1,
		initial: () => ({ phase: "fold" }),
		phases: { fold: (running, runtime, context) => fold(running.input, runtime, context) },
		abort: async (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }) as const, context),
	});
}
