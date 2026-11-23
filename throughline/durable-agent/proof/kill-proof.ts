// The agent program's proof with a real model: kill it mid-answer and mid-bash, start it again on the same store, steer
// it while busy, and drive the calls ThroughLine's Pi adapter sends (configure with its tool list and approvals, a
// ThroughLine tool call, an image, entries, status, compaction and a rewind), recording what Pi Durable did in
// results.json. Map v3 section 9-5 says what should happen in scenarios 1 to 3. `ryan ship test run durable` runs it
// against the built main.mjs (PI_DURABLE_AGENT_ENTRY) and decides it with code and JEV; nobody pastes answers in.
//   node proof/kill-proof.ts <run dir> <evidence dir> [model]

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { type AgentProgram, startProgram } from "../src/client.ts";

const [runDir, evidenceDir, model = "anthropic/claude-opus-5-5"] = process.argv.slice(2) as [string, string, string?];
const main = process.env.PI_DURABLE_AGENT_ENTRY ?? fileURLToPath(new URL("../src/main.ts", import.meta.url));
const log: string[] = [];
const note = (line: string) => {
	const stamped = `${new Date().toISOString()} ${line}`;
	log.push(stamped);
	process.stdout.write(`${stamped}\n`);
};

type Json = Record<string, any>;
type Program = AgentProgram & { view: Json | undefined; views: number; name: string; watch: string };

async function launch(name: string, store: string, cwd: string): Promise<Program> {
	await mkdir(cwd, { recursive: true });
	const program = startProgram(
		process.execPath,
		[main, "--store", store, "--agent", name, "--cwd", cwd, "--model", model],
		{ env: process.env },
	) as Program;
	program.name = name;
	program.views = 0;
	const hello = await program.hello;
	note(`${name}: started pid ${hello.pid}, protocol ${hello.protocol}, ${hello.engine} ${hello.version}, conversation ${hello.rootConversationId}`);
	program.onView((view) => {
		program.view = view.value as Json;
		program.views++;
	});
	program.watch = ((await program.call("watch", { conversationId: await program.root() })) as { watch: string }).watch;
	// ThroughLine configures the run mode before each turn (adapter.ts, applySelection); the program starts in
	// approval-required, and scenarios 1 to 3 answer no approval. Scenario 4 sets approval-required and answers them.
	await program.call("configure", { conversationId: await program.root(), runtimeMode: "full-access" });
	return program;
}

async function until(program: Program, what: string, test: (view: Json) => boolean, timeoutMs = 90_000) {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		if (program.view && test(program.view)) return;
		const failure = program.view?.docs?.["pi.live"]?.runFailure;
		if (failure) throw new Error(`run failed while waiting for ${what}: ${JSON.stringify(failure).slice(0, 600)}`);
		await new Promise((r) => setTimeout(r, 50));
	}
	const view = program.view;
	throw new Error(
		`timed out waiting for ${what}: ${program.views} views; entries ${JSON.stringify((view?.entries ?? []).map((e: Json) => e.kind))}; live ${JSON.stringify(view ? live(view) : null).slice(0, 800)}`,
	);
}

const live = (view: Json) => (view.docs?.["pi.live"] ?? {}) as Json;
const partialText = (view: Json) =>
	((live(view).generation?.message?.content ?? []) as Json[])
		.filter((c) => c.type === "text")
		.map((c) => String(c.text))
		.join("");
const hasEntry = (view: Json, kind: string) => (view.entries as Json[]).some((e) => e.kind === kind);

async function allEntries(program: Program): Promise<Json[]> {
	const page = (await program.call("entries", { conversationId: await program.root(), limit: 1000, order: "ascending" })) as { items: Json[] };
	return page.items;
}

/** One line per entry: kind, and for messages their role, stop reason, error flag and text. */
function describe(entries: Json[]) {
	return entries.map((entry) => {
		const message = (entry.model ?? [])[0] as Json | undefined;
		const content = message?.content ?? [];
		const text = (typeof content === "string" ? [{ type: "text", text: content }] : (content as Json[]))
			// Thinking is never shown to the user and is not what the model said: it is left out, so a reply reads as the reply.
			.filter((c) => c.type !== "thinking")
			.map((c) => (c.type === "text" ? c.text : c.type === "toolCall" ? `[toolCall ${c.name} ${JSON.stringify(c.arguments)}]` : `[${c.type}]`))
			.join(" ");
		return {
			id: entry.id,
			conversationId: entry.conversationId,
			kind: entry.kind,
			role: message?.role,
			stopReason: message?.stopReason,
			isError: message?.isError,
			chars: text.length,
			text: text.length > 240 ? `${text.slice(0, 160)} … ${text.slice(-60)}` : text,
		};
	});
}

