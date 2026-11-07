import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { type Conversation, createRegistry, type EntryId, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { forkConversation, listConversations } from "../src/conversations.ts";

const roots: string[] = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A store with one root conversation: two turns, a compaction, a third turn (entry N), new instructions, a fourth turn. */
async function storeWithHistory() {
	const root = mkdtempSync(join(tmpdir(), "in-store-fork-test-"));
	roots.push(root);
	const faux = fauxProvider({ provider: "faux-test", api: "faux-test" });
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	faux.setResponses([
		fauxAssistantMessage("a1"),
		fauxAssistantMessage("a2"),
		fauxAssistantMessage("SUMMARY of one and two"),
		fauxAssistantMessage("a3"),
		fauxAssistantMessage("a4"),
		fauxAssistantMessage("f1"),
	]);
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(root, "store.sqlite")),
		{
			models,
			registry: createRegistry(),
			env: () => new NodeExecutionEnv({ cwd: root }),
			// Keep almost nothing, so the manual compaction of a two-turn history has something to summarize.
			settings: { compaction: { keepRecentTokens: 1 } },
		},
		ctx,
	);
	harness.resume();
	const source = await harness.root(ctx, {
		agent: { cwd: root, model: { provider: model.provider, modelId: model.id }, instructions: "first instructions" },
	});
	const turn = async (conversation: Conversation, text: string) => {
		const submission = await conversation.submit({ type: "input", content: text, requestId: text }, ctx);
		const settled = await submission.wait(ctx);
		assert.equal(settled.status, "done", `turn ${text} settles`);
	};
	await turn(source, "one");
	await turn(source, "two");
	const taskId = await source.compact(undefined, ctx);
	while ((await harness.inspect(ctx)).tasks.some((task) => task.record.id === taskId)) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	await turn(source, "three");
	const atN = (await source.entries({ order: "descending" }, 1, undefined, ctx)).items[0]!.id;
	await source.configure({ instructions: "later instructions" }, ctx);
	await turn(source, "four");
	return { harness, source, atN, turn, model };
}

const ids = async (conversation: Conversation) =>
	(await conversation.entries({ order: "ascending" }, 1000, undefined, ctx)).items.map((entry) => Number(entry.id));

test("a fork at entry N holds entries 1..N, the compaction head and the agent as of N", async () => {
	const { harness, source, atN } = await storeWithHistory();
	const view = await source.context(ctx, { at: atN });
	assert.equal(view.head?.kind, "pi.compaction", "the source context at N starts at its compaction");

	const fork = await forkConversation(source, { atEntryId: atN }, ctx);
	assert.notEqual(fork.id, source.id);
	assert.deepEqual(
		await ids(fork),
		(await ids(source)).filter((id) => id <= Number(atN)),
		"the fork's history is the source's entries 1..N, shared, not copied",
	);
	const forkView = await fork.context(ctx);
	assert.equal(forkView.head?.id, view.head?.id, "the same compaction entry is the fork's head");
	assert.deepEqual(forkView.messages, view.messages, "the fork's model context equals the source's context at N");
	assert.equal((await fork.agent(ctx)).instructions, "first instructions", "agent state as of N, not the later change");
	assert.equal((await source.agent(ctx)).instructions, "later instructions");
	await harness.close(ctx);
});

test("one entry forked twice gives two conversations with the same history; the source is unchanged", async () => {
	const { harness, source, atN, turn } = await storeWithHistory();
	const sourceIds = await ids(source);
	const sourceMessages = (await source.context(ctx)).messages;

	const first = await forkConversation(source, { atEntryId: atN }, ctx);
	const second = await forkConversation(source, { atEntryId: atN }, ctx);
	assert.notEqual(first.id, second.id);
	assert.deepEqual(await ids(first), await ids(second));
	assert.deepEqual((await first.context(ctx)).messages, (await second.context(ctx)).messages);

	await turn(first, "fork turn");
	assert.equal((await ids(first)).length > (await ids(second)).length, true, "a turn in one fork stays in that fork");
	assert.deepEqual(await ids(source), sourceIds, "the source's entries are unchanged");
	assert.deepEqual((await source.context(ctx)).messages, sourceMessages, "the source's context is unchanged");

	const listed = await listConversations(harness, source.id, ctx);
	assert.deepEqual(
		listed.map((summary) => [summary.kind, summary.parentId ?? null, summary.forkedAt ?? null, summary.bound]),
		[
			["root", null, null, true],
			["fork", Number(source.id), Number(atN), false],
			["fork", Number(source.id), Number(atN), false],
		],
	);
	await harness.close(ctx);
});

test("a fork can set its own model and thinking level; the source keeps its own", async () => {
	const { harness, source, atN, model } = await storeWithHistory();
	const other = { provider: "faux-test", modelId: `${model.id}-other` };
	const fork = await forkConversation(source, { atEntryId: atN as EntryId, model: other, thinking: "high" }, ctx);
	const agent = await fork.agent(ctx);
	assert.deepEqual(agent.model, other);
	assert.equal(agent.thinkingLevel, "high");
	const sourceAgent = await source.agent(ctx);
	assert.deepEqual(sourceAgent.model, { provider: model.provider, modelId: model.id });
	assert.notEqual(sourceAgent.thinkingLevel, "high");
	await harness.close(ctx);
});
