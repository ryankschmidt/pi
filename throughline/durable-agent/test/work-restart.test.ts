// Real SIGKILL at committed native-work boundaries, then a new Harness on the same disposable SQLite store.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createWorkExtension, initializeConversationWork, WorkDoc } from "../src/work.ts";

const context = BACKGROUND_CONTEXT;
const fixture = fileURLToPath(new URL("./fixtures/work-kill-program.ts", import.meta.url));

for (const action of ["created", "met", "faulted"]) {
	test(`SIGKILL after ${action} commit preserves work and replays its unfinished tool without duplicating tasks`, { timeout: 30000 }, async () => {
		const folder = mkdtempSync(join(tmpdir(), "work-kill-"));
		try {
			const killed = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((resolve, reject) => {
				const child = spawn(process.execPath, [fixture, folder, action], { stdio: ["ignore", "ignore", "pipe"] });
				let stderr = "";
				const timer = setTimeout(() => child.kill("SIGTERM"), 15000);
				child.stderr.on("data", (chunk) => { stderr += String(chunk); });
				child.on("error", (error) => { clearTimeout(timer); reject(error); });
				child.on("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stderr }); });
			});
			assert.equal(killed.signal, "SIGKILL", killed.stderr);
			const faux = fauxProvider(), models = createModels(), registry = createRegistry();
			models.setProvider(faux.provider);
			registry.install(createWorkExtension());
			faux.setResponses([fauxAssistantMessage("Resumed from the retained state.")]);
			const harness = await Harness.open(await openNodeSqliteStorage(join(folder, "store.sqlite")), { models, registry, conversationCreated: initializeConversationWork }, context);
			try {
				const root = await harness.root(context);
				const before = (await harness.snapshot(WorkDoc, root.id, context))!;
				assert.equal(Object.keys(before.items).length, 2, "the deliverable record must already be committed at the kill boundary");
				assert.ok((await harness.inspect(context)).submissions.length > 0, "the original tool/run must still be unfinished, not a fresh replay demonstration");
				harness.resume();
				await root.waitForIdle(context);
				const after = (await harness.snapshot(WorkDoc, root.id, context))!;
				assert.deepEqual(Object.keys(after.items), Object.keys(before.items));
				assert.deepEqual(Object.values(after.items).map((item) => item.taskId), Object.values(before.items).map((item) => item.taskId));
				assert.equal((await harness.inspect(context)).submissions.length, 0);
				const step = Object.values(after.items).find((item) => item.parent !== null)!;
				assert.equal(step.status, action === "met" ? "met" : "open");
				assert.equal(step.revision, action === "faulted" ? 3 : action === "met" ? 2 : 1, "a replay must not apply the mutation twice; a failed pending settlement gets one recovery revision");
				if (action === "faulted") {
					assert.equal(step.requested, null);
					assert.match(step.runtimeIssue ?? "", /faulted/);
					assert.equal(Object.values(step.mutations)[0]?.outcome, "interrupted");
					const results = (await root.entries({ order: "ascending" }, 100, undefined, context)).items.filter((entry) => entry.kind === "pi.tool-result");
					const result = results.at(-1)?.model?.[0];
					assert.ok(result?.role === "toolResult" && result.isError, "recovery must expose the failed settlement, not report success");
				}
				const graph = await harness.watchTaskGraph(context);
				try { assert.equal(Object.values(graph.value.tasks).filter((task) => task.kind === "throughline.work").length, action === "created" ? 2 : 1); }
				finally { await graph.stop(); }
			} finally { await harness.close(context); }
		} finally { rmSync(folder, { recursive: true, force: true }); }
	});
}
