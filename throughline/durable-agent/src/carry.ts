// Carries a stock Pi session file into a Durable conversation, entry for entry, so a thread moved onto Durable keeps
// its whole history. User, assistant and tool-result messages become Durable's own entries with the original messages
// (images included, whole); a context edit becomes a Durable context edit; system prompt snapshots, model and thinking
// changes, session records and custom records stay as data-only entries, so the model context matches what the stock
// agent sent while Durable still renders its own system prompt. Re-carrying the same file appends only the entries
// after the last one carried, so a thread can move back and forth without losing or repeating anything.
// A second source is another Durable store: a thread forked at any prior turn gets its own store holding exactly the
// source's entries through that turn (carryDurable), read from the source store without stopping its program.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Context, Draft } from "@earendil-works/chord";
import { apply, type Op } from "@earendil-works/chord/delta";
import {
	AgentDoc,
	type ContextEdit,
	type Conversation,
	type ConversationId,
	type ConversationRecord,
	defineDoc,
	defineDocFamily,
	type DocumentRecord,
	type EntryDraft,
	type EntryId,
	type EntryRecord,
	type Harness,
	type JsonObject,
	type RewindableConversationSemantics,
	type Tx,
} from "@earendil-works/pi-durable";
import { checkForkedTurn, notAsked, type TurnCheck, type TurnJudge } from "./turn-check.ts";

/** What has been carried into this store, kept in the store itself. */
export const CarriedDoc = defineDoc<CarriedState>({
	kind: "throughline.carried-from",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({ path: null, lastSourceId: null, ids: {} }),
});

export type CarriedState = {
	path: string | null;
	/** Id of the last stock entry carried; a re-carry starts after it. */
	lastSourceId: string | null;
	/** Stock entry id to Durable entry id, for context edits that target earlier entries. */
	ids: Record<string, number>;
};

export type CarrySummary = {
	path: string;
	sha256: string;
	size: number;
	at: string;
	/** Entries carried this time, by the kind they became. */
	carried: Record<string, number>;
	/** Stock entries skipped because an earlier carry already took them. */
	alreadyCarried: number;
};

type StockEntry = { type?: string; id?: string; message?: Record<string, unknown>; [key: string]: unknown };

