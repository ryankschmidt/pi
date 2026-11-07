// Carries the subagent transcripts of a Claude Code session (<projectDir>/<sessionId>/subagents/agent-<id>.jsonl, beside
// <projectDir>/<sessionId>.jsonl) into the same Durable conversation as data-only entries, so a fork or audit can see the
// subagent's work. They never reach the model: the parent agent saw only the Agent tool's result, which carry-claude.ts
// already carries. Each record is linked to its agent id and, when found, the parent's Agent tool_use id: from the sibling
// agent-<id>.meta.json (toolUseId), else from the parent record whose toolUseResult names the agent id. Progress is kept
// per subagent file in a store document, so a re-carry appends only lines written since.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Conversation, defineDoc, type Tx } from "@earendil-works/pi-durable";

/** Lines already carried from each subagent file, by absolute path. */
export const CarriedSubagentsDoc = defineDoc<CarriedSubagentsState>({
	kind: "throughline.carried-claude-subagents",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({ lines: {} }),
});

export type CarriedSubagentsState = { lines: Record<string, number> };

export const SUBAGENT_RECORD_KIND = "throughline.carried-claude-subagent-record";

type ParentRecord = { message?: { content?: unknown }; [key: string]: unknown };

/** Append every not-yet-carried subagent record of the session at `path` to `conversation`; returns how many. */
export async function carryClaudeSubagents(
	tx: Tx,
	conversation: Conversation,
	path: string,
	parentRecords: readonly ParentRecord[],
): Promise<number> {
	const dir = join(path.replace(/\.jsonl$/, ""), "subagents");
	if (!existsSync(dir)) return 0;
	const state = await tx.doc(CarriedSubagentsDoc);
	let count = 0;
	for (const name of readdirSync(dir).filter((file) => /^agent-.+\.jsonl$/.test(file)).sort()) {
		const file = join(dir, name);
		const agentId = name.slice("agent-".length, -".jsonl".length);
		// The segment after the last newline is a line Claude Code is still writing; it is carried once complete.
		const lines = readFileSync(file, "utf8").split("\n").slice(0, -1);
		const start = state.lines[file] ?? 0;
		if (start >= lines.length) continue;
		const parentToolUseId = parentToolUse(dir, agentId, parentRecords);
		for (const line of lines.slice(start)) {
			if (line.trim().length === 0) continue;
			await tx.appendEntry(conversation.id, {
				kind: SUBAGENT_RECORD_KIND,
				data: { agentId, ...(parentToolUseId !== undefined ? { parentToolUseId } : {}), file, record: parseLine(line) } as never,
			});
			count++;
		}
		state.lines[file] = lines.length;
	}
	return count;
}

/** The parent's Agent tool_use id that launched `agentId`, or undefined when neither link is present. */
function parentToolUse(dir: string, agentId: string, parentRecords: readonly ParentRecord[]): string | undefined {
	const meta = join(dir, `agent-${agentId}.meta.json`);
	if (existsSync(meta)) {
		const toolUseId = (parseLine(readFileSync(meta, "utf8")) as { toolUseId?: unknown }).toolUseId;
		if (typeof toolUseId === "string") return toolUseId;
	}
	for (const record of parentRecords) {
		if ((record.toolUseResult as { agentId?: unknown } | undefined)?.agentId !== agentId) continue;
		const content = record.message?.content;
		const block = Array.isArray(content) ? (content as { type?: string; tool_use_id?: unknown }[]).find((b) => b.type === "tool_result") : undefined;
		if (typeof block?.tool_use_id === "string") return block.tool_use_id;
	}
	return undefined;
}

/** A line as its JSON value; an unparseable line is kept as its text so no subagent record is lost. */
function parseLine(line: string): unknown {
	try {
		return JSON.parse(line);
	} catch {
		return { unparsed: line };
	}
}
