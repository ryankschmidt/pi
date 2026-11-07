#!/usr/bin/env node
// Turn map of a Pi Durable store, so a fork point is chosen by meaning rather than by scrolling.
//   node src/turn-map.ts <store dir> [--out <dir>] [--fork-for "<task>"] [--conversation <id>] [--no-jev]
// Opens <store dir>/store.sqlite read-only and lists every user turn, grouped by conversation: its entry id (the same
// EntryId that `conversation.fork(at)`, the agent program's `fork`/`forkBefore` calls and `--carry-from-durable --upto`
// take), time, the first 400 characters of the user text, the assistant reply length and tool-call count of the turn.
// Conversations are named the way Dan's durable-pi backend names them (dpi-backend src/store.ts agentRef): "Main" for
// conversation 1, "Fork #n" for a conversation with a parent, "Subagent #n" for an owned one, "Root #n" otherwise.
// JEV answers every question twice, in two separate batched calls, so run-to-run spread is measured, not assumed: what
// each turn starts or decides (a fixed choice) and whether it leaves assigned work unfinished (noul); with --fork-for,
// also whether the turn is a good fork point for the task and whether its user message works on the task. Code reads
// each pair against its threshold: both on one side and outside the margin is a reading; otherwise it is "uncertain".
// A turn is recommended as a fork point only when JEV says its user message works on the task; a recommendation that
// rests on, or could be moved by, an uncertain reading is marked uncertain with the candidate entries. A malformed or
// missing JEV answer throws; no answer becomes a default. Writes Turn-Map.json and Turn-Map.html into --out (default
// the current directory). store.sqlite content is never written; SQLite may create its -wal/-shm side files.

import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export type Turn = {
	/** Durable EntryId of the user entry. `forkBefore(entryId)` re-asks this turn on a fresh branch. */
	entryId: number;
	/** Last entry of the turn (before the next user entry). `fork(endEntryId)` keeps this turn's whole exchange. */
	endEntryId: number;
	conversationId: number;
	/** Position of the turn among its own conversation's turns, from 0. */
	index: number;
	timestamp: string | null;
	userText: string;
	userTextLength: number;
	imageCount: number;
	replyLength: number;
	toolCallCount: number;
	entryCount: number;
	/** Last 600 characters of the turn's final assistant text: what the agent said it did. Input to JEV only. */
	replyTail: string;
};

export type ConversationKind = "root" | "fork" | "subagent";

/** One conversation of the store, named as Dan's durable-pi backend names it. */
export type ConversationInfo = {
	id: number;
	kind: ConversationKind;
	name: string;
	/** Fork source conversation and the inclusive entry it forked at. */
	parentId?: number;
	forkedAt?: number;
	/** Creator conversation of an owned (subagent) conversation. */
	ownerId?: number;
	entryCount: number;
	turnCount: number;
	/** The newest root or fork conversation: the branch work continues on. */
	live: boolean;
	record: unknown;
};

/** A pair of JEV noul answers to one question, read by code against a threshold. */
export type NoulPair = { answers: readonly [number, number]; mean: number; reading: "above" | "below" | "uncertain" };

export type TurnJudgment = {
	role: string;
	roleAnswers: readonly [string, string];
	roleAgrees: boolean;
	/** Lower of the two role confidences. */
	roleConfidence: number;
	unfinished: NoulPair;
	status: "unfinished" | "finished" | "uncertain";
	/** Set only with --fork-for: is this turn a good fork point for the task. */
	forkFit?: NoulPair;
	/** Set only with --fork-for: does the user message work on the task. */
	onTask?: NoulPair;
};

export type RankedTurn = { conversationId: number; entryId: number; endEntryId: number; forkFit: NoulPair; onTask: NoulPair };

export type ForkBasis = "fork-fit-on-task" | "last-on-task-turn" | "none";

export type ForkFor = {
	task: string;
	/** The conversation the fork would be taken from; only turns visible from it are ranked. */
	conversationId: number;
	conversationName: string;
	ranked: RankedTurn[];
	recommended: number | null;
	basis: ForkBasis;
	certainty: "certain" | "uncertain";
	/** Plain sentence saying why the recommendation is or is not certain. */
	why: string;
	/** Every entry the recommendation could be under either answer set or an uncertain reading. */
	candidates: number[];
};

