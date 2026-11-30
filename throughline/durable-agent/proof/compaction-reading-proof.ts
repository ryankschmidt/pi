// The compaction step's proof with a real model and the real handoff reader: one throwaway thread on a throwaway store,
// a few real turns, a note, one compaction, and the message the agent received saved as it was stored. Ryan, Nov 29,
// 2026, ThroughLine thread 708f03b5: "I want the main message an agent receives post-compact to match the output of the
// obsidian web clipper, plus the actual, correct, most useful and relevant list of files to read for the readback list,
// the agent's note it wrote prior to compacting, and my last message or ask."
//   node proof/compaction-reading-proof.ts <run dir> <evidence dir> [model]
// PI_DURABLE_AGENT_ENTRY names a built main.mjs (else this folder's src/main.ts). PI_LIVE_LEDGER_SETTINGS names the
// settings file the program reads in place of pi's own, so the proof changes no running agent's settings; it is where
// the proof says which reader to start. PI_DURABLE_FEATURES names the features manifest when the module under proof is
// not the shipped one. Nothing here decides pass or fail: it records what happened, in results.json and beside it.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type AgentProgram, startProgram } from "../src/client.ts";

const [runDir, evidenceDir, model = "anthropic/claude-opus-5-5"] = process.argv.slice(2) as [string, string, string?];
if (!runDir || !evidenceDir) throw new Error("usage: compaction-reading-proof.ts <run dir> <evidence dir> [model]");
const main = process.env.PI_DURABLE_AGENT_ENTRY ?? fileURLToPath(new URL("../src/main.ts", import.meta.url));
type Json = Record<string, any>;
const log: string[] = [];
const note = (line: string) => {
	log.push(`${new Date().toISOString()} ${line}`);
	process.stdout.write(`${log.at(-1)}\n`);
};
const textOf = (entry: Json): string =>
	(entry.model ?? []).flatMap((message: Json) => (typeof message.content === "string" ? [message.content] : (message.content ?? []).filter((part: Json) => part.type === "text").map((part: Json) => part.text))).join("\n");

const store = join(runDir, "store");
const cwd = join(runDir, "work");
mkdirSync(cwd, { recursive: true });
mkdirSync(evidenceDir, { recursive: true });
// A real document for the thread to be pointed at, so the list of documents to read again has something to hold.
const plan = join(cwd, "Plan.md");
writeFileSync(plan, "# Plan for the import\n\n1. Read the three export files and count their rows.\n2. Write the importer so that a row with no date is refused, with the row number in the refusal.\n3. Load the rows into the reporting table.\n");
const notes = join(cwd, "Notes.md");

