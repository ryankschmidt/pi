import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	AgentDoc,
	CompactionEntry,
	type Conversation,
	createRegistry,
	type EntryId,
	type EntryRecord,
	Harness,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { CodemodeStoreDoc } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { carryDurable, carrySession } from "../src/carry.ts";
import { carriedPart, type TurnJudge, type TurnState } from "../src/turn-check.ts";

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

test("a stock Pi session is carried whole: messages, tool calls and results, images, edits and records", async () => {
	const root = mkdtempSync(join(tmpdir(), "carry-test-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	copyFileSync(fixture, session);
	const first = await open(root);
	const summary = await carrySession(first.harness, first.conversation, session, root, BACKGROUND_CONTEXT);
	assert.deepEqual(summary.carried, {
		"throughline.carried-record": 3,
		"pi.user": 1,
		"pi.assistant": 2,
		"pi.tool-result": 1,
		"throughline.carried-context-edit": 1,
		"throughline.carried-custom-message": 1,
	});
	const view = await first.conversation.context(BACKGROUND_CONTEXT);
	const roles = view.messages.map((message) => message.role);
	// No stock system prompt reaches the model. The carried context edit omits the original tool result; Durable puts its
	// own missing-result stand-in after the call, because every call needs a result.
	assert.deepEqual(roles, ["user", "assistant", "toolResult", "user", "assistant"]);
	assert.doesNotMatch(JSON.stringify(view.messages[2]), /a\.txt/);
	assert.match(JSON.stringify(view.messages[3]), /a custom note/);
	const image = (view.messages[0]!.content as { type: string; data?: string }[]).find((part) => part.type === "image");
	assert.equal(image?.data, "iVBORw0KGgo=");
	assert.equal(JSON.parse(readFileSync(join(root, "carried-from.json"), "utf8")).path, session);
	await first.harness.close(BACKGROUND_CONTEXT);

	appendFileSync(
		session,
		`${JSON.stringify({ type: "message", id: "e9", parentId: "e8", message: { role: "user", content: "later", timestamp: 5 } })}\n`,
	);
	const second = await open(root);
	const again = await carrySession(second.harness, second.conversation, session, root, BACKGROUND_CONTEXT);
	assert.deepEqual(again.carried, { "pi.user": 1 });
	assert.equal(again.alreadyCarried, 9);
	await second.harness.close(BACKGROUND_CONTEXT);
});

const yes: TurnJudge = async (_state, requestId) => ({ ok: true, noul: 0.97, model: "test", requestId });

async function allEntries(conversation: Conversation): Promise<EntryRecord[]> {
	return (await conversation.entries({ order: "ascending" }, 1000, undefined, BACKGROUND_CONTEXT)).items as EntryRecord[];
}

/** A running source store: the stock fixture carried in, then a fork with one more user turn. The harness stays open. */
async function sourceStore() {
	const root = mkdtempSync(join(tmpdir(), "fork-source-"));
	roots.push(root);
	const source = await open(root);
	await carrySession(source.harness, source.conversation, fixture, root, BACKGROUND_CONTEXT);
	const rootEntries = await allEntries(source.conversation);
	const forkAt = rootEntries[4]!;
	const fork = await source.conversation.fork(forkAt.id, { ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
	const added = await source.harness.commit(
		(tx) => tx.appendEntry(fork.id, { kind: "pi.user", model: [{ role: "user", content: "on the fork", timestamp: 6 } as never] }),
		BACKGROUND_CONTEXT,
	);
	return { root, source, rootEntries, forkAt, forkEntry: added };
}

async function forkInto(sourceRoot: string, upto: EntryId, judge: TurnJudge = yes) {
	const root = mkdtempSync(join(tmpdir(), "fork-dest-"));
	roots.push(root);
	const dest = await open(root);
	const before = (await allEntries(dest.conversation)).length;
	const summary = await carryDurable(dest.harness, dest.conversation, sourceRoot, Number(upto), root, judge, BACKGROUND_CONTEXT);
	const carried = (await allEntries(dest.conversation)).slice(before);
	return { root, dest, summary, carried };
}

test("forking a Durable store at entry N carries exactly the entries through N, images and edits kept", async () => {
	const { root, source, rootEntries } = await sourceStore();
	const n = rootEntries[6]!;
	// The source program keeps its store open while the fork reads it.
	const { root: destRoot, dest, summary, carried } = await forkInto(root, n.id);
	const expected = rootEntries.filter((entry) => Number(entry.id) <= Number(n.id));
	assert.equal(carried.length, expected.length);
	assert.deepEqual(carried.map(carriedPart), expected.map(carriedPart));
	const image = (carried.find((entry) => entry.kind === "pi.user")!.model![0]!.content as { type: string; data?: string }[]).find(
		(part) => part.type === "image",
	);
	assert.equal(image?.data, "iVBORw0KGgo=");
	// The carried context edit points at the carried copy of its target, so the model context matches the source's.
	const sourceView = await source.conversation.context(BACKGROUND_CONTEXT, { at: n.id });
	const destView = await dest.conversation.context(BACKGROUND_CONTEXT);
	assert.deepEqual(destView.messages, sourceView.messages);
	const file = JSON.parse(readFileSync(join(destRoot, "carried-from.json"), "utf8"));
	assert.equal(file.source, root);
	assert.equal(file.upto, Number(n.id));
	assert.equal(file.sourceEntries, expected.length);
	assert.equal(file.turnCheck.verdict, "match");
	assert.equal(file.turnCheck.recordsEqual, true);
	assert.equal(summary.alreadyCarried, false);
	await dest.harness.close(BACKGROUND_CONTEXT);
	await source.harness.close(BACKGROUND_CONTEXT);
});

test("forking at a turn of a forked conversation includes the history it inherited", async () => {
	const { root, source, rootEntries, forkAt, forkEntry } = await sourceStore();
	const { dest, carried } = await forkInto(root, forkEntry.id);
	const inherited = rootEntries.filter((entry) => Number(entry.id) <= Number(forkAt.id));
	assert.deepEqual(carried.map(carriedPart), [...inherited, forkEntry].map(carriedPart));
	await dest.harness.close(BACKGROUND_CONTEXT);
	await source.harness.close(BACKGROUND_CONTEXT);
});

test("one turn forked twice gives two independent stores; a restart carries nothing again", async () => {
	const { root, source, rootEntries } = await sourceStore();
	const n = rootEntries[3]!;
	const a = await forkInto(root, n.id);
	const b = await forkInto(root, n.id);
	assert.deepEqual(a.carried.map(carriedPart), b.carried.map(carriedPart));
	await a.dest.harness.commit(
		(tx) => tx.appendEntry(a.dest.conversation.id, { kind: "pi.user", model: [{ role: "user", content: "only in a", timestamp: 7 } as never] }),
		BACKGROUND_CONTEXT,
	);
	assert.equal((await allEntries(a.dest.conversation)).length, (await allEntries(b.dest.conversation)).length + 1);
	assert.doesNotMatch(JSON.stringify(await allEntries(b.dest.conversation)), /only in a/);
	const again = await carryDurable(a.dest.harness, a.dest.conversation, root, Number(n.id), a.root, yes, BACKGROUND_CONTEXT);
	assert.equal(again.alreadyCarried, true);
	assert.deepEqual(again.carried, {});
	await assert.rejects(
		carryDurable(a.dest.harness, a.dest.conversation, root, Number(rootEntries[4]!.id), a.root, yes, BACKGROUND_CONTEXT),
		/CARRY_SOURCE_CHANGED/,
	);
	for (const store of [a, b]) await store.dest.harness.close(BACKGROUND_CONTEXT);
	await source.harness.close(BACKGROUND_CONTEXT);
});

test("a fork keeps the source's compaction head and its conversation state as of upto", async () => {
	const root = mkdtempSync(join(tmpdir(), "fork-compacted-"));
	roots.push(root);
	const source = await open(root);
	await carrySession(source.harness, source.conversation, fixture, root, BACKGROUND_CONTEXT);
	const id = source.conversation.id;
	const kept = (await allEntries(source.conversation))[4]!;
	// Before upto: a compaction whose head is the first kept entry, an agent set to a model and thinking level, a
	// code-mode store value, and spend in pi.usage (which Durable's own fork starts fresh).
	await source.harness.commit(async (tx) => {
		await tx.appendEntry(CompactionEntry, id, {
			model: [{ role: "user", content: "summary of the start", timestamp: 8 } as never],
			data: { reason: "manual" },
			head: kept.id,
		});
		const agent = await tx.doc(AgentDoc, id);
		agent.model = { provider: "anthropic", modelId: "claude-opus-5-5" };
		agent.thinkingLevel = "high";
		agent.instructions = "answer briefly";
		(await tx.doc(CodemodeStoreDoc, id)).values.answer = 42;
		(await tx.doc(UsageDoc, id)).tools.bash = { input: 1 } as never;
	}, BACKGROUND_CONTEXT);
	const upto = await source.harness.commit(
		(tx) => tx.appendEntry(id, { kind: "pi.user", model: [{ role: "user", content: "after the summary", timestamp: 9 } as never] }),
		BACKGROUND_CONTEXT,
	);
	// After upto: changes the fork must not see.
	await source.harness.commit(async (tx) => {
		const agent = await tx.doc(AgentDoc, id);
		agent.thinkingLevel = "low";
		agent.instructions = "changed after upto";
		(await tx.doc(CodemodeStoreDoc, id)).values.answer = 43;
		await tx.appendEntry(id, { kind: "pi.user", model: [{ role: "user", content: "after upto", timestamp: 10 } as never] });
	}, BACKGROUND_CONTEXT);

	const { root: destRoot, dest } = await forkInto(root, upto.id);
	const sourceView = await source.conversation.context(BACKGROUND_CONTEXT, { at: upto.id });
	assert.match(JSON.stringify(sourceView.messages[0]), /summary of the start/);
	assert.deepEqual((await dest.conversation.context(BACKGROUND_CONTEXT)).messages, sourceView.messages);

	const destId = dest.conversation.id;
	const sourceAgent = await source.harness.snapshotAsOf(AgentDoc, id, upto.id, BACKGROUND_CONTEXT);
	assert.equal(sourceAgent?.thinkingLevel, "high");
	// The fork keeps the cwd this program was launched with; everything else is the source's agent at upto.
	assert.deepEqual(await dest.harness.snapshot(AgentDoc, destId, BACKGROUND_CONTEXT), { ...sourceAgent, cwd: destRoot });
	assert.deepEqual(
		await dest.harness.snapshot(CodemodeStoreDoc, destId, BACKGROUND_CONTEXT),
		await source.harness.snapshotAsOf(CodemodeStoreDoc, id, upto.id, BACKGROUND_CONTEXT),
	);
	assert.deepEqual(await dest.harness.snapshot(UsageDoc, destId, BACKGROUND_CONTEXT), { models: {}, tools: {} });
	// Every conversation document of the source is named with what became of it; none is dropped without a record.
	const file = JSON.parse(readFileSync(join(destRoot, "carried-from.json"), "utf8"));
	const fresh = "fork policy initial: starts fresh, as in Durable's own fork";
	assert.deepEqual(
		[...file.documents].sort((a: { kind: string }, b: { kind: string }) => a.kind.localeCompare(b.kind)),
		[
			{ kind: "pi.agent", result: "as-of-upto", note: "cwd kept from this program's launch" },
			{ kind: "pi.codemode.store", result: "as-of-upto" },
			...["pi.inbox", "pi.live", "pi.provider", "pi.usage"].map((kind) => ({ kind, result: "initial", note: fresh })),
		],
	);
	await dest.harness.close(BACKGROUND_CONTEXT);
	await source.harness.close(BACKGROUND_CONTEXT);
});

test("a low or missing JEV answer is never reported as a matching fork", async () => {
	const { root, source, rootEntries } = await sourceStore();
	const n = rootEntries[2]!;
	let seen: TurnState | undefined;
	const low: TurnJudge = async (state, requestId) => {
		seen = state;
		return { ok: true, noul: 0.2, model: "test", requestId };
	};
	const lowFork = await forkInto(root, n.id, low);
	assert.equal(lowFork.summary.turnCheck?.verdict, "mismatch");
	assert.equal(JSON.parse(readFileSync(join(lowFork.root, "carried-from.json"), "utf8")).turnCheck.noul, 0.2);
	assert.equal(seen?.forked.last_turn, seen?.source.turn_at_upto);
	const down = await forkInto(root, n.id, async (_state, requestId) => ({ ok: false, reason: "broker unreachable", requestId }));
	assert.equal(down.summary.turnCheck?.verdict, "unchecked");
	await assert.rejects(forkInto(root, 999_999 as EntryId), /CARRY_ENTRY_NOT_FOUND/);
	for (const store of [lowFork, down]) await store.dest.harness.close(BACKGROUND_CONTEXT);
	await source.harness.close(BACKGROUND_CONTEXT);
});
