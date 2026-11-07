// Checks that a forked store holds exactly the source's entries at the fork point. Code decides: every carried record
// must equal the source record at the same position (kind, messages, data), entry for entry. JEV is asked one question
// about the last turn only after code found a match, and its answer is recorded, never part of the verdict: both sides
// are rendered from records code already found equal, so a JEV answer could only fail a correct fork.

import type { EntryRecord } from "@earendil-works/pi-durable";

/** The credential-free capability broker on the tower that answers JEV questions. */
export const JEV_BROKER_URL = "http://100.96.34.116:19445/v1/jev-capability";

/** The one advisory question asked; its state fields are `forked.last_turn` and `source.turn_at_upto`. */
export const TURN_QUESTIONS = {
	same_turn: {
		type: "noul",
		instructions:
			"Does `forked.last_turn` match `source.turn_at_upto`: the same role, the same text, the same tool calls with the same arguments, the same tool results and the same images, with nothing missing and nothing added?",
	},
} as const;

export type JudgeAnswer = { ok: true; noul: number; model: string; requestId: string } | { ok: false; reason: string; requestId: string };

/** Asks JEV one state and the turn question; tests pass their own. */
export type TurnJudge = (state: TurnState, requestId: string) => Promise<JudgeAnswer>;

export type TurnState = { forked: { last_turn: string }; source: { turn_at_upto: string } };

export type TurnCheck = {
	/** Decided by code: `match` only when every carried record equals its source record; `unchecked` when it could not run. */
	verdict: "match" | "mismatch" | "unchecked";
	reason: string | null;
	/** Source entries the carried entries were compared with. */
	compared: number;
	requestId: string;
	/** The advisory JEV question and its answer, recorded only. */
	question: string;
	noul: number | null;
	model: string | null;
	/** Why JEV gave no answer, when it gave none. */
	advisoryReason: string | null;
};

/** Compares the carried entries with the source's visible entries at `upto` by code; asks JEV, for the record, on a match. */
export async function checkForkedTurn(
	carried: readonly EntryRecord[],
	source: readonly EntryRecord[],
	judge: TurnJudge,
	requestId: string,
): Promise<TurnCheck> {
	const difference = firstDifference(carried, source);
	if (difference !== null) return notAsked("mismatch", difference, source.length, requestId);
	const forkedTurn = carried.at(-1);
	const sourceTurn = source.at(-1);
	if (forkedTurn === undefined || sourceTurn === undefined) return notAsked("unchecked", "no entries were carried", 0, requestId);
	const answer = await judge({ forked: { last_turn: renderTurn(forkedTurn) }, source: { turn_at_upto: renderTurn(sourceTurn) } }, requestId);
	return {
		...notAsked("match", null, source.length, requestId),
		noul: answer.ok ? answer.noul : null,
		model: answer.ok ? answer.model : null,
		advisoryReason: answer.ok ? null : answer.reason,
	};
}

/** A verdict code reached without a JEV answer: records that differ, a stored match, or a check that could not run. */
export function notAsked(verdict: TurnCheck["verdict"], reason: string | null, compared: number, requestId: string): TurnCheck {
	return {
		verdict,
		reason,
		compared,
		requestId,
		question: TURN_QUESTIONS.same_turn.instructions,
		noul: null,
		model: null,
		advisoryReason: "not asked",
	};
}

/** Why `carried` is not `source` entry for entry, or null when every carried record equals its source record. */
function firstDifference(carried: readonly EntryRecord[], source: readonly EntryRecord[]): string | null {
	if (carried.length !== source.length) {
		return `the fork holds ${carried.length} carried entries; the source shows ${source.length} at the fork point`;
	}
	for (const [index, entry] of carried.entries()) {
		const from = source[index] as EntryRecord;
		if (JSON.stringify(carriedPart(entry)) !== JSON.stringify(carriedPart(from))) {
			return `carried entry ${Number(entry.id)} differs from source entry ${Number(from.id)}`;
		}
	}
	return null;
}

/** The parts of an entry a carry keeps; ids, conversation and task attribution belong to the store. */
export function carriedPart(entry: EntryRecord) {
	return { kind: entry.kind, model: entry.model ?? null, data: entry.data ?? null };
}

/** One entry as plain text for JEV: role, text, tool calls, results; image bytes summarized by type and length. */
export function renderTurn(entry: EntryRecord): string {
	const lines = [`kind: ${entry.kind}`];
	for (const message of entry.model ?? []) {
		const record = message as unknown as { role: string; content?: unknown; toolName?: string };
		lines.push(`role: ${record.role}${record.toolName ? ` (${record.toolName})` : ""}`);
		const parts = typeof record.content === "string" ? [{ type: "text", text: record.content }] : (record.content as Part[] | undefined) ?? [];
		for (const part of parts) lines.push(renderPart(part));
	}
	if (entry.data !== undefined) lines.push(`data: ${JSON.stringify(entry.data)}`);
	// The broker takes text states; the exact byte comparison above already covers anything past this length.
	return lines.join("\n").slice(0, 40_000);
}

type Part = { type: string; text?: string; thinking?: string; name?: string; arguments?: unknown; data?: string; mimeType?: string };

function renderPart(part: Part): string {
	switch (part.type) {
		case "text":
			return `text: ${part.text ?? ""}`;
		case "thinking":
			return `thinking: ${part.thinking ?? ""}`;
		case "toolCall":
			return `tool call ${part.name ?? ""}: ${JSON.stringify(part.arguments ?? {})}`;
		case "image":
			return `image ${part.mimeType ?? ""}, ${String(part.data?.length ?? 0)} base64 characters`;
		default:
			return `${part.type}: ${JSON.stringify(part)}`;
	}
}

/** The production judge: posts the state and the turn question to the tower broker. */
export const brokerJudge: TurnJudge = async (state, requestId) => {
	let text: string;
	try {
		const response = await fetch(JEV_BROKER_URL, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				schema: "admin-capability-broker.request.v1",
				request_id: requestId,
				operation: "jev.evaluate",
				state,
				questions: TURN_QUESTIONS,
			}),
			signal: AbortSignal.timeout(60_000),
		});
		text = await response.text();
	} catch (error) {
		return { ok: false, requestId, reason: `broker unreachable: ${error instanceof Error ? error.message : String(error)}` };
	}
	let parsed: { status?: string; reason?: string; result?: { model?: string; answers?: { same_turn?: { type?: string; noul?: number } } } };
	try {
		parsed = JSON.parse(text);
	} catch {
		return { ok: false, requestId, reason: "broker answered with a body that is not JSON" };
	}
	if (parsed.status !== "OK") return { ok: false, requestId, reason: `broker refused: ${parsed.reason ?? "no reason given"}` };
	const answer = parsed.result?.answers?.same_turn;
	if (answer?.type !== "noul" || typeof answer.noul !== "number" || !Number.isFinite(answer.noul)) {
		return { ok: false, requestId, reason: "broker answered OK without a noul answer to same_turn" };
	}
	return { ok: true, requestId, noul: answer.noul, model: parsed.result?.model ?? "unknown" };
};
