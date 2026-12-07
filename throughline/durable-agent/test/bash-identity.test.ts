// Direct and nested bash receive the ID of their own native tool task.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool, Harness, MemoryStorage, ToolResultEntry } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { AgentResources, createAgentRegistry, SettingsManager } from "../src/setup.ts";

class Resources extends AgentResources {
	override folder() { return { contextFiles: [], skills: [] }; }
	override append() { return undefined; }
}

test("direct and nested bash receive their own task identity", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bash-identity-"));
	const context = BACKGROUND_CONTEXT;
	const faux = fauxProvider();
	const models = createModels(); models.setProvider(faux.provider);
	const registry = createAgentRegistry(new Resources(SettingsManager.inMemory({}), dir), dir, "pi-test");
	let nested: { taskId: number; output: unknown } | undefined;
	registry.install(defineExtension({ name: "nested-test", tools: [defineTool({
		name: "nested_test", description: "Run bash as a nested tool", parameters: { type: "object", properties: {} },
		async execute(_args, api, ctx) {
			const result = await api.executeTool("bash", { command: "printf %s \"$PI_DURABLE_TASK\"" }, ctx);
			nested = { taskId: Number(result.taskId), output: (result.structuredOutput as { output: unknown }).output };
			return { output: [{ type: "text", text: "nested finished" }] };
		},
	})] }));
	const harness = await Harness.open(new MemoryStorage(), { models, registry, env: () => new NodeExecutionEnv({ cwd: dir }) }, context);
	try {
		const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "printf %s \"$PI_DURABLE_TASK\"" }, { id: "direct-bash" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("nested_test", {}, { id: "nested-caller" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await (await root.submit({ type: "input", content: "Run both." }, context)).wait(context);
		await root.waitForIdle(context);
		const tasks = await harness.commit((tx) => tx.scanTasks({ conversationId: root.id, kind: "pi.tool" }, 100), context);
		const direct = tasks.items.find((task) => (task.input as { callId?: string }).callId === "direct-bash");
		assert.ok(direct);
		const entries = await root.entries({}, 100, undefined, context);
		const result = entries.items.filter((entry) => ToolResultEntry.is(entry)).flatMap((entry) => entry.model ?? []).find((message) => message.role === "toolResult" && message.toolCallId === "direct-bash");
		assert.ok(result && result.role === "toolResult");
		assert.equal(result.content.filter((part) => part.type === "text").map((part) => part.text).join(""), String(direct.id));
		assert.ok(nested);
		assert.equal(nested.output, String(nested.taskId));
	} finally { await harness.close(context); rmSync(dir, { recursive: true, force: true }); }
});
