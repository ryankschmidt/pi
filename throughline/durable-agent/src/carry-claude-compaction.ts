// Turns a Claude Code compaction into a Durable compaction. Claude Code writes a `compact_boundary` system record, then
// a user record with isCompactSummary whose text is the summary; after that the model saw only the summary and the
// turns written after it. The summary becomes a `pi.compaction` entry with `head: "self"`, so Durable's live context
// starts at the summary while every entry carried before the boundary stays in the store for forks and reads.

import type { EntryDraft } from "@earendil-works/pi-durable";

type CompactRecord = { uuid?: string; timestamp?: string; message?: { content?: unknown }; [key: string]: unknown };

/** Whether a record is Claude Code's `compact_boundary` system record. */
export function isCompactBoundary(record: { type?: string; [key: string]: unknown }): boolean {
	return record.type === "system" && record.subtype === "compact_boundary";
}

/** The `pi.compaction` entry for a Claude Code compact summary, with the metadata of the boundary before it. */
export function compactionDraft(summary: CompactRecord, key: string, boundary: CompactRecord | null): EntryDraft {
	const raw = summary.message?.content;
	// The summary text goes in unchanged: it is exactly what Claude Code sent the model after the boundary.
	const content = typeof raw === "string" ? [{ type: "text", text: raw }] : Array.isArray(raw) ? raw : [];
	const compactMetadata = (boundary?.compactMetadata ?? null) as { trigger?: string } | null;
	return {
		kind: "pi.compaction",
		head: "self",
		model: [{ role: "user", content, timestamp: Date.parse(String(summary.timestamp)) || 0 } as never],
		data: {
			// Durable's CompactionReason is "manual" | "threshold" | "overflow"; Claude Code's automatic trigger is the threshold one.
			reason: compactMetadata?.trigger === "manual" ? "manual" : "threshold",
			claudeUuid: key,
			compactMetadata,
		} as never,
	};
}
