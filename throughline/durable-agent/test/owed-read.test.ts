// What each thread owes now (src/owed-read.ts), read from real stores the program's own code wrote: deliverables recorded
// when a message arrived and adopted or left by the agent (work.ts), a blocked step, a rewind, a second thread living in
// the same store and a rewind inside it. The default prints only the conversation each thread shows now; where the store
// cannot tell (a thread forked in before the store recorded what each thread shows), rows say `shown: null`. A store the reader cannot read is named and the others are still read, with
// nothing written. The command is run at the real entry: src/main.ts, or the built main.mjs when
// DURABLE_AGENT_TEST_ENTRY names it, one child process at a time.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type Conversation, type ConversationId, Harness, type SubmissionId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Binding } from "../src/binding.ts";
import { type OwedRow, type OwedSummary, owedText, readOwed, readStoreOwed } from "../src/owed-read.ts";
import { admit } from "../src/program.ts";
import { forkConversation, rewind } from "../src/rewind.ts";
import { ShownConversation } from "../src/shown-conversation.ts";
import { AgentResources, createAgentRegistry, SettingsManager } from "../src/setup.ts";
import { followAdmission, initializeConversationWork, WorkDoc } from "../src/work.ts";

const context = BACKGROUND_CONTEXT;
const ENTRY = process.env.DURABLE_AGENT_TEST_ENTRY ?? join(dirname(fileURLToPath(import.meta.url)), "../src/main.ts");
const RYAN = { by: "user", source: "web", threadId: null, scheduledTaskId: null, messageId: null } as const;
const roots: string[] = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

class TestResources extends AgentResources {
	override folder() { return { contextFiles: [], skills: [] }; }
	override append() { return undefined; }
}

/** sha256 and size of every file in `dir`. */
function hashes(dir: string): Record<string, string> {
	return Object.fromEntries(readdirSync(dir).sort().map((name) => [name, `${createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")} ${statSync(join(dir, name)).size}`]));
}

/** A folder of stores with one store in it, opened with the program's default registry and a stand-in model. */
async function world() {
	const stores = mkdtempSync(join(tmpdir(), "owed-read-test-"));
	roots.push(stores);
	// The folder is not named after its agent: the thread comes from the store's own binding.
	const dir = join(stores, "pi-copied-folder");
	mkdirSync(dir);
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createAgentRegistry(new TestResources(SettingsManager.inMemory({}), process.cwd()), dir, "pi-thread-a");
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models, registry, conversationCreated: initializeConversationWork }, context);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	await harness.commit(async (tx) => { (await tx.doc(Binding)).agentId = "pi-thread-a"; }, context);
	const lost: unknown[] = [];
	/** As the program does (program.ts `submit`): the admitting commit, its follow-up, then the turn to its end. */
	/** `thread`: the other thread the conversation belongs to; undefined for the store's own. */
	const send = async (conversation: Conversation, content: string, sender: typeof RYAN | undefined, thread: string | undefined, responses: Parameters<typeof faux.setResponses>[0]) => {
		faux.setResponses(responses);
		const id = await admit(conversation, { type: "input", content }, sender, context, undefined, thread, { lost: (error) => lost.push(error) });
		const record = await (await harness.submission(id, context))!.status(context);
		await followAdmission(harness, conversation.id, sender, content, id, record.entry !== undefined, context, (line) => lost.push(line));
		await (await harness.submission(id, context))!.wait(context);
		await conversation.waitForIdle(context);
		return id;
	};
	const placed = async (id: SubmissionId) => {
		const record = await (await harness.submission(id, context))!.status(context);
		assert.ok(record.entry !== undefined && record.answer !== undefined);
		return { entry: Number(record.entry), answer: Number(record.answer) };
	};
	const conversation = async (id: number) => {
		const found = await harness.conversation(id as ConversationId, context);
		assert.ok(found);
		return found;
	};
	const doc = async (id: ConversationId) => (await harness.snapshot(WorkDoc, id, context))!;
	return { stores, dir, faux, harness, root, send, placed, conversation, doc, lost };
}

