// Which conversation a Pi thread shows now, recorded in its store, so a reader with no conversation named reads what the
// thread shows even when no program has the store open (lead's decision F2, Nov 23, 2026). One store-wide document,
// written only inside commits the program already makes: the commit that admits an input (program.ts `admit`) and the
// commit that creates a rewind's fork (rewind.ts). No commit is added for it and nothing is written on a read.
//
// Consequence: a store reads null until its program, on a build with this file, admits an input or makes a rewind; a
// thread that was only opened reads null, and the reader then falls back to the root.
//
// Never read the binding's old `conversationId` (binding.ts) for this. Stores written before protocol 3 carry it, but it
// was written once, when the store was created, and no rewind ever updated it: it names the root of a rewound thread,
// which is the transcript as it stood before the rewinds.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";

/** The store-wide document naming the conversation the thread shows; null until the first admission or rewind. */
export const ShownConversation = defineDoc<{ conversationId: number | null }>({
	kind: "throughline.shown-conversation",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({ conversationId: null }),
});

/** Record, inside the caller's commit, that the thread shows `conversationId`; no write when it already does. */
export async function markShown(tx: Tx, conversationId: number): Promise<void> {
	const shown = await tx.doc(ShownConversation);
	if (shown.conversationId !== conversationId) shown.conversationId = conversationId;
}

/** The conversation the store records as shown, read through Pi Durable's public storage calls; null when never written. */
export async function readShownConversation(storage: SqliteStorage): Promise<number | null> {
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
	if (record === undefined) return null;
	const stored = await storage.document(record.id, "current", BACKGROUND_CONTEXT);
	const value = stored?.value.conversationId;
	return typeof value === "number" ? value : null;
}
