// The native work snapshot must require an explicit conversation and return a typed JSON error without opening a store.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineTask, Harness, type ConversationId, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { WorkDoc, WorkTask, type WorkItem } from "../src/work.ts";
import * as reader from "../src/workspace-read.ts";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../src/main.ts", import.meta.url));

function logicalState(dir: string): string {
	const db = new DatabaseSync(join(dir, "store.sqlite"), { readOnly: true });
	try {
		return JSON.stringify(Object.fromEntries(["durable_schema", "durable_metadata", "conversations", "entries", "tasks", "documents", "document_revisions"].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])));
	} finally { db.close(); }
}

function sidecars(dir: string) {
	return readdirSync(dir).filter((name) => name.endsWith("-wal") || name.endsWith("-shm")).sort().map((name) => ({ name, size: statSync(join(dir, name)).size }));
}

test("one snapshot retains its document and task view across a concurrent commit", async () => {
	const openSnapshot = (reader as Record<string, unknown>).withWorkReadSnapshot as ((store: string, read: (storage: SqliteStorage) => Promise<void>) => Promise<void>) | undefined;
	assert.equal(typeof openSnapshot, "function", "the reader must expose its transaction-bound storage operation");
	const dir = mkdtempSync(join(tmpdir(), "work-snapshot-race-"));
	const context = BACKGROUND_CONTEXT;
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models: createModels(), registry: createRegistry() }, context);
	try {
		const root = await harness.root(context);
		await harness.commit(async (tx) => { (await tx.doc(WorkDoc, root.id)).items = {}; }, context);
		await openSnapshot!(dir, async (storage) => {
			const before = await storage.scanDocuments({ scope: { kind: "conversation", conversationId: root.id }, at: "current" }, 50, undefined, context);
			const record = before.items.find((item) => item.kind === WorkDoc.definition.kind)!;
			assert.deepEqual((await storage.document(record.id, "current", context))!.value.items, {});
			const taskId = await harness.commit(async (tx) => {
				const task = await tx.createTask(WorkTask, { itemId: "m1" }, { ownership: { kind: "conversation" }, conversationId: root.id, background: true });
				(await tx.doc(WorkDoc, root.id)).items.m1 = { id: "m1", parent: null, title: "after", deliverable: "after", source: null, status: "open", progress: "after", evidence: [], blocker: null, taskId: task, revision: 1, wake: 0, runtimeIssue: null, runtimeOutcome: null, mutations: {}, requested: null };
				return task;
			}, context);
			assert.deepEqual((await storage.document(record.id, "current", context))!.value.items, {}, "the second document read stays before the commit");
			assert.equal(await storage.task(taskId, context), undefined, "the task created by that commit is also outside the snapshot");
		});
		assert.ok((await harness.snapshot(WorkDoc, root.id, context))!.items.m1, "the concurrent writer committed");
	} finally { await harness.close(context); rmSync(dir, { recursive: true, force: true }); }
});

test("malformed work snapshot arguments return a single JSON failure", () => {
	for (const args of [["--read-work"], ["--read-work", "/not-a-store", "--conversation", "-1"], ["--read-work", "/not-a-store", "--unknown"]]) {
		const result = spawnSync(process.execPath, ["--no-warnings", entry, ...args], { encoding: "utf8", timeout: 60_000 });
		assert.equal(result.status, 2, result.stderr);
		assert.equal(JSON.parse(result.stdout).code, "BAD_INPUT");
	}
});

test("work snapshot refuses a missing conversation as one JSON object", () => {
	const result = spawnSync(process.execPath, ["--no-warnings", entry, "--read-work", "/not-a-store"], { encoding: "utf8", timeout: 60_000 });
	assert.equal(result.status, 2, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), { code: "BAD_INPUT", message: "--conversation must be a positive integer" });
});

