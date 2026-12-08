// Which conversation a Pi thread shows now, recorded in its store, so a reader with no conversation named reads what the
// thread shows even when no program has the store open (lead's decision F2, Nov 23, 2026). One store-wide document,
// written only inside commits the program already makes: the commit that admits an input (program.ts `admit`) and the
// commit that creates a fork (rewind.ts). No commit is added for it and nothing is written on a read.
//
// The rule is the same for every thread: the conversation a thread admits an input on, or the fork made for it, is the
// one it shows. `conversationId` is the store's own thread's; `threads` holds each thread forked into the store
// (threads.ts), by the name that thread would give its own store. Until Dec 7, 2026 only the store's own thread was
// recorded, and a reader could not tell which conversation a forked thread showed after a rewind inside it.
//
// Consequence: a store reads null until its program, on a build with this file, admits an input or makes a rewind; a
// thread that was only opened reads null, and the reader then falls back to the root. A forked thread has no entry in
// `threads` until the program, on a build that records it, admits an input for it or makes a fork for it.
//
// Never read the binding's old `conversationId` (binding.ts) for this. Stores written before protocol 3 carry it, but it
// was written once, when the store was created, and no rewind ever updated it: it names the root of a rewound thread,
// which is the transcript as it stood before the rewinds.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";

/** The store-wide document naming the conversation each thread shows; the own thread's is null until its first admission or rewind. */
export const ShownConversation = defineDoc<{ conversationId: number | null; threads?: Record<string, number> }>({
	kind: "throughline.shown-conversation",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({ conversationId: null }),
});

/**
 * Record, inside the caller's commit, that a thread shows `conversationId`: the store's own thread, or with `thread` the
 * thread forked into the store that the conversation belongs to. No write when it already does.
 */
export async function markShown(tx: Tx, conversationId: number, thread?: string): Promise<void> {
	const shown = await tx.doc(ShownConversation);
	if (thread === undefined) {
		if (shown.conversationId !== conversationId) shown.conversationId = conversationId;
	} else if (shown.threads === undefined) shown.threads = { [thread]: conversationId };
	else if (shown.threads[thread] !== conversationId) shown.threads[thread] = conversationId;
}

/** The conversation the store records its own thread as showing; null when never written. */
export async function readShownConversation(storage: SqliteStorage): Promise<number | null> {
	return (await readShown(storage)).conversationId;
}

/** What the store records each thread as showing, read through Pi Durable's public storage calls: its own thread's conversation (null when never written) and each forked thread's. */
export async function readShown(storage: SqliteStorage): Promise<{ conversationId: number | null; threads: Record<string, number> }> {
	// Schema 2's indexed kind/key strings are JSON-encoded; schema 3's are plain. The public scope scan returns
	// the unchanged record JSON, so a history read can resolve the singleton in either schema without migration.
	let record: Awaited<ReturnType<SqliteStorage["findDocument"]>>;
	let cursor: Parameters<SqliteStorage["scanDocuments"]>[2];
	do {
		const page = await storage.scanDocuments({ scope: { kind: "session" }, at: "current" }, 500, cursor, BACKGROUND_CONTEXT);
		for (const item of page.items) {
			if (item.kind === ShownConversation.definition.kind && item.key === undefined && (record === undefined || item.createdAt > record.createdAt)) record = item;
		}
		cursor = page.next;
	} while (cursor !== undefined);
	if (record === undefined) return { conversationId: null, threads: {} };
	const stored = await storage.document(record.id, "current", BACKGROUND_CONTEXT);
	const value = stored?.value.conversationId;
	const others = stored?.value.threads;
	const threads = others !== null && typeof others === "object" && !Array.isArray(others) ? Object.fromEntries(Object.entries(others).filter((entry): entry is [string, number] => typeof entry[1] === "number")) : {};
	return { conversationId: typeof value === "number" ? value : null, threads };
}
