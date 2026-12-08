// The one read of a Pi thread's store (Nov 23, 2026): one process opens the store's SQLite file read-only through Pi
// Durable's exported storage, reads the named conversation's lineage up to the entry it fixed at the start, writes it
// as JSON lines, closes and exits. The same read whether or not an agent program has the store open: no owner check, no
// owner.lock, no socket, no Harness, no copy. Interface: Interface-Store-Read.md in the Pi Durable commands program.
//
// Read-only is real: the database is opened with SQLite's read-only flag, and the storage's schema step is replaced by
// a checked read-schema step. Schema 2 and 3 keep the same conversation/entry and document revision records; only indexed
// strings changed. The shown-document lookup avoids that index. Unknown versions refuse; no read migrates a store.
// A read-only connection does not checkpoint the owner's write-ahead log on close.
// A store no program has open is left with SQLite's two sidecar files (`store.sqlite-shm`, `store.sqlite-wal`), which
// hold no data; the next program to open the store removes them.

import { createWriteStream, existsSync, renameSync, rmSync, statSync, type WriteStream } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, ConversationRecord } from "@earendil-works/pi-durable";
import { CURRENT_SQLITE_SCHEMA_VERSION, SqliteStorage, type SqliteStorageOptions } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type EntryScan, lastEntryOf, pageOf, READ_LIMITS, ReadRefused } from "./owner-read.ts";
import { readShown } from "./shown-conversation.ts";

/**
 * What a store read is asked for: the store, the conversation (when absent, the one the store records as shown, else the
 * root), and where to resume.
 */
export type StoreReadRequest = {
	/** The store folder, its `store.sqlite`, or the link form `<folder>/store.sqlite#<conversation id>`. */
	store: string;
	conversationId?: number;
	/** Entries after this id; 0 reads from the start. */
	after?: number;
	/** The end a previous read fixed; with it the read resumes the same transcript. */
	lastEntryId?: number;
};

/** One conversation of the store: its id, and the conversation and entry it was forked from (none for a root). */
export type StoreConversation = { id: number; parent: number | null; forkAt: number | null };

/** The first line of a store read. */
export type StoreReadHeader = {
	kind: "store-read";
	store: string;
	conversationId: number;
	/** The conversation the store records its own thread as showing (shown-conversation.ts); null when never recorded. */
	namedConversationId: number | null;
	/** The conversation the store records each thread forked into it as showing, by thread name; a thread with no record yet is absent. */
	shownByThread: Record<string, number>;
	lastEntryId: number;
	after: number;
	schemaVersion: number;
	conversations: StoreConversation[];
};

/** What a read wrote, as the reader reports it on exit. */
export type StoreReadSummary = { pages: number; entries: number; bytes: number; more: boolean; lastEntryId: number; lastWrittenId: number };

/** The limits of one read: a page as the socket's (64 MiB), and the whole read at 1 GiB, after which `more` is true. */
export const STORE_READ_LIMITS = { pageEntries: READ_LIMITS.pageEntries, replyBytes: READ_LIMITS.replyBytes, readBytes: 1024 * 1024 * 1024 };

type SchemaStepArguments = Parameters<NonNullable<SqliteStorageOptions["schemaStep"]>>;
/** Validate the actual source schema without migration; 2-to-3 compatibility does not extend to an unreviewed SDK schema. */
export async function readableSchemaVersion(db: SchemaStepArguments[0], schema: SchemaStepArguments[1]): Promise<number> {
	let row: { version: number } | undefined;
	try {
		row = await db.get<{ version: number }>(`SELECT version FROM ${schema.tables.durableSchema} WHERE singleton = 1`);
	} catch (error) {
		throw new ReadRefused("NOT_A_STORE", `the file has no Pi Durable schema record: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (row === undefined) throw new ReadRefused("NOT_A_STORE", "the file has no Pi Durable schema version");
	const version = Number(row.version);
	if (version !== CURRENT_SQLITE_SCHEMA_VERSION && !(CURRENT_SQLITE_SCHEMA_VERSION === 3 && version === 2)) {
		throw new ReadRefused(
			"SCHEMA_VERSION",
			`the store's schema is version ${String(row.version)} and this reader knows version ${CURRENT_SQLITE_SCHEMA_VERSION}; read it with a program built for version ${String(row.version)}`,
		);
	}
	return version;
}

