import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, type EntryId, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { carrySession } from "../src/carry.ts";
import {
	type AskJev,
	applyAnswers,
	buildQuestions,
	buildState,
	buildTurnMap,
	type ConversationInfo,
	type JevAnswer,
	readPair,
	readTurns,
	renderHtml,
	TURN_ROLES,
	TURNS_PER_CALL,
	type Turn,
	type TurnMap,
	validateAnswers,
} from "../src/turn-map.ts";

const fixture = fileURLToPath(new URL("./fixtures/stock-session.jsonl", import.meta.url));
const roots: string[] = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

async function open(storeDir: string) {
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(storeDir, "store.sqlite")),
		{ models: createModels(), registry: createRegistry(), env: () => new NodeExecutionEnv({ cwd: storeDir }) },
		BACKGROUND_CONTEXT,
	);
	return { harness, conversation: await harness.root(BACKGROUND_CONTEXT, { agent: { cwd: storeDir } }) };
}

const message = (id: string, parentId: string, role: "user" | "assistant", text: string, timestamp: number) =>
	JSON.stringify({
		type: "message",
		id,
		parentId,
		message: { role, content: role === "user" ? text : [{ type: "text", text }], timestamp },
	});

/** A real Durable store: the carried fixture turn, then `extra` more user turns each with a text reply. */
async function storeWithTurns(extra: number): Promise<{ root: string; userIds: number[] }> {
	const root = mkdtempSync(join(tmpdir(), "turn-map-test-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	copyFileSync(fixture, session);
	let parent = "e8";
	const lines: string[] = [];
	for (let i = 0; i < extra; i++) {
		const user = `u${i}`;
		const reply = `a${i}`;
		lines.push(message(user, parent, "user", i === 0 ? "later" : `turn ${i + 2}`, 5000 + i * 2), message(reply, user, "assistant", i === 0 ? "second reply" : `reply ${i + 2}`, 5001 + i * 2));
		parent = reply;
	}
	appendFileSync(session, `${lines.join("\n")}\n`);
	const { harness, conversation } = await open(root);
	await carrySession(harness, conversation, session, root, BACKGROUND_CONTEXT);
	const page = await conversation.entries({ order: "ascending" }, 1000, undefined, BACKGROUND_CONTEXT);
	const userIds = page.items.filter((entry) => entry.kind === "pi.user").map((entry) => Number(entry.id));
	await harness.close(BACKGROUND_CONTEXT);
	return { root, userIds };
}

/** Stub broker: answers every question the same way per pass and records each state it was sent. */
function stubAsk(perPass: readonly [Partial<Record<string, JevAnswer>>, Partial<Record<string, JevAnswer>>], seen: Record<string, unknown>[]): AskJev {
	let calls = 0;
	return async (state, questions) => {
		seen.push(state);
		const pass = calls++ % 2;
		const answers: Record<string, JevAnswer> = {};
		for (const [id, question] of Object.entries(questions)) {
			const suffix = id.slice(id.indexOf("_") + 1);
			answers[id] = perPass[pass]![suffix] ?? (question.type === "noul" ? { type: "noul", noul: 0.2 } : { type: "choice", choice: "question", confidence: 0.8 });
		}
		return { requestId: `stub-${calls}`, model: "stub", answers, usage: { input: 1, output: 1 } };
	};
}

describe("reading turns", () => {
	test("lists each user turn with the EntryIds Durable assigned, without writing store.sqlite", async () => {
		const { root, userIds } = await storeWithTurns(1);
		const before = createHash("sha256").update(readFileSync(join(root, "store.sqlite"))).digest("hex");
		const { turns, conversations } = readTurns(root);
		const afterHash = createHash("sha256").update(readFileSync(join(root, "store.sqlite"))).digest("hex");
		assert.equal(afterHash, before);
		assert.equal(conversations.length, 1);
		assert.equal(conversations[0]!.name, "Main");
		assert.equal(conversations[0]!.live, true);
		assert.deepEqual(
			turns.map((turn) => turn.entryId),
			userIds,
		);
		const [first, second] = turns;
		assert.equal(first!.userText, "look at this");
		assert.equal(first!.imageCount, 1);
		assert.equal(first!.toolCallCount, 1);
		assert.equal(first!.replyLength, "done".length);
		assert.equal(first!.endEntryId, second!.entryId - 1);
		assert.equal(second!.userText, "later");
		assert.equal(second!.timestamp, new Date(5000).toISOString());
		assert.equal(second!.replyTail, "second reply");
	});

	test("forking at a turn's endEntryId keeps that turn and drops the next one", async () => {
		const { root } = await storeWithTurns(1);
		const { turns } = readTurns(root);
		const { harness, conversation } = await open(root);
		const fork = await conversation.fork(turns[0]!.endEntryId as EntryId, { ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
		const view = await fork.context(BACKGROUND_CONTEXT);
		const text = JSON.stringify(view.messages);
		assert.match(text, /look at this/);
		assert.match(text, /done/);
		assert.doesNotMatch(text, /later/);
		await harness.close(BACKGROUND_CONTEXT);
	});

	test("a forked store groups turns by named conversation and ranks only turns visible from the live fork", async () => {
		const { root } = await storeWithTurns(1);
		const { turns: mainTurns } = readTurns(root);
		const { harness, conversation } = await open(root);
		const fork = await conversation.fork(mainTurns[0]!.endEntryId as EntryId, { ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
		const branch = join(root, "branch.jsonl");
		writeFileSync(branch, `${message("b1", "x", "user", "branch work", 9000)}\n${message("b2", "b1", "assistant", "branch reply", 9001)}\n`);
		await carrySession(harness, fork, branch, root, BACKGROUND_CONTEXT);
		await harness.close(BACKGROUND_CONTEXT);

		const seen: Record<string, unknown>[] = [];
		const onTask = { type: "noul", noul: 0.9 } as const;
		const map = await buildTurnMap(root, { forkFor: "branch work", jev: true, ask: stubAsk([{ ontask: onTask }, { ontask: onTask }], seen) });
		assert.deepEqual(
			map.conversations.map((c) => [c.name, c.kind, c.parentId ?? null, c.forkedAt ?? null, c.live, c.turnCount]),
			[
				["Main", "root", null, null, false, 2],
				[`Fork #${fork.id}`, "fork", 1, mainTurns[0]!.endEntryId, true, 1],
			],
		);
		const branchTurn = map.turns.find((turn) => turn.userText === "branch work")!;
		assert.equal(branchTurn.conversationId, Number(fork.id));
		assert.equal(branchTurn.index, 0);
		// The abandoned main turn "later" is not visible from the fork, so it is never ranked or recommended.
		assert.deepEqual(
			map.forkFor!.ranked.map((row) => row.entryId).sort((a, b) => a - b),
			[mainTurns[0]!.entryId, branchTurn.entryId],
		);
		assert.equal(map.forkFor!.conversationName, `Fork #${fork.id}`);
		assert.equal(map.forkFor!.recommended, branchTurn.endEntryId);
		const turnsState = (seen[0] as { turns: Record<string, { conversation: string }> }).turns;
		assert.equal(turnsState[`t${branchTurn.entryId}`]!.conversation, `Fork #${fork.id}`);
		const html = renderHtml(map);
		assert.match(html, /<b>Main<\/b> · conversation 1 · root/);
		assert.match(html, new RegExp(`<b>Fork #${fork.id}</b> · conversation ${fork.id} · fork from conversation 1 at entry ${mainTurns[0]!.endEntryId} · live`));
	});

	test("position counts every turn of the conversation, and answers from every batch apply (more than one batch)", async () => {
		const { root } = await storeWithTurns(TURNS_PER_CALL);
		const seen: Record<string, unknown>[] = [];
		const map = await buildTurnMap(root, { jev: true, ask: stubAsk([{}, {}], seen) });
		const total = TURNS_PER_CALL + 1;
		assert.equal(map.turns.length, total);
		assert.equal(seen.length, 4, "two batches, each asked twice");
		const last = map.turns.at(-1)!;
		const secondBatch = (seen[2] as { turns: Record<string, { position: string }> }).turns;
		assert.equal(secondBatch[`t${last.entryId}`]!.position, `${total} of ${total}`);
		assert.ok(map.turns.every((turn) => turn.judgment !== undefined));
		assert.equal(map.jev!.requestIds.length, 4);
	});
});

const turn = (entryId: number, endEntryId: number): Turn => ({
	entryId,
	endEntryId,
	conversationId: 1,
	index: 0,
	timestamp: null,
	userText: "",
	userTextLength: 0,
	imageCount: 0,
	replyLength: 0,
	toolCallCount: 0,
	entryCount: 1,
	replyTail: "",
});
const main: ConversationInfo = { id: 1, kind: "root", name: "Main", entryCount: 0, turnCount: 3, live: true, record: {} };
const mapOf = (...turns: Turn[]): TurnMap => ({ schema: "throughline.durable-turn-map.v2", store: "s", generatedAt: "", conversations: [main], turns });
const noul = (value: number) => ({ type: "noul", noul: value }) as const;
const role = (choice: string) => ({ type: "choice", choice, confidence: 0.9 }) as const;
/** Answers for one pass: per turn [forkfit, ontask, unfinished]. */
function pass(rows: Record<number, [number, number, number?]>): Record<string, JevAnswer> {
	const answers: Record<string, JevAnswer> = {};
	for (const [id, [fit, on, unfinished]] of Object.entries(rows)) {
		answers[`t${id}_role`] = role("new_task");
		answers[`t${id}_unfinished`] = noul(unfinished ?? 0.1);
		answers[`t${id}_forkfit`] = noul(fit);
		answers[`t${id}_ontask`] = noul(on);
	}
	return answers;
}

describe("JEV questions", () => {
	test("one role choice and one unfinished noul per turn, naming fields the state carries", async () => {
		const { root } = await storeWithTurns(1);
		const { turns, conversations } = readTurns(root);
		const questions = buildQuestions(turns, undefined);
		const state = buildState(turns, conversations, undefined) as { turns: Record<string, Record<string, unknown>> };
		assert.equal(Object.keys(questions).length, turns.length * 2);
		for (const t of turns) {
			const key = `t${t.entryId}`;
			assert.deepEqual(questions[`${key}_role`], {
				type: "choice",
				instructions: `What does the user message \`turns.${key}.user_text\` start or decide in this conversation with a coding agent?`,
				criteria: TURN_ROLES,
			});
			assert.equal(questions[`${key}_unfinished`]!.type, "noul");
			assert.equal(state.turns[key]!.user_text, t.userText);
			assert.equal(state.turns[key]!.conversation, "Main");
			assert.ok("agent_final_words" in state.turns[key]!);
		}
		const withTask = buildQuestions(turns, "fix the composer");
		assert.equal(Object.keys(withTask).length, turns.length * 4);
		assert.equal(withTask[`t${turns[0]!.entryId}_ontask`]!.type, "noul");
		assert.equal((buildState(turns, conversations, "fix the composer") as { fork_task: string }).fork_task, "fix the composer");
	});
});

describe("fork-for recommendation", () => {
	test("fork fit alone never picks a turn: an off-task turn with high fork fit loses to the on-task turn", () => {
		// The Nov 6 proof failure: off-task turn 395 at fork fit 0.53, on task 0.06, was recommended.
		const map = mapOf(turn(2, 5), turn(6, 9));
		applyAnswers(map, [pass({ 2: [0.3, 0.9], 6: [0.9, 0.05] }), pass({ 2: [0.3, 0.9], 6: [0.9, 0.05] })], "task");
		assert.equal(map.forkFor!.ranked[0]!.entryId, 6, "the off-task turn ranks first on fork fit");
		assert.equal(map.forkFor!.recommended, 5);
		assert.equal(map.forkFor!.basis, "last-on-task-turn");
		assert.equal(map.forkFor!.certainty, "certain");
	});

	test("an on-task turn that clears fork fit is picked over a later on-task turn", () => {
		const map = mapOf(turn(2, 5), turn(6, 9));
		applyAnswers(map, [pass({ 2: [0.85, 0.9], 6: [0.2, 0.8] }), pass({ 2: [0.8, 0.95], 6: [0.25, 0.85] })], "task");
		assert.equal(map.forkFor!.recommended, 5);
		assert.equal(map.forkFor!.basis, "fork-fit-on-task");
		assert.equal(map.forkFor!.certainty, "certain");
		assert.match(renderHtml(map), /fork at entry <b>5<\/b>/);
	});

	test("no on-task turn: no recommendation", () => {
		const map = mapOf(turn(2, 5));
		applyAnswers(map, [pass({ 2: [0.9, 0.1] }), pass({ 2: [0.9, 0.1] })], "task");
		assert.equal(map.forkFor!.recommended, null);
		assert.equal(map.forkFor!.basis, "none");
		assert.match(renderHtml(map), /no on-task turn reached the thresholds/);
	});
});

describe("answer instability", () => {
	test("a pair is uncertain when it splits across the threshold or sits within the margin", () => {
		assert.equal(readPair(0.49, 0.55, 0.5).reading, "uncertain");
		assert.equal(readPair(0.54, 0.56, 0.5).reading, "uncertain");
		assert.equal(readPair(0.7, 0.8, 0.5).reading, "above");
		assert.equal(readPair(0.1, 0.3, 0.5).reading, "below");
		assert.deepEqual(readPair(0.49, 0.55, 0.5).answers, [0.49, 0.55]);
	});

	test("both passes are stored; a turn whose unfinished pair is unsure is marked uncertain, not unfinished", () => {
		const map = mapOf(turn(2, 5));
		applyAnswers(map, [pass({ 2: [0.1, 0.1, 0.49] }), pass({ 2: [0.1, 0.1, 0.55] })], undefined);
		assert.deepEqual(map.turns[0]!.judgment!.unfinished.answers, [0.49, 0.55]);
		assert.equal(map.turns[0]!.judgment!.status, "uncertain");
		assert.equal(map.forkFor, undefined);
	});

	test("a recommendation resting on a split on-task pair says it is uncertain and names the candidates", () => {
		// Turn 6 is on task in pass 1 (0.53) and off task in pass 2 (0.47); turn 2 is solidly on task.
		const map = mapOf(turn(2, 5), turn(6, 9));
		applyAnswers(map, [pass({ 2: [0.2, 0.9], 6: [0.2, 0.53] }), pass({ 2: [0.2, 0.9], 6: [0.2, 0.47] })], "task");
		const fork = map.forkFor!;
		assert.equal(fork.certainty, "uncertain");
		assert.match(fork.why, /two JEV passes pick different points \(9 and 5\)/);
		assert.deepEqual([...fork.candidates].sort((a, b) => a - b), [5, 9]);
		assert.match(renderHtml(map), /Uncertain: uncertain: the two JEV passes/);
	});

	test("a later turn within the margin makes the last-on-task pick uncertain even when both passes agree", () => {
		const map = mapOf(turn(2, 5), turn(6, 9));
		applyAnswers(map, [pass({ 2: [0.2, 0.9], 6: [0.2, 0.44] }), pass({ 2: [0.2, 0.9], 6: [0.2, 0.46] })], "task");
		assert.equal(map.forkFor!.recommended, 5);
		assert.equal(map.forkFor!.certainty, "uncertain");
		assert.match(map.forkFor!.why, /6/);
	});
});

describe("malformed answers", () => {
	const questions = buildQuestions([turn(2, 5)], "task");
	const good = pass({ 2: [0.2, 0.9] });

	test("validateAnswers throws on a missing answer, a wrong type, a noul out of range, or a choice outside the criteria", () => {
		assert.doesNotThrow(() => validateAnswers(questions, good));
		const { t2_forkfit: _dropped, ...missing } = good;
		assert.throws(() => validateAnswers(questions, missing), /did not answer t2_forkfit/);
		assert.throws(() => validateAnswers(questions, { ...good, t2_forkfit: { type: "noul" } }), /not a number in \[0, 1\]/);
		assert.throws(() => validateAnswers(questions, { ...good, t2_ontask: { type: "noul", noul: 1.4 } }), /not a number in \[0, 1\]/);
		assert.throws(() => validateAnswers(questions, { ...good, t2_ontask: { type: "error" } }), /answered t2_ontask as error/);
		assert.throws(() => validateAnswers(questions, { ...good, t2_role: { type: "choice", choice: "chat", confidence: 0.9 } }), /not one of its criteria/);
	});

	test("applyAnswers throws instead of dropping a turn or defaulting a bad on-task answer to 0", () => {
		const bad = { ...good, t2_ontask: { type: "error" } } as unknown as Record<string, JevAnswer>;
		assert.throws(() => applyAnswers(mapOf(turn(2, 5)), [good, bad], "task"), /t2_ontask is missing or not a noul/);
		const noRole = { ...good, t2_role: { type: "choice", choice: "chat", confidence: 1 } } as Record<string, JevAnswer>;
		assert.throws(() => applyAnswers(mapOf(turn(2, 5)), [noRole, good], undefined), /t2_role is missing or not a turn role/);
	});

	test("buildTurnMap produces no map when the broker returns a malformed answer", async () => {
		const { root } = await storeWithTurns(0);
		const broken: AskJev = async (_state, qs) => ({
			requestId: "stub",
			model: "stub",
			answers: Object.fromEntries(Object.keys(qs).map((id) => [id, { type: "noul" } as unknown as JevAnswer])),
			usage: { input: 0, output: 0 },
		});
		await assert.rejects(buildTurnMap(root, { jev: true, ask: broken }), /JEV answered|not a number/);
	});
});
