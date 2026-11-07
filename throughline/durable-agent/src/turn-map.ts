#!/usr/bin/env node
// Turn map of a Pi Durable store, so a fork point is chosen by meaning rather than by scrolling.
//   node src/turn-map.ts <store dir> [--out <dir>] [--fork-for "<task>"] [--no-jev]
// Opens <store dir>/store.sqlite read-only and lists every user turn: its entry id (the same EntryId that
// `conversation.fork(at)`, the agent program's `fork`/`forkBefore` calls and `--carry-from-durable --upto` take), time,
// the first 400 characters of the user text, the assistant reply length and tool-call count of the turn.
// JEV then answers, in one batched call over all turns, what each turn starts or decides (a fixed choice) and whether it
// leaves assigned work unfinished (noul). With --fork-for it asks per turn whether the turn is a good point to fork from
// for that task, and code ranks the turns. Writes Turn-Map.json and Turn-Map.html into --out (default: the store dir is
// never written; the default out is the current directory).

import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

export type Turn = {
	/** Durable EntryId of the user entry. `forkBefore(entryId)` re-asks this turn on a fresh branch. */
	entryId: number;
	/** Last entry of the turn (before the next user entry). `fork(endEntryId)` keeps this turn's whole exchange. */
	endEntryId: number;
	conversationId: number;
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

export type TurnJudgment = {
	role: string;
	roleConfidence: number;
	/** JEV noul probability that the turn leaves assigned work unfinished. */
	unfinished: number;
	leavesWorkUnfinished: boolean;
	/** Set only with --fork-for: JEV noul probability that this turn is a good fork point for the task. */
	forkFit?: number;
	/** Set only with --fork-for: JEV noul probability that the user message works on the task. */
	onTask?: number;
};

export type RankedTurn = { entryId: number; endEntryId: number; forkFit: number; onTask: number };

export type ForkBasis = "fork-fit" | "last-on-task-turn" | "none";

export type TurnMap = {
	schema: "throughline.durable-turn-map.v1";
	store: string;
	generatedAt: string;
	conversations: { id: number; record: unknown; entryCount: number }[];
	turns: (Turn & { judgment?: TurnJudgment })[];
	forkFor?: { task: string; ranked: RankedTurn[]; recommended: number | null; basis: ForkBasis };
	jev?: JevReceipt;
};

export type JevReceipt = {
	requestIds: string[];
	model: string | null;
	questionCount: number;
	usage: { inputTokens: number; outputTokens: number };
	thresholds: { unfinished: number; forkFit: number; onTask: number };
};

type JsonQuestion =
	| { type: "noul"; instructions: string }
	| { type: "choice"; instructions: string; criteria: Record<string, string> };

type JevAnswer = { type: "noul"; noul: number } | { type: "choice"; choice: string; confidence: number };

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

/** Above this noul a turn is marked as leaving assigned work unfinished. */
export const UNFINISHED_THRESHOLD = 0.5;
/** Above this noul the best-ranked turn is recommended as the fork point; below it no turn is recommended. */
export const FORK_FIT_THRESHOLD = 0.5;
/** Above this noul a turn counts as working on the --fork-for task. */
export const ON_TASK_THRESHOLD = 0.5;
const BROKER_URL = process.env.JEV_BROKER_URL ?? "http://100.96.34.116:19445/v1/jev-capability";
const TURNS_PER_CALL = 50;

/** Read every user turn of every conversation in a Durable store, read-only. */
export function readTurns(storeDir: string): { turns: Turn[]; conversations: TurnMap["conversations"] } {
	const db = new DatabaseSync(join(storeDir, "store.sqlite"), { readOnly: true });
	try {
		const conversations = (
			db.prepare("SELECT c.id AS id, c.record AS record, (SELECT count(*) FROM entries e WHERE e.conversation_id = c.id) AS n FROM conversations c ORDER BY c.id").all() as {
				id: number;
				record: string;
				n: number;
			}[]
		).map((row) => ({ id: Number(row.id), record: JSON.parse(row.record) as unknown, entryCount: Number(row.n) }));
		const rows = db.prepare("SELECT id, conversation_id, record FROM entries ORDER BY conversation_id, id").iterate() as Iterable<{
			id: number;
			conversation_id: number;
			record: string;
		}>;
		const turns: Turn[] = [];
		let current: Turn | undefined;
		for (const row of rows) {
			const id = Number(row.id);
			const conversationId = Number(row.conversation_id);
			if (current !== undefined && current.conversationId !== conversationId) current = undefined;
			const record = JSON.parse(row.record) as { kind?: string; model?: Message[] };
			if (record.kind === "pi.user") {
				current = startTurn(id, conversationId, turns.length, record.model?.[0]);
				turns.push(current);
				continue;
			}
			if (current === undefined) continue;
			current.endEntryId = id;
			current.entryCount++;
			if (record.kind === "pi.assistant") addAssistant(current, record.model?.[0]);
		}
		return { turns, conversations };
	} finally {
		db.close();
	}
}

type Part = { type?: string; text?: string };
type Message = { role?: string; content?: string | Part[]; timestamp?: number };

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

/** The batched JEV questions for a set of turns: role and unfinished per turn, plus fork fit when a task is given. */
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

/** The JEV state for a set of turns: what each question's instructions name. */
export function buildState(turns: readonly Turn[], forkFor: string | undefined): Record<string, unknown> {
	const state: Record<string, unknown> = {
		turns: Object.fromEntries(
			turns.map((turn) => [
				`t${turn.entryId}`,
				{
					position: `${turn.index + 1} of ${turns.length}`,
					user_text: turn.userText,
					agent_final_words: turn.replyTail,
					tool_calls: turn.toolCallCount,
				},
			]),
		),
	};
	if (forkFor !== undefined) state.fork_task = forkFor;
	return state;
}

/** Fold JEV answers into each turn's judgment with the code thresholds, and rank fork points when a task was given. */
export function applyAnswers(map: TurnMap, answers: Record<string, JevAnswer>, forkFor: string | undefined): void {
	for (const turn of map.turns) {
		const key = `t${turn.entryId}`;
		const role = answers[`${key}_role`];
		const unfinished = answers[`${key}_unfinished`];
		const fit = answers[`${key}_forkfit`];
		const onTask = answers[`${key}_ontask`];
		if (role?.type !== "choice" || unfinished?.type !== "noul") continue;
		turn.judgment = {
			role: role.choice,
			roleConfidence: role.confidence,
			unfinished: unfinished.noul,
			leavesWorkUnfinished: unfinished.noul >= UNFINISHED_THRESHOLD,
			...(fit?.type === "noul" ? { forkFit: fit.noul } : {}),
			...(onTask?.type === "noul" ? { onTask: onTask.noul } : {}),
		};
	}
	if (forkFor === undefined) return;
	const ranked = map.turns
		.filter((turn) => turn.judgment?.forkFit !== undefined)
		.map((turn) => ({ entryId: turn.entryId, endEntryId: turn.endEntryId, forkFit: turn.judgment!.forkFit!, onTask: turn.judgment!.onTask ?? 0 }))
		// Ties go to the later turn: it carries more of the conversation for the same fit.
		.sort((a, b) => b.forkFit - a.forkFit || b.entryId - a.entryId);
	map.forkFor = { task: forkFor, ranked, ...recommend(ranked) };
}

/**
 * The fork point code picks from JEV's answers: the best fork fit when it clears the threshold; otherwise the end of the
 * last turn that works on the task, which is the latest point still holding every on-task turn; otherwise none.
 */
function recommend(ranked: readonly RankedTurn[]): { recommended: number | null; basis: ForkBasis } {
	const best = ranked[0];
	if (best !== undefined && best.forkFit >= FORK_FIT_THRESHOLD) return { recommended: best.endEntryId, basis: "fork-fit" };
	const onTask = ranked.filter((row) => row.onTask >= ON_TASK_THRESHOLD).sort((a, b) => b.entryId - a.entryId)[0];
	if (onTask !== undefined) return { recommended: onTask.endEntryId, basis: "last-on-task-turn" };
	return { recommended: null, basis: "none" };
}

/** Ask the tower JEV broker one batch; a refusal or malformed answer throws, never becomes a default answer. */
export async function askJev(
	state: Record<string, unknown>,
	questions: Record<string, JsonQuestion>,
): Promise<{ requestId: string; model: string | null; answers: Record<string, JevAnswer>; usage: { input: number; output: number } }> {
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
		result?: { model?: string; answers?: Record<string, JevAnswer>; usage?: { input_tokens?: number; output_tokens?: number } };
	};
	if (envelope.status === "REFUSED") throw new Error(`JEV broker refused (${envelope.state}): ${envelope.reason}`);
	if (!res.ok || envelope.state !== "DELIVERED" || envelope.request_id !== requestId || envelope.result?.answers === undefined)
		throw new Error(`JEV broker answer is not a delivered answer for ${requestId} (HTTP ${res.status}, state ${envelope.state})`);
	const missing = Object.keys(questions).filter((id) => envelope.result!.answers![id] === undefined);
	if (missing.length > 0) throw new Error(`JEV did not answer ${missing.length} question(s), first ${missing[0]}`);
	return {
		requestId,
		model: envelope.result.model ?? null,
		answers: envelope.result.answers,
		usage: { input: envelope.result.usage?.input_tokens ?? 0, output: envelope.result.usage?.output_tokens ?? 0 },
	};
}