const results: Json = { model, entry: main, startedAt: new Date().toISOString() };

/** A PNG of one colour, large enough that the program prepares it to the model's limits before it is stored. */
function solidPng(width: number, height: number, [r, g, b]: [number, number, number]): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
		const length = Buffer.alloc(4);
		length.writeUInt32BE(data.length);
		const sum = Buffer.alloc(4);
		sum.writeUInt32BE(crc32(body) >>> 0);
		return Buffer.concat([length, body, sum]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 2, 0, 0, 0], 8);
	const row = Buffer.alloc(1 + width * 3);
	for (let x = 0; x < width; x++) row.set([r, g, b], 1 + x * 3);
	const rows = Buffer.concat(Array.from({ length: height }, () => row));
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

// ── 1. Kill mid-answer, after bash finished ───────────────────────────────────────────────────────────
{
	const store = join(runDir, "s1-store");
	const cwd = join(runDir, "s1-cwd");
	const first = await launch("proof-mid-answer", store, cwd);
	// The broker answers a request that carries a tool result in one burst, so the answer after bash has no
	// mid-stream moment to cut. Bash runs to completion in its own run; the next run's long answer is cut.
	const bash = (await first.call("submit", { conversationId: await first.root(),
		requestId: "s1-bash",
		content: "Use the bash tool exactly once to run: echo answer-proof >> proof.txt\nThen reply with the single word: ok",
	})) as { submissionId: number };
	const bashSettled = (await first.call("wait", { submissionId: bash.submissionId })) as Json;
	note(`s1: bash run settled ${bashSettled.status}`);
	const { submissionId } = (await first.call("submit", { conversationId: await first.root(),
		requestId: "s1-question",
		content:
			"Without using any tool, write a long answer: count from 1 to 150, one number per line, each followed by one English word.",
	})) as { submissionId: number };
	note(`s1: submitted ${submissionId}`);
	await until(first, "bash result and a streaming answer", (v) => hasEntry(v, "pi.tool-result") && partialText(v).length > 400);
	note(`s1: bash finished; answer streaming, ${partialText(first.view!).length} chars shown`);
	// While the first program runs, a second one on the same store must be refused.
	const second = startProgram(process.execPath, [main, "--store", store, "--agent", "proof-mid-answer", "--cwd", cwd, "--model", model], { env: process.env });
	const refused = await second.hello.then(
		() => "started (WRONG)",
		(error: Error) => error.message,
	);
	const secondExit = await second.exited;
	note(`s1: second program on the same store: ${refused}, exit ${secondExit}`);
	await new Promise((r) => setTimeout(r, 1500)); // let at least one deferred partial commit reach storage
	const shownBeforeKill = partialText(first.view!).length;
	first.kill();
	const killedExit = await first.exited;
	note(`s1: killed mid-answer (exit ${killedExit}); ${shownBeforeKill} chars had been shown`);
	const restarted = await launch("proof-mid-answer", store, cwd);
	const settled = (await restarted.call("wait", { submissionId })) as Json;
	note(`s1: after restart the question settled: ${settled.status}`);
	const entries = await allEntries(restarted);
	await restarted.call("drain");
	await restarted.exited;
	const proofFile = existsSync(join(cwd, "proof.txt")) ? await readFile(join(cwd, "proof.txt"), "utf8") : "";
	const described = describe(entries);
	const assistants = described.filter((e) => e.role === "assistant");
	results.midAnswer = {
		secondProgram: { refused, exit: secondExit },
		killedExit,
		charsShownBeforeKill: shownBeforeKill,
		settled: settled.status,
		entries: described,
		abortedAnswers: assistants.filter((e) => e.stopReason === "aborted").map((e) => ({ id: e.id, chars: e.chars })),
		completedAnswers: assistants.filter((e) => e.stopReason === "stop").map((e) => ({ id: e.id, chars: e.chars })),
		bashResults: described.filter((e) => e.kind === "pi.tool-result").length,
		proofFileLines: proofFile.split("\n").filter((l) => l === "answer-proof").length,
	};
	await writeFile(join(evidenceDir, "s1-stderr-first.txt"), first.stderr());
	await writeFile(join(evidenceDir, "s1-stderr-restarted.txt"), restarted.stderr());
}

