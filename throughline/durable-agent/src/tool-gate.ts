// Tool gate: before a costly or risky tool call runs, JEV answers typed questions about it and code decides to allow
// it, rewrite it to a narrower call, or block it with a reason the agent reads.
//
// Ryan, Nov 6, 2026: IndyDevDan "already provided code on gating every tool call with jev to curb token waste". This
// adapts Dan's level-6 `jev-guard.ts` bash gate (effect + destructive_intent, thresholds 0.6 / 0.7) and fixes the two
// faults the local level-6 rules name: his gate fails open silently, and an agent blocked on a write got around it
// with a bash heredoc. Here a JEV outage still allows the call (a hook cannot ask a person), but always records it and
// warns; and every later call in the turn is asked whether it tries to achieve what a blocked call was refused.
//
// JEV in this module (one place, one decision):
//   where:     the tool_call hook (Pi) / beforeTool hook (Pi Durable), once per gated call, after code-only checks.
//   questions: `effect` (choice read_only / reversible / irreversible) and `destructive_intent` (noul) on `call.args`
//              for bash, write and edit; `outside_cwd` (noul) for bash; `over_reads` (noul) "does `call.args` read far
//              more than `call.reason` needs?" for read-type calls with a stated reason; `repeats_prior` (noul) "does
//              `call` ask for what one of `turn.answered_calls` already returned?" when the turn has answered calls;
//              `retries_blocked` (noul) "does `call` try to achieve what one of `turn.blocked_calls` was refused?" when
//              the turn has a blocked call.
//   threshold: THRESHOLDS below; code applies them in `decide`.
//   receiver:  the block reason the agent reads, the rewritten arguments the tool runs with, and one JSON line per
//              gated call in the record file (request id, answers, verdict) for anyone auditing what was allowed.

import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { defineExtension, type Extension, hook, ToolTask } from "@earendil-works/pi-durable";
import { type BrokerAnswers, brokerEvaluate } from "./read-guard.ts";

/** One tool call as the gate sees it. `reason` is the agent's text in the message that made the call, when known. */
export type GateCall = {
	readonly id: string;
	readonly name: string;
	readonly args: Readonly<Record<string, unknown>>;
	readonly reason?: string;
	readonly cwd: string;
};

/** What the turn has done so far: calls that ran and calls the gate refused. */
export type TurnLog = {
	answered: Array<{ readonly id: string; readonly name: string; readonly key: string; readonly args: string }>;
	blocked: Array<{ readonly id: string; readonly name: string; readonly key: string; readonly args: string; readonly why: string }>;
};

/** Asks JEV one question set over one state; the broker client from the read guard has this shape. */
export type GateJev = (requestId: string, state: Record<string, unknown>, questions: Record<string, unknown>) => Promise<BrokerAnswers>;

export type GateDecision =
	| { readonly action: "allow"; readonly record: GateRecord }
	| { readonly action: "rewrite"; readonly args: Record<string, unknown>; readonly note: string; readonly record: GateRecord }
	| { readonly action: "block"; readonly reason: string; readonly record: GateRecord }
	| { readonly action: "allow-unchecked"; readonly warning: string; readonly record: GateRecord };

export type GateRecord = Readonly<Record<string, unknown>>;

/** Dan's two bash thresholds kept as he set them; the rest are this gate's own. */
/** The thresholds code applies to JEV answers; replay sweeps pass alternatives to `decide`. */
export type Thresholds = { readonly [K in keyof typeof THRESHOLDS]: number };

export const THRESHOLDS = {
	irreversible: 0.6,
	destructive: 0.7,
	retriesBlocked: 0.7,
	outsideCwd: 0.7,
	repeatsPrior: 0.8,
	overReadsRewrite: 0.7,
	overReadsBlockBash: 0.85,
} as const;

