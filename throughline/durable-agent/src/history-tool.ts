// search_history as a native Durable tool: the thin add-on over history.ts. Durable keeps every entry of a
// conversation, also those a compaction summary replaced (the fork-aware history `Tx.scanEntries` pages), so after a
// compaction the agent reaches its earlier work here instead of trusting the summary alone. It only reads committed
// entries and keeps no state, so it is replay-safe: a restart mid-call reads again and changes nothing.
// It also reads the branches a rewind left behind (Nov 22, 2026): a rewind forks and deletes nothing, so the replies an
// agent gave after the rewind point are in the store, and without this the agent could not reach its own words.

import type { Context } from "@earendil-works/chord/context";
import {
	defineExtension,
	defineTool,
	type EntryRecord,
	type Extension,
	type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { type HistoryQuery, lastReset, SEARCH_HISTORY_TOOL, searchHistory, type WireEntry } from "./history.ts";

const PAGE = 500;

const DESCRIPTION =
	"Search your own full stored history, including entries from before a reset, handoff or compaction that you can no longer see, and entries in a branch a rewind left behind (what you said after the point the thread was rewound to). Filter by words (query), by tool name (tool), by entry kind, or by entry number range (from_entry, to_entry). Pass entry to read one entry in full by its number. Results come newest first (order oldest to reverse) and are paged with limit and offset; use next_offset for the next page. Each result says whether the entry is active, compacted, before reset or rewound.";

const PARAMETERS = {
	type: "object",
	properties: {
		query: { type: "string", description: "Words that must all appear, case-insensitive." },
		tool: { type: "string", description: "Only calls to and results from this tool, for example bash." },
		entry: { type: "integer", minimum: 1, description: "Read this one entry in full." },
		kind: { type: "string", enum: ["user", "assistant", "tool_call", "tool_result", "event"] },
		from_entry: { type: "integer", minimum: 1, description: "Oldest entry number to include." },
		to_entry: { type: "integer", minimum: 1, description: "Newest entry number to include." },
		order: { type: "string", enum: ["newest", "oldest"] },
		limit: { type: "integer", minimum: 1, maximum: 50, description: "Results per page. Default 10." },
		offset: { type: "integer", minimum: 0, description: "Results to skip. Default 0." },
	},
	additionalProperties: false,
} as const;

/** `threadOf`: the other thread a conversation belongs to (threads.ts); a branch of another thread is never this thread's history. */
export function createHistoryExtension(threadOf: (conversationId: number) => string | undefined = () => undefined): Extension {
	return defineExtension({
		name: "history",
		tools: [
			defineTool({
				name: SEARCH_HISTORY_TOOL,
				description: DESCRIPTION,
				parameters: PARAMETERS,
				replay: "safe",
				execute: async (input: unknown, api: ToolExecutionApi, context: Context) => {
					const { entries, activeFrom, rewound } = await api.commit(async (tx) => {
						const scan = async (conversationId: typeof api.conversationId): Promise<EntryRecord[]> => {
							const all: EntryRecord[] = [];
							let page = await tx.scanEntries({ conversationId }, PAGE);
							all.push(...page.items);
							while (page.next !== undefined) {
								page = await tx.scanEntries({ conversationId }, PAGE, page.next);
								all.push(...page.items);
							}
							return all;
						};
						const all = await scan(api.conversationId);
						const marker = await tx.latestHeadMarker(api.conversationId);
						// A rewind forks the conversation and deletes nothing (rewind.ts): what was said after the rewind point
						// stays in the store, in the branch the rewind left. Those branches share entries with this one; a
						// conversation that shares none (a sub-agent's) is not this thread's history and is left out.
						const seen = new Set(all.map((entry) => Number(entry.id)));
						const left: EntryRecord[] = [];
						const others: (typeof api.conversationId)[] = [];
						let conversations = await tx.scanConversations({}, PAGE);
						for (;;) {
							for (const record of conversations.items) {
								// A thread forked from this one shares entries with it and is not a branch a rewind left.
								if (record.id !== api.conversationId && threadOf(Number(record.id)) === threadOf(Number(api.conversationId))) others.push(record.id);
							}
							if (conversations.next === undefined) break;
							conversations = await tx.scanConversations({}, PAGE, conversations.next);
						}
						for (const other of others) {
							const theirs = await scan(other);
							if (!theirs.some((entry) => seen.has(Number(entry.id)))) continue;
							for (const entry of theirs) {
								if (seen.has(Number(entry.id))) continue;
								seen.add(Number(entry.id));
								left.push(entry);
							}
						}
						return { entries: [...all, ...left], activeFrom: marker?.head as number | undefined, rewound: new Set(left.map((entry) => Number(entry.id))) };
					}, context);
					const wire: readonly WireEntry[] = entries;
					// A reset in a branch a rewind left is not this branch's reset.
					const reset = lastReset(wire.filter((entry) => !rewound.has(entry.id)));
					const page = searchHistory(wire, input as HistoryQuery, {
						...(activeFrom === undefined ? {} : { activeFrom }),
						...(reset === undefined ? {} : { lastReset: reset }),
						...(rewound.size === 0 ? {} : { rewound }),
					});
					return { output: [{ type: "text", text: JSON.stringify(page) }] };
				},
			}),
		],
	});
}
