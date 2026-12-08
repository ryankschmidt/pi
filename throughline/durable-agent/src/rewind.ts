// Where a rewind and a fork into a new thread fork: one function, `forkConversation`. A rewind keeps what came before a
// message and the same thread takes the fork; a fork into a new thread keeps the conversation through a turn and another
// thread takes it (threads.ts). Both are one Pi Durable fork inside this store.
// ThroughLine names the first turn to remove by its turn ref, verbatim; the fork is one Durable fork
// made from the owner of the entry just before that turn's user entry, so every rewind to one message is a sibling with
// the same parent and fork entry, never a chain. Nothing is deleted: every branch stays in the store with its parent.
// This file also owns the carried-ids document, because carried threads keep stock-era turn refs that a rewind reads.
// That reader is not a retiring path: turns are never deleted, so it stays while any carried thread exists. carry.ts,
// the writer, can go on its own removal date; it imports the definition from here.

import type { Context } from "@earendil-works/chord/context";
import {
	type AgentChange,
	type Conversation,
	type ConversationId,
	defineDoc,
	type EntryId,
	type EntryRecord,
	type Harness,
	ResetEntry,
	UserEntry,
} from "@earendil-works/pi-durable";
import { Refused } from "./protocol.ts";
import { markShown } from "./shown-conversation.ts";
import { recordThread } from "./threads.ts";

/**
 * Where to fork: just before the user message a turn ref names (a rewind), or at one entry, kept as the fork's last
 * (a fork into a new thread: the entry that answered the turn forked at).
 */
export type ForkPoint = { before: string } | { at: number };

/** What has been carried into this store from a stock Pi session file, kept in the store itself (see carry.ts). */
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
	/** Stock entry id to Durable entry id: context edits target earlier entries, and stock-era turn refs resolve here. */
	ids: Record<string, number>;
};

/** The fork a rewind made: its id, the parent edge it was created with, and the newest entry it shows. */
export type Rewound = {
	conversationId: number;
	parent: { conversationId: number; at: number };
	head: number;
};

/**
 * Fork `from` just before the user entry `before` names (a Durable entry id, or a stock id the store carried). Refuses,
 * creating nothing, when `before` names no user entry visible from `from` (REWIND_POINT_NOT_IN_THREAD) or when its two
 * readings name two different ones (REWIND_REF_AMBIGUOUS).
 *
 * The fork is all a rewind is: nothing is appended to it. Each conversation document comes with the fork as its
 * definition says (pi-durable spec, section 3.7); Live Ledger's ledger is declared `fork: "asOf"`, so the fork starts
 * from the ledger as it was stored at the entry it forks at (live-ledger.ts). The one thing written by hand is what
 * belongs to the thread and not to the entry (`carry` in `forkConversation`: the permission mode and session approvals
 * of the conversation the fork is made from), because the fork's parent is the owner of the fork entry, an older branch.
 */
export function rewind(harness: Harness, from: Conversation, before: string, context: Context): Promise<Rewound> {
	return forkConversation(harness, from, { before }, context);
}

/**
 * The one fork behind a rewind and a fork into a new thread. `point.before` forks just before that user message (see
 * `rewind`); `point.at` forks at that entry and refuses one `from` does not show (FORK_POINT_NOT_IN_THREAD).
 * With `thread`, the fork belongs to that other ThroughLine thread: its creating commit records it (threads.ts) and that
 * the thread shows it, and leaves the store's own thread's shown conversation alone. Without it, the fork is the
 * conversation the store's own thread shows (shown-conversation.ts).
 */
