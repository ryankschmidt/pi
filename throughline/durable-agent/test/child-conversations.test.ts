import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startProgram } from "../src/client.ts";
import { METHODS, type Method } from "../src/protocol.ts";

// First slice of Durable-Child-Conversations-Design: a delegated task becomes a child conversation owned by a task in
// the parent's store (ConversationRecord.owner), not a separate pi-cp_..._delegate-task_... store. The program must
// answer `delegate` (create the owning task and its child conversation in one commit) and `children` (list the
// conversations owned by this conversation's tasks, with status) before ThroughLine can nest them under the lead.
const required: readonly string[] = ["delegate", "children"];

test("the program protocol carries delegate and children for child conversations in the parent's store", () => {
	const missing = required.filter((name) => !METHODS.includes(name as Method));
	assert.deepEqual(missing, [], `methods missing from the Durable agent protocol: ${missing.join(", ")}`);
});

const fixture = fileURLToPath(new URL("./fixtures/faux-delegate-program.ts", import.meta.url));
const roots: string[] = [];
after(async () => {
	for (const root of roots) await rm(root, { recursive: true, force: true });
});

type Page = { items: { id: number; kind: string }[]; next?: unknown };
type Row = { conversationId: number; taskId: number; title: string; status: string; check: { verdict: string } | null };

test("delegate makes one child conversation owned by its task in the lead's store; children lists it with the JEV check", async () => {
	const root = await mkdtemp(join(tmpdir(), "durable-agent-children-"));
	roots.push(root);
	const store = join(root, "store");
	const program = startProgram(process.execPath, [fixture, store, root]);
	await program.hello;
	const ids = async (params: Record<string, unknown>) =>
		((await program.call("entries", { limit: 100, ...params })) as Page).items;
	const ask = async (content: string, requestId: string) => {
		const { submissionId } = (await program.call("submit", { content, requestId })) as { submissionId: number };
		await program.call("wait", { submissionId });
	};

	await ask("first", "lead-1");
	const leadBefore = await ids({});
	const delegation = (await program.call("delegate", { requestId: "d1", title: "Write notes", task: "write notes" })) as {
		taskId: number;
		conversationId: number;
		replayed: boolean;
	};
	assert.equal(delegation.replayed, false);
	let rows: Row[] = [];
	for (let i = 0; i < 200; i++) {
		rows = (await program.call("children", {})) as Row[];
		if (rows[0]?.status === "completed") break;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	assert.equal(rows.length, 1);
	assert.equal(rows[0]?.conversationId, delegation.conversationId);
	assert.equal(rows[0]?.taskId, delegation.taskId, "the child's owner is the delegate task");
	assert.equal(rows[0]?.status, "completed");
	assert.equal(rows[0]?.check?.verdict, "answered", "the JEV check's verdict is on the children row");

	const replay = (await program.call("delegate", { requestId: "d1", title: "Write notes", task: "write notes" })) as typeof delegation;
	assert.deepEqual(
		{ taskId: replay.taskId, conversationId: replay.conversationId, replayed: replay.replayed },
		{ taskId: delegation.taskId, conversationId: delegation.conversationId, replayed: true },
		"a replayed delegate returns the same child",
	);

	const child = await ids({ conversationId: delegation.conversationId });
	assert.ok(child.some((entry) => entry.kind === "pi.delegate.check"), "the check is an entry in the child conversation");
	await ask("second", "lead-2");
	const leadAfter = (await ids({})).filter((entry) => !leadBefore.some((before) => before.id === entry.id));

	// Entry ids come from one store-wide sequence: lead entries before the delegation, then the child's, then the lead's.
	const max = (list: { id: number }[]) => Math.max(...list.map((entry) => entry.id));
	const min = (list: { id: number }[]) => Math.min(...list.map((entry) => entry.id));
	assert.ok(max(leadBefore) < min(child), `lead ${max(leadBefore)} < child ${min(child)}`);
	assert.ok(max(child) < min(leadAfter), `child ${max(child)} < lead ${min(leadAfter)}`);

	await program.call("drain");
	assert.equal(await program.exited, 0);
	const sqlite = (await readdir(store)).filter((name) => name.endsWith(".sqlite"));
	assert.deepEqual(sqlite, ["store.sqlite"], "one store holds the lead and the child");
});
