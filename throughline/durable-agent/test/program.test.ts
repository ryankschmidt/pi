import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startProgram } from "../src/client.ts";
import { ENGINE, PROTOCOL_VERSION } from "../src/protocol.ts";
import type { ToolDescriptor } from "../src/throughline-extensions.ts";
import {
	type CodexRequest,
	codexResponse,
	functionCallItem,
	messageItem,
	messageStart,
	reasoningItem,
	startCodexEndpoint,
} from "./fixtures/codex-endpoint.ts";

const fixture = fileURLToPath(new URL("./fixtures/faux-program.ts", import.meta.url));
const toolsFixture = fileURLToPath(new URL("./fixtures/faux-tools-program.ts", import.meta.url));
const roots: string[] = [];
after(async () => {
	for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function fresh() {
	const root = await mkdtemp(join(tmpdir(), "durable-agent-test-"));
	roots.push(root);
	return { store: join(root, "store"), cwd: root };
}
const start = (store: string, cwd: string, protocol?: number) =>
	startProgram(process.execPath, [fixture, store, cwd], protocol === undefined ? {} : { protocol });

test("hello carries the protocol, engine, version, store, agent and pid; a call answers", async () => {
	const { store, cwd } = await fresh();
	const program = start(store, cwd);
	const hello = await program.hello;
	assert.equal(hello.protocol, PROTOCOL_VERSION);
	assert.equal(hello.engine, ENGINE);
	assert.match(hello.version, /^\d+\.\d+\.\d+/);
	assert.equal(hello.store, store);
	assert.equal(hello.agent, "test-agent");
	assert.equal(hello.pid, program.child.pid);
	const { submissionId } = (await program.call("submit", { content: "go", requestId: "r1" })) as {
		submissionId: number;
	};
	const settled = (await program.call("wait", { submissionId })) as { status: string };
	assert.equal(settled.status, "done");
	const again = (await program.call("submit", { content: "go", requestId: "r1" })) as { submissionId: number };
	assert.equal(again.submissionId, submissionId, "the same requestId returns the same submission");
	await program.call("drain");
	assert.equal(await program.exited, 0);
	assert.equal(await readFile(join(cwd, "effect.txt"), "utf8"), "line\n");
});

test("a client with another protocol version is refused", async () => {
	const { store, cwd } = await fresh();
	const program = start(store, cwd, PROTOCOL_VERSION + 1);
	await program.hello;
	assert.equal(await program.exited, 4);
});

test("a second program on the same store is refused while the first runs", async () => {
	const { store, cwd } = await fresh();
	const first = start(store, cwd);
	await first.hello;
	const second = start(store, cwd);
	await assert.rejects(second.hello, /STORE_ALREADY_OWNED/);
	assert.equal(await second.exited, 3);
	await first.call("drain");
	await first.exited;
});

test("after a kill the next program takes the store; transcript.jsonl holds each entry once, in order", async () => {
	const { store, cwd } = await fresh();
	const first = start(store, cwd);
	await first.hello;
	const { submissionId } = (await first.call("submit", { content: "one", requestId: "a" })) as {
		submissionId: number;
	};
	await first.call("wait", { submissionId });
	first.kill();
	await first.exited;
	const second = start(store, cwd);
	await second.hello;
	const next = (await second.call("submit", { content: "two", requestId: "b" })) as { submissionId: number };
	await second.call("wait", { submissionId: next.submissionId });
	await second.call("drain");
	await second.exited;
	const lines = (await readFile(join(store, "transcript.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
	const ids = lines.filter((l) => "entry" in l).map((l) => Number(l.entry.id));
	assert.deepEqual(ids, [...new Set(ids)].sort((a, b) => a - b), "each entry once, in id order");
	assert.equal(lines.filter((l) => "conversation" in l).length, 1);
	assert.equal(ids.length >= 8, true);
});

test("a ThroughLine tool call leaves on the link with the stock tool name and its answer reaches the model", async () => {
	const { store, cwd } = await fresh();
	const program = startProgram(process.execPath, [toolsFixture, store, cwd]);
	const calls: { id: string; name: string; arguments: unknown }[] = [];
	program.onToolCall((call) => {
		calls.push(call);
		program.answerTool(call.id, { content: [{ type: "text", text: "task-1 is completed" }] });
	});
	await program.hello;
	const { submissionId } = (await program.call("submit", { content: "check", requestId: "t1" })) as {
		submissionId: number;
	};
	const settled = (await program.call("wait", { submissionId })) as { status: string };
	assert.equal(settled.status, "done");
	assert.deepEqual(
		calls.map((call) => [call.name, call.arguments]),
		[["task_status", { taskId: "task-1" }]],
	);
	await program.call("drain");
	await program.exited;
	const transcript = await readFile(join(store, "transcript.jsonl"), "utf8");
	assert.match(transcript, /task-1 is completed/, "the tool result is recorded in the conversation");
});

// Codex models on Pi Durable: the real agent program (src/main.ts) with pi-ai's own openai-codex-responses provider,
// against a local endpoint that speaks the Codex Responses SSE protocol. The installer runs this file inside every new
// runtime copy, so a fold of pi-ai or Durable that breaks a Codex restart, approval or tool declaration is refused
// before threads use it.

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const throughlineTools = fileURLToPath(new URL("./fixtures/throughline-tools.json", import.meta.url));
const PI_PREAMBLE = "You are a coding assistant running inside pi";
const CUT_TEXT = "Counting before the cut: one two three four five six seven eight nine ten. ";

type StoredMessage = { role?: string; stopReason?: string; content?: unknown };
type StoredEntry = { kind: string; model?: StoredMessage[] };
type InputItem = Record<string, unknown>;
type DeclaredTool = { name: string; parameters?: unknown };

/** A pi agent folder whose one provider is openai-codex at the endpoint, with its one model as the default. */
async function codexAgentDir(root: string, baseUrl: string): Promise<string> {
	const dir = join(root, "agent");
	await mkdir(dir, { recursive: true });
	// pi-ai reads the account id from a JWT-shaped key and checks no signature, so the key is built here, unsigned.
	const claims = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
		"utf8",
	).toString("base64");
	const provider = {
		baseUrl,
		api: "openai-codex-responses",
		apiKey: `test.${claims}.test`,
		models: [{ id: "gpt-test", reasoning: true, input: ["text"], contextWindow: 272000, maxTokens: 128000 }],
	};
	await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { "openai-codex": provider } }));
	await writeFile(
		join(dir, "settings.json"),
		JSON.stringify({
			defaultProvider: "openai-codex",
			defaultModel: "gpt-test",
			retry: { enabled: true, maxRetries: 3, baseDelayMs: 50 },
		}),
	);
	return dir;
}

function startCodexProgram(cwd: string, agentDir: string, args: readonly string[]) {
	const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir, NO_PROXY: "127.0.0.1,localhost" };
	delete env.T3_CODE_ORCHESTRATION_INSTRUCTIONS;
	return startProgram(process.execPath, [main, "--cwd", cwd, ...args], { env });
}

