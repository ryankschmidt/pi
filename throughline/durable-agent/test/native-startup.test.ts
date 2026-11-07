import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";

test("native startup registers four extensions from the three shared capability modules", async () => {
	const file = new URL("../src/native/startup.ts", import.meta.url);
	assert.ok(existsSync(file), "the native startup adapter must exist");
	const { nativeExtensions } = await import(file.href);
	const result = await nativeExtensions({
		cwd: "/tmp", agentId: "test", transcript: "/tmp/history.txt", windowSize: () => 200000,
		boundaryPath: "/Users/Admin/core-root/vault/01_Projects/workbench/tools/boundary-gate/dist/shared.mjs",
		promptPath: "/Users/Admin/core-root/vault/01_Projects/workbench/tools/show-me/dist/show-me-core.js",
		imagePath: "/Users/Admin/core-root/vault/01_Projects/workbench/tools/subscription-images/dist/shared.mjs",
	});
	assert.deepEqual(result.extensions.map((extension: {name: string}) => extension.name), ["pi-lead-boundary", "boundary-gate", "show-me-prompts", "subscription-images"], "the lead's automatic-compaction rule runs before the boundary hook");
	assert.ok(result.readOnly.has("inspect_image"));
});

test("a missing shared module fails with why and the next step", async () => {
	const file = new URL("../src/native/startup.ts", import.meta.url);
	assert.ok(existsSync(file));
	const { nativeExtensions } = await import(file.href);
	await assert.rejects(nativeExtensions({ cwd: "/tmp", agentId: "test", transcript: "/tmp/history.txt", windowSize: () => 200000, boundaryPath: "/missing-boundary.mjs" }), /NATIVE_CAPABILITY_UNAVAILABLE.*agents cannot start.*install/i);
});
