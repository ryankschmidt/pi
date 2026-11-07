import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { carrySession } from "../src/carry.ts";
import { type AskJev, attachTurnHook, buildTurnQuestions, decideLabel, FORK_PURPOSES, labelTurn, TurnLabels } from "../src/turn-hook.ts";
import { readTurns, type Turn } from "../src/turn-map.ts";

const fixture = fileURLToPath(new URL("./fixtures/stock-session.jsonl", import.meta.url));
const roots: string[] = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A stock session with two completed turns: the fixture's, then "later" answered with stopReason "stop". */
function sessionFile(): { root: string; session: string } {
	const root = mkdtempSync(join(tmpdir(), "turn-hook-test-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	copyFileSync(fixture, session);
	appendFileSync(
		session,
		`${JSON.stringify({ type: "message", id: "e9", parentId: "e8", message: { role: "user", content: "later", timestamp: 5000 } })}\n${JSON.stringify(
			{
				type: "message",
				id: "e10",
				parentId: "e9",
				message: { role: "assistant", content: [{ type: "text", text: "second reply, tests pass" }], stopReason: "stop", timestamp: 6000 },
			},
		)}\n`,
	);
	return { root, session };
}

async function open(storeDir: string) {
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(storeDir, "store.sqlite")),
		{ models: createModels(), registry: createRegistry(), env: () => new NodeExecutionEnv({ cwd: storeDir }) },
		BACKGROUND_CONTEXT,
	);
	return { harness, conversation: await harness.root(BACKGROUND_CONTEXT, { agent: { cwd: storeDir } }) };
}

type Answers = Awaited<ReturnType<AskJev>>["answers"];

/** A stub JEV: records every call it gets and answers each question from `answers`. */
function stubJev(answers: Answers): { ask: AskJev; calls: { state: Record<string, unknown>; ids: string[] }[] } {
	const calls: { state: Record<string, unknown>; ids: string[] }[] = [];
	const ask: AskJev = async (state, questions) => {
		calls.push({ state, ids: Object.keys(questions) });
		return {
			requestId: `stub-${calls.length}`,
			model: "stub",
			answers: Object.fromEntries(Object.keys(questions).map((id) => [id, answers[id]])),
			usage: { input: 10, output: 2 },
		};
	};
	return { ask, calls };
}

const clean: Answers = {
	unfinished: { type: "noul", noul: 0.1 },
	switches_task: { type: "noul", noul: 0.9 },
	unsaved_state: { type: "noul", noul: 0.2 },
	finished_unit: { type: "noul", noul: 0.9 },
	fork_for: { type: "choice", choice: "next_step", confidence: 0.8 },
};

const turn: Turn = {
	entryId: 7,
	endEntryId: 9,
	conversationId: 1,
	index: 1,
	timestamp: null,
	userText: "now write the docs",
	userTextLength: 18,
	imageCount: 0,
	replyLength: 20,
	toolCallCount: 0,
	entryCount: 3,
	replyTail: "docs written and committed",
};
const jev = { requestId: "r1", model: "stub", usage: { input: 1, output: 1 } };