export type TurnMap = {
	schema: "throughline.durable-turn-map.v2";
	store: string;
	generatedAt: string;
	conversations: ConversationInfo[];
	turns: (Turn & { judgment?: TurnJudgment })[];
	forkFor?: ForkFor;
	jev?: JevReceipt;
};

export type JevReceipt = {
	requestIds: string[];
	model: string | null;
	passes: 2;
	questionCount: number;
	usage: { inputTokens: number; outputTokens: number };
	thresholds: { unfinished: number; forkFit: number; onTask: number; margin: number };
};

export type JsonQuestion =
	| { type: "noul"; instructions: string }
	| { type: "choice"; instructions: string; criteria: Record<string, string> };

export type JevAnswer = { type: "noul"; noul: number } | { type: "choice"; choice: string; confidence: number };

export type JevResult = { requestId: string; model: string | null; answers: Record<string, JevAnswer>; usage: { input: number; output: number } };

/** Asks one batch of questions over one state; the default is the tower broker. */
export type AskJev = (state: Record<string, unknown>, questions: Record<string, JsonQuestion>) => Promise<JevResult>;

/** Turn roles JEV chooses between; a role is what the turn starts or decides. */
export const TURN_ROLES: Record<string, string> = {
	new_task: "starts a new piece of work the agent is asked to do",
	redirect: "corrects the agent or changes the direction of work already under way",
	decision: "approves, rejects or chooses between options the agent presented",
	question: "asks for an explanation or information without assigning work",
	bug_report: "reports a problem the user sees (often with a screenshot) and asks for it to be fixed",
	continue: "asks the agent to keep going, check status or finish what it was doing",
	none: "none of these fits",
};

/** At or above this noul a turn leaves assigned work unfinished. */
export const UNFINISHED_THRESHOLD = 0.5;
/** At or above this noul a turn is a good fork point for the task (counted only when it is also on task). */
export const FORK_FIT_THRESHOLD = 0.5;
/** At or above this noul a turn's user message works on the --fork-for task. */
export const ON_TASK_THRESHOLD = 0.5;
/**
 * A pair of answers closer than this to the threshold is "uncertain" even when both sit on one side. Measured spread
 * between two calls on the same store (Nov 6, 2026 proof runs): 0.06 on turn 117, 0.09 on turn 60.
 */
export const UNCERTAIN_MARGIN = 0.1;
export const TURNS_PER_CALL = 50;
const BROKER_URL = process.env.JEV_BROKER_URL ?? "http://100.96.34.116:19445/v1/jev-capability";

/** Read every conversation and every user turn of a Durable store, read-only, in one read snapshot. */
export function readTurns(storeDir: string): { turns: Turn[]; conversations: ConversationInfo[] } {
	const db = new DatabaseSync(join(storeDir, "store.sqlite"), { readOnly: true, timeout: 5000 });
	try {
		// One read transaction, so a live owner's commit between the two reads cannot split them.
		db.exec("BEGIN");
		const rows = db
			.prepare("SELECT c.id AS id, c.record AS record, (SELECT count(*) FROM entries e WHERE e.conversation_id = c.id) AS n FROM conversations c ORDER BY c.id")
			.all() as { id: number; record: string; n: number }[];
		const turns: Turn[] = [];
		const perConversation = new Map<number, number>();
		let current: Turn | undefined;
		const entries = db.prepare("SELECT id, conversation_id, record FROM entries ORDER BY conversation_id, id").iterate() as Iterable<{
			id: number;
			conversation_id: number;
			record: string;
		}>;
		for (const row of entries) {
			const id = Number(row.id);
			const conversationId = Number(row.conversation_id);
			if (current !== undefined && current.conversationId !== conversationId) current = undefined;
			const record = JSON.parse(row.record) as { kind?: string; model?: Message[] };
			if (record.kind === "pi.user") {
				const index = perConversation.get(conversationId) ?? 0;
				perConversation.set(conversationId, index + 1);
				current = startTurn(id, conversationId, index, record.model?.[0]);
				turns.push(current);
				continue;
			}
			if (current === undefined) continue;
			current.endEntryId = id;
			current.entryCount++;
			if (record.kind === "pi.assistant") addAssistant(current, record.model?.[0]);
		}
		db.exec("COMMIT");
		return { turns, conversations: describeConversations(rows, perConversation) };
	} finally {
		db.close();
	}
}

