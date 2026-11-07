// Reads the tower broker's JEV answer for carry-claude, and keeps why an answer was unusable: the HTTP status, the
// broker's own status, and its error or refusal reason. A broker envelope is {status: "OK" | "REFUSED", request_id,
// state, reason, result: {model, answers, usage}, meta}; any other body is a failure with its reason recorded.

import type { PersonAnswer, PersonDecision } from "./carry-claude.ts";

type Envelope = {
	status?: unknown;
	request_id?: unknown;
	reason?: unknown;
	error?: unknown;
	result?: { answers?: Record<string, { noul?: unknown } | undefined> };
};

/** One broker response body as a PersonAnswer; nothing but an HTTP 2xx with status OK yields probabilities. */
export function parseBrokerAnswer(requestId: string, httpStatus: number, text: string, count: number): PersonAnswer {
	const none = Array.from({ length: count }, () => null);
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return { requestId, noul: none, httpStatus, error: `broker answered HTTP ${httpStatus} with a body that is not JSON` };
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return { requestId, noul: none, httpStatus, error: `broker answered HTTP ${httpStatus} with a body that is not an object` };
	}
	const envelope = body as Envelope;
	const brokerStatus = typeof envelope.status === "string" ? envelope.status : undefined;
	const responseId = typeof envelope.request_id === "string" ? envelope.request_id : null;
	if (brokerStatus?.toUpperCase() !== "OK" || httpStatus < 200 || httpStatus >= 300) {
		const reason = [envelope.error, envelope.reason].find((value) => typeof value === "string") as string | undefined;
		return {
			requestId,
			responseId,
			noul: none,
			httpStatus,
			...(brokerStatus !== undefined ? { brokerStatus } : {}),
			error: reason ?? `broker answered HTTP ${httpStatus} without status OK`,
		};
	}
	const answers = envelope.result?.answers ?? {};
	return { requestId, responseId, noul: none.map((_, index) => validNoul(answers[`q${index}`]?.noul)) };
}

/** A noul probability, or null unless it is a number in [0, 1]. */
export function validNoul(value: unknown): number | null {
	return typeof value === "number" && value >= 0 && value <= 1 ? value : null;
}

/** The response id and, for an unusable answer, the failure detail a PersonDecision records. */
export function decisionDetail(answer: PersonAnswer, noul: number | null): Partial<PersonDecision> {
	const detail: Partial<PersonDecision> = answer.responseId !== undefined ? { responseId: answer.responseId } : {};
	if (noul !== null) return detail;
	return {
		...detail,
		...(answer.httpStatus !== undefined ? { httpStatus: answer.httpStatus } : {}),
		...(answer.brokerStatus !== undefined ? { brokerStatus: answer.brokerStatus } : {}),
		error: answer.error ?? "JEV gave no noul in [0, 1] for this text",
	};
}
