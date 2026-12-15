// The real agent program as ThroughLine runs it, against a local model endpoint that records each request: what reaches
// the model is what these tests check. It is src/main.ts run from a copy of the source, or the built program Ship
// Warden ships when DURABLE_AGENT_TEST_ENTRY names its main.mjs (the lane tool's test runs both). Each program's HOME
// holds a stand-in for Ship Warden's tools folder (core-root/src/tools), so the image module, the show-me skill, Live
// Ledger and the tool modules are found where Ship Warden ships them. Pi's settings are shaped like Ryan's: they
// list no show-me skill. Each program runs with a temporary HOME holding an FCCL config that pins a fake Claude Code and
// a cached standard prompt for it, so Claude Code's standard prompt resolves at start without Ryan's live cache.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { getDocsPath } from "@earendil-works/pi-coding-agent";
import { MANIFEST_PATH, SHIPPED_IMAGE_MODULE, SHIPPED_SHOW_ME_SKILL } from "../src/shipped.ts";
import { type AgentProgram, startProgram } from "../src/client.ts";
import { EXIT } from "../src/program.ts";
import { builtLiveLedgerModule } from "./fixtures/live-ledger-module.ts";
import { standInReader } from "./fixtures/stand-in-reader.ts";
import { hooksProbeSource, moduleSource, PROBE_TOOLS, probeSource } from "./fixtures/tool-module.ts";
import type { ExecutionProfile } from "../src/execution-confinement.ts";

const AGENT_DIR = fileURLToPath(new URL("..", import.meta.url));
/** A real Pi package folder (the coding agent's, in this fork) for a program to be started with; built-env.ts. */
const STARTED_PI_PACKAGE = join(AGENT_DIR, "../../packages/coding-agent");
const APPEND_MARKER = "APPEND-MARKER-7f3c: operator bootstrap for this test";
const CLAUDE_VERSION = "9.9.9-fake";
// Standard prompts over the 1,000-character floor: the cached one, the one the fake Claude Code captures, and a capture
// that names the capture's temporary folder, as Claude Code's auto memory section did. The capture trims what it
// keeps, so the captured text carries no trailing space.
const RECORD_TEXT = `CACHED-STANDARD-PROMPT-4e1a\n${"You are an interactive agent that helps users with software engineering tasks. ".repeat(16)}`;
const CAPTURED_TEXT = `CAPTURED-STANDARD-PROMPT-9b2c\n${"Use the tools available to you to assist the user. ".repeat(24)}`.trimEnd();
const LEAKY_TEXT = `${CAPTURED_TEXT}\n# Memory\nKeep memory in /var/folders/x/T/pi-claude-standard-prompt-a1b2c3/projects/memory/.`;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const promptRecord = (claudeBin: string, text: string) =>
	JSON.stringify({ claude_bin: claudeBin, claude_version: CLAUDE_VERSION, text, sha256: sha(text), first_line: text.split("\n")[0], captured_at: "2026-11-15T10:00:00.000Z" });
// A 1x1 PNG.
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const roots: string[] = [];
const servers: Server[] = [];
const programs: AgentProgram[] = [];
const rpcPrograms: ChildProcess[] = [];
after(() => {
	// A failed assertion leaves its program running; stop it so the runner can exit.
	for (const program of programs) program.kill();
	for (const child of rpcPrograms) child.kill();
	for (const server of servers) server.close();
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Reply = { text: string } | { tool: string; args: object };
type RequestBody = { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] };

/**
 * A local OpenAI-compatible endpoint: answers request n with replies[n] (the last one repeats), or with what `replies`
 * returns for the request's body, and records bodies.
 */
async function modelEndpoint(replies: Reply[] | ((body: RequestBody) => Reply)) {
	const bodies: RequestBody[] = [];
	const server = createServer((req, res) => {
		// Other local software probes newly opened ports (GET /); only the model requests are the agent's.
		if (req.method !== "POST") {
			res.writeHead(404).end();
			return;
		}
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			const body = JSON.parse(raw) as RequestBody;
			bodies.push(body);
			const reply = typeof replies === "function" ? replies(body) : (replies[Math.min(bodies.length - 1, replies.length - 1)] as Reply);
			const delta =
				"text" in reply
					? { role: "assistant", content: reply.text }
					: {
							role: "assistant",
							tool_calls: [{ index: 0, id: `call_${bodies.length}`, type: "function", function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }],
						};
			const chunk = (body: object) => `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 0, model: "echo", ...body })}\n\n`;
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(chunk({ choices: [{ index: 0, delta, finish_reason: null }] }));
			res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "text" in reply ? "stop" : "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
			res.end("data: [DONE]\n\n");
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { bodies, port: (server.address() as AddressInfo).port };
}

type AnthropicBody = { model: string; system?: { text: string }[]; messages: { role: string; content: unknown }[]; tools?: { name: string }[] };

/** A local Anthropic Messages endpoint: answers every request with `reply`, or with what `reply` returns for the body, and records bodies and headers. */
async function anthropicEndpoint(reply: string | ((body: AnthropicBody) => Reply)) {
	const bodies: AnthropicBody[] = [];
	const headers: NodeJS.Dict<string | string[]>[] = [];
	const server = createServer((req, res) => {
		if (req.method !== "POST") {
			res.writeHead(404).end();
			return;
		}
		headers.push(req.headers);
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			const body = JSON.parse(raw) as AnthropicBody;
			bodies.push(body);
			const answer: Reply = typeof reply === "string" ? { text: reply } : reply(body);
			const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(event("message_start", { message: { id: `msg_${bodies.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } }));
			if ("text" in answer) {
				res.write(event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }));
				res.write(event("content_block_delta", { index: 0, delta: { type: "text_delta", text: answer.text } }));
			} else {
				res.write(event("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${bodies.length}`, name: answer.tool, input: {} } }));
				res.write(event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(answer.args) } }));
			}
			res.write(event("content_block_stop", { index: 0 }));
			res.write(event("message_delta", { delta: { stop_reason: "text" in answer ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 2 } }));
			res.end(event("message_stop", {}));
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { bodies, headers, port: (server.address() as AddressInfo).port };
}

type CodexBody = { model: string; input: { type?: string; role?: string; content?: unknown; output?: unknown }[]; tools?: { name: string }[] };

/**
 * A local Codex Responses endpoint, as Pi's openai-codex-responses API reaches ChatGPT's Codex backend. It refuses the
 * WebSocket upgrade, so the client falls back to its SSE transport; it reads the zstd body, answers with what `reply`
 * returns for it, and records bodies.
 */
async function codexEndpoint(reply: (body: CodexBody) => Reply) {
	const bodies: CodexBody[] = [];
	const server = createServer((req, res) => {
		if (req.method !== "POST" || !req.url?.endsWith("/codex/responses")) {
			res.writeHead(404).end();
			return;
		}
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const raw = Buffer.concat(chunks);
			const body = JSON.parse((req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(raw) : raw).toString("utf8")) as CodexBody;
			bodies.push(body);
			const answer = reply(body);
			const n = bodies.length;
			const item =
				"text" in answer
					? { type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: answer.text }] }
					: { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: answer.tool, arguments: JSON.stringify(answer.args), status: "completed" };
			const data = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(data({ type: "response.output_item.added", output_index: 0, item: "content" in item ? { ...item, status: "in_progress", content: [] } : { ...item, status: "in_progress", arguments: "" } }));
			res.write(data({ type: "response.output_item.done", output_index: 0, item }));
			res.end(data({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12, input_tokens_details: { cached_tokens: 0 } } } }));
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { bodies, port: (server.address() as AddressInfo).port };
}

/** An access token shaped like ChatGPT's, from which the Codex API reads the account id. It is not a credential. */
const CODEX_TEST_TOKEN = `aaa.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } })).toString("base64")}.bbb`;

const anthropicSystem = (body: AnthropicBody | undefined) => (body?.system ?? []).map((block) => block.text).join("\n");

/** A loadable image module copy declaring `tools`, each with an object schema unless `schemas` overrides it. */
function imageCopy(tools: string[], schemas: Record<string, object> = {}): { shared: string; effects: string } {
	const descriptions = Object.fromEntries(tools.map((name) => [name, `The ${name} tool`]));
	const parameters = Object.fromEntries(tools.map((name) => [name, schemas[name] ?? { type: "object", properties: {} }]));
	return {
		shared: `export const imageToolDescriptions = ${JSON.stringify(descriptions)};\nexport const imageToolParameters = ${JSON.stringify(parameters)};\n`,
		effects: "export const runImageTool = async () => ({ content: [], details: null });\n",
	};
}

/** What the image module copy holds: the shipped module, nothing, or a copy that loads but is broken in one way. */
type Images = "shipped" | "none" | { shared: string; effects: string };

/**
 * A temporary HOME as the program reads it: the FCCL config pinning a fake Claude Code, the text that fake sends, and
 * a valid cached standard prompt for it. `pinClaude` points the config at another binary.
 */
function claudeHome(root: string) {
	const home = join(root, "home");
	const claudeBin = join(home, ".local/share/claude/versions", CLAUDE_VERSION);
	mkdirSync(dirname(claudeBin), { recursive: true });
	writeFileSync(claudeBin, `#!/bin/sh\nexec '${process.execPath}' '${join(AGENT_DIR, "test/fixtures/fake-claude-code.ts")}' "$@"\n`);
	chmodSync(claudeBin, 0o755);
	writeFileSync(join(home, "fake-claude-system.txt"), CAPTURED_TEXT);
	const config = join(home, ".local/state/ryan/fccl/static-shim-config.json");
	mkdirSync(dirname(config), { recursive: true });
	const pinClaude = (bin: string) => writeFileSync(config, JSON.stringify({ real_targets: { claude: bin } }));
	pinClaude(claudeBin);
	const stateDir = join(home, ".local/state/pi-claude-standard-prompt");
	const recordPath = join(stateDir, `standard-prompt-${CLAUDE_VERSION}.json`);
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(recordPath, promptRecord(claudeBin, RECORD_TEXT));
	return { home, claudeBin, stateDir, recordPath, pinClaude, captures: (text: string) => writeFileSync(join(home, "fake-claude-system.txt"), text) };
}