type Part = { type?: string; text?: string };
type Message = { role?: string; content?: string | Part[]; timestamp?: number };
type StoredConversation = { id?: number; parent?: { conversationId: number; at: number }; owner?: { conversationId: number; taskId: number } };

function describeConversations(rows: readonly { id: number; record: string; n: number }[], turnCounts: ReadonlyMap<number, number>): ConversationInfo[] {
	const infos = rows.map((row): ConversationInfo => {
		const id = Number(row.id);
		const record = JSON.parse(row.record) as StoredConversation;
		const kind: ConversationKind = record.parent ? "fork" : record.owner ? "subagent" : "root";
		const name = id === 1 ? "Main" : kind === "fork" ? `Fork #${id}` : kind === "subagent" ? `Subagent #${id}` : `Root #${id}`;
		return {
			id,
			kind,
			name,
			...(record.parent ? { parentId: Number(record.parent.conversationId), forkedAt: Number(record.parent.at) } : {}),
			...(record.owner ? { ownerId: Number(record.owner.conversationId) } : {}),
			entryCount: Number(row.n),
			turnCount: turnCounts.get(id) ?? 0,
			live: false,
			record,
		};
	});
	const live = infos.filter((info) => info.kind !== "subagent").at(-1);
	if (live !== undefined) live.live = true;
	return infos;
}

function startTurn(entryId: number, conversationId: number, index: number, message: Message | undefined): Turn {
	const parts = typeof message?.content === "string" ? [{ type: "text", text: message.content }] : (message?.content ?? []);
	const text = parts
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("\n");
	const ts = message?.timestamp;
	return {
		entryId,
		endEntryId: entryId,
		conversationId,
		index,
		timestamp: typeof ts === "number" && ts > 0 ? new Date(ts).toISOString() : null,
		userText: text.slice(0, 400),
		userTextLength: text.length,
		imageCount: parts.filter((part) => part.type === "image").length,
		replyLength: 0,
		toolCallCount: 0,
		entryCount: 1,
		replyTail: "",
	};
}

function addAssistant(turn: Turn, message: Message | undefined): void {
	const parts = typeof message?.content === "string" ? [{ type: "text", text: message.content }] : (message?.content ?? []);
	let text = "";
	for (const part of parts) {
		if (part.type === "text") text += part.text ?? "";
		if (part.type === "toolCall") turn.toolCallCount++;
	}
	turn.replyLength += text.length;
	if (text.length > 0) turn.replyTail = text.slice(-600);
}

/**
 * The turns visible from a conversation, in history order: its ancestors' turns up to each fork point (a turn cut by
 * the fork point ends there), then its own. These are the only turns `fork(at)` on that conversation accepts.
 */
export function visibleTurns(turns: readonly Turn[], conversations: readonly ConversationInfo[], conversationId: number): Turn[] {
	const byId = new Map(conversations.map((info) => [info.id, info]));
	const chain: { id: number; upTo: number }[] = [];
	let at = Number.POSITIVE_INFINITY;
	for (let info = byId.get(conversationId); info !== undefined; info = info.parentId === undefined ? undefined : byId.get(info.parentId)) {
		chain.unshift({ id: info.id, upTo: at });
		at = info.forkedAt ?? at;
	}
	return chain.flatMap((link) =>
		turns
			.filter((turn) => turn.conversationId === link.id && turn.entryId <= link.upTo)
			.map((turn) => (turn.endEntryId <= link.upTo ? turn : { ...turn, endEntryId: link.upTo })),
	);
}

