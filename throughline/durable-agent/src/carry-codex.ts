// Carries a Codex rollout file (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl) into a Durable conversation, so a Codex
// thread moved onto Pi Durable keeps its history. Codex response items become the same Durable entries carry.ts writes
// for stock Pi sessions: user messages become pi.user, a run of assistant-side items (reasoning, assistant text, tool
// calls) becomes one pi.assistant, and each tool output becomes pi.tool-result, images included. Messages between Codex
// agents (agent_message) stay in model context, marked. A Codex compaction starts a new Durable context holding the
// replacement history Codex itself resumed from. User-role text judged not typed by a person (a runtime prefix rule or
// one JEV question per message) stays in model context with a visible mark; the verdict only chooses the mark. Only
// text Pi supplies again itself (developer-role prompts, AGENTS.md, environment context) stays data-only.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord";
import type { Conversation, EntryDraft, Harness } from "@earendil-works/pi-durable";
import { CarriedDoc, type CarrySummary } from "./carry.ts";

/** How one user-role message was classified, and by what. */
export type UserDecision = {
	line: number;
	/**
	 * `typed` reaches the model as a user message; `injected` reaches it with a visible mark; `resupplied` stays
	 * data-only because Pi supplies the same text again itself.
	 */
	verdict: "typed" | "injected" | "resupplied";
	by: "developer-role" | "resupplied-by-pi" | "runtime-prefix" | "opening-task" | "jev" | "jev-unavailable";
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
	/** This seat's Codex agent path ("/root" for a top-level seat) and the thread it was forked from, if any. */
	seat: { agentPath: string; forkedFrom: string | null };
	/** Source lines each Durable kind accounts for; their total equals the lines carried this time. */
	sourceLines: Record<string, number>;
	/** Codex compactions carried as a new Durable context, with the replacement history items each brought in. */
	compactions: { line: number; replacementItems: number }[];
	/** A final line with no newline is a line Codex is still writing; it is left for the next carry. */
	tornLastLine: boolean;
	decisions: UserDecision[];
	/** `unanswered`: messages JEV gave no answer for (broker down or not delivered); they stay unmarked in context. */
	jev: { threshold: number; question: string; requestIds: string[]; unanswered: number };
};

/** JEV's answer at or above this labels a user-role message as typed; the same threshold the Claude carry uses. */
export const TYPED_THRESHOLD = 0.35;

/** The one JEV question, asked once per message the prefix rules cannot place. */
export const TYPED_QUESTION =
	"Is `record.text` a message a person typed to the coding agent, rather than text injected by the agent runtime, a hook, a scheduler, or relayed from another agent?";