/** Build the turn map; JEV judges the turns unless `jev` is false. */
export async function buildTurnMap(storeDir: string, options: { forkFor?: string; jev: boolean }): Promise<TurnMap> {
	const { turns, conversations } = readTurns(storeDir);
	const map: TurnMap = { schema: "throughline.durable-turn-map.v1", store: storeDir, generatedAt: new Date().toISOString(), conversations, turns };
	if (!options.jev || turns.length === 0) return map;
	const receipt: JevReceipt = {
		requestIds: [],
		model: null,
		questionCount: 0,
		usage: { inputTokens: 0, outputTokens: 0 },
		thresholds: { unfinished: UNFINISHED_THRESHOLD, forkFit: FORK_FIT_THRESHOLD, onTask: ON_TASK_THRESHOLD },
	};
	const answers: Record<string, JevAnswer> = {};
	for (let start = 0; start < turns.length; start += TURNS_PER_CALL) {
		const batch = turns.slice(start, start + TURNS_PER_CALL);
		const questions = buildQuestions(batch, options.forkFor);
		const result = await askJev(buildState(batch, options.forkFor), questions);
		Object.assign(answers, result.answers);
		receipt.requestIds.push(result.requestId);
		receipt.model = result.model;
		receipt.questionCount += Object.keys(questions).length;
		receipt.usage.inputTokens += result.usage.input;
		receipt.usage.outputTokens += result.usage.output;
	}
	applyAnswers(map, answers, options.forkFor);
	map.jev = receipt;
	return map;
}