describe("deciding a label from JEV's answers", () => {
	test("a finished unit with nothing unsaved or unfinished is a fork point at the end of the turn", () => {
		const label = decideLabel(turn, clean, jev);
		assert.equal(label.verdict.kind, "fork-here");
		assert.equal(label.verdict.fork, 9);
		assert.equal(label.verdict.forkFor, "next_step");
		// switches_task 0.9 >= 0.7: the turn before this one is the clean end of the previous task.
		assert.equal(label.verdict.forkBefore, 7);
	});

	test("unsaved state vetoes a fork point even when the unit looks finished (Dan's mid_operation veto)", () => {
		const label = decideLabel(turn, { ...clean, unsaved_state: { type: "noul", noul: 0.75 } }, jev);
		assert.equal(label.verdict.kind, "not-a-fork-point");
		assert.equal(label.verdict.fork, null);
		assert.equal(label.verdict.forkFor, null);
		assert.match(label.verdict.reasons.join(" "), /unsaved_state 0.75 > 0.6/);
	});

	test("thresholds are strict like Dan's: exactly 0.6 finished_unit is no fork point, exactly 0.6 unsaved is no veto", () => {
		assert.equal(decideLabel(turn, { ...clean, finished_unit: { type: "noul", noul: 0.6 } }, jev).verdict.kind, "not-a-fork-point");
		assert.equal(decideLabel(turn, { ...clean, unsaved_state: { type: "noul", noul: 0.6 } }, jev).verdict.kind, "fork-here");
		assert.equal(decideLabel(turn, { ...clean, switches_task: { type: "noul", noul: 0.7 } }, jev).verdict.forkBefore, null);
	});

	test("unfinished work and a low finished-unit answer each block the fork point", () => {
		assert.equal(decideLabel(turn, { ...clean, unfinished: { type: "noul", noul: 0.7 } }, jev).verdict.kind, "not-a-fork-point");
		assert.equal(decideLabel(turn, { ...clean, finished_unit: { type: "noul", noul: 0.4 } }, jev).verdict.kind, "not-a-fork-point");
	});

	test("a low-confidence or 'none' purpose leaves forkFor null; no previous turn leaves switchesTask null", () => {
		const { switches_task: _omit, ...first } = clean;
		const unsure = decideLabel(turn, { ...first, fork_for: { type: "choice", choice: "review", confidence: 0.3 } }, jev);
		assert.equal(unsure.verdict.forkFor, null);
		assert.equal(unsure.answers.switchesTask, null);
		assert.equal(unsure.verdict.forkBefore, null);
		assert.equal(decideLabel(turn, { ...clean, fork_for: { type: "choice", choice: "none", confidence: 0.9 } }, jev).verdict.forkFor, null);
	});

	test("a missing answer throws instead of becoming a default", () => {
		const { finished_unit: _omit, ...partial } = clean;
		assert.throws(() => decideLabel(turn, partial, jev), /finished_unit is not a noul/);
	});

	test("the question set asks switches_task only when an earlier turn exists, and offers every fork purpose", () => {
		assert.deepEqual(Object.keys(buildTurnQuestions(false)), ["unfinished", "unsaved_state", "finished_unit", "fork_for"]);
		assert.ok("switches_task" in buildTurnQuestions(true));
		const forkFor = buildTurnQuestions(true).fork_for;
		assert.equal(forkFor.type, "choice");
		if (forkFor.type === "choice") assert.deepEqual(forkFor.criteria, FORK_PURPOSES);
	});
});

describe("the turn-end hook on a real Durable store", () => {
	test("labels each completed turn as it is stored and writes the label as a store document", async () => {
		const { root, session } = sessionFile();
		const { harness, conversation } = await open(root);
		const { ask, calls } = stubJev(clean);
		const lines: string[] = [];
		const hook = attachTurnHook(harness, root, BACKGROUND_CONTEXT, ask, (line) => lines.push(line));
		await carrySession(harness, conversation, session, root, BACKGROUND_CONTEXT);
		await hook.idle();
		hook.detach();
		const { turns } = readTurns(root);
		assert.equal(calls.length, 2, lines.join("\n"));
		// The first turn has no earlier turn, so no switch question; the second names the first as previous_turn.
		assert.ok(!calls[0].ids.includes("switches_task"));
		assert.ok(calls[1].ids.includes("switches_task"));
		assert.deepEqual(calls[1].state.previous_requests, [turns[0].userText.slice(0, 200)]);
		const stored = await harness.snapshot(TurnLabels, BACKGROUND_CONTEXT);
		assert.deepEqual(Object.keys(stored?.byEntry ?? {}).map(Number).sort((a, b) => a - b), turns.map((t) => t.entryId));
		const second = stored!.byEntry[String(turns[1].entryId)];
		assert.equal(second.verdict.kind, "fork-here");
		assert.equal(second.verdict.fork, turns[1].endEntryId);
		assert.equal(second.verdict.forkBefore, turns[1].entryId);
		assert.equal(second.jev.requestId, "stub-2");
		await harness.close(BACKGROUND_CONTEXT);
	});

	test("labels are advisory: the conversation's entries are unchanged and a failed JEV call stores nothing", async () => {
		const { root, session } = sessionFile();
		const { harness, conversation } = await open(root);
		await carrySession(harness, conversation, session, root, BACKGROUND_CONTEXT);
		const before = await conversation.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
		const { turns } = readTurns(root);
		const refused: AskJev = async () => {
			throw new Error("JEV broker refused");
		};
		await assert.rejects(labelTurn(harness, root, turns[1].endEntryId, BACKGROUND_CONTEXT, refused), /refused/);
		assert.deepEqual((await harness.snapshot(TurnLabels, BACKGROUND_CONTEXT))?.byEntry ?? {}, {});
		const label = await labelTurn(harness, root, turns[1].endEntryId, BACKGROUND_CONTEXT, stubJev(clean).ask);
		assert.equal(label?.entryId, turns[1].entryId);
		const afterPage = await conversation.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
		assert.deepEqual(
			afterPage.items.map((entry) => entry.id),
			before.items.map((entry) => entry.id),
		);
		assert.equal(await labelTurn(harness, root, 999_999, BACKGROUND_CONTEXT, stubJev(clean).ask), undefined);
		await harness.close(BACKGROUND_CONTEXT);
	});
});
