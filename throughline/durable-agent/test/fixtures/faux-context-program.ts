// A real Durable harness with deterministic answers and summaries; no provider requests.
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { CompactionTask, createRegistry, hook } from "@earendil-works/pi-durable";
import { runProgram } from "../../src/program.ts";

const faux = fauxProvider({ provider: "faux-context", api: "faux-context" });
const models = createModels();
models.setProvider(faux.provider);
const model = faux.getModel();
faux.setResponses(Array.from({ length: 12 }, () => fauxAssistantMessage("done")));
const registry = createRegistry();
registry.install({ name: "summary", hooks: [hook(CompactionTask, { beforeCompact: () => ({ kind: "summary", summary: "Earlier work retained." }) })] });
process.exit(await runProgram({
  storeDir: process.argv[2]!, agentId: "test-agent",
  initialAgent: { model: { provider: model.provider, modelId: model.id } },
  harness: { models, registry, settings: { compaction: { enabled: false, keepRecentTokens: 0 } } },
  input: process.stdin, output: process.stdout,
}));