/** Open supported history without migration, returning the source version rather than labelling it as upgraded. */
export async function openStoreReadOnly(file: string): Promise<{ storage: SqliteStorage; schemaVersion: number }> {
	if (!existsSync(file)) throw new ReadRefused("NO_STORE", `no store file at ${file}`);
	let schemaVersion = 0;
	const storage = await SqliteStorage.open(await openNodeSqliteDatabase(file, { mode: "read-only" }), {
		schemaStep: async (db, schema) => { schemaVersion = await readableSchemaVersion(db, schema); },
	});
	return { storage, schemaVersion };
}

/** The store folder and its SQLite file from a folder, a file, or the link form, and the conversation the link names. */
export function storeLocation(store: string): { folder: string; file: string; conversationId?: number } {
	const hash = store.lastIndexOf("#");
	const path = hash >= 0 && store.slice(0, hash).endsWith(".sqlite") ? store.slice(0, hash) : store;
	const named = path === store ? undefined : Number(store.slice(hash + 1));
	if (named !== undefined && !(Number.isSafeInteger(named) && named > 0)) throw new ReadRefused("BAD_LINK", `the link names no conversation id after #: ${store}`);
	const isFolder = existsSync(path) && statSync(path).isDirectory();
	const file = isFolder ? join(path, "store.sqlite") : path;
	return { folder: isFolder ? path : join(file, ".."), file, ...(named === undefined ? {} : { conversationId: named }) };
}

/**
 * Read one conversation's lineage into `out` (a file written whole and renamed into place, or stdout when `out` is
 * undefined): the header line, then one page object per line in the socket's page shape, until the fixed end or 1 GiB.
 */
export async function readStore(request: StoreReadRequest, out: string | undefined): Promise<StoreReadSummary> {
	const location = storeLocation(request.store);
	const { storage, schemaVersion } = await openStoreReadOnly(location.file);
	const partial = out === undefined ? undefined : `${out}.partial`;
	try {
		const conversations = await listConversations(storage);
		const { conversationId: namedConversationId, threads: shownByThread } = await readShown(storage);
		const conversationId = request.conversationId ?? location.conversationId ?? namedConversationId ?? rootOf(conversations);
		if (!conversations.some((conversation) => conversation.id === conversationId)) {
			throw new ReadRefused("NO_CONVERSATION", `the store has no conversation ${conversationId}; it has ${conversations.map((c) => c.id).join(", ") || "none"}`);
		}
		const scan: EntryScan = (query, limit) => storage.scanEntries({ ...query, conversationId: conversationId as ConversationId }, limit, undefined, BACKGROUND_CONTEXT);
		const lastEntryId = request.lastEntryId ?? (await lastEntryOf(scan));
		const after = request.after ?? 0;
		const sink = partial === undefined ? process.stdout : createWriteStream(partial, { flags: "wx" });
		const header: StoreReadHeader = { kind: "store-read", store: location.folder, conversationId, namedConversationId, shownByThread, lastEntryId, after, schemaVersion, conversations };
		let bytes = await write(sink, `${JSON.stringify(header)}\n`);
		const summary: StoreReadSummary = { pages: 0, entries: 0, bytes, more: false, lastEntryId, lastWrittenId: after };
		// Each page line's `more` says whether entries follow it up to the fixed end, as on the socket. The read stops at the
		// end, or once 1 GiB is written; then the last line's `more` is true and the caller resumes with `after`.
		do {
			const page = await pageOf(scan, { store: location.folder, conversationId, lastEntryId }, summary.lastWrittenId, STORE_READ_LIMITS, (value) => JSON.stringify(value));
			bytes += await write(sink, `${JSON.stringify(page)}\n`);
			summary.pages += 1;
			summary.entries += page.items.length;
			if (page.items.length > 0) summary.lastWrittenId = Number((page.items.at(-1) as { id: unknown }).id);
			summary.bytes = bytes;
			summary.more = page.more;
		} while (summary.more && bytes < STORE_READ_LIMITS.readBytes);
		if (partial !== undefined) {
			await new Promise<void>((resolve, reject) => (sink as WriteStream).end((error?: Error | null) => (error ? reject(error) : resolve())));
			renameSync(partial, out!);
		}
		return summary;
	} catch (error) {
		if (partial !== undefined) rmSync(partial, { force: true });
		throw error;
	} finally {
		await storage.close(BACKGROUND_CONTEXT);
	}
}

