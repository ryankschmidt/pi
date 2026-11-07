// Turn-end hook of a Pi Durable store: after each completed turn, JEV answers typed questions over the turn text and
// code writes a labeled, advisory record on that turn in the store, so fork points are known as the work goes.
//
// Adapted from IndyDevDan's level-7 "should I compact" check (four questions after every turn, numbers in code,
// judgment in JEV). Ryan's agents fork at a prior turn instead of compacting, so the token lines and the compaction
// request are dropped: the answers mark where a fork would start cleanly and what it would be for. The record never
// changes the conversation; nothing reads it back into the model's context.

import type { Context } from "@earendil-works/chord";
import { defineDoc, type EntryRecord, type Harness } from "@earendil-works/pi-durable";
import { askJev, readTurns, type Turn } from "./turn-map.ts";

type NoulQuestion = { type: "noul"; instructions: string };
type ChoiceQuestion = { type: "choice"; instructions: string; criteria: Record<string, string> };
type JevAnswer = { type: "noul"; noul: number } | { type: "choice"; choice: string; confidence: number };

/** The JEV call the hook makes: turn-map's broker call in the program, a stub in tests. */
export type AskJev = (
	state: Record<string, unknown>,
	questions: Record<string, NoulQuestion | ChoiceQuestion>,
) => Promise<{ requestId: string; model: string | null; answers: Record<string, JevAnswer>; usage: { input: number; output: number } }>;

/** Why a turn is or is not a fork point; every reason names the answer and threshold that produced it. */
export type TurnVerdict = {
	kind: "fork-here" | "not-a-fork-point";
	/** `fork(fork)` keeps this turn's whole exchange; set only for `fork-here`. */
	fork: number | null;
	/** What a fork from here is for (JEV's choice at or above FORK_FOR_CONFIDENCE), else null. */
	forkFor: string | null;
	/** Set when this turn switches task: `forkBefore(forkBefore)` is the clean end of the previous task. */
	forkBefore: number | null;
	reasons: string[];
};

/** The advisory record the hook stores for one completed turn. */
export type TurnLabel = {
	schema: "throughline.durable-turn-label.v1";
	conversationId: number;
	entryId: number;
	endEntryId: number;
	labeledAt: string;
	answers: {
		unfinished: number;
		switchesTask: number | null;
		unsavedState: number;
		finishedUnit: number;
		forkFor: { choice: string; confidence: number };
	};
	verdict: TurnVerdict;
	thresholds: typeof THRESHOLDS;
	jev: { requestId: string; model: string | null; inputTokens: number; outputTokens: number };
};

/** Labels by the user EntryId of their turn (EntryIds are Session-global). */
export const TurnLabels = defineDoc<{ byEntry: Record<string, TurnLabel> }>({
	kind: "throughline.turn-labels",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({ byEntry: {} }),
});

/**
 * Code thresholds over JEV's answers, each a strict "above": finishedUnit and unsavedVeto are Dan's at_boundary > 0.6
 * and mid_operation > 0.6 (should-compact.ts decideTier), switchesTask his switched_gears > 0.7. The others are ours.
 */
export const THRESHOLDS = { finishedUnit: 0.6, unsavedVeto: 0.6, unfinished: 0.6, switchesTask: 0.7, forkForConfidence: 0.5 };

/** What a fork from the end of a turn would be for; JEV picks one. */
export const FORK_PURPOSES: Record<string, string> = {
	next_step: "continue the same task with its next step",
	new_task: "start a different task that needs this conversation's context",
	review: "review, test or validate the work this turn finished",
	redo: "try this turn's work again a different way",
	none: "none of these; the end of this turn is not a useful place to branch from",
};

/** Attach the hook: each stored assistant entry that ends a turn (stopReason "stop") queues one label, in order. */
export function attachTurnHook(
	harness: Harness,
	storeDir: string,
	context: Context,
	ask: AskJev = askJev,
	log: (line: string) => void = () => undefined,
): { detach(): void; idle(): Promise<void> } {
	let chain: Promise<void> = Promise.resolve();
	const observation = harness.observeCommits({
		advance(publication) {
			for (const change of publication.changes) {
				if (change.type !== "entry" || !endsTurn(change.value)) continue;
				const entryId = Number(change.value.id);
				// The observer is synchronous and runs after the commit stored; the JEV call happens outside any transaction.
				chain = chain
					.then(() => labelTurn(harness, storeDir, entryId, context, ask))
					.then(
						(label) => log(label ? `turn label ${label.entryId}: ${label.verdict.kind}` : `turn label: no turn holds entry ${entryId}`),
						(error: unknown) => log(`turn label failed for entry ${entryId}: ${String(error)}`),
					);
			}
		},
		end() {},
	});
	return { detach: () => observation.detach(), idle: () => chain };
}

function endsTurn(entry: EntryRecord): boolean {
	const message = entry.model?.[0] as { stopReason?: string } | undefined;
	return entry.kind === "pi.assistant" && message?.stopReason === "stop";
}

