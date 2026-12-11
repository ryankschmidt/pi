// Native work across the actual owner program's startup, fork, read socket, telemetry and between-turn shutdown.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTask, Harness, type EntryRecord, type HarnessOptions, type JsonObject } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ENGINE, lineSplitter, PROTOCOL_VERSION, type ProgramMessage } from "../src/protocol.ts";
import { runProgram } from "../src/program.ts";
import { AgentResources, createAgentRegistry, SettingsManager } from "../src/setup.ts";
import { createWorkExtension, WorkDoc, WorkTask } from "../src/work.ts";
import { createSpanLog, spanLogPath } from "../src/span-log.ts";

const context = BACKGROUND_CONTEXT;
const words = "Keep this deliverable and its verification step as native conversation-owned work.";
class TestResources extends AgentResources {
	override folder() { return { contextFiles: [], skills: [] }; }
	override append() { return undefined; }
}

async function program(telemetryFactory?: (folder: string) => NonNullable<HarnessOptions["telemetry"]>) {
	const folder = mkdtempSync(join(tmpdir(), "work-p-"));
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createAgentRegistry(new TestResources(SettingsManager.inMemory({}), folder), folder, "work-program-test");
	const input = new PassThrough(), output = new PassThrough();
	const stop = new AbortController(), move = new AbortController();
	let ready!: (id: number) => void;
	const hello = new Promise<number>((resolve) => { ready = resolve; });
	const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	const feed = lineSplitter((line) => {
		const message = JSON.parse(line) as ProgramMessage;
		if (message.kind === "hello") { assert.ok(message.rootConversationId !== undefined); ready(message.rootConversationId); return; }
		if (message.kind === "result") { pending.get(message.id)?.resolve(message.value); pending.delete(message.id); }
		if (message.kind === "error" && message.id !== undefined) { pending.get(message.id)?.reject(new Error(message.message)); pending.delete(message.id); }
	});
	output.setEncoding("utf8");
	output.on("data", (text: string) => feed(text));
	const logs: string[] = [];
	const finished = runProgram({ storeDir: folder, agentId: "work-program-test", initialAgent: { model: { provider: "faux", modelId: "faux-1" } }, harness: { models, registry, ...(telemetryFactory === undefined ? {} : { telemetry: telemetryFactory(folder) }) }, input, output, stop: stop.signal, closeBetweenTurns: move.signal, log: (line) => logs.push(line) });
	let root: number;
	try {
		root = await Promise.race([hello, finished.then((code) => { throw new Error(`Owner stopped before hello (${code}): ${logs.join("\n")}`); })]);
	} catch (error) { stop.abort(); await finished; input.destroy(); output.destroy(); rmSync(folder, { recursive: true, force: true }); throw error; }
	input.write(JSON.stringify({ kind: "hello", protocol: PROTOCOL_VERSION, engine: ENGINE }) + "\n");
	let serial = 0;
	async function call<T>(method: string, params: JsonObject = {}): Promise<T> {
		const id = String(++serial);
		return new Promise<T>((resolve, reject) => {
			pending.set(id, { resolve: (value) => resolve(value as T), reject });
			input.write(JSON.stringify({ kind: "call", id, method, params }) + "\n");
		});
	}
	async function say(conversationId: number, content: string) {
		const submitted = await call<{ submissionId: number; entry: number }>("submit", { conversationId, content });
		await call("wait", { submissionId: submitted.submissionId });
		return submitted;
	}
	async function toolAttempt(conversationId: number, name: string, args: JsonObject) {
		faux.setResponses([fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" }), fauxAssistantMessage("Recorded.")]);
		const turn = await say(conversationId, `Use ${name}.`);
		const entries = (await call<{ items: EntryRecord[] }>("entries", { conversationId, order: "ascending", limit: 1000 })).items;
		const result = entries.filter((entry) => entry.kind === "pi.tool-result").at(-1)?.model?.[0];
		assert.ok(result?.role === "toolResult");
		const text = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
		return { turn, text, isError: result.isError === true };
	}
	async function tool(conversationId: number, name: string, args: JsonObject) {
		const result = await toolAttempt(conversationId, name, args);
		assert.ok(!result.isError, result.text);
		return result;
	}
	async function owe() {
		faux.setResponses([fauxAssistantMessage("The original request is retained.")]);
		const source = await say(root, words);
		const created = await tool(root, "work_create", { title: "Native work", deliverable: "Source-bound work survives a context boundary.", source: { entryId: source.entry, quote: words }, steps: [{ title: "Verification", deliverable: "A real consumer verifies the outcome." }] });
		return { ...JSON.parse(created.text) as { id: string; stepIds: string[] }, turn: created.turn };
	}
	return { folder, root, call, tool, toolAttempt, owe, logs, move, finished, models, registry, faux, async close() { stop.abort(); await finished; input.destroy(); output.destroy(); }, remove() { rmSync(folder, { recursive: true, force: true }); } };
}

test("startup commits the work document before any agent asks to use a work tool", async () => {
	const p = await program();
	try {
		await p.close();
		const harness = await Harness.open(await openNodeSqliteStorage(join(p.folder, "store.sqlite")), { models: p.models, registry: p.registry }, context);
		try {
			const root = await harness.root(context);
			assert.deepEqual(await harness.snapshot(WorkDoc, root.id, context), { items: {} });
		} finally { await harness.close(context); }
	} finally { await p.close(); p.remove(); }
});

test("a real host fork rebinds as-of open work to fresh tasks without changing its source branch", async () => {
	const p = await program();
	try {
		const created = await p.owe();
		await p.tool(p.root, "work_update", { id: created.id, revision: 1, status: "open", progress: "This later parent progress must not cross the fork." });
		const fork = await p.call<{ conversationId: number }>("fork", { conversationId: p.root, after: created.turn.submissionId, thread: "separate-work-thread" });
		const parent = JSON.parse((await p.tool(p.root, "work_view", {})).text) as { items: { id: string; task: { id: number }; progress: string }[] };
		const child = JSON.parse((await p.tool(fork.conversationId, "work_view", {})).text) as { items: { id: string; task: { id: number }; progress: string }[] };
		assert.equal(child.items.length, 2);
		assert.equal(child.items[0]!.progress, "");
		assert.notEqual(child.items[0]!.task.id, parent.items[0]!.task.id, "forked work must not refer to the parent's live task");
		assert.notEqual(child.items[1]!.task.id, parent.items[1]!.task.id);
		assert.match(parent.items[0]!.progress, /later parent/);
	} finally { await p.close(); p.remove(); }
});

test("the default owner observes work documents and graph changes through its existing telemetry sink", async () => {
	const p = await program();
	try {
		const created = await p.owe();
		await p.tool(p.root, "work_update", { id: created.id, revision: 1, status: "open", progress: "Real document change." });
		p.registry.install({ ...createWorkExtension(), tasks: [] });
		await p.tool(p.root, "work_view", {});
		p.registry.install(createWorkExtension());
		const view = JSON.parse((await p.tool(p.root, "work_view", {})).text) as { items: { id: string; parent: string | null; task: { id: number } }[] };
		const rootTask = view.items.find((item) => item.parent === null)!.task.id;
		const stepTask = view.items.find((item) => item.parent !== null)!.task.id;
		const records = readFileSync(spanLogPath(p.folder), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { span?: string; metric?: string; attributes?: Record<string, string | number | boolean> });
		assert.ok(records.some((row) => row.span === "pi.durable.phase" && row.attributes?.["task.name"] === "throughline.work"), "the existing sink must carry native work phases");
		assert.ok(records.some((row) => row.metric === "throughline.work.graph.changed"), "graph observation must run without a reader attaching");
		assert.ok(records.some((row) => row.metric === "throughline.work.document.changed" && row.attributes?.["conversation.id"] === p.root), "document observation must run without a reader attaching");
		assert.ok(records.some((row) => row.metric === "throughline.work.graph.changed" && row.attributes?.["task.id"] === stepTask && row.attributes?.["task.owner"] === rootTask && row.attributes?.["task.background"] === false), "telemetry must carry the native ownership edge, not just a node count");
		assert.ok(records.some((row) => row.metric === "throughline.work.item.changed" && row.attributes?.["work.item.id"] === created.id && row.attributes?.["task.id"] === rootTask && row.attributes?.["work.status"] === "open"), "deliverable records must join to their native tasks");
		assert.ok(records.some((row) => row.metric === "throughline.work.graph.changed" && row.attributes?.["task.blocked"] === "missing_task"), "registry blocking must be observed even without a task commit");
		const reconstructed = new Map<number, Record<string, string | number | boolean>>();
		for (const row of records) {
			if (row.metric !== "throughline.work.graph.changed" || row.attributes === undefined) continue;
			const event = row.attributes;
			if (event.change === "reset") reconstructed.clear();
			else if (event.change === "remove") reconstructed.delete(Number(event["task.id"]));
			else if (event.change === "upsert") reconstructed.set(Number(event["task.id"]), event);
		}
		assert.equal([...reconstructed.values()].filter((row) => row["task.kind"] === "throughline.work").length, 2, "the recorded metadata must reconstruct the actual live work graph");
		assert.equal(reconstructed.get(stepTask)?.["task.owner"], rootTask);
		assert.equal(reconstructed.get(stepTask)?.["task.blocked"], "none");
		assert.ok(!readFileSync(spanLogPath(p.folder), "utf8").includes(words), "source text stays out of telemetry");
	} finally { await p.close(); p.remove(); }
});

test("native faults appear in work telemetry as faulted, never as an undifferentiated disappearing node", async () => {
	const p = await program();
	try {
		const created = await p.owe();
		const step = created.stepIds[0]!;
		const faulting = defineTask({ ...WorkTask.definition, phases: { hold: (task, runtime, ctx) => { if (task.input.itemId === step) throw new Error("controlled-work-telemetry-fault"); return WorkTask.definition.phases.hold(task, runtime, ctx); } } });
		p.registry.install({ ...createWorkExtension(), tasks: [faulting] });
		const result = await p.toolAttempt(p.root, "work_update", { id: step, revision: 1, status: "met", progress: "Requested completion.", evidence: [{ kind: "url", ref: "https://example.com/retained-reference" }] });
		assert.equal(result.isError, true);
		const records = readFileSync(spanLogPath(p.folder), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { metric?: string; attributes?: Record<string, string | number> });
		assert.ok(records.some((row) => row.metric === "throughline.work.task.ended" && row.attributes?.["task.outcome"] === "faulted"));
		assert.ok(records.some((row) => row.metric === "throughline.work.item.changed" && row.attributes?.["work.item.id"] === step && row.attributes?.["work.status"] === "open" && row.attributes?.["work.runtime_outcome"] === "faulted"));
	} finally { await p.close(); p.remove(); }
});

test("a failing work telemetry consumer cannot detach observation or prevent the idle owner from closing", async () => {
	const p = await program((folder) => {
		const sink = createSpanLog(folder);
		return { ...sink, metrics: { ...sink.metrics!, counter(name) { const counter = sink.metrics!.counter(name); return name.startsWith("throughline.work.") ? { add() { throw new Error("private sink failure detail"); } } : counter; } } };
	});
	try {
		await p.owe();
		const status = await p.call<{ work: { graphObserved: boolean; observedConversations: number; telemetryErrors: number } }>("status");
		assert.equal(status.work.graphObserved, true);
		assert.equal(status.work.observedConversations, 1);
		assert.ok(status.work.telemetryErrors > 0);
		assert.ok(!p.logs.join("\n").includes("private sink failure detail"));
		p.move.abort();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try { assert.equal(await Promise.race([p.finished, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Telemetry failure held the owner open")), 2000); })]), 0); }
		finally { if (timer !== undefined) clearTimeout(timer); }
	} finally { await p.close(); p.remove(); }
});

test("a background work tree lets the actual owner close between turns", async () => {
	const p = await program();
	try {
		await p.owe();
		p.move.abort();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const exit = await Promise.race([p.finished, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Background work descendants kept the idle owner from moving to a new build")), 2000); })]);
			assert.equal(exit, 0);
		} finally { if (timer !== undefined) clearTimeout(timer); }
	} finally { await p.close(); p.remove(); }
});

// What is sent from the shared workspace page is owed on arrival, and recorded as from the page: the first case below is
// also exactly what an agent's own send from a shell looks like to this program, so it is never recorded as Ryan's.
test("what is sent from the shared workspace page is recorded on arrival as from the page, never as Ryan's, through either install; a thread-less send without the page's first line is not recorded", async () => {
	const p = await program();
	try {
		const page = "From the shared workspace page, Dec 8, 2026, 4:30 PM PST. A reply about the step “Ship it”.";
		const cases = [
			{ sender: { by: "user", source: "mcp", threadId: null, scheduledTaskId: null, messageId: "page-1" }, content: `${page}\n\nApproved, go ahead.`, owed: "Approved, go ahead." },
			{ sender: { by: "agent", source: "mcp", threadId: null, scheduledTaskId: null, messageId: null }, content: `[T3 Code: this message came through T3 Code's tools, not typed by the user.]\n\n${page}\n\nNot yet: answer the audit first.`, owed: "Not yet: answer the audit first." },
			{ sender: { by: "user", source: "mcp", threadId: null, scheduledTaskId: null, messageId: "restart-1" }, content: "ThroughLine restarts in 120 seconds to install 0.1.4.", owed: null },
		];
		for (const c of cases) {
			p.faux.setResponses([fauxAssistantMessage("Seen.")]);
			const submitted = await p.call<{ submissionId: number; entry: number }>("submit", { conversationId: p.root, content: c.content, sender: c.sender });
			await p.call("wait", { submissionId: submitted.submissionId });
			const items = JSON.parse((await p.tool(p.root, "work_view", {})).text).items as { id: string; from?: string; title: string; source: { quote: string } | null }[];
			const item = items.find((i) => i.id === `m${submitted.submissionId}`);
			if (c.owed === null) assert.equal(item, undefined, "a thread-less send without the page's first line owes nothing");
			else { assert.deepEqual([item?.from, item?.source?.quote], ["page", c.owed], c.content.slice(0, 40)); assert.ok(item?.title.startsWith("Sent from the workspace page: “"), item?.title); }
		}
	} finally { await p.close(); p.remove(); }
});

test("the program records a message of Ryan's on arrival with its entry, and a host fork keeps it open with a task of its own", async () => {
	const p = await program();
	try {
		const ryan = { by: "user", source: "web", threadId: null, scheduledTaskId: null, messageId: "message:ryan-1" };
		p.faux.setResponses([fauxAssistantMessage("On it.")]);
		const submitted = await p.call<{ submissionId: number; entry: number }>("submit", { conversationId: p.root, content: "Ship the release notes today.", sender: ryan });
		await p.call("wait", { submissionId: submitted.submissionId });
		const view = (conversationId: number) => p.tool(conversationId, "work_view", {}).then((result) => JSON.parse(result.text) as { items: { id: string; from?: string; source: { entryId: number | null; quote: string } | null; status: string; task: { id: number } }[] });
		const parent = (await view(p.root)).items.find((item) => item.id === `m${submitted.submissionId}`);
		assert.ok(parent !== undefined, "recorded by the program, not by the agent");
		assert.deepEqual([parent.from, parent.source?.entryId, parent.source?.quote, parent.status], ["ryan", submitted.entry, "Ship the release notes today.", "open"]);
		const fork = await p.call<{ conversationId: number }>("fork", { conversationId: p.root, after: submitted.submissionId, thread: "owed-work-fork" });
		const forked = (await view(fork.conversationId)).items.find((item) => item.id === `m${submitted.submissionId}`);
		assert.equal(forked?.status, "open", "a fork closes nothing");
		assert.notEqual(forked?.task.id, parent.task.id);
		assert.ok(!p.logs.some((line) => line.includes("owes was not recorded") || line.includes("left for the next work commit")), p.logs.join("\n"));
	} finally { await p.close(); p.remove(); }
});