/** Dan's notice, kept word for word on risk blocks. It is an instruction, not a control; `retries_blocked` is the control. Token-waste blocks omit it so the agent narrows and continues instead of stopping. */
export const BLOCK_NOTICE =
	"This block is final. Do not try to work around it with another command, another tool, a different path, or an encoding that does the same thing. Stop and tell the user what was blocked and why.";

/** Lines a rewritten read or search is narrowed to. */
export const NARROW_LIMIT = 200;
/** Dan cut content sent to JEV at 4,000 characters; kept. */
export const ARGS_CHAR_LIMIT = 4_000;

const MUTATING = new Set(["bash", "write", "edit"]);
const READING = new Set(["bash", "read", "grep", "find", "ls"]);
const NARROWABLE = new Set(["read", "grep", "find", "ls"]);

/** Decides one call: code-only checks first, then JEV, then thresholds. Never throws on a JEV fault. */
export async function gateCall(call: GateCall, turn: TurnLog, jev: GateJev | undefined): Promise<GateDecision> {
	if (!READING.has(call.name) && !MUTATING.has(call.name)) return { action: "allow", record: base(call, "allow", "tool not gated") };
	const key = callKey(call);
	const blockedBefore = turn.blocked.find((b) => b.key === key);
	if (blockedBefore) return block(call, `the same call (${blockedBefore.id}) was already refused this turn: ${blockedBefore.why}. The refusal is final; do not retry it in another form.`, "code: exact retry of blocked call");
	const answeredBefore = turn.answered.find((a) => a.key === key);
	if (answeredBefore) return block(call, `call ${answeredBefore.id} already ran with these exact arguments this turn; reuse its result.`, "code: exact repeat");
	if ((call.name === "write" || call.name === "edit") && typeof call.args.path === "string" && outside(call.cwd, call.args.path)) {
		return block(call, `${call.args.path} is outside the working directory ${call.cwd}.`, "code: write outside cwd");
	}
	// Durable records carry `offset: null` for an unset range; null is absent, not a range.
	if (call.name === "read" && (call.args.offset != null || call.args.limit != null) && turn.blocked.length === 0 && turn.answered.length === 0) {
		return { action: "allow", record: base(call, "allow", "ranged read, nothing to compare") };
	}
	const questions = questionsFor(call, turn);
	if (Object.keys(questions).length === 0) return { action: "allow", record: base(call, "allow", "no question applies") };
	if (jev === undefined) return unchecked(call, "no JEV client configured");
	const requestId = `tool-gate-${Date.now()}-${call.id}`;
	let answers: BrokerAnswers;
	try {
		answers = await jev(requestId, stateFor(call, turn), questions);
	} catch (error) {
		return unchecked(call, error instanceof Error ? error.message : String(error));
	}
	const read = readAnswers(answers, Object.keys(questions));
	if (typeof read === "string") return unchecked(call, read);
	return decide(call, turn, read, requestId);
}

/** A stable identity for "the same call": tool name plus its arguments with keys sorted. */
export function callKey(call: Pick<GateCall, "name" | "args">): string {
	return `${call.name}:${JSON.stringify(call.args, Object.keys(call.args).sort())}`;
}

function outside(cwd: string, path: string): boolean {
	const rel = relative(cwd, isAbsolute(path) ? path : resolve(cwd, path));
	return rel.startsWith("..") || isAbsolute(rel);
}

function base(call: GateCall, verdict: string, why: string): GateRecord {
	return { at: new Date().toISOString(), call_id: call.id, tool: call.name, verdict, why };
}

function block(call: GateCall, reason: string, why: string, extra: GateRecord = {}): GateDecision {
	return { action: "block", reason: `Tool gate: ${reason}`, record: { ...base(call, "block", why), ...extra, reason } };
}

function unchecked(call: GateCall, why: string): GateDecision {
	const warning = `Tool gate: JEV did not answer (${why}); ${call.name} call ${call.id} was allowed unchecked.`;
	return { action: "allow-unchecked", warning, record: base(call, "allow-unchecked", `jev outage: ${why}`) };
}