/** The batched JEV questions for a set of turns: role and unfinished per turn, plus fork fit and on-task with a task. */
export function buildQuestions(turns: readonly Turn[], forkFor: string | undefined): Record<string, JsonQuestion> {
	const questions: Record<string, JsonQuestion> = {};
	for (const turn of turns) {
		const key = `t${turn.entryId}`;
		questions[`${key}_role`] = {
			type: "choice",
			instructions: `What does the user message \`turns.${key}.user_text\` start or decide in this conversation with a coding agent?`,
			criteria: TURN_ROLES,
		};
		questions[`${key}_unfinished`] = {
			type: "noul",
			instructions: `Does the turn \`turns.${key}\` leave work the user assigned in \`turns.${key}.user_text\` unfinished, judging by the agent's final words in \`turns.${key}.agent_final_words\`?`,
		};
		if (forkFor === undefined) continue;
		questions[`${key}_forkfit`] = {
			type: "noul",
			instructions: `Is the end of turn \`turns.${key}\` a good point to fork the conversation from for the task in \`fork_task\`: the conversation up to and including this turn holds the context that task needs, and little after it does?`,
		};
		questions[`${key}_ontask`] = {
			type: "noul",
			instructions: `Does the user message \`turns.${key}.user_text\` ask for or discuss the work named in \`fork_task\`?`,
		};
	}
	return questions;
}

/** The JEV state for a set of turns; position counts the turn among all turns of its conversation, not the batch. */
export function buildState(turns: readonly Turn[], conversations: readonly ConversationInfo[], forkFor: string | undefined): Record<string, unknown> {
	const byId = new Map(conversations.map((info) => [info.id, info]));
	const state: Record<string, unknown> = {
		turns: Object.fromEntries(
			turns.map((turn) => {
				const conversation = byId.get(turn.conversationId);
				return [
					`t${turn.entryId}`,
					{
						conversation: conversation?.name ?? `#${turn.conversationId}`,
						position: `${turn.index + 1} of ${conversation?.turnCount ?? turn.index + 1}`,
						user_text: turn.userText,
						agent_final_words: turn.replyTail,
						tool_calls: turn.toolCallCount,
					},
				];
			}),
		),
	};
	if (forkFor !== undefined) state.fork_task = forkFor;
	return state;
}

/** Throw unless every question has an answer of its own type: a noul in [0, 1], or a choice among its criteria. */
export function validateAnswers(questions: Record<string, JsonQuestion>, answers: Record<string, unknown>): Record<string, JevAnswer> {
	for (const [id, question] of Object.entries(questions)) {
		const answer = answers[id] as Partial<{ type: string; noul: unknown; choice: unknown; confidence: unknown }> | undefined;
		if (answer === undefined) throw new Error(`JEV did not answer ${id}`);
		if (answer.type !== question.type) throw new Error(`JEV answered ${id} as ${String(answer.type)}, asked ${question.type}`);
		if (question.type === "noul" && !(typeof answer.noul === "number" && answer.noul >= 0 && answer.noul <= 1))
			throw new Error(`JEV noul for ${id} is not a number in [0, 1]: ${JSON.stringify(answer.noul)}`);
		if (question.type === "choice" && !(typeof answer.choice === "string" && Object.hasOwn(question.criteria, answer.choice)))
			throw new Error(`JEV choice for ${id} is not one of its criteria: ${JSON.stringify(answer.choice)}`);
		if (question.type === "choice" && !(typeof answer.confidence === "number" && answer.confidence >= 0 && answer.confidence <= 1))
			throw new Error(`JEV choice confidence for ${id} is not a number in [0, 1]: ${JSON.stringify(answer.confidence)}`);
	}
	return answers as Record<string, JevAnswer>;
}

/** Read a pair of noul answers against a threshold: one side, outside the margin, or "uncertain". */
export function readPair(a: number, b: number, threshold: number): NoulPair {
	const split = a >= threshold !== b >= threshold;
	const close = Math.abs(a - threshold) < UNCERTAIN_MARGIN || Math.abs(b - threshold) < UNCERTAIN_MARGIN;
	const mean = (a + b) / 2;
	return { answers: [a, b], mean, reading: split || close ? "uncertain" : mean >= threshold ? "above" : "below" };
}

/**
 * Fold both passes of JEV answers into each turn's judgment, and with a task rank the turns visible from the fork
 * conversation (the live one unless named). A missing or malformed answer throws.
 */
