// Read guard on the stock Pi harness: the same guardRead decision Pi Durable runs in afterTool, mounted on stock Pi's
// `tool_result` event in the shape of IndyDevDan's level-6 jev-guard.ts option C (screen a read's result after the
// call and before the model sees it, replace it in place, report every decision).
//
// Ryan, Nov 3, 2026: the massive token-wasting reads are "my most pressing problem to solve first". Ryan, Nov 6, 2026:
// "all my agents are operating out of pi harness". Decision logic lives in
// throughline/durable-agent/src/read-guard.ts and is imported, never copied; this file only adapts Pi's event shapes.
//
// Taken from Dan's level 6 (apps/ten-levels/extensions/jev-guard.ts, src/levels/level06/result-screen.ts):
//   - the hook point: `tool_result` on `read`, returning `{ content }` to replace what the model reads;
//   - his `report()` decision record: one record per guarded read, written as a JSON line and appended to the Pi
//     session as a custom entry (`pi.appendEntry`), so the session file keeps the record;
//   - typed host instead of `pi: any`.
// Changed from Dan: his hook fails open on an error (the raw result goes through). Here an error never lets a large
// file through: the guard falls back to observedOutline over what the read tool returned, and the error is shown as a
// UI warning and recorded (Ryan's durability ruling: "NO QUIET FAILURES").
//
// JEV here (unchanged from read-guard.ts, composition "harness gate"): where = this tool_result hook, once per unranged
// read of a large file with a stated reason; questions = `where` (choice over line windows plus `none`) and `exists`
// (noul); threshold = EXISTS_THRESHOLD and PASSAGE_PROBABILITY_FLOOR in read-guard.ts; receiver = the replaced tool
// result the model reads, `details.readGuard`, the JSON-line record and the session entry.

import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import {
	applyDecision,
	DEFAULT_SETTINGS,
	type GuardDecision,
	type GuardInput,
	guardRead,
	isGuardedCall,
	type JevSelect,
	localPath,
	observedOutline,
	observedRead,
	type ReadGuardSettings,
	splitLines,
	statedReason,
} from "../../durable-agent/src/read-guard.ts";

/** One stock Pi `tool_result` event as the guard reads it (a subset of ToolResultEvent). */
export type PiToolResult = {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly input: Readonly<Record<string, unknown>>;
	readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
	readonly details?: unknown;
	readonly isError: boolean;
};

/** What the hook returns to Pi to replace the result (a subset of ToolResultEventResult). */
export type PiResultReplacement = { content: Array<{ type: "text"; text: string }>; details: unknown };

/** The stock Pi surface the guard uses (a subset of the coding agent's ExtensionAPI). */
export type PiReadHost = {
	on(event: "agent_start", handler: () => void): unknown;
	on(event: "message_end", handler: (event: { message: { role?: string; content?: unknown } }) => void): unknown;
	on(
		event: "tool_result",
		handler: (
			event: PiToolResult,
			ctx: { cwd: string; ui?: { notify(message: string, type?: "info" | "warning" | "error"): void } },
		) => Promise<PiResultReplacement | undefined>,
	): unknown;
	appendEntry?(customType: string, data?: unknown): void;
};

/** Dan's decision record, one per guarded read: what was read, what the agent was shown, and JEV's answers. */
export type ReadGuardRecord = Readonly<Record<string, unknown>>;

export type PiReadGuardOptions = {
	readonly jev?: JevSelect;
	readonly settings?: ReadGuardSettings;
	readonly record?: (record: ReadGuardRecord) => void;
	readonly warn?: (message: string) => void;
};

/** The custom entry type the record is appended to the Pi session under, after Dan's `jev-${kind}`. */
export const SESSION_ENTRY_TYPE = "jev-read-guard";