/** Read the turn holding `entryId`, ask JEV about it with no transaction open, then store its label in one commit. */
export async function labelTurn(
	harness: Harness,
	storeDir: string,
	entryId: number,
	context: Context,
	ask: AskJev = askJev,
): Promise<TurnLabel | undefined> {
	const { turns } = readTurns(storeDir);
	const index = turns.findIndex((turn) => turn.entryId <= entryId && entryId <= turn.endEntryId);
	if (index < 0) return undefined;
	const turn = turns[index];
	// Dan's previous_work: the earlier requests of the same conversation, newest last.
	const previous = turns.slice(Math.max(0, index - PREVIOUS_REQUESTS), index).filter((t) => t.conversationId === turn.conversationId);
	const questions = buildTurnQuestions(previous.length > 0);
	const result = await ask(buildTurnState(turn, previous), questions);
	const label = decideLabel(turn, result.answers, result);
	await harness.commit(async (tx) => {
		const stored = await tx.doc(TurnLabels);
		stored.byEntry[String(turn.entryId)] = label;
	}, context);
	return label;
}

const PREVIOUS_REQUESTS = 5;

/** The typed questions for one turn; `switches_task` is asked only when the conversation has an earlier turn. */
export function buildTurnQuestions(hasPrevious: boolean): Record<string, NoulQuestion | ChoiceQuestion> {
	return {
		unfinished: {
			type: "noul",
			instructions:
				"Do the agent's final words in `turn.agent_final_words` state or show that work the user assigned in `turn.user_text` is not finished yet?",
		},
		...(hasPrevious
			? {
					switches_task: {
						type: "noul",
						instructions:
							"Does `turn.user_text` ask the agent to switch to a different task from the earlier work in `previous_requests` (a new feature, file area or goal), rather than continue, follow up on or fix it?",
					} satisfies NoulQuestion,
				}
			: {}),
		unsaved_state: {
			type: "noul",
			instructions:
				"Do `turn.agent_final_words` name work or state that exists only in the conversation and is not yet saved to a file, commit or store: half-applied edits, a plan being executed step by step, or decisions not yet written down?",
		},
		finished_unit: {
			type: "noul",
			instructions:
				"Did the turn `turn` finish a unit of work, judging by `turn.agent_final_words`: tests passed, a commit was made, a summary was given, or a question was asked of the user?",
		},
		fork_for: {
			type: "choice",
			instructions: "If the conversation were forked from the end of the turn `turn`, what would that fork most naturally be for?",
			criteria: FORK_PURPOSES,
		},
	};
}

/** The JEV state the questions name: this turn's text and, when present, the earlier requests (200 characters each). */
export function buildTurnState(turn: Turn, previous: readonly Turn[]): Record<string, unknown> {
	return {
		turn: { user_text: turn.userText, agent_final_words: turn.replyTail, tool_calls: turn.toolCallCount },
		...(previous.length === 0 ? {} : { previous_requests: previous.map((t) => t.userText.slice(0, 200)) }),
	};
}

/** Code's decision over JEV's answers; a missing or mistyped answer throws rather than becoming a default. */
export function decideLabel(
	turn: Turn,
	answers: Record<string, JevAnswer>,
	jev: { requestId: string; model: string | null; usage: { input: number; output: number } },
): TurnLabel {
	const noul = (id: string): number => {
		const answer = answers[id];
		if (answer?.type !== "noul") throw new Error(`JEV answer ${id} is not a noul`);
		return answer.noul;
	};
	const forkFor = answers.fork_for;
	if (forkFor?.type !== "choice") throw new Error("JEV answer fork_for is not a choice");
	const unfinished = noul("unfinished");
	const switchesTask = answers.switches_task === undefined ? null : noul("switches_task");
	const unsavedState = noul("unsaved_state");
	const finishedUnit = noul("finished_unit");
	const reasons: string[] = [];
	// Strict "above" on every line, as in Dan's decideTier.
	if (finishedUnit <= THRESHOLDS.finishedUnit) reasons.push(`finished_unit ${finishedUnit.toFixed(2)} <= ${THRESHOLDS.finishedUnit}`);
	if (unsavedState > THRESHOLDS.unsavedVeto) reasons.push(`unsaved_state ${unsavedState.toFixed(2)} > ${THRESHOLDS.unsavedVeto}`);
	if (unfinished > THRESHOLDS.unfinished) reasons.push(`unfinished ${unfinished.toFixed(2)} > ${THRESHOLDS.unfinished}`);
	const here = reasons.length === 0;
	if (here) reasons.push(`finished_unit ${finishedUnit.toFixed(2)} > ${THRESHOLDS.finishedUnit}, no unsaved state, nothing left unfinished`);
	const switches = switchesTask !== null && switchesTask > THRESHOLDS.switchesTask;
	if (switches) reasons.push(`switches_task ${switchesTask.toFixed(2)} > ${THRESHOLDS.switchesTask}: the turn before is the clean end of the previous task`);
	const purposeKnown = here && forkFor.confidence >= THRESHOLDS.forkForConfidence && forkFor.choice !== "none";
	return {
		schema: "throughline.durable-turn-label.v1",
		conversationId: turn.conversationId,
		entryId: turn.entryId,
		endEntryId: turn.endEntryId,
		labeledAt: new Date().toISOString(),
		answers: { unfinished, switchesTask, unsavedState, finishedUnit, forkFor: { choice: forkFor.choice, confidence: forkFor.confidence } },
		verdict: {
			kind: here ? "fork-here" : "not-a-fork-point",
			fork: here ? turn.endEntryId : null,
			forkFor: purposeKnown ? forkFor.choice : null,
			forkBefore: switches ? turn.entryId : null,
			reasons,
		},
		thresholds: THRESHOLDS,
		jev: { requestId: jev.requestId, model: jev.model, inputTokens: jev.usage.input, outputTokens: jev.usage.output },
	};
}