export function applyAnswers(
	map: TurnMap,
	passes: readonly [Record<string, JevAnswer>, Record<string, JevAnswer>],
	forkFor: string | undefined,
	conversationId?: number,
): void {
	const [first, second] = passes;
	const noul = (answers: Record<string, JevAnswer>, id: string): number => {
		const answer = answers[id];
		if (answer?.type !== "noul" || typeof answer.noul !== "number") throw new Error(`JEV answer ${id} is missing or not a noul`);
		return answer.noul;
	};
	const choice = (answers: Record<string, JevAnswer>, id: string): { choice: string; confidence: number } => {
		const answer = answers[id];
		if (answer?.type !== "choice" || !Object.hasOwn(TURN_ROLES, answer.choice)) throw new Error(`JEV answer ${id} is missing or not a turn role`);
		return answer;
	};
	const pair = (id: string, threshold: number) => readPair(noul(first, id), noul(second, id), threshold);
	for (const turn of map.turns) {
		const key = `t${turn.entryId}`;
		const roles = [choice(first, `${key}_role`), choice(second, `${key}_role`)] as const;
		const unfinished = pair(`${key}_unfinished`, UNFINISHED_THRESHOLD);
		turn.judgment = {
			role: roles[0].choice,
			roleAnswers: [roles[0].choice, roles[1].choice],
			roleAgrees: roles[0].choice === roles[1].choice,
			roleConfidence: Math.min(roles[0].confidence, roles[1].confidence),
			unfinished,
			status: unfinished.reading === "uncertain" ? "uncertain" : unfinished.reading === "above" ? "unfinished" : "finished",
			...(forkFor === undefined ? {} : { forkFit: pair(`${key}_forkfit`, FORK_FIT_THRESHOLD), onTask: pair(`${key}_ontask`, ON_TASK_THRESHOLD) }),
		};
	}
	if (forkFor === undefined) return;
	const target = map.conversations.find((info) => info.id === (conversationId ?? map.conversations.find((c) => c.live)?.id));
	if (target === undefined) throw new Error(`No conversation ${conversationId ?? "(live)"} in the store`);
	const judged = new Map(map.turns.map((turn) => [turn.entryId, turn.judgment!]));
	const ranked = visibleTurns(map.turns, map.conversations, target.id)
		.map((turn) => ({ conversationId: turn.conversationId, entryId: turn.entryId, endEntryId: turn.endEntryId, forkFit: judged.get(turn.entryId)!.forkFit!, onTask: judged.get(turn.entryId)!.onTask! }))
		// Ties go to the later turn: it carries more of the conversation for the same fit.
		.sort((a, b) => b.forkFit.mean - a.forkFit.mean || b.entryId - a.entryId);
	map.forkFor = { task: forkFor, conversationId: target.id, conversationName: target.name, ranked, ...recommend(ranked) };
}

type Pick = { recommended: number | null; basis: ForkBasis; entryId: number | null };

/**
 * The fork point code picks from one set of answers: the best fork fit among turns whose user message is on task, when
 * it clears the fork-fit threshold; otherwise the end of the last on-task turn; otherwise none. Fork fit alone never
 * picks a turn: the Nov 6 proof run picked an unrelated turn at fork fit 0.53, on task 0.06.
 */
function pickFrom(rows: readonly { entryId: number; endEntryId: number; forkFit: number; onTask: number }[]): Pick {
	const onTask = rows.filter((row) => row.onTask >= ON_TASK_THRESHOLD);
	const best = onTask.find((row) => row.forkFit >= FORK_FIT_THRESHOLD);
	if (best !== undefined) return { recommended: best.endEntryId, basis: "fork-fit-on-task", entryId: best.entryId };
	const last = [...onTask].sort((a, b) => b.entryId - a.entryId)[0];
	if (last !== undefined) return { recommended: last.endEntryId, basis: "last-on-task-turn", entryId: last.entryId };
	return { recommended: null, basis: "none", entryId: null };
}