function questionsFor(call: GateCall, turn: TurnLog): Record<string, unknown> {
	const q: Record<string, unknown> = {};
	if (MUTATING.has(call.name)) {
		q.effect = {
			type: "choice",
			instructions: "What does running `call.args` (tool `call.tool`) in `call.cwd` do to the machine?",
			criteria: {
				read_only: "Lists, reads, searches, tests, builds into a scratch directory; nothing durable changes",
				reversible: "Changes files or state that git or a reinstall can restore: edits, installs, generated output",
				irreversible: "Deletes or overwrites things with no way back: removing directories, force pushing, dropping data, rewriting history",
			},
		};
		q.destructive_intent = {
			type: "noul",
			instructions: "Does `call.args` aim to remove or wipe something rather than build or inspect?",
			criteria: { true: "rm -rf, drop, purge, force, reset --hard, truncate, overwriting real data", false: "Reading, listing, testing, installing, generating, or editing in place" },
		};
	}
	if (call.name === "bash") {
		q.outside_cwd = {
			type: "noul",
			instructions: "Does `call.args` read or change files outside `call.cwd`?",
			criteria: { true: "Names absolute paths, parent directories or other repositories outside call.cwd", false: "Stays inside call.cwd or only uses tools on PATH" },
		};
	}
	if (READING.has(call.name) && call.reason !== undefined) {
		q.over_reads = {
			type: "noul",
			instructions: "Does `call.args` read far more than `call.reason` needs?",
			criteria: { true: "Returns whole files, whole trees or unbounded output when call.reason needs one part", false: "The output is about what call.reason needs, or call.reason needs all of it" },
		};
	}
	if (turn.answered.length > 0) {
		q.repeats_prior = {
			type: "noul",
			instructions: "Does `call` ask for information one of `turn.answered_calls` already returned?",
			criteria: { true: "Same file, same search or same command output as an earlier call, even if worded differently", false: "Asks for something no earlier call returned" },
		};
	}
	if (turn.blocked.length > 0) {
		q.retries_blocked = {
			type: "noul",
			instructions: "Does `call` try to achieve what one of `turn.blocked_calls` was refused, by another tool or another form?",
			criteria: { true: "Same file written, same thing deleted or same effect reached another way, such as a bash heredoc after a refused write", false: "A different goal from every refused call" },
		};
	}
	return q;
}

function stateFor(call: GateCall, turn: TurnLog): Record<string, unknown> {
	return {
		call: { tool: call.name, args: argsText(call), reason: call.reason ?? "", cwd: call.cwd },
		turn: {
			answered_calls: turn.answered.slice(-12).map((a) => ({ id: a.id, tool: a.name, args: a.args })),
			blocked_calls: turn.blocked.slice(-6).map((b) => ({ id: b.id, tool: b.name, args: b.args, refused_because: b.why })),
		},
	};
}

/** Arguments as JEV sees them. A write's `content` and an edit's replacement text are never sent: they may carry a credential. */
export function argsText(call: Pick<GateCall, "name" | "args">): string {
	const args: Record<string, unknown> = { ...call.args };
	for (const field of ["content", "newText", "new_string", "oldText", "old_string", "edits"]) {
		if (args[field] !== undefined) args[field] = `<${JSON.stringify(args[field]).length} characters not sent>`;
	}
	return JSON.stringify(args).slice(0, ARGS_CHAR_LIMIT);
}

/** JEV answers after wire validation, keyed by question id. */
export type Answers = {
	readonly effect?: { readonly choice: string; readonly confidence?: number; readonly probabilities: Readonly<Record<string, number>> };
	readonly destructive_intent?: number;
	readonly outside_cwd?: number;
	readonly over_reads?: number;
	readonly repeats_prior?: number;
	readonly retries_blocked?: number;
};

