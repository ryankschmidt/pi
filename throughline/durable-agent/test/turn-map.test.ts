import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
	applyAnswers,
	buildQuestions,
	buildState,
	FORK_FIT_THRESHOLD,
	readTurns,
	renderHtml,
	TURN_ROLES,
	type TurnMap,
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

/** A real Durable store with two user turns: the carried fixture turn, then "later" with a text reply. */
async function twoTurnStore(): Promise<{ root: string; userIds: number[] }> {
	const root = mkdtempSync(join(tmpdir(), "turn-map-test-"));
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
				message: { role: "assistant", content: [{ type: "text", text: "second reply" }], timestamp: 6000 },
			},
		)}\n`,
	);
	const { harness, conversation } = await open(root);
	await carrySession(harness, conversation, session, root, BACKGROUND_CONTEXT);
	const page = await conversation.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
	const userIds = page.items.filter((entry) => entry.kind === "pi.user").map((entry) => Number(entry.id));
	await harness.close(BACKGROUND_CONTEXT);
	return { root, userIds };
}

describe("reading turns", () => {
	test("lists each user turn with the EntryIds Durable assigned, without writing the store", async () => {
		const { root, userIds } = await twoTurnStore();
		const before = createHash("sha256").update(readFileSync(join(root, "store.sqlite"))).digest("hex");
		const { turns, conversations } = readTurns(root);
		const afterHash = createHash("sha256").update(readFileSync(join(root, "store.sqlite"))).digest("hex");
		assert.equal(afterHash, before);
		assert.equal(conversations.length, 1);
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
		const { root } = await twoTurnStore();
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
});

describe("JEV questions", () => {
	test("one role choice and one unfinished noul per turn, naming fields the state carries", async () => {
		const { root } = await twoTurnStore();
		const { turns } = readTurns(root);
		const questions = buildQuestions(turns, undefined);
		const state = buildState(turns, undefined) as { turns: Record<string, Record<string, unknown>> };
		assert.equal(Object.keys(questions).length, turns.length * 2);
		for (const turn of turns) {
			const key = `t${turn.entryId}`;
			assert.deepEqual(questions[`${key}_role`], {
				type: "choice",
				instructions: `What does the user message \`turns.${key}.user_text\` start or decide in this conversation with a coding agent?`,
				criteria: TURN_ROLES,
			});
			assert.equal(questions[`${key}_unfinished`]!.type, "noul");
			assert.equal(state.turns[key]!.user_text, turn.userText);
			assert.ok("agent_final_words" in state.turns[key]!);
		}
		const withTask = buildQuestions(turns, "fix the composer");
		assert.equal(Object.keys(withTask).length, turns.length * 4);
		assert.equal(withTask[`t${turns[0]!.entryId}_ontask`]!.type, "noul");
		assert.equal((buildState(turns, "fix the composer") as { fork_task: string }).fork_task, "fix the composer");
	});

	test("code applies the thresholds and ranks fork points, recommending none below the fork-fit threshold", () => {
		const turn = (entryId: number, endEntryId: number) => ({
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
		const map: TurnMap = { schema: "throughline.durable-turn-map.v1", store: "s", generatedAt: "", conversations: [], turns: [turn(2, 5), turn(6, 9)] };
		applyAnswers(
			map,
			{
				t2_role: { type: "choice", choice: "new_task", confidence: 0.9 },
				t2_unfinished: { type: "noul", noul: 0.8 },
				t2_forkfit: { type: "noul", noul: 0.7 },
				t6_role: { type: "choice", choice: "question", confidence: 0.6 },
				t6_unfinished: { type: "noul", noul: 0.2 },
				t6_forkfit: { type: "noul", noul: 0.7 },
			},
			"task",
		);
		assert.equal(map.turns[0]!.judgment!.leavesWorkUnfinished, true);
		assert.equal(map.turns[1]!.judgment!.leavesWorkUnfinished, false);
		// Equal fit: the later turn wins because it carries more of the conversation.
		assert.deepEqual(
			map.forkFor!.ranked.map((row) => row.entryId),
			[6, 2],
		);
		assert.equal(map.forkFor!.recommended, 9);
		assert.equal(map.forkFor!.basis, "fork-fit");
		assert.match(renderHtml(map), /fork at entry <b>9<\/b>/);

		const weak: TurnMap = { ...map, turns: [turn(2, 5)], forkFor: undefined };
		applyAnswers(
			weak,
			{
				t2_role: { type: "choice", choice: "none", confidence: 0.4 },
				t2_unfinished: { type: "noul", noul: 0.5 },
				t2_forkfit: { type: "noul", noul: FORK_FIT_THRESHOLD - 0.01 },
				t2_ontask: { type: "noul", noul: 0.2 },
			},
			"task",
		);
		assert.equal(weak.forkFor!.recommended, null);
		assert.equal(weak.forkFor!.basis, "none");
		assert.match(renderHtml(weak), /no turn reached the fork-fit or on-task threshold/);

		// Weak fork fit everywhere, but two turns work on the task: fork after the later of them.
		const onTask: TurnMap = { ...map, turns: [turn(2, 5), turn(6, 9), turn(10, 12)], forkFor: undefined };
		const low = { type: "noul" as const, noul: 0.3 };
		applyAnswers(
			onTask,
			{
				t2_role: { type: "choice", choice: "new_task", confidence: 0.9 },
				t2_unfinished: low,
				t2_forkfit: low,
				t2_ontask: { type: "noul", noul: 0.9 },
				t6_role: { type: "choice", choice: "redirect", confidence: 0.9 },
				t6_unfinished: low,
				t6_forkfit: low,
				t6_ontask: { type: "noul", noul: 0.8 },
				t10_role: { type: "choice", choice: "question", confidence: 0.9 },
				t10_unfinished: low,
				t10_forkfit: { type: "noul", noul: 0.4 },
				t10_ontask: { type: "noul", noul: 0.1 },
			},
			"task",
		);
		assert.equal(onTask.forkFor!.ranked[0]!.entryId, 10);
		assert.equal(onTask.forkFor!.recommended, 9);
		assert.equal(onTask.forkFor!.basis, "last-on-task-turn");
	});
});
