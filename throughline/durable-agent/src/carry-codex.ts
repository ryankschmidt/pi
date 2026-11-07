// Carries a Codex rollout file (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl) into a Durable conversation, so a Codex
// thread moved onto Pi Durable keeps its history. Codex response items become the same Durable entries carry.ts writes
// for stock Pi sessions: user messages become pi.user, a run of assistant-side items (reasoning, assistant text, tool
// calls) becomes one pi.assistant, and each tool output becomes pi.tool-result, images included. Developer messages,
// AGENTS.md and environment context, relay messages from other agents and every event record stay as data-only
// entries, so they never reach the model as something a person said. User-role text that structure cannot classify is
// decided by one JEV question per message; every decision and its probability is returned in the summary.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord";
import type { Conversation, EntryDraft, Harness } from "@earendil-works/pi-durable";
import { CarriedDoc, type CarrySummary } from "./carry.ts";

/** How one user-role message was classified, and by what. */
export type UserDecision = {
	line: number;
	/** `typed` reaches the model as a user message; `injected` stays data-only. */
	verdict: "typed" | "injected";
	by: "developer-role" | "runtime-prefix" | "opening-task" | "jev" | "jev-unavailable";
	/** JEV's noul probability that a person typed it; null when code decided or JEV did not answer. */
	probability: number | null;
	rule?: string;
	excerpt: string;
};

/** Answers "did a person type this?" for each text, as a probability, or null where JEV gave no answer. */
export type TypedClassifier = (texts: readonly string[]) => Promise<{ probabilities: (number | null)[]; requestIds: string[] }>;

export type CodexCarrySummary = CarrySummary & {
	/** Which converter carried the file, as the carry contract asks of carried-from.json. */
	kind: "codex";
	/** Source lines each Durable kind accounts for; their total equals the lines carried this time. */
	sourceLines: Record<string, number>;
	decisions: UserDecision[];
	jev: { threshold: number; question: string; requestIds: string[] };
};

/** JEV's answer at or above this makes a user-role message a model user message. */
export const TYPED_THRESHOLD = 0.5;

/** The one JEV question, asked once per message the prefix rules cannot place. */
export const TYPED_QUESTION =
	"Is `record.text` a message a person typed to the coding agent, rather than text injected by the agent runtime, a hook, a scheduler, or relayed from another agent?";