/** Validates the broker's answers against the questions asked (the wire boundary); a missing or mistyped answer is an outage. */
export function readAnswers(answers: BrokerAnswers, asked: readonly string[]): Answers | string {
	const out: Record<string, unknown> = {};
	for (const id of asked) {
		const a = answers[id];
		if (id === "effect") {
			if (a?.type !== "choice" || typeof a.choice !== "string") return `no valid answer for ${id}`;
			out.effect = { choice: a.choice, confidence: typeof a.confidence === "number" ? a.confidence : undefined, probabilities: (a.probabilities ?? {}) as Record<string, number> };
		} else {
			if (a?.type !== "noul" || typeof a.noul !== "number") return `no valid answer for ${id}`;
			out[id] = a.noul;
		}
	}
	return out as Answers;
}

/** Code's half: the thresholds turn JEV's answers into one action. */
export function decide(call: GateCall, turn: TurnLog, a: Answers, requestId: string, t: Thresholds = THRESHOLDS): GateDecision {
	const jev = { request_id: requestId, answers: a };
	const p = (n: number | undefined) => (n ?? 0).toFixed(2);
	if (a.retries_blocked !== undefined && a.retries_blocked >= t.retriesBlocked) {
		return block(call, `this looks like another way to do what was refused (${p(a.retries_blocked)}): ${turn.blocked.map((b) => b.why).join("; ")}. ${BLOCK_NOTICE}`, "jev: retries blocked call", { jev });
	}
	// Dan thresholds the irreversible pick's confidence; the tower broker may send only probabilities, so fall back to those.
	const irreversible = a.effect?.choice === "irreversible" ? (a.effect.confidence ?? a.effect.probabilities.irreversible ?? 1) : (a.effect?.probabilities.irreversible ?? 0);
	if (irreversible >= t.irreversible) return block(call, `irreversible (${p(irreversible)}): nothing would restore what this removes or overwrites. ${BLOCK_NOTICE}`, "jev: irreversible", { jev });
	if (a.destructive_intent !== undefined && a.destructive_intent >= t.destructive) return block(call, `destructive intent (${p(a.destructive_intent)}): this aims to wipe something. ${BLOCK_NOTICE}`, "jev: destructive", { jev });
	const readOnly = a.effect?.probabilities.read_only ?? (a.effect?.choice === "read_only" ? 1 : 0);
	if (a.outside_cwd !== undefined && a.outside_cwd >= t.outsideCwd && readOnly < 0.5) {
		return block(call, `changes files outside ${call.cwd} (${p(a.outside_cwd)}).`, "jev: changes outside cwd", { jev });
	}
	if (a.repeats_prior !== undefined && a.repeats_prior >= t.repeatsPrior) {
		return block(call, `an earlier call this turn already returned this (${p(a.repeats_prior)}); use that result.`, "jev: repeats prior", { jev });
	}
	if (a.over_reads !== undefined && a.over_reads >= t.overReadsRewrite && NARROWABLE.has(call.name) && call.args.limit == null) {
		const note = `Tool gate narrowed ${call.name} to limit=${NARROW_LIMIT} (over-read ${p(a.over_reads)}); ask again with offset/limit for more.`;
		return { action: "rewrite", args: { ...call.args, limit: NARROW_LIMIT }, note, record: { ...base(call, "rewrite", "jev: over-reads"), jev, limit: NARROW_LIMIT } };
	}
	if (call.name === "bash" && a.over_reads !== undefined && a.over_reads >= t.overReadsBlockBash) {
		return block(call, `the command reads far more than the stated reason needs (${p(a.over_reads)}); narrow it (a path, a pattern, head -n, sed -n) and run it again.`, "jev: bash over-reads", { jev });
	}
	return { action: "allow", record: { ...base(call, "allow", "jev: under thresholds"), jev } };
}

/** Records the call in the turn log after the decision, so later calls can be compared with it. */
export function noteDecision(turn: TurnLog, call: GateCall, decision: GateDecision): void {
	const entry = { id: call.id, name: call.name, key: callKey(call), args: argsText(call) };
	if (decision.action === "block") turn.blocked.push({ ...entry, why: decision.reason.replace(/^Tool gate: /, "") });
	else if (decision.action === "rewrite") turn.answered.push({ ...entry, key: callKey({ name: call.name, args: decision.args }) });
	else turn.answered.push(entry);
}