/** A small page: one row per turn, unfinished turns and the recommended fork point marked. */
export function renderHtml(map: TurnMap): string {
	const esc = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
	const recommended = map.forkFor?.recommended ?? null;
	const rows = map.turns
		.map((turn) => {
			const j = turn.judgment;
			const fit = j?.forkFit;
			const classes = [j?.leavesWorkUnfinished ? "open" : "", turn.endEntryId === recommended ? "pick" : ""].join(" ").trim();
			return `<tr class="${classes}"><td class="n">${turn.index + 1}</td><td class="id">${turn.entryId}<br><span>end ${turn.endEntryId}</span></td><td>${esc(turn.timestamp?.replace("T", " ").slice(0, 16) ?? "")}</td><td><span class="role">${esc(j?.role ?? "")}</span></td><td class="txt">${esc(turn.userText)}${turn.userTextLength > 400 ? " …" : ""}</td><td class="n">${turn.replyLength}</td><td class="n">${turn.toolCallCount}</td><td class="n">${j === undefined ? "" : j.unfinished.toFixed(2)}</td>${map.forkFor === undefined ? "" : `<td class="n">${fit === undefined ? "" : fit.toFixed(2)}</td><td class="n">${j?.onTask === undefined ? "" : j.onTask.toFixed(2)}</td>`}</tr>`;
		})
		.join("\n");
	const forkHead = map.forkFor === undefined ? "" : "<th>fork fit</th><th>on task</th>";
	const forkLine =
		map.forkFor === undefined
			? ""
			: `<p class="fork">Fork for: <b>${esc(map.forkFor.task)}</b> — ${recommended === null ? "no turn reached the fork-fit or on-task threshold" : `fork at entry <b>${recommended}</b> (end of the green row; basis: ${map.forkFor.basis})`}.</p>`;
	return `<!doctype html><html><head><meta charset="utf-8"><title>Turn map</title><style>
body{font:14px/1.4 -apple-system,system-ui,sans-serif;margin:24px;color:#1d1d1f;background:#fafafa}
h1{font-size:20px;margin:0 0 4px}p{margin:4px 0 12px;color:#555}table{border-collapse:collapse;width:100%;background:#fff}
th,td{border-bottom:1px solid #e5e5e5;padding:6px 8px;vertical-align:top;text-align:left}th{background:#f0f0f3;font-weight:600;position:sticky;top:0}
td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}td.id{font-family:ui-monospace,monospace;white-space:nowrap}td.id span{color:#888;font-size:12px}
td.txt{max-width:640px;white-space:pre-wrap}.role{display:inline-block;padding:1px 6px;border-radius:8px;background:#eef;font-size:12px}
tr.open td:first-child{border-left:4px solid #e0a000}tr.pick{background:#eaf8ea}.legend span{margin-right:16px}.fork{font-size:15px;color:#1d1d1f}
</style></head><body><h1>Turn map</h1><p>${esc(map.store)} · ${map.turns.length} user turns · ${map.generatedAt}${map.jev ? ` · JEV ${esc(map.jev.model ?? "")}, ${map.jev.questionCount} questions` : " · no JEV"}</p>
${forkLine}<p class="legend"><span>Amber edge: JEV says work assigned in that turn was left unfinished (noul ≥ ${UNFINISHED_THRESHOLD}).</span><span>Entry id: fork with <code>fork(end)</code> to keep the turn, <code>forkBefore(id)</code> to re-ask it.</span></p>
<table><thead><tr><th>#</th><th>entry</th><th>time (UTC)</th><th>role</th><th>user text (first 400)</th><th>reply chars</th><th>tool calls</th><th>unfinished</th>${forkHead}</tr></thead><tbody>
${rows}
</tbody></table></body></html>
`;
}

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: { out: { type: "string" }, "fork-for": { type: "string" }, "no-jev": { type: "boolean" } },
	});
	const store = positionals[0];
	if (store === undefined) throw new Error('usage: turn-map.ts <store dir> [--out <dir>] [--fork-for "<task>"] [--no-jev]');
	const storeDir = resolve(store);
	const out = resolve(values.out ?? ".");
	if (out === storeDir) throw new Error("--out must not be the store directory: the store is read-only");
	const map = await buildTurnMap(storeDir, { forkFor: values["fork-for"], jev: values["no-jev"] !== true });
	mkdirSync(out, { recursive: true });
	writeFileSync(join(out, "Turn-Map.json"), `${JSON.stringify(map, null, 2)}\n`);
	writeFileSync(join(out, "Turn-Map.html"), renderHtml(map));
	const unfinished = map.turns.filter((turn) => turn.judgment?.leavesWorkUnfinished).length;
	process.stdout.write(
		`${map.turns.length} turns; ${unfinished} leave work unfinished${map.forkFor ? `; fork for task at entry ${map.forkFor.recommended ?? "none"}` : ""}\n${join(out, "Turn-Map.json")}\n`,
	);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