/** Installs the guard on a stock Pi agent: `tool_result` on `read` is replaced by the guard's outline and passages. */
export function installPiReadGuard(pi: PiReadHost, options: PiReadGuardOptions = {}): void {
	const settings = options.settings ?? DEFAULT_SETTINGS;
	const record = options.record ?? fileRecorder();
	let messages: unknown[] = [];
	let lastText: string | undefined;
	// Pi emits turn_start before every assistant response; the reason lookup spans the whole user request.
	pi.on("agent_start", () => {
		messages = [];
		lastText = undefined;
	});
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		messages.push(event.message);
		lastText = assistantText(event.message.content) ?? lastText;
	});
	pi.on("tool_result", async (event, ctx) => {
		const call = { name: event.toolName, id: event.toolCallId, arguments: event.input };
		const result = { output: event.content, details: event.details, isError: event.isError };
		if (!isGuardedCall(call, result)) return undefined;
		const args = event.input as { path: string; offset?: unknown; limit?: unknown };
		// A tool-only message carries no text; the agent's last stated text is still why it is reading.
		const reason = statedReason(messages, event.toolCallId) ?? lastText;
		const input: GuardInput = { path: args.path, absolute: localPath(args.path, ctx.cwd), offset: args.offset, limit: args.limit, reason, observed: observedRead(result) };
		const warn = options.warn ?? ((m: string) => ctx.ui?.notify(m, "warning"));
		const decision = await decideSafely(input, options.jev, settings, warn);
		const entry = recordFor(event, decision);
		record(entry);
		pi.appendEntry?.(SESSION_ENTRY_TYPE, entry);
		const why = decision.action === "replace" ? decision.record.why : undefined;
		if (typeof why === "string" && why.startsWith("jev:")) warn(`Read guard: JEV did not answer for ${args.path} (${why.slice(5)}); the agent got the outline only.`);
		const replaced = applyDecision(result, decision);
		if (replaced === undefined || decision.action === "pass") return undefined;
		return { content: [{ type: "text", text: decision.text }], details: replaced.details };
	});
}

/** guardRead, except that a thrown error falls back to what the read tool returned: passed if small, outlined if not. */
export async function decideSafely(input: GuardInput, jev: JevSelect | undefined, settings: ReadGuardSettings, warn: (message: string) => void): Promise<GuardDecision> {
	try {
		return await guardRead(input, jev, settings);
	} catch (error) {
		const why = `guard error: ${error instanceof Error ? error.message : String(error)}`;
		warn(`Read guard: ${input.path}: ${why}.`);
		const observed = input.observed ?? { text: "" };
		const lines = observed.totalLines ?? splitLines(observed.text).length;
		const bytes = observed.totalBytes ?? Buffer.byteLength(observed.text);
		if (lines <= settings.maxLines && bytes <= settings.maxBytes) return { action: "pass", why, record: { path: input.path, verdict: "pass", why } };
		return observedOutline(input, why, settings);
	}
}

/** Dan's report payload for a tool_result hook, carrying the guard's own record. */
function recordFor(event: PiToolResult, decision: GuardDecision): ReadGuardRecord {
	const base = { at: new Date().toISOString(), hook: "tool_result", tool: "read", call_id: event.toolCallId, action: decision.action };
	if (decision.action === "pass") return { ...base, verdict: "pass", why: decision.why, ...(decision.record ?? {}) };
	return { ...base, ...decision.record, returned_chars: decision.text.length };
}

/** Appends one JSON line per guarded read; the default receiver, beside the tool gate's tool-gate.jsonl. */
export function fileRecorder(path = resolve(homedir(), ".local/state/throughline/read-guard.jsonl")): (record: ReadGuardRecord) => void {
	return (record) => {
		mkdirSync(dirname(path), { recursive: true });
		appendFileSync(path, `${JSON.stringify(record)}\n`);
	};
}

function assistantText(content: unknown): string | undefined {
	if (typeof content === "string") return content.trim() || undefined;
	if (!Array.isArray(content)) return undefined;
	const text = content
		.filter((p: { type?: unknown; text?: unknown }) => p.type === "text" && typeof p.text === "string")
		.map((p: { text: string }) => p.text)
		.join("\n")
		.trim();
	return text.length > 0 ? text.slice(0, 2000) : undefined;
}
