// The RPC program on Pi Durable. Ryan, Dec 8, 2026, ThroughLine thread 076a04d0: "The strongest Pi is a governed ryan-pi
// launcher that `pi`, `ryan-pi`, and `ryan pi` all call launching an RPC program on Pi Durable." It began on Dec 8, 2026
// as a trial file beside the new T3 Code install's records (Ryan, Dec 7, 2026: "lets get t3code unedited working with pi
// durable/rpc and see what files are involved when its working") and is built and shipped with the agent program since
// the commit that added this file: `rpc.mjs` beside `main.mjs` (build.ts).
//
// One process that T3 Code starts as its Pi binary. On its stdin and stdout it speaks Pi's RPC (packages/coding-agent
// docs/rpc.md, rpc-commands.md, rpc-extension-ui.md): the commands T3 Code's unchanged Pi provider sends and the events
// it reads. Behind it, it starts the agent program beside it (unchanged) and drives it with that program's own messages
// (protocol.ts). It also writes the Pi session file T3 Code reads, as a projection of the store: this process is the
// file's only writer.
//
// What it does not do: it does not load T3 Code's Pi add-on (the --extension file). The four things that add-on gives
// stock Pi are given here from the Durable side: T3 Code's tools (called at T3 Code's MCP address, which T3 Code hands
// this process in its environment), the approval question (Pi RPC's own extension_ui_request "confirm"), the
// permission mode (the program's own runtime mode), and T3 Code's instructions for the agent (read out of the add-on
// file and handed to the agent program, t3code-instructions.ts; since Dec 8, 2026).
//
// Where things are, none of it written in here: the agent program is the file beside this one; a new conversation's
// store goes under PI_RPC_STORES, or under `pi-durable` in the data folder of the T3 Code that started this process
// (T3CODE_HOME, which T3 Code's server hands every provider process); an existing conversation's store is named by its
// own session file.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { pickerResponse } from "./skill-policy.ts";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { allEntries, connectProgram, type ProgramLink, startProgram } from "./client.ts";
import { liveOwner } from "./lock.ts";
import { restoreCitationLinks } from "./t3code-citations.ts";
import { t3CodeInstructions } from "./t3code-instructions.ts";
import { senderOf } from "./t3code-sender.ts";

type Json = Record<string, any>;
type Entry = { id: number; kind: string; model?: Json[]; data?: any };
type View = { entries: Entry[]; before?: number; docs: Record<string, any> };

const NODE = process.execPath;
/** The agent program: the file beside this one, as built (`main.mjs` beside `rpc.mjs`) or as source (`main.ts` beside `rpc.ts`). */
const HERE = fileURLToPath(import.meta.url);
const ENGINE = process.env.PI_RPC_ENGINE ?? join(dirname(HERE), HERE.endsWith(".ts") ? "main.ts" : "main.mjs");
/** Where a new conversation's store is made; undefined when nothing says, and then a new conversation is refused by name. */
const STORES = process.env.PI_RPC_STORES ?? (process.env.T3CODE_HOME ? join(process.env.T3CODE_HOME, "pi-durable") : undefined);
/** The folder of a new conversation's store. Nothing here guesses a place: a store made where no install looks is a lost conversation. */
function newStore(name: string): string {
	if (STORES === undefined) throw new Error("no place for a new conversation's store: set PI_RPC_STORES, or start this program from T3 Code, whose server sets T3CODE_HOME");
	return join(STORES, name);
}
const SESSIONS = join(homedir(), ".pi/agent/sessions");
const BINDING = "pi-durable.binding";
const argv = process.argv.slice(2);

/** Stock Pi's entry file, read from the governed pi launcher so this file names no version. */
function stockPi(): string {
	if (process.env.PI_RPC_STOCK) return process.env.PI_RPC_STOCK;
	const launcher = readFileSync(join(homedir(), ".local/bin/pi"), "utf8");
	const found = /^EMBEDDED_FALLBACK_TARGET='([^']+)'/m.exec(launcher)?.[1];
	if (!found) throw new Error("the governed pi launcher names no stock Pi entry file");
	return found;
}

/**
 * The environment the agent program is started with: this process's own, without the address and the token T3 Code
 * hands it for T3 Code's tools. T3 Code issues that token for one thread's session (apps/server/src/mcp/
 * McpSessionRegistry.ts, issue): whoever holds it can use T3 Code's tools as that thread, from this Mac. This process
 * makes every call to those tools itself (mcp, below) and nothing in the agent program reads either name, so the
 * program has no use for them. Until Dec 8, 2026, 7:35 AM PST the whole environment was passed on, and with it every
 * command an agent ran could read the token: that morning an agent in the new install printed its environment, and its
 * token is in its store and was sent to its model. Upstream drops the same two names from an environment it inherits
 * (packages/provider-pi/src/server/mcpInjection.ts, "MCP credentials belong to this T3 session").
 */
function programEnvironment(instructions: string | undefined): NodeJS.ProcessEnv {
	const { T3_MCP_URL: _address, T3_MCP_BEARER_TOKEN: _token, ...rest } = process.env;
	return instructions === undefined ? rest : { ...rest, T3_CODE_ORCHESTRATION_INSTRUCTIONS: instructions };
}

/**
 * T3 Code's instructions for the agent, read from the add-on file T3 Code hands its Pi binary (t3code-instructions.ts),
 * or why there are none. Stock Pi adds them to its system prompt through that add-on; this process does not load the
 * add-on, so it hands them to the agent program, which puts them in its system prompt as their own section.
 */