test("an outside-scope task owner is unverified, even when its record is absent", async () => {
	const dir = mkdtempSync(join(tmpdir(), "work-snapshot-owner-"));
	const context = BACKGROUND_CONTEXT;
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models: createModels(), registry: createRegistry() }, context);
	const root = await harness.root(context);
	const owner = await harness.commit(async (tx) => {
		const parent = await tx.createTask(WorkTask, { itemId: "parent" }, { ownership: { kind: "conversation" }, conversationId: root.id, background: true });
		const child = await tx.createTask(WorkTask, { itemId: "child" }, { ownership: { kind: "task", taskId: parent } });
		(await tx.doc(WorkDoc, root.id)).items.child = { id: "child", parent: null, title: "child", deliverable: "child", source: null, status: "open", progress: "", evidence: [], blocker: null, taskId: child, revision: 1, wake: 0, runtimeIssue: null, runtimeOutcome: null, mutations: {}, requested: null };
		return parent;
	}, context);
	await harness.close(context);
	try {
		const db = new DatabaseSync(join(dir, "store.sqlite")); db.prepare("DELETE FROM tasks WHERE id = ?").run(Number(owner)); db.close();
		const result = spawnSync(process.execPath, ["--no-warnings", entry, "--read-work", dir, "--conversation", String(root.id)], { encoding: "utf8", timeout: 60_000 });
		assert.equal(result.status, 0, result.stderr);
		const value = JSON.parse(result.stdout);
		assert.ok(value.relationships.some((edge: { kind: string; target_id: string }) => edge.kind === "task_owner" && edge.target_id === String(owner)));
		assert.ok(value.gaps.some((gap: { kind: string; detail: string }) => gap.kind === "task_owner_unverified" && gap.detail.includes(String(owner))));
		assert.ok(!value.gaps.some((gap: { kind: string }) => gap.kind === "task_owner_unavailable"));
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("owner checks read each admitted task once and never look up present or absent outside owners", async () => {
	const dir = mkdtempSync(join(tmpdir(), "work-snapshot-owner-scope-"));
	const context = BACKGROUND_CONTEXT;
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models: createModels(), registry: createRegistry() }, context);
	const root = await harness.root(context);
	const fixture = await harness.commit(async (tx) => {
		const parents = [];
		for (const label of ["OUTSIDE_PRESENT_PRIVATE_SENTINEL", "OUTSIDE_ABSENT_PRIVATE_SENTINEL", "ADMITTED_MISSING", "ADMITTED_PRESENT"]) {
			parents.push(await tx.createTask(WorkTask, { itemId: label }, { ownership: { kind: "conversation" }, conversationId: root.id, background: true }));
		}
		const children = [];
		for (const parent of parents) children.push(await tx.createTask(WorkTask, { itemId: "child" }, { ownership: { kind: "task", taskId: parent! } }));
		const doc = await tx.doc(WorkDoc, root.id);
		const item = (id: string, taskId: TaskId): WorkItem => ({ id, parent: null, title: id, deliverable: id, source: null, status: "open", progress: "", evidence: [], blocker: null, taskId, revision: 1, wake: 0, runtimeIssue: null, runtimeOutcome: null, mutations: {}, requested: null });
		for (let i = 0; i < children.length; i++) doc.items[`child-${i}`] = item(`child-${i}`, children[i]!);
		doc.items["admitted-missing"] = item("admitted-missing", parents[2]!);
		doc.items["admitted-present"] = item("admitted-present", parents[3]!);
		doc.items["same-task"] = item("same-task", children[0]!);
		return { parents, children };
	}, context);
	await harness.close(context);
	try {
		const db = new DatabaseSync(join(dir, "store.sqlite"));
		for (const id of [fixture.parents[1]!, fixture.parents[2]!]) db.prepare("DELETE FROM tasks WHERE id = ?").run(Number(id));
		db.close();
		const calls: number[] = [];
		const original = SqliteStorage.prototype.task;
		SqliteStorage.prototype.task = async function(id, ctx) { calls.push(Number(id)); return original.call(this, id, ctx); };
		let value: Awaited<ReturnType<typeof reader.readWorkSnapshot>>;
		try { value = await reader.readWorkSnapshot(dir, Number(root.id)); }
		finally { SqliteStorage.prototype.task = original; }
		const admitted = [...fixture.children, fixture.parents[2]!, fixture.parents[3]!].map(Number).sort((a, b) => a - b);
		assert.deepEqual([...calls].sort((a, b) => a - b), admitted, "each distinct admitted task is read once; neither unrelated owner is looked up");
		for (const i of [0, 1]) assert.ok(value.gaps.some((gap) => gap.kind === "task_owner_unverified" && gap.subject_id === `child-${i}` && gap.detail.includes(String(fixture.parents[i]))));
		assert.ok(value.gaps.some((gap) => gap.kind === "task_owner_unavailable" && gap.subject_id === "child-2" && gap.detail.includes(String(fixture.parents[2]))));
		assert.ok(value.gaps.some((gap) => gap.kind === "task_record_unavailable" && gap.subject_id === "admitted-missing"));
		assert.ok(!value.gaps.some((gap) => gap.subject_id === "child-3" && gap.kind.startsWith("task_owner_")), "the admitted present owner is verified");
		assert.ok(!JSON.stringify(value).includes("PRIVATE_SENTINEL"), "unrelated owner input is never exposed");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("missing stores and conversations give one typed failure without fallback", async () => {
	const dir = mkdtempSync(join(tmpdir(), "work-snapshot-errors-"));
	const context = BACKGROUND_CONTEXT;
	const run = (store: string, id: string) => spawnSync(process.execPath, ["--no-warnings", entry, "--read-work", store, "--conversation", id], { encoding: "utf8", timeout: 60_000 });
	try {
		let result = run(join(dir, "absent"), "1");
		assert.equal(result.status, 1);
		assert.equal(JSON.parse(result.stdout).code, "STORE_NOT_FOUND");
		const invalid = join(dir, "invalid.sqlite");
		writeFileSync(invalid, "not a SQLite database");
		result = run(invalid, "1");
		assert.equal(result.status, 1);
		assert.equal(JSON.parse(result.stdout).code, "STORE_UNREADABLE");
		const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models: createModels(), registry: createRegistry() }, context);
		await harness.root(context);
		await harness.close(context);
		result = run(dir, "999999");
		assert.equal(result.status, 1);
		assert.equal(JSON.parse(result.stdout).code, "CONVERSATION_NOT_FOUND");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an inaccessible store is unreadable rather than missing", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "work-snapshot-denied-"));
	const locked = join(dir, "locked");
	mkdirSync(locked); writeFileSync(join(locked, "store.sqlite"), "fixture"); chmodSync(locked, 0);
	try {
		try { accessSync(join(locked, "store.sqlite")); t.skip("this user can traverse the restricted directory"); return; }
		catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "EACCES"); }
		const result = spawnSync(process.execPath, ["--no-warnings", entry, "--read-work", locked, "--conversation", "1"], { encoding: "utf8", timeout: 60_000 });
		assert.equal(result.status, 1);
		assert.equal(JSON.parse(result.stdout).code, "STORE_UNREADABLE");
	} finally { chmodSync(locked, 0o700); rmSync(dir, { recursive: true, force: true }); }
});