export async function forkConversation(
	harness: Harness,
	from: Conversation,
	point: ForkPoint,
	context: Context,
	thread?: string,
	/** Written in the fork's creating commit: what the fork takes from `from` that Pi Durable's fork rules cannot give it. */
	carry?: (tx: Parameters<typeof markShown>[0], id: number) => Promise<void>,
	/** The fork's enabled tools, when it must not start with the ones `from`'s agent had at the fork entry. */
	tools?: AgentChange["tools"],
): Promise<Rewound> {
	const first = "before" in point ? await resolveUserEntry(harness, from, point.before, context) : undefined;
	const previous =
		first !== undefined
			? (await from.entries({ order: "descending", maxEntryId: (first.id - 1) as EntryId }, 1, undefined, context)).items[0]
			: "at" in point
				? (await from.entries({ order: "descending", minEntryId: point.at as EntryId, maxEntryId: point.at as EntryId }, 1, undefined, context)).items[0]
				: undefined;
	if (first === undefined && previous === undefined) throw new Refused("FORK_POINT_NOT_IN_THREAD", "the entry to fork at is not one this conversation shows");
	/** In the fork's creating commit: whose conversation it is. */
	const claim = async (tx: Parameters<typeof markShown>[0], id: number) => {
		if (thread !== undefined) await recordThread(tx, id, thread);
		await markShown(tx, id, thread);
		await carry?.(tx, id);
	};
	// A carried thread's carried-from note is configured after its carried entries, so a fork at an earlier entry would
	// lose it; the calling conversation's current instructions go into the fork's creating commit.
	const agent = { instructions: (await from.agent(context)).instructions ?? null, ...(tools === undefined ? {} : { tools }) };
	const fork =
		previous === undefined && first !== undefined
			? // The first message: fork at it and start an empty context in the same creating commit, so the fork keeps its
				// parent edge and no crash can leave it showing the removed message to the model.
				await (await ownerOf(harness, first, context)).fork(
					first.id,
					{
						ownership: { kind: "ownerless" },
						agent,
						init: async (tx, id) => {
							await tx.appendEntry(ResetEntry, id, { head: "self" });
							await claim(tx, Number(id));
						},
					},
					context,
				)
			: await (await ownerOf(harness, previous!, context)).fork(
					previous!.id,
					// The thread the fork is for shows it from now (shown-conversation.ts); another thread's fork is also recorded as its.
					{ ownership: { kind: "ownerless" }, agent, init: (tx, id) => claim(tx, Number(id)) },
					context,
				);
	const at = (previous ?? first)!;
	const head = (await fork.entries({ order: "descending" }, 1, undefined, context)).items[0];
	return {
		conversationId: Number(fork.id),
		parent: { conversationId: Number(at.conversationId), at: Number(at.id) },
		head: Number(head?.id ?? at.id),
	};
}

/** The one user entry visible from `from` that `before` names, read as a carried stock id and as a Durable entry id. */
async function resolveUserEntry(harness: Harness, from: Conversation, before: string, context: Context): Promise<EntryRecord> {
	const carried = (await harness.snapshot(CarriedDoc, context))?.ids[before];
	const decimal = /^[1-9][0-9]*$/.test(before) && Number.isSafeInteger(Number(before)) ? Number(before) : undefined;
	const found = new Map<number, EntryRecord>();
	for (const id of [carried, decimal]) {
		if (id === undefined) continue;
		const entry = (await from.entries({ order: "descending", minEntryId: id as EntryId, maxEntryId: id as EntryId }, 1, undefined, context)).items[0];
		if (entry !== undefined && Number(entry.id) === id && UserEntry.is(entry)) found.set(id, entry);
	}
	const [only, other] = [...found.values()];
	if (only === undefined) throw new Refused("REWIND_POINT_NOT_IN_THREAD", `turn ${before} names no user message this conversation shows`);
	if (other !== undefined) throw new Refused("REWIND_REF_AMBIGUOUS", `turn ${before} names two user messages (a carried id and an entry id)`);
	return only;
}

/** The conversation that owns `entry`: forking there at it makes the same parent edge from any branch that shows it. */
async function ownerOf(harness: Harness, entry: EntryRecord, context: Context): Promise<Conversation> {
	const owner = await harness.conversation(entry.conversationId as ConversationId, context);
	// Entries are never deleted and a visible entry's conversation always exists; reaching here is a broken store.
	if (owner === undefined) throw new Error(`conversation ${String(entry.conversationId)} of entry ${String(entry.id)} is missing`);
	return owner;
}
