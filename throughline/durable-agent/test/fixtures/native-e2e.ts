import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { join } from "node:path";
import { boundaryGate } from "../../src/native/boundary.ts";
import { imageTools } from "../../src/native/image-tools.ts";
import { runProgram } from "../../src/program.ts";

const [store, cwd] = process.argv.slice(2) as [string, string];
const boundaryPath = process.env.TEST_BOUNDARY_MODULE ?? "/Users/Admin/core-root/vault/01_Projects/workbench/tools/boundary-gate/dist/shared.mjs";
const imagePath = process.env.TEST_IMAGE_MODULE ?? "/Users/Admin/core-root/vault/01_Projects/workbench/tools/subscription-images/dist/shared.mjs";
const [boundary, images] = await Promise.all([import(boundaryPath), import(imagePath)]);
const faux = fauxProvider({ provider: "faux-test", api: "faux-test" });
const models = createModels(); models.setProvider(faux.provider); const model = faux.getModel();
const call = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
faux.setResponses(process.env.NATIVE_REOPEN === "release" ? [
	call("read", { path: join(store, "transcript.jsonl") }),
	fauxAssistantMessage("RE-ENTRY test no record\nINTENT ONBOARDED: transcript"),
	call("bash", { command: "echo after-release >> effect.txt" }), fauxAssistantMessage("resumed"),
] : process.env.NATIVE_REOPEN === "1" ? [call("bash", { command: "echo after >> effect.txt" }), fauxAssistantMessage("held")] : [
	call("inspect_image", { image_path: "dot.png" }), fauxAssistantMessage("seen"),
	call("bash", { command: "echo before >> effect.txt" }), fauxAssistantMessage("written"),
]);
const registry = createRegistry();
registry.install(CodingTools);
registry.install(boundaryGate(boundary, { cwd, transcript: join(store, "transcript.jsonl") }));
registry.install(imageTools(images, cwd));
const code = await runProgram({ storeDir: store, agentId: "test-agent", initialAgent: { cwd, model: { provider: model.provider, modelId: model.id } }, harness: { models, registry, settings: { compaction: { enabled: false, keepRecentTokens: 1 } }, env: ({ cwd: dir }) => new NodeExecutionEnv({ cwd: dir ?? cwd }) }, input: process.stdin, output: process.stdout });
process.exit(code);
