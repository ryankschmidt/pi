import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Cursor } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type AgentProgram, connectProgram, startProgram } from "../src/client.ts";
import { ENGINE, PROTOCOL_VERSION } from "../src/protocol.ts";

const fixture = fileURLToPath(new URL("./fixtures/faux-program.ts", import.meta.url));
const toolsFixture = fileURLToPath(new URL("./fixtures/faux-tools-program.ts", import.meta.url));
const approvalsFixture = fileURLToPath(new URL("./fixtures/faux-approvals-program.ts", import.meta.url));
const TASK_STATUS = { name: "task_status", description: "Read one delegated task.", inputSchema: { type: "object" }, readOnly: true };
const bashFixture = fileURLToPath(new URL("./fixtures/faux-bash-program.ts", import.meta.url));
const roots: string[] = [];
const started: AgentProgram[] = [];
after(async () => {
	// A failed assertion leaves its program running; stop it so the runner can exit.
	for (const program of started) program.kill();
	for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function fresh() {
	const root = await mkdtemp(join(tmpdir(), "durable-agent-test-"));
	roots.push(root);
	return { store: join(root, "store"), cwd: root };
}
type Stored = { id: number; kind: string; conversationId: number; model?: { role: string; content: unknown }[] };
/** Every entry a conversation shows (the root unless named), through the program's own `entries` call (what ThroughLine reads). */
async function storedEntries(program: AgentProgram, conversationId?: number): Promise<Stored[]> {
	const all: Stored[] = [];
	const named = conversationId ?? (await program.root());
	let cursor: unknown;
	do {
		const page = (await program.call("entries", { conversationId: named, limit: 100, ...(cursor === undefined ? {} : { cursor }) })) as { items: Stored[]; next?: unknown };
		all.push(...page.items);
		cursor = page.next;
	} while (cursor !== undefined && cursor !== null);
	return all;
}
const userText = (entry: Stored) => {
	const content = entry.model?.[0]?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("") : "";
};
const startBash = (store: string, cwd: string) => {
	const program = startProgram(process.execPath, [bashFixture, store, cwd]);
	started.push(program);
	return program;
};
async function turn(program: AgentProgram, content: string, requestId: string, conversationId?: number): Promise<void> {
	const { submissionId } = (await program.call("submit", { conversationId: conversationId ?? (await program.root()), content, requestId })) as { submissionId: number };
	const settled = (await program.call("wait", { submissionId })) as { status: string };
	assert.equal(settled.status, "done", program.stderr());
}
const start = (store: string, cwd: string, protocol?: number) => {
	const program = startProgram(process.execPath, [fixture, store, cwd], protocol === undefined ? {} : { protocol });
	started.push(program);
	return program;
};

test("hello carries the protocol, engine, version, store, agent and pid; a call answers", async () => {
	const { store, cwd } = await fresh();
	const program = start(store, cwd);
	const hello = await program.hello;
	assert.equal(hello.protocol, PROTOCOL_VERSION);
	assert.equal(hello.engine, ENGINE);
	assert.match(hello.version, /^\d+\.\d+\.\d+/);
	assert.equal(hello.store, store);
	assert.equal(hello.agent, "test-agent");
	assert.equal(hello.pid, program.child.pid);
	assert.equal(typeof hello.rootConversationId, "number");
	const conversationId = hello.rootConversationId;
	const { submissionId } = (await program.call("submit", { conversationId, content: "go", requestId: "r1" })) as {
		submissionId: number;
	};
	const settled = (await program.call("wait", { submissionId })) as { status: string };
	assert.equal(settled.status, "done");
	const again = (await program.call("submit", { conversationId, content: "go", requestId: "r1" })) as { submissionId: number };
	assert.equal(again.submissionId, submissionId, "the same requestId returns the same submission");
	await program.call("drain");
	assert.equal(await program.exited, 0);
	assert.equal(await readFile(join(cwd, "effect.txt"), "utf8"), "line\n");
});

test("context usage is conversation-scoped, survives reopening, and rejects a missing conversation", async () => {
	const { store, cwd } = await fresh();
	const program = start(store, cwd);
	const conversationId = await program.root();
	await turn(program, "go", "usage-1");
	const usage = await program.call("contextUsage", { conversationId }) as { usedTokens: number; maxTokens: number };
	assert.ok(usage.usedTokens > 0);
	assert.ok(usage.maxTokens > 0);
	await assert.rejects(program.call("contextUsage", {}), /CONVERSATION_REQUIRED|name the conversation/);
	await program.call("drain");
	await program.exited;
	const reopened = start(store, cwd);
	await reopened.hello;
	assert.deepEqual(await reopened.call("contextUsage", { conversationId }), usage);
	await reopened.call("drain");
	await reopened.exited;
});

test("context usage follows the fork cutoff and falls after a real saved compaction", async () => {
	const { store, cwd } = await fresh();
	const fixture = fileURLToPath(new URL("./fixtures/faux-context-program.ts", import.meta.url));
	const program = startProgram(process.execPath, [fixture, store, cwd]);
	started.push(program);
	const conversationId = await program.root();
	await turn(program, "small", "one");
	const usage = await program.call("contextUsage", { conversationId }) as { usedTokens: number };
	await turn(program, "large ".repeat(10000), "two");
	const entries = await storedEntries(program, conversationId);
	const second = entries.filter(e => e.kind === "pi.user")[1]!;
	const fork = await program.call("fork", { conversationId, before: String(second.id) }) as { conversationId: number };
	assert.deepEqual(await program.call("contextUsage", { conversationId: fork.conversationId }), usage);
	const before = await program.call("contextUsage", { conversationId }) as { usedTokens: number };
	assert.ok(before.usedTokens > usage.usedTokens);
	await program.call("compact", { conversationId, wait: true });
	assert.ok((await storedEntries(program, conversationId)).some(e => e.kind === "pi.compaction"));
	// The span log beside the store says which compaction phases ran (span-log.ts). This fixture's beforeCompact hook gives
	// the summary, as Live Ledger's does, so select places it and the summarize phase never runs.
	const spans = (await readFile(join(store, "telemetry", "durable-spans.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { span?: string; metric?: string; attributes?: Record<string, unknown> });
	const compaction = spans.filter((s) => s.span === "pi.durable.phase" && s.attributes?.["task.name"] === "pi.compaction").map((s) => `${String(s.attributes?.phase)}:${String(s.attributes?.outcome)}`);
	assert.deepEqual(compaction, ["select:done"]);
	assert.ok(spans.some((s) => s.metric === "pi.durable.tasks.active" && s.attributes?.task === "pi.compaction"), "the active-task counter is written too");
	const after = await program.call("contextUsage", { conversationId }) as { usedTokens: number };
	assert.ok(after.usedTokens < before.usedTokens, `${after.usedTokens} must be below ${before.usedTokens}`);
	assert.deepEqual(await program.call("contextUsage", { conversationId: fork.conversationId }), usage);
	await program.call("drain");
	await program.exited;
});

test("a client with another protocol version is refused", async () => {
	const { store, cwd } = await fresh();
	const program = start(store, cwd, PROTOCOL_VERSION + 1);
	await program.hello;
	assert.equal(await program.exited, 4);
});

test("a second program on the same store is refused while the first runs", async () => {
	const { store, cwd } = await fresh();
	const first = start(store, cwd);
	await first.hello;
	const second = start(store, cwd);
	await assert.rejects(second.hello, /STORE_ALREADY_OWNED/);
	assert.equal(await second.exited, 3);
	await first.call("drain");
	await first.exited;
});

test("after a kill the next program takes the store", async () => {
	const { store, cwd } = await fresh();
	const first = start(store, cwd);
	await first.hello;
	const { submissionId } = (await first.call("submit", { conversationId: await first.root(), content: "one", requestId: "a" })) as {
		submissionId: number;
	};
	await first.call("wait", { submissionId });
	first.kill();
	await first.exited;
	const second = start(store, cwd);
	await second.hello;
	const next = (await second.call("submit", { conversationId: await second.root(), content: "two", requestId: "b" })) as { submissionId: number };
	await second.call("wait", { submissionId: next.submissionId });
	const ids = (await storedEntries(second)).map((entry) => entry.id);
	assert.deepEqual(ids, [...new Set(ids)].sort((a, b) => a - b), "each entry once, in id order");
	assert.equal(ids.length >= 8, true);
	await second.call("drain");
	await second.exited;
});

test("a ThroughLine tool call leaves on the link with the stock tool name and its answer reaches the model", async () => {
	const { store, cwd } = await fresh();
	const program = startProgram(process.execPath, [toolsFixture, store, cwd]);
	const calls: { id: string; name: string; arguments: unknown }[] = [];
	program.onToolCall((call) => {
		calls.push(call);
		program.answerTool(call.id, { content: [{ type: "text", text: "task-1 is completed" }] });
	});
	await program.hello;
	await program.call("configure", { conversationId: await program.root(), tools: [TASK_STATUS] });
	const { submissionId } = (await program.call("submit", { conversationId: await program.root(), content: "check", requestId: "t1" })) as {
		submissionId: number;
	};
	const settled = (await program.call("wait", { submissionId })) as { status: string };
	assert.equal(settled.status, "done");
	assert.deepEqual(
		calls.map((call) => [call.name, call.arguments]),
		[["task_status", { taskId: "task-1" }]],
	);
	assert.match(JSON.stringify(await storedEntries(program)), /task-1 is completed/, "the tool result is recorded in the conversation");
	await program.call("drain");
	await program.exited;
});

type Reply = { kind: string; code?: string; message?: string; value?: { store: string; conversationId: number; lastEntryId: number; items: Stored[]; more: boolean } };
type OwnerRecord = { pid: number; reads?: { state: string; socket?: string; reason?: string } };
const ownerRecord = async (store: string) => JSON.parse(await readFile(join(store, "owner.lock"), "utf8")) as OwnerRecord;
/** One request on one connection to the socket the store's owner record names (as show-me asks it). */
async function ask(store: string, params: Record<string, unknown> = {}, method = "entries"): Promise<Reply> {
	const socket = (await ownerRecord(store)).reads?.socket;
	assert.ok(socket, "the owner record names a ready read socket");
	return await new Promise<Reply>((resolve, reject) => {
		const client = connect(socket);
		let data = "";
		client.setEncoding("utf8");
		client.on("connect", () => client.write(`${JSON.stringify({ kind: "call", id: "1", method, params })}\n`));
		client.on("data", (chunk: string) => (data += chunk));
		client.on("error", reject);
		client.on("close", () => resolve(JSON.parse(data.split("\n")[0] ?? "null") as Reply));
	});
}
/** The whole live branch, page by page, fixed to the first page's conversation and last entry. */
async function readOwner(store: string): Promise<Stored[]> {
	const first = await ask(store);
	assert.equal(first.kind, "result", JSON.stringify(first));
	const items = [...(first.value?.items ?? [])];
	let more = first.value?.more;
	while (more) {
		const page = await ask(store, { conversationId: first.value?.conversationId, lastEntryId: first.value?.lastEntryId, after: items.at(-1)?.id });
		assert.equal(page.kind, "result", JSON.stringify(page));
		items.push(...(page.value?.items ?? []));
		more = page.value?.more;
	}
	return items;
}
// The program's own files; "telemetry" holds the harness's phase record the program writes as it runs (span-log.ts).
const STORE_FILES = ["owner.lock", "owner-reads.v1", "store.sqlite", "store.sqlite-wal", "store.sqlite-shm", "telemetry"];

// Design brief 5, note B (build rounds 12 and 13): the agent answers reads on a socket its owner record names; each
// connection carries one request; a read is fixed to the named conversation and its last entry at the first page.
test("the read socket serves the live branch the link shows; after a rewind a read shows the new branch; a read continued across the rewind is refused", async () => {
	const { store, cwd } = await fresh();
	const program = startBash(store, cwd);
	await program.hello;
	await turn(program, "Retained choice.", "a");
	await turn(program, "Withdrawn choice.", "b");
	const first = await ask(store);
	assert.equal(first.value?.store, store);
	assert.deepEqual((await readOwner(store)).map((entry) => entry.id), (await storedEntries(program)).map((entry) => entry.id), "the socket's entries equal the link's");
	const withdrawn = (await storedEntries(program)).find((entry) => userText(entry) === "Withdrawn choice.");
	assert.ok(withdrawn);
	const fork = (await program.call("fork", { conversationId: await program.root(), before: String(withdrawn.id) })) as { conversationId: number };
	await turn(program, "Replacement choice.", "c", fork.conversationId);
	const live = await readOwner(store);
	assert.deepEqual(live.map((entry) => entry.id), (await storedEntries(program, fork.conversationId)).map((entry) => entry.id));
	assert.deepEqual(live.filter((entry) => entry.kind === "pi.user").map(userText), ["Retained choice.", "Replacement choice."]);
	const continued = await ask(store, { conversationId: first.value?.conversationId, lastEntryId: first.value?.lastEntryId, after: 0 });
	assert.equal(continued.code, "REWOUND", "a read begun before the rewind cannot finish with the withdrawn branch");
	assert.deepEqual((await readdir(store)).filter((name) => !STORE_FILES.includes(name)), [], "a read writes nothing in the store folder");
	await program.call("drain");
	await program.exited;
});

// The real path: a command the model runs (as a show-me skill body tells it to) reads the socket its own owner names.
test("a command the agent runs reads its own live branch through the socket its owner record names", async () => {
	const { store, cwd } = await fresh();
	await writeFile(join(cwd, "read-owner.mjs"), READ_OWNER_SCRIPT);
	const program = startBash(store, cwd);
	await program.hello;
	await turn(program, "Keep this decision.", "a");
	await turn(program, `bash: node read-owner.mjs ${store}`, "b");
	const result = JSON.stringify(await storedEntries(program));
	assert.match(result, /owner read: .*?Keep this decision\./, "the command saw the live turn through the socket");
	await program.call("drain");
	await program.exited;
});

// Item 1 (Rereview12-1 #1, 12-2 #1, 12-3 #1): the first start marks the store for good, so a stopped store is never
// mistaken for an older agent's; the marker survives a clean stop and a kill; a crash leaves a record whose socket
// nobody answers; a clean stop removes the socket and the record.
test("the first start marks the store for good; after a kill the stale socket does not answer; a restart's does; a clean stop removes socket and record, never the marker", async () => {
	const { store, cwd } = await fresh();
	const first = startBash(store, cwd);
	await first.hello;
	assert.ok(existsSync(join(store, "owner-reads.v1")), "the first start writes the marker");
	await turn(first, "Before the kill.", "a");
	const stale = (await ownerRecord(store)).reads?.socket;
	assert.ok(stale);
	first.kill();
	await first.exited;
	await assert.rejects(new Promise((resolve, reject) => connect(stale).once("connect", resolve).once("error", reject)), /ECONNREFUSED|ENOENT/);
	assert.ok(existsSync(join(store, "owner-reads.v1")), "the marker survives a kill");
	const second = startBash(store, cwd);
	await second.hello;
	assert.notEqual((await ownerRecord(store)).reads?.socket, stale);
	assert.equal((await ask(store)).code, "NOT_ADDRESSED", "a restarted program reads nothing until ThroughLine names the conversation");
	await storedEntries(second);
	assert.ok((await readOwner(store)).some((entry) => userText(entry) === "Before the kill."));
	const current = (await ownerRecord(store)).reads?.socket;
	await second.call("drain");
	await second.exited;
	assert.ok(current !== undefined && !existsSync(current), "the socket is removed at stop");
	assert.ok(!existsSync(join(store, "owner.lock")), "and the record with it");
	assert.ok(existsSync(join(store, "owner-reads.v1")), "the marker survives a clean stop");
});

test("a start refused by a live owner leaves the store unmarked", async () => {
	const { store, cwd } = await fresh();
	await mkdir(store, { recursive: true });
	// An older agent's record: a live process (this test runner), no reads field.
	await writeFile(join(store, "owner.lock"), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: "older" }));
	const program = startBash(store, cwd);
	await assert.rejects(program.hello, /STORE_ALREADY_OWNED/);
	await program.exited;
	assert.ok(!existsSync(join(store, "owner-reads.v1")), "an older agent's running store is not marked");
});

// Rereview13-2 #2, 14-1 #1, 14-3 #2: the marker was written before later start-up steps that can fail, so a failed
// upgrade made an old thread unreadable; and a dangling link at the marker's name counted for the writer but not for
// show-me. The marker now comes only after the agent fully started with its socket serving.
test("a start that fails before or after its read socket is serving leaves the store unmarked and its old file unchanged; a link at the marker's name is replaced by a file", async () => {
	const { store, cwd } = await fresh();
	await mkdir(store, { recursive: true });
	await writeFile(join(store, "store.sqlite"), "not a database");
	const failing = startBash(store, cwd);
	await assert.rejects(failing.hello, /PROGRAM_FAILED/);
	await failing.exited;
	assert.ok(!existsSync(join(store, "owner-reads.v1")), "a start failing before the socket leaves the store unmarked");
	const late = (await fresh()).store;
	await mkdir(late, { recursive: true });
	const legacyBytes = `${JSON.stringify({ seq: 1, conversation: { id: 1 } })}\n`;
	await writeFile(join(late, "transcript.jsonl"), legacyBytes);
	const afterSocket = startProgram(process.execPath, [bashFixture, late, cwd, join(cwd, "no-such-session.jsonl")]);
	started.push(afterSocket);
	await assert.rejects(afterSocket.hello, /PROGRAM_FAILED: .*ENOENT/);
	await afterSocket.exited;
	assert.match(afterSocket.stderr(), /no-such-session\.jsonl/, "it failed carrying, after the socket was serving");
	assert.ok(!existsSync(join(late, "owner-reads.v1")), "a start failing after the socket leaves the store unmarked");
	assert.ok(!existsSync(join(late, "owner.lock")), "and releases its record");
	assert.equal(await readFile(join(late, "transcript.jsonl"), "utf8"), legacyBytes, "the old file is unchanged");
	const linked = (await fresh()).store;
	await mkdir(linked, { recursive: true });
	await symlink(join(linked, "nowhere"), join(linked, "owner-reads.v1"));
	const program = startBash(linked, cwd);
	await program.hello;
	assert.ok((await lstat(join(linked, "owner-reads.v1"))).isFile(), "the marker is a regular file");
	await program.call("drain");
	await program.exited;
});

// Item 2 (Rereview12-1 #2): the read socket is an add-on; when it cannot be created the agent starts and works, the
// owner record says reads are unavailable and why (show-me refuses with that reason), and the failure is logged.
test("when the read socket cannot be created the agent still starts and works; the owner record and the log say why", async () => {
	const { store, cwd } = await fresh();
	const program = startProgram(process.execPath, [bashFixture, store, cwd], { env: { ...process.env, TMPDIR: join(cwd, "no-such-folder") } });
	started.push(program);
	await program.hello;
	await turn(program, "Works without the socket.", "a");
	const record = await ownerRecord(store);
	assert.equal(record.reads?.state, "unavailable");
	assert.match(record.reads?.reason ?? "", /read socket could not be created: .*ENOENT/);
	assert.match(program.stderr(), /show-me cannot read this thread from the agent: the read socket could not be created/);
	assert.ok((await storedEntries(program)).some((entry) => userText(entry) === "Works without the socket."));
	await program.call("drain");
	await program.exited;
});

// Rereview10/11: the new program never reads, writes, moves or removes an older agent's transcript.jsonl.
test("an upgraded store's transcript.jsonl is left untouched by the new program", async () => {
	const { store, cwd } = await fresh();
	await mkdir(store, { recursive: true });
	const legacyBytes = `${JSON.stringify({ seq: 1, conversation: { id: 1 } })}\n`;
	await writeFile(join(store, "transcript.jsonl"), legacyBytes);
	const program = startBash(store, cwd);
	await program.hello;
	await turn(program, "New decision after upgrade.", "u1");
	assert.equal(await readFile(join(store, "transcript.jsonl"), "utf8"), legacyBytes, "the old file is byte-unchanged");
	await program.call("drain");
	await program.exited;
});

// Protocol 3 (fork-at-turn design, section D): the program keeps no binding. Every conversation-scoped call names its
// conversation; a forgotten or unknown one is refused and creates nothing; a protocol-2 client is refused.
test("protocol 3: a protocol-2 client is refused; a call without a conversation or naming an unknown one is refused and creates nothing", async () => {
	const { store, cwd } = await fresh();
	const old = start(store, cwd, 2);
	await old.hello;
	assert.equal(await old.exited, 4, "a protocol-2 client is refused");
	const program = start(store, cwd);
	const root = await program.root();
	const before = (await program.call("status")) as { rootConversationId: number };
	assert.equal(before.rootConversationId, root);
	await assert.rejects(program.call("submit", { content: "lost", requestId: "x" }), /CONVERSATION_REQUIRED/);
	for (const [method, params] of [
		["watch", {}],
		["submit", { content: "lost", requestId: "y" }],
		["fork", { before: "1" }],
	] as const) {
		await assert.rejects(program.call(method, { ...params, conversationId: root + 40 }), /CONVERSATION_MISSING/, method);
	}
	assert.deepEqual(await storedEntries(program), [], "nothing reached the root");
	await program.call("drain");
	await program.exited;
	assert.equal(conversationCount(store), 1, "no conversation was created");
});

test("submit returns the placed user entry, equal to its settled record's, and stores who sent it with the admission; a fork made by a rewind survives a kill and the root is untouched", async () => {
	const { store, cwd } = await fresh();
	const first = start(store, cwd);
	const root = await first.root();
	const sender = { by: "user", source: "native", threadId: null, scheduledTaskId: null, messageId: "m-1" };
	const placed = (await first.call("submit", { conversationId: root, content: "one", requestId: "a", sender })) as { submissionId: number; entry?: number };
	const settled = (await first.call("wait", { submissionId: placed.submissionId })) as { entry?: number };
	assert.equal(typeof placed.entry, "number");
	assert.equal(placed.entry, settled.entry, "the entry submit returned is the one the store settled");
	// Who sent it: one data-only entry written in the admitting commit, hashed over the message's text; the same request
	// again is the same submission and writes no second one; a submit without a sender, or with a malformed one, writes none.
	const senders = async () => (await storedEntries(first)).filter((entry) => entry.kind === "throughline.sender") as (Stored & { data?: unknown })[];
	assert.deepEqual((await senders()).map((entry) => entry.data), [
		{ requestId: "a", submissionId: placed.submissionId, textSha256: createHash("sha256").update("one").digest("hex"), sender },
	]);
	assert.equal((await senders())[0]!.model, undefined, "never seen by the model");
	const again = (await first.call("submit", { conversationId: root, content: "one", requestId: "a", sender })) as { submissionId: number };
	assert.equal(again.submissionId, placed.submissionId);
	assert.equal((await senders()).length, 1);
	await turn(first, "two", "b");
	assert.equal((await senders()).length, 1);
	const rootIds = (await storedEntries(first)).map((entry) => entry.id);
	const second = (await storedEntries(first)).find((entry) => userText(entry) === "two");
	assert.ok(second);
	const fork = (await first.call("fork", { conversationId: root, before: String(second.id) })) as { conversationId: number; parent: { conversationId: number; at: number }; head: number };
	assert.equal(fork.parent.conversationId, root);
	assert.ok(fork.parent.at < second.id && fork.head === fork.parent.at, "the fork ends just before the removed message");
	first.kill();
	await first.exited;
	const restarted = start(store, cwd);
	await restarted.hello;
	await turn(restarted, "three", "c", fork.conversationId);
	assert.deepEqual(
		(await storedEntries(restarted, fork.conversationId)).filter((entry) => entry.kind === "pi.user").map(userText),
		["one", "three"],
		"the fork serves after a restart, with the removed message gone",
	);
	assert.deepEqual((await storedEntries(restarted)).map((entry) => entry.id), rootIds, "the root is untouched");
	await restarted.call("drain");
	await restarted.exited;
	assert.equal(conversationCount(store), 2);
});

// Fork into a new thread (Nov 25, 2026; Ryan, Nov 19, 2026: "I want forking and rewind to work together ... I want them to
// share the same rails"). The fork is one more conversation of the source thread's store, made by the call a rewind
// makes, and the one program serves both threads over its one link: every question and tool call names its conversation.
test("a fork into a new thread: one more conversation of the same store on the same program; both run at once and each question and tool call names its conversation; each keeps its own permission mode, working folder and session approvals, also after a restart; a rewind inside the fork stays the fork's; the store's own thread reads as before", async () => {
	const { store, cwd } = await fresh();
	const program = startApprovals(store, cwd);
	const root = await program.root();
	const asked: { conversationId: number; key: string }[] = [];
	const answers = new Map<string, string>();
	program.onQuestion((question) => {
		asked.push({ conversationId: question.conversationId, key: question.key });
		void program.call("answer", { key: question.key, answer: answers.get(question.key) ?? "accept" });
	});
	const called: number[] = [];
	program.onToolCall((call) => {
		called.push(call.conversationId);
		program.answerTool(call.id, { content: [{ type: "text", text: "task-1 is completed" }] });
	});
	const run = async (conversationId: number, content: string, requestId: string) => {
		const { submissionId } = (await program.call("submit", { conversationId, content, requestId })) as { submissionId: number };
		assert.equal(((await program.call("wait", { submissionId })) as { status: string }).status, "done", program.stderr());
		return submissionId;
	};
	await program.call("configure", { conversationId: root, runtimeMode: "full-access", tools: [TASK_STATUS] });
	const one = await run(root, "one", "p0");
	const rootEntries = await storedEntries(program);

	const fork = (await program.call("fork", { conversationId: root, after: one, thread: "pi-forked-thread" })) as { conversationId: number; parent: { conversationId: number; at: number }; head: number };
	assert.deepEqual(fork.parent, { conversationId: root, at: rootEntries.at(-1)!.id }, "the fork keeps the conversation through the turn's answer");
	const forked = fork.conversationId;
	// The fork's own thread sets its mode and its working folder.
	const elsewhere = join(cwd, "fork-folder");
	await mkdir(elsewhere);
	await program.call("configure", { conversationId: forked, runtimeMode: "approval-required", cwd: elsewhere, tools: [TASK_STATUS] });

	// Both threads run a command at the same time: the parent's mode asks nothing, the fork's question names the fork.
	answers.set("c1", "acceptForSession");
	await Promise.all([run(root, "bash p1: echo parent >> witness.txt", "p1"), run(forked, "bash c1: echo child >> witness.txt", "c1")]);
	assert.deepEqual(asked, [{ conversationId: forked, key: "c1" }]);
	assert.deepEqual(await witnessLines(cwd), ["parent"], "the parent ran in the store's folder");
	assert.deepEqual((await readFile(join(elsewhere, "witness.txt"), "utf8")).trim(), "child", "the fork ran in its own folder");

	// A ThroughLine tool call names the conversation that made it, so ThroughLine makes it as that conversation's thread.
	await run(forked, "tool: task_status", "c2");
	await run(root, "tool: task_status", "p2");
	assert.deepEqual(called, [forked, root]);

	// bash was accepted for the session in the fork. That never opens it in the parent: once the parent asks for
	// approvals, it is asked. The fork is not asked again.
	await program.call("configure", { conversationId: root, runtimeMode: "approval-required" });
	await run(root, "bash p3: echo parent >> witness.txt", "p3");
	await run(forked, "bash c3: echo child >> witness.txt", "c3");
	assert.deepEqual(asked.slice(1), [{ conversationId: root, key: "p3" }]);

	// A rewind inside the fork is the same call; its fork stays the forked thread's, keeps that thread's approvals, and
	// never moves what the store's own thread shows. A reader that names no conversation reads the store's own thread.
	const first = (await storedEntries(program, forked)).find((entry) => userText(entry).startsWith("bash c1"));
	assert.ok(first);
	const rewound = (await program.call("fork", { conversationId: forked, before: String(first.id) })) as { conversationId: number };
	assert.equal((await ask(store)).value?.conversationId, root, "the store's own thread is still the one read by default");
	assert.equal((await ask(store, { conversationId: rewound.conversationId }, "status")).value?.conversationId, rewound.conversationId);
	// A reader inside the forked thread names its conversation alone (PI_DURABLE_CONVERSATION) and reads that branch.
	const named = await ask(store, { conversationId: rewound.conversationId });
	assert.deepEqual([named.value?.conversationId, named.value?.items.filter((entry) => entry.kind === "pi.user").map(userText)], [rewound.conversationId, ["one"]]);
	assert.deepEqual((await storedEntries(program, rewound.conversationId)).filter((entry) => entry.kind === "pi.user").map(userText), ["one"]);
	await run(rewound.conversationId, "bash c4: echo child >> witness.txt", "c4");
	assert.equal(asked.length, 2, "the rewind's conversation keeps the approvals of the conversation it was made from");
	await program.call("drain");
	await program.exited;
	assert.equal(conversationCount(store), 3);

	// All of it is stored: after a restart, with no configure, each conversation still has its own mode and approvals,
	// and naming the fork's conversation does not address the store's own thread.
	const again = startApprovals(store, cwd);
	const later: number[] = [];
	again.onQuestion((question) => {
		later.push(question.conversationId);
		void again.call("answer", { key: question.key, answer: "accept" });
	});
	await again.hello;
	for (const [conversationId, id] of [[rewound.conversationId, "c5"], [root, "p5"]] as const) {
		const { submissionId } = (await again.call("submit", { conversationId, content: `bash ${id}: echo again >> witness.txt`, requestId: id })) as { submissionId: number };
		assert.equal(((await again.call("wait", { submissionId })) as { status: string }).status, "done", again.stderr());
		if (conversationId !== root) assert.equal((await ask(store)).code, "NOT_ADDRESSED", "naming the fork's conversation does not address the store's own thread");
	}
	assert.deepEqual(later, [root]);
	await again.call("drain");
	await again.exited;
});

test("a fork into a new thread is made at the entry that answered the turn forked at: refused while that turn has no answer; never holding a later turn, however far the source has gone on; taking neither the mode nor the session approvals of its source; each thread having only the ThroughLine tools its own list names, and asked about them by its own list's word", async () => {
	const { store, cwd } = await fresh();
	const program = startApprovals(store, cwd);
	const root = await program.root();
	const called: number[] = [];
	program.onToolCall((call) => {
		called.push(call.conversationId);
		program.answerTool(call.id, { content: [{ type: "text", text: "task-1 is completed" }] });
	});
	await turn(program, "one", "b0");
	const asked = nextQuestion(program);
	const running = await submitOnly(program, "bash b1: echo once >> witness.txt", "b1");
	const question = await asked;
	// The turn to fork at is waiting on its approval: it has no answer, so there is no end to fork at.
	await assert.rejects(program.call("fork", { conversationId: root, after: running, thread: "pi-forked-thread" }), /FORK_TURN_NOT_ANSWERED/);
	assert.equal(conversationCount(store), 1, "nothing was created");
	await program.call("answer", { key: question.key, answer: "acceptForSession" });
	assert.equal(((await program.call("wait", { submissionId: running })) as { status: string }).status, "done");
	const answered = (await storedEntries(program)).at(-1)!.id;
	// The source goes on: full access, a tool list, and two more turns, the second still running when the fork is made.
	await program.call("configure", { conversationId: root, runtimeMode: "full-access", tools: [TASK_STATUS] });
	await turn(program, "a later turn the fork was not made at", "b2");
	const fork = (await program.call("fork", { conversationId: root, after: running, thread: "pi-forked-thread" })) as { conversationId: number; parent: { at: number } };
	assert.equal(fork.parent.at, answered, "the fork ends on the entry that answered the turn forked at");
	assert.deepEqual(
		(await storedEntries(program, fork.conversationId)).filter((entry) => entry.kind === "pi.user").map(userText),
		["one", "bash b1: echo once >> witness.txt"],
		"the later turn is not in the fork",
	);
	// The fork starts with none of ThroughLine's tools, whatever its source has: its own thread's list says which it has.
	// The fork is another thread: until that thread sets a mode of its own it asks, and bash, accepted for the session in
	// the source, is not accepted in it.
	const forkAsked = nextQuestion(program);
	const { submissionId } = (await program.call("submit", { conversationId: fork.conversationId, content: "bash b3: echo fork >> witness.txt", requestId: "b3" })) as { submissionId: number };
	assert.equal((await forkAsked).key, "b3");
	assert.deepEqual(await witnessLines(cwd), ["once"], "nothing ran in the fork before its own thread was asked");
	await program.call("answer", { key: "b3", answer: "accept" });
	assert.equal(((await program.call("wait", { submissionId })) as { status: string }).status, "done", program.stderr());
	assert.deepEqual(await witnessLines(cwd), ["once", "fork"]);
	// The tool its source lists is not one the fork can call, and the source still can.
	await program.call("configure", { conversationId: fork.conversationId, runtimeMode: "full-access" });
	const inFork = (await program.call("submit", { conversationId: fork.conversationId, content: "tool: task_status", requestId: "b4" })) as { submissionId: number };
	assert.equal(((await program.call("wait", { submissionId: inFork.submissionId })) as { status: string }).status, "done", program.stderr());
	assert.deepEqual(called, [], "no ThroughLine tool call left for a thread that does not list the tool");
	const inSource = await submitOnly(program, "tool: task_status", "b5");
	assert.equal(((await program.call("wait", { submissionId: inSource })) as { status: string }).status, "done", program.stderr());
	assert.deepEqual(called, [root]);
	// The other way round: the fork's thread now lists a tool the source does not, and describes the source's read-only
	// tool as one that writes. Neither reaches the source: it cannot call the fork's tool, and with approvals on it is
	// still not asked about its own read-only tool, while the fork is asked about the same tool by its own list's word.
	const EXTRA = { name: "extra_tool", description: "Only the fork's thread lists this.", inputSchema: { type: "object" } };
	await program.call("configure", { conversationId: fork.conversationId, runtimeMode: "approval-required", tools: [{ ...TASK_STATUS, readOnly: false }, EXTRA] });
	await program.call("configure", { conversationId: root, runtimeMode: "approval-required", tools: [TASK_STATUS] });
	const sourceExtra = await submitOnly(program, "tool: extra_tool", "b6");
	assert.equal(((await program.call("wait", { submissionId: sourceExtra })) as { status: string }).status, "done", program.stderr());
	assert.deepEqual(called, [root], "the source cannot call a tool only the fork's thread lists");
	const questions: { conversationId: number; tool: string }[] = [];
	program.onQuestion((asking) => {
		questions.push({ conversationId: asking.conversationId, tool: asking.tool });
		void program.call("answer", { key: asking.key, answer: "accept" });
	});
	const sourceRead = await submitOnly(program, "tool: task_status", "b7");
	assert.equal(((await program.call("wait", { submissionId: sourceRead })) as { status: string }).status, "done", program.stderr());
	// (One plain turn first: Pi Durable tells the model about a changed tool list in a note after the next message, and
	// the scripted model answers whatever message is last.)
	const plain = (await program.call("submit", { conversationId: fork.conversationId, content: "plain", requestId: "b8-plain" })) as { submissionId: number };
	assert.equal(((await program.call("wait", { submissionId: plain.submissionId })) as { status: string }).status, "done", program.stderr());
	const forkWrite = (await program.call("submit", { conversationId: fork.conversationId, content: "tool: task_status", requestId: "b8" })) as { submissionId: number };
	assert.equal(((await program.call("wait", { submissionId: forkWrite.submissionId })) as { status: string }).status, "done", program.stderr());
	assert.deepEqual(questions, [{ conversationId: fork.conversationId, tool: "throughline__task_status" }]);
	assert.deepEqual(called, [root, root, fork.conversationId]);
	await program.call("drain");
	await program.exited;
});

// Tools-approvals design (Design-Chosen-tools-approvals.json, tests a-f): an approval waiting when the program stops is
// the tool task's own state. A close or a signal puts the call back to pending without counting a restart, the next
// program asks again with the same key, and the decision is stored with the call before the client hears it matched.
const startApprovals = (store: string, cwd: string, gate?: "gate") => {
	const program = startProgram(process.execPath, [approvalsFixture, store, cwd, ...(gate === undefined ? [] : [gate])]);
	started.push(program);
	return program;
};
const nextQuestion = (program: AgentProgram) =>
	new Promise<{ key: string; tool: string }>((resolve) => program.onQuestion((question) => resolve(question)));
async function submitOnly(program: AgentProgram, content: string, requestId: string): Promise<number> {
	const placed = (await program.call("submit", { conversationId: await program.root(), content, requestId })) as { submissionId: number };
	return placed.submissionId;
}
const witnessLines = async (cwd: string) =>
	existsSync(join(cwd, "witness.txt")) ? (await readFile(join(cwd, "witness.txt"), "utf8")).split("\n").filter(Boolean) : [];
/** The stopped program's tool tasks, through the storage API rather than its private column encoding. */
async function toolTasks(store: string): Promise<{ status: string; restarts: number }[]> {
	const storage = await openNodeSqliteStorage(join(store, "store.sqlite"));
	try {
		const tasks: { status: string; restarts: number }[] = [];
		let cursor: Cursor | undefined;
		do {
			const page = await storage.scanTasks({ kind: "pi.tool", order: "ascending" }, 100, cursor, BACKGROUND_CONTEXT);
			tasks.push(...page.items.map((task) => ({ status: task.state.status, restarts: task.restarts ?? 0 })));
			cursor = page.next;
		} while (cursor !== undefined);
		return tasks;
	} finally {
		await storage.close(BACKGROUND_CONTEXT);
	}
}

test("(a) closing the input while an approval waits stops the program at once; the call stays pending, is asked again with the same key, and runs once on accept", async () => {
	const { store, cwd } = await fresh();
	const first = startApprovals(store, cwd);
	const asked = nextQuestion(first);
	await first.hello;
	const submissionId = await submitOnly(first, "bash call-a: echo once >> witness.txt", "a");
	assert.equal((await asked).key, "call-a");
	// The read socket's status says what the agent waits on, as ryan session show reads it.
	const waiting = ((await ask(store, {}, "status")).value as unknown as { waiting: { tool: string; call_id: string; title: string }[] }).waiting;
	assert.deepEqual(waiting.map(({ tool, call_id }) => ({ tool, call_id })), [{ tool: "bash", call_id: "call-a" }]);
	assert.equal(typeof waiting[0]!.title, "string");
	first.child.stdin?.end();
	assert.equal(await first.exited, 0, first.stderr());
	assert.deepEqual(await toolTasks(store), [{ status: "pending", restarts: 0 }], "a close puts the call back without a restart");
	const second = startApprovals(store, cwd);
	const again = nextQuestion(second);
	await second.hello;
	assert.equal((await again).key, "call-a", "the same question, under the same key");
	assert.deepEqual(await second.call("answer", { key: "call-a", answer: "accept" }), { matched: true });
	assert.equal(((await second.call("wait", { submissionId })) as { status: string }).status, "done");
	assert.deepEqual(await witnessLines(cwd), ["once"]);
	await second.call("drain");
	await second.exited;
});

test("(b) a SIGTERM is a close: six in a row (past the restart limit) count no restart, and accept then runs the tool once", async () => {
	const { store, cwd } = await fresh();
	let submissionId = 0;
	for (let cycle = 0; cycle < 6; cycle++) {
		const program = startApprovals(store, cwd);
		const asked = nextQuestion(program);
		await program.hello;
		if (cycle === 0) submissionId = await submitOnly(program, "bash call-b: echo once >> witness.txt", "b");
		assert.equal((await asked).key, "call-b");
		program.child.kill("SIGTERM");
		assert.equal(await program.exited, 0, program.stderr());
		assert.deepEqual(await toolTasks(store), [{ status: "pending", restarts: 0 }], `cycle ${cycle}`);
	}
	const last = startApprovals(store, cwd);
	const asked = nextQuestion(last);
	await last.hello;
	await asked;
	assert.deepEqual(await last.call("answer", { key: "call-b", answer: "accept" }), { matched: true });
	assert.equal(((await last.call("wait", { submissionId })) as { status: string }).status, "done");
	assert.deepEqual(await witnessLines(cwd), ["once"]);
	await last.call("drain");
	await last.exited;
});

test("(c) aborting the run while an approval waits ends it and the tool never runs", async () => {
	const { store, cwd } = await fresh();
	const program = startApprovals(store, cwd);
	const asked = nextQuestion(program);
	await program.hello;
	const submissionId = await submitOnly(program, "bash call-c: echo once >> witness.txt", "c");
	await asked;
	await program.call("abort", { conversationId: await program.root() });
	await program.call("wait", { submissionId });
	assert.deepEqual(await witnessLines(cwd), []);
	assert.deepEqual(await program.call("answer", { key: "call-c", answer: "accept" }), { matched: false }, "nothing asks any more");
	await program.call("drain");
	await program.exited;
	assert.deepEqual((await toolTasks(store)).map((task) => task.status), ["terminal"]);
});

test("(d) a decision stored before a crash is kept: the restarted program does not ask again and the tool runs once", async () => {
	const { store, cwd } = await fresh();
	const first = startApprovals(store, cwd, "gate");
	const asked = nextQuestion(first);
	await first.hello;
	const submissionId = await submitOnly(first, "bash call-d: echo once >> witness.txt", "d");
	await asked;
	assert.deepEqual(await first.call("answer", { key: "call-d", answer: "accept" }), { matched: true });
	// matched is sent after the memo commit; the gate hook, which runs after the approvals hook, marks that the call
	// passed it and holds the call there until the kill.
	while (!existsSync(join(cwd, "gate-reached"))) await new Promise((resolve) => setTimeout(resolve, 20));
	first.kill();
	await first.exited;
	const second = startApprovals(store, cwd);
	const questions: string[] = [];
	second.onQuestion((question) => questions.push(question.key));
	await second.hello;
	assert.equal(((await second.call("wait", { submissionId })) as { status: string }).status, "done");
	assert.deepEqual(questions, [], "a stored decision is never asked again");
	assert.deepEqual(await witnessLines(cwd), ["once"]);
	await second.call("drain");
	await second.exited;
});

test("(e) an answer given before its question is not kept: it does not match, and the question is still asked", async () => {
	const { store, cwd } = await fresh();
	const program = startApprovals(store, cwd);
	const asked = nextQuestion(program);
	await program.hello;
	assert.deepEqual(await program.call("answer", { key: "call-e", answer: "accept" }), { matched: false });
	const submissionId = await submitOnly(program, "bash call-e: echo once >> witness.txt", "e");
	assert.equal((await asked).key, "call-e");
	assert.deepEqual(await program.call("answer", { key: "call-e", answer: "decline" }), { matched: true });
	await program.call("wait", { submissionId });
	assert.deepEqual(await witnessLines(cwd), [], "the declined call never ran");
	await program.call("drain");
	await program.exited;
});

test("(f) ThroughLine's tools come by configure and are stored: a program closed while a ThroughLine call waits resolves it again after a restart with no configure", async () => {
	const { store, cwd } = await fresh();
	const first = startApprovals(store, cwd);
	const asked = nextQuestion(first);
	await first.hello;
	await first.call("configure", { conversationId: await first.root(), tools: [{ ...TASK_STATUS, readOnly: false }] });
	await assert.rejects(first.call("configure", { conversationId: await first.root(), tools: [{ description: "no name" }] }), /TOOLS_INVALID/);
	const submissionId = await submitOnly(first, "tool: task_status", "f");
	const question = await asked;
	assert.equal(question.tool, "throughline__task_status");
	first.child.stdin?.end();
	assert.equal(await first.exited, 0, first.stderr());
	const second = startApprovals(store, cwd);
	const again = nextQuestion(second);
	const calls: string[] = [];
	second.onToolCall((call) => {
		calls.push(call.name);
		second.answerTool(call.id, { content: [{ type: "text", text: "task-1 is completed" }] });
	});
	await second.hello;
	assert.equal((await again).key, question.key, "the stored list resolves the call before any configure");
	assert.deepEqual(await second.call("answer", { key: question.key, answer: "accept" }), { matched: true });
	assert.equal(((await second.call("wait", { submissionId })) as { status: string }).status, "done");
	assert.deepEqual(calls, ["task_status"]);
	const stored = JSON.stringify(await storedEntries(second));
	assert.match(stored, /task-1 is completed/);
	assert.doesNotMatch(stored, /tool_unavailable/);
	await second.call("drain");
	await second.exited;
});

/** How many conversations the store holds, read after the program stopped. */
function conversationCount(store: string): number {
	const db = new DatabaseSync(join(store, "store.sqlite"), { readOnly: true });
	try {
		return Number((db.prepare("select count(*) as n from conversations").get() as { n: number }).n);
	} finally {
		db.close();
	}
}

/** A minimal reader of the owner socket, run by the scripted model as a skill body would run show-me. */
const READ_OWNER_SCRIPT = `import { readFileSync } from "node:fs";
import { connect } from "node:net";
const store = process.argv[2];
const socket = connect(JSON.parse(readFileSync(store + "/owner.lock", "utf8")).reads.socket);
let buffer = "";
socket.setEncoding("utf8");
socket.on("connect", () => socket.write(JSON.stringify({ kind: "call", id: "1", method: "entries", params: {} }) + "\\n"));
socket.on("data", (chunk) => (buffer += chunk));
socket.on("close", () => {
	const message = JSON.parse(buffer.split("\\n")[0]);
	const texts = message.value.items.filter((e) => e.kind === "pi.user").map((e) => JSON.stringify(e.model[0].content));
	console.log("owner read: " + texts.join(" | "));
});
`;

test("a watch sends its whole view once, then only what each commit changed: a large entry crosses the link once and the merged view equals a fresh one", async () => {
	const { store, cwd } = await fresh();
	const program = start(store, cwd);
	const conversationId = (await program.hello).rootConversationId;
	let wireBytes = 0;
	program.child.stdout?.on("data", (chunk: string) => {
		wireBytes += chunk.length;
	});
	const latest = new Map<string, unknown>();
	let viewMessages = 0;
	program.onView((view) => {
		viewMessages++;
		latest.set(view.watch, view.value);
	});
	const { watch } = (await program.call("watch", { conversationId })) as { watch: string };
	const megabyte = 1024 * 1024;
	const image = { type: "image", data: "A".repeat(4 * megabyte), mimeType: "image/png" };
	const first = (await program.call("submit", { conversationId, content: [{ type: "text", text: "look" }, image], requestId: "big" })) as { submissionId: number };
	assert.equal(((await program.call("wait", { submissionId: first.submissionId })) as { status: string }).status, "done", program.stderr());
	await turn(program, "again", "r2");
	await turn(program, "and again", "r3");
	// Three turns make well over ten view messages; sent whole each time they would carry the image over ten times.
	assert.ok(viewMessages > 10, `only ${viewMessages} view messages`);
	assert.ok(wireBytes < 2 * 4 * megabyte, `the link carried ${wireBytes} bytes for one 4 MB entry over ${viewMessages} view messages`);
	const merged = latest.get(watch);
	const again = (await program.call("watch", { conversationId })) as { watch: string };
	// The second watch's first message is the whole view as Pi Durable holds it now.
	for (let tries = 0; tries < 100 && !latest.has(again.watch); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(merged, latest.get(again.watch));
	program.kill();
});

test("a second client on the owner's control socket: a thread forked into the store (at an entry) is driven from another process on the same program; its questions, tool calls and views go to it alone; it cannot drain the program; closing it leaves the owner running", async () => {
	const { store, cwd } = await fresh();
	const owner = startApprovals(store, cwd);
	const root = await owner.root();
	const ownerSaw: string[] = [];
	owner.onQuestion((question) => ownerSaw.push(`question ${question.conversationId}`));
	owner.onToolCall((call) => {
		ownerSaw.push(`tool ${call.conversationId}`);
		owner.answerTool(call.id, { content: [{ type: "text", text: "from the owner" }] });
	});
	await owner.call("configure", { conversationId: root, runtimeMode: "full-access", tools: [TASK_STATUS] });
	const { submissionId } = (await owner.call("submit", { conversationId: root, content: "one", requestId: "o1" })) as { submissionId: number };
	assert.equal(((await owner.call("wait", { submissionId })) as { status: string }).status, "done", owner.stderr());
	const last = (await storedEntries(owner)).at(-1)!.id;

	// The owner record names the control socket; the second client gets the same hello.
	const record = JSON.parse(await readFile(join(store, "owner.lock"), "utf8")) as { pid: number; control?: { socket: string } };
	assert.equal(record.pid, owner.child.pid);
	assert.ok(record.control?.socket, "the owner record names its control socket");
	const second = connectProgram(record.control.socket);
	assert.equal((await second.hello).rootConversationId, root);
	const secondSaw: string[] = [];
	second.onQuestion((question) => {
		secondSaw.push(`question ${question.conversationId}`);
		void second.call("answer", { key: question.key, answer: "accept" });
	});
	second.onToolCall((call) => {
		secondSaw.push(`tool ${call.conversationId}`);
		second.answerTool(call.id, { content: [{ type: "text", text: "from the second" }] });
	});
	const views: string[] = [];
	owner.onView(({ watch }) => views.push(`owner ${watch}`));
	second.onView(({ watch }) => views.push(`second ${watch}`));

	// A fork at an entry, for another thread, made from the second client.
	const fork = (await second.call("fork", { conversationId: root, at: last, thread: "pi-side-chat" })) as { conversationId: number; parent: { conversationId: number; at: number } };
	assert.deepEqual(fork.parent, { conversationId: root, at: last });
	const forked = fork.conversationId;
	await second.call("configure", { conversationId: forked, runtimeMode: "approval-required", tools: [TASK_STATUS] });
	const { watch } = (await second.call("watch", { conversationId: forked })) as { watch: string };
	const run = async (client: typeof second, conversationId: number, content: string, requestId: string) => {
		const placed = (await client.call("submit", { conversationId, content, requestId })) as { submissionId: number };
		assert.equal(((await client.call("wait", { submissionId: placed.submissionId })) as { status: string }).status, "done", owner.stderr());
	};
	await run(second, forked, "bash c1: echo side >> witness.txt", "s1");
	await run(second, forked, "tool: task_status", "s2");
	assert.deepEqual(secondSaw, [`question ${forked}`, `tool ${forked}`]);
	assert.deepEqual(ownerSaw, [], "nothing of the forked thread reached the owner's client");
	assert.ok(views.length > 0 && views.every((line) => line === `second ${watch}`), "the watch's views went to the client that opened it");
	// The fork holds the source's turn and its own; the source holds only its own.
	assert.deepEqual((await storedEntries(owner, forked)).filter((entry) => entry.kind === "pi.user").map(userText), ["one", "bash c1: echo side >> witness.txt", "tool: task_status"]);
	assert.deepEqual((await storedEntries(owner, root)).filter((entry) => entry.kind === "pi.user").map(userText), ["one"]);

	await assert.rejects(second.call("drain"), /NOT_THE_OWNER_CLIENT/);
	second.close();
	assert.equal(await second.exited, null);
	// The owner goes on, and the conversation the second client left is the owner's to hear again.
	await run(owner, root, "tool: task_status", "o2");
	assert.deepEqual(ownerSaw, [`tool ${root}`]);
	await owner.call("drain");
	assert.equal(await owner.exited, 0);
});
