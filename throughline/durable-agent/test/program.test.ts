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
const MODEL = "gpt-6.1-sol";
const PI_PREAMBLE = "You are a coding assistant running inside pi";
const CUT_TEXT = "Counting before the cut: one two three four five six seven eight nine ten. ";

/**
 * The models.json shapes the Codex cases run against. The catalog row is where Codex threads are going: a
 * provider-level override that only points the installed catalog's openai-codex models at the endpoint, so they keep
 * their compat (additional_tools, tool search, mid-conversation system messages, grammar tools) and pi-ai declares
 * tools in 'changes' mode. The hand-defined row mirrors today's live ~/.pi/agent/models.json, which defines the Codex
 * models by hand with no compat, so pi-ai declares every tool at the top level ('none' mode).
 * REMOVAL CONDITION for the hand-defined row: delete it in the same change that deletes the hand-kept Codex list from
 * ~/.pi/agent/models.json, once the installed catalog carries gpt-6.1-terra (TQ-954).
 */
const AGENT_DIRS = [
	{ label: "catalog model", toolsMode: "changes", models: undefined },
	{
		label: "hand-defined model, live models.json until TQ-954",
		toolsMode: "none",
		models: [
			{ id: MODEL, name: "GPT-6.1-Sol", reasoning: true, input: ["text", "image"], contextWindow: 872000, maxTokens: 128000 },
		],
	},
] as const;
type AgentDirShape = (typeof AGENT_DIRS)[number];

// Two real descriptors copied from a live ThroughLine tools.json: one direct tool and one deferred behind tool_search.
const THREAD_LIST_SCHEMA = {
	type: "object",
	properties: {
		environmentId: { type: "string" },
		projectId: { type: "string" },
		allProjects: { type: "boolean" },
		statuses: {
			type: "array",
			items: {
				type: "string",
				enum: [
					"idle",
					"preparing",
					"queued",
					"starting",
					"running",
					"waiting",
					"completed",
					"interrupted",
					"failed",
					"cancelled",
					"rolled_back",
				],
			},
			maxItems: 10,
		},
		titleContains: { type: "string" },
		settled: { type: "boolean" },
		snoozed: { type: "boolean" },
		includeSubagents: { type: "boolean" },
		cursor: { type: "integer", minimum: 0 },
		limit: { type: "integer", minimum: 1, maximum: 100 },
	},
};
const THROUGHLINE_TOOLS: ToolDescriptor[] = [
	{
		name: "orchestrator_capabilities",
		description:
			"List providers, models, options, and runtime modes for `delegate_task`. Short list. `search` finds others. Any catalog model works.",
		inputSchema: { type: "object", properties: { environmentId: { type: "string" }, search: { type: "string" } } },
		readOnly: true,
	},
	{
		name: "t3_thread_list",
		description: "List threads newest first, in one project or with `allProjects`. Page with `cursor`.",
		inputSchema: THREAD_LIST_SCHEMA,
		readOnly: true,
	},
];

type StoredMessage = { role?: string; stopReason?: string; content?: unknown; toolCallId?: string };
type StoredEntry = { kind: string; model?: StoredMessage[] };
type InputItem = Record<string, unknown>;
type DeclaredTool = { name: string; parameters?: unknown };