// ── 2. Kill during bash ──────────────────────────────────────────────────────────────────────────────
{
	const store = join(runDir, "s2-store");
	const cwd = join(runDir, "s2-cwd");
	const first = await launch("proof-mid-bash", store, cwd);
	const { submissionId } = (await first.call("submit", { conversationId: await first.root(),
		requestId: "s2-question",
		content:
			"Use the bash tool exactly once to run: echo start-$$ >> proof.txt; sleep 15; echo end-$$ >> proof.txt\nThen reply in one short sentence saying what the tool result said. Do not run the command again whatever the result.",
	})) as { submissionId: number };
	note(`s2: submitted ${submissionId}`);
	const started = Date.now();
	while (!(existsSync(join(cwd, "proof.txt")) && (await readFile(join(cwd, "proof.txt"), "utf8")).includes("start-"))) {
		if (Date.now() - started > 180_000) throw new Error("bash never started");
		await new Promise((r) => setTimeout(r, 100));
	}
	await new Promise((r) => setTimeout(r, 1500));
	first.kill();
	const killedExit = await first.exited;
	note(`s2: killed during bash (exit ${killedExit})`);
	const restarted = await launch("proof-mid-bash", store, cwd);
	const settled = (await restarted.call("wait", { submissionId })) as Json;
	note(`s2: after restart the question settled: ${settled.status}`);
	const entries = await allEntries(restarted);
	await restarted.call("drain");
	await restarted.exited;
	// The killed program's shell keeps running its sleep; wait it out to see every line it writes.
	await new Promise((r) => setTimeout(r, 16_000));
	const proofFile = await readFile(join(cwd, "proof.txt"), "utf8");
	const described = describe(entries);
	results.midBash = {
		killedExit,
		settled: settled.status,
		entries: described,
		toolResults: described.filter((e) => e.kind === "pi.tool-result"),
		bashStarts: proofFile.split("\n").filter((l) => l.startsWith("start-")).length,
		bashEnds: proofFile.split("\n").filter((l) => l.startsWith("end-")).length,
		proofFile,
	};
	await writeFile(join(evidenceDir, "s2-stderr-restarted.txt"), restarted.stderr());
}

// ── 3. Steer and follow-up while busy ────────────────────────────────────────────────────────────────
{
	const store = join(runDir, "s3-store");
	const cwd = join(runDir, "s3-cwd");
	const program = await launch("proof-steer", store, cwd);
	const q = (await program.call("submit", { conversationId: await program.root(),
		requestId: "s3-question",
		content: "Use the bash tool once to run: sleep 8; echo s3-done\nThen answer in one sentence.",
	})) as { submissionId: number };
	await until(program, "the bash call running", (v) => Array.isArray(live(v).tools) && live(v).tools.length > 0);
	const steer = (await program.call("submit", { conversationId: await program.root(),
		requestId: "s3-steer",
		content: "Also include the word PELICAN in your answer.",
		whenBusy: "steer",
		whenIdle: "reject",
	})) as { submissionId: number };
	const follow = (await program.call("submit", { conversationId: await program.root(),
		requestId: "s3-follow",
		content: "Now reply with only the word FOLLOWUP.",
	})) as { submissionId: number };
	const inbox = program.view?.docs?.["pi.inbox"];
	await new Promise((r) => setTimeout(r, 300));
	const inboxWhileBusy = program.view?.docs?.["pi.inbox"] ?? inbox;
	note(`s3: steer ${steer.submissionId} and follow-up ${follow.submissionId} submitted while busy`);
	const settledQ = (await program.call("wait", { submissionId: q.submissionId })) as Json;
	const settledF = (await program.call("wait", { submissionId: follow.submissionId })) as Json;
	const entries = describe(await allEntries(program));
	await program.call("drain");
	await program.exited;
	results.steerAndFollowUp = {
		settledQuestion: settledQ.status,
		settledFollowUp: settledF.status,
		inboxWhileBusy,
		entries,
	};
}