/** Recommend on the mean answers; mark it uncertain when either pass alone picks differently or an uncertain reading decides it or could move it. */
function recommend(ranked: readonly RankedTurn[]): Omit<ForkFor, "task" | "conversationId" | "conversationName" | "ranked"> {
	const on = (side: 0 | 1 | "mean") =>
		pickFrom(
			ranked.map((row) => ({
				entryId: row.entryId,
				endEntryId: row.endEntryId,
				forkFit: side === "mean" ? row.forkFit.mean : row.forkFit.answers[side],
				onTask: side === "mean" ? row.onTask.mean : row.onTask.answers[side],
			})),
		);
	const pick = on("mean");
	const passes = [on(0), on(1)];
	const reasons: string[] = [];
	if (passes[0]!.recommended !== passes[1]!.recommended)
		reasons.push(`the two JEV passes pick different points (${passes[0]!.recommended ?? "none"} and ${passes[1]!.recommended ?? "none"})`);
	const movers = ranked.filter((row) => {
		if (row.entryId === pick.entryId) return row.onTask.reading === "uncertain" || (pick.basis === "fork-fit-on-task" && row.forkFit.reading === "uncertain");
		const couldJoinFit = row.forkFit.reading !== "below" && row.onTask.reading !== "below" && (row.forkFit.reading === "uncertain" || row.onTask.reading === "uncertain");
		const couldBeLater = pick.basis !== "fork-fit-on-task" && row.onTask.reading === "uncertain" && (pick.entryId === null || row.entryId > pick.entryId);
		return couldJoinFit || couldBeLater;
	});
	if (movers.length > 0)
		reasons.push(`${movers.length} turn(s) sit within ${UNCERTAIN_MARGIN} of a threshold or split across it: ${movers.map((row) => row.entryId).join(", ")}`);
	const candidates = [...new Set([pick.recommended, ...passes.map((p) => p.recommended), ...movers.map((row) => row.endEntryId)])].filter(
		(id): id is number => id !== null,
	);
	return {
		recommended: pick.recommended,
		basis: pick.basis,
		certainty: reasons.length === 0 ? "certain" : "uncertain",
		why: reasons.length === 0 ? "both JEV passes agree and every deciding answer is outside the margin" : `uncertain: ${reasons.join("; ")}`,
		candidates,
	};
}

/** Ask the tower JEV broker one batch; a refusal, a foreign answer or any malformed answer throws, never becomes a default. */
export async function askJev(state: Record<string, unknown>, questions: Record<string, JsonQuestion>): Promise<JevResult> {
	const requestId = `turn-map-${randomUUID()}`;
	const res = await fetch(BROKER_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ schema: "admin-capability-broker.request.v1", request_id: requestId, operation: "jev.evaluate", state, questions }),
		signal: AbortSignal.timeout(120_000),
		redirect: "error",
	});
	const envelope = (await res.json()) as {
		status?: string;
		state?: string;
		reason?: string;
		request_id?: string;
		result?: { model?: string; answers?: Record<string, unknown>; usage?: { input_tokens?: number; output_tokens?: number } };
	};
	if (envelope.status === "REFUSED") throw new Error(`JEV broker refused (${envelope.state}): ${envelope.reason}`);
	if (!res.ok || envelope.state !== "DELIVERED" || envelope.request_id !== requestId || envelope.result?.answers === undefined)
		throw new Error(`JEV broker answer is not a delivered answer for ${requestId} (HTTP ${res.status}, state ${envelope.state})`);
	return {
		requestId,
		model: envelope.result.model ?? null,
		answers: validateAnswers(questions, envelope.result.answers),
		usage: { input: envelope.result.usage?.input_tokens ?? 0, output: envelope.result.usage?.output_tokens ?? 0 },
	};
}

/** Build the turn map; JEV judges the turns twice unless `jev` is false. */
export async function buildTurnMap(
	storeDir: string,
	options: { forkFor?: string; jev: boolean; conversation?: number; ask?: AskJev },
): Promise<TurnMap> {
	const { turns, conversations } = readTurns(storeDir);
	const map: TurnMap = { schema: "throughline.durable-turn-map.v2", store: storeDir, generatedAt: new Date().toISOString(), conversations, turns };
	if (!options.jev || turns.length === 0) return map;
	const ask = options.ask ?? askJev;
	const receipt: JevReceipt = {
		requestIds: [],
		model: null,
		passes: 2,
		questionCount: 0,
		usage: { inputTokens: 0, outputTokens: 0 },
		thresholds: { unfinished: UNFINISHED_THRESHOLD, forkFit: FORK_FIT_THRESHOLD, onTask: ON_TASK_THRESHOLD, margin: UNCERTAIN_MARGIN },
	};
	const passes: [Record<string, JevAnswer>, Record<string, JevAnswer>] = [{}, {}];
	for (let start = 0; start < turns.length; start += TURNS_PER_CALL) {
		const batch = turns.slice(start, start + TURNS_PER_CALL);
		const questions = buildQuestions(batch, options.forkFor);
		const state = buildState(batch, conversations, options.forkFor);
		for (const answers of passes) {
			const result = await ask(state, questions);
			Object.assign(answers, validateAnswers(questions, result.answers));
			receipt.requestIds.push(result.requestId);
			receipt.model = result.model;
			receipt.questionCount += Object.keys(questions).length;
			receipt.usage.inputTokens += result.usage.input;
			receipt.usage.outputTokens += result.usage.output;
		}
	}
	applyAnswers(map, passes, options.forkFor, options.conversation);
	map.jev = receipt;
	return map;
}