/** Carry `path` into `conversation` in one commit, and write `carried-from.json` beside the store. */
export async function carryCodexSession(
	harness: Harness,
	conversation: Conversation,
	path: string,
	storeDir: string,
	classify: TypedClassifier,
	context: Context,
): Promise<CodexCarrySummary> {
	const bytes = readFileSync(path);
	const records = bytes
		.toString("utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as CodexRecord);
	const state0 = await harness.commit(async (tx) => ({ ...(await tx.doc(CarriedDoc)) }), context);
	let start = 0;
	if (state0.path === path && state0.lastSourceId !== null) start = Number(state0.lastSourceId) + 1;
	const pending = records.slice(start);
	const { decisions, requestIds } = await decideUsers(pending, start, classify);
	const drafts = toDrafts(pending, start, decisions);
	const carried: Record<string, number> = {};
	const sourceLines: Record<string, number> = {};
	await harness.commit(async (tx) => {
		const state = await tx.doc(CarriedDoc);
		for (const { draft, lines } of drafts) {
			await tx.appendEntry(conversation.id, draft);
			carried[draft.kind] = (carried[draft.kind] ?? 0) + 1;
			sourceLines[draft.kind] = (sourceLines[draft.kind] ?? 0) + lines;
		}
		if (pending.length > 0) state.lastSourceId = String(start + pending.length - 1);
		state.path = path;
	}, context);
	const summary: CodexCarrySummary = {
		kind: "codex",
		path,
		sha256: createHash("sha256").update(bytes).digest("hex"),
		size: bytes.length,
		at: new Date().toISOString(),
		carried,
		alreadyCarried: start,
		sourceLines,
		decisions: [...decisions.values()],
		jev: { threshold: TYPED_THRESHOLD, question: TYPED_QUESTION, requestIds },
	};
	writeFileSync(join(storeDir, "carried-from.json"), `${JSON.stringify(summary, null, 2)}\n`);
	return summary;
}

type CodexRecord = { timestamp?: string; type?: string; payload?: Record<string, unknown> };
type Part = { type?: string; text?: string; image_url?: string };
type Planned = { draft: EntryDraft; lines: number };

// Codex and ThroughLine put these at the start of text they inject as a user-role message.
const INJECTED_PREFIXES = [
	"# AGENTS.md instructions",
	"<environment_context>",
	"<user_instructions>",
	"<INSTRUCTIONS>",
	"<permissions instructions>",
	"<turn_aborted>",
	"<user_shell_command>",
	"<subagent_notification>",
	"<skill>",
];

/** Classify every user-role and developer-role message: prefix rules first, JEV for the rest. */
async function decideUsers(
	records: readonly CodexRecord[],
	start: number,
	classify: TypedClassifier,
): Promise<{ decisions: Map<number, UserDecision>; requestIds: string[] }> {
	const decisions = new Map<number, UserDecision>();
	const ask: { line: number; text: string }[] = [];
	let opening = start === 0;
	records.forEach((record, index) => {
		const line = start + index;
		const payload = record.payload;
		if (record.type !== "response_item" || payload?.type !== "message") return;
		const text = partsText(payload.content);
		const excerpt = text.slice(0, 160);
		if (payload.role === "developer" || payload.role === "system") {
			decisions.set(line, { line, verdict: "injected", by: "developer-role", probability: null, excerpt });
			return;
		}
		if (payload.role !== "user") return;
		const rule = INJECTED_PREFIXES.find((prefix) => text.trimStart().startsWith(prefix));
		if (rule !== undefined) {
			decisions.set(line, { line, verdict: "injected", by: "runtime-prefix", probability: null, rule, excerpt });
			return;
		}
		// The first message the prefix rules leave is the seat's task, whoever wrote it: a dispatched seat whose order
		// became data-only would resume without knowing what it was asked to do. Only a fresh carry has an opening.
		if (opening) {
			opening = false;
			decisions.set(line, { line, verdict: "typed", by: "opening-task", probability: null, excerpt });
			return;
		}
		ask.push({ line, text });
	});
	const { probabilities, requestIds } = ask.length > 0 ? await classify(ask.map((a) => a.text)) : { probabilities: [], requestIds: [] };
	ask.forEach(({ line, text }, index) => {
		const probability = probabilities[index] ?? null;
		// Without an answer the message stays a user message: dropping a person's words from the model costs more than
		// keeping one injected message.
		const verdict = probability === null || probability >= TYPED_THRESHOLD ? "typed" : "injected";
		decisions.set(line, { line, verdict, by: probability === null ? "jev-unavailable" : "jev", probability, excerpt: text.slice(0, 160) });
	});
	return { decisions, requestIds };
}

/** The Durable entries for `records`, in order; assistant-side items between two other items join one assistant message. */
function toDrafts(records: readonly CodexRecord[], start: number, decisions: ReadonlyMap<number, UserDecision>): Planned[] {
	const out: Planned[] = [];
	const toolNames = new Map<string, string>();
	let model = "unknown";
	let turn: { content: unknown[]; lines: number; timestamp: number } | null = null;
	const flush = () => {
		if (turn === null) return;
		const hasCall = turn.content.some((part) => (part as { type: string }).type === "toolCall");
		out.push({ draft: { kind: "pi.assistant", model: [assistantMessage(turn.content, model, hasCall, turn.timestamp)] }, lines: turn.lines });
		turn = null;
	};
	records.forEach((record, index) => {
		const line = start + index;
		const payload = record.payload ?? {};
		const timestamp = Date.parse(String(record.timestamp)) || 0;
		if (record.type === "turn_context" && typeof payload.model === "string") model = payload.model;
		const part = record.type === "response_item" ? assistantPart(payload, toolNames) : null;
		if (part !== null) {
			turn ??= { content: [], lines: 0, timestamp };
			turn.content.push(part);
			turn.lines += 1;
			return;
		}
		flush();
		out.push({ draft: otherDraft(record, line, timestamp, decisions, toolNames), lines: 1 });
	});
	flush();
	return out;
}

/** The pi assistant content part an assistant-side response item becomes, or null for any other record. */
function assistantPart(payload: Record<string, unknown>, toolNames: Map<string, string>): unknown | null {
	switch (payload.type) {
		case "reasoning": {
			const summary = Array.isArray(payload.summary) ? (payload.summary as Part[]).map((p) => p.text ?? "").join("\n\n") : "";
			// The whole reasoning item is the replay signature, as pi-ai's OpenAI Responses adapter stores it.
			return { type: "thinking", thinking: summary, thinkingSignature: JSON.stringify(payload), redacted: summary.length === 0 };
		}
		case "message":
			return payload.role === "assistant" ? { type: "text", text: partsText(payload.content) } : null;
		case "function_call":
		case "custom_tool_call":
		case "local_shell_call": {
			const id = String(payload.call_id ?? payload.id ?? "");
			const name = String(payload.name ?? (payload.type === "local_shell_call" ? "local_shell" : "tool"));
			toolNames.set(id, name);
			return { type: "toolCall", id, name, ...toolArguments(payload) };
		}
		default:
			return null;
	}
}

/** Tool-call arguments: JSON for function calls, the raw input for custom tools, the action for local shell. */
function toolArguments(payload: Record<string, unknown>): { arguments: Record<string, unknown>; argumentsError?: string } {
	if (payload.type === "custom_tool_call") return { arguments: { input: payload.input ?? "" } };
	if (payload.type === "local_shell_call") return { arguments: (payload.action ?? {}) as Record<string, unknown> };
	const raw = String(payload.arguments ?? "{}");
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return { arguments: parsed as Record<string, unknown> };
	} catch {
		// fall through: the model sent text that is not a JSON object, which pi-ai records as argumentsError
	}
	return { arguments: {}, argumentsError: `arguments were not a JSON object: ${raw.slice(0, 2000)}` };
}

