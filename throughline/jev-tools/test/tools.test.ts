import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Post } from "../src/client.ts";
import { createJevToolsExtension, JEV_TOOLS_EXTENSION } from "../src/durable.ts";
import { registerJevTools } from "../src/pi-extension.ts";
import { fetchPost, runJevTool, TOOL_SPECS } from "../src/tools.ts";

const SECRET = "SECRET-CONTENT-hunter2";

type Sent = { url: string; body: Record<string, unknown> };

/** A broker stub: records every request and answers each question from `answer(state, id)`. */
function stubBroker(answer: (state: unknown, id: string, type: string) => unknown = (_s, _id, type) => (type === "noul" ? { type, noul: 0.9 } : undefined)) {
	const sent: Sent[] = [];
	const post: Post = async (url, text) => {
		const body = JSON.parse(text) as Record<string, unknown>;
		sent.push({ url, body });
		const questions = body.questions as Record<string, { type: string }>;
		const answers: Record<string, unknown> = {};
		for (const [id, q] of Object.entries(questions)) answers[id] = answer(body.state, id, q.type);
		return {
			status: 200,
			text: JSON.stringify({ status: "OK", result: { model: "stub-jev", answers, usage: { input_tokens: 10, output_tokens: 1 } }, meta: { attempts: 1, duration_ms: 5, long_context: "default" } }),
		};
	};
	return { post, sent };
}

