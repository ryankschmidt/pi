// The one store read (src/store-read.ts) on real Durable stores: a read-only open that writes nothing, with and without
// a program holding the store open; the lineage of a rewound conversation, without the branch the rewind left behind;
// a schema version it does not know refused in words; and the mount it rests on (packages/durable storage.ts,
// `schemaStep`), which this file fails without. When DURABLE_AGENT_TEST_ENTRY names a built main.mjs, the same read is
// made through `main.mjs --read-store`, one child process at a time.
// Also the Claude Code facts (src/claude-code-version.ts `claudeCodeFacts`, written into the build record from the built
// program by build.ts), read by `ryan model check`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Conversation, type ConversationId, createRegistry, type EntryDraft, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { claudeCodeFactsFromCheck } from "../build.ts";
import { claudeCodeFacts } from "../src/claude-code-version.ts";
import { ModelRuntime } from "../src/setup.ts";
import { admit } from "../src/program.ts";
import { forkConversation, rewind } from "../src/rewind.ts";
import { openStoreReadOnly, readStore, type StoreReadHeader } from "../src/store-read.ts";

const context = BACKGROUND_CONTEXT;
const outs = mkdtempSync(join(tmpdir(), "store-read-out-"));
const roots: string[] = [outs];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const user = (text: string): EntryDraft => ({ kind: "pi.user", model: [{ role: "user", content: text, timestamp: 0 } as never] });
const answer = (text: string): EntryDraft => ({
	kind: "pi.assistant",
	model: [{ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 0 } as never],
});

async function exchange(harness: Harness, conversation: Conversation, said: string, replied: string): Promise<{ user: number; answer: number }> {
	return await harness.commit(async (tx) => {
		const asked = await tx.appendEntry(conversation.id, user(said));
		const told = await tx.appendEntry(conversation.id, answer(replied));
		return { user: Number(asked.id), answer: Number(told.id) };
	}, context);
}

/** A closed store: a root with two exchanges, rewound before the second, and one exchange in the fork. */
async function rewoundStore() {
	const dir = mkdtempSync(join(tmpdir(), "store-read-test-"));
	roots.push(dir);
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(dir, "store.sqlite")),
		{ models: createModels(), registry: createRegistry(), env: () => new NodeExecutionEnv({ cwd: dir }) },
		context,
	);
	const root = await harness.root(context, { agent: { cwd: dir } });
	const amber = await exchange(harness, root, "amber", "ok amber");
	const birch = await exchange(harness, root, "birch", "ok birch");
	const forked = await rewind(harness, root, String(birch.user), context);
	const fork = await harness.conversation(forked.conversationId as ConversationId, context);
	assert.ok(fork);
	const cedar = await exchange(harness, fork, "cedar", "ok cedar");
	await harness.close(context);
	return { dir, root: Number(root.id), fork: forked.conversationId, amber, birch, cedar };
}

/** sha256 and size of every file in `dir`. */
function hashes(dir: string): Record<string, string> {
	return Object.fromEntries(
		readdirSync(dir)
			.sort()
			.map((name) => [name, `${createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")} ${statSync(join(dir, name)).size}`]),
	);
}

/** The files before must be byte-identical after; the read may add only SQLite's two sidecar files. */
function assertUnchanged(before: Record<string, string>, afterRead: Record<string, string>): void {
	for (const [name, hash] of Object.entries(before)) assert.equal(afterRead[name], hash, `${name} unchanged`);
	assert.deepEqual(
		Object.keys(afterRead).filter((name) => !(name in before)),
		Object.keys(afterRead).filter((name) => !(name in before) && (name === "store.sqlite-shm" || name === "store.sqlite-wal")),
	);
}

function lines(file: string): [StoreReadHeader, ...{ items: { id: number; kind: string }[]; more: boolean }[]] {
	return readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) as never;
}

test("the mount: a read-only open runs the schema step and writes nothing; Durable's own open on a read-only file still fails", async () => {
	const { dir } = await rewoundStore();
	const before = hashes(dir);
	const { storage, schemaVersion } = await openStoreReadOnly(join(dir, "store.sqlite"));
	assert.equal(schemaVersion, 3);
	await storage.close(context);
	await assert.rejects(openNodeSqliteStorage(join(dir, "store.sqlite"), { mode: "read-only" }), /readonly database/);
	assertUnchanged(before, hashes(dir));
});