const program: AgentProgram = startProgram(process.execPath, [main, "--store", store, "--agent", "compaction-reading-proof", "--cwd", cwd, "--model", model], { env: process.env });
const hello = await program.hello;
note(`started pid ${hello.pid}, ${hello.engine} ${hello.version}, entry ${main}`);
const root = await program.root();
await program.call("configure", { conversationId: root, runtimeMode: "full-access" });
const ryan = (messageId: string) => ({ by: "user", source: "native", threadId: null, scheduledTaskId: null, messageId });
const lead = { by: "agent", source: "delegate", threadId: "708f03b5-da0a-4b46-a508-1651c81ab1ff", scheduledTaskId: null, messageId: null };
const idle = async () => {
	for (;;) {
		const status = (await program.call("status")) as { liveTasks: number; openSubmissions: number };
		if (status.liveTasks === 0 && status.openSubmissions === 0) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
};
const say = async (content: string, requestId: string, sender: Json) => {
	const started = Date.now();
	const placed = (await program.call("submit", { conversationId: root, content, requestId, sender })) as { submissionId: number };
	const settled = (await program.call("wait", { submissionId: placed.submissionId })) as { status: string };
	await idle();
	note(`${requestId}: ${settled.status} in ${Date.now() - started} ms`);
	return settled.status;
};
const entries = async (): Promise<Json[]> => ((await program.call("entries", { conversationId: root, limit: 1000, order: "ascending" })) as { items: Json[] }).items;

const turns = [
	await say(`Read ${plan} in full. Then tell me in two sentences what step 2 asks for. Do not change any file.`, "p1", ryan("p1")),
	await say(`Write the file ${notes} with one line saying which step of the plan is the riskiest and why. Then tell me the line.`, "p2", ryan("p2")),
	await say(`From the lead of thread 708f03b5: step 3 is out of scope for you now; another agent has it. Rewrite ${notes} to say so in one more line.`, "p3", lead),
	await say("Good. Before anything else, call ledger_note with a note of where you are stopping and what is still owed. Then hold: build nothing more until I say go.", "p4", ryan("p4")),
];
const before = await entries();
const compactStarted = Date.now();
const compacted = (await program.call("compact", { conversationId: root, wait: true })) as Json;
const compactMs = Date.now() - compactStarted;
await idle();
note(`compact: ${JSON.stringify(compacted).slice(0, 300)} in ${compactMs} ms`);
const after = await entries();
const compaction = after.findLast((entry) => entry.kind === "pi.compaction");
const message = compaction === undefined ? "" : textOf(compaction);
writeFileSync(join(evidenceDir, "Compaction-Message.txt"), message);
// The next turn: the program asks what jumps out (an unstored message), and the agent's answer is stored.
const answerStatus = await say("Go on.", "p5", ryan("p5"));
const final = await entries();
const answer = final.findLast((entry) => entry.kind === "pi.assistant" && textOf(entry).trim().length > 0);
writeFileSync(join(evidenceDir, "Answer-After-Compaction.txt"), answer === undefined ? "" : textOf(answer));
const reads = final.filter((entry) => Number(entry.id) > Number(compaction?.id ?? 0) && entry.kind === "pi.assistant").flatMap((entry) => (entry.model ?? []).flatMap((m: Json) => (Array.isArray(m.content) ? m.content : []).filter((part: Json) => part.type === "toolCall" && part.name === "read").map((part: Json) => part.arguments?.path)));
let ledgerFile: Json | null = null;
try {
	ledgerFile = JSON.parse(readFileSync(join(store, "live-ledger.json"), "utf8")) as Json;
} catch {
	ledgerFile = null;
}
await program.call("drain");
await program.exited;
const stderr = program.stderr();
writeFileSync(join(evidenceDir, "Program-Stderr.txt"), stderr);
const results = {
	entry: main,
	model,
	settings_file: process.env.PI_LIVE_LEDGER_SETTINGS ?? null,
	features_manifest: process.env.PI_DURABLE_FEATURES ?? null,
	turns,
	entries_before_compaction: before.length,
	compaction: compaction === undefined ? null : { entry: Number(compaction.id), first_kept: compaction.head ?? null, chars: message.length, wait_ms: compactMs, by_live_ledger: message.includes("LIVE LEDGER ACCOUNT v1 ·") },
	message_has: {
		note_first: /\nYOUR NOTE, word for word/.test(message) && message.indexOf("YOUR NOTE, word for word") < message.indexOf("RYAN'S LAST MESSAGE, whole"),
		ryans_last_message_whole: message.includes("Good. Before anything else, call ledger_note with a note of where you are stopping and what is still owed. Then hold: build nothing more until I say go."),
		reading_with_template: message.includes("THE CONVERSATION, READ WITH RYAN'S RE-ENTRY TEMPLATE"),
		template_headings: ["## Coverage check", "## Resume here — as of the last visible turn", "### What this thread owes at the cutoff", "## Turn index", "## Decided, proposed, open"].map((heading) => [heading, message.includes(`\n${heading}\n`)]),
		read_these: message.split("\n").filter((line) => line.startsWith("READ ")),
		reader_line: message.split("\n").find((line) => line.startsWith("READER · ")) ?? null,
	},
	after_compaction: { turn: answerStatus, read_calls: reads, answer_chars: answer === undefined ? 0 : textOf(answer).length },
	ledger_boundaries: ledgerFile?.boundaries ?? null,
	jev_calls: ledgerFile?.jev?.calls ?? null,
	live_ledger_lines: stderr.split("\n").filter((line) => line.startsWith("live ledger")),
	log,
};
writeFileSync(join(evidenceDir, "results.json"), `${JSON.stringify(results, null, 1)}\n`);
note(`evidence in ${evidenceDir}`);
process.exit(0);
