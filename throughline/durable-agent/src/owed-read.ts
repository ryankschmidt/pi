// What each thread owes now, read from the stores at the moment of asking (Dec 6, 2026): one process opens each store's
// SQLite file read-only (store-read.ts, `openStoreReadOnly`), reads every conversation's `throughline.work` document
// (work.ts) through Pi Durable's exported storage calls, and prints its open and blocked deliverables as JSON lines or
// text. No copy of the stores, no schedule, no other process: the record an agent writes with work_create is the record
// read. Ryan, Dec 6, 2026, on a database copy that was current only when an agent ran a script: "It should happen
// automatically."
//
// Which conversation a thread shows now decides what it owes now: a fork takes its open deliverables with it
// (`fork: "asOf"`), and the branch a rewind left behind keeps its copies open for ever. The store records it in two ways:
// - the store's own thread: the `throughline.shown-conversation` record (shown-conversation.ts), written by every
//   admitted input and every rewind;
// - another thread whose conversations live in this store (threads.ts): only each fork's creation is recorded, and
//   ThroughLine holds which one that thread shows. So its newest conversation is shown once an input was admitted into
//   it (ThroughLine went there); a newer fork nothing was sent into yet cannot be told apart from one ThroughLine never
//   took, and it and the last conversation that did take an input are printed with `shown: null`.
// A conversation a task started (a subagent's) is shown by no thread.