test("a linked task of the wrong kind is not exported as work execution", async () => {
	const dir = mkdtempSync(join(tmpdir(), "work-snapshot-wrong-task-"));
	const context = BACKGROUND_CONTEXT;
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models: createModels(), registry: createRegistry() }, context);
	const otherTask = defineTask<{ secret: string }, { phase: "hold" }, null>({ name: "test.other", version: 1, initial: () => ({ phase: "hold" }), phases: { hold: async () => {} }, abort: async () => {} });
	try {
		const root = await harness.root(context);
		await harness.commit(async (tx) => {
			const owner = await tx.createTask(WorkTask, { itemId: "other-owner" }, { ownership: { kind: "conversation" }, conversationId: root.id, background: true });
			const taskId = await tx.createTask(otherTask, { secret: "UNRELATED_SENTINEL" }, { ownership: { kind: "task", taskId: owner } });
			(await tx.doc(WorkDoc, root.id)).items.x = { id: "x", parent: null, title: "x", deliverable: "x", source: null, status: "open", progress: "", evidence: [], blocker: null, taskId, revision: 1, wake: 0, runtimeIssue: null, runtimeOutcome: null, mutations: {}, requested: null };
		}, context);
		const value = await reader.readWorkSnapshot(dir, Number(root.id));
		assert.equal(value.items[0]!.task, null);
		assert.ok(value.gaps.some((gap) => gap.kind === "task_kind_unsupported" && gap.subject_id === "x"));
		assert.ok(value.relationships.some((edge) => edge.kind === "task_owner"), "a wrong-kind task's recorded structural edge remains visible");
		assert.ok(value.gaps.some((gap) => gap.kind === "task_owner_unverified" && gap.subject_id === "x"));
		assert.ok(!JSON.stringify(value).includes("UNRELATED_SENTINEL"));
	} finally { await harness.close(context); rmSync(dir, { recursive: true, force: true }); }
});