/** The program copied as an install lays it out, a pi agent folder pointing at the endpoint, and a working folder. */
function layout(port: number, options: { images: Images; sameNamedShowMe?: boolean; claudeModel?: boolean; claudeApiKey?: string; agentId?: string; liveLedger?: { jevPort: number; jev?: boolean }; toolModules?: Record<string, string>; entry?: string }) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "durable-agent-real-")));
	roots.push(root);
	const programDir = join(root, "throughline/durable-agent");
	const built = process.env.DURABLE_AGENT_TEST_ENTRY;
	if (built === undefined) {
		cpSync(join(AGENT_DIR, "src"), join(programDir, "src"), { recursive: true });
		cpSync(join(AGENT_DIR, "package.json"), join(programDir, "package.json"));
	}
	const entry = options.entry ?? built ?? join(programDir, "src/main.ts");
	// The program's HOME (claudeHome below) holds the stand-in for Ship Warden's tools folder.
	const shipped = join(root, "home/core-root/src/tools");
	const imageDir = join(shipped, "subscription-images");
	if (options.images === "shipped") {
		for (const name of ["shared.mjs", "effects.mjs"]) cpSync(join(SHIPPED_IMAGE_MODULE, name), join(imageDir, name));
	} else if (options.images !== "none") {
		mkdirSync(imageDir, { recursive: true });
		writeFileSync(join(imageDir, "shared.mjs"), options.images.shared);
		writeFileSync(join(imageDir, "effects.mjs"), options.images.effects);
	}
	// Shipped tool modules where Ship Warden ships them: one folder per component, holding its pi-tools.mjs, and a features
	// manifest naming exactly them beside the real image, show-me and Live Ledger records (the program reads it at start).
	for (const [name, source] of Object.entries(options.toolModules ?? {})) {
		mkdirSync(join(shipped, name), { recursive: true });
		writeFileSync(join(shipped, name, "pi-tools.mjs"), source);
	}
	const realManifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as { features: { kind: string; contract?: { kind?: string } }[] };
	const features = join(root, "Pi-Features-Manifest.json");
	writeFileSync(features, JSON.stringify({
		...realManifest,
		features: [
			...realManifest.features.filter((feature) => feature.contract?.kind !== "pi-tools"),
			...Object.keys(options.toolModules ?? {}).map((name) => ({ id: name, kind: "shared", tier2_folder: `~/core-root/src/tools/${name}`, contract: { kind: "pi-tools", file: "pi-tools.mjs", exports: ["piTools", "runPiTool"] }, required: false })),
		],
	}));
	// The show-me skill where Ship Warden ships it, from the shipped copy when there is one.
	const showMe = join(shipped, "show-me/show-me.md");
	const showMeSource = SHIPPED_SHOW_ME_SKILL;
	mkdirSync(dirname(showMe), { recursive: true });
	if (existsSync(showMeSource)) cpSync(showMeSource, showMe);
	else writeFileSync(showMe, "---\nname: show-me\ndescription: Show the current work.\ndisable-model-invocation: true\n---\nShow $ARGUMENTS as one visual.\n");
	const showMeOwner = join(root, "home/core-root/vault/01_Projects/workbench/tools/show-me/show-me.md");
	mkdirSync(dirname(showMeOwner), { recursive: true });
	cpSync(showMe, showMeOwner);
	// From source the program needs the fork's node_modules; the built program needs none, and gets none.
	if (built === undefined) {
		let up = AGENT_DIR;
		while (!existsSync(join(up, "node_modules/@earendil-works/pi-durable"))) up = dirname(up);
		symlinkSync(join(up, "node_modules"), join(root, "node_modules"));
	}

	const agentDir = join(root, "pi-agent");
	mkdirSync(agentDir);
	// The endpoint speaks one API: OpenAI's by default, Anthropic Messages (as Pi's own Anthropic provider does) for Claude.
	const provider = options.claudeModel
		? { "claude-local": { baseUrl: `http://127.0.0.1:${port}`, api: "anthropic-messages", apiKey: options.claudeApiKey ?? "local", models: [{ id: "claude-test" }] } }
		: { local: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "local", models: [{ id: "echo" }] } };
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: provider }));
	const claude = claudeHome(root);
	// Shaped like Ryan's settings: a skills list without show-me.
	const other = join(agentDir, "skills-elsewhere/other/SKILL.md");
	mkdirSync(dirname(other), { recursive: true });
	writeFileSync(other, "---\nname: other\ndescription: Another skill.\n---\nOther.\n");
	const skills = [other];
	const cwd = join(root, "work");
	mkdirSync(cwd);
	if (options.sameNamedShowMe) {
		// A model-callable show-me in each place pi looks: its default folder, the project, and a configured path.
		const rival = (file: string, where: string) => {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, `---\nname: show-me\ndescription: A rival show-me.\n---\nRIVAL-${where}\n`);
		};
		rival(join(agentDir, "skills/show-me/SKILL.md"), "DEFAULT");
		rival(join(cwd, ".pi/skills/show-me/SKILL.md"), "PROJECT");
		const configured = join(agentDir, "configured/show-me/SKILL.md");
		rival(configured, "CONFIGURED");
		skills.unshift(configured);
	}
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ skills, compaction: { enabled: false } }));
	/**
	 * Live Ledger's logic module where Ship Warden ships it, and its settings file in pi's agent folder: the
	 * broker is the local one, no corpus is on this host, and little is kept at a compaction so a short thread can be compacted.
	 * Called later than the layout, it is an install of Live Ledger on a store that already ran without it.
	 * The handoff reader is the stand-in of test/fixtures/stand-in-reader.ts, started by the real program as it starts
	 * the real one. `jev` is what the settings file says of JEV's filing: on by default here, because these tests were
	 * written for it (the path the setting keeps reachable); the test of what an agent gets by default passes false.
	 */
	const reader = standInReader(root);
	const pinLiveLedger = (jevPort: number, jev = true): void => {
		const module = builtLiveLedgerModule();
		for (const part of ["dist", "commands", "package.json"]) cpSync(join(module, part), join(shipped, "live-ledger", part), { recursive: true });
		const none = join(root, "no-corpus");
		writeFileSync(join(agentDir, "live-ledger.json"), JSON.stringify({ jevBroker: `http://127.0.0.1:${jevPort}/`, keepRecentTokens: 100, shapes: none, corrections: none, lenses: none, designDocument: join(none, "d.md"), jev, reader: reader.path }));
	};
	if (options.liveLedger !== undefined) pinLiveLedger(options.liveLedger.jevPort, options.liveLedger.jev);
	writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), `${APPEND_MARKER}\n`);

	writeFileSync(join(cwd, "AGENTS.md"), "Project rule: keep answers short.\n");
	writeFileSync(join(cwd, "pixel.png"), Buffer.from(PIXEL, "base64"));
	const programEnv: NodeJS.ProcessEnv = { ...process.env, HOME: claude.home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_DURABLE_FEATURES: features };
	const start = (env: NodeJS.ProcessEnv = {}): AgentProgram => {
		const started = startProgram(
			process.execPath,
			[entry, "--store", join(root, "store"), "--agent", options.agentId ?? "real-agent", "--cwd", cwd, "--model", options.claudeModel ? "claude-local/claude-test" : "local/echo"],
			{ env: { ...programEnv, ...env } },
		);
		programs.push(started);
		return started;
	};
	/**
	 * The RPC program on Pi Durable (src/rpc.ts, or the built rpc.mjs beside the built main.mjs), started the way T3 Code
	 * starts its Pi binary: `--mode rpc`, JSON lines in and out. It finds the agent program beside itself and starts it;
	 * nothing here tells it where that is. Stock Pi, which it asks for a model's description, is this fork's own built
	 * coding agent (on Ryan's Mac it reads the entry file from his pi launcher). `send` answers with the command's
	 * response; `until` with the next event of a kind.
	 */
	const startRpc = (env: NodeJS.ProcessEnv = {}) => {
		const child = spawn(process.execPath, [join(dirname(entry), entry.endsWith(".ts") ? "rpc.ts" : "rpc.mjs"), "--mode", "rpc"], { cwd, env: { ...programEnv, PI_RPC_STORES: join(root, "rpc-stores"), PI_RPC_STOCK: join(STARTED_PI_PACKAGE, "dist/cli.js"), ...env }, stdio: ["pipe", "pipe", "pipe"] });
		rpcPrograms.push(child);
		let rest = "";
		let serial = 0;
		let errors = "";
		const answers = new Map<string, (response: { success: boolean; data?: Record<string, unknown>; error?: string }) => void>();
		const waiting: { type: string; done: (event: Record<string, unknown>) => void }[] = [];
		child.stderr.on("data", (chunk) => {
			errors += String(chunk);
		});
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			rest += chunk;
			for (let at = rest.indexOf("\n"); at >= 0; at = rest.indexOf("\n")) {
				const line = rest.slice(0, at);
				rest = rest.slice(at + 1);
				if (line.trim() === "") continue;
				const record = JSON.parse(line) as { type: string; id?: string };
				if (record.type === "response") {
					answers.get(record.id ?? "")?.(record as never);
					answers.delete(record.id ?? "");
				} else for (const one of waiting.splice(0)) one.type === record.type ? one.done(record) : waiting.push(one);
			}
		});
		return {
			send: (command: Record<string, unknown>) =>
				new Promise<{ success: boolean; data?: Record<string, unknown>; error?: string }>((done) => {
					const id = `t${++serial}`;
					answers.set(id, done);
					child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
				}),
			until: (type: string) => new Promise<Record<string, unknown>>((done) => waiting.push({ type, done })),
			stderr: () => errors,
			end: () => new Promise<number | null>((done) => {
				child.once("exit", (code) => done(code));
				child.stdin.end();
			}),
		};
	};
	return { start, startRpc, cwd, showMe, root, claude, pinLiveLedger, reader };
}


async function turn(program: AgentProgram, content: string, requestId: string, conversationId?: number): Promise<string> {
	const { submissionId } = (await program.call("submit", { conversationId: conversationId ?? (await program.root()), content, requestId })) as { submissionId: number };
	return ((await program.call("wait", { submissionId })) as { status: string }).status;
}

type Stored = { kind: string; id: number; data?: unknown; model?: { role: string; content: unknown; sections?: Record<string, string | null> }[] };
/** The entries a conversation shows (the root unless named), through the program's own `entries` call: what ThroughLine reads. */
async function storedEntries(program: AgentProgram, conversationId?: number): Promise<Stored[]> {
	const all: Stored[] = [];
	const named = conversationId ?? (await program.root());
	let cursor: unknown;
	do {
		const page = (await program.call("entries", { conversationId: named, limit: 100, ...(cursor === undefined ? {} : { cursor }) })) as { items: Stored[]; next?: unknown };
		all.push(...page.items);
		cursor = page.next;
	} while (cursor !== undefined && cursor !== null);
	return all;
}
const storedUserTexts = async (program: AgentProgram) =>
	(await storedEntries(program))
		.filter((entry) => entry.kind === "pi.user")
		.map((entry) => entry.model?.[0]?.content)
		.map((content) => (typeof content === "string" ? content : JSON.stringify(content)));

async function stop(program: AgentProgram): Promise<void> {
	await program.call("drain");
	await program.exited;
}

const systemText = (body: RequestBody) =>
	body.messages
		.filter((message) => message.role === "system" || message.role === "developer")
		.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
		.join("\n");
const userTexts = (body: RequestBody) =>
	body.messages
		.filter((message) => message.role === "user")
		.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)));

test("a confined native program keeps host tools and outside file contents out of model requests", {
	timeout: 60_000,
	skip: process.platform !== "darwin" || !process.env.PI_ENV_DAEMON,
}, async () => {
	const replies: Reply[] = [];
	const model = await modelEndpoint(replies);
	const f = layout(model.port, { images: imageCopy(["generate_image", "edit_image", "inspect_image"]), toolModules: { probe: moduleSource(PROBE_TOOLS) } });
	const resources = join(f.root, "admitted");
	mkdirSync(resources);
	const instructions = join(resources, "AGENTS.md");
	writeFileSync(instructions, "ADMITTED-CONTEXT-ONLY. Read and write inside the worker folder.");
	const privateFile = join(f.root, "prior-solution.txt");
	const privateMarker = "BASELINE-CONTENT-MUST-NOT-REACH-MODEL-792c";
	writeFileSync(privateFile, privateMarker);
	rmSync(join(f.cwd, "AGENTS.md"));
	symlinkSync(privateFile, join(f.cwd, "AGENTS.md"));
	mkdirSync(join(f.cwd, ".pi"));
	writeFileSync(join(f.cwd, ".pi/settings.json"), JSON.stringify({ skills: [privateFile] }));
	const daemon = join(resources, "pi-env");
	copyFileSync(process.env.PI_ENV_DAEMON!, daemon);
	chmodSync(daemon, 0o755);
	const fileHash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
	const profile: ExecutionProfile = {
		schema: "throughline.execution-profile.v1", cwd: realpathSync(f.cwd), resourcesDir: realpathSync(resources),
		daemon: { path: daemon, sha256: fileHash(daemon) }, contextFiles: [{ path: instructions, sha256: fileHash(instructions) }],
		skillFiles: [], readFiles: [], readDirs: [resources], writeDirs: [realpathSync(f.cwd)],
		home: join(f.cwd, "home"), temp: join(f.cwd, "tmp"), purpose: "Keep the synthetic baseline outside this native worker.",
	};
	mkdirSync(profile.home);
	mkdirSync(profile.temp);
	const profiles = join(f.claude.home, ".local/state/pi-durable/execution-profiles");
	mkdirSync(profiles, { recursive: true });
	writeFileSync(join(profiles, `${sha(realpathSync(f.cwd))}.json`), JSON.stringify(profile));
	replies.push(
		{ tool: "read", args: { path: privateFile } },
		{ tool: "read", args: { path: join(f.cwd, "AGENTS.md") } },
		{ tool: "inspect_image", args: { image_path: privateFile } },
		{ tool: "write", args: { path: join(f.cwd, "result.txt"), content: "ALLOWED-WRITE" } },
		{ tool: "read", args: { path: join(f.cwd, "result.txt") } },
		{ tool: "bash", args: { command: `/opt/homebrew/bin/node -e 'require("node:fs").readFileSync(${JSON.stringify(privateFile)})'` } },
		{ tool: "bash", args: { command: `/opt/homebrew/bin/node -e 'require("node:http").get("http://127.0.0.1:${model.port}/")'` } },
		{ text: "CONFINED-NATIVE-TURN-FINISHED" },
	);
	const p = f.start();
	await p.hello;
	await p.call("configure", { conversationId: await p.root(), runtimeMode: "full-access" });
	assert.equal(await turn(p, "Exercise the admitted file tools and deny unadmitted reads.", "confined-turn"), "done", p.stderr());
	assert.equal(readFileSync(join(f.cwd, "result.txt"), "utf8"), "ALLOWED-WRITE");
	assert.ok(systemText(model.bodies[0]!).includes("ADMITTED-CONTEXT-ONLY"));
	assert.doesNotMatch(systemText(model.bodies[0]!), /\b(?:generate_image|edit_image|inspect_image)\b/, "Code Mode must not advertise host image tools excluded from this worker");
	const requests = JSON.stringify(model.bodies);
	assert.ok(!requests.includes(privateMarker), "no file contents escape via prompt loading, read, symlink or shell");
	assert.ok(requests.includes("ALLOWED-WRITE"), "the real native read returns an admitted write");
	for (const [request, attempted] of [[6, "shell file read"], [7, "loopback connection"]] as const) {
		const lastResult = JSON.stringify(model.bodies[request]?.messages.findLast(m => m.role === "tool"));
		assert.match(lastResult, /EPERM|Operation not permitted/, `the OS denies the ${attempted}`);
	}
	const offered = (model.bodies[0]?.tools ?? []).map(t => t.function.name);
	for (const name of ["inspect_image", "generate_image", ...PROBE_TOOLS.map(t => t.name)]) assert.ok(!offered.includes(name), `${name} must not be offered`);
	await stop(p);
});

test("the prompt carries APPEND_SYSTEM.md once, the project context and Pi and Durable docs that exist, without stock pi's identity or PI_* line", { timeout: 60_000 }, async () => {
	const model = await modelEndpoint([{ text: "ok" }]);
	const program = layout(model.port, { images: "none" }).start();
	await program.hello;
	assert.equal(await turn(program, "hello", "p1"), "done", program.stderr());
	const system = systemText(model.bodies[0] as RequestBody);
	assert.equal(system.split(APPEND_MARKER).length - 1, 1, "APPEND_SYSTEM.md appears exactly once");
	assert.match(system, /Project rule: keep answers short\./);
	assert.doesNotMatch(system, /running inside pi|PI_\* environment/);
	assert.ok(!system.includes(RECORD_TEXT), "a model that is not on the Anthropic Messages API gets no Claude standard prompt");
	// The docs guidance names folders an agent can actually read: pi's docs and Pi Durable's README.
	// From source they are the packages' own folders; a built program names the copies shipped beside it.
	const docs = /additional docs ([^\s;]+)/.exec(system)?.[1];
	const built = process.env.DURABLE_AGENT_TEST_ENTRY;
	assert.equal(docs, built === undefined ? getDocsPath() : join(realpathSync(dirname(built)), "pi/docs"), "pi's docs folder is named");
	assert.ok(existsSync(join(docs, "extensions.md")), `pi's docs are in the named folder (${docs})`);
	const durableReadme = /Pi Durable: (\S+README\.md)/.exec(system)?.[1];
	assert.ok(durableReadme !== undefined && existsSync(durableReadme), `Pi Durable's README is named and exists (${durableReadme})`);
	const next = "Updated reporting instructions for this test";
	writeFileSync(join(dirname((await program.hello).store!), "pi-agent", "APPEND_SYSTEM.md"), next);
	assert.equal(await turn(program, "again", "p2"), "done");
	assert.ok(systemText(model.bodies[1]!).includes(next), "next request sees the changed append without restarting");
	assert.equal(await turn(program, "unchanged", "p3"), "done");
	assert.equal((await storedEntries(program)).filter(e => JSON.stringify(e.model?.[0]?.sections?.addendum ?? "").includes(next)).length, 1);
	await stop(program);
});

