import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startProgram } from "../src/client.ts";

test("native image and boundary extensions run in Durable and the hold survives process replacement", async () => {
	const file = new URL("./fixtures/native-e2e.ts", import.meta.url);
	assert.ok(existsSync(file), "the native Durable test program must exist");
	const dir = await mkdtemp(join(tmpdir(), "pi-native-e2e-"));
	const store = join(dir, "store");
	const stub = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ state: "DELIVERED", result: { model: "test", answers: { edit_half_done: { noul: 0.1 }, at_boundary: { noul: 0.9 } } } })); });
	await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
	const env = { ...process.env, BOUNDARY_GATE_JEV_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}/v1/jev-capability` };
	await writeFile(join(dir, "dot.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
	const submit = async (program: ReturnType<typeof startProgram>, content: string, requestId: string) => {
		const { submissionId } = await program.call("submit", { content, requestId }) as { submissionId: number };
		assert.equal((await program.call("wait", { submissionId }) as {status: string}).status, "done");
	};
	try {
		let program = startProgram(process.execPath, [fileURLToPath(file), store, dir], { env }); await program.hello;
		await submit(program, "inspect", "1"); await submit(program, "write", "2");
		await program.call("compact", { wait: true }); await program.call("drain"); await program.exited;
		program = startProgram(process.execPath, [fileURLToPath(file), store, dir], { env: { ...env, NATIVE_REOPEN: "1" } }); await program.hello;
		await submit(program, "continue", "3"); await program.call("drain"); await program.exited;
		assert.equal(await readFile(join(dir, "effect.txt"), "utf8"), "before\n");
		program = startProgram(process.execPath, [fileURLToPath(file), store, dir], { env: { ...env, NATIVE_REOPEN: "release" } }); await program.hello;
		await submit(program, "read and re-enter", "4"); await program.call("drain"); await program.exited;
		assert.equal(await readFile(join(dir, "effect.txt"), "utf8"), "before\nafter-release\n", "the actual read and re-entry open writes after restart");
		const projection = await readFile(join(store, "transcript.jsonl"), "utf8");
		assert.match(projection, /Read-only preview/);
		assert.match(projection, /boundary-gate hold/);
	} finally { stub.close(); await rm(dir, { recursive: true, force: true }); }
});

test("the native lead notice reaches the model after a tool round and is recorded once", async () => {
	const file = new URL("./fixtures/native-lead-e2e.ts", import.meta.url);
	assert.ok(existsSync(file), "the native lead test program must exist");
	const dir = await mkdtemp(join(tmpdir(), "pi-native-lead-"));
	const store = join(dir, "store");
	try {
		const program = startProgram(process.execPath, [fileURLToPath(file), store, dir]); await program.hello;
		const { submissionId } = await program.call("submit", { content: "do one step", requestId: "lead" }) as { submissionId: number };
		assert.equal((await program.call("wait", { submissionId }) as {status: string}).status, "done");
		await program.call("drain"); await program.exited;
		assert.equal(await readFile(join(dir, "model-saw-lead.txt"), "utf8"), "yes");
		const projection = await readFile(join(store, "transcript.jsonl"), "utf8");
		assert.equal((projection.match(/ryan-pi-lead-handoff-requested\.v1/g) ?? []).length, 1);
		assert.match(projection, /final response/);
	} finally { await rm(dir, { recursive: true, force: true }); }
});