/**
 * `main.mjs --read-store`: the read, then one JSON line saying what was written (stdout with `--out`, stderr without),
 * or a refusal `{ok:false, code, message}` on stderr. Exit 0 read, 1 refused, 2 the arguments are wrong.
 */
export async function storeReadCommand(values: { "read-store": string; conversation?: string; after?: string; "last-entry"?: string; out?: string }): Promise<number> {
	const id = (name: string, value: string | undefined): number | undefined => {
		if (value === undefined) return undefined;
		const number = Number(value);
		if (!Number.isSafeInteger(number) || number < 0) throw new ReadRefused("USAGE", `--${name} takes a whole number, not ${value}`);
		return number;
	};
	try {
		const request: StoreReadRequest = { store: values["read-store"] };
		const conversationId = id("conversation", values.conversation);
		const after = id("after", values.after);
		const lastEntryId = id("last-entry", values["last-entry"]);
		if (conversationId !== undefined) request.conversationId = conversationId;
		if (after !== undefined) request.after = after;
		if (lastEntryId !== undefined) request.lastEntryId = lastEntryId;
		const summary = await readStore(request, values.out);
		(values.out === undefined ? process.stderr : process.stdout).write(`${JSON.stringify({ ok: true, out: values.out ?? null, ...summary })}\n`);
		return 0;
	} catch (error) {
		const code = error instanceof ReadRefused ? error.code : "READ_FAILED";
		process.stderr.write(`${JSON.stringify({ ok: false, code, message: error instanceof Error ? error.message : String(error) })}\n`);
		return code === "USAGE" ? 2 : 1;
	}
}

/** Every conversation of the store, oldest first, with its fork point. */
async function listConversations(storage: SqliteStorage): Promise<StoreConversation[]> {
	const out: StoreConversation[] = [];
	let cursor: Parameters<SqliteStorage["scanConversations"]>[2];
	do {
		const page = await storage.scanConversations({ order: "ascending" }, 500, cursor, BACKGROUND_CONTEXT);
		out.push(...page.items.map(conversationOf));
		cursor = page.next;
	} while (cursor !== undefined);
	return out;
}

function conversationOf(record: ConversationRecord): StoreConversation {
	return { id: Number(record.id), parent: record.parent === undefined ? null : Number(record.parent.conversationId), forkAt: record.parent === undefined ? null : Number(record.parent.at) };
}

/** The root: the oldest conversation with no parent. */
function rootOf(conversations: StoreConversation[]): number {
	const root = conversations.find((conversation) => conversation.parent === null);
	if (root === undefined) throw new ReadRefused("NO_CONVERSATION", "the store has no conversations");
	return root.id;
}

/** Write one line, waiting for the stream to drain so memory holds at most one page; the line's bytes. */
async function write(sink: NodeJS.WritableStream, line: string): Promise<number> {
	if (!sink.write(line)) await new Promise<void>((resolve) => sink.once("drain", () => resolve()));
	return Buffer.byteLength(line);
}