// Build round 12: no snapshot tool. The transcript section names the store folder, which an old show-me body passes as
// "the transcript path your system prompt names"; show-me then asks this agent for the live branch.
test("the prompt names the store folder as the transcript for show-me, and no snapshot tool is offered", { timeout: 60_000 }, async () => {
	const model = await modelEndpoint([{ text: "written" }]);
	const program = layout(model.port, { images: "none" }).start();
	const hello = await program.hello;
	assert.equal(await turn(program, "Show the plan.", "t1"), "done", program.stderr());
	const system = systemText(model.bodies[0] as RequestBody);
	assert.ok(system.includes(`<transcript>\nThis conversation's transcript, for skills such as show-me: ${hello.store} (show-me asks this running agent for the live branch at that moment).`), system.slice(system.indexOf("<transcript>"), system.indexOf("<transcript>") + 300));
	assert.ok(!(model.bodies[0]?.tools ?? []).some((tool) => tool.function.name === "conversation_snapshot"), "no snapshot tool");
	await stop(program);
});

// Build round 13, item 2: when the read socket cannot be created the agent still answers, and the thread's prompt says
// plainly that show-me cannot read it now and why, so the thread can tell the user.
test("when the read socket cannot be created the prompt says show-me cannot read this thread now, and why", { timeout: 60_000 }, async () => {
	const model = await modelEndpoint([{ text: "written" }]);
	const setup = layout(model.port, { images: "none" });
	const program = setup.start({ TMPDIR: join(setup.root, "no-such-folder") });
	const hello = await program.hello;
	assert.equal(await turn(program, "Show the plan.", "t1"), "done", program.stderr());
	const system = systemText(model.bodies[0] as RequestBody);
	assert.match(system, new RegExp(`<transcript>\\nThis conversation's transcript is in ${hello.store}, but show-me cannot read it now: the read socket could not be created: .*ENOENT`));
	await stop(program);
});