/** Entry for a record that is not assistant-side: a user message, a tool output, or a data-only record. */
function otherDraft(
	record: CodexRecord,
	line: number,
	timestamp: number,
	decisions: ReadonlyMap<number, UserDecision>,
	toolNames: ReadonlyMap<string, string>,
): EntryDraft {
	const payload = record.payload ?? {};
	const decision = decisions.get(line);
	if (decision?.verdict === "typed") {
		return { kind: "pi.user", model: [{ role: "user", content: piContent(payload.content), timestamp } as never] };
	}
	if (decision !== undefined) return { kind: "throughline.carried-injected", data: { line, decision, record } as never };
	const type = record.type === "response_item" ? payload.type : undefined;
	if (type === "function_call_output" || type === "custom_tool_call_output" || type === "local_shell_call_output") {
		const id = String(payload.call_id ?? "");
		const message = { role: "toolResult", toolCallId: id, toolName: toolNames.get(id) ?? "tool", content: piContent(payload.output), isError: false, timestamp };
		return { kind: "pi.tool-result", model: [message as never], data: { diagnostics: [] } };
	}
	return { kind: "throughline.carried-record", data: { line, record } as never };
}

/** Codex content (a string or input_text / output_text / input_image parts) as pi text and image parts. */
function piContent(content: unknown): { type: string; text?: string; data?: string; mimeType?: string }[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (!Array.isArray(content)) return [{ type: "text", text: JSON.stringify(content ?? "") }];
	return (content as Part[]).map((part) => {
		if (part.type === "input_image" && typeof part.image_url === "string") {
			const match = /^data:([^;]+);base64,(.*)$/s.exec(part.image_url);
			if (match !== null) return { type: "image", mimeType: match[1]!, data: match[2]! };
			return { type: "text", text: `[image: ${part.image_url}]` };
		}
		return { type: "text", text: part.text ?? "" };
	});
}

/** The text of Codex content parts, joined. */
function partsText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return (content as Part[]).flatMap((part) => (typeof part.text === "string" ? [part.text] : [])).join("\n");
}

/** A carried Codex assistant message; usage is zero because Codex reports it per response in separate records. */
function assistantMessage(content: unknown[], model: string, hasCall: boolean, timestamp: number): never {
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const message = { role: "assistant", content, api: "openai-responses", provider: "openai-codex", model, usage: zero, stopReason: hasCall ? "toolUse" : "stop", timestamp };
	// A carried message is plain data checked by Durable's own entry rules; the cast only names its kind.
	return message as never;
}

/** The tower broker's JEV route: no credential on this machine, the tower holds the upstream key. */
export const JEV_BROKER_URL = "http://100.96.34.116:19445/v1/jev-capability";

const BATCH = 16;
const EXCERPT = 6000;

/** A TypedClassifier that asks the tower broker, BATCH messages per call, one noul question per message. */
export function brokerClassifier(url: string, requestPrefix: string): TypedClassifier {
	return async (texts) => {
		const probabilities: (number | null)[] = [];
		const requestIds: string[] = [];
		for (let at = 0; at < texts.length; at += BATCH) {
			const batch = texts.slice(at, at + BATCH);
			const requestId = `${requestPrefix}-${at / BATCH}`;
			const state: Record<string, { text: string }> = {};
			const questions: Record<string, { type: "noul"; instructions: string }> = {};
			batch.forEach((text, index) => {
				state[`r${index}`] = { text: text.slice(0, EXCERPT) };
				questions[`r${index}`] = { type: "noul", instructions: TYPED_QUESTION.replace("`record.text`", `\`record.r${index}.text\``) };
			});
			requestIds.push(requestId);
			const answers = await askBroker(url, requestId, { record: state }, questions);
			batch.forEach((_, index) => {
				const answer = answers?.[`r${index}`];
				probabilities.push(typeof answer?.noul === "number" ? answer.noul : null);
			});
		}
		return { probabilities, requestIds };
	};
}

/** One jev.evaluate call; null when the broker did not deliver, so the caller records the message as unanswered. */
async function askBroker(
	url: string,
	requestId: string,
	state: unknown,
	questions: unknown,
): Promise<Record<string, { noul?: number }> | null> {
	try {
		const response = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ schema: "admin-capability-broker.request.v1", request_id: requestId, operation: "jev.evaluate", state, questions }),
			signal: AbortSignal.timeout(60_000),
		});
		const body = (await response.json()) as { state?: string; result?: { answers?: Record<string, { noul?: number }> } };
		return body.state === "DELIVERED" ? (body.result?.answers ?? null) : null;
	} catch {
		return null;
	}
}
