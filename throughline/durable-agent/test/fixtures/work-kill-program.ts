// Kill this disposable process after a business commit is stored, before its tool result can be stored.
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineTask, Harness, UserEntry, type Storage, type StorageWrite } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createWorkExtension, initializeConversationWork, WorkDoc, WorkTask } from "../../src/work.ts";

const [folder, action] = process.argv.slice(2) as [string, string];
const context = BACKGROUND_CONTEXT;
const words = "Deliver durable work without duplicating its tasks after a crash.";
const die = (): never => {
	process.kill(process.pid, "SIGKILL");
	for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
};
const hit = (write: StorageWrite): boolean => {
	if (action === "faulted") return write.type === "task" && write.value.kind === WorkTask.definition.name && write.value.state.status === "terminal" && write.value.state.outcome.status === "faulted";
	return write.type === "entry" && write.value.kind === "throughline.work-change" && typeof write.value.data === "object" && write.value.data !== null && !Array.isArray(write.value.data) && write.value.data.action === action;
};
const storage = new Proxy(await openNodeSqliteStorage(join(folder, "store.sqlite")), {
	get(target, property) {
		if (property === "commit") {
			const commit: Storage["commit"] = async (batches, receive, ctx) => {
				const matched = batches.some((batch) => batch.some(hit));
				const result = await target.commit(batches, receive, ctx);
				if (matched) die();
				return result;
			};
			return commit;
		}
		const value = Reflect.get(target, property) as unknown;
		return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
	},
});
const faux = fauxProvider(), models = createModels(), registry = createRegistry();
models.setProvider(faux.provider);
const task = defineTask({ ...WorkTask.definition, phases: { hold: (task, runtime, ctx) => {
	if (action === "faulted" && task.state.wake?.reason === "signal") throw new Error("work-fault-at-settlement");
	return WorkTask.definition.phases.hold(task, runtime, ctx);
} } });
registry.install({ ...createWorkExtension(), tasks: [task] });
const harness = await Harness.open(storage, { models, registry, conversationCreated: initializeConversationWork }, context);
const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
faux.setResponses([fauxAssistantMessage("Retained.")]);
await (await root.submit({ type: "input", content: words }, context)).wait(context);
const source = (await root.entries({}, 100, undefined, context)).items.find((entry) => UserEntry.is(entry))!;
faux.setResponses([
	fauxAssistantMessage(fauxToolCall("work_create", { title: "Crash-safe work", deliverable: "Resume with the same task identities.", source: { entryId: source.id, quote: words }, steps: [{ title: "Consumer", deliverable: "Use the work record." }] }), { stopReason: "toolUse" }),
	fauxAssistantMessage("Created."),
]);
await (await root.submit({ type: "input", content: "Track the request." }, context)).wait(context);
if (action === "met" || action === "faulted") {
	const doc = (await harness.snapshot(WorkDoc, root.id, context))!;
	const step = Object.values(doc.items).find((item) => item.parent !== null)!;
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("work_update", { id: step.id, revision: 1, status: "met", progress: "Reference retained, not semantically judged by this test.", evidence: [{ kind: "entry", ref: String(source.id) }] }), { stopReason: "toolUse" }),
		fauxAssistantMessage("Recorded."),
	]);
	await (await root.submit({ type: "input", content: "Settle that step." }, context)).wait(context);
}
await harness.close(context);
console.error("The declared kill boundary was not reached.");
process.exit(7);
