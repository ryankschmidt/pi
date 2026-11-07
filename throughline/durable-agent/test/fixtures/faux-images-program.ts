// The agent program over a scripted GPT-named model with the image extension installed the way main.ts installs it,
// for the image and title tests.
//   node faux-images-program.ts <store dir> <cwd> <agent dir>
// Turn 1 calls inspect_image. Turn 2 is a title request: the model answers with the title JSON only when the request
// offered all three image tools, so the reply proves the tools were present and did not change the text.
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { runProgram } from "../../src/program.ts";
import {
	createStockToolsExtension,
	IMAGES_EXTENSION_NAME,
	imagesExtensionPath,
	loadStockTools,
} from "../../src/stock-tool-extensions.ts";

const [storeDir, cwd, agentDir] = process.argv.slice(2) as [string, string, string];
const faux = fauxProvider({ provider: "openai-codex", api: "faux-test", models: [{ id: "gpt-6.1-terra" }] });
const models = createModels();
models.setProvider(faux.provider);
const model = faux.getModel();
const IMAGE_TOOLS = ["generate_image", "edit_image", "inspect_image"];
const offered = (messages: unknown) => IMAGE_TOOLS.filter((name) => JSON.stringify(messages).includes(name));
faux.setResponses([
	fauxAssistantMessage(fauxToolCall("inspect_image", { image_path: "a.png" }), { stopReason: "toolUse" }),
	fauxAssistantMessage("inspected"),
	(context) => {
		const present = offered(context.messages);
		return fauxAssistantMessage(
			present.length === IMAGE_TOOLS.length
				? JSON.stringify({ title: "Garden planning" })
				: JSON.stringify({ title: null, offered: present }),
		);
	},
]);
const load = await loadStockTools(imagesExtensionPath({ PI_CODING_AGENT_DIR: agentDir }));
const images = createStockToolsExtension(IMAGES_EXTENSION_NAME, load, cwd);
const registry = createRegistry();
registry.install(images.extension);
const code = await runProgram({
	storeDir,
	agentId: "test-agent",
	initialAgent: { cwd, model: { provider: model.provider, modelId: model.id } },
	harness: { models, registry, env: ({ cwd: dir }) => new NodeExecutionEnv({ cwd: dir ?? cwd }) },
	input: process.stdin,
	output: process.stdout,
});
process.exit(code);
