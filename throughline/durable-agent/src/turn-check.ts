// Checks that a forked store's last carried turn is the source turn it was forked at. Code compares the stored
// records byte for byte first; then one JEV question asks whether the rendered turns are the same turn, because a
// carried turn can be byte-equal and still render wrong (or render the same and differ in bookkeeping). Code decides:
// the fork is reported as a success only when both say yes. A JEV refusal or an unreachable broker is never a yes.

import type { EntryRecord } from "@earendil-works/pi-durable";

/** The credential-free capability broker on the tower that answers JEV questions. */
export const JEV_BROKER_URL = "http://100.96.34.116:19445/v1/jev-capability";

/** Lowest `noul` that counts as "the forked turn is the source turn". */
export const TURN_MATCH_THRESHOLD = 0.8;

/** The one question asked; its state fields are `forked.last_turn` and `source.turn_at_upto`. */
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
	/** `match` only when the records are equal and JEV answered at or above the threshold. */
	verdict: "match" | "mismatch" | "unchecked";
	recordsEqual: boolean;
	question: string;
	threshold: number;
	noul: number | null;
	model: string | null;
	requestId: string;
	reason: string | null;
};

/** Compares the forked store's last carried entry with the source entry at `upto`, by code and then by JEV. */
export async function checkForkedTurn(
	forked: EntryRecord,
	source: EntryRecord,
	judge: TurnJudge,
	requestId: string,
): Promise<TurnCheck> {
	const recordsEqual = JSON.stringify(carriedPart(forked)) === JSON.stringify(carriedPart(source));
	const base = {
		recordsEqual,
		question: TURN_QUESTIONS.same_turn.instructions,
		threshold: TURN_MATCH_THRESHOLD,
		requestId,
	};
	const answer = await judge({ forked: { last_turn: renderTurn(forked) }, source: { turn_at_upto: renderTurn(source) } }, requestId);
	if (!answer.ok) return { ...base, verdict: "unchecked", noul: null, model: null, reason: answer.reason };
	const verdict = recordsEqual && answer.noul >= TURN_MATCH_THRESHOLD ? "match" : "mismatch";
	const reason =
		verdict === "match"
			? null
			: !recordsEqual
				? "the carried record differs from the source record"
				: `JEV answered ${answer.noul} below ${TURN_MATCH_THRESHOLD}`;
	return { ...base, verdict, noul: answer.noul, model: answer.model, reason };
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