for (const schemaVersion of [3, 2]) test(`schema ${schemaVersion}: a rewound conversation reads its exact lineage without migration`, async () => {
	const store = await rewoundStore();
	if (schemaVersion === 2) {
		// Reverse only the documented v3 indexed-string conversion in this generated, closed fixture.
		// The record JSON and revision payloads are identical in schema 2 and 3; this never touches a live store.
		const db = new DatabaseSync(join(store.dir, "store.sqlite"));
		db.exec("BEGIN; UPDATE tasks SET kind = json_quote(kind); UPDATE submissions SET request_id = json_quote(request_id) WHERE request_id IS NOT NULL; UPDATE documents SET kind = json_quote(kind), key_value = json_quote(key_value); UPDATE durable_schema SET version = 2 WHERE singleton = 1; COMMIT;");
		db.close();
	}
	const original = hashes(store.dir);
	const out = join(outs, `${store.fork}-v${schemaVersion}.jsonl`);
	roots.push(out);
	const summary = await readStore({ store: store.dir, conversationId: store.fork }, out);
	const [header, ...pages] = lines(out);
	assert.equal(header.kind, "store-read");
	assert.equal(header.schemaVersion, schemaVersion, "the header reports the source store, not the reader's newest schema");
	assert.equal(header.conversationId, store.fork);
	assert.deepEqual(
		header.conversations.map((c) => c.id),
		[store.root, store.fork],
	);
	assert.deepEqual(header.conversations[1], { id: store.fork, parent: store.root, forkAt: store.amber.answer });
	const ids = pages.flatMap((page) => page.items.map((item) => item.id));
	assert.deepEqual(ids, [...ids].sort((a, b) => a - b), "oldest first");
	assert.equal(new Set(ids).size, ids.length, "each entry once");
	for (const id of [store.amber.user, store.amber.answer, store.cedar.user, store.cedar.answer]) assert.ok(ids.includes(id), `entry ${id} in the lineage`);
	for (const id of [store.birch.user, store.birch.answer]) assert.ok(!ids.includes(id), `left-behind entry ${id} absent`);
	assert.equal(pages.at(-1)!.more, false);
	assert.equal(summary.entries, ids.length);
	assert.equal(summary.lastEntryId, header.lastEntryId);
	// With no conversation named, the one the rewind recorded as shown: the fork.
	assert.equal(header.namedConversationId, store.fork);
	const shownOut = join(outs, `${store.fork}-shown.jsonl`);
	roots.push(shownOut);
	await readStore({ store: join(store.dir, "store.sqlite") }, shownOut);
	assert.equal(lines(shownOut)[0].conversationId, store.fork);
	// The root named, and its own branch whole.
	const rootOut = join(outs, `${store.root}.jsonl`);
	roots.push(rootOut);
	await readStore({ store: store.dir, conversationId: store.root }, rootOut);
	const rootIds = lines(rootOut).slice(1).flatMap((page) => (page as { items: { id: number }[] }).items.map((item) => item.id));
	for (const id of [store.birch.user, store.birch.answer]) assert.ok(rootIds.includes(id));
	// Resumed after an entry, to the same fixed end: only what follows.
	const resumed = join(outs, `${store.fork}-after.jsonl`);
	roots.push(resumed);
	await readStore({ store: `${join(store.dir, "store.sqlite")}#${store.fork}`, after: store.amber.answer, lastEntryId: header.lastEntryId }, resumed);
	assert.deepEqual(
		lines(resumed).slice(1).flatMap((page) => (page as { items: { id: number }[] }).items.map((item) => item.id)),
		ids.filter((id) => id > store.amber.answer),
	);
	assertUnchanged(original, hashes(store.dir));
	const built = process.env.DURABLE_AGENT_TEST_ENTRY;
	if (built !== undefined) {
		const builtOut = join(outs, `${store.fork}-v${schemaVersion}-built.jsonl`);
		const command = spawnSync(process.execPath, [built, "--read-store", store.dir, "--out", builtOut], { encoding: "utf8", timeout: 60_000 });
		assert.equal(command.status, 0, command.stderr);
		assert.deepEqual(readFileSync(builtOut, "utf8"), readFileSync(out, "utf8"));
		assertUnchanged(original, hashes(store.dir));
	}
});