/** Text of the answer the program is generating now, as its watch view shows it. */
function liveText(view: unknown): string {
	type Live = { generation?: { message?: { content?: { type: string; text?: string }[] } } };
	const content = (view as { docs?: Record<string, Live> } | undefined)?.docs?.["pi.live"]?.generation?.message?.content;
	return (content ?? [])
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("");
}

async function until(what: string, check: () => boolean, timeoutMs = 30_000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

test("Codex: an answer cut by a kill after its approved tool finishes once on restart, without re-running the tool", { timeout: 90_000 }, async () => {
	const { store, cwd } = await fresh();
	const endpoint = await startCodexEndpoint([
		{
			events: codexResponse("resp_1", [
				...reasoningItem(0, "rs_1", "enc-witness-1"),
				...functionCallItem(1, "call_1", "fc_1", "bash", { command: "echo witness >> proof.txt" }),
			]),
		},
		// The answer after the tool streams and is held open: the kill cuts it mid-answer.
		{ events: [{ type: "response.created", response: { id: "resp_2" } }, ...messageStart(0, "msg_2", [CUT_TEXT])], hold: true },
		{ events: codexResponse("resp_3", messageItem(0, "msg_3", ["The command ran. ", "END OF ANSWER."])) },
	]);
	after(() => endpoint.close());
	const agentDir = await codexAgentDir(cwd, endpoint.baseUrl);
	const args = ["--store", store, "--agent", "codex-test", "--model", "openai-codex/gpt-test", "--runtime-mode", "approval-required"];

	const first = startCodexProgram(cwd, agentDir, args);
	const firstQuestions: string[] = [];
	first.onQuestion((question) => {
		firstQuestions.push(question.key);
		void first.call("answer", { key: question.key, answer: "accept" });
	});
	let view: unknown;
	first.onView((update) => {
		view = update.value;
	});
	await first.hello;
	await first.call("watch");
	const { submissionId } = (await first.call("submit", { content: "Run the witness command, then answer.", requestId: "codex-1" })) as {
		submissionId: number;
	};
	await until("the answer after the tool to stream", () => endpoint.posts.length === 2 && liveText(view).includes(CUT_TEXT));
	// As the kill proof does: let a deferred partial commit reach storage before the kill.
	await new Promise((resolve) => setTimeout(resolve, 1500));
	first.kill();
	await first.exited;

	const second = startCodexProgram(cwd, agentDir, args);
	const secondQuestions: string[] = [];
	second.onQuestion((question) => {
		secondQuestions.push(question.key);
		void second.call("answer", { key: question.key, answer: "accept" });
	});
	await second.hello;
	const settled = (await second.call("wait", { submissionId })) as { status: string };
	const entries = ((await second.call("entries", { limit: 1000, order: "ascending" })) as { items: StoredEntry[] }).items;
	await second.call("drain");
	await second.exited;

	assert.equal(settled.status, "done");
	assert.equal(await readFile(join(cwd, "proof.txt"), "utf8"), "witness\n", "the tool ran once");
	assert.equal(entries.filter((entry) => entry.kind === "pi.tool-result").length, 1, "one tool result in the store");
	assert.deepEqual(firstQuestions, ["call_1|fc_1"], "the approval is keyed by the Codex call id");
	assert.deepEqual(secondQuestions, [], "the answered approval is not asked again after the kill");
	const answers = entries.flatMap((entry) => entry.model ?? []).filter((message) => message.role === "assistant");
	assert.equal(answers.filter((message) => message.stopReason === "aborted").length, 1, "one aborted answer");
	assert.equal(answers.filter((message) => message.stopReason === "stop").length, 1, "one completed answer");
	assert.equal(answers.at(-1)?.stopReason, "stop");
	assert.match(JSON.stringify(answers.at(-1)?.content), /END OF ANSWER\./);

	assert.equal(endpoint.posts.length, 3, "the cut request is retried once");
	const [request1, cut, retried] = endpoint.posts as [CodexRequest, CodexRequest, CodexRequest];
	assert.equal(typeof request1.prompt_cache_key, "string");
	assert.equal(cut.prompt_cache_key, request1.prompt_cache_key);
	assert.equal(retried.prompt_cache_key, request1.prompt_cache_key, "the prompt cache key survives the restart");
	assert.equal(retried.store, false);
	assert.ok(String(retried.instructions).includes(PI_PREAMBLE), "pi's prompt is the instructions");
	assert.ok(!String(retried.instructions).includes("You are Claude Code"), "no Claude Code standard prompt on a Codex model");
	const input = (retried.input ?? []) as InputItem[];
	assert.ok(input.some((item) => item.type === "reasoning" && item.encrypted_content === "enc-witness-1"), "reasoning replays");
	assert.ok(
		input.some((item) => item.type === "function_call" && item.call_id === "call_1" && item.id === "fc_1" && item.name === "bash"),
		"the function call replays",
	);
	assert.ok(input.some((item) => item.type === "function_call_output" && item.call_id === "call_1"), "its output replays");
	assert.ok(!JSON.stringify(retried.input).includes(CUT_TEXT.slice(0, 24)), "nothing of the cut-off answer replays");
	assert.deepEqual(retried.input, cut.input, "the retry sends the interrupted request's input");
	assert.ok(endpoint.refused.length >= 1, "pi-ai tried the websocket and was refused");
	assert.ok(endpoint.refused.every((request) => request.method === "GET"));
});

test("Codex: a ThroughLine tool loaded by tool_search is declared with its real schema and its call leaves on the link", { timeout: 60_000 }, async () => {
	const { store, cwd } = await fresh();
	const descriptors = JSON.parse(await readFile(throughlineTools, "utf8")) as ToolDescriptor[];
	const threadList = descriptors.find((descriptor) => descriptor.name === "t3_thread_list");
	assert.ok(threadList?.inputSchema, "the copied tool list carries t3_thread_list");
	const endpoint = await startCodexEndpoint([
		{ events: codexResponse("resp_1", functionCallItem(0, "call_s", "fc_s", "tool_search", { query: "t3_thread_list list threads" })) },
		{ events: codexResponse("resp_2", functionCallItem(0, "call_t", "fc_t", "throughline__t3_thread_list", { limit: 5 })) },
		{ events: codexResponse("resp_3", messageItem(0, "msg_3", ["done"])) },
	]);
	after(() => endpoint.close());
	const agentDir = await codexAgentDir(cwd, endpoint.baseUrl);
	// No --model: the program starts the settings default, as ThroughLine's 'Pi default' does.
	const program = startCodexProgram(cwd, agentDir, [
		"--store",
		store,
		"--agent",
		"codex-tools",
		"--runtime-mode",
		"full-access",
		"--tools",
		throughlineTools,
	]);
	const calls: { name: string; arguments: unknown }[] = [];
	program.onToolCall((call) => {
		calls.push({ name: call.name, arguments: call.arguments });
		program.answerTool(call.id, { content: [{ type: "text", text: "thread-list-witness" }] });
	});
	await program.hello;
	const { submissionId } = (await program.call("submit", { content: "List my threads.", requestId: "codex-tools-1" })) as {
		submissionId: number;
	};
	const settled = (await program.call("wait", { submissionId })) as { status: string };
	await program.call("drain");
	await program.exited;

	assert.equal(settled.status, "done");
	assert.equal(endpoint.posts.length, 3);
	const [request1, request2, request3] = endpoint.posts as [CodexRequest, CodexRequest, CodexRequest];
	const declared = (body: CodexRequest) => new Map(((body.tools ?? []) as DeclaredTool[]).map((tool) => [tool.name, tool]));
	assert.equal(request1.model, "gpt-test", "without --model the settings default model starts");
	assert.ok(declared(request1).has("tool_search"));
	assert.ok(declared(request1).has("throughline__orchestrator_capabilities"), "direct ThroughLine tools are offered upfront");
	assert.ok(!declared(request1).has("throughline__t3_thread_list"), "deferred tools wait for tool_search");
	assert.deepEqual(
		declared(request2).get("throughline__t3_thread_list")?.parameters,
		{ ...threadList.inputSchema, type: "object", properties: threadList.inputSchema.properties ?? {} },
		"the loaded tool is declared with ThroughLine's schema",
	);
	assert.deepEqual(calls, [{ name: "t3_thread_list", arguments: { limit: 5 } }], "the call leaves with the stock name");
	const output = ((request3.input ?? []) as InputItem[]).find((item) => item.type === "function_call_output" && item.call_id === "call_t");
	assert.match(JSON.stringify(output?.output), /thread-list-witness/, "ThroughLine's answer reaches the model");
});