/** Carry `path` into `conversation` in one commit, and write `carried-from.json` beside the store. */
export async function carrySession(
	harness: Harness,
	conversation: Conversation,
	path: string,
	storeDir: string,
	context: Context,
): Promise<CarrySummary> {
	const bytes = readFileSync(path);
	const entries = bytes
		.toString("utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as StockEntry);
	const carried: Record<string, number> = {};
	let alreadyCarried = 0;
	await harness.commit(async (tx) => {
		const state = await tx.doc(CarriedDoc);
		let start = 0;
		if (state.path === path && state.lastSourceId !== null) {
			const index = entries.findIndex((entry) => entry.id === state.lastSourceId);
			start = index < 0 ? 0 : index + 1;
			alreadyCarried = start;
		}
		for (const entry of entries.slice(start)) {
			const draft = toDraft(entry, state.ids);
			const record = await tx.appendEntry(conversation.id, draft);
			carried[draft.kind] = (carried[draft.kind] ?? 0) + 1;
			if (typeof entry.id === "string") {
				state.ids[entry.id] = Number(record.id);
				state.lastSourceId = entry.id;
			}
		}
		state.path = path;
	}, context);
	const summary: CarrySummary = {
		path,
		sha256: createHash("sha256").update(bytes).digest("hex"),
		size: bytes.length,
		at: new Date().toISOString(),
		carried,
		alreadyCarried,
	};
	writeFileSync(join(storeDir, "carried-from.json"), `${JSON.stringify(summary, null, 2)}\n`);
	return summary;
}

/** What a fork from another Durable store took, kept in the new store so a restart never carries it twice. */
export const CarriedDurableDoc = defineDoc<CarriedDurableState>({
	kind: "throughline.carried-from-durable",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({ source: null, upto: null, count: 0, last: null, verdict: null, reason: null }),
});

export type CarriedDurableState = {
	source: string | null;
	upto: number | null;
	count: number;
	/** This store's id for the last carried entry: the carried entries are the `count` entries ending here. */
	last: number | null;
	/** The latest turn check's verdict; null until one finishes. Only `match` lets the fork be served. */
	verdict: TurnCheck["verdict"] | null;
	reason: string | null;
};

export type DurableCarrySummary = {
	/** Source store folder (holding store.sqlite). */
	source: string;
	/** Inclusive source entry id the fork was taken at. */
	upto: number;
	/** Source conversation that holds `upto`; its fork ancestry is included. Null when already carried (source not read). */
	sourceConversationId: number | null;
	at: string;
	/** Entries carried this time, by kind. */
	carried: Record<string, number>;
	/** Source entries visible at `upto`; equals the number carried on the first run. */
	sourceEntries: number;
	/** True when an earlier run of this store already carried this fork. */
	alreadyCarried: boolean;
	/** Code check of every carried entry against the source's at `upto`: stored, or run again until it is a match. */
	turnCheck: TurnCheck;
	/** What became of each conversation document of the source; empty when an earlier run already carried this fork. */
	documents: DocumentCarry[];
};

/** How one conversation document of the source reached the fork. */
export type DocumentCarry = {
	kind: string;
	key?: string;
	/**
	 * `as-of-upto` (fork policy `asOf`) and `current` (policy `current`) were copied; `initial` starts fresh, as in
	 * Durable's own fork; `lost` could not be read from the source and is not in the fork.
	 */
	result: "as-of-upto" | "current" | "initial" | "lost";
	note?: string;
};

/**
 * Fork another Durable store at entry `upto` into `conversation`: every entry visible at `upto` (fork ancestry included)
 * is appended in order with its messages, images, data, context edits and head, ids remapped to the new store. The
 * source store is opened read-only, so its own program may keep running. Writes `carried-from.json` beside the store.
 */
export async function carryDurable(
	harness: Harness,
	conversation: Conversation,
	source: string,
	upto: number,
	storeDir: string,
	judge: TurnJudge,
	context: Context,
): Promise<DurableCarrySummary> {
	// A restart must not need the source: once forked, the source store may be deleted, moved or archived.
	const done = await harness.snapshot(CarriedDurableDoc, context);
	if (done !== undefined && done.source !== null) {
		if (done.source !== source || done.upto !== upto) {
			throw new Error(`CARRY_SOURCE_CHANGED: this store was forked from ${done.source} at ${done.upto}`);
		}
		const at = new Date().toISOString();
		// A stored match needs no source; anything else is checked again, and refuses by name if the source is gone.
		const turnCheck = await checkCarriedFork(harness, conversation, judge, context);
		return {
			source,
			upto,
			sourceConversationId: null,
			at,
			carried: {},
			sourceEntries: done.count,
			alreadyCarried: true,
			turnCheck,
			documents: [],
		};
	}
	const history = readDurableHistory(source, upto);
	const carried: Record<string, number> = {};
	let alreadyCarried = false;
	let last: EntryRecord | undefined;
	let documents: DocumentCarry[] = [];
	await harness.commit(async (tx) => {
		const state = await tx.doc(CarriedDurableDoc);
		if (state.source !== null) {
			if (state.source !== source || state.upto !== upto) {
				throw new Error(`CARRY_SOURCE_CHANGED: this store was forked from ${state.source} at ${state.upto}`);
			}
			alreadyCarried = true;
			return;
		}
		const ids = new Map<number, EntryId>();
		for (const entry of history.entries) {
			last = await tx.appendEntry(conversation.id, remap(entry, ids));
			ids.set(Number(entry.id), last.id);
			carried[entry.kind] = (carried[entry.kind] ?? 0) + 1;
		}
		documents = await carryDocuments(tx, conversation.id, source, upto);
		state.source = source;
		state.upto = upto;
		state.count = history.entries.length;
		state.last = last === undefined ? null : Number(last.id);
	}, context);
	const turnCheck = await checkCarriedFork(harness, conversation, judge, context, alreadyCarried ? undefined : history.entries);
	const summary: DurableCarrySummary = {
		source,
		upto,
		sourceConversationId: history.conversationId,
		at: new Date().toISOString(),
		carried,
		sourceEntries: history.entries.length,
		alreadyCarried,
		turnCheck,
		documents,
	};
	if (!alreadyCarried) writeFileSync(join(storeDir, "carried-from.json"), `${JSON.stringify(summary, null, 2)}\n`);
	return summary;
}

/**
 * The fork's turn check: the stored verdict when it is `match`, otherwise the check run again and its verdict stored.
 * A store whose check failed, never finished or could not run is checked on every start until it passes.
 * `sourceEntries` saves a second read of the source right after a carry.
 */
export async function checkCarriedFork(
	harness: Harness,
	conversation: Conversation,
	judge: TurnJudge,
	context: Context,
	sourceEntries?: readonly EntryRecord[],
): Promise<TurnCheck> {
	const state = await harness.snapshot(CarriedDurableDoc, context);
	const requestId = `fork-${Number(conversation.id)}-${state?.upto ?? "none"}-${Date.now()}`;
	// Stores carried before verdicts were stored have no `verdict` field; they are checked like any unfinished check.
	if (state?.verdict === "match") return notAsked("match", null, state.count, requestId);
	const check = await runForkCheck(state, conversation, judge, requestId, context, sourceEntries);
	await harness.commit(async (tx) => {
		const stored = await tx.doc(CarriedDurableDoc);
		stored.verdict = check.verdict;
		stored.reason = check.reason;
	}, context);
	return check;
}

/** Reads the carried entries and the source's entries at `upto` and compares them; `unchecked` when either cannot be read. */
async function runForkCheck(
	state: Readonly<CarriedDurableState> | undefined,
	conversation: Conversation,
	judge: TurnJudge,
	requestId: string,
	context: Context,
	sourceEntries?: readonly EntryRecord[],
): Promise<TurnCheck> {
	if (state?.source == null || state.upto == null) return notAsked("unchecked", "this store holds no fork", 0, requestId);
	if (state.last == null) {
		return notAsked("unchecked", "this store does not record which of its entries were carried; fork again", 0, requestId);
	}
	let source: readonly EntryRecord[];
	try {
		source = sourceEntries ?? readDurableHistory(state.source, state.upto).entries;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return notAsked("unchecked", `the source store ${state.source} cannot be read: ${message}`, 0, requestId);
	}
	const page = await conversation.entries({ order: "descending", maxEntryId: state.last as EntryId }, state.count, undefined, context);
	return checkForkedTurn([...(page.items as EntryRecord[])].reverse(), source, judge, requestId);
}

/** Every entry visible at `upto` in the store at `source`, oldest first, read through a read-only connection. */
export function readDurableHistory(source: string, upto: number): { conversationId: number; entries: EntryRecord[] } {
	const db = new DatabaseSync(join(source, "store.sqlite"), { readOnly: true });
	try {
		const row = db.prepare("SELECT conversation_id FROM entries WHERE id = ?").get(upto) as { conversation_id: number } | undefined;
		if (row === undefined) throw new Error(`CARRY_ENTRY_NOT_FOUND: no entry ${upto} in ${source}`);
		const entries: EntryRecord[] = [];
		const byConversation = db.prepare("SELECT record FROM entries WHERE conversation_id = ? AND id <= ? ORDER BY id");
		const conversationRecord = db.prepare("SELECT record FROM conversations WHERE id = ?");
		// A fork inherits its parent's history through `parent.at`; walk up until the root. The bound only ever shrinks, as
		// in Durable's own readEntry: a fork taken at an entry that lives in a grandparent must not see the parent's later
		// entries (the turns a second rewind took away).
		let conversationId: number | undefined = row.conversation_id;
		let bound = upto;
		while (conversationId !== undefined) {
			for (const item of byConversation.all(conversationId, bound) as { record: string }[]) {
				entries.push(JSON.parse(item.record) as EntryRecord);
			}
			const found = conversationRecord.get(conversationId) as { record: string } | undefined;
			const parent = found === undefined ? undefined : (JSON.parse(found.record) as ConversationRecord).parent;
			conversationId = parent === undefined ? undefined : Number(parent.conversationId);
			bound = parent === undefined ? bound : Math.min(bound, Number(parent.at));
		}
		entries.sort((a, b) => Number(a.id) - Number(b.id));
		return { conversationId: row.conversation_id, entries };
	} finally {
		db.close();
	}
}

/** A source entry as a draft for the new store, its edit targets and head moved to the new ids. */
function remap(entry: EntryRecord, ids: ReadonlyMap<number, EntryId>): EntryDraft {
	const target = (id: EntryId): EntryId => {
		const mapped = ids.get(Number(id));
		// Durable only lets an edit or head name an earlier visible entry, and every one of those was carried first.
		if (mapped === undefined) throw new Error(`CARRY_TARGET_MISSING: entry ${entry.id} names ${id}, which was not carried`);
		return mapped;
	};
	return {
		kind: entry.kind,
		...(entry.model === undefined ? {} : { model: entry.model }),
		...(entry.data === undefined ? {} : { data: entry.data }),
		...(entry.edits === undefined ? {} : { edits: entry.edits.map((edit) => ({ ...edit, target: target(edit.target) })) }),
		...(entry.head === undefined ? {} : { head: entry.head === entry.id ? "self" : target(entry.head) }),
	};
}

/**
 * Copy the conversation documents of the conversation holding `upto` into `conversationId` by the rule of Durable's own
 * fork (packages/durable/src/session/forks.ts prepareForkDocumentCopies): fork policy `asOf` as of the commit that wrote
 * `upto`, `current` as the source holds it now, `initial` not at all. pi.agent keeps this program's own `cwd`, the
 * directory it was launched for; everything else in it (model, thinking level, instructions, tools) is the source's.
 */
async function carryDocuments(tx: Tx, conversationId: ConversationId, source: string, upto: number): Promise<DocumentCarry[]> {
	const carries: DocumentCarry[] = [];
	for (const found of readDurableDocuments(source, upto)) {
		const named = { kind: found.record.kind, ...(found.record.key === undefined ? {} : { key: found.record.key }) };
		if (found.state === "initial") {
			carries.push({ ...named, result: "initial", note: "fork policy initial: starts fresh, as in Durable's own fork" });
			continue;
		}
		if (found.state === "lost") {
			carries.push({ ...named, result: "lost", note: found.reason });
			continue;
		}
		const draft = await openCopy(tx, conversationId, found.record, found.version);
		const kept = found.record.kind === AgentDoc.definition.kind && draft.cwd !== undefined ? "cwd" : undefined;
		for (const field of Object.keys(draft)) if (field !== kept && !(field in found.value)) delete draft[field];
		for (const [field, value] of Object.entries(found.value)) if (field !== kept) draft[field] = value;
		carries.push({
			...named,
			result: found.record.fork === "asOf" ? "as-of-upto" : "current",
			...(kept === undefined ? {} : { note: "cwd kept from this program's launch" }),
		});
	}
	return carries;
}

/** A conversation document of the source, read for one fork. */
type SourceDocument =
	| { state: "copy"; record: ConversationDocument; version: number; value: JsonObject }
	| { state: "initial"; record: ConversationDocument }
	| { state: "lost"; record: ConversationDocument; reason: string };

type ConversationDocument = Extract<DocumentRecord, { readonly history: string }>;

/** The conversation documents of the conversation holding `upto` in the store at `source`, by fork policy. */
function readDurableDocuments(source: string, upto: number): SourceDocument[] {
	const db = new DatabaseSync(join(source, "store.sqlite"), { readOnly: true });
	// One read transaction: the source program may commit meanwhile, and a commit can replace a document's base.
	db.exec("BEGIN");
	try {
		const entry = db.prepare("SELECT conversation_id, commit_seq FROM entries WHERE id = ?").get(upto) as
			| { conversation_id: number; commit_seq: number }
			| undefined;
		if (entry === undefined) throw new Error(`CARRY_ENTRY_NOT_FOUND: no entry ${upto} in ${source}`);
		const at = entry.commit_seq;
		const rows = db
			.prepare(
				`SELECT record FROM documents WHERE scope_kind = 'conversation' AND owner_id = ?
					AND (retired_at IS NULL OR (created_at <= ? AND retired_at > ?)) ORDER BY id`,
			)
			.all(entry.conversation_id, at, at) as { record: string }[];
		const found: SourceDocument[] = [];
		const initial = new Set<string>();
		for (const row of rows) {
			const record = JSON.parse(row.record) as ConversationDocument;
			const aliveAtUpto = record.createdAt <= at && (record.retiredAt === undefined || record.retiredAt > at);
			if (record.fork === "initial") {
				const address = JSON.stringify([record.kind, record.key ?? null]);
				if (!initial.has(address)) found.push({ state: "initial", record });
				initial.add(address);
			} else if (record.fork === "asOf" ? aliveAtUpto : record.retiredAt === undefined) {
				try {
					found.push({ state: "copy", record, ...materialize(db, record, record.fork === "asOf" ? at : Number.MAX_SAFE_INTEGER) });
				} catch (error) {
					found.push({ state: "lost", record, reason: String(error instanceof Error ? error.message : error) });
				}
			}
		}
		return found;
	} finally {
		db.exec("COMMIT");
		db.close();
	}
}

/** The value of one source document at commit `at`: its newest base at or before `at` and the deltas after it. */
function materialize(db: DatabaseSync, record: ConversationDocument, at: number): { version: number; value: JsonObject } {
	const base = db
		.prepare(
			"SELECT seq, version, content FROM document_revisions WHERE document_id = ? AND kind = 'base' AND seq <= ? ORDER BY seq DESC LIMIT 1",
		)
		.get(record.id, at) as { seq: number; version: number; content: string } | undefined;
	if (base === undefined) throw new Error(`document ${record.id} (${record.kind}) has no stored base at ${at}`);
	let value = JSON.parse(base.content) as JsonObject;
	const deltas = db
		.prepare("SELECT kind, version, content FROM document_revisions WHERE document_id = ? AND seq > ? AND seq <= ? ORDER BY seq")
		.all(record.id, base.seq, at) as { kind: string; version: number; content: string }[];
	for (const delta of deltas) {
		if (delta.kind !== "delta" || delta.version !== base.version) {
			throw new Error(`document ${record.id} (${record.kind}) crosses a stored version boundary without a base`);
		}
		value = apply(value, JSON.parse(delta.content) as Op[]);
	}
	return { version: base.version, value };
}

/** The fork's draft of a copied document, under a definition-free token with the stored kind, key and semantics. */
function openCopy(tx: Tx, conversationId: ConversationId, record: ConversationDocument, version: number): Promise<Draft<JsonObject>> {
	const common = { kind: record.kind, version, checkpointWhen: () => true };
	// The stored record carries a valid history and fork pair; the overloads pick by literal type, which a stored value
	// cannot give. The definition holds the stored values, so Durable's own scope check compares the real pair.
	const semantics = { scope: "conversation", history: record.history, fork: record.fork } as RewindableConversationSemantics;
	if (record.key === undefined) return tx.doc(defineDoc<JsonObject>({ ...common, ...semantics, initial: () => ({}) }), conversationId);
	const family = defineDocFamily<JsonObject, null>({ ...common, ...semantics, family: true, initial: () => ({}) });
	return tx.doc(family, conversationId, record.key, null);
}

const MESSAGE_KINDS: Record<string, string> = { user: "pi.user", assistant: "pi.assistant", toolResult: "pi.tool-result" };

/** One stock session entry as the Durable entry that keeps it. */
export function toDraft(entry: StockEntry, ids: Readonly<Record<string, number>>): EntryDraft {
	if (entry.type === "message" && entry.message !== undefined) {
		const kind = MESSAGE_KINDS[String(entry.message.role)];
		if (kind === "pi.tool-result") return { kind, model: [entry.message as never], data: { diagnostics: [] } };
		if (kind !== undefined) return { kind, model: [entry.message as never] };
	}
	if (entry.type === "custom_message" && typeof entry.content !== "undefined") {
		return {
			kind: "throughline.carried-custom-message",
			model: [{ role: "user", content: entry.content, timestamp: Date.parse(String(entry.timestamp)) || 0 } as never],
			data: { customType: String(entry.customType ?? "") },
		};
	}
	if (entry.type === "context_edit" && typeof entry.targetId === "string" && ids[entry.targetId] !== undefined) {
		const target = ids[entry.targetId] as EntryId;
		const edit: ContextEdit =
			entry.replacement === null || entry.replacement === undefined
				? { target, action: "omit" }
				: { target, action: "replace", messages: [entry.replacement as never] };
		return { kind: "throughline.carried-context-edit", data: entry as never, edits: [edit] };
	}
	// Records that never reached the model as messages (and system prompt snapshots, which Durable renders itself).
	return { kind: "throughline.carried-record", data: entry as never };
}
