// Checks that a carried model context is a request a model would accept, and, given the Claude Code source records,
// that a compacted session's context starts from its last compact summary instead of the pre-compaction turns.

/** A model-context message as Durable builds it; only the fields the checks read. */
export type CheckedMessage = { role: string; content?: unknown; toolCallId?: string; toolName?: string };

/** A Claude Code session record; only the fields the compaction check reads. */
export type CheckedSourceRecord = {
	type?: string;
	subtype?: string;
	isMeta?: boolean;
	isSidechain?: boolean;
	isCompactSummary?: boolean;
	message?: { content?: unknown };
};

/** Exact counts of each defect found in one carried context; `valid` is true only when every count is zero. */
export type ContextCheck = {
	messages: number;
	toolCalls: number;
	/** Tool calls not answered by the toolResult messages that immediately follow their assistant message. */
	unansweredToolCalls: number;
	/** Tool calls whose result does come later, but only after a user message. */
	userBetweenCallAndResult: number;
	/** toolResult messages whose call is not in the nearest preceding assistant message. */
	orphanToolResults: number;
	/** toolResult messages with an empty or "unknown" toolName. */
	unknownToolNames: number;
	/**
	 * toolResult messages holding Durable's missing-result placeholder: Durable's context builder fills a call whose
	 * carried result landed after the next assistant message, so the request is well-formed but the real result is lost.
	 */
	placeholderToolResults: number;
	/** Image parts with empty data. */
	emptyImages: number;
	/** Null when no source was given or the source has no compact_boundary. */
	compaction: CompactionCheck | null;
	valid: boolean;
};

export type CompactionCheck = {
	boundaries: number;
	/** The first context message contains the last compact summary's text (Durable may wrap it). */
	startsWithSummary: boolean;
	/** Distinct user texts from before the last boundary (and not repeated after it) found in context user messages. */
	preBoundaryUserTextsInContext: number;
};

// The text Durable's context builder (packages/durable/src/harness/context.ts) puts in a result it had to supply.
const MISSING_RESULT_TEXT = "Tool result unavailable: history ends before this call completed.";

/** Check `messages` for pairing, tool-name, image and (with `source`) compaction defects, with exact counts. */
export function checkContext(messages: readonly CheckedMessage[], source?: readonly CheckedSourceRecord[]): ContextCheck {
	let toolCalls = 0;
	let unanswered = 0;
	let userBetween = 0;
	let orphans = 0;
	let unknownNames = 0;
	let placeholders = 0;
	let emptyImages = 0;
	messages.forEach((message, index) => {
		const parts = Array.isArray(message.content) ? (message.content as { type?: string; data?: unknown; id?: unknown }[]) : [];
		emptyImages += parts.filter((part) => part.type === "image" && String(part.data ?? "").length === 0).length;
		if (message.role === "assistant") {
			const ids = parts.filter((part) => part.type === "toolCall").map((part) => String(part.id));
			toolCalls += ids.length;
			const answered = new Set<string>();
			let next = index + 1;
			while (messages[next]?.role === "toolResult") answered.add(String(messages[next++]!.toolCallId));
			for (const id of ids) {
				if (answered.has(id)) continue;
				unanswered++;
				const later = messages.findIndex((m, at) => at >= next && m.role === "toolResult" && m.toolCallId === id);
				if (later !== -1 && messages.slice(next, later).some((m) => m.role === "user")) userBetween++;
			}
		}
		if (message.role === "toolResult") {
			const name = String(message.toolName ?? "");
			if (name === "" || name === "unknown") unknownNames++;
			if (contentTexts(message.content).some((text) => text === MISSING_RESULT_TEXT)) placeholders++;
			let back = index - 1;
			while (messages[back]?.role === "toolResult") back--;
			const owner = messages[back];
			const ownerParts = owner?.role === "assistant" && Array.isArray(owner.content) ? (owner.content as { type?: string; id?: unknown }[]) : [];
			if (!ownerParts.some((part) => part.type === "toolCall" && String(part.id) === message.toolCallId)) orphans++;
		}
	});
	const compaction = source === undefined ? null : checkCompaction(messages, source);
	return {
		messages: messages.length,
		toolCalls,
		unansweredToolCalls: unanswered,
		userBetweenCallAndResult: userBetween,
		orphanToolResults: orphans,
		unknownToolNames: unknownNames,
		placeholderToolResults: placeholders,
		emptyImages,
		compaction,
		valid:
			unanswered === 0 &&
			orphans === 0 &&
			unknownNames === 0 &&
			placeholders === 0 &&
			emptyImages === 0 &&
			(compaction === null || (compaction.startsWithSummary && compaction.preBoundaryUserTextsInContext === 0)),
	};
}

// Very short replies ("yes", "go on") recur across a session, so matching them would report false pre-boundary leaks.
const MIN_TEXT = 12;
// The carry's visible mark on a user text JEV judged software-made; stripped so the typed text itself is compared.
const CARRY_MARK = /^\[carried: [^\]\n]*\]\n/;

/** Compare text only, so the check does not depend on how the carry represents compaction. */
function checkCompaction(messages: readonly CheckedMessage[], source: readonly CheckedSourceRecord[]): CompactionCheck | null {
	const boundaryAt = source.map((record, index) => (record.type === "system" && record.subtype === "compact_boundary" ? index : -1)).filter((i) => i !== -1);
	if (boundaryAt.length === 0) return null;
	const last = boundaryAt[boundaryAt.length - 1]!;
	const summaryRecord = [...source].reverse().find((record) => record.isCompactSummary === true);
	const summary = summaryRecord === undefined ? "" : recordTexts(summaryRecord).join("\n").trim();
	const startsWithSummary = summary.length > 0 && messages.length > 0 && messageTexts(messages[0]!).join("\n").includes(summary);
	const typed = (records: readonly CheckedSourceRecord[]) =>
		new Set(
			records
				.filter((r) => r.type === "user" && !r.isMeta && !r.isSidechain && !r.isCompactSummary)
				.flatMap(recordTexts)
				.map((text) => text.trim())
				.filter((text) => text.length >= MIN_TEXT),
		);
	const after = typed(source.slice(last + 1));
	const before = [...typed(source.slice(0, last))].filter((text) => !after.has(text));
	const inContext = new Set(
		messages
			.slice(startsWithSummary ? 1 : 0)
			.filter((message) => message.role === "user")
			.flatMap(messageTexts)
			.map((text) => text.replace(CARRY_MARK, "").trim()),
	);
	return { boundaries: boundaryAt.length, startsWithSummary, preBoundaryUserTextsInContext: before.filter((text) => inContext.has(text)).length };
}

function recordTexts(record: CheckedSourceRecord): string[] {
	return contentTexts(record.message?.content);
}

function messageTexts(message: CheckedMessage): string[] {
	return contentTexts(message.content);
}

function contentTexts(content: unknown): string[] {
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];
	return (content as { type?: string; text?: unknown }[]).filter((part) => part.type === "text").map((part) => String(part.text ?? ""));
}
