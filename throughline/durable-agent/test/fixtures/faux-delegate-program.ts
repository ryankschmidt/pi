// The agent program over a scripted fake model with the delegate extension and a scripted JEV asker, for the child
// conversation tests. The real JEV asker is not wired here: its answers are fixed so the verdict path is deterministic.
//   node faux-delegate-program.ts <store dir> <cwd>
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createRegistry } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { delegateExtension } from "../../src/delegate.ts";
import { runProgram } from "../../src/program.ts";

const [storeDir, cwd] = process.argv.slice(2) as [string, string];
const faux = fauxProvider({ provider: "faux-test", api: "faux-test" });
const models = createModels();
models.setProvider(faux.provider);
const model = faux.getModel();
faux.setResponses(Array.from({ length: 8 }, (_, i) => fauxAssistantMessage(`answer ${i}: wrote notes.txt, test passed`)));
const delegation = delegateExtension(async (_questions, record) => ({
	answers: { answers_request: record.result.length > 0 ? 0.93 : 0.04, unbacked_done: 0.12, asks_parent: 0.03 },
	model: "faux-jev",
	requestId: "faux-jev-1",
}));
const registry = createRegistry();
registry.install(CodingTools);
registry.install(delegation);
const code = await runProgram({
	storeDir,
	agentId: "test-agent",
	initialAgent: { cwd, model: { provider: model.provider, modelId: model.id } },
	harness: { models, registry, env: ({ cwd: dir }) => new NodeExecutionEnv({ cwd: dir ?? cwd }) },
	input: process.stdin,
	output: process.stdout,
	delegation,
});
process.exit(code);