// ── 4. What ThroughLine's Pi adapter sends (apps/server/src/throughline/pi/durable/adapter.ts) ─────────────────────
{
	const store = join(runDir, "s4-store");
	const cwd = join(runDir, "s4-cwd");
	const program = await launch("proof-throughline", store, cwd);
	const toolCalls: Json[] = [];
	program.onToolCall((call) => {
		toolCalls.push(call);
		program.answerTool(call.id, { content: [{ type: "text", text: `receipt: ${JSON.stringify(call.arguments)} recorded` }] });
	});
	const questions: Json[] = [];
	const answered: Json[] = [];
	program.onQuestion((question) => {
		questions.push(question);
		void program.call("answer", { key: question.key, answer: "accept" }).then((reply) => answered.push({ key: question.key, reply }));
	});
	// As the adapter does before a turn: the run mode it maps "auto" to, and ThroughLine's tool list.
	const configured = await program.call("configure", {
		conversationId: await program.root(),
		runtimeMode: "approval-required",
		tools: [{ name: "note_marker", description: "Records one marker word for this test and returns a receipt.", inputSchema: { type: "object", properties: { word: { type: "string" } }, required: ["word"] } }],
	});
	const turn = async (conversationId: number, requestId: string, content: unknown) => {
		const { submissionId } = (await program.call("submit", { conversationId, requestId, content })) as { submissionId: number };
		return String(((await program.call("wait", { submissionId })) as Json).status);
	};
	const root = await program.root();
	const toolTurn = await turn(root, "s4-tool", "Find the ThroughLine tool named note_marker with tool search and call it once with the word OSPREY. Then use the bash tool once to run: echo HERON > s4.txt\nThen reply with one sentence naming both words.");
	note(`s4: tool turn ${toolTurn}; ${toolCalls.length} ThroughLine tool call(s), ${questions.length} approval question(s)`);
	const imageTurn = await turn(root, "s4-image", [
		{ type: "text", text: "What single colour fills the attached image? Answer in one short sentence." },
		{ type: "image", data: solidPng(1600, 900, [200, 30, 30]).toString("base64"), mimeType: "image/png" },
	]);
	note(`s4: image turn ${imageTurn}`);
	// The read socket's status (Interface-Owner-Status.md), asked as `ryan session show` asks it: one connection, one call.
	const owner = JSON.parse(await readFile(join(store, "owner.lock"), "utf8")) as { reads: { socket?: string } };
	const socketStatus = await new Promise<Json>((resolve, reject) => {
		const client = connect(owner.reads.socket!);
		let data = "";
		client.setEncoding("utf8");
		client.on("connect", () => client.write(`${JSON.stringify({ kind: "call", id: "s4", method: "status", params: {} })}\n`));
		client.on("data", (chunk: string) => (data += chunk));
		client.on("error", reject);
		client.on("close", () => resolve(JSON.parse(data.trim()) as Json));
	});
	note(`s4: read socket status ${socketStatus.kind}`);
	// The adapter sends the model and thinking level when the thread's selection changes, and abort when the user stops a turn.
	const reconfigured = await program.call("configure", { conversationId: root, model: model, thinkingLevel: "high" });
	const { submissionId: stopped } = (await program.call("submit", { conversationId: root, requestId: "s4-abort", content: "Without using any tool, count from 1 to 300, one number per line, each followed by one English word." })) as { submissionId: number };
	await until(program, "the answer to stop streaming", (v) => partialText(v).length > 200);
	const aborted = await program.call("abort", { conversationId: root });
	const abortTurn = String(((await program.call("wait", { submissionId: stopped })) as Json).status);
	note(`s4: reconfigured; aborted turn settled ${abortTurn}`);
	const status = await program.call("status", { conversationId: root });
	const beforeRewind = describe(await allEntries(program));
	// A rewind to just before the image turn, as the adapter names it: the Durable id of that turn's user entry.
	const imageUser = beforeRewind.find((e) => e.kind === "pi.user" && /single colour/.test(e.text));
	const fork = (await program.call("fork", { conversationId: root, before: String(imageUser?.id) })) as { conversationId: number; head: number };
	const forkTurn = await turn(fork.conversationId, "s4-after-rewind", "Have I sent you an image in this conversation? Say yes or no, then name the word you recorded with note_marker.");
	const forkEntries = describe(((await program.call("entries", { conversationId: fork.conversationId, limit: 1000, order: "ascending" })) as { items: Json[] }).items);
	const compacted = (await program.call("compact", { conversationId: fork.conversationId, wait: true })) as Json;
	const afterCompact = describe(((await program.call("entries", { conversationId: fork.conversationId, limit: 1000, order: "ascending" })) as { items: Json[] }).items);
	const unwatched = await program.call("unwatch", { watch: program.watch }).catch((error: Error) => ({ error: error.message }));
	await program.call("drain");
	await program.exited;
	results.throughLineCalls = {
		configured,
		toolTurn,
		toolCalls,
		questions,
		answered,
		bashFile: existsSync(join(cwd, "s4.txt")) ? (await readFile(join(cwd, "s4.txt"), "utf8")).trim() : null,
		imageTurn,
		reconfigured,
		socketStatus,
		abort: { reply: aborted, turn: abortTurn },
		status,
		entries: beforeRewind,
		rewind: { before: imageUser?.id ?? null, fork, forkTurn, entries: forkEntries },
		compact: { reply: compacted, compactions: afterCompact.filter((e) => e.kind === "pi.compaction").length },
		unwatched,
	};
	await writeFile(join(evidenceDir, "s4-stderr.txt"), program.stderr());
}

results.finishedAt = new Date().toISOString();
await writeFile(join(evidenceDir, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
await writeFile(join(evidenceDir, "run-log.txt"), `${log.join("\n")}\n`);
note(`results written to ${join(evidenceDir, "results.json")}`);
