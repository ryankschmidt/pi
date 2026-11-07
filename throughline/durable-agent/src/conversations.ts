// Forks and lists the conversations inside one agent store. A fork is Durable's own `conversation.fork(at)`: a new
// conversation in the same database that inherits the source's history through the fork entry, its context head
// (compaction or reset) and its agent document as of that entry. Nothing is copied and the source is not changed, so
// one turn can be forked any number of times and every fork shares one history. Follows Dan's durable-pi
// (apps/dpi-backend/src/store.ts:755-765 fork, :567-577 scanAll, :591-606 agentRef).

import type { Context } from "@earendil-works/chord";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
	Conversation,
	ConversationId,
	ConversationRecord,
	EntryId,
	Harness,
	ModelRef,
} from "@earendil-works/pi-durable";

/** Where to fork and what to set on the new conversation once it exists. */
export type ForkRequest = {
	readonly atEntryId: EntryId;
	readonly model?: ModelRef;
	readonly thinking?: ModelThinkingLevel;
};

/** One conversation of the store as a client lists it. */
export type ConversationSummary = {
	readonly id: number;
	readonly kind: "root" | "fork" | "subagent";
	/** Fork source and the inclusive entry it forked at. */
	readonly parentId?: number;
	readonly forkedAt?: number;
	/** Subagent creator: the conversation and task that own it. */
	readonly ownerConversationId?: number;
	readonly ownerTaskId?: number;
	/** The conversation the agent's thread shows now. */
	readonly bound: boolean;
};

/** Opens a new conversation at `atEntryId` of `source` in the same store and returns it; the source is unchanged. */
export async function forkConversation(source: Conversation, request: ForkRequest, context: Context): Promise<Conversation> {
	const fork = await source.fork(request.atEntryId, { ownership: { kind: "ownerless" } }, context);
	// As Dan's store.ts:759-761: the fork starts with the agent as of the entry; the caller's model and thinking are set
	// again on top, so a fork can run on another model without touching the source.
	const change = {
		...(request.model === undefined ? {} : { model: request.model }),
		...(request.thinking === undefined ? {} : { thinkingLevel: request.thinking }),
	};
	if (Object.keys(change).length > 0) await fork.configure(change, context);
	return fork;
}

/** Every conversation in the store, oldest first: the root, each fork with its parent and entry, each subagent. */
export async function listConversations(
	harness: Harness,
	bound: ConversationId,
	context: Context,
): Promise<ConversationSummary[]> {
	const records = await harness.commit(async (tx) => {
		let page = await tx.scanConversations({}, 1000);
		const all: ConversationRecord[] = [...page.items];
		while (page.next) {
			page = await tx.scanConversations({}, 1000, page.next);
			all.push(...page.items);
		}
		return all;
	}, context);
	return records.map((record) => summarize(record, bound));
}

function summarize(record: ConversationRecord, bound: ConversationId): ConversationSummary {
	return {
		id: Number(record.id),
		kind: record.parent ? "fork" : record.owner ? "subagent" : "root",
		...(record.parent ? { parentId: Number(record.parent.conversationId), forkedAt: Number(record.parent.at) } : {}),
		...(record.owner
			? { ownerConversationId: Number(record.owner.conversationId), ownerTaskId: Number(record.owner.taskId) }
			: {}),
		bound: record.id === bound,
	};
}
