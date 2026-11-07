import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("the Durable image adapter exposes the shared capability and forwards the execution environment", async () => {
	const file = new URL("../src/native/image-tools.ts", import.meta.url);
	assert.ok(existsSync(file), "the native image adapter must exist");
	const { imageTools } = await import(file.href);
	const calls: unknown[] = [];
	const shared = {
		imageToolDescriptions: { inspect_image: "Inspect a saved image" },
		imageToolParameters: { inspect_image: { type: "object", properties: {} } },
		runImageTool: async (name: string, args: unknown, cwd: string, signal: AbortSignal) => {
			calls.push({ name, args, cwd, signal });
			return { content: [{ type: "text", text: "inspected" }], details: { source: "shared" } };
		},
	};
	const ext = imageTools(shared, "/fallback");
	assert.equal(ext.name, "subscription-images");
	assert.deepEqual(ext.tools.map((tool: { name: string }) => tool.name), ["inspect_image"]);
	const signal = new AbortController().signal;
	const result = await ext.tools[0].execute({ image_path: "x.png" }, { env: { cwd: "/actual" } }, { abortSignal: signal });
	assert.deepEqual(calls, [{ name: "inspect_image", args: { image_path: "x.png" }, cwd: "/actual", signal }]);
	assert.deepEqual(result.output, [{ type: "text", text: "inspected" }]);
});

test("the Durable image adapter inspects a file using the real shared image capability", async () => {
	const modulePath = new URL("../src/native/image-tools.ts", import.meta.url);
	const sharedPath: string = "/Users/Admin/core-root/vault/01_Projects/workbench/tools/subscription-images/dist/shared.mjs";
	const [{ imageTools }, shared] = await Promise.all([import(modulePath.href), import(sharedPath)]);
	const root = await mkdtemp(join(tmpdir(), "pi-native-image-"));
	try {
		const file = join(root, "dot.png");
		await writeFile(file, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
		const before = await readFile(file);
		const inspect = imageTools(shared, root).tools?.find((tool: { name: string }) => tool.name === "inspect_image");
		assert.ok(inspect);
		const result = await inspect.execute({ image_path: file } as never, { env: { cwd: root } } as never, { abortSignal: new AbortController().signal } as never);
		assert.match((result.output?.[0] as { text?: string }).text ?? "", /Read-only preview/);
		assert.deepEqual(await readFile(file), before);
	} finally { await rm(root, { recursive: true, force: true }); }
});
