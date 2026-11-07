// Puts carried Claude drafts in an order the Anthropic API accepts: every tool call of an assistant message is answered
// by its tool results before any other model message. Claude Code writes records that never reached the model (queue
// operations, attachments, a message typed while tools ran) between a call and its result; the model saw that typed
// message after the results, so that is where the carry puts it.

import type { EntryDraft } from "@earendil-works/pi-durable";

type CarriedMessage = { role?: string; toolCallId?: string; timestamp?: number; content?: unknown };
type Part = { type?: string; id?: string; name?: string };

/** Reorder `drafts` so each assistant's tool calls are closed by their results before the next model message. */
export function pairToolCalls(drafts: readonly EntryDraft[]): EntryDraft[] {
	const out: EntryDraft[] = [];
	// Open call id -> tool name, of the last assistant draft, in call order.
	const open = new Map<string, string>();
	let openTimestamp = 0;
	let deferred: EntryDraft[] = [];
	const release = () => {
		out.push(...deferred);
		deferred = [];
	};
	for (const draft of drafts) {
		const message = draft.model?.[0] as CarriedMessage | undefined;
		if (message === undefined) {
			// Data-only drafts never reach the model, so they keep their place.
			out.push(draft);
			continue;
		}
		if (draft.kind === "pi.tool-result") {
			const id = String(message.toolCallId);
			if (!open.has(id)) {
				out.push(orphanDraft(draft, message));
				continue;
			}
			out.push(draft);
			open.delete(id);
			if (open.size === 0) release();
			continue;
		}
		if (open.size > 0 && draft.kind !== "pi.assistant") {
			deferred.push(draft);
			continue;
		}
		if (open.size > 0) {
			// The original agent moved on without these results; the API still needs one per call.
			for (const [id, name] of open) out.push(missingResultDraft(id, name, openTimestamp));
			open.clear();
			release();
		}
		out.push(draft);
		if (draft.kind === "pi.assistant") {
			for (const part of (Array.isArray(message.content) ? message.content : []) as Part[]) {
				if (part.type === "toolCall") open.set(String(part.id), String(part.name));
			}
			openTimestamp = message.timestamp ?? 0;
		}
	}
	// Calls still open at the end stay open: the exchange may be incomplete in the source, not lost.
	release();
	return out;
}

/** A tool result with no open matching call, kept whole as data so the context stays valid and nothing is lost. */
function orphanDraft(draft: EntryDraft, message: CarriedMessage): EntryDraft {
	return {
		kind: "throughline.carried-claude-record",
		data: { reason: "orphan-tool-result", message, ...(draft.data as object | undefined) } as never,
	};
}

/** An error result for a call the source never answered, naming the call. */
function missingResultDraft(toolCallId: string, toolName: string, timestamp: number): EntryDraft {
	return {
		kind: "pi.tool-result",
		model: [
			{
				role: "toolResult",
				toolCallId,
				toolName,
				content: [{ type: "text", text: `No result for tool call ${toolCallId}: it was absent from the carried Claude session.` }],
				isError: true,
				timestamp,
			} as never,
		],
		data: { diagnostics: [], carriedSynthetic: "missing-tool-result" } as never,
	};
}