/** A pi agent folder whose openai-codex provider points at the endpoint, in the given models.json shape. */
async function codexAgentDir(root: string, baseUrl: string, shape: AgentDirShape): Promise<string> {
	const dir = join(root, "agent");
	await mkdir(dir, { recursive: true });
	// pi-ai reads the account id from a JWT-shaped key and checks no signature, so the key is built here, unsigned.
	const claims = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
		"utf8",
	).toString("base64");
	const provider = {
		baseUrl,
		apiKey: `test.${claims}.test`,
		...(shape.models === undefined ? {} : { api: "openai-codex-responses", models: shape.models }),
	};
	await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { "openai-codex": provider } }));
	await writeFile(
		join(dir, "settings.json"),
		JSON.stringify({
			defaultProvider: "openai-codex",
			defaultModel: MODEL,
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

/** Tools declared in a request, wherever pi-ai put them: the top-level list, then each additional_tools input item. */
function declaredTools(body: CodexRequest): Map<string, DeclaredTool> {
	const items = (body.input ?? []) as InputItem[];
	const lists = [
		(body.tools ?? []) as DeclaredTool[],
		...items.filter((item) => item.type === "additional_tools").map((item) => item.tools as DeclaredTool[]),
	];
	return new Map(lists.flat().map((tool) => [tool.name, tool]));
}

for (const shape of AGENT_DIRS) {
	test(`Codex (${shape.label}): an answer cut by a kill after its approved tool finishes once on restart, without re-running the tool`, { timeout: 90_000 }, async () => {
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
		const agentDir = await codexAgentDir(cwd, endpoint.baseUrl, shape);
		const args = ["--store", store, "--agent", "codex-test", "--model", `openai-codex/${MODEL}`, "--runtime-mode", "approval-required"];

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
		// A drained program exits 0; only a kill leaves the in-flight request to the restart's interrupted-attempt path.
		assert.equal(await first.exited, null, "the first program was killed, not drained");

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
		const toolResults = entries
			.filter((entry) => entry.kind === "pi.tool-result")
			.flatMap((entry) => entry.model ?? [])
			.filter((message) => message.role === "toolResult");
		assert.equal(toolResults.length, 1, "one tool result in the store");
		assert.equal(firstQuestions.length, 1, "the first run asked one approval");
		assert.deepEqual(secondQuestions, [], "the answered approval is not asked again after the kill");
		assert.equal(toolResults[0]?.toolCallId, firstQuestions[0], "the approval is keyed by the stored tool call id");
		const answers = entries.flatMap((entry) => entry.model ?? []).filter((message) => message.role === "assistant");
		assert.equal(answers.filter((message) => message.stopReason === "aborted").length, 1, "one aborted answer");
		assert.equal(answers.filter((message) => message.stopReason === "stop").length, 1, "one completed answer");
		assert.equal(answers.at(-1)?.stopReason, "stop");
		assert.match(JSON.stringify(answers.at(-1)?.content), /END OF ANSWER\./);

		assert.equal(endpoint.posts.length, 3, "the cut request is retried once, over SSE");
		const [request1, cut, retried] = endpoint.posts as [CodexRequest, CodexRequest, CodexRequest];
		assert.equal(request1.model, MODEL);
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
	});

	test(`Codex (${shape.label}): a ThroughLine tool loaded by tool_search is declared with its real schema and its answer reaches the model`, { timeout: 60_000 }, async () => {
		const { store, cwd } = await fresh();
		const toolsFile = join(cwd, "tools.json");
		await writeFile(toolsFile, JSON.stringify(THROUGHLINE_TOOLS));
		const endpoint = await startCodexEndpoint([
			{ events: codexResponse("resp_1", functionCallItem(0, "call_s", "fc_s", "tool_search", { query: "t3_thread_list list threads" })) },
			{ events: codexResponse("resp_2", functionCallItem(0, "call_t", "fc_t", "throughline__t3_thread_list", { limit: 5 })) },
			{ events: codexResponse("resp_3", messageItem(0, "msg_3", ["done"])) },
		]);
		after(() => endpoint.close());
		const agentDir = await codexAgentDir(cwd, endpoint.baseUrl, shape);
		// No --model: the program starts the settings default, as ThroughLine's 'Pi default' does.
		const program = startCodexProgram(cwd, agentDir, [
			"--store",
			store,
			"--agent",
			"codex-tools",
			"--runtime-mode",
			"full-access",
			"--tools",
			toolsFile,
		]);
		program.onToolCall((call) => {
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
		const input1 = (request1.input ?? []) as InputItem[];
		const input2 = (request2.input ?? []) as InputItem[];
		assert.equal(request1.model, MODEL, "without --model the settings default model starts");
		assert.ok(declaredTools(request1).has("tool_search"));
		assert.ok(declaredTools(request1).has("throughline__orchestrator_capabilities"), "direct ThroughLine tools are offered upfront");
		assert.ok(!declaredTools(request1).has("throughline__t3_thread_list"), "deferred tools wait for tool_search");
		assert.deepEqual(
			declaredTools(request2).get("throughline__t3_thread_list")?.parameters,
			THREAD_LIST_SCHEMA,
			"the loaded tool is declared with ThroughLine's schema",
		);
		// The prompt cache is why pi-ai uses 'changes' mode: a tool load appends to the input and changes nothing before it.
		assert.deepEqual(input2.slice(0, input1.length), input1, "request 2 starts with request 1's input unchanged");
		if (shape.toolsMode === "changes") {
			assert.equal((request1.tools ?? []).length, 0, "no top-level tools in 'changes' mode");
			assert.equal((request2.tools ?? []).length, 0);
			const loaded = input2
				.slice(input1.length)
				.filter((item) => item.type === "additional_tools")
				.flatMap((item) => item.tools as DeclaredTool[]);
			assert.ok(
				loaded.some((tool) => tool.name === "throughline__t3_thread_list"),
				"the loaded tool arrives in an additional_tools item after the earlier input",
			);
		} else {
			assert.ok(
				((request2.tools ?? []) as DeclaredTool[]).some((tool) => tool.name === "throughline__t3_thread_list"),
				"in 'none' mode the loaded tool joins the top-level list",
			);
		}
		const output = ((request3.input ?? []) as InputItem[]).find((item) => item.type === "function_call_output" && item.call_id === "call_t");
		assert.match(JSON.stringify(output?.output), /thread-list-witness/, "ThroughLine's answer reaches the model");
	});
}


// Behavior check, Nov 8, 2026: the approval half of the done test on a Codex model. A question still open when the
// program is killed comes back after the restart under the same key, an accepted call runs once, and a declined call
// is blocked with ThroughLine's decline text, which reaches the model as the call's output.
test("Codex (catalog model): an approval open at a kill is asked again with the same key; accept runs once, decline reaches the model", { timeout: 90_000 }, async () => {
	const { store, cwd } = await fresh();
	const endpoint = await startCodexEndpoint([
		{
			events: codexResponse("resp_1", [
				...functionCallItem(0, "call_b", "fc_b", "bash", { command: "echo approved >> proof.txt" }),
				...functionCallItem(1, "call_w", "fc_w", "write", { path: "declined.txt", content: "should not exist" }),
			]),
		},
		{ events: codexResponse("resp_2", messageItem(0, "msg_2", ["One ran, one was declined. ", "END OF ANSWER."])) },
	]);
	after(() => endpoint.close());
	const agentDir = await codexAgentDir(cwd, endpoint.baseUrl, AGENT_DIRS[0]);
	const args = ["--store", store, "--agent", "codex-approvals", "--model", `openai-codex/${MODEL}`, "--runtime-mode", "approval-required"];

	const first = startCodexProgram(cwd, agentDir, args);
	const firstQuestions: { key: string; tool: string }[] = [];
	first.onQuestion((question) => firstQuestions.push({ key: question.key, tool: question.tool }));
	await first.hello;
	const { submissionId } = (await first.call("submit", { content: "Run both.", requestId: "codex-approvals-1" })) as {
		submissionId: number;
	};
	await until("the first approval question", () => firstQuestions.length >= 1);
	await new Promise((resolve) => setTimeout(resolve, 1500));
	first.kill();
	assert.equal(await first.exited, null, "the first program was killed with the question open");

	const second = startCodexProgram(cwd, agentDir, args);
	const secondQuestions: { key: string; tool: string }[] = [];
	second.onQuestion((question) => {
		secondQuestions.push({ key: question.key, tool: question.tool });
		void second.call("answer", { key: question.key, answer: question.tool === "bash" ? "accept" : "decline" });
	});
	await second.hello;
	const settled = (await second.call("wait", { submissionId })) as { status: string };
	await second.call("drain");
	await second.exited;

	assert.equal(settled.status, "done");
	for (const asked of firstQuestions) {
		assert.ok(
			secondQuestions.some((question) => question.key === asked.key && question.tool === asked.tool),
			`the open question for ${asked.tool} is asked again under the same key`,
		);
	}
	assert.ok(secondQuestions.some((question) => question.tool === "bash"));
	assert.ok(secondQuestions.some((question) => question.tool === "write"));
	assert.equal(new Set(secondQuestions.map((question) => question.key)).size, secondQuestions.length, "each question asked once after the restart");
	assert.equal(await readFile(join(cwd, "proof.txt"), "utf8"), "approved\n", "the accepted command ran once");
	await assert.rejects(readFile(join(cwd, "declined.txt"), "utf8"), "the declined write did not run");
	assert.equal(endpoint.posts.length, 2);
	const input = ((endpoint.posts[1] as CodexRequest).input ?? []) as InputItem[];
	const declined = input.find((item) => item.type === "function_call_output" && item.call_id === "call_w");
	assert.match(JSON.stringify(declined?.output), /write was declined in ThroughLine\./, "the decline reaches the model");
	const ran = input.find((item) => item.type === "function_call_output" && item.call_id === "call_b");
	assert.ok(ran, "the accepted call's output reaches the model");
});