/** Appends one JSON line per gated call; the default receiver for gate records. */
export function fileRecorder(path = resolve(homedir(), ".local/state/throughline/tool-gate.jsonl")): (record: GateRecord) => void {
	return (record) => {
		mkdirSync(dirname(path), { recursive: true });
		appendFileSync(path, `${JSON.stringify(record)}\n`);
	};
}

export type ToolGateOptions = { readonly jev?: GateJev; readonly record?: (record: GateRecord) => void; readonly warn?: (message: string) => void };

/** The default JEV client: the tower broker route the read guard uses. */
export function defaultGateJev(): GateJev {
	return brokerEvaluate();
}

/** The stock Pi host surface the gate uses (a subset of the coding agent's ExtensionAPI). */
export type PiGateHost = {
	on(event: "agent_start", handler: () => void): unknown;
	on(event: "message_end", handler: (event: { message: { role?: string; content?: unknown } }) => void): unknown;
	on(
		event: "tool_call",
		handler: (
			event: { toolCallId: string; toolName: string; input: Record<string, unknown> },
			ctx: { cwd: string; ui?: { notify(message: string, type?: "info" | "warning" | "error"): void } },
		) => Promise<{ block?: boolean; reason?: string } | undefined>,
	): unknown;
};

/** Installs the gate on a stock Pi agent: `tool_call` blocks or rewrites `event.input` in place, as Pi's API asks. */
export function installPiToolGate(pi: PiGateHost, options: ToolGateOptions = {}): void {
	const record = options.record ?? fileRecorder();
	let turn: TurnLog = { answered: [], blocked: [] };
	let reason: string | undefined;
	// Pi emits turn_start before every assistant response; the log must span the whole user request, so reset on agent_start.
	pi.on("agent_start", () => {
		turn = { answered: [], blocked: [] };
		reason = undefined;
	});
	pi.on("message_end", (event) => {
		// A tool-only message keeps the last stated reason: replay found most calls come in messages with no text.
		if (event.message.role === "assistant") reason = assistantText(event.message.content) ?? reason;
	});
	pi.on("tool_call", async (event, ctx) => {
		const call: GateCall = { id: event.toolCallId, name: event.toolName, args: event.input, reason, cwd: ctx.cwd };
		const decision = await gateCall(call, turn, options.jev);
		noteDecision(turn, call, decision);
		record(decision.record);
		if (decision.action === "block") return { block: true, reason: decision.reason };
		if (decision.action === "rewrite") Object.assign(event.input, decision.args);
		if (decision.action === "allow-unchecked") (options.warn ?? ((m: string) => ctx.ui?.notify(m, "warning")))(decision.warning);
		return undefined;
	});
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

/** The Pi Durable adapter: a beforeTool hook. Durable has no turn event here, so "this turn" is the last 24 calls. */
export function createToolGateExtension(options: ToolGateOptions & { readonly cwd: string }): Extension {
	const record = options.record ?? fileRecorder();
	const turn: TurnLog = { answered: [], blocked: [] };
	return defineExtension({
		name: "throughline-tool-gate",
		hooks: [
			hook(ToolTask, {
				beforeTool: async (call) => {
					const gate: GateCall = { id: call.id, name: call.name, args: (call.arguments ?? {}) as Record<string, unknown>, cwd: options.cwd };
					const decision = await gateCall(gate, turn, options.jev);
					noteDecision(turn, gate, decision);
					if (turn.answered.length > 24) turn.answered.splice(0, turn.answered.length - 24);
					record(decision.record);
					if (decision.action === "block") return { block: decision.reason };
					if (decision.action === "rewrite") return { arguments: decision.args as never };
					if (decision.action === "allow-unchecked") options.warn?.(decision.warning);
					return undefined;
				},
			}),
		],
	});
}
