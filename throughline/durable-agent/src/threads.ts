// Which ThroughLine thread a conversation belongs to, when it is not the store's own thread. A store starts as one
// thread's (the thread it was created for; its agent id is the store's name). "Fork into new thread" makes a new
// conversation inside the same store for another thread (rewind.ts), and every rewind inside that thread makes another:
// each is recorded here in its creating commit, under the name the other thread would give its own store
// ("pi-<thread id>"). A conversation with no record belongs to the store's own thread.
//
// What reads it: the read socket and the shown-conversation record follow only the store's own thread; bash gives a
// command the identity of the thread it runs for; search_history never reads another thread's branch as "rewound".
//
// The map below is the stored document held in memory by the one program that owns the store: loaded once when the
// store opens and set after each commit that records a conversation, never a second record.

import { defineDoc, type Tx } from "@earendil-works/pi-durable";

export const ConversationThreads = defineDoc<{ threads: Record<string, string> }>({
	kind: "throughline.conversation-threads",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({ threads: {} }),
});

/** Record, inside the commit that creates it, that `conversationId` belongs to `thread`. */
export async function recordThread(tx: Tx, conversationId: number, thread: string): Promise<void> {
	(await tx.doc(ConversationThreads)).threads[String(conversationId)] = thread;
}

export class ConversationThreadMap {
	readonly #threads = new Map<number, string>();

	load(stored: Record<string, string> | undefined): void {
		this.#threads.clear();
		for (const [id, thread] of Object.entries(stored ?? {})) this.#threads.set(Number(id), thread);
	}

	set(conversationId: number, thread: string): void {
		this.#threads.set(conversationId, thread);
	}

	/** The other thread `conversationId` belongs to, or undefined when it is the store's own thread's. */
	of(conversationId: number): string | undefined {
		return this.#threads.get(conversationId);
	}
}