import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, ConversationRecord, DocumentRecord, JsonObject } from "@earendil-works/pi-durable";
import type { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { Binding } from "./binding.ts";
import { ReadRefused } from "./owner-read.ts";
import { readShown } from "./shown-conversation.ts";
import { openStoreReadOnly } from "./store-read.ts";
import { ConversationThreads } from "./threads.ts";
import { type WorkBlocker, WorkDoc, type WorkItem, type WorkOrigin, type WorkState } from "./work.ts";

/** One open or blocked deliverable. `thread` is the store's name for the thread, without its `pi-`. */
export type OwedRow = {
	thread: string;
	/** The store folder's name. */
	store: string;
	conversation: number;
	id: string;
	parent: string | null;
	status: "open" | "blocked";
	title: string;
	owed: string;
	progress: string;
	blocker: WorkBlocker | null;
	from_entry: number | null;
	/** Whether `conversation` is the one its thread shows now; null when the store cannot tell (see the top of this file). */
	shown: boolean | null;
	/** As stored: set on an item the program recorded when a message arrived; `adoptedBy` null until work_create takes it over. */
	origin: WorkOrigin | null;
	/**
	 * For an item the program recorded when a message arrived: whether the agent has worked it out, by any of the three
	 * ways work.ts counts (work_create took it over, work_update changed it, or it was given steps). Null for an item the
	 * agent created itself. An agent that gives a recorded message its real title with work_update has worked it out and
	 * `origin.adoptedBy` stays null, so `adoptedBy` alone would list answered messages as untouched.
	 */
	worked_out: boolean | null;
};

/** What a read is asked for: a folder of stores or one store folder, and which rows to print. */
export type OwedRequest = {
	path: string;
	/** Only rows whose thread starts with this. For one store, name its folder as `path`. */
	thread?: string;
	/** Also the conversations no thread shows now: branches a rewind left behind, and conversations a task started. */
	allConversations?: boolean;
};

/** A thread whose shown conversation the store could not tell, with the conversations printed as `shown: null`. */
export type NotTold = { store: string; thread: string; conversations: number[] };
/** What a read printed, and every store it could not read. `ok` is false when any store was not read. */
export type OwedSummary = { ok: boolean; path: string; stores: number; unread: { store: string; code: string; message: string }[]; conversations: number; rows: number; shown_not_told: NotTold[] };

/** The store folders `path` names: itself when it holds a store, otherwise each folder inside it that does. */
export function storeFolders(path: string): string[] {
	if (existsSync(join(path, "store.sqlite"))) return [path];
	const inside = existsSync(path) && statSync(path).isDirectory() ? readdirSync(path).sort().map((name) => join(path, name)).filter((folder) => existsSync(join(folder, "store.sqlite"))) : [];
	if (inside.length === 0) throw new ReadRefused("NO_STORE", `no store.sqlite in ${path} or in a folder inside it`);
	return inside;
}

/** The current value of the newest document of `kind` in `scope`. Matched on the record, as shown-conversation.ts does: schema 2 keeps the indexed kind JSON-encoded. */
async function currentValue(storage: SqliteStorage, scope: DocumentRecord["scope"], kind: string): Promise<JsonObject | undefined> {
	let record: DocumentRecord | undefined;
	let cursor: Parameters<SqliteStorage["scanDocuments"]>[2];
	do {
		const page = await storage.scanDocuments({ scope, at: "current" }, 500, cursor, BACKGROUND_CONTEXT);
		for (const item of page.items) if (item.kind === kind && item.key === undefined && (record === undefined || item.createdAt > record.createdAt)) record = item;
		cursor = page.next;
	} while (cursor !== undefined);
	return record === undefined ? undefined : (await storage.document(record.id, "current", BACKGROUND_CONTEXT))?.value;
}

/** Open and blocked items, each followed by its steps, in the order the document holds them. */
function owedItems(state: WorkState | undefined): WorkItem[] {
	const owed = Object.values(state?.items ?? {}).filter((item) => item.status === "open" || item.status === "blocked");
	const ids = new Set(owed.map((item) => item.id));
	const under = (id: string): WorkItem[] => owed.filter((item) => item.parent === id).flatMap((step) => [step, ...under(step.id)]);
	return owed.filter((item) => item.parent === null || !ids.has(item.parent)).flatMap((root) => [root, ...under(root.id)]);
}

/** Every open or blocked deliverable of one store, in every conversation, each with whether its thread shows that conversation now. */
export async function readStoreOwed(folder: string): Promise<OwedRow[]> {
	const { storage } = await openStoreReadOnly(join(folder, "store.sqlite"));
	try {
		const store = basename(resolve(folder));
		const conversations: ConversationRecord[] = [];
		let cursor: Parameters<SqliteStorage["scanConversations"]>[2];
		do {
			const page = await storage.scanConversations({ order: "ascending" }, 500, cursor, BACKGROUND_CONTEXT);
			conversations.push(...page.items);
			cursor = page.next;
		} while (cursor !== undefined);
		const bound = (await currentValue(storage, { kind: "session" }, Binding.definition.kind))?.agentId;
		const own = typeof bound === "string" && bound.length > 0 ? bound : store;
		const others = ((await currentValue(storage, { kind: "session" }, ConversationThreads.definition.kind))?.threads ?? {}) as Record<string, string>;
		const recorded = await readShown(storage);
		const byId = new Map(conversations.map((conversation) => [Number(conversation.id), conversation]));
		/** The agent whose thread a conversation belongs to; a subagent's conversation belongs to the thread that started it. */
		const agentOf = (conversation: ConversationRecord): string => {
			let at = conversation;
			while (at.owner !== undefined && byId.has(Number(at.owner.conversationId))) at = byId.get(Number(at.owner.conversationId))!;
			return others[String(at.id)] ?? own;
		};
		const hasInput = async (id: number) => (await storage.scanSubmissions({ conversationId: id as ConversationId }, 1, undefined, BACKGROUND_CONTEXT)).items.length > 0;

		const shown = new Map<number, boolean | null>();
		const threads = new Map<string, number[]>();
		for (const conversation of conversations) {
			if (conversation.owner !== undefined) shown.set(Number(conversation.id), false);
			else threads.set(agentOf(conversation), [...(threads.get(agentOf(conversation)) ?? []), Number(conversation.id)]);
		}
		for (const [agent, ids] of threads) {
			// What the store records this thread as showing: its own thread's conversation, or a forked thread's (shown-conversation.ts).
			const said = agent === own ? recorded.conversationId : recorded.threads[agent];
			if (said !== null && said !== undefined && ids.includes(said)) {
				for (const id of ids) shown.set(id, id === said);
				continue;
			}
			// No record of which one is shown: from the newest back to the last one an input was admitted into.
			const candidates: number[] = [];
			for (const id of [...ids].reverse()) {
				candidates.push(id);
				if (await hasInput(id)) break;
			}
			for (const id of ids) shown.set(id, !candidates.includes(id) ? false : candidates.length === 1 ? true : null);
		}

		const rows: OwedRow[] = [];
		for (const conversation of conversations) {
			const id = Number(conversation.id);
			const state = (await currentValue(storage, { kind: "conversation", conversationId: conversation.id }, WorkDoc.definition.kind)) as WorkState | undefined;
			for (const item of owedItems(state)) {
				rows.push({
					thread: agentOf(conversation).replace(/^pi-/, ""), store, conversation: id, id: item.id, parent: item.parent, status: item.status as "open" | "blocked",
					title: item.title, owed: item.deliverable, progress: item.progress, blocker: item.blocker, from_entry: item.source?.entryId ?? null,
					shown: shown.get(id) ?? null, origin: item.origin ?? null,
					worked_out: item.origin === undefined ? null : item.origin.adoptedBy !== null || item.revision > 1 || Object.values(state?.items ?? {}).some((step) => step.parent === item.id),
				});
			}
		}
		return rows;
	} finally {
		await storage.close(BACKGROUND_CONTEXT);
	}
}

/**
 * Read every store `request.path` names, one after another in this process, handing each store's rows to `write`.
 * A store that cannot be read is named in the summary and the others are still read.
 */
export async function readOwed(request: OwedRequest, write: (rows: OwedRow[]) => void | Promise<void>): Promise<OwedSummary> {
	const folders = storeFolders(request.path);
	const summary: OwedSummary = { ok: true, path: request.path, stores: folders.length, unread: [], conversations: 0, rows: 0, shown_not_told: [] };
	for (const folder of folders) {
		let rows: OwedRow[];
		try {
			rows = await readStoreOwed(folder);
		} catch (error) {
			summary.ok = false;
			summary.unread.push({ store: basename(folder), code: error instanceof ReadRefused ? error.code : "READ_FAILED", message: error instanceof Error ? error.message : String(error) });
			continue;
		}
		const wanted = rows.filter((row) => (request.allConversations === true || row.shown !== false) && (request.thread === undefined || row.thread.startsWith(request.thread)));
		if (wanted.length === 0) continue;
		for (const thread of new Set(wanted.filter((row) => row.shown === null).map((row) => row.thread))) {
			summary.shown_not_told.push({ store: wanted[0]!.store, thread, conversations: [...new Set(wanted.filter((row) => row.shown === null && row.thread === thread).map((row) => row.conversation))] });
		}
		summary.conversations += new Set(wanted.map((row) => row.conversation)).size;
		summary.rows += wanted.length;
		await write(wanted);
	}
	return summary;
}

/** One store's rows as text: a heading per thread and conversation, steps under their deliverable, what a blocked one waits on. */
export function owedText(rows: readonly OwedRow[]): string {
	const lines: string[] = [];
	let last = "";
	for (const row of rows) {
		const head = `${row.thread} · conversation ${row.conversation}${row.shown === true ? "" : row.shown === null ? " · the store cannot tell whether its thread shows this conversation now" : " · not the conversation its thread shows now"}`;
		if (head !== last) lines.push("", head);
		last = head;
		const unadopted = row.worked_out === false ? ", not yet worked out by the agent" : "";
		lines.push(`  ${row.parent === null ? "" : "  "}${row.id} [${row.status}${unadopted}] ${row.title}`);
		if (row.blocker !== null) lines.push(`  ${row.parent === null ? "" : "  "}    waits on ${row.blocker.who}: ${row.blocker.owes} (${row.blocker.blockedBy})`);
	}
	return lines.join("\n");
}

/**
 * `main.mjs --read-owed <folder of stores, or one store> [--thread <start of a thread's name>] [--all-conversations]
 * [--text]`: rows on stdout (JSON lines, or text with `--text`), then one JSON line on stderr saying what was read.
 * Exit 0 when every store was read, 1 when a store (or the path) could not be read, 2 when the arguments are wrong.
 */
export async function owedReadCommand(values: { "read-owed": string; thread?: string; text?: boolean; "all-conversations"?: boolean }): Promise<number> {
	// Each write is awaited: main.ts exits with this command's answer, and an exit drops what a pipe has not yet taken.
	const say = (stream: NodeJS.WritableStream, text: string) => new Promise<void>((done) => { stream.write(text, () => done()); });
	try {
		if (values["read-owed"].length === 0) throw new ReadRefused("USAGE", "--read-owed takes a folder of stores, or one store folder");
		const request: OwedRequest = { path: resolve(values["read-owed"]), allConversations: values["all-conversations"] === true };
		if (values.thread !== undefined) request.thread = values.thread;
		const summary = await readOwed(request, (rows) => say(process.stdout, values.text === true ? `${owedText(rows)}\n` : rows.map((row) => `${JSON.stringify(row)}\n`).join("")));
		if (values.text === true) {
			const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
			const unread = summary.unread.map((store) => `NOT READ ${store.store}: ${store.code} ${store.message}\n`).join("");
			await say(process.stdout, `\n${count(summary.rows, "deliverable")} open or blocked in ${count(summary.conversations, "conversation")}; ${summary.stores - summary.unread.length} of ${count(summary.stores, "store")} read.\n${unread}`);
		}
		await say(process.stderr, `${JSON.stringify(summary)}\n`);
		return summary.ok ? 0 : 1;
	} catch (error) {
		const code = error instanceof ReadRefused ? error.code : "READ_FAILED";
		await say(process.stderr, `${JSON.stringify({ ok: false, code, message: error instanceof Error ? error.message : String(error) })}\n`);
		return code === "USAGE" ? 2 : 1;
	}
}