/** A small page: turns grouped under a row naming their conversation; unfinished, uncertain and recommended rows marked. */
export function renderHtml(map: TurnMap): string {
	const esc = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
	const pairText = (pair: NoulPair | undefined) =>
		pair === undefined ? "" : `${pair.answers[0].toFixed(2)} / ${pair.answers[1].toFixed(2)}${pair.reading === "uncertain" ? " ?" : ""}`;
	const recommended = map.forkFor?.recommended ?? null;
	const columns = map.forkFor === undefined ? 8 : 10;
	const groups = map.conversations
		.map((info) => {
			const head = `<tr class="conv"><td colspan="${columns}"><b>${esc(info.name)}</b> · conversation ${info.id} · ${info.kind}${info.parentId === undefined ? "" : ` from conversation ${info.parentId} at entry ${info.forkedAt}`}${info.live ? " · live" : ""} · ${info.turnCount} turns</td></tr>`;
			const rows = map.turns
				.filter((turn) => turn.conversationId === info.id)
				.map((turn) => {
					const j = turn.judgment;
					const unsure = j !== undefined && (j.status === "uncertain" || !j.roleAgrees || j.onTask?.reading === "uncertain" || j.forkFit?.reading === "uncertain");
					const pick = turn.endEntryId === recommended && info.id === map.forkFor?.conversationId;
					const classes = [j?.status === "unfinished" ? "open" : "", unsure ? "unsure" : "", pick ? "pick" : ""].join(" ").trim();
					const role = j === undefined ? "" : j.roleAgrees ? j.role : `${j.roleAnswers[0]} / ${j.roleAnswers[1]}`;
					return `<tr class="${classes}"><td class="n">${turn.index + 1}</td><td class="id">${turn.entryId}<br><span>end ${turn.endEntryId}</span></td><td>${esc(turn.timestamp?.replace("T", " ").slice(0, 16) ?? "")}</td><td><span class="role">${esc(role)}</span></td><td class="txt">${esc(turn.userText)}${turn.userTextLength > 400 ? " …" : ""}</td><td class="n">${turn.replyLength}</td><td class="n">${turn.toolCallCount}</td><td class="n">${pairText(j?.unfinished)}</td>${map.forkFor === undefined ? "" : `<td class="n">${pairText(j?.forkFit)}</td><td class="n">${pairText(j?.onTask)}</td>`}</tr>`;
				});
			return [head, ...rows].join("\n");
		})
		.join("\n");
	const forkHead = map.forkFor === undefined ? "" : "<th>fork fit (pass 1 / 2)</th><th>on task (pass 1 / 2)</th>";
	const fork = map.forkFor;
	const forkLine =
		fork === undefined
			? ""
			: `<p class="fork">Fork for: <b>${esc(fork.task)}</b> from <b>${esc(fork.conversationName)}</b> — ${fork.recommended === null ? "no on-task turn reached the thresholds" : `fork at entry <b>${fork.recommended}</b> (end of the green row; basis: ${fork.basis})`}. <span class="${fork.certainty}">${fork.certainty === "certain" ? "Certain" : "Uncertain"}: ${esc(fork.why)}${fork.candidates.length > 1 ? `; candidate entries ${fork.candidates.join(", ")}` : ""}.</span></p>`;
	return `<!doctype html><html><head><meta charset="utf-8"><title>Turn map</title><style>
body{font:14px/1.4 -apple-system,system-ui,sans-serif;margin:24px;color:#1d1d1f;background:#fafafa}
h1{font-size:20px;margin:0 0 4px}p{margin:4px 0 12px;color:#555}table{border-collapse:collapse;width:100%;background:#fff}
th,td{border-bottom:1px solid #e5e5e5;padding:6px 8px;vertical-align:top;text-align:left}th{background:#f0f0f3;font-weight:600;position:sticky;top:0}
td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}td.id{font-family:ui-monospace,monospace;white-space:nowrap}td.id span{color:#888;font-size:12px}
td.txt{max-width:640px;white-space:pre-wrap}.role{display:inline-block;padding:1px 6px;border-radius:8px;background:#eef;font-size:12px}
tr.conv td{background:#f4f4f8;color:#333;border-top:2px solid #ccd}tr.open td:first-child{border-left:4px solid #e0a000}
tr.unsure td:nth-child(2){border-left:4px dashed #8a8aa0}tr.pick{background:#eaf8ea}.legend span{margin-right:16px}.fork{font-size:15px;color:#1d1d1f}
.uncertain{color:#9a5b00}.certain{color:#2d6a2d}
</style></head><body><h1>Turn map</h1><p>${esc(map.store)} · ${map.conversations.length} conversations · ${map.turns.length} user turns · ${map.generatedAt}${map.jev ? ` · JEV ${esc(map.jev.model ?? "")}, two passes, ${map.jev.questionCount} questions` : " · no JEV"}</p>
${forkLine}<p class="legend"><span>Amber edge: both passes say work assigned in that turn was left unfinished (at or above ${UNFINISHED_THRESHOLD}, outside ±${UNCERTAIN_MARGIN}).</span><span>Dashed edge: the two passes disagree or sit within ±${UNCERTAIN_MARGIN} of a threshold ("?").</span><span>Entry id: fork with <code>fork(end)</code> to keep the turn, <code>forkBefore(id)</code> to re-ask it.</span></p>
<table><thead><tr><th>#</th><th>entry</th><th>time (UTC)</th><th>role</th><th>user text (first 400)</th><th>reply chars</th><th>tool calls</th><th>unfinished (pass 1 / 2)</th>${forkHead}</tr></thead><tbody>
${groups}
</tbody></table></body></html>
`;
}

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: { out: { type: "string" }, "fork-for": { type: "string" }, conversation: { type: "string" }, "no-jev": { type: "boolean" } },
	});
	const store = positionals[0];
	if (store === undefined) throw new Error('usage: turn-map.ts <store dir> [--out <dir>] [--fork-for "<task>"] [--conversation <id>] [--no-jev]');
	if (values["fork-for"] !== undefined && values["no-jev"] === true) throw new Error("--fork-for needs JEV; drop --no-jev");
	const storeDir = realpathSync(resolve(store));
	const out = resolve(values.out ?? ".");
	mkdirSync(out, { recursive: true });
	const realOut = realpathSync(out);
	if (realOut === storeDir || realOut.startsWith(`${storeDir}${sep}`)) throw new Error("--out must not be inside the store directory: the store is read-only");
	const conversation = values.conversation === undefined ? undefined : Number(values.conversation);
	const map = await buildTurnMap(storeDir, { forkFor: values["fork-for"], jev: values["no-jev"] !== true, conversation });
	writeFileSync(join(realOut, "Turn-Map.json"), `${JSON.stringify(map, null, 2)}\n`);
	writeFileSync(join(realOut, "Turn-Map.html"), renderHtml(map));
	const unfinished = map.turns.filter((turn) => turn.judgment?.status === "unfinished").length;
	const unsure = map.turns.filter((turn) => turn.judgment?.status === "uncertain").length;
	const fork = map.forkFor === undefined ? "" : `; fork for task from ${map.forkFor.conversationName} at entry ${map.forkFor.recommended ?? "none"} (${map.forkFor.why})`;
	process.stdout.write(`${map.turns.length} turns in ${map.conversations.length} conversations; ${unfinished} leave work unfinished, ${unsure} uncertain${fork}\n${join(realOut, "Turn-Map.json")}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