test("malformed work fields are refused rather than projected or echoed", async () => {
	const dir = mkdtempSync(join(tmpdir(), "work-snapshot-incomplete-"));
	const context = BACKGROUND_CONTEXT;
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models: createModels(), registry: createRegistry() }, context);
	try {
		const root = await harness.root(context);
		const taskId = await harness.commit((tx) => tx.createTask(WorkTask, { itemId: "m1" }, { ownership: { kind: "conversation" }, conversationId: root.id, background: true }), context);
		const item: WorkItem = { id: "m1", parent: null, title: "native work", deliverable: "result", source: null, status: "open", progress: "", evidence: [], blocker: null, taskId, revision: 1, wake: 0, runtimeIssue: null, runtimeOutcome: null, mutations: {}, requested: null };
		const injected = { unknown: "EXTRA_FIELD_SENTINEL" };
		const malformed = [
			["items", null],
			["title", { m1: { ...item, title: injected } }],
			["progress", { m1: { ...item, progress: injected } }],
			["identity", { m1: { ...item, id: injected } }],
			["task identity", { m1: { ...item, taskId: injected } }],
			["source", { m1: { ...item, source: { entryId: 1, conversationId: Number(root.id), quote: injected } } }],
			["evidence", { m1: { ...item, evidence: [{ kind: "entry", ref: "1", note: injected, check: "entry-visible" }] } }],
			["blocker", { m1: { ...item, blocker: { who: injected, owes: "result", to: "Ryan", blockedBy: "fixture" } } }],
			["revision", { m1: { ...item, revision: injected } }],
			["mutation", { m1: { ...item, mutations: { x: { taskId, settlement: null, outcome: injected } } } }],
			["settlement", { m1: { ...item, requested: { status: "met", progress: injected, evidence: [], mutation: "x" } } }],
			["origin", { m1: { ...item, origin: { from: "agent", submissionId: 1, threadId: injected, adoptedBy: null, reminded: false } } }],
			["delegation", { m1: { ...item, delegation: { taskId: "child", link: injected } } }],
		] as const;
		for (const [field, value] of malformed) {
			await harness.commit(async (tx) => { (await tx.doc(WorkDoc, root.id)).items = value as never; }, context);
			await assert.rejects(reader.readWorkSnapshot(dir, Number(root.id)), (error: unknown) => {
				assert.ok(error instanceof reader.WorkReadError, field);
				assert.equal(error.code, "READ_INCOMPLETE", field);
				assert.ok(!error.message.includes("EXTRA_FIELD"), field);
				return true;
			}, field);
		}
		await harness.commit(async (tx) => { (await tx.doc(WorkDoc, root.id)).items = { m1: { ...item, title: injected } } as never; }, context);
		const result = spawnSync(process.execPath, ["--no-warnings", entry, "--read-work", dir, "--conversation", String(root.id)], { encoding: "utf8", timeout: 60_000 });
		assert.equal(result.status, 1, result.stderr);
		assert.equal(JSON.parse(result.stdout).code, "READ_INCOMPLETE");
		assert.ok(!`${result.stdout}${result.stderr}`.includes("EXTRA_FIELD"));
	} finally { await harness.close(context); rmSync(dir, { recursive: true, force: true }); }
});

