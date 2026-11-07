// Asks JEV again about carried user texts whose first decision was "jev-unavailable" (the broker was down or refused),
// and records each new answer as a data-only correcting entry. The store is append-only: the earlier pi.user entry and
// its text stay exactly as carried, and the correcting entry, which never reaches the model, is the record.

import type { Context } from "@earendil-works/chord";
import type { Conversation, EntryId, EntryRecord, Harness } from "@earendil-works/pi-durable";
import { JEV_TIMEOUT_MS, PERSON_THRESHOLD, type PersonClassifier, type PersonDecision } from "./carry-claude.ts";
import { decisionDetail, validNoul } from "./carry-claude-jev-answer.ts";

/** The kind of the data-only entry that corrects one pi.user entry's unavailable JEV decisions. */
export const REDECISION_KIND = "throughline.carried-claude-jev-redecision";

export type RedecideSummary = {
	/** Texts asked again. */
	asked: number;
	/** Correcting entries appended, one per pi.user entry that got at least one JEV answer. */
	appended: number;
	/** Texts JEV still did not answer; a later pass asks them again. */
	stillUnavailable: number;
};

type Pending = { entryId: EntryId; claudeUuid: string; key: string; text: string };

const BATCH = 24;

/** Re-ask JEV for every unavailable, not yet corrected decision in `conversation` and append the corrections. */
export async function redecideUnavailable(
	harness: Harness,
	conversation: Conversation,
	classify: PersonClassifier,
	context: Context,
): Promise<RedecideSummary> {
	const pending = unanswered(await allEntries(conversation, context));
	const answered = new Map<EntryId, { claudeUuid: string; decisions: PersonDecision[] }>();
	let stillUnavailable = 0;
	for (let offset = 0; offset < pending.length; offset += BATCH) {
		const batch = pending.slice(offset, offset + BATCH);
		let answer: Awaited<ReturnType<PersonClassifier>> = { requestId: null, noul: batch.map(() => null) };
		// Same deadline as the carry: a broker that never answers must not hold the pass.
		const timeout = AbortSignal.timeout(JEV_TIMEOUT_MS);
		try {
			answer = await classify(batch, context.abortSignal === undefined ? timeout : AbortSignal.any([timeout, context.abortSignal]));
		} catch (error) {
			answer = { ...answer, error: error instanceof Error ? error.message : String(error) };
		}
		batch.forEach((item, index) => {
			const noul = validNoul(answer.noul[index]);
			if (noul === null) {
				stillUnavailable++;
				return;
			}
			const decision: PersonDecision = {
				key: item.key,
				textPreview: item.text.slice(0, 120),
				noul,
				requestId: answer.requestId,
				verdict: noul >= PERSON_THRESHOLD ? "person" : "runtime",
				source: "jev",
				...decisionDetail(answer, noul),
			};
			const group = answered.get(item.entryId) ?? { claudeUuid: item.claudeUuid, decisions: [] };
			group.decisions.push(decision);
			answered.set(item.entryId, group);
		});
	}
	if (answered.size > 0) {
		await harness.commit(async (tx) => {
			for (const [entryId, group] of answered) {
				await tx.appendEntry(conversation.id, { kind: REDECISION_KIND, data: { claudeUuid: group.claudeUuid, entryId, decisions: group.decisions } as never });
			}
		}, context);
	}
	return { asked: pending.length, appended: answered.size, stillUnavailable };
}

async function allEntries(conversation: Conversation, context: Context): Promise<EntryRecord[]> {
	const entries: EntryRecord[] = [];
	let cursor: Parameters<Conversation["entries"]>[2];
	do {
		const page = await conversation.entries({ order: "ascending" }, 200, cursor, context);
		entries.push(...page.items);
		cursor = page.next;
	} while (cursor !== undefined);
	return entries;
}

/** The texts of pi.user entries whose decision is jev-unavailable and has no JEV answer in a correcting entry yet. */
function unanswered(entries: readonly EntryRecord[]): Pending[] {
	const corrected = new Set<string>();
	for (const entry of entries) {
		if (entry.kind !== REDECISION_KIND) continue;
		for (const decision of (entry.data as { decisions?: PersonDecision[] }).decisions ?? []) {
			if (decision.source === "jev") corrected.add(decision.key);
		}
	}
	const pending: Pending[] = [];
	for (const entry of entries) {
		if (entry.kind !== "pi.user") continue;
		const data = entry.data as { claudeUuid?: string; jev?: PersonDecision[] } | undefined;
		const jev = data?.jev ?? [];
		const texts = userTexts(entry);
		jev.forEach((decision, index) => {
			if (decision.source !== "jev-unavailable" || corrected.has(decision.key)) return;
			// carry-claude writes one decision per kept text block, in order; an unavailable decision's text is unmarked.
			const text = texts.length === jev.length ? texts[index] : texts.find((t) => t.startsWith(decision.textPreview));
			pending.push({ entryId: entry.id, claudeUuid: data?.claudeUuid ?? "", key: decision.key, text: text ?? decision.textPreview });
		});
	}
	return pending;
}

function userTexts(entry: EntryRecord): string[] {
	const content = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
	if (!Array.isArray(content)) return [];
	return content.filter((part) => (part as { type?: string }).type === "text").map((part) => String((part as { text?: unknown }).text ?? ""));
}
