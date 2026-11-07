// Finds where a carry of a growing Claude Code session file may stop: before an assistant API message that may still be
// written to, so one message is never split across two carries and a tool call is never carried without its result.

type SourceRecord = {
	type?: string;
	isSidechain?: boolean;
	isApiErrorMessage?: boolean;
	message?: { id?: string; model?: string; content?: unknown; stop_reason?: string | null };
};

type Block = { type?: string; id?: unknown; tool_use_id?: unknown };

/** The index after the last record of `records` (from `start`) that ends a complete exchange; `start` when none does. */
export function completeEnd(records: readonly SourceRecord[], start: number): number {
	let last = -1;
	for (let index = records.length - 1; index >= start && last < 0; index--) if (isModelAssistant(records[index]!)) last = index;
	if (last < 0) return records.length;
	const id = records[last]!.message?.id;
	// Tool results may sit between one message's block records, so find its first record by id, not by adjacency.
	let first = start;
	while (first < last && !sameMessage(records[first]!, id)) first++;
	// A later typed message or a different API message means the turn moved on, so this message can no longer grow.
	for (let index = last + 1; index < records.length; index++) if (movesOn(records[index]!)) return records.length;
	const answered = new Set<string>();
	for (const record of records) for (const block of blocks(record)) if (block.type === "tool_result") answered.add(String(block.tool_use_id));
	let unanswered = false;
	for (let index = first; index <= last; index++) {
		for (const block of blocks(records[index]!)) if (block.type === "tool_use" && !answered.has(String(block.id))) unanswered = true;
	}
	const growing = records[last]!.message?.stop_reason == null || unanswered;
	return growing ? first : records.length;
}

function isModelAssistant(record: SourceRecord): boolean {
	return record.type === "assistant" && !record.isSidechain && !record.isApiErrorMessage && record.message?.model !== "<synthetic>";
}

function sameMessage(record: SourceRecord, id: string | undefined): boolean {
	return id !== undefined && isModelAssistant(record) && record.message?.id === id;
}

function movesOn(record: SourceRecord): boolean {
	if (isModelAssistant(record)) return true;
	return record.type === "user" && !record.isSidechain && !blocks(record).some((block) => block.type === "tool_result");
}

function blocks(record: SourceRecord): Block[] {
	const content = record.message?.content;
	return Array.isArray(content) ? (content as Block[]) : [];
}