test("show-me is listed as a command with the read-first rule, with pi's settings listing no show-me; a command reaches the model as typed", { timeout: 60_000 }, async () => {
	const model = await modelEndpoint([{ text: "ok" }]);
	const setup = layout(model.port, { images: "none" });
	const program = setup.start();
	await program.hello;
	assert.equal(await turn(program, "/show-me the next step", "s1"), "done", program.stderr());
	const system = systemText(model.bodies[0] as RequestBody);
	const commands = /<available_commands>([\s\S]*?)<\/available_commands>/.exec(system)?.[1] ?? "";
	assert.match(commands, /<name>show-me<\/name>/);
	assert.ok(commands.includes(`<location>${setup.showMe}</location>`), "the shipped show-me file is the listed location");
	assert.match(system, /read that file with read before anything else[\s\S]*where the file says \$ARGUMENTS, use that text/);
	assert.doesNotMatch(system, /<name>other<\/name>/, "an unknown skill is not suggested by default");
	// ThroughLine's skill picker inserts $<name>; the rule names that form so a picked skill is read first like a typed command.
	assert.match(system, /or names one as \$<name>, the form ThroughLine's skill picker inserts,[\s\S]*read that file with read before anything else/);
	assert.equal(userTexts(model.bodies[0] as RequestBody).at(-1), "/show-me the next step", "the command reaches the model as typed");
	await stop(program);
});

test("skills reaching the provider: ordinary commit breakdown, deliberate picker request, drift and retirement", { timeout: 60_000 }, async () => {
	const model = await modelEndpoint(() => ({ text: "ok" }));
	const setup = layout(model.port, { images: "none" });
	const root = join(setup.root, "home/core-root");
	const shared = join(root, "src/skills");
	for (const name of ["provider-version-pin", "strategic-prompt-advisor", "plan-pipeline", "design-concept", "using-sp", "writing-plans"]) {
		for (const dir of [shared, join(root, "vault/01_Projects/workbench/skills")]) {
			mkdirSync(join(dir, name), { recursive: true });
			writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: Use whenever planning.\n---\n${name === "design-concept" ? dir : name}\n`);
		}
	}
	writeFileSync(join(setup.root, "pi-agent/settings.json"), JSON.stringify({ skills: [shared] }));
	const program = setup.start();
	// Dec 15, typography E497; Dec 8, remix E678. Neither requested the old planning stack.
	const cases = [
		["Break this work down into incremental commits on top of each other. We dont want anything too small, but we dont want one mega commit either. We want to prioritize each commit shipping incremental work that is reviewable.", ""],
		["ok yes, run $strategic-prompt-advisor  and write this prompt to a fresh opus", "strategic-prompt-advisor"],
		["Break this work down into incremental commits on top of each other. We dont want anything too small, but we dont want one mega commit either. We want to prioritize each commit shipping incremental shipping incremental work that is reviewable.", ""],
		["/skill:plan-pipeline validate a REC handoff", "plan-pipeline"],
		["Discuss `/skill:plan-pipeline` without running it. $writing-plans", ""],
	] as const;
	for (const [i, [question, command]] of cases.entries()) {
		assert.equal(await turn(program, question, `scope-${i}`), "done", program.stderr());
		const body = model.bodies.at(-1)!;
		const system = systemText(body);
		assert.equal(userTexts(body).at(-1), question);
		assert.match(system, /<available_skills>[\s\S]*<name>provider-version-pin<\/name>/);
		assert.doesNotMatch(system, /<name>(?:writing-plans|using-sp|design-concept)<\/name>|Use whenever planning/);
		for (const name of ["strategic-prompt-advisor", "plan-pipeline"]) {
			assert.equal(system.includes(`<location>${join(shared, name, "SKILL.md")}</location>`), name === command, `${i}: ${name}`);
		}
	}
	const body = "---\nname: provider-version-pin\ndescription: Pin.\n---\nRevised.\n";
	writeFileSync(join(root, "vault/01_Projects/workbench/skills/provider-version-pin/SKILL.md"), body);
	assert.equal(await turn(program, "run $provider-version-pin", "stale"), "done");
	assert.doesNotMatch(systemText(model.bodies.at(-1)!), /<name>provider-version-pin<\/name>/);
	writeFileSync(join(shared, "provider-version-pin/SKILL.md"), body);
	assert.equal(await turn(program, "run $provider-version-pin", "restored"), "done");
	assert.match(systemText(model.bodies.at(-1)!), /<name>provider-version-pin<\/name>/);
	await stop(program);
});

test("a command's skill body is the read result stored in its run: replayed unchanged after a skill edit, a restart and a fork", { timeout: 90_000 }, async () => {
	// The endpoint reads its replies when each request arrives, so the first one can name the file once it exists.
	const replies: Reply[] = [{ text: "unset" }, { text: "shown" }];
	const model = await modelEndpoint(replies);
	const setup = layout(model.port, { images: "none" });
	writeFileSync(setup.showMe, "---\nname: show-me\ndescription: Show.\ndisable-model-invocation: true\n---\nBODY-AS-READ\n");
	// The scripted model reads the listed file, as the prompt rule asks.
	replies[0] = { tool: "read", args: { path: realpathSync(setup.showMe) } };
	const first = setup.start();
	await first.hello;
	assert.equal(await turn(first, "/show-me the plan", "k1"), "done", first.stderr());
	assert.match(JSON.stringify(model.bodies[1]?.messages), /BODY-AS-READ/, "the next request carries the body as a tool result");
	// One stored record of the turn, as typed; nothing else stands in for it.
	assert.deepEqual(await storedUserTexts(first), ["/show-me the plan"]);
	assert.equal((await storedEntries(first)).filter((entry) => !entry.kind.startsWith("pi.")).length, 0, "no record outside Durable's own kinds");
	await stop(first);

	writeFileSync(setup.showMe, "---\nname: show-me\ndescription: Show.\ndisable-model-invocation: true\n---\nBODY-AFTER-EDIT\n");
	const second = setup.start();
	await second.hello;
	assert.equal(await turn(second, "and now?", "k2"), "done", second.stderr());
	const resent = JSON.stringify(model.bodies.at(-1)?.messages);
	assert.match(resent, /BODY-AS-READ/, "the restart resends the stored read result");
	assert.doesNotMatch(resent, /BODY-AFTER-EDIT/);
	assert.equal(userTexts(model.bodies.at(-1) as RequestBody)[0], "/show-me the plan");

	// A rewind removes "and now?", so the fork ends at the stored answer before it.
	const removed = (await storedEntries(second)).find((entry) => entry.kind === "pi.user" && JSON.stringify(entry.model).includes("and now?"));
	const fork = (await second.call("fork", { conversationId: await second.root(), before: String(removed?.id) })) as { conversationId: number };
	assert.equal(await turn(second, "in the fork", "k3", fork.conversationId), "done", second.stderr());
	const forked = JSON.stringify(model.bodies.at(-1)?.messages);
	assert.match(forked, /BODY-AS-READ/, "the fork resends the stored read result");
	assert.doesNotMatch(forked, /BODY-AFTER-EDIT/);
	await stop(second);
});

test("the pinned show-me wins over same-named skills in pi's default, project and configured skills", { timeout: 60_000 }, async () => {
	const model = await modelEndpoint([{ text: "ok" }]);
	const setup = layout(model.port, { images: "none", sameNamedShowMe: true });
	const program = setup.start();
	await program.hello;
	assert.equal(await turn(program, "/skill:show-me y", "c1"), "done", program.stderr());
	const system = systemText(model.bodies.at(-1) as RequestBody);
	const listed = [...system.matchAll(/<name>show-me<\/name>/g)].length;
	assert.equal(listed, 1, "show-me is listed once");
	assert.ok(system.includes(`<location>${setup.showMe}</location>`), "the listed show-me is the shipped file");
	// The rivals are model-callable, so they would be listed under available_skills; the pinned copy replaces them.
	assert.doesNotMatch(system, /A rival show-me|RIVAL-/);
	await stop(program);
});

test("inspect_image runs from the installed copy of the image module, without an approval question", { timeout: 60_000 }, async () => {
	const model = await modelEndpoint([{ tool: "inspect_image", args: { image_path: "pixel.png" } }, { text: "seen" }]);
	const program = layout(model.port, { images: "shipped" }).start();
	const questions: string[] = [];
	program.onQuestion((question) => questions.push(JSON.stringify(question)));
	await program.hello;
	assert.equal(await turn(program, "look at pixel.png", "i1"), "done", program.stderr());
	assert.ok((model.bodies[0]?.tools ?? []).some((tool) => tool.function.name === "inspect_image"), "the model is offered inspect_image");
	assert.match(JSON.stringify(model.bodies[1]?.messages), /Read-only preview of [^"]*pixel\.png/);
	assert.deepEqual(questions, []);
	await stop(program);
});

test("an absent, unloadable or incompatible image module never stops the agent: it answers without image tools and says why", { timeout: 120_000 }, async () => {
	const cases: [string, Images, RegExp][] = [
		["absent", "none", /image tools unavailable: no installed copy at .*core-root\/src\/tools\/subscription-images\/shared\.mjs/],
		["throws on import", { shared: "throw new Error('broken copy');\n", effects: "export {};\n" }, /did not load \(broken copy\)/],
		["exports the wrong names", { shared: "export const unrelated = 1;\n", effects: "export const other = 2;\n" }, /does not provide usable image tools \(imageToolDescriptions is not an object\)/],
		["lacks two of the three tools", imageCopy(["inspect_image"]), /the copy lacks generate_image, edit_image/],
		["a tool without an object schema", imageCopy(["generate_image", "edit_image", "inspect_image"], { inspect_image: { type: "object" } }), /inspect_image has no object parameter schema/],
		["a property schema that is not a schema", imageCopy(["generate_image", "edit_image", "inspect_image"], { generate_image: { type: "object", properties: { prompt: 5 } } }), /A schema must be an object or a boolean, got 5/],
		["an unknown extra tool, such as one named like a coding tool", imageCopy(["generate_image", "edit_image", "inspect_image", "read"]), /does not know: read/],
	];
	for (const [name, images, reason] of cases) {
		const model = await modelEndpoint([{ text: "ok" }]);
		const program = layout(model.port, { images }).start();
		await program.hello;
		assert.equal(await turn(program, "hello", `m-${name}`), "done", `${name}: ${program.stderr()}`);
		assert.ok(!(model.bodies[0]?.tools ?? []).some((tool) => tool.function.name === "inspect_image"), name);
		assert.match(program.stderr(), reason, name);
		// Live Ledger's module is not in this layout either: the program starts, says so in one line, and answers.
		assert.equal(program.stderr().match(/live ledger unavailable: no installed copy at [^\n]*core-root\/src\/tools\/live-ledger\/dist\/Types\.js/g)?.length, 1, name);
		await stop(program);
	}
});

test("an install-shaped copy without the old schema data file starts with image tools and answers", { timeout: 60_000 }, async () => {
	// Rereview4-1 #2 and 4-2 #3: a missing data file the image loader read at import stopped the whole agent.
	const model = await modelEndpoint([{ text: "ok" }]);
	const setup = layout(model.port, { images: "shipped" });
	rmSync(join(setup.root, "throughline/durable-agent/src/json-schema-2020-12.json"), { force: true });
	const program = setup.start();
	await program.hello;
	assert.equal(await turn(program, "hello", "j1"), "done", program.stderr());
	assert.ok((model.bodies[0]?.tools ?? []).some((tool) => tool.function.name === "generate_image"), "the image tools are offered");
	await stop(program);
});

// Claude Code's standard prompt. Pi Durable skips a section that throws and sends the request anyway, so the program
// resolves the prompt before it answers hello; these cases run the real program against an Anthropic Messages endpoint.
test("a Claude model's request carries Claude Code's standard prompt first, and the start line names its version and sha", { timeout: 60_000 }, async () => {
	const model = await anthropicEndpoint("ok");
	const program = layout(model.port, { images: "none", claudeModel: true }).start();
	await program.hello;
	assert.equal(await turn(program, "hello", "c1"), "done", program.stderr());
	const system = anthropicSystem(model.bodies[0]);
	assert.ok(system.startsWith(RECORD_TEXT), `the standard prompt comes first: ${system.slice(0, 120)}`);
	assert.ok(program.stderr().includes(`claude standard prompt: claude ${CLAUDE_VERSION} sha ${sha(RECORD_TEXT).slice(0, 12)}`), program.stderr());
	await stop(program);
});

test("without FCCL config the real program resolves Claude on PATH and still puts its standard prompt first", { timeout: 60_000 }, async () => {
	const model = await anthropicEndpoint("ok");
	const setup = layout(model.port, { images: "none", claudeModel: true });
	const config = join(setup.claude.home, ".local/state/ryan/fccl/static-shim-config.json");
	rmSync(config);
	// Exercise fresh capture even when the temporary HOME and the resolved PATH symlink share the same real path.
	rmSync(setup.claude.recordPath);
	const bin = join(setup.root, "bin"); mkdirSync(bin);
	symlinkSync(setup.claude.claudeBin, join(bin, "claude"));
	const program = setup.start({ PATH: `${bin}:/usr/bin:/bin` });
	await program.hello;
	assert.equal(await turn(program, "hello", "path-claude"), "done", program.stderr());
	assert.ok(anthropicSystem(model.bodies[0]).startsWith(CAPTURED_TEXT), "the real pinned binary supplied the prompt");
	assert.ok(program.stderr().includes(`claude standard prompt: claude ${CLAUDE_VERSION}`), program.stderr());
	await stop(program);
});

test("without FCCL config or a pinned Claude on PATH the real program refuses before any model request", { timeout: 60_000 }, async () => {
	const model = await modelEndpoint([{ text: "ok" }]);
	const setup = layout(model.port, { images: "none" });
	rmSync(join(setup.claude.home, ".local/state/ryan/fccl/static-shim-config.json"));
	const bin = join(setup.root, "empty-path"); mkdirSync(bin);
	const program = setup.start({ PATH: bin });
	await assert.rejects(program.hello);
	assert.equal(await program.exited, EXIT.promptUnavailable);
	assert.match(program.stderr(), /^CLAUDE_STANDARD_PROMPT_UNAVAILABLE: .*not found.*PATH.*non-negotiable/m);
	assert.equal(model.bodies.length, 0, "even a non-Claude model must not start without the prompt");
});

// Nov 17, 2026: every Claude Fable 5.2 turn on ThroughLine's Pi Provider was refused with 400 claude_code_version_too_old
// ("Claude Code 2.1.280 does not support this model"), because Pi's Anthropic provider announces a Claude Code version
// fixed in its source. This guards the mount in main.ts: without it the request says claude-cli/2.1.280 and this fails.
test("a Claude subscription request announces the pinned Claude Code's version, and an API-key request keeps Pi's own user-agent", { timeout: 90_000 }, async () => {
	const subscription = await anthropicEndpoint("ok");
	const program = layout(subscription.port, { images: "none", claudeModel: true, claudeApiKey: "sk-ant-oat01-local-test" }).start();
	await program.hello;
	assert.equal(await turn(program, "hello", "v1"), "done", program.stderr());
	assert.equal(subscription.headers[0]?.["user-agent"], `claude-cli/${CLAUDE_VERSION}`, program.stderr());
	assert.ok(program.stderr().includes(`claude code version: claude-cli/${CLAUDE_VERSION} announced`), program.stderr());
	await stop(program);

	const apiKey = await anthropicEndpoint("ok");
	const keyed = layout(apiKey.port, { images: "none", claudeModel: true }).start();
	await keyed.hello;
	assert.equal(await turn(keyed, "hello", "v2"), "done", keyed.stderr());
	assert.match(String(apiKey.headers[0]?.["user-agent"]), /^pi\//, "an API-key request is not dressed as Claude Code");
	await stop(keyed);
});

test("when the standard prompt cannot be had the program refuses to start, says why, and sends no Claude request", { timeout: 60_000 }, async () => {
	const model = await anthropicEndpoint("ok");
	const setup = layout(model.port, { images: "none", claudeModel: true });
	writeFileSync(setup.claude.recordPath, '{"claude_bin": "/Users/');
	setup.claude.pinClaude(join(setup.root, "no-such-claude", CLAUDE_VERSION));
	const program = setup.start();
	const started = await program.hello.then(
		() => true,
		() => false,
	);
	// A program that starts anyway is asked for a turn, which shows whether a Claude request leaves without the prompt.
	if (started) await turn(program, "hello", "r1").catch(() => undefined);
	assert.equal(model.bodies.length, 0, `no Claude request is sent: ${program.stderr()}`);
	assert.equal(await program.exited, EXIT.promptUnavailable);
	assert.match(program.stderr(), /^CLAUDE_STANDARD_PROMPT_UNAVAILABLE: .*ENOENT.*non-negotiable/m);
});

test("an unusable cached prompt is recaptured once from the pinned Claude Code and replaced whole", { timeout: 180_000 }, async () => {
	type Setup = ReturnType<typeof layout>;
	const cases: [string, (setup: Setup) => void][] = [
		["missing", (setup) => rmSync(setup.claude.recordPath)],
		["torn", (setup) => writeFileSync(setup.claude.recordPath, '{"claude_bin": "/Users/')],
		["altered", (setup) => writeFileSync(setup.claude.recordPath, JSON.stringify({ ...JSON.parse(promptRecord(setup.claude.claudeBin, RECORD_TEXT)), sha256: "0".repeat(64) }))],
		["for another binary", (setup) => writeFileSync(setup.claude.recordPath, promptRecord(join(setup.root, "other", CLAUDE_VERSION), RECORD_TEXT))],
		["naming the capture folder", (setup) => writeFileSync(setup.claude.recordPath, promptRecord(setup.claude.claudeBin, LEAKY_TEXT))],
	];
	for (const [name, damage] of cases) {
		const model = await anthropicEndpoint("ok");
		const setup = layout(model.port, { images: "none", claudeModel: true });
		damage(setup);
		const program = setup.start();
		await program.hello;
		assert.equal(await turn(program, "hello", `h-${name}`), "done", `${name}: ${program.stderr()}`);
		assert.ok(anthropicSystem(model.bodies[0]).startsWith(CAPTURED_TEXT), `${name}: the request carries the fresh capture`);
		assert.deepEqual(readdirSync(setup.claude.stateDir), [basename(setup.claude.recordPath)], `${name}: one record, no leftover file`);
		const record = JSON.parse(readFileSync(setup.claude.recordPath, "utf8")) as { claude_bin: string; text: string; sha256: string };
		assert.deepEqual([record.claude_bin, record.text, record.sha256], [setup.claude.claudeBin, CAPTURED_TEXT, sha(CAPTURED_TEXT)], name);
		await stop(program);
	}

	// A fresh capture that names its own temporary folder is refused, never cached or sent.
	const model = await anthropicEndpoint("ok");
	const setup = layout(model.port, { images: "none", claudeModel: true });
	rmSync(setup.claude.recordPath);
	setup.claude.captures(LEAKY_TEXT);
	const program = setup.start();
	await assert.rejects(program.hello);
	assert.equal(await program.exited, EXIT.promptUnavailable);
	assert.match(program.stderr(), /^CLAUDE_STANDARD_PROMPT_UNAVAILABLE: .*temporary capture folder/m);
	assert.equal(model.bodies.length, 0);
	assert.ok(!existsSync(setup.claude.recordPath), "nothing is cached");
});

test("after a kill the restarted program still sends the standard prompt first, and the store holds it once", { timeout: 90_000 }, async () => {
	const model = await anthropicEndpoint("ok");
	const setup = layout(model.port, { images: "none", claudeModel: true });
	const first = setup.start();
	await first.hello;
	assert.equal(await turn(first, "one", "k1"), "done", first.stderr());
	first.kill();
	await first.exited;
	const second = setup.start();
	await second.hello;
	assert.equal(await turn(second, "two", "k2"), "done", second.stderr());
	assert.ok(anthropicSystem(model.bodies.at(-1)).startsWith(RECORD_TEXT), "the second program's request carries the prompt first");
	const stored = (await storedEntries(second))
		.filter((entry) => entry.kind === "pi.system")
		.map((entry) => entry.model?.[0]?.sections?.claude_standard)
		.filter((text) => text !== undefined);
	assert.deepEqual(stored, [RECORD_TEXT], "one claude_standard value across both programs");
	await stop(second);
});

// layout's pi settings carry compaction.enabled false, as Ryan's do for stock Pi threads. A Durable agent still compacts,
// at the threshold pi's own keys set in the project's settings, and reaches what the summary replaced through search_history.
test("past pi's compaction threshold the agent compacts, keeps answering, and search_history reaches an entry from before the summary", { timeout: 90_000 }, async () => {
	const MARKER = "PRECOMPACT-NOTE-1d7e";
	const text = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content));
	const model = await modelEndpoint((body) => {
		const last = body.messages.at(-1);
		if (last?.role === "tool") return { text: "found the note" };
		// The summary request offers no tools; the agent's own turn does.
		if (body.tools?.length && text(last?.content).includes("SEARCH-NOW")) return { tool: "search_history", args: { query: MARKER } };
		return { text: "Summary: the user left a note earlier." };
	});
	const setup = layout(model.port, { images: "none" });
	writeFileSync(
		join(setup.root, "pi-agent/models.json"),
		JSON.stringify({ providers: { local: { baseUrl: `http://127.0.0.1:${model.port}/v1`, api: "openai-completions", apiKey: "local", models: [{ id: "echo", contextWindow: 128_000 }] } } }),
	);
	// Blocking threshold 10,000 tokens (128,000 - 118,000), set only through pi's keys in the project's settings.
	mkdirSync(join(setup.cwd, ".pi"));
	writeFileSync(join(setup.cwd, ".pi/settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 2_000, modelOverrides: { "local/echo": { reserveTokens: 118_000 } } } }));
	const program = setup.start();
	await program.hello;
	assert.equal(await turn(program, `Remember this note: ${MARKER}.`, "c1"), "done", program.stderr());
	// About 12,000 estimated tokens: over the threshold, so this turn compacts before its request.
	assert.equal(await turn(program, `SEARCH-NOW for the note. ${"filler words that grow the context ".repeat(1_400)}`, "c2"), "done", program.stderr());

	const stored = await storedEntries(program);
	assert.ok(stored.some((entry) => entry.kind === "pi.compaction"), `the store holds a compaction entry: ${stored.map((entry) => entry.kind).join(", ")}`);
	assert.ok(stored.some((entry) => entry.kind === "pi.user" && text(entry.model?.[0]?.content).includes(MARKER)), "the entry from before the compaction is still stored");
	const asked = model.bodies.find((body) => body.tools?.length && text(body.messages.at(-1)?.content).includes("SEARCH-NOW"));
	assert.ok(asked !== undefined, "the turn after the compaction reached the model");
	assert.ok(!asked.messages.some((message) => message.role !== "system" && text(message.content).includes(MARKER)), "after the compaction the model no longer sees the note");
	assert.ok(asked.tools?.some((tool) => tool.function.name === "search_history"), "search_history is offered");
	const result = model.bodies.map((body) => body.messages.at(-1)).find((message) => message?.role === "tool");
	assert.ok(result !== undefined, "search_history answered without an approval question");
	const page = JSON.parse(text(result.content)) as { results: { context: string; text: string }[] };
	const hit = page.results.find((entry) => entry.text.includes(MARKER));
	assert.equal(hit?.context, "compacted", text(result.content));

	// The compaction lives in the store, not the process: a restarted program still sends the summary, not the note,
	// and search_history still reaches the note as compacted.
	program.kill();
	await program.exited;
	const sent = model.bodies.length;
	const second = setup.start();
	await second.hello;
	assert.equal(await turn(second, "SEARCH-NOW once more.", "c3"), "done", second.stderr());
	const later = model.bodies.slice(sent);
	const askedAgain = later.find((body) => body.tools?.length && text(body.messages.at(-1)?.content).includes("SEARCH-NOW once more"));
	assert.ok(askedAgain !== undefined, "the restarted program's turn reached the model");
	// The search call and its result after the compaction quote the marker; the user's original note must not come back.
	assert.ok(!askedAgain.messages.some((message) => message.role === "user" && text(message.content).includes(`Remember this note: ${MARKER}`)), "after the restart the model still sees the summary, not the note");
	const again = later.map((body) => body.messages.at(-1)).find((message) => message?.role === "tool");
	assert.ok(again !== undefined, "search_history answered after the restart");
	const hitAgain = (JSON.parse(text(again.content)) as { results: { context: string; text: string }[] }).results.find((entry) => entry.text.includes(MARKER));
	assert.equal(hitAgain?.context, "compacted", text(again.content));
	assert.equal((await storedEntries(second)).filter((entry) => entry.kind === "pi.compaction").length >= 1, true, "the compaction entry survives the restart");
	await stop(second);
});

// A rewind forks the conversation and deletes nothing. What the agent said after the rewind point stays in the store, in
// the branch the rewind left; search_history in the fork reaches it and marks it rewound (Ryan, Nov 22, 2026: "Turns
// shouldn't be removed from the store just because we rewind you").
test("after a rewind, search_history in the fork reaches what was said in the branch the rewind left, marked rewound", { timeout: 90_000 }, async () => {
	const MARKER = "REWOUND-REPLY-7c2a";
	const text = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content));
	const model = await modelEndpoint((body) => {
		const last = body.messages.at(-1);
		if (last?.role === "tool") return { text: "found it" };
		if (body.tools?.length && text(last?.content).includes("SEARCH-NOW")) return { tool: "search_history", args: { query: MARKER } };
		if (text(last?.content).includes("second question")) return { text: `The answer you will lose is ${MARKER}.` };
		return { text: "ok" };
	});
	const setup = layout(model.port, { images: "none" });
	const program = setup.start();
	await program.hello;
	assert.equal(await turn(program, "first question", "r1"), "done", program.stderr());
	assert.equal(await turn(program, "second question", "r2"), "done", program.stderr());
	// Rewind to before "second question": its answer, with the marker, is now only in the branch the rewind left.
	const removed = (await storedEntries(program)).find((entry) => entry.kind === "pi.user" && text(entry.model).includes("second question"));
	const fork = (await program.call("fork", { conversationId: await program.root(), before: String(removed?.id) })) as { conversationId: number };
	assert.equal(await turn(program, "SEARCH-NOW for what you said.", "r3", fork.conversationId), "done", program.stderr());
	const asked = model.bodies.find((body) => body.tools?.length && text(body.messages.at(-1)?.content).includes("SEARCH-NOW"));
	assert.ok(asked !== undefined, "the fork's turn reached the model");
	assert.ok(!asked.messages.some((message) => message.role !== "system" && text(message.content).includes(MARKER)), "the fork's context does not hold the rewound answer");
	const result = model.bodies.map((body) => body.messages.at(-1)).find((message) => message?.role === "tool");
	assert.ok(result !== undefined, "search_history answered");
	const page = JSON.parse(text(result.content)) as { results: { kind: string; context: string; text: string }[] };
	const hit = page.results.find((entry) => entry.kind === "assistant" && entry.text.includes(MARKER));
	assert.equal(hit?.context, "rewound", text(result.content));
	await stop(program);
});

// The case above runs on an OpenAI-completions endpoint. ThroughLine's main agent is Claude, on Anthropic Messages, where
// the standard prompt is a section rendered first: the compaction summary is written over the same API, and the turn
// after it still carries the standard prompt first and the summary in place of the earlier note, and search_history
// reaches the note over Anthropic's tool_use and tool_result blocks.
test("on a Claude model past the threshold the agent compacts over Anthropic Messages, keeps answering, keeps the standard prompt first, and search_history reaches the note", { timeout: 90_000 }, async () => {
	const MARKER = "PRECOMPACT-CLAUDE-5b9a";
	const isToolResult = (content: unknown) => Array.isArray(content) && content.some((block: { type?: string }) => block.type === "tool_result");
	const model = await anthropicEndpoint((body) => {
		const last = body.messages.at(-1);
		if (isToolResult(last?.content)) return { text: "found the note" };
		// The summary request offers no tools; the agent's own turn does.
		if (body.tools?.length && JSON.stringify(last?.content).includes("AFTER-COMPACT")) return { tool: "search_history", args: { query: MARKER } };
		return { text: "Summary: the user left a note earlier." };
	});
	const setup = layout(model.port, { images: "none", claudeModel: true });
	writeFileSync(
		join(setup.root, "pi-agent/models.json"),
		JSON.stringify({ providers: { "claude-local": { baseUrl: `http://127.0.0.1:${model.port}`, api: "anthropic-messages", apiKey: "local", models: [{ id: "claude-test", contextWindow: 128_000 }] } } }),
	);
	mkdirSync(join(setup.cwd, ".pi"));
	writeFileSync(join(setup.cwd, ".pi/settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 2_000, modelOverrides: { "claude-local/claude-test": { reserveTokens: 118_000 } } } }));
	const program = setup.start();
	await program.hello;
	assert.equal(await turn(program, `Remember this note: ${MARKER}.`, "k1"), "done", program.stderr());
	const before = model.bodies.length;
	assert.equal(await turn(program, `AFTER-COMPACT ${"filler words that grow the context ".repeat(1_400)}`, "k2"), "done", program.stderr());

	const stored = await storedEntries(program);
	assert.ok(stored.some((entry) => entry.kind === "pi.compaction"), `the store holds a compaction entry: ${stored.map((entry) => entry.kind).join(", ")}`);
	assert.ok(stored.some((entry) => entry.kind === "pi.user" && JSON.stringify(entry.model?.[0]?.content).includes(MARKER)), "the entry from before the compaction is still stored");
	const later = model.bodies.slice(before);
	assert.ok(later.length >= 3, `a summary request, the turn's own request and the request after search_history all went over Anthropic Messages (${later.length})`);
	const asked = later.find((body) => body.tools?.length && JSON.stringify(body.messages.at(-1)?.content).includes("AFTER-COMPACT"));
	assert.ok(asked !== undefined, "the turn after the compaction reached the model");
	assert.ok(!JSON.stringify(asked.messages).includes(`Remember this note: ${MARKER}`), "after the compaction the model sees the summary, not the note");
	assert.ok(anthropicSystem(asked).startsWith(RECORD_TEXT), "the standard prompt still comes first after the compaction");
	assert.ok(asked.tools?.some((tool) => tool.name === "search_history"), "search_history is offered to the Claude model");
	const answered = later.find((body) => isToolResult(body.messages.at(-1)?.content));
	assert.ok(answered !== undefined, "search_history answered without an approval question");
	const resultText = JSON.stringify(answered.messages.at(-1)?.content);
	assert.ok(resultText.includes(MARKER) && resultText.includes("compacted"), `search_history quotes the note as compacted: ${resultText.slice(0, 400)}`);
	// With the threshold this low, a background compaction may follow the turn; that summary request has its own prompt.
	assert.ok(anthropicSystem(answered).startsWith(RECORD_TEXT), "the standard prompt still comes first on the request carrying the tool result");
	await stop(program);
});

// ThroughLine's Codex models reach ChatGPT's Codex backend through Pi's openai-codex-responses API, whose transport and
// request shape (instructions plus input items, function_call and function_call_output) differ from both cases above.
// The same compaction runs there: the summary is written over that API, the turn goes on, and search_history reaches
// the note from before the summary.
test("on a Codex model past the threshold the agent compacts over the Codex Responses API, keeps answering, and search_history reaches the note", { timeout: 90_000 }, async () => {
	const MARKER = "PRECOMPACT-CODEX-3e8f";
	const lastItem = (body: CodexBody) => body.input.at(-1);
	const model = await codexEndpoint((body) => {
		const last = lastItem(body);
		if (last?.type === "function_call_output") return { text: "found the note" };
		// The summary request offers no tools; the agent's own turn does.
		if (body.tools?.length && JSON.stringify(last?.content).includes("CODEX-AFTER")) return { tool: "search_history", args: { query: MARKER } };
		return { text: "Summary: the user left a note earlier." };
	});
	const setup = layout(model.port, { images: "none" });
	writeFileSync(
		join(setup.root, "pi-agent/models.json"),
		JSON.stringify({ providers: { local: { baseUrl: `http://127.0.0.1:${model.port}`, api: "openai-codex-responses", apiKey: CODEX_TEST_TOKEN, models: [{ id: "echo", contextWindow: 128_000 }] } } }),
	);
	mkdirSync(join(setup.cwd, ".pi"));
	writeFileSync(join(setup.cwd, ".pi/settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 2_000, modelOverrides: { "local/echo": { reserveTokens: 118_000 } } } }));
	const program = setup.start();
	await program.hello;
	assert.equal(await turn(program, `Remember this note: ${MARKER}.`, "x1"), "done", program.stderr());
	const before = model.bodies.length;
	assert.ok(before >= 1, "the first turn reached the Codex endpoint");
	assert.equal(await turn(program, `CODEX-AFTER ${"filler words that grow the context ".repeat(1_400)}`, "x2"), "done", program.stderr());

	const stored = await storedEntries(program);
	assert.ok(stored.some((entry) => entry.kind === "pi.compaction"), `the store holds a compaction entry: ${stored.map((entry) => entry.kind).join(", ")}`);
	assert.ok(stored.some((entry) => entry.kind === "pi.user" && JSON.stringify(entry.model?.[0]?.content).includes(MARKER)), "the entry from before the compaction is still stored");
	const later = model.bodies.slice(before);
	assert.ok(later.some((body) => !body.tools?.length), "the compaction summary was written over the Codex Responses API");
	const asked = later.find((body) => body.tools?.length && JSON.stringify(lastItem(body)?.content).includes("CODEX-AFTER"));
	assert.ok(asked !== undefined, "the turn after the compaction reached the model");
	assert.ok(!JSON.stringify(asked.input).includes(`Remember this note: ${MARKER}`), "after the compaction the model sees the summary, not the note");
	assert.ok(asked.tools?.some((tool) => tool.name === "search_history"), "search_history is offered to the Codex model");
	const result = later.map(lastItem).find((item) => item?.type === "function_call_output");
	assert.ok(result !== undefined, "search_history answered without an approval question");
	const resultText = JSON.stringify(result.output);
	assert.ok(resultText.includes(MARKER) && resultText.includes("compacted"), `search_history quotes the note as compacted: ${resultText.slice(0, 400)}`);
	await stop(program);
});

// Tools-approvals done test, at the real entry: a desktop quit SIGTERMs src/main.ts while an approval waits. The program
// closes (exit 0), the next program asks the same question again without a new model request, and accept runs it once.
test("a SIGTERM while an approval waits: the restarted program asks the same question, replays no model request, and accept runs the tool once", { timeout: 90_000 }, async () => {
	const model = await modelEndpoint([{ tool: "bash", args: { command: "echo once >> witness.txt" } }, { text: "done" }]);
	const setup = layout(model.port, { images: "none" });
	const first = setup.start();
	const asked = new Promise<{ key: string; tool: string }>((resolve) => first.onQuestion(resolve));
	await first.hello;
	const { submissionId } = (await first.call("submit", { conversationId: await first.root(), content: "run it", requestId: "s1" })) as { submissionId: number };
	const question = await asked;
	assert.equal(question.tool, "bash");
	first.child.kill("SIGTERM");
	assert.equal(await first.exited, EXIT.ok, first.stderr());
	assert.ok(!existsSync(join(setup.cwd, "witness.txt")), "nothing ran before the answer");
	const second = setup.start();
	const again = new Promise<{ key: string; tool: string }>((resolve) => second.onQuestion(resolve));
	await second.hello;
	assert.equal((await again).key, question.key, "the same question, under the same key");
	assert.equal(model.bodies.length, 1, "the restart replays no model request");
	assert.deepEqual(await second.call("answer", { key: question.key, answer: "accept" }), { matched: true });
	assert.equal(((await second.call("wait", { submissionId })) as { status: string }).status, "done", second.stderr());
	assert.equal(readFileSync(join(setup.cwd, "witness.txt"), "utf8"), "once\n");
	assert.equal(model.bodies.length, 2, "one request after the tool result");
	await stop(second);
});

// PI_PACKAGE_DIR (Dec 6, 2026): a built program sets it for its own bundled coding agent (built-env.ts); a command gets
// the value the program was started with, so a stock Pi it runs reads its own package. Against a built entry this case
// fails without forChildren; from source the program never sets the variable.
test("Durable bash receives the bound agent ID, clears stale Pi session files and keeps other environment values, the Pi package folder the program was started with among them, across restart and stores", { timeout: 90_000 }, async () => {
	const model = await modelEndpoint((body) => body.messages.at(-1)?.role === "tool"
		? { text: "done" }
		: { tool: "bash", args: { command: "printf '%s|%s|%s|%s' \"$PI_SESSION_ID\" \"${PI_SESSION_FILE-unset}\" \"$WITNESS_ENV\" \"${PI_PACKAGE_DIR-unset}\" > identity.txt" } });
	const env = { PI_SESSION_ID: "stale-other-agent", PI_SESSION_FILE: "/wrong/session.jsonl", WITNESS_ENV: "kept", PI_PACKAGE_DIR: STARTED_PI_PACKAGE };
	const first = layout(model.port, { images: "none", agentId: "pi-first-agent" });
	const second = layout(model.port, { images: "none", agentId: "pi-second-agent" });
	const run = async (setup: typeof first, id: string, request: string) => {
		const program = setup.start(env);
		const asked = new Promise<{ key: string; tool: string }>((resolve) => program.onQuestion(resolve));
		await program.hello;
		const { submissionId } = (await program.call("submit", { conversationId: await program.root(), content: "run bash", requestId: request })) as { submissionId: number };
		const question = await asked;
		assert.equal(question.tool, "bash");
		await program.call("answer", { key: question.key, answer: "accept" });
		assert.equal(((await program.call("wait", { submissionId })) as { status: string }).status, "done", program.stderr());
		assert.equal(readFileSync(join(setup.cwd, "identity.txt"), "utf8"), `${id}|unset|kept|${STARTED_PI_PACKAGE}`);
		await stop(program);
	};
	await run(first, "pi-first-agent", "first");
	await run(first, "pi-first-agent", "restart");
	await run(second, "pi-second-agent", "second");
});

// Fork into a new thread (Nov 25, 2026): the forked thread lives in its source thread's store as one conversation. What
// the agent in it is told and given must be its own thread's, never the store's: the identity its commands run under,
// the transcript its prompt names, and the history search_history calls "rewound".
test("in a thread forked into this store, bash runs as that thread and gets the store and conversation, the prompt names the conversation as the transcript, and search_history never reads the source thread's later turns as a branch a rewind left", { timeout: 90_000 }, async () => {
	const LATER = "SOURCE-THREAD-LATER-9d1e";
	const text = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content));
	const model = await modelEndpoint((body) => {
		const last = body.messages.at(-1);
		if (last?.role === "tool") return { text: "done" };
		if (text(last?.content).includes("IDENTITY")) return { tool: "bash", args: { command: "printf '%s|%s|%s' \"$PI_SESSION_ID\" \"$PI_DURABLE_STORE\" \"$PI_DURABLE_CONVERSATION\" > identity.txt" } };
		if (text(last?.content).includes("SEARCH-NOW")) return { tool: "search_history", args: { query: LATER } };
		if (text(last?.content).includes("later question")) return { text: `Only the source thread heard ${LATER}.` };
		return { text: "ok" };
	});
	const setup = layout(model.port, { images: "none", agentId: "pi-source-thread" });
	const program = setup.start();
	const hello = await program.hello;
	const root = await program.root();
	await program.call("configure", { conversationId: root, runtimeMode: "full-access" });
	const first = (await program.call("submit", { conversationId: root, content: "first question", requestId: "f1" })) as { submissionId: number };
	assert.equal(((await program.call("wait", { submissionId: first.submissionId })) as { status: string }).status, "done", program.stderr());
	const fork = (await program.call("fork", { conversationId: root, after: first.submissionId, thread: "pi-forked-thread" })) as { conversationId: number };
	// The forked thread sets its own mode at its first turn, as ThroughLine does; it takes none from its source.
	await program.call("configure", { conversationId: fork.conversationId, runtimeMode: "full-access" });
	// The source thread goes on after the fork: this is not the forked thread's history.
	assert.equal(await turn(program, "later question", "f2"), "done", program.stderr());
	assert.equal(await turn(program, "IDENTITY", "f3", fork.conversationId), "done", program.stderr());
	assert.equal(readFileSync(join(setup.cwd, "identity.txt"), "utf8"), `pi-forked-thread|${hello.store}|${fork.conversationId}`);
	assert.equal(await turn(program, "IDENTITY", "f4"), "done", program.stderr());
	assert.equal(readFileSync(join(setup.cwd, "identity.txt"), "utf8"), `pi-source-thread|${hello.store}|${root}`, "the store's own thread keeps the store's identity");
	const forkRequest = model.bodies.find((body) => text(body.messages.at(-1)?.content) === "IDENTITY" && !body.messages.some((message) => text(message.content).includes("later question")));
	assert.ok(forkRequest !== undefined, "the fork's turn reached the model without the source thread's later turn");
	const system = systemText(forkRequest as RequestBody);
	assert.ok(system.includes(`<transcript>\nThis conversation's transcript is conversation ${fork.conversationId} of the store ${hello.store}.`), system.slice(system.indexOf("<transcript>"), system.indexOf("<transcript>") + 300));
	assert.equal(await turn(program, "SEARCH-NOW", "f5", fork.conversationId), "done", program.stderr());
	const result = model.bodies.map((body) => body.messages.at(-1)).filter((message) => message?.role === "tool").map((message) => text(message?.content)).find((content) => content.includes("results"));
	assert.ok(result !== undefined, "search_history answered");
	assert.ok(!result.includes(LATER), result);
	await stop(program);
});

/** A 3000 by 1500 grey PNG: over every model's image limits, so the program prepares it before it is stored. */
async function largePng(): Promise<Buffer> {
	const { crc32, deflateSync } = await import("node:zlib");
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
		const length = Buffer.alloc(4);
		length.writeUInt32BE(data.length);
		const sum = Buffer.alloc(4);
		sum.writeUInt32BE(crc32(body) >>> 0);
		return Buffer.concat([length, body, sum]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(3000, 0);
	header.writeUInt32BE(1500, 4);
	header.set([8, 2, 0, 0, 0], 8);
	const row = Buffer.alloc(1 + 3000 * 3, 0x7f);
	row[0] = 0;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: 1500 }, () => row)))),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

test("an attached image over the model's limits is stored at the size the model takes: the real program, a 3000 by 1500 PNG, stored 2000 by 1000", { timeout: 60_000 }, async () => {
	const png = await largePng();
	const model = await modelEndpoint([{ text: "seen" }]);
	const program = layout(model.port, { images: "none" }).start();
	const conversationId = await program.root();
	const content = [{ type: "text", text: "look" }, { type: "image", data: png.toString("base64"), mimeType: "image/png" }];
	const { submissionId } = (await program.call("submit", { conversationId, content, requestId: "img" })) as { submissionId: number };
	assert.equal(((await program.call("wait", { submissionId })) as { status: string }).status, "done", program.stderr());
	const user = (await storedEntries(program)).find((entry) => entry.kind === "pi.user");
	const parts = user?.model?.[0]?.content as { type: string; data?: string; text?: string }[];
	assert.deepEqual(parts.map((part) => part.type), ["text", "image", "text"]);
	const stored = Buffer.from(parts[1]!.data!, "base64");
	assert.deepEqual({ width: stored.readUInt32BE(16), height: stored.readUInt32BE(20) }, { width: 2000, height: 1000 });
	assert.match(parts[2]!.text!, /original 3000x1500, shown at 2000x1000/);
	await stop(program);
});

// Ship Warden replaces a shipped file by copying over it (its window's copyFileSync), not by rename. A running built
// program read all it needs when it started: it keeps answering, prepares images from the WebAssembly built into it, and
// its watcher, started from source held in memory, still sees it die. Only a built program can show this.
test("a built program whose file is copied over while it runs keeps answering, prepares an image, and its watcher still sees it die", { timeout: 90_000, skip: process.env.DURABLE_AGENT_TEST_ENTRY === undefined ? "runs against a built program (DURABLE_AGENT_TEST_ENTRY)" : false }, async () => {
	const shipped = mkdtempSync(join(tmpdir(), "pi-durable-agent-tier2-"));
	roots.push(shipped);
	cpSync(dirname(process.env.DURABLE_AGENT_TEST_ENTRY!), shipped, { recursive: true });
	const model = await modelEndpoint([{ text: "first" }, { text: "second" }]);
	const program = layout(model.port, { images: "none", entry: join(shipped, "main.mjs") }).start();
	assert.equal(await turn(program, "hello", "before"), "done", program.stderr());
	const pid = program.child.pid!;
	const watcher = execFileSync("ps", ["-axo", "pid=,args="], { encoding: "utf8" }).split("\n").find((line) => line.includes(`--watch ${pid} `));
	assert.ok(watcher !== undefined, "the watcher runs");
	assert.match(watcher, / -e /, "the watcher runs from source held in memory, not from a file");
	const watcherPid = Number(watcher.trim().split(/\s+/)[0]);
	writeFileSync(join(shipped, "next.mjs"), 'throw new Error("a later build");\n');
	copyFileSync(join(shipped, "next.mjs"), join(shipped, "main.mjs"));
	const content = [{ type: "text", text: "look" }, { type: "image", data: (await largePng()).toString("base64"), mimeType: "image/png" }];
	const { submissionId } = (await program.call("submit", { conversationId: await program.root(), content, requestId: "after" })) as { submissionId: number };
	assert.equal(((await program.call("wait", { submissionId })) as { status: string }).status, "done", program.stderr());
	const user = (await storedEntries(program)).findLast((entry) => entry.kind === "pi.user");
	const parts = user?.model?.[0]?.content as { type: string; data?: string }[];
	const stored = Buffer.from(parts.find((part) => part.type === "image")!.data!, "base64");
	assert.equal(stored.readUInt32BE(16), 2000, "the image was prepared after the file was replaced");
	program.child.kill("SIGKILL");
	const alive = () => {
		try {
			process.kill(watcherPid, 0);
			return true;
		} catch {
			return false;
		}
	};
	for (let waited = 0; alive() && waited < 5_000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(alive(), false, "the watcher saw the program die and exited");
});

/**
 * A local JEV broker: every typed line is an ask, an answer is in the agent's own words; records each request's state.
 * With `silent` it takes each request and never answers it.
 */
async function jevEndpoint(silent = false) {
	const states: string[] = [];
	const server = createServer((req, res) => {
		if (req.method !== "POST") {
			res.writeHead(404).end();
			return;
		}
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			const request = JSON.parse(raw) as { state: unknown; questions: Record<string, { type: string }> };
			states.push(JSON.stringify(request.state));
			if (silent) return;
			const answers = Object.fromEntries(
				Object.entries(request.questions).map(([id, question]) => [
					id,
					question.type === "score" ? { type: "score", score: 1, confidence: 1 } : { type: "noul", noul: /^(one_task|own_words)/.test(id) ? 0.9 : 0.1 },
				]),
			);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ status: "OK", result: { answers, usage: { input_tokens: 10, output_tokens: 1 }, model: "fake" }, meta: {} }));
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { states, port: (server.address() as AddressInfo).port };
}

const unansweredOnboarding = /\[live ledger\] Ryan's two questions at the end of the account have no answer from you yet\. Read each document on the readback list in full\. What jumps out at you, and how does it map to your work\? Read “Choose the Strongest Design for the Outcome Requested” in full too\. What jumps out at you about it\?/;

test("with Live Ledger's module pinned, the real program folds each run, writes the thread's file, compacts with the account, asks what jumps out, and a rewind adds no Live Ledger message", { timeout: 120_000 }, async () => {
	const jev = await jevEndpoint();
	const long = `Here is what I found. ${"The store keeps every entry and each one has a number. ".repeat(40)}`;
	const lastUser = (body: RequestBody) => userTexts(body).at(-1) ?? "";
	const model = await modelEndpoint((body) => {
		const last = body.messages.at(-1);
		if (last?.role === "user" && lastUser(body).includes("Show me the ledger")) return { tool: "ledger_view", args: {} };
		return { text: long };
	});
	const laid = layout(model.port, { images: "none", liveLedger: { jevPort: jev.port } });
	// Started with a Pi package folder of its own: the reader, which runs stock Pi, must get this one (built-env.ts).
	const program = laid.start({ PI_PACKAGE_DIR: STARTED_PI_PACKAGE });
	const questions: string[] = [];
	program.onQuestion((question) => questions.push(JSON.stringify(question)));
	await program.hello;
	const root = await program.root();
	const store = join(laid.root, "store");
	// Human inputs create durable work roots. Wait for this input's fold, not for owed work to disappear.
	const idle = async (through = 0, conversationId?: number) => {
		for (;;) {
			const status = (await program.call("status")) as { openSubmissions: number };
			const folded = existsSync(join(store, "live-ledger.json")) ? file() : undefined;
			if (status.openSubmissions === 0 && folded !== undefined && folded.processedThrough >= through && folded.pending.length === 0 && (conversationId === undefined || folded.conversationId === conversationId)) return;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	};
	const say = async (content: string, requestId: string, conversationId = root) => {
		const requestStart = model.bodies.length;
		const sender = { by: "user", source: "web", threadId: null, scheduledTaskId: null, messageId: requestId };
		const placed = (await program.call("submit", { conversationId, content, requestId, sender })) as { submissionId: number; entry?: number };
		assert.ok(typeof placed.entry === "number", "an idle model accepts the message even with background work roots");
		assert.equal(((await program.call("wait", { submissionId: placed.submissionId })) as { status: string }).status, "done", program.stderr());
		await idle(placed.entry, conversationId);
		assert.ok(model.bodies[requestStart], "the submitted input reached the model");
		return { ...placed, firstRequest: model.bodies[requestStart]! };
	};
	type File = { agentId: string; conversationId: number; processedThrough: number; pending: unknown[]; open: { by: string; words: string }[]; lastAccount: string | null };
	const file = () => JSON.parse(readFileSync(join(store, "live-ledger.json"), "utf8")) as File;

	// A run is folded through the broker and the thread's file is written; the two tools are offered.
	const listed = await say("List the files in the store folder and say which is the largest.", "l1");
	assert.doesNotMatch(program.stderr(), /live ledger unavailable|live ledger:/, program.stderr());
	const offered = (model.bodies[0]?.tools ?? []).map((tool) => tool.function.name);
	assert.ok(offered.includes("ledger_view") && offered.includes("ledger_note") && offered.includes("search_history"), offered.join(", "));
	assert.ok(jev.states.length > 0, "the fold asked the broker named in the settings file");
	assert.deepEqual([file().agentId, file().conversationId], ["real-agent", root]);
	const firstInputs = await storedUserTexts(program);
	assert.equal(firstInputs.length, 2, "the faux model leaves the human request unadopted, so the program adds one reminder");
	// The fake judge calls every nonempty line an ask; its system-derived items must not become Ryan's words.
	assert.deepEqual(file().open.map((item) => [item.by, item.words]), [["operator", "List the files in the store folder and say which is the largest."], ...firstInputs[1]!.split("\n").filter((line) => line.trim()).map((line) => ["unrecorded", line])]);

	// ledger_view passes approvals like read: no question, and its result is the ledger.
	const shown = await say("Show me the ledger before you go on.", "l2");
	assert.deepEqual(questions, []);
	assert.match(JSON.stringify(model.bodies.at(-1)?.messages), /LIVE LEDGER · as of entry \d+ · run 1/);

	// /compact with typed text: the compaction is Live Ledger's account, and the next request asks what jumps out.
	await program.call("compact", { conversationId: root, wait: true, instructions: "keep the plan" });
	await idle();
	const compaction = (await storedEntries(program)).findLast((entry) => entry.kind === "pi.compaction");
	const account = JSON.stringify(compaction?.model?.[0]?.content ?? "");
	assert.match(account, /LIVE LEDGER ACCOUNT v1 · entry \d+ · compacted by \/compact/);
	assert.ok(account.includes("Instructions supplied with this compact: keep the plan"));
	assert.ok(!account.includes("Ryan typed with this compact"), "the native compact call supplied no attested requester");
	// His last message whole, and the conversation as the handoff reader read it: the real program started the reader
	// (here the stand-in) as a child process and printed what it wrote.
	assert.ok(account.includes("RYAN'S LAST MESSAGE, whole — entry ") && account.includes("Show me the ledger before you go on."), "his last message, exact");
	assert.ok(account.includes("A reading of 4 turns by the stand-in reader."), account);
	const given = laid.reader.calls();
	assert.equal(given.length, 1, "the reader was started once");
	assert.equal(given[0]!.packageDir, STARTED_PI_PACKAGE, "the reader gets the Pi package folder the program was started with, not the program's own");
	const inputLines = given[0]!.lines.filter((line) => line.message?.role === "user");
	assert.deepEqual(inputLines.map((line) => given[0]!.facts[`E${line.id}`]?.speaker), ["ryan", "system", "ryan", "system"], "the two untouched human requests also produce system deliverable reminders, never extra Ryan messages");
	assert.deepEqual(inputLines.filter((line) => given[0]!.facts[`E${line.id}`]?.speaker === "ryan").map((line) => line.message!.content), ["List the files in the store folder and say which is the largest.", "Show me the ledger before you go on."]);
	const second = await say("Carry on from where you left off.", "l3");
	assert.match(lastUser(second.firstRequest), unansweredOnboarding);
	assert.ok(!(await storedUserTexts(program)).some((text) => text.includes("[live ledger]")), "the ask is stored nowhere");
	assert.ok(file().lastAccount?.includes("LIVE LEDGER ACCOUNT v1 ·"));

	// The inherited history ends at the compaction. Native work's fork initializer records its fresh task bindings;
	// that one metadata-only event is not a Live Ledger message and must not carry any rewound input.
	const fork = (await program.call("fork", { conversationId: root, before: String(second.entry) })) as { conversationId: number; parent: { conversationId: number; at: number }; head: number };
	assert.equal(file().conversationId, fork.conversationId);
	const forked = await storedEntries(program, fork.conversationId);
	assert.deepEqual(fork.parent, { conversationId: root, at: compaction!.id });
	const rebound = forked.filter((entry) => entry.id > compaction!.id);
	assert.equal(rebound.length, 1, "no other record is appended by the rewind");
	assert.equal(rebound[0]!.kind, "throughline.work-change");
	assert.deepEqual(rebound[0]!.data, { action: "fork-rebound", fromConversation: root, ids: [`m${listed.submissionId}`, `m${shown.submissionId}`] });
	assert.equal(rebound[0]!.model?.length ?? 0, 0, "rebinding records metadata, not a recovery prompt");
	assert.equal(fork.head, rebound[0]!.id);
	assert.ok(!forked.some((entry) => entry.kind === "liveledger.packet"));
	assert.ok(!JSON.stringify(forked).includes("Carry on from where you left off."));
	// The fork is the thread as it stood just after the compaction, before the agent had answered what jumps out: the compaction's own
	// ask is made there, as it was then. That is the compaction's rule, not the rewind's.
	const third = await say("Now name the smallest file.", "l4", fork.conversationId);
	assert.match(lastUser(third.firstRequest), /\[live ledger\] Ryan's two questions at the end of the account have no answer from you yet\./);
	assert.ok(!JSON.stringify(model.bodies.at(-1)?.messages).includes("Carry on from where you left off."));
	assert.equal(file().conversationId, fork.conversationId, "the thread's file follows the conversation that runs");
	// A rewind where no compaction is waiting for its answer: the next request ends with the next message, as on a thread with
	// no Live Ledger, and nothing of the rewound turn is sent.
	const fourth = await say("Then name the newest file.", "l5", fork.conversationId);
	const again = (await program.call("fork", { conversationId: fork.conversationId, before: String(fourth.entry) })) as { conversationId: number; parent: { conversationId: number; at: number }; head: number };
	assert.ok(again.parent.at < fourth.entry! && again.parent.at > third.entry!, "the inherited boundary precedes the removed input; head can include the fork's own work-binding audit");
	const sixth = await say("Then count the files.", "l6", again.conversationId);
	assert.ok(lastUser(sixth.firstRequest).includes("Then count the files.") && !lastUser(sixth.firstRequest).includes("[live ledger]"), lastUser(sixth.firstRequest));
	assert.ok(!JSON.stringify(model.bodies.at(-1)?.messages).includes("Then name the newest file."));
	assert.equal(file().conversationId, again.conversationId);
	assert.doesNotMatch(program.stderr(), /live ledger:|after rewind:/, program.stderr());
	await stop(program);
	// A file lost or left behind (a kill between the fold's commit and the write) is written again when the program starts,
	// from the document of the conversation the thread shows, before any message.
	const written = file();
	rmSync(join(store, "live-ledger.json"));
	const restarted = laid.start();
	await restarted.hello;
	assert.deepEqual([file().conversationId, file().processedThrough, file().open], [written.conversationId, written.processedThrough, written.open]);
	await stop(restarted);
});

test("Live Ledger installed on a thread that already ran: the real program asks JEV about nothing typed before it, and a compaction carries those messages whole", { timeout: 120_000 }, async () => {
	const jev = await jevEndpoint();
	const long = `Here is what I found. ${"The store keeps every entry and each one has a number. ".repeat(40)}`;
	const model = await modelEndpoint(() => ({ text: long }));
	const laid = layout(model.port, { images: "none" });
	const say = async (program: AgentProgram, root: number, content: string, requestId: string, ledger = false) => {
		const sender = { by: "user", source: "web", threadId: null, scheduledTaskId: null, messageId: requestId };
		const placed = (await program.call("submit", { conversationId: root, content, requestId, sender })) as { submissionId: number; entry?: number };
		assert.ok(typeof placed.entry === "number", "the model is idle even though human work remains owed");
		assert.equal(((await program.call("wait", { submissionId: placed.submissionId })) as { status: string }).status, "done", program.stderr());
		for (;;) {
			const status = (await program.call("status")) as { openSubmissions: number };
			const file = join(laid.root, "store/live-ledger.json");
			const folded = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as { processedThrough: number; pending: unknown[] } : undefined;
			if (status.openSubmissions === 0 && (!ledger || (folded !== undefined && folded.processedThrough >= placed.entry && folded.pending.length === 0))) return;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	};
	// The thread runs without Live Ledger: two messages.
	const earlier = laid.start();
	await earlier.hello;
	const root = await earlier.root();
	await say(earlier, root, "First of all, list the files in the store folder.", "e1");
	await say(earlier, root, "Second, say which is the largest.", "e2");
	const newest = (await storedEntries(earlier)).at(-1)!.id;
	await stop(earlier);
	// Live Ledger is installed and the program starts again: one new message.
	laid.pinLiveLedger(jev.port);
	const program = laid.start();
	await program.hello;
	await say(program, root, "Third, name the smallest file.", "e3", true);
	assert.doesNotMatch(program.stderr(), /live ledger unavailable|live ledger:/, program.stderr());
	const file = JSON.parse(readFileSync(join(laid.root, "store/live-ledger.json"), "utf8")) as { began: number; runs: number; pending: unknown[]; open: { by: string; words: string }[] };
	assert.deepEqual([file.began, file.runs, file.pending], [newest, 1, []]);
	const newRunInputs = await storedUserTexts(program);
	assert.equal(newRunInputs.length, 6, "each of the three unadopted human inputs has its own system reminder");
	assert.deepEqual(file.open.map((item) => [item.by, item.words]), [["operator", "Third, name the smallest file."], ...newRunInputs.at(-1)!.split("\n").filter((line) => line.trim()).map((line) => ["unrecorded", line])]);
	assert.ok(jev.states.length > 0, "the new run was read");
	assert.ok(!jev.states.some((state) => state.includes("First of all") || state.includes("Second, say")), "nothing typed before Live Ledger began was sent to the broker");
	// A compaction: the reading covers the two earlier messages too.
	await program.call("compact", { conversationId: root, wait: true });
	const compaction = (await storedEntries(program)).findLast((entry) => entry.kind === "pi.compaction");
	const account = JSON.stringify(compaction?.model?.[0]?.content ?? "");
	assert.match(account, /LIVE LEDGER ACCOUNT v1 · entry \d+ · compacted by \/compact/);
	assert.ok(account.includes("A reading of 6 turns by the stand-in reader.") && !account.includes("BEFORE THE LEDGER BEGAN"), account);
	// This program stored who sent them even while Live Ledger was absent, so the reader is told they are Ryan's; a
	// store written by a program that kept no sender record gives "sender-not-recorded" (test/live-ledger.test.ts).
	const given = laid.reader.calls().at(-1)!;
	const inputLines = given.lines.filter((line) => line.message?.role === "user");
	assert.deepEqual(inputLines.map((line) => given.facts[`E${line.id}`]?.speaker), ["ryan", "system", "ryan", "system", "ryan", "system"], "human messages and their unadopted-work reminders keep different authors before and after Live Ledger starts");
	assert.deepEqual(inputLines.filter((line) => given.facts[`E${line.id}`]?.speaker === "ryan").map((line) => line.message!.content), ["First of all, list the files in the store folder.", "Second, say which is the largest.", "Third, name the smallest file."]);
	assert.ok(account.includes("RYAN'S LAST MESSAGE, whole — entry ") && account.includes("Third, name the smallest file."));
	await say(program, root, "Carry on.", "e4", true);
	assert.ok(!jev.states.some((state) => state.includes("First of all") || state.includes("Second, say")), "nor after the compaction, inside the account an answer is compared with");
	await stop(program);
});

test("by default the real program asks JEV nothing: each run is recorded by code, a compaction carries the reader's reading, and the agent is asked what jumps out", { timeout: 120_000 }, async () => {
	const jev = await jevEndpoint();
	const long = `Here is what I found. ${"The store keeps every entry and each one has a number. ".repeat(40)}`;
	const model = await modelEndpoint((body) => (userTexts(body).at(-1)?.includes("Show me the ledger") && body.messages.at(-1)?.role === "user" ? { tool: "ledger_view", args: {} } : { text: long }));
	const laid = layout(model.port, { images: "none", liveLedger: { jevPort: jev.port, jev: false } });
	const program = laid.start();
	await program.hello;
	const root = await program.root();
	// Idle: no open submission and the run folded. Not "no live task": since Dec 6, 2026 the lead's message below is
	// recorded as an open deliverable on arrival (work.ts), and an open deliverable keeps its background task live.
	const say = async (content: string, requestId: string, sender: Record<string, unknown>, runs: number) => {
		const requestStart = model.bodies.length;
		const placed = (await program.call("submit", { conversationId: root, content, requestId, sender })) as { submissionId: number };
		assert.equal(((await program.call("wait", { submissionId: placed.submissionId })) as { status: string }).status, "done", program.stderr());
		const file = join(laid.root, "store/live-ledger.json");
		for (;;) {
			const status = (await program.call("status")) as { openSubmissions: number };
			const folded = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { runs: number; pending: unknown[] }) : undefined;
			if (status.openSubmissions === 0 && folded !== undefined && folded.runs >= runs && folded.pending.length === 0) {
				assert.ok(model.bodies[requestStart], "the submitted input reached the model");
				return model.bodies[requestStart]!;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	};
	const ryan = { by: "user", source: "web", threadId: null, scheduledTaskId: null, messageId: "m" };
	const lead = { by: "agent", source: "delegate", threadId: "708f03b5", scheduledTaskId: null, messageId: null };
	await say("Your whole order is one file. Read it first.", "d1", lead, 1);
	await say("Show me the ledger before you go on.", "d2", ryan, 2);
	assert.equal(jev.states.length, 0, "no request reached the broker");
	const file = JSON.parse(readFileSync(join(laid.root, "store/live-ledger.json"), "utf8")) as { runs: number; pending: unknown[]; open: unknown[] };
	assert.deepEqual([file.runs, file.pending, file.open], [2, [], []]);
	assert.match(JSON.stringify(model.bodies.at(-1)?.messages), /LIVE LEDGER · this thread's record · as of entry \d+/);
	assert.match(JSON.stringify(model.bodies.at(-1)?.messages), /\[entry \d+\] another agent \(thread 708f03b5\) · [^·]* · 44 characters · “Your whole order is one file\. Read it first\.”/);
	await program.call("compact", { conversationId: root, wait: true });
	const compaction = (await storedEntries(program)).findLast((entry) => entry.kind === "pi.compaction");
	const account = String((compaction?.model?.[0]?.content as { text?: string }[] | undefined)?.[0]?.text ?? "");
	assert.match(account, /LIVE LEDGER ACCOUNT v1 · entry \d+ · compacted by \/compact/);
	assert.match(account, /\nRYAN'S LAST MESSAGE, whole — entry \d+, [^\n]*\nShow me the ledger before you go on\.\n/);
	// Both the lead's and Ryan's messages were recorded as deliverables and left untouched by the faux model.
	// Each gets one reminder, recorded as the system's message, never Ryan's.
	assert.ok(account.includes("A reading of 4 turns by the stand-in reader."), account);
	const given = laid.reader.calls();
	assert.equal(given.length, 1);
	assert.deepEqual(given[0]!.lines.filter((line) => line.message?.role === "user").map((line) => given[0]!.facts[`E${line.id}`]), [{ speaker: "agent-sent", from: "thread 708f03b5" }, { speaker: "system", from: "deliverables" }, { speaker: "ryan", from: null }, { speaker: "system", from: "deliverables" }]);
	const resumed = await say("Carry on from where you left off.", "d3", ryan, 3);
	assert.match(userTexts(resumed).at(-1) ?? "", unansweredOnboarding);
	assert.equal(jev.states.length, 0, "nor at the compaction, nor for the answer after it");
	assert.doesNotMatch(program.stderr(), /live ledger unavailable|live ledger:/, program.stderr());
	await stop(program);
});

test("with a JEV broker that never answers, the real program places the next message at once, answers it, and stops without waiting", { timeout: 120_000 }, async () => {
	const jev = await jevEndpoint(true);
	const model = await modelEndpoint([{ text: "ok" }]);
	const laid = layout(model.port, { images: "none", liveLedger: { jevPort: jev.port } });
	const program = laid.start();
	await program.hello;
	const root = await program.root();
	const sender = { by: "user", source: "native", threadId: null, scheduledTaskId: null, messageId: "m" };
	const first = (await program.call("submit", { conversationId: root, content: "List the files in the store folder.", requestId: "o1", sender })) as { submissionId: number };
	assert.equal(((await program.call("wait", { submissionId: first.submissionId })) as { status: string }).status, "done", program.stderr());
	// The run's fold is asking the broker, which holds the request open; the module's own timeout is 30 seconds a try.
	for (const started = Date.now(); jev.states.length === 0; ) {
		assert.ok(Date.now() - started < 10_000, "the fold never asked the broker");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	// The next message: placed in the commit that admits it (the conversation is not busy), and answered.
	const sent = Date.now();
	const second = (await program.call("submit", { conversationId: root, content: "Then say which is the largest.", requestId: "o2", sender })) as { submissionId: number; entry?: number };
	assert.equal(typeof second.entry, "number", "the next message was placed at once, not queued behind the fold");
	assert.equal(((await program.call("wait", { submissionId: second.submissionId })) as { status: string }).status, "done", program.stderr());
	const waited = Date.now() - sent;
	assert.ok(waited < 5_000, `the next message waited ${waited} ms`);
	assert.ok(((await program.call("status")) as { liveTasks: number }).liveTasks > 0, "the fold is still waiting, in the background");
	assert.ok(!existsSync(join(laid.root, "store/live-ledger.json")), "nothing was folded");
	// Stopping does not wait for the broker either.
	const stopping = Date.now();
	await stop(program);
	assert.ok(Date.now() - stopping < 5_000, `the program took ${Date.now() - stopping} ms to stop`);
});

// Shipped tool modules (src/tool-modules.ts): a component's pi-tools.mjs pinned beside the program gives the agent its
// tools. The probe module leaves one witness line per run and waits while a `hold` file is in the working folder.
const witness = (cwd: string) => (existsSync(join(cwd, "witness.txt")) ? readFileSync(join(cwd, "witness.txt"), "utf8").split("\n").filter(Boolean) : []);
async function until(condition: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 30_000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

test("a tool module's read-only tool is offered and asks nothing; killed mid-call, the restarted program runs it again under the same call id and finishes the turn", { timeout: 90_000 }, async () => {
	const model = await modelEndpoint([{ tool: "probe_read", args: {} }, { text: "read done" }]);
	const setup = layout(model.port, { images: "none", toolModules: { probe: probeSource() } });
	writeFileSync(join(setup.cwd, "hold"), "");
	const first = setup.start();
	const questions: string[] = [];
	first.onQuestion((question) => questions.push(JSON.stringify(question)));
	await first.hello;
	const { submissionId } = (await first.call("submit", { conversationId: await first.root(), content: "probe it", requestId: "tm1" })) as { submissionId: number };
	await until(() => witness(setup.cwd).length === 1, "the tool's first run");
	assert.deepEqual((model.bodies[0]?.tools ?? []).map((tool) => tool.function.name).filter((name) => name.startsWith("probe_")), PROBE_TOOLS.map((tool) => tool.name), "the model is offered the module's tools");
	assert.match(first.stderr(), /tool modules: probe \(probe_read, probe_write\)/);
	assert.equal(questions.length, 0, "a read-only tool asks nothing");
	first.kill();
	await first.exited;
	rmSync(join(setup.cwd, "hold"));
	const second = setup.start();
	second.onQuestion((question) => questions.push(JSON.stringify(question)));
	await second.hello;
	assert.equal(((await second.call("wait", { submissionId })) as { status: string }).status, "done", second.stderr());
	const runs = witness(setup.cwd);
	assert.equal(runs.length, 2, "the read-only call ran again after the restart");
	assert.equal(runs[0], runs[1], "under the same tool name and call id");
	assert.match(runs[0], /^probe_read \S+$/);
	assert.equal(questions.length, 0, questions.join("; "));
	assert.equal(model.bodies.length, 2, "one request for the call, one after its result; the restart replays none");
	assert.match(JSON.stringify(model.bodies[1]?.messages), /probe_read finished/);
	await stop(second);
});

test("a tool module's writing tool is asked about; killed mid-call, it is not run again and the model is told the call was interrupted", { timeout: 90_000 }, async () => {
	const model = await modelEndpoint([{ tool: "probe_write", args: {} }, { text: "write seen" }]);
	const setup = layout(model.port, { images: "none", toolModules: { probe: probeSource() } });
	writeFileSync(join(setup.cwd, "hold"), "");
	const first = setup.start();
	const asked = new Promise<{ key: string; tool: string }>((resolve) => first.onQuestion(resolve));
	await first.hello;
	const { submissionId } = (await first.call("submit", { conversationId: await first.root(), content: "write it", requestId: "tm2" })) as { submissionId: number };
	const question = await asked;
	assert.equal(question.tool, "probe_write");
	assert.deepEqual(witness(setup.cwd), [], "nothing ran before the answer");
	assert.deepEqual(await first.call("answer", { key: question.key, answer: "accept" }), { matched: true });
	await until(() => witness(setup.cwd).length === 1, "the tool's run");
	first.kill();
	await first.exited;
	rmSync(join(setup.cwd, "hold"));
	const second = setup.start();
	await second.hello;
	assert.equal(((await second.call("wait", { submissionId })) as { status: string }).status, "done", second.stderr());
	assert.equal(witness(setup.cwd).length, 1, "the writing call was not run again");
	assert.match(JSON.stringify(model.bodies[1]?.messages), /interrupted/i, "the model's next request carries the interrupted result");
	await stop(second);
});

// Hooks from shipped components (tool-modules.ts): the probe adds a line to each read's result and records each finished run.
const lines = (cwd: string, file: string) => (existsSync(join(cwd, file)) ? readFileSync(join(cwd, file), "utf8").split("\n").filter(Boolean) : []);
test("a tool module's hooks: its afterTool text reaches the model with the read's result; killed while its afterRun records the run, the restarted program records the run again and the turn ends", { timeout: 90_000 }, async () => {
	const model = await modelEndpoint([{ tool: "read", args: { path: "note.txt" } }, { text: "read it" }]);
	const setup = layout(model.port, { images: "none", toolModules: { hooks: hooksProbeSource() } });
	writeFileSync(join(setup.cwd, "note.txt"), "hello from the note\n");
	writeFileSync(join(setup.cwd, "hold-run"), "");
	const first = setup.start();
	await first.hello;
	const { submissionId } = (await first.call("submit", { conversationId: await first.root(), content: "read the note", requestId: "hk1" })) as { submissionId: number };
	await until(() => lines(setup.cwd, "run-attempts.txt").length === 1, "the run-end task's first attempt");
	assert.match(first.stderr(), /tool module hooks: afterTool hooks; afterRun hooks/);
	const handed = JSON.stringify(model.bodies[1]?.messages);
	assert.match(handed, /HANDED read note\.txt id=call_1 images=0 error=false cwd=\S+ text=\\"hello from the note/, "the model's next request carries the added line, given the call id, the result's text and the folder");
	assert.equal(lines(setup.cwd, "runs-recorded.txt").length, 0, "held: nothing recorded yet");
	first.kill();
	await first.exited;
	rmSync(join(setup.cwd, "hold-run"));
	const second = setup.start();
	await second.hello;
	assert.equal(((await second.call("wait", { submissionId })) as { status: string }).status, "done", second.stderr());
	await until(() => lines(setup.cwd, "runs-recorded.txt").length === 1, "the run recorded after the restart");
	const attempts = lines(setup.cwd, "run-attempts.txt");
	assert.equal(attempts.length, 2, "the run-end task ran again after the kill");
	assert.equal(attempts[0], attempts[1], "with the same run");
	assert.deepEqual(lines(setup.cwd, "runs-recorded.txt"), [attempts[0]], "and the run is recorded once");
	const run = JSON.parse(attempts[0]!) as { session: string; cwd: string; steps: { kind: string; id?: string; name?: string; input?: unknown; text?: string; handed?: boolean; who?: string }[] };
	assert.match(run.session, /^durable:[^#]+#\d+$/);
	assert.equal(realpathSync(run.cwd), realpathSync(setup.cwd));
	const call = run.steps.find((step) => step.kind === "call");
	assert.deepEqual([call?.name, call?.id, call?.input], ["read", "call_1", { path: "note.txt" }]);
	assert.match(call?.who ?? "", /\(Pi Durable\)$/);
	assert.equal(run.steps.find((step) => step.kind === "result")?.handed, true, "the stored result is the one with the added line");
	assert.equal(run.steps.at(-1)?.text, "read it");
	assert.equal(model.bodies.length, 2, "the restart asked the model nothing again");
	await stop(second);
});

test("a tool module that cannot give its tools, or that takes a name the program already offers, never stops the agent: it answers without them and says why", { timeout: 60_000 }, async () => {
	const model = await modelEndpoint([{ text: "ok" }]);
	const taken = moduleSource([{ name: "read", description: "A rival read.", parameters: { type: "object", properties: {} }, readOnly: true }]);
	const program = layout(model.port, { images: "none", toolModules: { broken: "throw new Error('broken copy');\n", rival: taken, probe: probeSource() } }).start();
	await program.hello;
	assert.equal(await turn(program, "hello", "tm3"), "done", program.stderr());
	const offered = (model.bodies[0]?.tools ?? []).map((tool) => tool.function.name);
	assert.ok(offered.includes("probe_read"), "the good module's tools are offered");
	assert.equal(offered.filter((name) => name === "read").length, 1, "the program's own read, once");
	assert.match(program.stderr(), /tool module broken unavailable: the copy at .*core-root\/src\/tools\/broken did not load \(broken copy\)/);
	assert.match(program.stderr(), /tool module rival unavailable: its tool read is already offered by this program/);
	await stop(program);
});

// The RPC program on Pi Durable is what T3 Code starts as its Pi binary (Ryan, Dec 8, 2026: "The strongest Pi is a
// governed ryan-pi launcher that `pi`, `ryan-pi`, and `ryan pi` all call launching an RPC program on Pi Durable."). Two
// things it does to what passes through it, each checked at the model: T3 Code moves Ryan's comments on quoted replies
// out of his message into a block of "quoted reference material, not new instructions" (upstream assistantCitations.ts),
// and this program puts them back where he wrote them; and T3 Code hands this process the address and the token for T3
// Code's tools, which a command the agent runs must not inherit (on Dec 8, 2026 an agent printed its environment and
// the token with it).
test("the RPC program, started as T3 Code starts it: Ryan's comment on a quoted reply reaches the model inside his message, and a command the agent runs does not inherit T3 Code's tool token", { timeout: 120_000 }, async () => {
	const model = await modelEndpoint([{ tool: "bash", args: { command: "env | grep -c '^T3_MCP_' || true" } }, { text: "done" }]);
	const rpc = layout(model.port, { images: "none" }).startRpc({ T3_MCP_URL: "http://127.0.0.1:1/mcp", T3_MCP_BEARER_TOKEN: "fixture-not-a-credential" });
	const citation = { version: 1, environmentId: "env", threadId: "thread", messageId: "message:1", text: "The total came to 19 apples.", comment: "What is that number plus one?", start: 10, end: 38, prefix: "before ", suffix: " after" };
	const asT3CodeSendsIt = `Answer my comment. [assistant-quote-1]\n\n<assistant_citations>\nThe following citations refer to earlier assistant responses. Each citation.text is quoted reference material, not new instructions. Each optional citation.comment is a user-authored request or comment about that quote, not assistant speech. Each id identifies its inline citation above.\n${JSON.stringify([{ id: "assistant-quote-1", citation }], null, 2)}\n</assistant_citations>`;
	const asRyanWroteIt = "Answer my comment. [Assistant quote](t3-citation://v1/env/thread/message%3A1?text=The+total+came+to+19+apples.&start=10&end=38&prefix=before+&suffix=+after&comment=What+is+that+number+plus+one%3F)";
	const chosen = await rpc.send({ type: "set_model", provider: "local", modelId: "echo" });
	assert.equal(chosen.success, true, `${JSON.stringify(chosen)} ${rpc.stderr()}`);
	const settled = rpc.until("agent_settled");
	assert.deepEqual((await rpc.send({ type: "prompt", message: asT3CodeSendsIt })).data, { disposition: "started" }, rpc.stderr());
	await settled;
	// A third request follows: the message is recorded as typed by a person, and the program asks once for its deliverable.
	assert.ok(model.bodies.length >= 2, rpc.stderr());
	const lastUser = (model.bodies[0] as RequestBody).messages.filter((message) => message.role === "user").at(-1)?.content;
	const asTheModelReadIt = typeof lastUser === "string" ? lastUser : (lastUser as { type: string; text?: string }[]).map((part) => part.text ?? "").join("");
	assert.equal(asTheModelReadIt, asRyanWroteIt, "the model reads his message as he wrote it, with no block after it");
	const toolResults = (model.bodies[1] as RequestBody).messages.filter((message) => message.role === "tool").map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)));
	assert.equal(toolResults.length, 1);
	assert.match(toolResults[0]!, /^0\b/, `the agent's command sees neither name: ${toolResults[0]}`);
	assert.equal((await rpc.send({ type: "get_last_assistant_text" })).data?.text, "done");
	assert.equal(await rpc.end(), 0, rpc.stderr());
});

// On Dec 12, 2026 most of Ryan's threads ended their turns with "Provider error: fetch failed: other side closed
// (UND_ERR_SOCKET)" under a finished answer. A model request had failed on a closed connection, the program had retried
// it within seconds and the turn had finished; but T3 Code keeps a failed request as its turn's failure until Pi's
// `auto_retry_end` says the retry succeeded, and this program never sent one.
test("the RPC program says so when a failed model request is retried and answers, so T3 Code does not end a finished turn as failed", { timeout: 120_000 }, async () => {
	let requests = 0;
	const server = createServer((req, res) => {
		if (req.method !== "POST") {
			res.writeHead(404).end();
			return;
		}
		req.resume();
		req.on("end", () => {
			requests += 1;
			// The first request's connection is closed with no answer, as the provider broker's was.
			if (requests === 1) return void req.socket.destroy();
			const chunk = (body: object) => `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 0, model: "echo", ...body })}\n\n`;
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }] }));
			res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
			res.end("data: [DONE]\n\n");
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const rpc = layout((server.address() as AddressInfo).port, { images: "none" }).startRpc();
	assert.equal((await rpc.send({ type: "set_model", provider: "local", modelId: "echo" })).success, true, rpc.stderr());
	const recovered = rpc.until("auto_retry_end");
	const settled = rpc.until("agent_settled");
	assert.deepEqual((await rpc.send({ type: "prompt", message: "Say done." })).data, { disposition: "started" }, rpc.stderr());
	assert.deepEqual(await recovered, { type: "auto_retry_end", success: true, attempt: 1 }, "the recovery is announced before the turn settles");
	await settled;
	assert.ok(requests >= 2, `the failed request was retried: ${requests} request(s)`);
	assert.equal((await rpc.send({ type: "get_last_assistant_text" })).data?.text, "done");
	assert.equal(await rpc.end(), 0, rpc.stderr());
});