function workspace(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-tools-")));
	writeFileSync(join(dir, "users.ts"), `const password = "${SECRET}";\n`);
	writeFileSync(join(dir, "clean.ts"), "export const ok = 1;\n");
	mkdirSync(join(dir, "node_modules"));
	writeFileSync(join(dir, "node_modules", "dep.js"), "module.exports = 1;\n");
	writeFileSync(join(dir, "image.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
	return dir;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

test("ask_jev_file sends the file as state and returns answers, model, usage and sha256, never the text", async () => {
	const dir = workspace();
	const { post, sent } = stubBroker();
	const out = await runJevTool("ask_jev_file", { path: "users.ts", questions: { plaintext: { type: "noul", instructions: "Does `file.content` store a plaintext password?" } } }, { post, cwd: dir });
	assert.equal(out.ok, true);
	assert.equal(sent.length, 1);
	assert.equal(sent[0]?.url, "http://100.96.34.116:19445/v1/jev-capability");
	assert.deepEqual(sent[0]?.body.state, { file: { path: join(dir, "users.ts"), content: `const password = "${SECRET}";\n` } });
	assert.equal(out.model, "stub-jev");
	assert.deepEqual(out.usage, { input_tokens: 10, output_tokens: 1 });
	assert.equal((out.source as { sha256: string }).sha256, sha(`const password = "${SECRET}";\n`));
	assert.equal(JSON.stringify(out).includes(SECRET), false);
});

test("bad questions are refused before any broker call", async () => {
	const dir = workspace();
	const { post, sent } = stubBroker();
	const out = await runJevTool("ask_jev_file", { path: "users.ts", questions: { q: { type: "noul", instructions: "" } } }, { post, cwd: dir });
	assert.equal(out.ok, false);
	assert.equal(sent.length, 0);
	assert.match(String(out.reason), /no instructions/);
});

test("a broker refusal comes back as ok:false, never as an answer", async () => {
	const dir = workspace();
	const post: Post = async () => ({ status: 403, text: JSON.stringify({ status: "REFUSED", state: "device", reason: "not allowed" }) });
	const out = await runJevTool("ask_jev_file", { path: "clean.ts", questions: { q: { type: "noul", instructions: "Does `file.content` export ok?" } } }, { post, cwd: dir });
	assert.equal(out.ok, false);
	assert.match(String(out.reason), /broker refused/);
});

test("ask_jev_files walks directories, prunes node_modules, lists binaries as skipped and applies the code threshold", async () => {
	const dir = workspace();
	const { post, sent } = stubBroker((state, _id, type) => {
		const path = (state as { file: { path: string } }).file.path;
		return type === "noul" ? { type, noul: path.endsWith("users.ts") ? 0.95 : 0.05 } : undefined;
	});
	const out = await runJevTool("ask_jev_files", { paths: [dir], questions: { plaintext: { type: "noul", instructions: "Does `file.content` store a plaintext password?" } } }, { post, cwd: dir });
	assert.equal(sent.length, 2, "one call per text file; node_modules and the binary are not sent");
	assert.equal(out.file_count, 3);
	assert.equal(out.answered, 2);
	assert.deepEqual(out.failed, [join(dir, "image.bin")]);
	assert.deepEqual(out.at_or_above_threshold, { plaintext: [join(dir, "users.ts")] });
	assert.deepEqual(out.usage, { input_tokens: 20, output_tokens: 2 });
	assert.equal(JSON.stringify(out).includes(SECRET), false);
	assert.equal(JSON.stringify(out).includes("node_modules"), false);
});

test("ask_jev sends state plus files in one call, hashes both, echoes neither, and ignores a command field", async () => {
	const dir = workspace();
	const { post, sent } = stubBroker((_s, _id, type) =>
		type === "choice" ? { type, choice: "bug_in_code", confidence: 0.9, probabilities: { bug_in_code: 0.9 } } : { type, noul: 0.8 },
	);
	const state = { test_output: "FAIL billing_test: expected 10 got 9" };
	const out = await runJevTool(
		"ask_jev",
		{
			command: "rm -rf /",
			state,
			paths: [join(dir, "users.ts")],
			questions: {
				failure: { type: "choice", instructions: "Which cause does `state.test_output` show?", criteria: { bug_in_code: "a code bug", flaky: "flaky test", none: "neither" } },
				real: { type: "noul", instructions: "Is `state.test_output` a real failure?" },
			},
		},
		{ post, cwd: dir },
	);
	assert.equal(out.ok, true);
	assert.equal(sent.length, 1);
	const sentState = sent[0]?.body.state as { state: unknown; files: Array<{ path: string }> };
	assert.deepEqual(sentState.state, state);
	assert.equal(sentState.files[0]?.path, join(dir, "users.ts"));
	assert.equal(JSON.stringify(sent[0]?.body).includes("rm -rf"), false, "the command field is never sent or run");
	assert.equal(out.state_sha256, sha(JSON.stringify(state)));
	const text = JSON.stringify(out);
	assert.equal(text.includes(SECRET), false);
	assert.equal(text.includes("expected 10 got 9"), false);
});

test("the stock Pi agent registers all three tools and their execute returns answers as text", async () => {
	const dir = workspace();
	const { post } = stubBroker();
	const registered: Array<{ name: string; execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; isError: boolean }> }> = [];
	registerJevTools({ registerTool: ((tool: never) => registered.push(tool)) as never }, post);
	assert.deepEqual(registered.map((tool) => tool.name), ["ask_jev_file", "ask_jev_files", "ask_jev"]);
	const result = await registered[0]!.execute("call-1", { path: "clean.ts", questions: { q: { type: "noul", instructions: "Does `file.content` export ok?" } } }, undefined, undefined, { cwd: dir });
	assert.equal(result.isError, false);
	assert.equal(JSON.parse(result.content[0]!.text).model, "stub-jev");
});

test("the Durable agent program's extension carries the same three tools, replay-safe", async () => {
	const dir = workspace();
	const { post } = stubBroker();
	const extension = createJevToolsExtension(dir, post) as unknown as { name: string; tools: Array<{ name: string; replay: string; execute: (args: unknown) => Promise<{ output: Array<{ text: string }> }> }> };
	assert.equal(extension.name, JEV_TOOLS_EXTENSION);
	assert.deepEqual(extension.tools.map((tool) => tool.name), TOOL_SPECS.map((spec) => spec.name));
	assert.ok(extension.tools.every((tool) => tool.replay === "safe"));
	const result = await extension.tools[2]!.execute({ state: { x: 1 }, questions: { q: { type: "noul", instructions: "Is `state.x` 1?" } } });
	assert.equal(JSON.parse(result.output[0]!.text).ok, true);
	await assert.rejects(extension.tools[0]!.execute({ path: "missing.ts", questions: { q: { type: "noul", instructions: "x" } } }));
});

test("live: one real call to the tower broker (JEV_LIVE=1)", { skip: process.env.JEV_LIVE !== "1" }, async () => {
	const dir = workspace();
	const out = await runJevTool(
		"ask_jev_file",
		{ path: "users.ts", questions: { plaintext: { type: "noul", instructions: "Does `file.content` assign a hard-coded password string to a variable?" } } },
		{ post: fetchPost, cwd: dir },
	);
	console.log(JSON.stringify(out));
	assert.equal(out.ok, true, String(out.reason));
	assert.equal(typeof out.model, "string");
	assert.equal(JSON.stringify(out).includes(SECRET), false);
});
