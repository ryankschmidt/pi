import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { leadBoundary } from "../../src/native/lead-boundary.ts";
import { runProgram } from "../../src/program.ts";

const [store, cwd] = process.argv.slice(2) as [string, string];
const policyPath = process.env.TEST_BOUNDARY_MODULE ?? "/Users/Admin/core-root/vault/01_Projects/workbench/tools/boundary-gate/dist/shared.mjs";
const policy = await import(policyPath);
const faux = fauxProvider({ provider: "faux-test", api: "faux-test" });
const models = createModels(); models.setProvider(faux.provider); const model = faux.getModel();
faux.setResponses([
	fauxAssistantMessage(fauxToolCall("bash", { command: "printf step > first.txt" }), { stopReason: "toolUse" }),
	fauxAssistantMessage("first answer"),
	fauxAssistantMessage("final response"),
]);
const registry = createRegistry(); registry.install(CodingTools);
registry.install(leadBoundary(policy, { cwd, agentId: "test-agent", transcript: join(store, "transcript.jsonl"), windowSize: () => 200000, config: () => ({ thresholdTokens: 1 }) }));
registry.install(defineExtension({ name: "test-request-observer", hooks: [hook(GenerationTask, { beforeRequest: async (request) => {
	if (request.messages.some((message) => message.role === "user" && typeof message.content === "string" && message.content.includes("Pi lead handoff boundary"))) writeFileSync(join(cwd, "model-saw-lead.txt"), "yes");
	return undefined;
} })] }));
const code = await runProgram({ storeDir: store, agentId: "test-agent", initialAgent: { cwd, model: { provider: model.provider, modelId: model.id } }, harness: { models, registry, env: ({ cwd: dir }) => new NodeExecutionEnv({ cwd: dir ?? cwd }) }, input: process.stdin, output: process.stdout });
process.exit(code);
