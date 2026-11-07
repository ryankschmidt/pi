import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startProgram } from "../src/client.ts";
import {
	createStockToolsExtension,
	describeStockLoad,
	IMAGES_EXTENSION_NAME,
	imagesExtensionPath,
	loadStockTools,
} from "../src/stock-tool-extensions.ts";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const agentDir = join(fixtures, "agent-dir");
const program = join(fixtures, "faux-images-program.ts");
const roots: string[] = [];
after(async () => {
	for (const root of roots) await rm(root, { recursive: true, force: true });
});

describe("discovery", () => {
	test("the image extension is found where stock Pi finds it", () => {
		assert.equal(
			imagesExtensionPath({ PI_CODING_AGENT_DIR: "/a" }),
			join("/a", "extensions", "subscription-images.js"),
		);
		assert.match(imagesExtensionPath({}), /\.pi\/agent\/extensions\/subscription-images\.js$/);
	});

	test("a tools-only extension loads all three image tools", async () => {
		const load = await loadStockTools(imagesExtensionPath({ PI_CODING_AGENT_DIR: agentDir }));
		assert.equal(load.status, "loaded");
		assert.deepEqual(
			load.status === "loaded" ? load.tools.map((tool) => tool.name) : [],
			["generate_image", "edit_image", "inspect_image"],
		);
		const { readOnly } = createStockToolsExtension(IMAGES_EXTENSION_NAME, load, "/cwd");
		assert.deepEqual([...readOnly], ["inspect_image"], "inspecting asks no approval; generating and editing do");
	});

	test("an extension that also hooks events is refused whole", async () => {
		const load = await loadStockTools(imagesExtensionPath({ PI_CODING_AGENT_DIR: join(fixtures, "hooked-agent-dir") }));
		assert.equal(load.status, "refused");
		assert.match(describeStockLoad(IMAGES_EXTENSION_NAME, load), /refused: the extension uses more than registerTool: on/);
	});

	test("a missing file still installs the extension name with no tools", async () => {
		const load = await loadStockTools(imagesExtensionPath({ PI_CODING_AGENT_DIR: join(fixtures, "nowhere") }));
		assert.equal(load.status, "missing");
		const { extension, readOnly } = createStockToolsExtension(IMAGES_EXTENSION_NAME, load, "/cwd");
		assert.equal(extension.name, IMAGES_EXTENSION_NAME);
		assert.equal(readOnly.size, 0);
	});
});

describe("a Durable agent on a GPT model", () => {
	test("calls an image tool, then still answers a title request with the title JSON", async () => {
		const root = await mkdtemp(join(tmpdir(), "durable-images-test-"));
		roots.push(root);
		const store = join(root, "store");
		const agent = startProgram(process.execPath, [program, store, root, agentDir]);
		await agent.hello;
		for (const [content, requestId] of [
			["look at a.png", "i1"],
			["Write a short title for this thread as JSON {\"title\": string}.", "t1"],
		] as const) {
			const { submissionId } = (await agent.call("submit", { content, requestId })) as { submissionId: number };
			const settled = (await agent.call("wait", { submissionId })) as { status: string };
			assert.equal(settled.status, "done", `${requestId} settles`);
		}
		await agent.call("drain");
		await agent.exited;
		const transcript = await readFile(join(store, "transcript.jsonl"), "utf8");
		assert.match(transcript, /inspect_image ran in [^"]+ with \{\\"image_path\\":\\"a\.png\\"\}/, "the image tool ran in the agent cwd");
		assert.match(transcript, /\{\\"title\\":\\"Garden planning\\"\}/, "the title reply came back unchanged with the image tools offered");
	});
});