test("the shown conversation: an admitted input records its conversation in the admitting commit; a store never named reads the root and lists the others", async () => {
	const dir = mkdtempSync(join(tmpdir(), "store-read-shown-"));
	roots.push(dir);
	const faux = fauxProvider({ models: [{ id: "tiny", contextWindow: 3000, maxTokens: 1000 }] });
	faux.setResponses(Array.from({ length: 4 }, () => () => fauxAssistantMessage("ok")));
	const models = createModels();
	models.setProvider(faux.provider);
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models, registry: createRegistry(), env: () => new NodeExecutionEnv({ cwd: dir }) }, context);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "tiny" }, cwd: dir } });
	const amber = await exchange(harness, root, "amber", "ok amber");
	await exchange(harness, root, "birch", "ok birch");
	// Never named yet: a root and a fork made without a rewind or an admission.
	const plainFork = await root.fork(amber.answer as never, { ownership: { kind: "ownerless" } }, context);
	await harness.close(context);
	const neverOut = join(outs, "never.jsonl");
	roots.push(neverOut);
	await readStore({ store: dir }, neverOut);
	const never = lines(neverOut)[0];
	assert.equal(never.namedConversationId, null);
	assert.equal(never.conversationId, Number(root.id));
	assert.deepEqual(never.conversations.map((c) => c.id), [Number(root.id), Number(plainFork.id)]);
	// One turn admitted on the plain fork: the store now shows it.
	const reopened = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models, registry: createRegistry(), env: () => new NodeExecutionEnv({ cwd: dir }) }, context);
	const onFork = await reopened.conversation(plainFork.id, context);
	assert.ok(onFork);
	const id = await admit(onFork, { type: "input", content: "cedar" }, undefined, context);
	await (await reopened.submission(id, context))!.wait(context);
	await reopened.close(context);
	const namedOut = join(outs, "named.jsonl");
	roots.push(namedOut);
	await readStore({ store: dir }, namedOut);
	const [namedHeader, ...namedPages] = lines(namedOut);
	assert.equal(namedHeader.namedConversationId, Number(plainFork.id));
	assert.equal(namedHeader.conversationId, Number(plainFork.id));
	const forkUsers = namedPages.flatMap((page) => page.items).filter((item) => item.kind === "pi.user" && (item as { conversationId?: number }).conversationId === Number(plainFork.id));
	assert.equal(forkUsers.length, 1, "the admitted turn is read");
	assert.deepEqual(namedHeader.shownByThread, {}, "no other thread lives in this store yet");

	// Another thread forked into the store: the same rule, recorded per thread, in the same commits. Each read below is
	// made while the program holds the store open.
	const held = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models, registry: createRegistry(), env: () => new NodeExecutionEnv({ cwd: dir }) }, context);
	const headerNow = async (name: string) => {
		const out = join(outs, name);
		roots.push(out);
		await readStore({ store: dir }, out);
		return lines(out)[0];
	};
	const heldRoot = await held.conversation(root.id, context);
	assert.ok(heldRoot);
	// The fork made for the thread is the one it shows, from the fork's creating commit.
	const first = (await forkConversation(held, heldRoot, { at: amber.answer }, context, "pi-thread-b")).conversationId;
	let told = await headerNow("thread-forked.jsonl");
	assert.deepEqual(told.shownByThread, { "pi-thread-b": first });
	assert.equal(told.namedConversationId, Number(plainFork.id), "the store's own thread is left where it was");
	// A rewind inside that thread: the new fork is shown before any input reaches it.
	const firstConversation = await held.conversation(first as ConversationId, context);
	assert.ok(firstConversation);
	const second = (await forkConversation(held, firstConversation, { at: amber.answer }, context, "pi-thread-b")).conversationId;
	told = await headerNow("thread-rewound.jsonl");
	assert.deepEqual(told.shownByThread, { "pi-thread-b": second });
	// An input admitted on a conversation of that thread: the admitting commit records it.
	const back = await admit(firstConversation, { type: "input", content: "dune" }, undefined, context, undefined, "pi-thread-b");
	await (await held.submission(back, context))!.wait(context);
	told = await headerNow("thread-admitted.jsonl");
	assert.deepEqual(told.shownByThread, { "pi-thread-b": first });
	assert.equal(told.namedConversationId, Number(plainFork.id), "an input for another thread never moves the store's own");
	await held.close(context);
});

