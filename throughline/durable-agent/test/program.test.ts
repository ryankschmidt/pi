import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startProgram } from "../src/client.ts";
import { ENGINE, PROTOCOL_VERSION } from "../src/protocol.ts";

const fixture = fileURLToPath(new URL("./fixtures/faux-program.ts", import.meta.url));
const toolsFixture = fileURLToPath(new URL("./fixtures/faux-tools-program.ts", import.meta.url));
const roots: string[] = [];
after(async () => {
	for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function fresh() {
	const root = await mkdtemp(join(tmpdir(), "durable-agent-test-"));
	roots.push(root);
	return { store: join(root, "store"), cwd: root };
}
const start = (store: string, cwd: string, protocol?: number) =>
	startProgram(process.execPath, [fixture, store, cwd], protocol === undefined ? {} : { protocol });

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
	const { submissionId } = (await program.call("submit", { content: "go", requestId: "r1" })) as {
		submissionId: number;
	};
	const settled = (await program.call("wait", { submissionId })) as { status: string };
	assert.equal(settled.status, "done");
	const again = (await program.call("submit", { content: "go", requestId: "r1" })) as { submissionId: number };
	assert.equal(again.submissionId, submissionId, "the same requestId returns the same submission");
	await program.call("drain");
	assert.equal(await program.exited, 0);
	assert.equal(await readFile(join(cwd, "effect.txt"), "utf8"), "line\n");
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

test("after a kill the next program takes the store; transcript.jsonl holds each entry once, in order", async () => {
	const { store, cwd } = await fresh();
	const first = start(store, cwd);
	await first.hello;
	const { submissionId } = (await first.call("submit", { content: "one", requestId: "a" })) as {
		submissionId: number;
	};
	await first.call("wait", { submissionId });
	first.kill();
	await first.exited;
	const second = start(store, cwd);
	await second.hello;
	const next = (await second.call("submit", { content: "two", requestId: "b" })) as { submissionId: number };
	await second.call("wait", { submissionId: next.submissionId });
	await second.call("drain");
	await second.exited;
	const lines = (await readFile(join(store, "transcript.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
	const ids = lines.filter((l) => "entry" in l).map((l) => Number(l.entry.id));
	assert.deepEqual(ids, [...new Set(ids)].sort((a, b) => a - b), "each entry once, in id order");
	assert.equal(lines.filter((l) => "conversation" in l).length, 1);
	assert.equal(ids.length >= 8, true);
});

test("fork opens a conversation in the same store at an entry; the thread's conversation is unchanged and both run", async () => {
	const { store, cwd } = await fresh();
	const program = start(store, cwd);
	const hello = await program.hello;
	const turn = async (content: string, conversationId?: number) => {
		const { submissionId } = (await program.call("submit", {
			content,
			requestId: content,
			...(conversationId === undefined ? {} : { conversationId }),
		})) as { submissionId: number };
		assert.equal(((await program.call("wait", { submissionId })) as { status: string }).status, "done");
	};
	type Page = { items: { id: number }[] };
	const ids = async (conversationId?: number) =>
		(
			(await program.call("entries", {
				limit: 1000,
				...(conversationId === undefined ? {} : { conversationId }),
			})) as Page
		).items.map((entry) => entry.id);
	await turn("one");
	const atN = (await ids()).at(-1)!;
	await turn("two");
	const sourceIds = await ids();

	const fork = (await program.call("fork", { atEntryId: atN, thinking: "low" })) as {
		conversationId: number;
		parentId: number;
		forkedAt: number;
		thinkingLevel: string;
	};
	assert.equal(fork.parentId, hello.conversationId);
	assert.equal(fork.forkedAt, atN);
	assert.equal(fork.thinkingLevel, "low");
	const again = (await program.call("fork", { atEntryId: atN })) as { conversationId: number };
	assert.notEqual(again.conversationId, fork.conversationId, "one entry forked twice gives two conversations");
	assert.deepEqual(await ids(fork.conversationId), sourceIds.filter((id) => id <= atN));

	await turn("in the fork", fork.conversationId);
	assert.deepEqual(await ids(), sourceIds, "the thread's conversation is unchanged by the fork and its turn");
	assert.equal((await ids(fork.conversationId)).length > (await ids(again.conversationId)).length, true);
	const status = (await program.call("status")) as { conversationId: number };
	assert.equal(status.conversationId, hello.conversationId);

	const { conversations } = (await program.call("conversations")) as {
		conversations: { id: number; kind: string; parentId?: number; forkedAt?: number; bound: boolean }[];
	};
	assert.deepEqual(
		conversations.map((c) => [c.id, c.kind, c.parentId ?? null, c.forkedAt ?? null, c.bound]),
		[
			[hello.conversationId, "root", null, null, true],
			[fork.conversationId, "fork", hello.conversationId, atN, false],
			[again.conversationId, "fork", hello.conversationId, atN, false],
		],
	);
	await assert.rejects(program.call("fork", { atEntryId: "x" }), /AT_ENTRY_ID_NOT_INTEGER/);
	await assert.rejects(program.call("entries", { conversationId: 99999 }), /CONVERSATION_NOT_FOUND/);
	await program.call("drain");
	assert.equal(await program.exited, 0);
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
	const { submissionId } = (await program.call("submit", { content: "check", requestId: "t1" })) as {
		submissionId: number;
	};
	const settled = (await program.call("wait", { submissionId })) as { status: string };
	assert.equal(settled.status, "done");
	assert.deepEqual(
		calls.map((call) => [call.name, call.arguments]),
		[["task_status", { taskId: "task-1" }]],
	);
	await program.call("drain");
	await program.exited;
	const transcript = await readFile(join(store, "transcript.jsonl"), "utf8");
	assert.match(transcript, /task-1 is completed/, "the tool result is recorded in the conversation");
});