/** The visible mark on user-role text judged not typed by a person; the text itself follows unchanged. */
export function injectedMark(decision: UserDecision): string {
	if (decision.probability !== null) return `[carried: JEV p(typed by a person)=${decision.probability.toFixed(2)}; may be software-generated]\n`;
	return `[carried: runtime text (rule ${decision.rule ?? decision.by}); not typed by a person]\n`;
}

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
	const lines = bytes
		.toString("utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0);
	// Codex appends to a live seat's rollout; a last line with no newline may be half written.
	const tornLastLine = bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a && lines.length > 0;
	if (tornLastLine) lines.pop();
	const records = lines.map((line) => JSON.parse(line) as CodexRecord);
	const seat = seatOf(records);
	const state0 = await harness.commit(async (tx) => ({ ...(await tx.doc(CarriedDoc)) }), context);
	let start = 0;
	if (state0.path === path && state0.lastSourceId !== null) start = Number(state0.lastSourceId) + 1;
	const pending = records.slice(start);
	const items = expand(pending, start);
	const { decisions, requestIds } = await decideUsers(items, start, seat, classify);
	const drafts = toDrafts(items, decisions, seat.agentPath);
	const carried: Record<string, number> = {};
	const sourceLines: Record<string, number> = {};
	await harness.commit(async (tx) => {
		const state = await tx.doc(CarriedDoc);
		for (const { draft, lines: count } of drafts) {
			await tx.appendEntry(conversation.id, draft);
			carried[draft.kind] = (carried[draft.kind] ?? 0) + 1;
			sourceLines[draft.kind] = (sourceLines[draft.kind] ?? 0) + count;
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
		seat,
		sourceLines,
		compactions: items.flatMap((item) => (item.compaction !== undefined ? [{ line: item.line, replacementItems: item.compaction }] : [])),
		tornLastLine,
		decisions: [...decisions.values()],
		jev: { threshold: TYPED_THRESHOLD, question: TYPED_QUESTION, requestIds, unanswered: [...decisions.values()].filter((d) => d.by === "jev-unavailable").length },
	};
	writeFileSync(join(storeDir, "carried-from.json"), `${JSON.stringify(summary, null, 2)}\n`);
	return summary;
}

type CodexRecord = { timestamp?: string; type?: string; payload?: Record<string, unknown> };
type Part = { type?: string; text?: string; image_url?: string; encrypted_content?: string };
type Planned = { draft: EntryDraft; lines: number };
/**
 * One record to carry. A source line is one item; a `compacted` line becomes a marker item (`compaction` set to the
 * replacement item count) followed by one item per replacement history entry, which account for no source line.
 */
type Item = { record: CodexRecord; line: number; lines: number; compaction?: number };

/** This seat's Codex agent path and fork origin, from its own session_meta (the first one in the file). */
function seatOf(records: readonly CodexRecord[]): CodexCarrySummary["seat"] {
	const meta = records.find((record) => record.type === "session_meta")?.payload ?? {};
	const spawn = (meta.source as { subagent?: { thread_spawn?: { agent_path?: string } } } | undefined)?.subagent?.thread_spawn;
	return { agentPath: spawn?.agent_path ?? "/root", forkedFrom: typeof meta.forked_from_id === "string" ? meta.forked_from_id : null };
}

/** Records as items to carry, with each Codex compaction expanded into its replacement history. */
function expand(records: readonly CodexRecord[], start: number): Item[] {
	return records.flatMap((record, index): Item[] => {
		const line = start + index;
		const history = record.type === "compacted" ? record.payload?.replacement_history : undefined;
		if (!Array.isArray(history)) return [{ record, line, lines: 1 }];
		// Codex resumes from replacement_history, not from the items before it; carrying it after a new-context marker
		// gives the model what Codex had, while the earlier entries stay in the store for forks at older turns.
		const replaced = history.map((payload) => ({ record: { timestamp: record.timestamp, type: "response_item", payload: payload as Record<string, unknown> }, line, lines: 0 }));
		return [{ record, line, lines: 1, compaction: history.length }, ...replaced];
	});
}

// Text Pi supplies again under its own name: AGENTS.md (Pi loads it), environment context and Codex's sandbox and
// permission instructions (Pi runs its own). Carrying them into context would give the model two copies, one stale.
const RESUPPLIED_PREFIXES = ["# AGENTS.md instructions", "<environment_context>", "<user_instructions>", "<INSTRUCTIONS>", "<permissions instructions>"];

// Runtime-made user-role text. It stays in context, marked: the seat acted on it.
const RUNTIME_PREFIXES = ["<turn_aborted>", "<subagent_notification>", "<skill>"];

/** Classify every user-role and developer-role message: structure first, JEV for the rest. */
async function decideUsers(
	items: readonly Item[],
	start: number,
	seat: CodexCarrySummary["seat"],
	classify: TypedClassifier,
): Promise<{ decisions: Map<number, UserDecision>; requestIds: string[] }> {
	const decisions = new Map<number, UserDecision>();
	const ask: { index: number; line: number; text: string }[] = [];
	// A subagent's task arrives as an agent_message (always in context); its first user-role text is forked parent
	// history, not its task. Only a top-level seat's fresh carry has an opening user message.
	let opening = start === 0 && seat.agentPath === "/root";
	items.forEach(({ record, line }, index) => {
		const payload = record.payload;
		if (record.type !== "response_item" || payload?.type !== "message") return;
		const text = partsText(payload.content);
		const excerpt = text.slice(0, 160);
		if (payload.role === "developer" || payload.role === "system") {
			decisions.set(index, { line, verdict: "resupplied", by: "developer-role", probability: null, excerpt });
			return;
		}
		if (payload.role !== "user") return;
		const trimmed = text.trimStart();
		const resupplied = RESUPPLIED_PREFIXES.find((prefix) => trimmed.startsWith(prefix));
		if (resupplied !== undefined) {
			decisions.set(index, { line, verdict: "resupplied", by: "resupplied-by-pi", probability: null, rule: resupplied, excerpt });
			return;
		}
		const runtime = RUNTIME_PREFIXES.find((prefix) => trimmed.startsWith(prefix));
		if (runtime !== undefined) {
			decisions.set(index, { line, verdict: "injected", by: "runtime-prefix", probability: null, rule: runtime, excerpt });
			return;
		}
		// The first message the prefix rules leave is the seat's task, whoever wrote it. Only a fresh carry has one.
		if (opening) {
			opening = false;
			decisions.set(index, { line, verdict: "typed", by: "opening-task", probability: null, excerpt });
			return;
		}
		ask.push({ index, line, text });
	});
	const { probabilities, requestIds } = ask.length > 0 ? await classify(ask.map((a) => a.text)) : { probabilities: [], requestIds: [] };
	ask.forEach(({ index, line, text }, at) => {
		const probability = probabilities[at] ?? null;
		const verdict = probability === null || probability >= TYPED_THRESHOLD ? "typed" : "injected";
		decisions.set(index, { line, verdict, by: probability === null ? "jev-unavailable" : "jev", probability, excerpt: text.slice(0, 160) });
	});
	return { decisions, requestIds };
}

type ToolCallRef = { id: string; name: string };

type Turn = { content: unknown[]; lines: number; timestamp: number; agentMessages: unknown[] };

/** The Durable entries for `items`, in order; assistant-side items between two other response items join one message. */
function toDrafts(items: readonly Item[], decisions: ReadonlyMap<number, UserDecision>, agentPath: string): Planned[] {
	const out: Planned[] = [];
	const calls = new Map<string, ToolCallRef>();
	let model = "unknown";
	let turn: Turn | null = null;
	// Event records Codex writes between a reasoning item and its call (item_completed and the like) do not end an
	// assistant run; they are appended right after it, so one response stays one assistant message.
	let deferred: Planned[] = [];
	const flush = () => {
		if (turn !== null) {
			const hasCall = turn.content.some((part) => (part as { type: string }).type === "toolCall");
			const data = turn.agentMessages.length > 0 ? { data: { agentMessages: turn.agentMessages } as never } : {};
			out.push({ draft: { kind: "pi.assistant", model: [assistantMessage(turn.content, model, hasCall, turn.timestamp)], ...data }, lines: turn.lines });
			turn = null;
		}
		out.push(...deferred);
		deferred = [];
	};
	items.forEach((item, index) => {
		const { record } = item;
		const payload = record.payload ?? {};
		const timestamp = Date.parse(String(record.timestamp)) || 0;
		if (record.type === "turn_context" && typeof payload.model === "string") model = payload.model;
		const part = record.type === "response_item" ? assistantPart(payload, calls, agentPath) : null;
		if (part !== null) {
			turn ??= { content: [], lines: 0, timestamp, agentMessages: [] };
			turn.content.push(part);
			turn.lines += item.lines;
			if (payload.type === "agent_message") turn.agentMessages.push(payload);
			return;
		}
		const planned = { draft: otherDraft(item, timestamp, decisions.get(index), calls, agentPath), lines: item.lines };
		if (turn !== null && record.type !== "response_item" && item.compaction === undefined) {
			deferred.push(planned);
			return;
		}
		flush();
		out.push(planned);
	});
	flush();
	return out;
}

/** The pi assistant content part an assistant-side response item becomes, or null for any other record. */
function assistantPart(payload: Record<string, unknown>, calls: Map<string, ToolCallRef>, agentPath: string): unknown | null {
	switch (payload.type) {
		case "reasoning": {
			const summary = Array.isArray(payload.summary) ? (payload.summary as Part[]).map((p) => p.text ?? "").join("\n\n") : "";
			// The whole reasoning item is the replay signature, as pi-ai's OpenAI Responses adapter stores it.
			return { type: "thinking", thinking: summary, thinkingSignature: JSON.stringify(payload), redacted: summary.length === 0 };
		}
		case "message": {
			if (payload.role !== "assistant") return null;
			// pi-ai's text signature: the item id and phase, so the item replays under its own id.
			const signature = typeof payload.id === "string" ? { textSignature: JSON.stringify({ v: 1, id: payload.id, ...(typeof payload.phase === "string" ? { phase: payload.phase } : {}) }) } : {};
			return { type: "text", text: partsText(payload.content), ...signature };
		}
		case "agent_message":
			return payload.author === agentPath ? { type: "text", text: agentMessageText(payload) } : null;
		case "function_call":
		case "custom_tool_call":
		case "local_shell_call": {
			const callId = String(payload.call_id ?? payload.id ?? "");
			const name = String(payload.name ?? (payload.type === "local_shell_call" ? "local_shell" : "tool"));
			// pi-ai's tool call id is `call_id|item_id`; it replays the item id (fc_/ctc_) that Responses pairs reasoning with.
			const id = typeof payload.id === "string" && payload.id !== callId ? `${callId}|${payload.id}` : callId;
			calls.set(callId, { id, name });
			const namespace = typeof payload.namespace === "string" ? { namespace: payload.namespace } : {};
			return { type: "toolCall", id, name, ...toolArguments(payload), ...namespace };
		}
		default:
			return null;
	}
}

/** A Codex inter-agent message as marked text: its plaintext header, and a note where Codex encrypted the payload. */
function agentMessageText(payload: Record<string, unknown>): string {
	const parts = Array.isArray(payload.content) ? (payload.content as Part[]) : [];
	const encrypted = parts.filter((part) => part.type === "encrypted_content").reduce((sum, part) => sum + String(part.encrypted_content ?? "").length, 0);
	const body = [partsText(payload.content)];
	if (encrypted > 0) body.push(`[payload encrypted by Codex (${encrypted} bytes), kept in this entry's data; only an OpenAI Codex model can read it]`);
	return `<carried-agent-message author="${String(payload.author ?? "")}" recipient="${String(payload.recipient ?? "")}">\n${body.join("\n")}\n</carried-agent-message>`;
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

/** Entry for an item that is not assistant-side: a compaction marker, a user or agent message, a tool output, or data. */
function otherDraft(
	item: Item,
	timestamp: number,
	decision: UserDecision | undefined,
	calls: ReadonlyMap<string, ToolCallRef>,
	agentPath: string,
): EntryDraft {
	const { record, line } = item;
	const payload = record.payload ?? {};
	if (item.compaction !== undefined) {
		// A new context starts here: the marker first, then the replacement history Codex resumed from.
		const text = `[carried: Codex compacted the conversation here (source line ${line}); the ${item.compaction} items after this are the history Codex resumed from]`;
		return { kind: "pi.compaction", head: "self", model: [{ role: "user", content: [{ type: "text", text }], timestamp } as never], data: { reason: "threshold", codex: { line, record } } as never };
	}
	if (decision?.verdict === "typed") {
		return { kind: "pi.user", model: [{ role: "user", content: piContent(payload.content), timestamp } as never], data: { line, decision } as never };
	}
	if (decision?.verdict === "injected") {
		const content = [{ type: "text", text: injectedMark(decision) }, ...piContent(payload.content)];
		return { kind: "pi.user", model: [{ role: "user", content, timestamp } as never], data: { line, decision } as never };
	}
	if (decision !== undefined) return { kind: "throughline.carried-injected", data: { line, decision, record } as never };
	const type = record.type === "response_item" ? payload.type : undefined;
	if (type === "agent_message" && payload.author !== agentPath) {
		return { kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: agentMessageText(payload) }], timestamp } as never], data: { line, agentMessage: payload } as never };
	}
	if (type === "function_call_output" || type === "custom_tool_call_output" || type === "local_shell_call_output") {
		// Durable pairs a result with its call by the full pi id, so the result takes the id its call was given.
		const call = calls.get(String(payload.call_id ?? ""));
		const message = { role: "toolResult", toolCallId: call?.id ?? String(payload.call_id ?? ""), toolName: call?.name ?? "tool", content: piContent(payload.output), isError: false, timestamp };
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
	return (content as Part[]).flatMap((part) => (typeof part.text === "string" && part.text.length > 0 ? [part.text] : [])).join("\n");
}

/**
 * A carried Codex assistant message, stamped as pi-ai's openai-codex provider writes its own (api
 * openai-codex-responses), so a continuation on the same Codex model replays its encrypted reasoning. Codex model slugs
 * in turn_context are the catalog ids. Usage is zero because Codex reports it per response in separate records.
 */
function assistantMessage(content: unknown[], model: string, hasCall: boolean, timestamp: number): never {
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const message = { role: "assistant", content, api: CODEX_API, provider: CODEX_PROVIDER, model, usage: zero, stopReason: hasCall ? "toolUse" : "stop", timestamp };
	// A carried message is plain data checked by Durable's own entry rules; the cast only names its kind.
	return message as never;
}

/** pi-ai's provider and api names for the OpenAI Codex subscription models (packages/ai/src/api/openai-codex-responses.ts). */
export const CODEX_PROVIDER = "openai-codex";
export const CODEX_API = "openai-codex-responses";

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
			// The texts' hash is in the id, so a re-run or an incremental re-carry never reuses an id for other texts.
			const requestId = `${requestPrefix}-${createHash("sha256").update(batch.join("\u0000")).digest("hex").slice(0, 12)}`;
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