test("four single reads: no owner and an owner holding the store open, each read once, every file before unchanged after", async () => {
	const store = await rewoundStore();
	const noOwner = hashes(store.dir);
	const first = join(outs, "first.jsonl");
	roots.push(first);
	await readStore({ store: store.dir }, first);
	assertUnchanged(noOwner, hashes(store.dir));
	const owner = await openNodeSqliteStorage(join(store.dir, "store.sqlite"));
	const held = hashes(store.dir);
	const second = join(outs, "second.jsonl");
	roots.push(second);
	await readStore({ store: store.dir, conversationId: store.fork }, second);
	assert.equal(hashes(store.dir)["store.sqlite"], held["store.sqlite"], "store.sqlite unchanged beside an owner");
	await owner.close(context);
	assert.equal(hashes(store.dir)["store.sqlite"], noOwner["store.sqlite"]);
	assert.ok(lines(second).length > 1);

	const built = process.env.DURABLE_AGENT_TEST_ENTRY;
	if (built === undefined) return;
	// The same two reads through the built program, one child at a time.
	const third = join(outs, "third.jsonl");
	roots.push(third);
	const before = hashes(store.dir);
	const one = spawnSync(process.execPath, [built, "--read-store", store.dir, "--out", third], { encoding: "utf8", timeout: 60_000 });
	assert.equal(one.status, 0, one.stderr);
	assert.equal(JSON.parse(one.stdout).ok, true);
	assertUnchanged(before, hashes(store.dir));
	const holder = await openNodeSqliteStorage(join(store.dir, "store.sqlite"));
	const fourth = join(outs, "fourth.jsonl");
	roots.push(fourth);
	const heldBuilt = hashes(store.dir)["store.sqlite"];
	const two = spawnSync(process.execPath, [built, "--read-store", `${join(store.dir, "store.sqlite")}#${store.fork}`, "--out", fourth], { encoding: "utf8", timeout: 60_000 });
	assert.equal(two.status, 0, two.stderr);
	assert.equal(hashes(store.dir)["store.sqlite"], heldBuilt);
	await holder.close(context);
	assert.deepEqual(readFileSync(fourth, "utf8"), readFileSync(second, "utf8"), "the built program reads what the source reads");
});

test("a schema version the reader does not know is refused in words naming both, and nothing is written", async () => {
	const { dir } = await rewoundStore();
	const db = new DatabaseSync(join(dir, "store.sqlite"));
	const table = (db.prepare("select name from sqlite_master where type = 'table' and name like '%schema%'").get() as { name: string }).name;
	db.prepare(`update ${table} set version = 999`).run();
	db.close();
	const before = hashes(dir);
	await assert.rejects(readStore({ store: dir }, undefined), /schema is version 999 and this reader knows version \d+/);
	assertUnchanged(before, hashes(dir));
});

test("a missing store and a missing conversation are refused in words", async () => {
	await assert.rejects(readStore({ store: join(tmpdir(), "no-such-store-folder") }, undefined), /no store file at/);
	const { dir } = await rewoundStore();
	await assert.rejects(readStore({ store: dir, conversationId: 99 }, undefined), /no conversation 99/);
});

test("the Claude Code facts, from behaviour: Pi's provider announces its built-in version; the program's wiring replaces it; without the wiring the answer is builtin", async () => {
	const models = await ModelRuntime.create();
	const facts = await claudeCodeFacts(models);
	assert.match(facts.builtin_version, /^\d+\.\d+\.\d+$/);
	assert.equal(facts.announces, "pinned");
	// A build whose wiring would not replace the version: the answer is builtin, so its record cannot say pinned.
	assert.deepEqual(await claudeCodeFacts(models, (unwired) => ({ models: unwired, log: "" })), { builtin_version: facts.builtin_version, announces: "builtin" });
});

test("the build record takes claude_code only from a well-formed --check-components answer", () => {
	const ok = JSON.stringify({ ok: true, claude_code: { builtin_version: "2.1.322", announces: "pinned" } });
	assert.deepEqual(claudeCodeFactsFromCheck(`noise\n${ok}\n`), { builtin_version: "2.1.322", announces: "pinned" });
	assert.throws(() => claudeCodeFactsFromCheck(JSON.stringify({ ok: true })), /gave no claude_code/);
	assert.throws(() => claudeCodeFactsFromCheck(JSON.stringify({ claude_code: { error: "no model" } })), /could not say which Claude Code version it announces: no model/);
	assert.throws(() => claudeCodeFactsFromCheck(JSON.stringify({ claude_code: { builtin_version: "2.1", announces: "pinned" } })), /not well formed/);
	assert.throws(() => claudeCodeFactsFromCheck(""), /gave no claude_code: no output/);
});

test("a built program's record says what the built program announces (fails on a record that says pinned for a build that would announce the built-in version)", { skip: process.env.DURABLE_AGENT_TEST_ENTRY === undefined && "set DURABLE_AGENT_TEST_ENTRY to a built main.mjs" }, () => {
	const built = process.env.DURABLE_AGENT_TEST_ENTRY!;
	const record = JSON.parse(readFileSync(join(dirname(built), "Build-Record.json"), "utf8")) as { claude_code: unknown };
	const run = spawnSync(process.execPath, [built, "--check-components"], { cwd: dirname(built), encoding: "utf8", timeout: 120_000 });
	assert.deepEqual(record.claude_code, claudeCodeFactsFromCheck(run.stdout, run.stderr));
});