const read = async (path: string, extra: { thread?: string; allConversations?: boolean } = {}): Promise<{ rows: OwedRow[]; summary: OwedSummary }> => {
	const rows: OwedRow[] = [];
	const summary = await readOwed({ path, ...extra }, (some) => { rows.push(...some); });
	return { rows, summary };
};
const ids = (rows: readonly OwedRow[], conversation: number) => rows.filter((row) => row.conversation === conversation).map((row) => row.id);

test("what each thread owes now: recorded messages, an adopted one with a blocked step, a rewind, a second thread in the same store, an unreadable store", { timeout: 120_000 }, async () => {
	const w = await world();
	const root = Number(w.root.id);
	const ask = "Build the roster of what every thread owes.";

	// Ryan's first message: recorded when it arrives, then adopted by the agent's own work_create with one step.
	const first = await w.send(w.root, ask, RYAN, undefined, [
		async () => {
			// The first request: the document holds exactly the item recorded when the message arrived.
			const recorded = Object.values((await w.doc(w.root.id)).items)[0]!;
			return fauxAssistantMessage(fauxToolCall("work_create", { title: "Roster of owed work", deliverable: "One list of what every thread owes.", source: { entryId: recorded.source!.entryId!, quote: ask }, steps: [{ title: "Read the stores", deliverable: "Every store is read." }] }), { stopReason: "toolUse" });
		},
		fauxAssistantMessage("Recorded."),
	]);
	const m1 = `m${Number(first)}`;
	// A message with no sender record owes nothing; it only drives the agent's work_update.
	await w.send(w.root, "Mark the step blocked.", undefined, undefined, [
		fauxAssistantMessage(fauxToolCall("work_update", { id: `${m1}.1`, revision: 1, status: "blocked", progress: "Waiting for the store folder.", blocker: { who: "Thread B", owes: "the folder of stores", to: "this conversation", blockedBy: "it has not answered" } }), { stopReason: "toolUse" }),
		fauxAssistantMessage("Marked."),
	]);
	const second = await w.send(w.root, "Good morning.", RYAN, undefined, [fauxAssistantMessage("Hello.")]);
	const third = await w.send(w.root, "Also draft the release notes.", RYAN, undefined, [fauxAssistantMessage("Will do.")]);
	const [m2, m3] = [`m${Number(second)}`, `m${Number(third)}`];
	assert.deepEqual(w.lost, []);

	// Read while the program holds the store open: the one conversation, shown, in the document's order.
	let now = await read(w.stores);
	assert.deepEqual(now.summary, { ok: true, path: w.stores, stores: 1, unread: [], conversations: 1, rows: 4, shown_not_told: [] });
	assert.deepEqual(now.rows.map((row) => [row.id, row.parent, row.status, row.shown]), [[m1, null, "open", true], [`${m1}.1`, m1, "blocked", true], [m2, null, "open", true], [m3, null, "open", true]]);
	const adopted = now.rows[0]!;
	assert.deepEqual([adopted.thread, adopted.store, adopted.conversation, adopted.title, adopted.owed], ["thread-a", "pi-copied-folder", root, "Roster of owed work", "One list of what every thread owes."]);
	assert.equal(adopted.from_entry, (await w.placed(first)).entry);
	assert.deepEqual(adopted.origin, (await w.doc(w.root.id)).items[m1]!.origin, "the origin is passed through as stored");
	assert.equal(typeof adopted.origin?.adoptedBy, "string");
	assert.equal(now.rows[1]!.blocker?.who, "Thread B");
	assert.deepEqual(now.rows[2]!.origin, { from: "ryan", submissionId: Number(second), threadId: null, adoptedBy: null, reminded: false });
	const text = owedText(now.rows);
	assert.match(text, new RegExp(`^\\s*${m1} \\[open\\] Roster of owed work$`, "m"), "an adopted item carries no mark");
	assert.match(text, new RegExp(`^\\s*${m2} \\[open, not yet worked out by the agent\\] `, "m"));
	assert.deepEqual(now.rows.map((row) => row.worked_out), [true, null, false, false], "a recorded message is worked out once work_create, work_update or a step touched it; a step the agent made carries null");
	assert.match(text, /waits on Thread B: the folder of stores \(it has not answered\)/);

	// A rewind before the third message: the thread shows the fork; the branch left behind keeps its copies open.
	const fork = (await rewind(w.harness, w.root, String((await w.placed(third)).entry), context)).conversationId;
	now = await read(w.stores);
	assert.ok(now.rows.length > 0 && now.rows.every((row) => row.conversation === fork && row.shown === true), "only the conversation the thread shows now");
	assert.deepEqual(ids(now.rows, fork).slice(0, 2), [m1, `${m1}.1`]);
	assert.ok(!ids(now.rows, fork).includes(m3), "a message placed after the fork point is not owed in the fork");
	let all = await read(w.stores, { allConversations: true });
	assert.deepEqual(ids(all.rows, root), [m1, `${m1}.1`, m2, m3], "the branch a rewind left behind is added on request");
	assert.ok(all.rows.filter((row) => row.conversation === root).every((row) => row.shown === false));
	assert.match(owedText(all.rows), /thread-a · conversation \d+ · not the conversation its thread shows now/);

	// Another thread forked into this store: one conversation, so it is the one that thread shows.
	const other = (await forkConversation(w.harness, await w.conversation(fork), { at: (await w.placed(first)).answer }, context, "pi-thread-b")).conversationId;
	now = await read(w.stores);
	assert.ok(now.rows.filter((row) => row.conversation === other).length > 0);
	assert.ok(now.rows.filter((row) => row.conversation === other).every((row) => row.thread === "thread-b" && row.shown === true));
	assert.ok(now.rows.filter((row) => row.conversation === fork).every((row) => row.thread === "thread-a" && row.shown === true), "the store's own thread still shows its fork");

	// That thread takes a message, then is rewound: the fork's creating commit records that the thread shows it, so the
	// store can tell before anything is sent into the new fork.
	const asked = await w.send(await w.conversation(other), "A question for thread B.", RYAN, "pi-thread-b", [fauxAssistantMessage("Answered.")]);
	const otherFork = (await forkConversation(w.harness, await w.conversation(other), { before: String((await w.placed(asked)).entry) }, context, "pi-thread-b")).conversationId;
	now = await read(w.stores, { thread: "thread-b" });
	assert.deepEqual([...new Set(now.rows.map((row) => row.conversation))], [otherFork]);
	assert.ok(now.rows.every((row) => row.shown === true && row.thread === "thread-b"));
	assert.deepEqual(now.summary.shown_not_told, []);
	// A store written before each thread's shown conversation was recorded has the thread's conversations and no such
	// record: with nothing sent into the newest one yet, the store cannot tell.
	await w.harness.commit(async (tx) => { delete (await tx.doc(ShownConversation)).threads; }, context);
	now = await read(w.stores, { thread: "thread-b" });
	assert.deepEqual([...new Set(now.rows.map((row) => row.conversation))].sort((a, b) => a - b), [other, otherFork]);
	assert.ok(now.rows.every((row) => row.shown === null && row.thread === "thread-b"));
	assert.deepEqual(now.summary.shown_not_told, [{ store: "pi-copied-folder", thread: "thread-b", conversations: [other, otherFork] }]);
	assert.match(owedText(now.rows), /the store cannot tell whether its thread shows this conversation now/);
	// One message into the new fork: its admitting commit records it, and the older one is the branch left behind.
	await w.send(await w.conversation(otherFork), "A new question for thread B.", RYAN, "pi-thread-b", [fauxAssistantMessage("Answered.")]);
	now = await read(w.stores, { thread: "thread-b" });
	assert.ok(now.rows.length > 0 && now.rows.every((row) => row.conversation === otherFork && row.shown === true));
	assert.deepEqual(now.summary.shown_not_told, []);
	assert.equal((await readStoreOwed(w.dir)).filter((row) => row.conversation === other && row.shown === false).length > 0, true);
	await w.harness.close(context);

	// A closed store is read without writing: only SQLite's two sidecar files may appear.
	const before = hashes(w.dir);
	const closed = await read(w.stores);
	const afterRead = hashes(w.dir);
	for (const [name, hash] of Object.entries(before)) assert.equal(afterRead[name], hash, `${name} unchanged`);
	assert.deepEqual(Object.keys(afterRead).filter((name) => !(name in before) && name !== "store.sqlite-shm" && name !== "store.sqlite-wal"), []);

	// A pre-upgrade history (schema 2 keeps the indexed kind JSON-encoded) reads the same, without migration: the
	// documented conversion reversed in a copy, as store-read.test.ts does.
	const older = join(mkdtempSync(join(tmpdir(), "owed-read-v2-")), "pi-copied-folder");
	roots.push(dirname(older));
	cpSync(w.dir, older, { recursive: true });
	const v2 = new DatabaseSync(join(older, "store.sqlite"));
	v2.exec("BEGIN; UPDATE tasks SET kind = json_quote(kind); UPDATE submissions SET request_id = json_quote(request_id) WHERE request_id IS NOT NULL; UPDATE documents SET kind = json_quote(kind), key_value = json_quote(key_value); UPDATE durable_schema SET version = 2 WHERE singleton = 1; COMMIT;");
	v2.close();
	const everything = (await read(w.dir, { allConversations: true })).rows;
	assert.ok(everything.length > closed.rows.length);
	assert.deepEqual((await read(older, { allConversations: true })).rows, everything);

	// A second store whose schema the reader does not know: named, and the first store's rows are still printed.
	const unknown = join(w.stores, "pi-unknown-schema");
	mkdirSync(unknown);
	const empty = await Harness.open(await openNodeSqliteStorage(join(unknown, "store.sqlite")), { models: createModels(), registry: createAgentRegistry(new TestResources(SettingsManager.inMemory({}), process.cwd()), unknown, "pi-unknown-schema") }, context);
	await empty.root(context, {});
	await empty.close(context);
	const db = new DatabaseSync(join(unknown, "store.sqlite"));
	const table = (db.prepare("select name from sqlite_master where type = 'table' and name like '%schema%'").get() as { name: string }).name;
	db.prepare(`update ${table} set version = 999`).run();
	db.close();
	const both = await read(w.stores);
	assert.deepEqual(both.rows, closed.rows);
	assert.equal(both.summary.ok, false);
	assert.deepEqual(both.summary.unread.map((store) => [store.store, store.code]), [["pi-unknown-schema", "SCHEMA_VERSION"]]);
	assert.match(both.summary.unread[0]!.message, /schema is version 999/);

	// The command at the real entry: the same rows as JSON lines, the summary on stderr, exit 1 for the unread store.
	const lines = (stdout: string) => stdout.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as OwedRow);
	const folder = spawnSync(process.execPath, ["--no-warnings", ENTRY, "--read-owed", w.stores], { encoding: "utf8", timeout: 60_000 });
	assert.equal(folder.status, 1, folder.stderr);
	assert.deepEqual(lines(folder.stdout), both.rows);
	assert.deepEqual(JSON.parse(folder.stderr.trim().split("\n").at(-1)!), both.summary);
	const one = spawnSync(process.execPath, ["--no-warnings", ENTRY, "--read-owed", w.dir, "--all-conversations", "--thread", "thread-b"], { encoding: "utf8", timeout: 60_000 });
	assert.equal(one.status, 0, one.stderr);
	assert.deepEqual(lines(one.stdout), (await read(w.dir, { allConversations: true, thread: "thread-b" })).rows);
	const asText = spawnSync(process.execPath, ["--no-warnings", ENTRY, "--read-owed", w.stores, "--text"], { encoding: "utf8", timeout: 60_000 });
	assert.equal(asText.status, 1);
	assert.match(asText.stdout, / deliverables open or blocked in 2 conversations; 1 of 2 stores read\.\nNOT READ pi-unknown-schema: SCHEMA_VERSION /);
	const none = spawnSync(process.execPath, ["--no-warnings", ENTRY, "--read-owed", join(w.stores, "nothing-here")], { encoding: "utf8", timeout: 60_000 });
	assert.equal(none.status, 1);
	assert.equal(JSON.parse(none.stderr.trim().split("\n").at(-1)!).code, "NO_STORE");
});
