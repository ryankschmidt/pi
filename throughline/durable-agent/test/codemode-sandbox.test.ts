import assert from "node:assert/strict";
import { test } from "node:test";
import { codemodeParts } from "../build.ts";
import { checkCodeMode, createCodeSandbox } from "../src/codemode-sandbox.ts";

// A built program is one file. Before this, Code Mode in it looked for quickjs-wasi/quickjs.wasm and ./worker.js beside
// main.mjs, found neither, and failed every script with "Failed to load QuickJS" (WCC-433, Nov 28, 2026).
test("a built program's Code Mode runs a script from the two parts the build carries, with no file beside it", async () => {
	const sandbox = createCodeSandbox(await codemodeParts());
	try {
		const result = await sandbox.execute("return [1, 2, 3].map((n) => n * 2)");
		assert.equal(result.ok, true, JSON.stringify(result));
		assert.deepEqual(result.ok && result.value, [2, 4, 6]);
	} finally {
		await sandbox.close();
	}
});

test("the program's own check says whether Code Mode runs, and names the consequence when it cannot", async () => {
	const parts = await codemodeParts();
	assert.deepEqual(await checkCodeMode(parts), { ok: true });
	const broken = await checkCodeMode({ ...parts, quickjsWasm: Buffer.from("not wasm").toString("base64") });
	assert.equal(broken.ok, false);
	assert.match(broken.problem ?? "", /^Failed to load QuickJS: .*; every Code Mode script in a new Pi thread would fail$/);
});