test("work task outcomes exclude unknown fields and reject malformed typed values", async () => {
	const dir = mkdtempSync(join(tmpdir(), "work-snapshot-outcome-"));
	const context = BACKGROUND_CONTEXT;
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models: createModels(), registry: createRegistry() }, context);
	const root = await harness.root(context);
	const taskId = await harness.commit(async (tx) => {
		const id = await tx.createTask(WorkTask, { itemId: "m1" }, { ownership: { kind: "conversation" }, conversationId: root.id, background: true });
		(await tx.doc(WorkDoc, root.id)).items.m1 = { id: "m1", parent: null, title: "native work", deliverable: "result", source: null, status: "open", progress: "", evidence: [], blocker: null, taskId: id, revision: 1, wake: 0, runtimeIssue: null, runtimeOutcome: null, mutations: {}, requested: null };
		return id;
	}, context);
	await harness.close(context);
	try {
		const db = new DatabaseSync(join(dir, "store.sqlite"));
		const record = JSON.parse((db.prepare("SELECT json(record) AS record FROM tasks WHERE id = ?").get(Number(taskId)) as { record: string }).record);
		db.close();
		const setOutcome = (outcome: unknown) => {
			const db = new DatabaseSync(join(dir, "store.sqlite"));
			try { db.prepare("UPDATE tasks SET record = ? WHERE id = ?").run(JSON.stringify({ ...record, state: { status: "terminal", outcome } }), Number(taskId)); }
			finally { db.close(); }
		};
		const extra = { unknown: "OUTCOME_EXTRA_SENTINEL" };
		setOutcome({ status: "completed", result: null, extra });
		let value = await reader.readWorkSnapshot(dir, Number(root.id));
		assert.deepEqual(value.items[0]!.task!.outcome, { status: "completed", result: null });
		assert.equal(value.items[0]!.status, "open", "execution completion does not settle the deliverable");
		setOutcome({ status: "faulted", error: { message: "recorded failure", detail: { why: "supported diagnostic" }, extra }, extra });
		value = await reader.readWorkSnapshot(dir, Number(root.id));
		assert.deepEqual(value.items[0]!.task!.outcome, { status: "faulted", error: { message: "recorded failure", detail: { why: "supported diagnostic" } } });
		for (const outcome of [{ status: extra, result: null }, { status: "failed", error: { message: extra } }]) {
			setOutcome(outcome);
			await assert.rejects(reader.readWorkSnapshot(dir, Number(root.id)), (error: unknown) => error instanceof reader.WorkReadError && error.code === "READ_INCOMPLETE" && !error.message.includes("OUTCOME_EXTRA"));
		}
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("corrupt stored JSON returns a safe error without source fragments", async () => {
	const dir = mkdtempSync(join(tmpdir(), "work-snapshot-corrupt-json-"));
	const context = BACKGROUND_CONTEXT;
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models: createModels(), registry: createRegistry() }, context);
	const root = await harness.root(context);
	await harness.commit(async (tx) => { await tx.doc(WorkDoc, root.id); }, context);
	await harness.close(context);
	try {
		const db = new DatabaseSync(join(dir, "store.sqlite"));
		// Deliberate corruption of this new disposable fixture only; normal native writes enforce valid JSON.
		db.exec("PRAGMA ignore_check_constraints = ON");
		const changed = db.prepare("UPDATE document_revisions SET content = ? WHERE document_id IN (SELECT id FROM documents WHERE kind = 'throughline.work')").run("CORRUPT_PAYLOAD_SENTINEL_DO_NOT_ECHO");
		assert.ok(Number(changed.changes) > 0);
		db.close();
		const result = spawnSync(process.execPath, ["--no-warnings", entry, "--read-work", dir, "--conversation", String(root.id)], { encoding: "utf8", timeout: 60_000 });
		assert.equal(result.status, 1, result.stderr);
		assert.equal(JSON.parse(result.stdout).code, "READ_INCOMPLETE");
		assert.ok(!`${result.stdout}${result.stderr}`.includes("CORRUPT"), "no fragment of persisted contents belongs in an operational error");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a schema-2 store is read without migrating its indexed strings", async () => {
	const dir = mkdtempSync(join(tmpdir(), "work-snapshot-v2-"));
	const context = BACKGROUND_CONTEXT;
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models: createModels(), registry: createRegistry() }, context);
	const root = await harness.root(context);
	await harness.commit(async (tx) => { await tx.doc(WorkDoc, root.id); }, context);
	await harness.close(context);
	try {
		const db = new DatabaseSync(join(dir, "store.sqlite"));
		db.exec("BEGIN; UPDATE tasks SET kind = json_quote(kind); UPDATE submissions SET request_id = json_quote(request_id) WHERE request_id IS NOT NULL; UPDATE documents SET kind = json_quote(kind), key_value = json_quote(key_value); UPDATE durable_schema SET version = 2 WHERE singleton = 1; COMMIT;");
		db.close();
		const before = logicalState(dir);
		const value = await reader.readWorkSnapshot(dir, Number(root.id));
		assert.equal(value.identity.source_schema_version, 2);
		assert.equal(value.work_doc, "empty");
		assert.equal(logicalState(dir), before, "the read does not migrate schema 2");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("unknown store and work document schemas are refused without migration", async () => {
	const dir = mkdtempSync(join(tmpdir(), "work-snapshot-schema-"));
	const context = BACKGROUND_CONTEXT;
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models: createModels(), registry: createRegistry() }, context);
	const root = await harness.root(context);
	await harness.commit(async (tx) => { await tx.doc(WorkDoc, root.id); }, context);
	await harness.close(context);
	try {
		const db = new DatabaseSync(join(dir, "store.sqlite"));
		db.exec("UPDATE document_revisions SET version = 999 WHERE document_id IN (SELECT id FROM documents WHERE kind = 'throughline.work')");
		db.close();
		const run = () => spawnSync(process.execPath, ["--no-warnings", entry, "--read-work", dir, "--conversation", String(root.id)], { encoding: "utf8", timeout: 60_000 });
		let result = run();
		assert.equal(result.status, 1, result.stderr);
		assert.equal(JSON.parse(result.stdout).code, "SCHEMA_UNSUPPORTED");
		const db2 = new DatabaseSync(join(dir, "store.sqlite"));
		db2.exec("UPDATE durable_schema SET version = 999 WHERE singleton = 1");
		db2.close();
		result = run();
		assert.equal(result.status, 1, result.stderr);
		assert.equal(JSON.parse(result.stdout).code, "SCHEMA_UNSUPPORTED");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("work snapshot reads only the named conversation and preserves settled items and recorded task ownership", async () => {
	const dir = mkdtempSync(join(tmpdir(), "work-snapshot-test-"));
	const context = BACKGROUND_CONTEXT;
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models: createModels(), registry: createRegistry() }, context);
	try {
		const root = await harness.root(context);
		const other = await harness.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), context);
		const empty = await harness.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), context);
		const missing = await harness.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), context);
		async function seed(conversationId: ConversationId, title: string, status: WorkItem["status"]) {
			return harness.commit(async (tx) => {
				const taskId = await tx.createTask(WorkTask, { itemId: "m1" }, { ownership: { kind: "conversation" }, conversationId, background: true });
				const doc = await tx.doc(WorkDoc, conversationId);
				doc.items.m1 = { id: "m1", parent: null, title, deliverable: "actual result", source: null, status, progress: "saved", evidence: [{ kind: "url", ref: "https://example.invalid", note: "kept", check: "reference-only" }], blocker: null, taskId, revision: 7, wake: 0, runtimeIssue: null, runtimeOutcome: null, mutations: {}, requested: null };
				return Number(taskId);
			}, context);
		}
		const rootTask = await seed(root.id, "root-only", "met");
		await harness.commit(async (tx) => { (await tx.doc(WorkDoc, root.id)).items.m1!.progress = "x".repeat(150_000); }, context);
		await harness.commit(async (tx) => {
			(await tx.doc(WorkDoc, root.id)).items.orphan = { id: "orphan", parent: "not-recorded", title: "Missing task", deliverable: "unresolved", source: null, status: "open", progress: "", evidence: [], blocker: null, taskId: 999999 as TaskId, revision: 1, wake: 0, runtimeIssue: null, runtimeOutcome: null, mutations: {}, requested: null, unexpected: "do-not-export" } as WorkItem;
		}, context);
		await seed(other.id, "other-only", "cancelled");
		await harness.commit(async (tx) => {
			const doc = await tx.doc(WorkDoc, other.id);
			doc.items.blocked = { ...doc.items.m1!, id: "blocked", title: "blocked work", status: "blocked", blocker: { who: "A", owes: "B", to: "C", blockedBy: "D" } };
		}, context);
		const forkAt = await harness.commit((tx) => tx.appendEntry(root.id, { kind: "test.fork" }), context);
		const fork = await root.fork(forkAt.id, { ownership: { kind: "ownerless" } }, context);
		await harness.commit(async (tx) => { (await tx.doc(WorkDoc, fork.id)).items.m1!.title = "fork-only"; }, context);
		await harness.commit(async (tx) => { await tx.doc(WorkDoc, empty.id); }, context);
		const read = (id: number) => {
			const result = spawnSync(process.execPath, ["--no-warnings", entry, "--read-work", dir, "--conversation", String(id)], { encoding: "utf8", timeout: 60_000 });
			assert.equal(result.status, 0, result.stderr || result.stdout);
			return JSON.parse(result.stdout);
		};
		const beforeRead = logicalState(dir);
		const beforeSidecars = sidecars(dir);
		const contradictory = spawnSync(process.execPath, ["--no-warnings", entry, "--read-work", `${join(dir, "store.sqlite")}#${other.id}`, "--conversation", String(root.id)], { encoding: "utf8", timeout: 60_000 });
		assert.equal(contradictory.status, 2, "conflicting explicit addresses must not silently select a branch");
		assert.equal(JSON.parse(contradictory.stdout).code, "BAD_INPUT");
		const first = read(Number(root.id));
		assert.equal(first.identity.conversation_id, Number(root.id));
		assert.equal(first.identity.consistency, "sqlite-read-transaction");
		assert.equal(first.work_doc, "present");
		assert.equal(first.items.length, 2);
		assert.equal(first.items[1].task, null);
		assert.equal(first.items[1].unexpected, undefined, "unrecognized document fields are not exported");
		assert.ok(first.gaps.some((gap: { kind: string; subject_id: string; detail: string }) => gap.kind === "task_record_unavailable" && gap.subject_id === "orphan" && gap.detail.includes("999999")));
		assert.ok(first.gaps.some((gap: { kind: string; subject_id: string }) => gap.kind === "work_parent_unavailable" && gap.subject_id === "orphan"));
		assert.equal(first.items[0].title, "root-only");
		assert.equal(first.items[0].status, "met");
		assert.equal(first.items[0].revision, 7);
		assert.equal(first.items[0].progress.length, 150_000, "the JSON output is not text-truncated");
		assert.equal(first.items[0].task.id, rootTask);
		assert.equal(first.items[0].task.conversationId, Number(root.id));
		assert.equal(first.items[0].evidence[0].check, "reference-only");
		assert.equal(read(Number(other.id)).items[0].title, "other-only");
		assert.equal(read(Number(other.id)).items[0].status, "cancelled");
		assert.equal(read(Number(other.id)).items[1].status, "blocked");
		assert.equal(read(Number(other.id)).items[1].blocker.blockedBy, "D");
		const forkRead = read(Number(fork.id));
		assert.equal(forkRead.items[0].title, "fork-only");
		assert.equal(forkRead.items[0].task.conversationId, Number(root.id), "an inherited task is not relabelled as belonging to the fork");
		assert.equal(read(Number(root.id)).items[0].title, "root-only");
		assert.equal(read(Number(empty.id)).work_doc, "empty");
		assert.equal(read(Number(missing.id)).work_doc, "missing");
		assert.equal((await harness.snapshot(WorkDoc, root.id, context))!.items.m1!.revision, 7, "the read never reconciles the source");
		assert.equal(logicalState(dir), beforeRead, "the reader changes no authoritative table rows");
		console.log(`sidecars while disposable owner is open: before=${JSON.stringify(beforeSidecars)} after=${JSON.stringify(sidecars(dir))}`);
	} finally {
		await harness.close(context);
		rmSync(dir, { recursive: true, force: true });
	}
});