function addOnInstructions(): { text: string; from: string } | { text: undefined; why: string } {
	const path = flag("--extension") ?? flag("-e") ?? process.env.T3_PI_MCP_EXTENSION_PATH;
	if (!path) return { text: undefined, why: "T3 Code named no add-on file" };
	let source: string;
	try {
		source = readFileSync(path, "utf8");
	} catch (error) {
		return { text: undefined, why: `T3 Code's add-on file ${path} could not be read: ${error instanceof Error ? error.message : String(error)}` };
	}
	const text = t3CodeInstructions(source);
	return text === undefined ? { text: undefined, why: `T3 Code's add-on file ${path} carries no orchestration paragraph` } : { text, from: path };
}

const flag = (name: string): string | undefined => {
	const at = argv.indexOf(name);
	return at >= 0 ? argv[at + 1] : argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
};
const isRpc = flag("--mode") === "rpc";
// Not an agent session: a version or login question, a one-answer print, or a short RPC run with no session (T3 Code's
// model list and its title and commit-message text). Only skill discovery needs the same exclusions as Durable.
if (!isRpc || argv.includes("--no-session")) {
	const child = spawn(NODE, [stockPi(), ...argv], { stdio: ["inherit", isRpc ? "pipe" : "inherit", "inherit"] });
	if (child.stdout) {
		const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
		lines.on("line", line => { if (!process.stdout.write(`${pickerResponse(line)}\n`)) lines.pause(); });
		process.stdout.on("drain", () => lines.resume());
	}
	child.on("close", (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
} else {
	await session();
}

async function session(): Promise<void> {
	const cwd = process.cwd();
	const threadId = process.env.T3CODE_THREAD_ID;
	/** This thread's own name, as its own store would be named: a thread forked into another thread's store keeps it. */
	const ownName = threadId ? `pi-${threadId.replace(/[^A-Za-z0-9-]/g, "_")}` : undefined;
	const runtimeMode = process.env.T3_PI_RUNTIME_MODE ?? "full-access";
	const out = (record: Json) => process.stdout.write(`${JSON.stringify(record)}\n`);
	/** This start of this process; part of each message's request id. */
	const startId = randomUUID();
	let logFile: string | undefined;
	const log = (line: string) => {
		if (logFile) appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
	};

	// ── The session file and what it is a projection of ────────────────────────────────────────────────────────────
	/**
	 * What the session file is a projection of. `forkOf`: a fork T3 Code asked for (a side chat, Fork into new thread, a
	 * move to another folder) and not made yet: it is made in the source's store by the first process that opens this file,
	 * once it knows the thread it is for (T3CODE_THREAD_ID), and a binding naming the made conversation follows it.
	 */
	type Binding = { store: string; agent: string; conversationId: number | null; forkOf?: { conversationId: number; at?: number; before?: string } };
	let sessionFile = "";
	let sessionId = "";
	let binding: Binding = { store: "", agent: "", conversationId: null };
	let sessionName: string | undefined;
	/** Ids of the lines the file already holds, in order; the last is the leaf. */
	let lineIds: string[] = [];
	/** The newest store entry the file holds lines for. */
	let projected = 0;
	const lines: Json[] = [];

	const sessionDir = () => join(SESSIONS, `--${resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
	const append = (line: Json) => {
		appendFileSync(sessionFile, `${JSON.stringify(line)}\n`);
		if (typeof line.id === "string") {
			lineIds.push(line.id);
			lines.push(line);
		}
	};
	const leaf = () => lineIds.at(-1) ?? null;

	const openSession = (path: string | undefined, fresh?: Binding, parentSession?: string) => {
		lineIds = [];
		lines.length = 0;
		projected = 0;
		sessionName = undefined;
		if (path !== undefined && existsSync(path)) {
			sessionFile = resolve(path);
			let found: Binding | undefined;
			for (const text of readFileSync(sessionFile, "utf8").split("\n")) {
				if (!text.trim()) continue;
				const line = JSON.parse(text) as Json;
				if (line.type === "session") sessionId = String(line.id);
				else {
					if (line.type === "custom" && line.customType === BINDING) found = line.data as Binding;
					if (line.type === "session_info" && typeof line.name === "string") sessionName = line.name;
					if (typeof line.id === "string") {
						lineIds.push(line.id);
						lines.push(line);
					}
					if (line.type === "message") projected = Math.max(projected, Number(String(line.id).split(".")[0]));
				}
			}
			if (!found) throw new Error(`NOT_A_DURABLE_SESSION: ${sessionFile} names no Pi Durable store; stock Pi wrote it, so it has no durable conversation to continue`);
			binding = found;
			return;
		}
		sessionId = randomUUID();
		const now = new Date().toISOString();
		const name = ownName ?? `pi-rpc-${sessionId}`;
		binding = fresh ?? { store: newStore(name), agent: name, conversationId: null };
		sessionFile = path !== undefined ? resolve(path) : join(sessionDir(), `${now.replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
		mkdirSync(dirname(sessionFile), { recursive: true });
		writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: now, cwd, ...(parentSession === undefined ? {} : { parentSession }) })}\n`);
	};
	const writeBinding = () => append({ type: "custom", id: `b${randomUUID().slice(0, 7)}`, parentId: leaf(), timestamp: new Date().toISOString(), customType: BINDING, data: binding });

	/** One store entry as session-file lines: each stored pi-ai message unchanged, chained by parentId. */
	const project = (entry: Entry) => {
		if (entry.id <= projected) return;
		(entry.model ?? []).forEach((message, k) => {
			if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") return;
			const id = entry.model!.length > 1 ? `${entry.id}.${k}` : String(entry.id);
			const at = typeof message.timestamp === "number" ? message.timestamp : Date.now();
			if (entry.kind === "pi.compaction") {
				// Pi's own compaction line, not a user message: the summary is the program's, never something the user typed.
				append({ type: "compaction", id, parentId: leaf(), timestamp: new Date(at).toISOString(), summary: textOf(message.content), firstKeptEntryId: leaf(), tokensBefore: 0 });
				return;
			}
			append({ type: "message", id, parentId: leaf(), timestamp: new Date(at).toISOString(), message });
		});
		projected = entry.id;
	};

	// ── The engine: the shipped Pi Durable agent program, started again if it dies ──────────────────────────────────
	let program: ProgramLink;
	/** The program is reached and its conversation followed; commands wait for this. */
	let ready: Promise<void> = Promise.resolve();
	let conversationId = 0;
	let stopping = false;
	let view: View = { entries: [], docs: {} };
	/** Watches this process no longer follows; a view of one of them is dropped. */
	const retired = new Set<string>();
	let watching: string | undefined;
	/** Follow one conversation of the store: write the lines the file lacks, then watch it. */
	const attach = async (): Promise<void> => {
		caughtUp = false;
		if (watching !== undefined) {
			retired.add(watching);
			await program.call("unwatch", { watch: watching }).catch(() => undefined);
			watching = undefined;
		}
		resetView();
		await program.call("configure", { conversationId, runtimeMode, cwd, ...(await t3Tools()) });
		// Every entry the conversation shows: remembered, and written to the file when the file does not hold it yet (a
		// first start, a fork, or a stop between a commit and its line).
		for (const entry of await allEntries<Entry>(program, conversationId)) {
			seen(entry);
			project(entry);
		}
		caughtUp = true;
		watching = ((await program.call("watch", { conversationId })) as { watch: string }).watch;
	};
	/**
	 * The program that owns the store: the one already running for another thread of it (a thread this one was forked
	 * from, or forked into it), reached on its control socket (owner-control.ts), or a new one started here. One program
	 * per store (lock.ts): two threads of one store are two clients of one program, as in ThroughLine.
	 */
	const reach = async (instructions: ReturnType<typeof addOnInstructions>): Promise<ProgramLink> => {
		for (let attempt = 0; attempt < 100; attempt++) {
			const owner = await liveOwner(binding.store);
			if (owner === undefined) {
				const started = startProgram(NODE, [ENGINE, "--store", binding.store, "--agent", binding.agent, "--cwd", cwd, "--runtime-mode", runtimeMode], { cwd, env: programEnvironment(instructions.text) });
				try {
					await started.hello;
					return started;
				} catch (error) {
					// Another thread's process started it first: reach that one.
					if (!String(error).includes("STORE_ALREADY_OWNED")) throw error;
				}
			} else if (owner.control !== undefined) {
				const linked = connectProgram(owner.control.socket);
				try {
					await linked.hello;
					log(`reached the program of process ${owner.pid}, which owns ${binding.store}, on its control socket`);
					return linked;
				} catch {
					// It is stopping, or not serving yet: ask again.
				}
			}
			await new Promise((done) => setTimeout(done, 200));
		}
		throw new Error(`STORE_UNREACHABLE: ${binding.store} is held by a program that does not answer on a control socket`);
	};
	const startEngine = async (): Promise<void> => {
		mkdirSync(binding.store, { recursive: true });
		logFile = join(binding.store, "..", `${ownName ?? binding.agent}.rpc.log`);
		const instructions = addOnInstructions();
		const started = await reach(instructions);
		program = started;
		watching = undefined;
		const hello = await started.hello;
		log(`engine started pid ${hello.pid} version ${hello.version} root ${hello.rootConversationId}`);
		log(instructions.text === undefined ? `no T3 Code instructions for the agent: ${instructions.why}` : `T3 Code's instructions handed to the agent (${instructions.text.length} characters, from ${instructions.from})`);
		if (binding.conversationId === null && binding.forkOf !== undefined) {
			// The fork T3 Code asked for, made now in the source's store for this thread (rpc fork mode below).
			const from = binding.forkOf;
			const made = (await started.call("fork", { conversationId: from.conversationId, ...(from.at !== undefined ? { at: from.at } : { before: String(from.before) }), thread: ownName ?? `pi-rpc-${sessionId}` })) as { conversationId: number };
			log(`forked conversation ${from.conversationId} ${from.at !== undefined ? `at entry ${from.at}` : `before entry ${from.before}`} for ${ownName ?? sessionId}: conversation ${made.conversationId} of ${binding.store}`);
			binding = { store: binding.store, agent: binding.agent, conversationId: made.conversationId };
			writeBinding();
		}
		conversationId = binding.conversationId ?? Number(hello.rootConversationId);
		if (binding.conversationId === null) {
			binding.conversationId = conversationId;
			writeBinding();
		}
		started.onView(({ watch, value }) => {
			if (program === started && !retired.has(watch)) onView(value as View);
		});
		started.onQuestion((question) => ask(question));
		started.onToolCall((call) => void t3Tool(call));
		void started.exited.then(async (code) => {
			if (program !== started) return;
			log(`engine exited ${code}; ${stopping ? "stopping" : "starting it again"}\n${started.stderr().slice(-1500)}`);
			if (stopping) return;
			// The store holds the run. A new program resumes it, and the view that follows carries on from the same entries.
			// Commands wait for it (`ready`): a link that ended answers no call. When it was another thread's program that
			// stopped, this process reaches the next owner, or starts it.
			ready = startEngine().catch((error) => fail(error));
			await ready;
		});
		await attach();
	};
	/** Stop the engine this process started, or leave the one it reached, and wait until the link has ended. */
	const stopEngine = async (): Promise<void> => {
		const old = program;
		program = undefined as never;
		old.close();
		await old.exited;
	};
	const fail = (error: unknown) => {
		log(`failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
		process.stderr.write(`pi durable rpc: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	};

	// ── From the store's view to Pi's events ────────────────────────────────────────────────────────────────────────
	let caughtUp = false;
	let lastEntry = 0;
	let running = false;
	/** Arguments of each tool call, from the answer that made it. */
	const callArgs = new Map<string, { name: string; args: unknown }>();
	const startedCalls = new Set<string>();
	const endedCalls = new Set<string>();
	const outputs = new Map<string, number>();
	/** The answer being streamed: how much of each content block has been sent. */
	let stream: { blocks: { type: string; sent: number; ended: boolean }[] } | undefined;
	const messages: Json[] = [];
	let compacting = false;
	/**
	 * Model requests of the current run that ended in an error and have not been followed by an answer yet. The program
	 * retries such a request by itself; T3 Code keeps a failed request as its turn's failure until Pi's `auto_retry_end`
	 * says the retry succeeded, and without it a turn that recovered and finished is shown as failed with the error.
	 */
	let failedRequests = 0;

	/** Forget what was remembered of the conversation followed until now (an engine start, a fork, another session). */
	const resetView = () => {
		lastEntry = 0;
		running = false;
		compacting = false;
		failedRequests = 0;
		stream = undefined;
		messages.length = 0;
		callArgs.clear();
		startedCalls.clear();
		endedCalls.clear();
		outputs.clear();
		view = { entries: [], docs: {} };
	};
	/** Remember an entry's tool calls and messages without emitting anything: what the store held before this start. */
	const seen = (entry: Entry) => {
		lastEntry = Math.max(lastEntry, entry.id);
		for (const message of entry.model ?? []) {
			if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") messages.push(message);
			if (message.role === "assistant") for (const part of message.content ?? []) if (part.type === "toolCall") callArgs.set(part.id, { name: part.name, args: part.arguments ?? {} });
			if (message.role === "toolResult") {
				startedCalls.add(message.toolCallId);
				endedCalls.add(message.toolCallId);
			}
		}
	};

	const streamTo = (message: Json, final: boolean) => {
		if (stream === undefined) {
			stream = { blocks: [] };
			out({ type: "message_start", message: { ...message, content: [] } });
		}
		const content = (message.content ?? []) as Json[];
		content.forEach((part, contentIndex) => {
			const block = (stream!.blocks[contentIndex] ??= { type: part.type, sent: 0, ended: false });
			if (block.ended || (part.type !== "text" && part.type !== "thinking")) return;
			const kind = part.type === "text" ? "text" : "thinking";
			const whole = String(part.type === "text" ? (part.text ?? "") : (part.thinking ?? ""));
			const update = (assistantMessageEvent: Json) => out({ type: "message_update", message, assistantMessageEvent: { ...assistantMessageEvent, contentIndex, partial: message }, ...(message.usage ? { usage: message.usage } : {}) });
			if (block.sent === 0 && whole.length > 0) update({ type: `${kind}_start` });
			if (whole.length > block.sent) {
				update({ type: `${kind}_delta`, delta: whole.slice(block.sent) });
				block.sent = whole.length;
			}
			// A block is over when a later one exists, or the answer is stored.
			if ((final || contentIndex < content.length - 1) && whole.length > 0) {
				update({ type: `${kind}_end`, content: whole });
				block.ended = true;
			}
		});
	};

	const startCall = (callId: string, name: string) => {
		if (startedCalls.has(callId)) return;
		startedCalls.add(callId);
		out({ type: "tool_execution_start", toolCallId: callId, toolName: callArgs.get(callId)?.name ?? name, args: callArgs.get(callId)?.args ?? {} });
	};

	const emitEntry = (entry: Entry) => {
		for (const message of entry.model ?? []) {
			if (message.role === "user") {
				messages.push(message);
				out({ type: "message_start", message });
				out({ type: "message_end", message });
			} else if (message.role === "assistant") {
				messages.push(message);
				streamTo(message, true);
				stream = undefined;
				for (const part of message.content ?? []) if (part.type === "toolCall") callArgs.set(part.id, { name: part.name, args: part.arguments ?? {} });
				out({ type: "message_end", message });
				if (message.stopReason === "error") failedRequests += 1;
				else if (failedRequests > 0 && message.stopReason !== "aborted") {
					// The retried request answered: the earlier error is no longer this turn's failure.
					out({ type: "auto_retry_end", success: true, attempt: failedRequests });
					failedRequests = 0;
				}
			} else if (message.role === "toolResult") {
				messages.push(message);
				startCall(message.toolCallId, message.toolName);
				if (!endedCalls.has(message.toolCallId)) {
					endedCalls.add(message.toolCallId);
					out({ type: "tool_execution_end", toolCallId: message.toolCallId, toolName: message.toolName, result: { content: message.content, details: message.details }, isError: message.isError === true });
				}
				out({ type: "message_start", message });
				out({ type: "message_end", message });
			}
		}
	};

	/**
	 * False until the host has read this session's entries or sent a message. A run the store resumes at this process's
	 * start (one a stopped program left unfinished) would otherwise be announced before T3 Code has tied this process to
	 * its thread, and T3 Code stops a Pi process that works before that ("unsolicited activity"). Held until then, the
	 * same run reaches T3 Code as work Pi started by itself, which it takes up as a turn.
	 */
	let hostReady = false;
	const onView = (next: View) => {
		view = next;
		if (!caughtUp || !hostReady) return;
		const live = (next.docs["pi.live"] ?? {}) as Json;
		if (live.run !== undefined && !running) {
			running = true;
			failedRequests = 0;
			out({ type: "agent_start" });
			out({ type: "turn_start" });
		}
		const nowCompacting = Array.isArray(live.compactions) && live.compactions.length > 0;
		if (nowCompacting && !compacting) {
			compacting = true;
			out({ type: "compaction_start", reason: live.compactions[0].trigger === "manual" ? "manual" : "threshold" });
		}
		for (const entry of next.entries) {
			if (entry.id <= lastEntry) continue;
			lastEntry = entry.id;
			project(entry);
			if (entry.kind === "pi.compaction") {
				out({ type: "compaction_end", reason: "threshold", result: { summary: textOf(entry.model?.[0]?.content), firstKeptEntryId: leaf(), tokensBefore: 0 }, aborted: false, willRetry: false });
				compacting = false;
				continue;
			}
			emitEntry(entry);
		}
		if (!nowCompacting && compacting) {
			// The compaction task ended and stored no summary: it was stopped, or found nothing to compact.
			compacting = false;
			out({ type: "compaction_end", reason: "threshold", result: undefined, aborted: true, willRetry: false });
		}
		const partial = live.generation?.message as Json | undefined;
		if (partial !== undefined) streamTo(partial, false);
		for (const slot of (live.tools ?? []) as Json[]) {
			if (endedCalls.has(slot.callId) || slot.status === "pending") continue;
			startCall(slot.callId, slot.name);
			const output = typeof slot.output === "string" ? slot.output : "";
			if (output.length > (outputs.get(slot.callId) ?? 0)) {
				outputs.set(slot.callId, output.length);
				out({ type: "tool_execution_update", toolCallId: slot.callId, toolName: slot.name, args: callArgs.get(slot.callId)?.args ?? {}, partialResult: { content: [{ type: "text", text: output }], details: slot.details } });
			}
		}
		if (live.run === undefined && running) {
			running = false;
			stream = undefined;
			const failure = live.runFailure as Json | undefined;
			const last = messages.findLast((message) => message.role === "assistant");
			out({ type: "turn_end", message: last, toolResults: [] });
			out({ type: "agent_end", messages: [] });
			out({ type: "agent_settled", aborted: failure?.reason === "aborted" });
		}
	};

	// ── Approvals: the program's question, asked as Pi RPC asks one ─────────────────────────────────────────────────
	const asking = new Map<string, string>();
	const ask = (question: { conversationId: number; key: string; tool: string; title: string; message: string }) => {
		if (question.conversationId !== conversationId) return;
		const id = randomUUID();
		asking.set(id, question.key);
		out({ type: "extension_ui_request", id, method: "confirm", title: `Allow ${question.tool}?`, message: question.message });
	};

	// ── T3 Code's tools, called at the address T3 Code handed this process ──────────────────────────────────────────
	const mcpUrl = process.env.T3_MCP_URL;
	const mcpToken = process.env.T3_MCP_BEARER_TOKEN;
	let mcpSession: string | undefined;
	let mcpSerial = 0;
	const mcp = async (method: string, params: Json, notification = false): Promise<any> => {
		const response = await fetch(mcpUrl!, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${mcpToken}`, ...(mcpSession ? { "mcp-session-id": mcpSession } : {}), "mcp-protocol-version": "2025-06-18" },
			body: JSON.stringify({ jsonrpc: "2.0", ...(notification ? {} : { id: ++mcpSerial }), method, params }),
		});
		mcpSession = response.headers.get("mcp-session-id") ?? mcpSession;
		if (notification) return undefined;
		const text = await response.text();
		const body = (response.headers.get("content-type") ?? "").includes("text/event-stream") ? text.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean).at(-1) : text;
		const answer = JSON.parse(body ?? "{}") as Json;
		if (answer.error) throw new Error(String(answer.error.message ?? "MCP error"));
		return answer.result;
	};
	let mcpReady: Promise<void> | undefined;
	const mcpStart = () =>
		(mcpReady ??= (async () => {
			await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "pi-durable-rpc", version: "1" } });
			await mcp("notifications/initialized", {}, true);
		})());
	/**
	 * The tool list the program is given: every tool T3 Code's server lists. The program itself keeps three of them in
	 * front of the model and puts the rest behind its own tool_search (durable-agent throughline-extensions.ts). Until
	 * Dec 8, 2026, 2:25 AM PST this passed only those three, so an agent here could not find T3 Code's browser panel,
	 * fork, issue or scheduling tools: Ryan's thread 158a6648 in the new T3 Code searched four times and found none.
	 * T3 Code's server lists everything to a client that does not ask it to defer (McpHttpServer.ts, layerDeferredListing).
	 */
	const t3Tools = async (): Promise<{ tools?: Json[] }> => {
		if (!mcpUrl || !mcpToken) return {};
		try {
			await mcpStart();
			const listed: Json[] = [];
			for (let cursor: string | undefined; ; ) {
				const page = (await mcp("tools/list", cursor === undefined ? {} : { cursor })) as { tools?: Json[]; nextCursor?: string };
				listed.push(...(page.tools ?? []));
				if (!page.nextCursor) break;
				cursor = page.nextCursor;
			}
			log(`T3 Code lists ${listed.length} tools`);
			return { tools: listed.map((tool) => ({ name: tool.name, description: tool.description ?? tool.name, inputSchema: tool.inputSchema ?? { type: "object" }, readOnly: tool.annotations?.readOnlyHint === true })) };
		} catch (error) {
			log(`T3 Code's tools were not listed: ${error instanceof Error ? error.message : String(error)}`);
			return {};
		}
	};
	const t3Tool = async (call: { id: string; conversationId: number; name: string; arguments: unknown }) => {
		// Another thread's call (a thread of the same store this process's program also serves) is that thread's to make
		// with its own T3 Code token: it is sent to that thread's process again when it names its conversation.
		if (call.conversationId !== conversationId) return;
		try {
			await mcpStart();
			const result = await mcp("tools/call", { name: call.name, arguments: call.arguments ?? {} });
			const content = ((result?.content ?? []) as Json[]).filter((part) => part.type === "text" || part.type === "image");
			program.answerTool(call.id, { content: content.length > 0 ? (content as never) : [{ type: "text", text: JSON.stringify(result?.structuredContent ?? result ?? null) }], ...(result?.isError === true ? { isError: true } : {}) });
		} catch (error) {
			program.answerTool(call.id, { content: [{ type: "text", text: `T3 Code's tool ${call.name} failed: ${error instanceof Error ? error.message : String(error)}` }], isError: true });
		}
	};

	// ── Models: asked of stock Pi once, since the program's wire has no call for the list ───────────────────────────
	let models: Promise<Json[]> | undefined;
	const modelList = () =>
		(models ??= new Promise<Json[]>((done) => {
			const child = spawn(NODE, [stockPi(), "--mode", "rpc", "--no-session", "--offline", "--no-extensions", "--no-tools"], { cwd, stdio: ["pipe", "pipe", "ignore"] });
			let text = "";
			const finish = (list: Json[]) => {
				child.kill("SIGTERM");
				done(list);
			};
			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				text += chunk;
				for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n")) {
					const line = text.slice(0, at);
					text = text.slice(at + 1);
					try {
						const record = JSON.parse(line) as Json;
						if (record.type === "response" && record.id === "models") finish(record.success ? (record.data.models as Json[]) : []);
					} catch {}
				}
			});
			child.on("exit", () => done([]));
			child.stdin.write(`${JSON.stringify({ id: "models", type: "get_available_models" })}\n`);
		}));
	const modelOf = async (ref: { provider: string; modelId: string } | null | undefined) => (ref ? ((await modelList()).find((model) => model.provider === ref.provider && model.id === ref.modelId) ?? { provider: ref.provider, id: ref.modelId, name: ref.modelId }) : undefined);

	// ── Pi's RPC commands ───────────────────────────────────────────────────────────────────────────────────────────
	const agentDoc = () => (view.docs["pi.agent"] ?? {}) as Json;
	const live = () => (view.docs["pi.live"] ?? {}) as Json;
	const state = async (): Promise<Json> => ({
		model: await modelOf(agentDoc().model),
		thinkingLevel: agentDoc().thinkingLevel ?? "off",
		isStreaming: live().run !== undefined,
		isCompacting: Array.isArray(live().compactions) && live().compactions.length > 0,
		steeringMode: "all",
		followUpMode: "all",
		sessionFile,
		sessionId,
		...(sessionName === undefined ? {} : { sessionName }),
		autoCompactionEnabled: true,
		messageCount: messages.length,
		pendingMessageCount: 0,
	});

	const handle = async (command: Json): Promise<unknown> => {
		switch (command.type) {
			case "get_state":
				return await state();
			case "get_available_models":
				return { models: await modelList() };
			case "get_commands":
				return { commands: [] };
			case "set_model": {
				await program.call("configure", { conversationId, model: `${command.provider}/${command.modelId}` });
				append({ type: "model_change", id: `m${randomUUID().slice(0, 7)}`, parentId: leaf(), timestamp: new Date().toISOString(), provider: command.provider, modelId: command.modelId });
				return await modelOf({ provider: command.provider, modelId: command.modelId });
			}
			case "set_thinking_level":
				await program.call("configure", { conversationId, thinkingLevel: command.level });
				return undefined;
			case "set_session_name":
				sessionName = String(command.name).replace(/[\r\n]+/g, " ").trim();
				append({ type: "session_info", id: `n${randomUUID().slice(0, 7)}`, parentId: leaf(), timestamp: new Date().toISOString(), name: sessionName });
				return undefined;
			case "prompt":
			case "steer":
			case "follow_up": {
				const busy = live().run !== undefined;
				// Ryan's comments on quoted replies go back where he wrote them (citations.ts): T3 Code moves them out of the
				// message into a block of "quoted reference material, not new instructions" before any provider gets it.
				const restored = restoreCitationLinks(String(command.message));
				if (restored.restored > 0) log(`${command.type}: ${restored.restored} quoted passage${restored.restored === 1 ? "" : "s"} put back in the message with Ryan's comments`);
				else if (restored.left !== undefined) log(`${command.type}: the message is handed on as T3 Code sent it: ${restored.left}`);
				const message = restored.text;
				const content = [{ type: "text", text: message }, ...((command.images ?? []) as Json[])];
				await program.call("submit", {
					conversationId,
					type: "input",
					content,
					// The host's command ids start again with each process it starts, so the id alone would name an earlier
					// message of this session and Pi Durable would take the new one for a repeat of it.
					requestId: typeof command.id === "string" ? `rpc:${startId}:${command.id}` : randomUUID(),
					...(command.type === "steer" || command.streamingBehavior === "steer" ? { whenBusy: "steer" } : {}),
					sender: senderOf(message),
				});
				return { disposition: busy ? "queued" : "started" };
			}
			case "abort":
				await program.call("abort", { conversationId });
				return undefined;
			case "clear_queue":
				return { steering: [], followUp: [] };
			case "compact": {
				await program.call("compact", { conversationId, ...(typeof command.customInstructions === "string" ? { instructions: command.customInstructions } : {}), wait: true });
				const summary = lines.findLast((line) => line.type === "compaction");
				return { summary: summary?.summary ?? "", firstKeptEntryId: summary?.firstKeptEntryId ?? leaf(), tokensBefore: 0 };
			}
			case "get_entries": {
				const from = typeof command.since === "string" ? lineIds.indexOf(command.since) + 1 : 0;
				return { entries: lines.slice(from), leafId: leaf() };
			}
			case "get_messages":
				return { messages };
			case "get_last_assistant_text": {
				const last = messages.findLast((message) => message.role === "assistant");
				return { text: last ? textOf(last.content) : null };
			}
			case "get_session_stats": {
				const usage = (await program.call("contextUsage", { conversationId }).catch(() => null)) as { usedTokens: number; maxTokens: number } | null;
				const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
				let cost = 0;
				for (const message of messages) {
					if (message.role !== "assistant" || !message.usage) continue;
					tokens.input += message.usage.input ?? 0;
					tokens.output += message.usage.output ?? 0;
					tokens.cacheRead += message.usage.cacheRead ?? 0;
					tokens.cacheWrite += message.usage.cacheWrite ?? 0;
					tokens.total += message.usage.totalTokens ?? 0;
					cost += message.usage.cost?.total ?? 0;
				}
				return {
					sessionFile,
					sessionId,
					userMessages: messages.filter((message) => message.role === "user").length,
					assistantMessages: messages.filter((message) => message.role === "assistant").length,
					toolCalls: callArgs.size,
					toolResults: messages.filter((message) => message.role === "toolResult").length,
					totalMessages: messages.length,
					tokens,
					cost,
					...(usage ? { contextUsage: { tokens: usage.usedTokens, contextWindow: usage.maxTokens, percent: (usage.usedTokens / usage.maxTokens) * 100 } } : {}),
				};
			}
			case "fork": {
				// A rewind: Pi's `fork` names the user message to leave out. Pi Durable forks the conversation just before
				// that message inside the same store, and this process writes the fork's session file and follows the fork.
				const line = lines.find((candidate) => candidate.id === command.entryId);
				if (line === undefined || line.type !== "message" || line.message?.role !== "user") throw new Error("Invalid entry ID for forking");
				const rewound = (await program.call("fork", { conversationId, before: String(command.entryId).split(".")[0] })) as { conversationId: number };
				const parent = sessionFile;
				const name = sessionName;
				openSession(undefined, { store: binding.store, agent: binding.agent, conversationId: rewound.conversationId }, parent);
				conversationId = rewound.conversationId;
				writeBinding();
				if (name !== undefined) {
					sessionName = name;
					append({ type: "session_info", id: `n${randomUUID().slice(0, 7)}`, parentId: leaf(), timestamp: new Date().toISOString(), name });
				}
				await attach();
				log(`forked before entry ${command.entryId}: conversation ${conversationId}, file ${sessionFile}`);
				return { text: textOf(line.message.content), cancelled: false };
			}
			case "switch_session": {
				const before = binding.store;
				openSession(String(command.sessionPath));
				if (binding.store !== before) {
					await stopEngine();
					await startEngine();
				} else {
					conversationId = binding.conversationId!;
					await attach();
				}
				return { cancelled: false };
			}
			case "new_session": {
				// A new session is a new store: nothing of the old conversation is shown to the new one.
				await stopEngine();
				const fresh = `pi-rpc-${randomUUID()}`;
				openSession(undefined, { store: newStore(fresh), agent: fresh, conversationId: null }, typeof command.parentSession === "string" ? command.parentSession : undefined);
				await startEngine();
				return { cancelled: false };
			}
			default:
				throw new Error(`the RPC program on Pi Durable does not answer ${String(command.type)} yet`);
		}
	};

	// ── Start, then serve stdin ─────────────────────────────────────────────────────────────────────────────────────
	/** The short --fork process (below): answers T3 Code's few commands from the source session file and writes the new one. */
	function forkMode(source: string): void {
		openSession(source);
		const from = { ...binding };
		const sourceLines = [...lines];
		logFile = join(from.store, "..", `${from.agent}.rpc.log`);
		if (from.conversationId === null) throw new Error(`NOTHING_TO_FORK: ${source} names no conversation of ${from.store} yet`);
		const entryOf = (line: Json) => Number(String(line.id).split(".")[0]);
		const isMessage = (line: Json) => line.type === "message" || line.type === "compaction";
		// With no turn named: at the end of the source's last answered turn, its last answer that calls no tool. A fork while
		// the source runs never takes a tool call without its result.
		const answered = sourceLines.findLastIndex((line) => line.type === "message" && line.message?.role === "assistant" && !(line.message.content ?? []).some((part: Json) => part?.type === "toolCall"));
		let point: { at: number } | { before: string } | undefined = answered < 0 ? undefined : { at: entryOf(sourceLines[answered]) };
		/** How many of the source's lines the new file starts with: every line up to the fork point. */
		let cut = answered < 0 ? 0 : sourceLines.findLastIndex((line) => isMessage(line) && entryOf(line) <= entryOf(sourceLines[answered])) + 1;
		let file: string | undefined;
		const forkId = randomUUID();
		const writeFork = () => {
			if (point === undefined) throw new Error(`NOTHING_TO_FORK: conversation ${from.conversationId} of ${from.store} has no answered turn yet`);
			const now = new Date().toISOString();
			file ??= join(sessionDir(), `${now.replace(/[:.]/g, "-")}_${forkId}.jsonl`);
			// The source's lines up to the fork point; never its bindings or its name: the new thread gets its own.
			const kept = sourceLines.slice(0, cut).filter((line) => !(line.type === "custom" && line.customType === BINDING) && line.type !== "session_info");
			const pending: Binding = { store: from.store, agent: from.agent, conversationId: null, forkOf: { conversationId: from.conversationId!, ...point } };
			const text = [
				{ type: "session", version: 3, id: forkId, timestamp: now, cwd, parentSession: source },
				...kept,
				{ type: "custom", id: `b${randomUUID().slice(0, 7)}`, parentId: kept.at(-1)?.id ?? null, timestamp: now, customType: BINDING, data: pending },
			];
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, `${text.map((line) => JSON.stringify(line)).join("\n")}\n`);
			log(`fork of ${source}: ${file}, conversation ${from.conversationId} ${"at" in point ? `at entry ${point.at}` : `before entry ${point.before}`}, made when its thread starts`);
			return file;
		};
		const answer = (command: Json): unknown => {
			switch (command.type) {
				case "get_entries":
					return { entries: sourceLines, leafId: sourceLines.at(-1)?.id ?? null };
				case "fork": {
					// A turn named: the fork leaves out this user message and everything after it.
					const at = sourceLines.findIndex((line) => line.id === command.entryId);
					const line = sourceLines[at];
					if (line === undefined || line.type !== "message" || line.message?.role !== "user") throw new Error("Invalid entry ID for forking");
					point = { before: String(command.entryId).split(".")[0] };
					cut = at;
					return { text: textOf(line.message.content), cancelled: false };
				}
				case "get_state": {
					const made = writeFork();
					return { thinkingLevel: "off", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all", sessionFile: made, sessionId: forkId, autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0 };
				}
				case "get_available_models":
					return { models: [] };
				case "get_commands":
					return { commands: [] };
				default:
					throw new Error(`a fork's short process answers get_entries, fork and get_state, not ${String(command.type)}`);
			}
		};
		let held = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk: string) => {
			held += chunk;
			for (let at = held.indexOf("\n"); at >= 0; at = held.indexOf("\n")) {
				const text = held.slice(0, at).replace(/\r$/, "");
				held = held.slice(at + 1);
				if (!text.trim()) continue;
				let command: Json;
				try {
					command = JSON.parse(text) as Json;
				} catch {
					continue;
				}
				const id = command.id === undefined ? {} : { id: command.id };
				try {
					const data = answer(command);
					out({ ...id, type: "response", command: command.type, success: true, ...(data === undefined ? {} : { data }) });
				} catch (error) {
					log(`fork of ${source}: ${command.type}: ${error instanceof Error ? error.message : String(error)}`);
					out({ ...id, type: "response", command: command.type, success: false, error: error instanceof Error ? error.message : String(error) });
				}
			}
		});
		process.stdin.on("end", () => process.exit(0));
	}

	// T3 Code forks a thread (a side chat, Fork into new thread) and moves a session to another folder by starting a short
	// Pi process with --fork <source session file> (packages/provider-pi/src/server/adapter.ts, forkSessionIntoCwd): it may
	// read the entries and name a turn to fork before (`fork`), then reads the new session file from `get_state`, and the
	// new thread's own process opens that file. This short process touches no store: it writes the new file, holding the
	// source's lines up to the fork point and a binding that says which fork to make (`forkOf`). The new thread's process
	// makes it, as one more conversation of the source's store for that thread, on the program that owns the store.
	if (flag("--fork") !== undefined) {
		try {
			forkMode(resolve(flag("--fork")!));
		} catch (error) {
			fail(error);
		}
		return;
	}
	try {
		openSession(flag("--session"));
		ready = startEngine();
		await ready;
	} catch (error) {
		fail(error);
	}
	const stop = () => {
		if (stopping) return;
		stopping = true;
		if (program === undefined) process.exit(0);
		program.close();
		void program.exited.then(() => process.exit(0));
		setTimeout(() => process.exit(0), 5_000).unref();
	};
	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, stop);
	let rest = "";
	let chain: Promise<void> = Promise.resolve();
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		rest += chunk;
		for (let at = rest.indexOf("\n"); at >= 0; at = rest.indexOf("\n")) {
			const text = rest.slice(0, at).replace(/\r$/, "");
			rest = rest.slice(at + 1);
			if (!text.trim()) continue;
			let command: Json;
			try {
				command = JSON.parse(text) as Json;
			} catch {
				out({ type: "response", command: "parse", success: false, error: "the line is not JSON" });
				continue;
			}
			if (command.type === "extension_ui_response") {
				const key = asking.get(String(command.id));
				asking.delete(String(command.id));
				if (key !== undefined) void program.call("answer", { key, answer: command.confirmed === true ? "accept" : command.cancelled === true ? "cancel" : "decline" }).catch((error) => log(`answer: ${String(error)}`));
				continue;
			}
			// One command at a time, in the order they arrived, as Pi's own RPC mode answers them.
			chain = chain.then(async () => {
				log(`> ${command.type}`);
				try {
					await ready;
					let data: unknown;
					try {
						data = await handle(command);
					} catch (error) {
						// The program's link ended under the command (the store's owner stopped): once more on the next program, for
						// a command that can be repeated (a message carries its request id, so Pi Durable takes it once).
						if (!String(error).includes("EXITED") || ["fork", "new_session", "switch_session"].includes(String(command.type))) throw error;
						await new Promise((done) => setTimeout(done, 50));
						await ready;
						log(`${command.type} again: the program's link ended under it`);
						data = await handle(command);
					}
					out({ ...(command.id === undefined ? {} : { id: command.id }), type: "response", command: command.type, success: true, ...(data === undefined ? {} : { data }) });
					if (!hostReady && ["get_entries", "prompt", "steer", "follow_up"].includes(command.type)) {
						hostReady = true;
						onView(view);
					}
				} catch (error) {
					log(`! ${command.type}: ${error instanceof Error ? error.message : String(error)}`);
					out({ ...(command.id === undefined ? {} : { id: command.id }), type: "response", command: command.type, success: false, error: error instanceof Error ? error.message : String(error) });
				}
			});
		}
	});
	process.stdin.on("end", stop);
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.filter((part) => part?.type === "text").map((part) => part.text ?? "").join("") : "";
}
