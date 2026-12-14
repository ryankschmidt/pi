// Live Ledger's native add-on (live-ledger.ts) on a real Durable store with a faux model and a fake JEV broker: build
// steps 4 and 6 of the Live Ledger specification of Nov 11, 2026, section 16, with the later amendments (case (b)
// widened), the lead's rulings of Nov 20, 2026, and the rebuild after the outside check of round 5 (the fold in the
// background, the rewind as one commit, the thread's file from the store, real process kills). The world the tests
// run in is test/fixtures/live-ledger-world.ts; the kill tests start test/fixtures/live-ledger-kill-program.ts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { type Conversation, type ConversationId, defineDoc, defineExtension, defineTool, type EntryRecord, type JsonObject } from "@earendil-works/pi-durable";
import { admit, textSha256 } from "../src/program.ts";
import { readLiveLedgerSettings } from "../src/live-ledger.ts";
import { ANSWER_ROOM_TOKENS, compactionSettings, boundaryLine, harnessSettings, modelBoundary } from "../src/setup.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { forkConversation, rewind } from "../src/rewind.ts";
import { createWorkCheckExtension, createWorkExtension, type WorkItem, WorkDoc } from "../src/work.ts";
import { cleanup, context, countingScans, fakeJev, type Ledger, LONG, lastText, MARK, MODULE, OPERATOR, textOf, userEntry, type World, world } from "./fixtures/live-ledger-world.ts";
import { answeredSince, unopenedSince } from "../src/live-ledger.ts";

after(cleanup);
assert.ok(LONG.length >= 400);
/** Resolves once `holds` is true; fails after two seconds. */
async function until(holds: () => boolean | Promise<boolean>, what: string): Promise<void> {
	for (const started = Date.now(); !(await holds()); ) {
		assert.ok(Date.now() - started < 2000, `not within two seconds: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}
const fileOf = (w: World) => JSON.parse(readFileSync(w.file, "utf8")) as { schema: string; agentId: string; storeDir: string; conversationId: number; processedThrough: number; runs: number; counts: { open: number }; open: { by: string; words: string }[]; lastAccount: string | null };

test("(a) after one run the document's processedThrough is the run's last entry, and the thread's file is written", async () => {
	const w = await world();
	assert.equal(w.ledger.missing, undefined, w.logs.join("\n"));
	await w.say("Read the store file and tell me what it holds.");
	const entries = await w.entries();
	const ledger = await w.doc();
	assert.equal(ledger.processedThrough, Number(entries.at(-1)!.id));
	assert.equal(ledger.runs, 1);
	assert.deepEqual(ledger.items.map((item) => [item.by, item.kind, item.words]), [["unrecorded", "ask", "Read the store file and tell me what it holds."]]);
	assert.deepEqual(ledger.pending, []);
	const file = fileOf(w);
	assert.deepEqual([file.schema, file.agentId, file.storeDir, file.conversationId, file.processedThrough, file.counts.open, file.lastAccount], ["liveledger.projection.v1", "test-agent", w.storeDir, Number(w.root.id), ledger.processedThrough, 1, null]);
});

test("(b) a harness closed while the fold is asking JEV, and reopened, asks nothing twice that was already answered", async () => {
	const w = await world();
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let reached = () => {};
	const thirdAsked = new Promise<void>((resolve) => {
		reached = resolve;
	});
	// The run's typed lines and answer lines (requests 1 and 2, one wave) are answered and stored with the task before the
	// next wave starts; its first request (3) waits until the harness is closing.
	w.jev.before = async (n) => {
		if (n === 3) {
			reached();
			await gate;
		}
	};
	const id = await admit(w.root, { type: "input", content: "Count the entries in the store." }, undefined, context);
	await (await w.harness.submission(id, context))!.wait(context);
	await thirdAsked;
	const answered = w.jev.seen.slice(0, 2).map((request) => request.state);
	assert.deepEqual(w.jev.seen.slice(0, 2).map((request) => request.questions.some((q) => q.startsWith("one_task_")) || request.questions.some((q) => q.startsWith("commits_"))), [true, true]);
	const closing = w.harness.close(context);
	release();
	await closing;
	w.jev.before = undefined;
	await w.open();
	w.harness.resume();
	await w.folded();
	for (const state of answered) assert.equal(w.jev.seen.filter((request) => request.state === state).length, 1, "an answered request is read from the fold task's memo");
	assert.ok(w.jev.seen.length > 3, "the reopened task went on asking what was not answered");
	const ledger = await w.doc();
	assert.equal(ledger.runs, 1);
	assert.deepEqual(ledger.pending, []);
	assert.equal(ledger.items.length, 1);
});

test("(b, widened) a folded run's end, started again after a reopen, sends no request and leaves the document unchanged", async () => {
	const w = await world();
	await w.say("Name the newest entry.");
	const entries = await w.entries();
	const user = entries.find((entry) => entry.kind === "pi.user")!;
	const answer = entries.findLast((entry) => entry.kind === "pi.assistant")!;
	const before = JSON.stringify(await w.doc());
	await w.harness.close(context);
	await w.open();
	const asked = w.jev.seen.length;
	// The run-end task again, with the same run: it queues the run and starts a fold, which finds nothing new to read.
	const taskId = await w.root.commit((tx) => tx.createTask(w.ledger.startTask, { first: Number(user.id), answer: Number(answer.id), last: Number(entries.at(-1)!.id) }, { ownership: { kind: "conversation" } }), context);
	assert.equal((await w.harness.waitForTask(taskId, context)).state.outcome.status, "completed");
	await w.folded();
	assert.equal(w.jev.seen.length, asked, "no request");
	assert.equal(JSON.stringify(await w.doc()), before, "the document is byte for byte the same");
	assert.deepEqual(await w.harness.snapshot(w.ledger.queue, w.root.id, context), { runs: [], task: null }, "the queue is empty and names no fold");
});

test("(c) the compaction getter: each model's boundary line, no overrides without autoCompact, today's settings without boundary settings", () => {
	const settings = SettingsManager.inMemory({ compaction: { reserveTokens: 9000, modelOverrides: { "a/b": { reserveTokens: 7000 } } } });
	const models = () => [
		{ provider: "p", id: "big", contextWindow: 872000 },
		{ provider: "p", id: "small", contextWindow: 200000 },
		{ provider: "p", id: "unknown", contextWindow: 0 },
	];
	const boundary = { autoCompact: true, boundaryTokens: 500000, boundaryFraction: 0.75, modelBoundaryTokens: {}, keepRecentTokens: 20000, models };
	assert.equal(boundaryLine({ provider: "p", id: "big", contextWindow: 872000 }, boundary), 500000);
	assert.equal(boundaryLine({ provider: "p", id: "small", contextWindow: 200000 }, boundary), 150000);
	assert.deepEqual(harnessSettings(settings, boundary).compaction, {
		enabled: true,
		backgroundTokens: 0,
		keepRecentTokens: 20000,
		reserveTokens: 16384,
		modelOverrides: { "p/big": { reserveTokens: 372000 }, "p/small": { reserveTokens: 50000 } },
	});
	assert.deepEqual(harnessSettings(settings, { ...boundary, autoCompact: false }).compaction, { enabled: true, backgroundTokens: 0, keepRecentTokens: 20000, reserveTokens: 16384 });
	// Without boundary settings (Live Ledger absent or switched off): exactly what the program does today.
	assert.deepEqual(harnessSettings(settings).compaction, compactionSettings(settings));
	assert.deepEqual(harnessSettings(settings, undefined).compaction, compactionSettings(settings));
});

test("(d, e) a compaction carries Live Ledger's account, no model writes a summary, and the agent is asked what jumps out until it answers", async () => {
	const w = await world({ settings: { keepRecentTokens: 400 } });
	await w.say("First, list the files in the store folder.");
	await w.say("Then tell me which is the largest.");
	await w.compact("check the tests before anything else");
	const compaction = (await w.entries()).findLast((entry) => entry.kind === "pi.compaction")!;
	assert.ok(compaction, "a pi.compaction entry");
	const account = textOf(compaction);
	assert.ok(account.includes(MARK), account.slice(0, 200));
	assert.ok(account.includes("Instructions supplied with this compact: check the tests before anything else"));
	assert.ok(!account.includes("Ryan typed with this compact"));
	assert.ok(account.includes("YOUR NOTE — you wrote no note before this compaction."));
	// No sender was recorded for these two messages, so the last one the thread received is carried whole, and said to be nobody's by the record.
	assert.match(account, /\nTHE LAST MESSAGE THIS THREAD RECEIVED, whole — from sender not recorded, entry \d+, [^\n]*; no message here is recorded as typed by Ryan\nThen tell me which is the largest\.\n/);
	// The conversation as the handoff reader read it (here a stand-in), printed as the reader gave it.
	assert.match(account, /\nWHERE THE WORK STANDS — as an outside reader \(stand-in at none effort\) read it with Ryan's re-entry template: the whole conversation, 2 turns, entries \d+ to \d+\.[^\n]*\n# ThroughLine thread test-agent\n/);
	assert.ok(account.includes("### What this thread owes at the cutoff\nA reading of 2 turns by the stand-in reader.\n"));
	assert.match(account, /\nREADING · entries \d+ to \d+ · 2 turns · 1 pass · \d+ seconds · what went in and what came out: [^\n]*\/live-ledger-reader\/through-entry-\d+\n/);
	// The reader was started once, on the whole conversation as one JSON line per message, with no note.
	assert.equal(w.readerCalls().length, 1);
	const call = w.readerCalls()[0]!;
	assert.deepEqual(call.lines.filter((line) => line.message?.role === "user").map((line) => line.message!.content), ["First, list the files in the store folder.", "Then tell me which is the largest."]);
	assert.equal(call.note, null);
	assert.equal(call.args[call.args.indexOf("--format") + 1], "pi");
	// What is left beside the store, in one folder a person can open: what the reader was sent and what it wrote. Not the conversation's entries again.
	const kept = call.args[call.args.indexOf("--out-dir") + 1]!;
	assert.match(kept, /\/store\/live-ledger-reader\/through-entry-\d+$/);
	// Only what went in, what came out and how it ran are kept; the reader's other files repeat them.
	for (const file of ["Reader-Prompt-Pass-1.txt", "Reentry.md", "Reader-Run.json"]) assert.ok(existsSync(join(kept, file)), file);
	for (const file of ["Handoff.md", "Reader-Answers.json", "Reader-Answers-Pass-1.json", "Turn-Index.json", "turn-facts.json"]) assert.ok(!existsSync(join(kept, file)), `${file} is removed`);
	assert.ok(!existsSync(call.args[call.args.indexOf("--transcript") + 1]!) && !existsSync(join(kept, "session-md")), "the copy of the conversation made for the reader is removed");
	// JEV's filing is switched on in this world (the retiring path), so its own reading list lines follow the record's.
	assert.ok(account.includes("shape statements: not on this host"));
	assert.equal(w.summaries(), 0, "the faux provider received no request with the summarizer's system prompt");

	// (e) The next request ends with the ask; it is in no stored entry; a 400-character answer ends it.
	const asked = w.requests.length;
	await w.say("carry on");
	assert.equal(lastText(w.requests[asked]!), "[live ledger] Ryan's two questions at the end of the account have no answer from you yet. Read each document on the readback list in full. What jumps out at you, and how does it map to your work? Read “Choose the Strongest Design for the Outcome Requested” in full too. What jumps out at you about it? Do you notice anything defensible in your work or your environment, and what's the strongest design choice for each, measured against the words I used to ask for it?");
	for (const entry of await w.entries()) assert.ok(!textOf(entry).includes("[live ledger]"), `entry ${Number(entry.id)} holds the ask`);
	const next = w.requests.length;
	await w.say("and now the smallest");
	assert.equal(lastText(w.requests[next]!), "and now the smallest");
	const ledger = await w.doc();
	const boundary = ledger.boundaries.at(-1)!;
	assert.deepEqual([boundary.entry, boundary.reason, boundary.byLiveLedger, boundary.secondAsk], [Number(compaction.id), "manual", true, "none"]);
	assert.equal(boundary.answer?.ownWords, 0.9);
	assert.equal(fileOf(w).lastAccount, account, "the file beside the store carries the account as the agent received it");
});

test("an answer after a compaction that JEV reads as a repeat is asked for once more, and never a third time", async () => {
	const w = await world({ settings: { keepRecentTokens: 400 }, jev: fakeJev((q) => (q === "one_task" ? 0.9 : q === "own_words" ? 0.2 : 0.1)) });
	await w.say("First, list the files in the store folder.");
	await w.say("Then tell me which is the largest.");
	await w.compact();
	await w.say("carry on");
	assert.equal((await w.doc()).boundaries.at(-1)!.secondAsk, "due");
	const second = w.requests.length;
	await w.say("go on");
	assert.equal(lastText(w.requests[second]!), "[live ledger] Your answer after the boundary repeated the account, or came before you opened these documents on your readback list: none. Read them in full, and tell Ryan what jumps out at you about them? How does the material map to the work you are doing?");
	assert.equal((await w.doc()).boundaries.at(-1)!.secondAsk, "done");
	const third = w.requests.length;
	await w.say("and again");
	assert.equal(lastText(w.requests[third]!), "and again");
});

/** A file one read of which is 2,375 tokens to the faux model: 9,500 characters. */
const bigFile = (w: World): string => {
	const big = join(w.tmp, "big.txt");
	writeFileSync(big, "word ".repeat(1900));
	return big;
};
/**
 * The faux model reads the file again and again, so its context passes its boundary line in the middle of the run
 * and Pi Durable compacts there. Once Live Ledger has written to it, it answers with `answer`.
 */
const readsPastTheLine = (w: World, answer: string = LONG): void => {
	const big = bigFile(w);
	for (let i = 0; i < 8; i++) w.script.push((transcript) => (lastText(transcript.messages).startsWith("[live ledger]") ? fauxAssistantMessage(answer) : fauxAssistantMessage(fauxToolCall("read", { path: big }), { stopReason: "toolUse" })));
};
const ASKED = "[live ledger] Ryan's two questions at the end of the account have no answer from you yet. ";
const KEEP_WORKING = "[live ledger] Your answer is saved. Tools are available again. Resume the outcome Ryan asked for, not a plan your reflection ruled out. Check his original words and later changes against the next step. If you found a material conflict, withdraw the affected proposal and any request to approve it. Keep the useful work. Adopt the strongest alternative or investigate until you find one. Within your authority, change the work and test it against the failure before you ask for approval. Show what changed and what remains unproved. If the plan still serves the outcome, continue from the first unfinished step. Honor any hold or stop.";

// Ryan, Nov 30, 2026, thread 708f03b5: "If it's automatic compacting, we can keep trying where the agent keeps moving and doesn't have to stop."
test("after an automatic compaction the answer to the onboarding question does not end the run: it goes on once, on a message recorded as the system's", async () => {
	// A window the account fits in with room to spare, as on every real model: the line is at 9,000 of 12,000 tokens.
	const w = await world({ contextWindow: 12_000, settings: { keepRecentTokens: 400 } });
	readsPastTheLine(w);
	const first = w.requests.length;
	const settled = await w.say("Read big.txt until you know its last word.");
	w.script.length = 0;
	const entries = await w.entries();
	assert.equal(entries.filter((entry) => entry.kind === "pi.compaction").length, 1, "the reads carried the run past the line and Pi Durable compacted, once");
	const at = entries.findIndex((entry) => entry.kind === "pi.compaction");
	const compaction = entries[at]!;
	assert.equal((compaction.data as { reason?: string }).reason, "threshold", "an automatic compaction, by Pi Durable's own record");
	const account = textOf(compaction);
	assert.ok(account.includes(MARK) && account.includes("\n- Leave the message this compaction interrupted out of your answer. When your answer is saved you are told so in this same turn, every tool runs again, and you go back to that message then.\n"), account.slice(-300));
	// The onboarding question comes in the middle of the run; its answer is followed by one more request, the work going on.
	const asked = w.requests.findIndex((request, i) => i > first && lastText(request).startsWith(ASKED));
	assert.ok(asked > first, "the question was asked after the reads, in the same run");
	assert.equal(w.requests.length, asked + 2, "the answer did not end the run");
	assert.equal(lastText(w.requests[asked + 1]!), KEEP_WORKING, "the next request ends with the message, and no question is asked again");
	// After the compaction: the answer, who sends the next message, the message, and the answer the run ends on.
	const after = entries.slice(at + 1).filter((entry) => ["pi.assistant", "pi.user", "throughline.sender"].includes(entry.kind));
	assert.deepEqual(after.map((entry) => entry.kind), ["pi.assistant", "throughline.sender", "pi.user", "pi.assistant"]);
	assert.equal(textOf(after[2]), KEEP_WORKING);
	const record = after[1]!.data as { textSha256?: string; sender?: unknown };
	assert.equal(record.textSha256, textSha256(KEEP_WORKING), "the record carries the hash Live Ledger and the session command join a message to its sender by");
	assert.deepEqual(record.sender, { by: "system", source: "live-ledger", threadId: null, scheduledTaskId: null, messageId: null });
	assert.equal(settled.status, "done");
	assert.deepEqual(w.reports, [], "nothing was reported by the hook or its task");
	// JEV's filing is switched on in this world (the retiring path): the message is nobody's ask, and is not filed as one.
	assert.deepEqual((await w.doc()).items.filter((item) => item.words.includes("[live ledger]")), []);
	assert.equal((await w.doc()).runs, 1, "one run, not two");
	// Once for a compaction: the next message is answered as any other, and no second message is written.
	const next = w.requests.length;
	await w.say("And the first word?");
	assert.equal(w.requests.length, next + 1);
	assert.equal(lastText(w.requests[next]!), "And the first word?");
	assert.equal((await w.entries()).filter((entry) => entry.kind === "pi.user" && textOf(entry) === KEEP_WORKING).length, 1);
});

// Order A, Dec 6, 2026: the deliverables check is installed after Live Ledger (main.ts), because Durable takes the first
// `onYield` result. With a message of Ryan's left untouched, keep-working still goes first, and the reminder after it.
test("with the end-of-answer deliverables check installed after it, keep-working still fires once, and the reminder comes after", async () => {
	const w = await world({ contextWindow: 12_000, settings: { keepRecentTokens: 400 }, after: [createWorkExtension(), createWorkCheckExtension()], owed: true });
	const big = bigFile(w);
	// The last user message: a changed section can follow it as a system message (the reminder fills in the entry).
	const lastUser = (messages: Message[]) => lastText(messages.filter((message) => message.role === "user"));
	for (let i = 0; i < 12; i++) w.script.push((transcript) => (/^\[(live ledger|deliverables)\]/.test(lastUser(transcript.messages)) ? fauxAssistantMessage(LONG) : fauxAssistantMessage(fauxToolCall("read", { path: big }), { stopReason: "toolUse" })));
	const first = w.requests.length;
	const settled = await w.say("Read big.txt until you know its last word.", w.root, { by: "user", source: "web", threadId: null, scheduledTaskId: null, messageId: null });
	w.script.length = 0;
	assert.equal(settled.status, "done");
	assert.equal((await w.entries()).filter((entry) => entry.kind === "pi.compaction").length, 1);
	const asked = w.requests.findIndex((request, i) => i > first && lastText(request).startsWith(ASKED));
	assert.ok(asked > first);
	assert.equal(lastText(w.requests[asked + 1]!), KEEP_WORKING, "Live Ledger's continuation is first");
	assert.ok(lastUser(w.requests[asked + 2]!).startsWith("[deliverables]"), "the deliverables reminder after it");
	assert.equal(w.requests.length, asked + 3, "and then the run ended");
	const users = (await w.entries()).filter((entry) => entry.kind === "pi.user").map(textOf);
	assert.equal(users.filter((text) => text === KEEP_WORKING).length, 1);
	assert.equal(users.filter((text) => text.startsWith("[deliverables]")).length, 1);
	assert.deepEqual(w.logs.filter((line) => line.startsWith("owed work")), []);
});

// Ryan, Dec 6, 2026, thread 95aab643, on an agent that worked two hours after a compaction without answering: "Make this
// your priority to land first, please." Reading still runs before the answer; any other tool waits for it.
test("after a compaction a tool other than reading is blocked with the reason until the agent answers, and runs after", async () => {
	let acted = 0;
	const act = defineExtension({
		name: "test-act",
		tools: [defineTool({ name: "act", description: "Changes something.", parameters: { type: "object", properties: {}, additionalProperties: false } as never, execute: async () => { acted++; return { output: [{ type: "text", text: "acted" }] }; } } as never)],
	});
	const w = await world({ contextWindow: 12_000, settings: { keepRecentTokens: 400 }, after: [act] });
	const big = bigFile(w);
	let phase = 0;
	for (let i = 0; i < 14; i++) {
		w.script.push((transcript) => {
			if (phase === 0 && !lastText(transcript.messages).startsWith("[live ledger]")) return fauxAssistantMessage(fauxToolCall("read", { path: big }), { stopReason: "toolUse" });
			phase++;
			// 1: asked the question, it reads and tries to act; 2: answers; 3: told to keep working, acts; then done.
			if (phase === 1) return fauxAssistantMessage([fauxToolCall("read", { path: big }), fauxToolCall("act", {})], { stopReason: "toolUse" });
			if (phase === 2) return fauxAssistantMessage(LONG);
			if (phase === 3) return fauxAssistantMessage(fauxToolCall("act", {}), { stopReason: "toolUse" });
			return fauxAssistantMessage("Done.");
		});
	}
	const settled = await w.say("Read big.txt until you know its last word, then act.");
	w.script.length = 0;
	assert.equal(settled.status, "done");
	const entries = await w.entries();
	const at = entries.findIndex((entry) => entry.kind === "pi.compaction");
	assert.ok(at >= 0, "the reads carried the run past the line and Pi Durable compacted");
	const results = entries.slice(at + 1).filter((entry) => entry.kind === "pi.tool-result").map(textOf);
	assert.ok(results.length >= 3, results.join("\n---\n"));
	// The two calls of one answer: the block is written as soon as it is decided, the read when it has run.
	const blocked = results.filter((text) => text.includes("[live ledger] act did not run."));
	assert.equal(blocked.length, 1, results.map((text) => text.slice(0, 120)).join(" || "));
	assert.ok(blocked[0]!.includes("answer his two questions in one message of your own") && blocked[0]!.includes("what you misremember") && !blocked[0]!.includes("400"), blocked[0]);
	assert.ok(results.slice(0, 2).some((text) => text.startsWith("word ")), "the read beside it ran before the answer");
	assert.equal(acted, 1, "act ran once: after the answer, not before it");
	assert.ok(results.at(-1)!.includes("acted"), "the call after the answer ran");
	assert.equal(phase, 4);
	assert.deepEqual(w.reports, [], "nothing was reported by the hooks or their tasks");
});

test("with no compaction in the conversation every tool runs as before", async () => {
	let acted = 0;
	const act = defineExtension({
		name: "test-act",
		tools: [defineTool({ name: "act", description: "Changes something.", parameters: { type: "object", properties: {}, additionalProperties: false } as never, execute: async () => { acted++; return { output: [{ type: "text", text: "acted" }] }; } } as never)],
	});
	const w = await world({ after: [act] });
	w.script.push(() => fauxAssistantMessage(fauxToolCall("act", {}), { stopReason: "toolUse" }), () => fauxAssistantMessage("Done."));
	const settled = await w.say("Act.");
	assert.equal(settled.status, "done");
	assert.equal(acted, 1);
});

const OWED_SHORT = "[live ledger] Your message just now is not taken as your answer to Ryan's two questions: it is under 400 characters, and no answer that engages with the onboarding material is that short. His questions come before any other work. Read each document on your readback list, then answer both questions, at the end of the account, in one message.";
const owedWords = (_compaction: number) => OWED_SHORT;

// Ryan, Dec 8, 2026, thread 076a04d0, on a conversation that answered in one word after a compaction: "one skip is one too many."
test("after an automatic compaction a short text does not end the run: it goes on, on a message that says the onboarding is owed, and the long answer that follows is taken as the first", async () => {
	const w = await world({ contextWindow: 12_000, settings: { keepRecentTokens: 400 } });
	const big = bigFile(w);
	let short = 0;
	// Reads past the line; then one short text; then the onboarding.
	for (let i = 0; i < 9; i++)
		w.script.push((transcript) =>
			!lastText(transcript.messages).startsWith("[live ledger]") ? fauxAssistantMessage(fauxToolCall("read", { path: big }), { stopReason: "toolUse" }) : short++ === 0 ? fauxAssistantMessage("Read.") : fauxAssistantMessage(LONG),
		);
	const first = w.requests.length;
	const settled = await w.say("Read big.txt until you know its last word.");
	w.script.length = 0;
	const entries = await w.entries();
	const at = entries.findIndex((entry) => entry.kind === "pi.compaction");
	const compaction = Number(entries[at]!.id);
	assert.equal((entries[at]!.data as { reason?: string }).reason, "threshold");
	const asked = w.requests.findIndex((request, i) => i > first && lastText(request).startsWith(ASKED));
	assert.equal(w.requests.length, asked + 3, "the short text, the onboarding, and the work going on: three requests after the compaction");
	// The request after the short text holds the message, and ends with the question that is still owed.
	assert.ok(w.requests[asked + 1]!.some((message) => message.role === "user" && lastText([message]) === owedWords(compaction)));
	assert.ok(lastText(w.requests[asked + 1]!).startsWith(ASKED));
	assert.equal(lastText(w.requests[asked + 2]!), KEEP_WORKING, "the long answer is the first answer, so the run goes on as after any automatic compaction");
	const after = entries.slice(at + 1).filter((entry) => ["pi.assistant", "pi.user", "throughline.sender"].includes(entry.kind));
	assert.deepEqual(after.map((entry) => entry.kind), ["pi.assistant", "throughline.sender", "pi.user", "pi.assistant", "throughline.sender", "pi.user", "pi.assistant"]);
	assert.equal(textOf(after[2]), owedWords(compaction));
	const record = after[1]!.data as { requestId?: string; textSha256?: string; sender?: unknown };
	assert.equal(record.requestId, `live-ledger:answer-owed:${compaction}:1`);
	assert.equal(record.textSha256, textSha256(owedWords(compaction)));
	assert.deepEqual(record.sender, { by: "system", source: "live-ledger", threadId: null, scheduledTaskId: null, messageId: null });
	assert.equal(settled.status, "done");
	assert.deepEqual(w.reports, []);
	assert.equal((await w.doc()).runs, 1, "one run, not three");
});

test("a model that never answers at length is asked until the circuit breaker, ten times, and no more: the run then ends with the question still owed", async () => {
	const w = await world({ contextWindow: 40_000, settings: { keepRecentTokens: 400, boundaryTokens: 9_000 } });
	const big = bigFile(w);
	for (let i = 0; i < 30; i++) w.script.push((transcript) => (lastText(transcript.messages).startsWith("[live ledger]") ? fauxAssistantMessage("Read.") : fauxAssistantMessage(fauxToolCall("read", { path: big }), { stopReason: "toolUse" })));
	const first = w.requests.length;
	const settled = await w.say("Read big.txt until you know its last word.");
	w.script.length = 0;
	const entries = await w.entries();
	assert.equal(entries.filter((entry) => entry.kind === "pi.compaction").length, 1);
	const compaction = Number(entries.findLast((entry) => entry.kind === "pi.compaction")!.id);
	const asked = w.requests.findIndex((request, i) => i > first && lastText(request).startsWith(ASKED));
	assert.equal(w.requests.length, asked + 11, "eleven short texts: the first and one after each of the ten messages");
	assert.equal(entries.filter((entry) => entry.kind === "pi.user" && textOf(entry) === owedWords(compaction)).length, 10);
	assert.deepEqual(
		entries.filter((entry) => entry.kind === "throughline.sender").map((entry) => (entry.data as { requestId?: string }).requestId),
		Array.from({ length: 10 }, (_, i) => `live-ledger:answer-owed:${compaction}:${i + 1}`),
	);
	assert.equal(settled.status, "done");
	const next = w.requests.length;
	await w.say("Go on.");
	assert.ok(lastText(w.requests[next]!).startsWith(ASKED), "the question is still owed an answer");
});

test("after a compaction that was asked for, a short text does not end the run either, and the long answer that follows ends it: the hold stands", async () => {
	const w = await world({ settings: { keepRecentTokens: 400 } });
	await w.say("First, list the files in the store folder.");
	await w.say("Then tell me which is the largest.");
	await w.compact();
	const compaction = Number((await w.entries()).findLast((entry) => entry.kind === "pi.compaction")!.id);
	w.script.push(() => fauxAssistantMessage("KESTREL"));
	const first = w.requests.length;
	const settled = await w.say("Which word did I ask you to remember? Reply with the word only.");
	assert.equal(w.requests.length, first + 2, "the one word, then the onboarding; nothing after it");
	assert.ok(w.requests[first + 1]!.some((message) => message.role === "user" && lastText([message]) === owedWords(compaction)));
	const entries = await w.entries();
	const after = entries.slice(entries.findIndex((entry) => Number(entry.id) === compaction) + 1).filter((entry) => ["pi.assistant", "pi.user", "throughline.sender"].includes(entry.kind));
	assert.deepEqual(after.map((entry) => entry.kind), ["pi.user", "pi.assistant", "throughline.sender", "pi.user", "pi.assistant"]);
	assert.equal(textOf(after[1]), "KESTREL");
	assert.equal(textOf(after[4]), LONG);
	assert.ok(!entries.some((entry) => textOf(entry) === KEEP_WORKING), "a compaction that was asked for holds after the answer");
	assert.equal(settled.status, "done");
	assert.equal((await w.doc()).boundaries.at(-1)!.reason, "manual");
});

test("an account too large for the room under the line: the compaction that follows the message at once ends the run, so nothing loops", async () => {
	// A window of 3,000 tokens: the account, the answer and the message together pass the line of 2,250 again.
	const w = await world({ settings: { keepRecentTokens: 400 } });
	w.script.push(() => fauxAssistantMessage(fauxToolCall("read", { path: bigFile(w) }), { stopReason: "toolUse" }));
	const first = w.requests.length;
	const settled = await w.say("Read big.txt and tell me its last word.");
	const entries = await w.entries();
	const kinds = entries.slice(entries.findIndex((entry) => entry.kind === "pi.compaction")).filter((entry) => ["pi.compaction", "pi.assistant", "pi.user", "throughline.sender"].includes(entry.kind)).map((entry) => entry.kind);
	assert.deepEqual(kinds, ["pi.compaction", "pi.assistant", "throughline.sender", "pi.user", "pi.compaction", "pi.assistant"], "the second compaction came with no work between, and its answer ended the run");
	assert.equal(entries.filter((entry) => entry.kind === "pi.user" && textOf(entry) === KEEP_WORKING).length, 1, "the message was written once");
	assert.equal(w.requests.length, first + 3);
	assert.ok(lastText(w.requests[first + 2]!).startsWith(ASKED));
	assert.equal(settled.status, "done");
});

test("a program named in the agent's note is not on the readback list; a text file named beside it is", async () => {
	const w = await world({ settings: { keepRecentTokens: 400, noteWindowTokens: 2200 } });
	const program = join(w.tmp, "node");
	writeFileSync(program, Buffer.concat([Buffer.from("\u00cf\u00fa\u00ed\u00fe"), Buffer.alloc(64), Buffer.from("not text")]));
	const notes = join(w.tmp, "Plan.md");
	writeFileSync(notes, "# Plan\n\nOne step.\n");
	const note = `The launcher's line is: exec ${program} ${notes}`;
	await w.say("First, list the files in the store folder.");
	w.script.push(() => fauxAssistantMessage(fauxToolCall("ledger_note", { note }), { stopReason: "toolUse" }));
	await w.say("Keep going.");
	assert.equal((await w.doc()).note?.words, note);
	await w.compact();
	const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction" && textOf(entry).includes(MARK)));
	const rows = account.split("\n").filter((line) => line.startsWith("READ "));
	assert.ok(rows.some((line) => line.startsWith(`READ ${notes} | named in your note`)), rows.join("\n"));
	assert.ok(!rows.some((line) => line.startsWith(`READ ${program} `)), rows.join("\n"));
});

test("(f) the agent is asked for a note near the boundary line, ledger_note saves it, and it is in the next account byte for byte", async () => {
	// Asked from 2,200 tokens before the boundary line of 2,250 (75 percent of 3,000): from a context of 50 tokens.
	const w = await world({ settings: { keepRecentTokens: 400, noteWindowTokens: 2200 } });
	const note = "I am halfway through entry 7.\n  Check the lock file first — it was stale twice.";
	await w.say("First, list the files in the store folder.");
	await w.say("Then tell me which is the largest.");
	w.script.push(
		() => fauxAssistantMessage(fauxToolCall("ledger_view", {}), { stopReason: "toolUse" }),
		() => fauxAssistantMessage(fauxToolCall("ledger_note", { note }), { stopReason: "toolUse" }),
	);
	const asked = w.requests.length;
	await w.say("Keep going.");
	const ask = lastText(w.requests[asked]!);
	assert.match(ask, /^\[live ledger\] Your context is at [\d,]+ tokens\. At 2,250 it is compacted: you keep the last 400 tokens word for word and get the ledger's account of everything before them\. /);
	assert.ok(ask.includes("Write down where you are stopping, which the account cannot hold: the user's last request") && ask.endsWith("Call ledger_note with it. It comes back to you first, word for word."));
	const results = (await w.entries()).filter((entry) => entry.kind === "pi.tool-result").map(textOf);
	assert.ok(ask.includes("The account will hold a reading of the whole conversation that an outside reader writes from Ryan's re-entry template, his last message whole, the file that holds an index of every turn, and the documents to read again: a document stays on that list to read in full when your note names it, an open step names it as evidence, or it was named or written since the last compaction; ledger_view shows this thread's record now: every message with its sender and entry number, and the files you wrote and read."), "the one sentence of the note request that says what the account and ledger_view hold");
	const view = results.find((text) => text.startsWith("LIVE LEDGER · this thread's record · as of entry "))!;
	assert.ok(view, results.join("\n---\n").slice(0, 400));
	assert.ok(view.includes("MESSAGES THIS THREAD RECEIVED — 3; each with its entry number, sender, time and first words"));
	assert.match(view, /\n\[entry \d+\] sender not recorded · [^\n]* · 11 characters · “Keep going\.”\n/);
	// With JEV's filing switched on, its sections follow the thread's record.
	assert.ok(view.includes("FILED BY JEV — ") && view.includes("STILL OPEN — asked for and not reported done"));
	const facts = JSON.parse(view.split("\n").at(-1)!) as { context_tokens: number; note_asked_from: number; boundary_at: number; note_saved_chars: number };
	assert.deepEqual([facts.note_asked_from, facts.boundary_at, facts.note_saved_chars], [50, 2250, 0]);
	assert.ok(facts.context_tokens > 0);
	assert.ok(results.includes(`Note saved (${note.length} characters). It comes back to you word for word after the boundary. Keep working; write a new one if your work moves on.`));
	// The request after the note carries the second form.
	assert.ok(lastText(w.requests.at(-1)!).startsWith(`[live ledger] Your note is saved (${note.length} characters). The boundary comes at 2,250 tokens.`));
	assert.equal((await w.doc()).note?.words, note);
	await w.compact();
	const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction" && textOf(entry).includes(MARK)));
	// The note comes first, under its own heading, before his last message and before the reading.
	const accountLines = account.split("\n");
	const resume = accountLines.findIndex((line) => line.startsWith("YOUR NOTE, word for word"));
	assert.ok(resume > 0, "the note has its heading");
	assert.equal(accountLines.slice(resume + 1, resume + 1 + note.split("\n").length).join("\n"), note, "the note, byte for byte, under its heading");
	assert.ok(resume < accountLines.findIndex((line) => line.startsWith("THE LAST MESSAGE THIS THREAD RECEIVED")), "the note is what comes back first");
	assert.ok(resume < accountLines.findIndex((line) => line.startsWith("WHERE THE WORK STANDS — ")), "before the reading");
	assert.equal(w.readerCalls().at(-1)!.note, note, "the reader is given the note as the agent's own file, to compare with what came after it");
	// An empty note is refused and the stored note stays. After the compaction the agent answers first: until then every
	// tool but reading waits (answerFirstHook, Dec 6, 2026).
	w.script.push(() => fauxAssistantMessage(LONG));
	await w.say("What jumps out at you?");
	w.script.push(() => fauxAssistantMessage(fauxToolCall("ledger_note", { note: "  \n " }), { stopReason: "toolUse" }));
	await w.say("One more.");
	assert.ok((await w.entries()).filter((entry) => entry.kind === "pi.tool-result").map(textOf).some((text) => text.includes("Note not saved: it was empty.")));
});

test("(g) a submit with a sender gives items by the operator, one without gives unrecorded, and a queued message gets its sender once placed", async () => {
	const w = await world();
	await w.say("Summarize the first file.", w.root, OPERATOR);
	await w.say("Summarize the second file.");
	// A program using the user account is not a human message; preserve the production attribution boundary.
	await w.say("Summarize the program file.", w.root, { ...OPERATOR, source: "native" });
	// A message admitted while the run is busy: its sender entry lies in the first run's range, its user entry in the next.
	let finish = () => {};
	const held = new Promise<void>((resolve) => {
		finish = resolve;
	});
	let running = () => {};
	const started = new Promise<void>((resolve) => {
		running = resolve;
	});
	w.script.push(async () => {
		running();
		await held;
		return fauxAssistantMessage(LONG);
	});
	const busy = await admit(w.root, { type: "input", content: "Summarize the third file.", requestId: "third" }, OPERATOR, context);
	await started;
	const queued = await admit(w.root, { type: "input", content: "Summarize the fourth file.", requestId: "fourth", whenBusy: "followUp" }, { ...OPERATOR, by: "agent", threadId: "thread-9" }, context);
	finish();
	await (await w.harness.submission(busy, context))!.wait(context);
	await (await w.harness.submission(queued, context))!.wait(context);
	await w.root.waitForIdle(context);
	await w.folded();
	const ledger = await w.doc();
	const by = Object.fromEntries(ledger.items.filter((item) => item.kind === "ask").map((item) => [item.words, item.by]));
	assert.deepEqual(by, {
		"Summarize the first file.": "operator",
		"Summarize the second file.": "unrecorded",
		"Summarize the program file.": "unrecorded",
		"Summarize the third file.": "operator",
		"Summarize the fourth file.": "other-agent",
	});
	assert.deepEqual(ledger.unplacedSenders, []);
	const senders = (await w.entries()).filter((entry) => entry.kind === "throughline.sender");
	assert.equal(senders.length, 4);
	// The same request id again admits nothing and writes no second sender entry.
	assert.equal(await admit(w.root, { type: "input", content: "Summarize the third file.", requestId: "third" }, OPERATOR, context), busy);
	assert.equal((await w.entries()).filter((entry) => entry.kind === "throughline.sender").length, 4);
});

test("the line this program adds for an attached image is not read as a line the sender typed, and is not in the sender's hash", async () => {
	const w = await world();
	const typed = "Describe this picture.";
	const added = "[Image: original 3000x1500, shown at 2000x1000. Multiply coordinates by 1.50 to map them to the original.]";
	const id = await admit(w.root, { type: "input", content: [{ type: "text", text: typed }, { type: "text", text: added }] }, OPERATOR, context);
	await (await w.harness.submission(id, context))!.wait(context);
	await w.root.waitForIdle(context);
	await w.folded();
	assert.deepEqual((await w.doc()).items.map((item) => [item.by, item.words]), [["operator", typed]]);
	const record = (await w.entries()).find((entry) => entry.kind === "throughline.sender")!.data as { textSha256: string };
	assert.equal(record.textSha256, textSha256(typed));
	assert.equal(record.textSha256, textSha256([{ type: "text", text: typed }]));
});

test("(h) with the module folder absent the add-on has no hook and no tool, one line is logged, and compaction is what it is today", async () => {
	const w = await world({ dir: join(tmpdir(), "no-such-live-ledger-module") });
	assert.match(w.ledger.missing ?? "", /^live ledger unavailable: no installed copy at /);
	assert.deepEqual(w.logs, [w.ledger.missing]);
	assert.equal(w.ledger.extension.name, "live-ledger");
	assert.deepEqual([w.ledger.extension.tools, w.ledger.extension.hooks], [undefined, undefined]);
	// Its task names stay defined, as tasks that end at once (a store may still hold one from an earlier start).
	assert.deepEqual(w.ledger.extension.tasks?.map((task) => task.definition.name), ["liveledger.fold-start", "liveledger.fold", "liveledger.keep-working"]);
	assert.equal(w.ledger.boundary, undefined);
	assert.equal(w.ledger.syncFile, undefined);
	assert.deepEqual(w.ledger.readOnlyTools, []);
	const settings = SettingsManager.inMemory({});
	assert.deepEqual(harnessSettings(settings, w.ledger.boundary).compaction, compactionSettings(settings));
	// The agent runs as it does today: an answer, no document, no file.
	assert.equal((await w.say("hello")).status, "done");
	assert.ok(!existsSync(w.file));
	assert.deepEqual(w.reports, []);
});

test("a line per model: modelBoundaryTokens names Fable's line while every other model keeps the shared one", () => {
	const models = () => [
		{ provider: "anthropic", id: "claude-fable-5-2", contextWindow: 1000000 },
		{ provider: "openrouter", id: "anthropic/claude-fable-5.2", contextWindow: 1000000 },
		{ provider: "anthropic", id: "claude-opus-5-5", contextWindow: 1000000 },
		{ provider: "openai-codex", id: "gpt-6-sol", contextWindow: 872000 },
		{ provider: "local", id: "tiny", contextWindow: 32000 },
	];
	const named = { "claude-fable-*": 800000, "openrouter/anthropic/claude-fable-*": 700000, "anthropic/claude-opus-5-5": 900000, tiny: 30000 };
	const boundary = { autoCompact: true, boundaryTokens: 500000, boundaryFraction: 0.75, modelBoundaryTokens: named, keepRecentTokens: 20000, models };
	// A bare id with a star matches on every provider; a longer provider/id star wins over it; an exact key over both.
	assert.equal(modelBoundary({ provider: "anthropic", id: "claude-fable-5-2" }, named), 800000);
	assert.equal(modelBoundary({ provider: "openrouter", id: "anthropic/claude-fable-5.2" }, named), 700000);
	assert.equal(modelBoundary({ provider: "openai-codex", id: "gpt-6-sol" }, named), undefined);
	assert.equal(modelBoundary({ provider: "anthropic", id: "claude-fable-5-2" }, { ...named, "claude-fable-5-2": 850000 }), 850000);
	assert.equal(modelBoundary({ provider: "anthropic", id: "claude-fable-5-2" }, { ...named, "claude-fable-5-2": 850000, "anthropic/claude-fable-5-2": 810000 }), 810000);
	// A named line keeps room for the answer below the window.
	assert.equal(boundaryLine({ provider: "local", id: "tiny", contextWindow: 32000 }, boundary), 32000 - ANSWER_ROOM_TOKENS);
	assert.deepEqual(harnessSettings(SettingsManager.inMemory({}), () => boundary).compaction!.modelOverrides, {
		"anthropic/claude-fable-5-2": { reserveTokens: 200000 },
		"openrouter/anthropic/claude-fable-5.2": { reserveTokens: 300000 },
		"anthropic/claude-opus-5-5": { reserveTokens: 100000 },
		"openai-codex/gpt-6-sol": { reserveTokens: 372000 },
		"local/tiny": { reserveTokens: ANSWER_ROOM_TOKENS },
	});
});

test("the settings file is read again when it changes: a running agent's next threshold check uses the new line, with no restart", async () => {
	const w = await world({ settings: { keepRecentTokens: 4000 } });
	const file = join(w.tmp, "live-ledger.json");
	const fable = { provider: "anthropic", id: "claude-fable-5-2", contextWindow: 1000000 };
	const reserve = (settings: ReturnType<typeof harnessSettings>) => settings.compaction!.modelOverrides!["anthropic/claude-fable-5-2"]!.reserveTokens;
	const read = harnessSettings(SettingsManager.inMemory({}), () => ({ ...w.ledger.boundary!(), models: () => [fable] }));
	assert.equal(reserve(read), 500000, "the shared line before the edit");
	const stored = JSON.parse(readFileSync(file, "utf8"));
	writeFileSync(file, JSON.stringify({ ...stored, modelBoundaryTokens: { "claude-fable-*": 800000 }, keepRecentTokens: 30000, jevBroker: "http://elsewhere/" }));
	assert.equal(reserve(read), 200000, "the named line after the edit");
	assert.equal(read.compaction!.keepRecentTokens, 30000);
	assert.ok(w.logs.some((line) => /changed .*modelBoundaryTokens.*in effect now, except jevBroker, which take effect at the next start/.test(line)), w.logs.join("\n"));
	writeFileSync(file, JSON.stringify({ ...stored, modelBoundaryTokens: { "claude-fable-*": 12 } }));
	assert.equal(reserve(read), 500000, "a wrong value takes its default");
	assert.ok(w.logs.some((line) => line.startsWith("live ledger settings: modelBoundaryTokens is not an object of model names to integers of 1,000 or more")));
});

test("the settings file: enabled false is the whole off switch; a wrong value takes its default with one line", async () => {
	const off = await world({ settings: { enabled: false } });
	assert.equal(off.ledger.missing, "live ledger is switched off in its settings file");
	assert.equal(off.ledger.boundary, undefined);
	assert.equal(off.ledger.extension.hooks, undefined);
	const odd = await world({ settings: { boundaryTokens: 12, boundaryFraction: 2, autoCompact: "yes", keepRecentTokens: 4000 } });
	assert.deepEqual(odd.ledger.boundary!(), { autoCompact: true, boundaryTokens: 500000, boundaryFraction: 0.75, modelBoundaryTokens: {}, keepRecentTokens: 4000 });
	assert.deepEqual(odd.logs.map((line) => line.replace(/ in .*$/, "")).sort(), [
		"live ledger settings: autoCompact is not a boolean; its default is used",
		"live ledger settings: boundaryFraction is not a number above 0 and at most 1; its default is used",
		"live ledger settings: boundaryTokens is not an integer of 1,000 or more; its default is used",
	]);
});

test("(i) a beforeCompact that throws leaves the model's own summary, and the fold records the compaction as not Live Ledger's", async () => {
	const w = await world({ settings: { keepRecentTokens: 400 } });
	await w.say("First, list the files in the store folder.");
	await w.say("Then tell me which is the largest.");
	// A document the account cannot be rendered from.
	await w.root.commit(async (tx) => {
		((await tx.doc(w.ledger.doc!, w.root.id)) as Record<string, unknown>).filesWritten = 5;
	}, context);
	await w.compact();
	const compaction = (await w.entries()).findLast((entry) => entry.kind === "pi.compaction")!;
	assert.ok(textOf(compaction).includes("A summary the model wrote."));
	assert.ok(!textOf(compaction).includes(MARK));
	assert.equal(w.summaries(), 1);
	assert.ok(w.logs.some((line) => line.startsWith("live ledger: the account was not written, Pi Durable writes its own summary: ")), w.logs.join("\n"));
	await w.root.commit(async (tx) => {
		((await tx.doc(w.ledger.doc!, w.root.id)) as Record<string, unknown>).filesWritten = [];
	}, context);
	await w.say("carry on");
	const boundary = (await w.doc()).boundaries.at(-1)!;
	assert.deepEqual([boundary.entry, boundary.byLiveLedger], [Number(compaction.id), false]);
	assert.equal(lastText(w.requests.at(-1)!), "carry on", "no ask after a compaction that is not Live Ledger's");
});

test("a fold in a conversation a task owns (a sub-agent) keeps its own document and never writes the thread's file", async () => {
	const w = await world();
	w.script.push(() => fauxAssistantMessage(fauxToolCall("subagent", { task: "Check the child store." }), { stopReason: "toolUse" }));
	await w.say("Ask a sub-agent to check the child store.");
	const result = (await w.entries()).filter((entry) => entry.kind === "pi.tool-result").map(textOf).find((text) => text.startsWith("child "))!;
	const childId = Number(result.split(" ")[1]);
	const child = (await w.harness.conversation(childId as ConversationId, context))!;
	await child.waitForIdle(context);
	await w.folded(child);
	const childLedger = await w.doc(child);
	assert.deepEqual(childLedger.items.map((item) => item.words), ["Check the child store."]);
	assert.equal(fileOf(w).conversationId, Number(w.root.id));
	assert.deepEqual(fileOf(w).open.map((item) => item.words), ["Ask a sub-agent to check the child store."]);
});

// Not part of the ordinary run: one fold through the real JEV broker, the way an installed agent sends (the module's
// own fetch, no injected function). LIVE_JEV=1 runs it; LIVE_LEDGER_OUT names a file for the resulting document.
test("live: one run folded by the add-on through the real broker (LIVE_JEV=1)", { skip: process.env.LIVE_JEV !== "1" }, async () => {
	const w = await world({ realBroker: true });
	await w.say("Read the store file in full, then tell me in two sentences what it holds. Do not change any file.", w.root, OPERATOR);
	const ledger = (await w.doc()) as Ledger & { jev: { calls: number; questions: number; failures: number; inputTokens: number } };
	if (process.env.LIVE_LEDGER_OUT) writeFileSync(process.env.LIVE_LEDGER_OUT, `${JSON.stringify({ logs: w.logs, ledger }, null, 2)}\n`);
	assert.deepEqual(w.logs, []);
	assert.equal(ledger.runs, 1);
	assert.deepEqual(ledger.pending, [], "no run went to pending: every typed line and answer line was read");
	assert.equal(ledger.jev.failures, 0);
	assert.ok(ledger.jev.calls > 0 && ledger.jev.questions > 0);
	assert.equal(w.jev.seen.length, 0, "nothing went to the fake");
});

// ─── A run that is aborted before it answers (used by the rewind cases of round 10, at the end of this file) ───────

/** A message whose run is aborted before it answers: no run end, so no fold ever reads it. */
async function sayAndAbort(w: World, text: string, conversation: Conversation = w.root) {
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let running = () => {};
	const started = new Promise<void>((resolve) => {
		running = resolve;
	});
	w.script.push(async () => {
		running();
		await held;
		return fauxAssistantMessage(LONG);
	});
	const id = await admit(conversation, { type: "input", content: text }, OPERATOR, context);
	await started;
	const aborting = conversation.abort(context);
	release();
	await aborting;
	const settled = await (await w.harness.submission(id, context))!.wait(context);
	assert.notEqual(settled.status, "done", "the run was aborted");
}
// ─── Round 6, ruling 1: the fold never holds the thread ───────────────────────────────────────────────────────────

test("ruling 1: with a broker that never answers, the next message is placed at once and answered while the fold still waits", async () => {
	const w = await world({ settings: { keepRecentTokens: 400 } });
	// Every request hangs for good: no answer, no refusal, no timeout.
	w.jev.before = () => new Promise<void>(() => {});
	await w.say("alpha: list the files.", w.root, OPERATOR, { fold: false });
	const fold = await w.foldOf();
	assert.ok(fold !== undefined, "the run's fold is live, in the background");
	await until(() => w.jev.seen.length > 0, "the fold asks the broker");
	// The next message: how long it waits.
	const sent = Date.now();
	const id = await admit(w.root, { type: "input", content: "beta: name the largest." }, OPERATOR, context);
	const placed = await (await w.harness.submission(id, context))!.status(context);
	assert.equal(typeof placed.entry, "number", "placed in the commit that admitted it: the conversation was not busy");
	const settled = await (await w.harness.submission(id, context))!.wait(context);
	const waited = Date.now() - sent;
	assert.equal(settled.status, "done");
	assert.ok(waited < 1000, `the next message was answered in ${waited} ms while the broker hung`);
	await w.root.waitForIdle(context);
	assert.equal(await w.foldOf(), fold, "the same fold is still waiting; the second run is queued behind it");
	assert.deepEqual((await w.harness.snapshot(w.ledger.queue, w.root.id, context))?.runs.length, 2);
	assert.equal(await w.doc(), undefined, "nothing was folded");
	// A compaction does not wait on it either. Who sent each message is read from the entries, not from the fold, so the
	// reader is told all three are Ryan's although nothing was folded, and his last message is carried whole.
	await w.say("gamma: and the smallest.", w.root, OPERATOR, { fold: false });
	const compactStart = Date.now();
	await w.compact();
	assert.ok(Date.now() - compactStart < 1000, "the compaction did not wait for the fold");
	const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction"));
	assert.ok(account.includes(MARK));
	assert.match(account, /\nRYAN'S LAST MESSAGE, whole — entry \d+, [^\n]*\ngamma: and the smallest\.\n/);
	const call = w.readerCalls().at(-1)!;
	const typed = call.lines.filter((line) => line.message?.role === "user");
	assert.deepEqual(typed.map((line) => [line.message!.content, call.facts[`E${line.id}`]?.speaker]), [["alpha: list the files.", "ryan"], ["beta: name the largest.", "ryan"], ["gamma: and the smallest.", "ryan"]]);
	// Closing does not wait for the broker.
	const closing = Date.now();
	await w.harness.close(context);
	assert.ok(Date.now() - closing < 1000, "close did not wait for the broker");
});

test("ruling 1: a run JEV does not answer goes pending and ends the fold; a pending run is not asked about while the broker is down; when it is back the new run is read first, then the pending ones", async () => {
	const w = await world();
	await w.say("alpha: list the files.", w.root, OPERATOR);
	// The broker goes down. Two runs end while it is down.
	w.jev.refusing = true;
	await w.say("beta: name the largest.", w.root, OPERATOR);
	const down = await w.doc();
	assert.deepEqual(down.pending.map((run) => run.run), [2], "the run JEV did not answer is pending, with its messages");
	assert.equal(await w.foldOf(), undefined, "the fold ended; nothing keeps asking a broker that does not answer");
	const asked = w.jev.seen.length;
	await w.say("gamma: name the smallest.", w.root, OPERATOR);
	const still = await w.doc();
	assert.deepEqual(still.pending.map((run) => run.run), [2, 3]);
	// The new run's typed lines and its answer lines were asked about (two requests, one wave); the pending run was not:
	// a pending run is asked about only behind a new run JEV answered.
	assert.equal(w.jev.seen.length - asked, 2);
	assert.ok(!w.jev.seen.slice(asked).some((request) => request.state.includes("beta:")));
	// The broker is back: the next run end folds the new run first, then both pending runs.
	w.jev.refusing = false;
	const order: string[] = [];
	w.jev.answered = (n) => {
		const state = w.jev.seen[n - 1]!.state;
		for (const word of ["delta", "beta", "gamma"]) if (state.includes(`"text":"${word}:`)) order.push(word);
	};
	await w.say("delta: count the lines.", w.root, OPERATOR);
	assert.deepEqual(order, ["delta", "beta", "gamma"]);
	const back = await w.doc();
	assert.deepEqual(back.pending, []);
	assert.equal(back.runs, 4);
	assert.deepEqual(back.items.filter((item) => item.kind === "ask").map((item) => item.words).sort(), ["alpha: list the files.", "beta: name the largest.", "delta: count the lines.", "gamma: name the smallest."]);
	assert.deepEqual(await w.harness.snapshot(w.ledger.queue, w.root.id, context), { runs: [], task: null });
});

test("ruling 1: when JEV does not answer for a run, the runs queued behind it in the same pass stay queued, unread, and are read when the broker is back", async () => {
	const w = await world();
	// The first run's fold waits on the broker while two more runs end and queue behind it.
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	w.jev.before = () => gate;
	await w.say("alpha: list the files.", w.root, OPERATOR, { fold: false });
	await w.say("beta: name the largest.", w.root, OPERATOR, { fold: false });
	await w.say("gamma: name the smallest.", w.root, OPERATOR, { fold: false });
	await until(async () => (await w.harness.snapshot(w.ledger.queue, w.root.id, context))?.runs.length === 3, "three runs are queued");
	// The broker answers at last, with a refusal.
	w.jev.refusing = true;
	release();
	await w.folded();
	const down = await w.doc();
	assert.deepEqual(down.pending.map((run) => run.run), [1], "the run JEV did not answer is pending");
	assert.ok(!w.jev.seen.some((request) => request.state.includes("beta:") || request.state.includes("gamma:")), "the runs behind it were not asked about");
	const queue = await w.harness.snapshot(w.ledger.queue, w.root.id, context);
	assert.deepEqual([queue?.runs.length, queue?.task], [2, null], "they stay queued, and no fold is left asking");
	// A compaction now carries all three messages whole: one pending, two not yet read.
	// The broker is back; the next run end's fold reads the new run first, then the three before it, oldest first.
	w.jev.refusing = false;
	w.jev.before = undefined;
	await w.say("delta: count the lines.", w.root, OPERATOR);
	const back = await w.doc();
	assert.deepEqual([back.runs, back.pending], [4, []]);
	assert.deepEqual(back.items.filter((item) => item.kind === "ask").map((item) => item.words).sort(), ["alpha: list the files.", "beta: name the largest.", "delta: count the lines.", "gamma: name the smallest."]);
	assert.equal(back.processedThrough, Number((await w.entries()).at(-1)!.id));
});

test("ruling 7: an explicit abort ends the fold as aborted; its runs stay queued and the next run end's fold reads them", async () => {
	const w = await world();
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	w.jev.before = () => gate;
	await w.say("alpha: list the files.", w.root, OPERATOR, { fold: false });
	const fold = (await w.foldOf())!;
	assert.equal(await w.harness.abortTask(fold, context), "marked");
	const outcome = (await w.harness.waitForTask(fold, context)).state.outcome;
	assert.equal(outcome.status, "aborted");
	release();
	w.jev.before = undefined;
	assert.equal(await w.doc(), undefined, "the aborted fold wrote nothing");
	assert.equal((await w.harness.snapshot(w.ledger.queue, w.root.id, context))?.runs.length, 1, "its run is still queued");
	await w.say("beta: name the largest.", w.root, OPERATOR);
	const ledger = await w.doc();
	assert.equal(ledger.runs, 2);
	// The run that just ended is read first, so its ask is the earlier item; the aborted fold's run follows it.
	assert.deepEqual(ledger.items.filter((item) => item.kind === "ask").map((item) => item.words), ["beta: name the largest.", "alpha: list the files."]);
	assert.deepEqual(ledger.pending, []);
});

// ─── Round 6: the compaction ─────────────────────────────────────────────────────────────────────────────────────────────

test("a compaction's reading list ends its asking at the first request JEV does not answer: one request's tries, not one per batch", { timeout: 60_000 }, async () => {
	// 281 shape statements are eight requests of 40; six go out at once.
	const shapes = mkdtempSync(join(tmpdir(), "live-ledger-shapes-"));
	for (let n = 0; n < 281; n++) writeFileSync(join(shapes, `SHAPE-2026-01-01-ryan-rule-${String(n).padStart(3, "0")}.yaml`), `status: shape statement\nstatement: |\n  Rule ${n}: keep the exact words.\n`);
	try {
		const w = await world({ settings: { keepRecentTokens: 400, shapes } });
		await w.say("First, list the files in the store folder.", w.root, OPERATOR);
		await w.say("Then tell me which is the largest.", w.root, OPERATOR);
		const before = w.jev.seen.length;
		w.jev.timingOut = true;
		const started = Date.now();
		await w.compact();
		const took = Date.now() - started;
		w.jev.timingOut = false;
		// Six requests were sent, each tried three times (the module's tries, with its one- and two-second waits); the
		// other two were never sent.
		assert.equal(w.jev.seen.length - before, 18);
		assert.ok(took < 6000, `the compaction took ${took} ms`);
		const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction"));
		assert.ok(account.includes(MARK), "the compaction is still Live Ledger's account");
		assert.ok(account.includes("shape statements: JEV did not answer"));
		assert.match(account, /\nRYAN'S LAST MESSAGE, whole — entry \d+, [^\n]*\nThen tell me which is the largest\.\n/);
		assert.equal(w.summaries(), 0);
	} finally {
		rmSync(shapes, { recursive: true, force: true });
	}
});

test("a named document that cannot be read is not listed, JEV's own list that cannot be picked is left out, and neither costs the account", async () => {
	const w = await world({ settings: { keepRecentTokens: 400 } });
	const named = join(w.tmp, "plan.md");
	writeFileSync(named, "the plan\n");
	await w.say(`First, read ${named} in full.`, w.root, OPERATOR);
	await w.say("Then tell me which step is the largest.", w.root, OPERATOR);
	// The named document can no longer be read when the compaction comes.
	chmodSync(named, 0o000);
	try {
		await w.compact();
	} finally {
		chmodSync(named, 0o644);
	}
	const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction"));
	assert.ok(account.includes(MARK), w.logs.join("\n"));
	assert.ok(!account.includes(`READ ${named}`), "a document nobody can open is not one to read back");
	// Since live-ledger 0.6.9 (Dec 10, 2026) a document that can no longer be opened is said under NOT FOUND, not dropped.
	assert.match(account, new RegExp(`NOT FOUND — 1 document [^\\n]*${named.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
	assert.match(account, /\nRYAN'S LAST MESSAGE, whole — entry \d+, [^\n]*\nThen tell me which step is the largest\.\n/);
	assert.equal(w.summaries(), 0, "no model wrote a summary");
	assert.ok(w.logs.some((line) => line.startsWith("live ledger: JEV's reading list was not picked for this compaction: ")), w.logs.join("\n"));
});

// ─── Round 6, ruling 4: the thread's file ─────────────────────────────────────────────────────────────────────────

test("ruling 4: an old branch's late fold never overwrites the file of the conversation the thread shows", async () => {
	const w = await world();
	await w.say("alpha: list the files.", w.root, OPERATOR);
	// The second run's fold in the root is still waiting on the broker when the thread is rewound.
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	w.jev.before = () => gate;
	await w.say("beta: name the largest.", w.root, OPERATOR, { fold: false });
	const late = (await w.foldOf())!;
	const { next } = await w.rewind(w.root, userEntry(await w.entries(), "beta: name the largest."));
	assert.ok(Number(next.id) > Number((await w.entries()).at(-1)!.id), "a conversation's id is newer than every entry stored before it");
	const afterRewind = readFileSync(w.file, "utf8");
	// The fork was made at the entry before beta, stored before any fold: it has no ledger yet, and the file says so.
	assert.deepEqual([fileOf(w).conversationId, fileOf(w).runs], [Number(next.id), 0]);
	// The old branch's fold ends late: its document moves on, the file does not.
	release();
	w.jev.before = undefined;
	await w.harness.waitForTask(late, context);
	assert.equal((await w.doc()).runs, 2, "the old branch's own document is current");
	assert.equal(readFileSync(w.file, "utf8"), afterRewind, "the file is untouched");
	// The thread goes on in the fork; then the old branch's run end is replayed. The file stays the fork's.
	await w.say("gamma: name the smallest.", next, OPERATOR);
	assert.deepEqual([fileOf(w).conversationId, fileOf(w).runs], [Number(next.id), 2]);
	const fork = readFileSync(w.file, "utf8");
	const rootEntries = await w.entries();
	const taskId = await w.root.commit((tx) => tx.createTask(w.ledger.startTask, { first: 1, answer: Number(rootEntries.at(-1)!.id), last: Number(rootEntries.at(-1)!.id) }, { ownership: { kind: "conversation" } }), context);
	await w.harness.waitForTask(taskId, context);
	await w.folded();
	assert.equal(readFileSync(w.file, "utf8"), fork);
	// A message in the conversation the thread left (a rewind the client never followed) makes it the thread's again.
	await w.say("delta: count the lines.", w.root, OPERATOR);
	assert.equal(fileOf(w).conversationId, Number(w.root.id));
});

// ─── Round 6, ruling 6: the module removed while its tasks are stored ─────────────────────────────────────────────

test("ruling 6: a store that holds a live liveledger.fold, reopened with the module absent, starts and runs; the fold ends at once", async () => {
	const w = await world();
	w.jev.before = () => new Promise<void>(() => {});
	await w.say("alpha: list the files.", w.root, OPERATOR, { fold: false });
	const fold = (await w.foldOf())!;
	await w.harness.close(context);
	// The same store, the module gone.
	const gone = await world({ root: w.tmp, dir: join(tmpdir(), "no-such-live-ledger-module") });
	assert.match(gone.ledger.missing ?? "", /^live ledger unavailable: no installed copy at /);
	const stored = await gone.harness.getTask(fold, context);
	assert.equal(stored?.kind, "liveledger.fold");
	assert.notEqual(stored?.state.status, "terminal", "the store still holds the fold");
	assert.equal((await gone.say("beta: name the largest.")).status, "done", "the agent runs");
	assert.equal((await gone.harness.waitForTask(fold, context)).state.outcome.status, "completed", "the stored fold ended at once, reading nothing");
	assert.deepEqual(gone.reports, [], "nothing is left waiting for a definition");
	assert.equal((await gone.harness.inspect(context)).tasks.length, 0);
	await gone.harness.close(context);
	// The module back: the next run end's fold reads everything the absent one did not.
	const back = await world({ root: w.tmp });
	await back.say("gamma: name the smallest.", back.root, OPERATOR);
	const ledger = await back.doc();
	assert.equal(ledger.runs, 3);
	assert.equal(ledger.processedThrough, Number((await back.entries()).at(-1)!.id));
});

test("a sender that cannot be stored never costs the message", async () => {
	const w = await world();
	const lost: unknown[] = [];
	// A sender no entry can hold.
	const broken = { ...OPERATOR, messageId: 10n as unknown as string };
	const id = await admit(w.root, { type: "input", content: "alpha: list the files.", requestId: "r-1" }, broken, context, (error) => lost.push(error));
	assert.equal((await (await w.harness.submission(id, context))!.wait(context)).status, "done");
	assert.equal(lost.length, 1);
	await w.root.waitForIdle(context);
	await w.folded();
	assert.deepEqual((await w.doc()).items.map((item) => [item.by, item.words]), [["unrecorded", "alpha: list the files."]]);
	assert.equal((await w.entries()).filter((entry) => entry.kind === "throughline.sender").length, 0);
});

// ─── Round 6, rulings 3 and 5: real process kills on a persisted store ────────────────────────────────────────────

const killProgram = fileURLToPath(new URL("./fixtures/live-ledger-kill-program.ts", import.meta.url));
const killedRoots: string[] = [];
after(() => {
	for (const root of killedRoots) rmSync(root, { recursive: true, force: true });
});
/** Runs the scenario in its own process until it kills itself at `point`; returns the world folder it left. */
async function killed(scenario: string, point: string): Promise<string> {
	const root = mkdtempSync(join(tmpdir(), "live-ledger-kill-"));
	killedRoots.push(root);
	mkdirSync(join(root, "store"), { recursive: true });
	const child = spawn(process.execPath, [killProgram, root, scenario, point], { stdio: ["ignore", "pipe", "pipe"] });
	let output = "";
	child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
	child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
	const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.on("exit", (exitCode, exitSignal) => resolve([exitCode, exitSignal])));
	assert.equal(signal, "SIGKILL", `the process ended with code ${String(code)}, not by the kill: ${output}`);
	return root;
}
/** What a ledger holds, without the clock times of its messages (two runs of one scenario differ only there). */
const ledgerFacts = (ledger: Ledger) => JSON.stringify({ items: ledger.items.map((item) => ({ ...item, at: 0 })), runs: ledger.runs, pending: ledger.pending, processedThrough: ledger.processedThrough });
const foldedOnce = async () => {
	const control = await world({ settings: { keepRecentTokens: 400 } });
	await control.say("Read the store file and tell me what it holds.", control.root, OPERATOR);
	return ledgerFacts(await control.doc());
};

for (const point of ["broker-answer", "before-ledger"]) {
	test(`ruling 5: a kill in the middle of a fold (${point}) leaves the old document; the reopened store folds the run once, to the same ledger`, { timeout: 60_000 }, async () => {
		const root = await killed("fold", point);
		const w = await world({ root });
		assert.equal(await w.doc(), undefined, "no torn ledger: the document is as it was before the fold");
		assert.ok(!existsSync(w.file));
		const fold = await w.foldOf();
		assert.ok(fold !== undefined, "the fold is stored, live");
		await w.folded();
		assert.equal(ledgerFacts(await w.doc()), await foldedOnce(), "the same ledger as a fold nobody killed");
		// broker-answer: the answer that was never stored is asked for again, with the rest; before-ledger: every answer was stored with the task, so nothing is asked.
		assert.equal(w.jev.seen.length > 0, point === "broker-answer");
		assert.equal(fileOf(w).processedThrough, (await w.doc()).processedThrough);
		assert.deepEqual(await w.harness.snapshot(w.ledger.queue, w.root.id, context), { runs: [], task: null });
	});
}

test("ruling 4: a kill after the fold's commit leaves no file; the next start writes it from the document", { timeout: 60_000 }, async () => {
	const root = await killed("fold", "after-ledger");
	const w = await world({ root });
	assert.equal(ledgerFacts(await w.doc()), await foldedOnce(), "the commit is durable");
	assert.equal(await w.foldOf(), undefined, "and it ended the fold");
	assert.ok(!existsSync(w.file), "the file was never written");
	// What the program does once the store is open, before anything resumes.
	await w.ledger.syncFile!(w.harness, context);
	assert.deepEqual([fileOf(w).conversationId, fileOf(w).processedThrough, fileOf(w).runs], [Number(w.root.id), (await w.doc()).processedThrough, 1]);
	// A file that already says what the document says is not written again.
	const written = readFileSync(w.file, "utf8");
	await w.ledger.syncFile!(w.harness, context);
	assert.equal(readFileSync(w.file, "utf8"), written);
});

test("ruling 5: a kill in the middle of a compaction (the account stored, the compaction not placed) resumes to one compaction that carries the pending message whole", { timeout: 60_000 }, async () => {
	const root = await killed("compaction", "before-placement");
	const w = await world({ root });
	const before = await w.entries();
	assert.equal(before.filter((entry) => entry.kind === "pi.compaction").length, 0, "the compaction was not placed");
	const pending = (await w.doc()).pending;
	assert.equal(pending.length, 1);
	w.harness.resume();
	await w.root.waitForIdle(context);
	const compactions = (await w.entries()).filter((entry) => entry.kind === "pi.compaction");
	assert.equal(compactions.length, 1, "one compaction");
	const account = textOf(compactions[0]);
	assert.equal(account.split(MARK).length - 1, 1);
	assert.equal(w.summaries(), 0, "no model wrote a summary");
	const lines = account.split("\n");
	assert.ok(lines.includes("Instructions supplied with this compact: check the tests before anything else"));
	assert.ok(!lines.includes("Ryan typed with this compact"));
	// His last message, the one of the run JEV did not answer, whole with its line break.
	const second = userEntry(before, "Then tell me which is the largest.\nNever delete one.");
	const at = lines.findIndex((line) => line.startsWith(`RYAN'S LAST MESSAGE, whole — entry ${second}, `));
	assert.ok(at > 0, account);
	assert.deepEqual(lines.slice(at + 1, at + 3), ["Then tell me which is the largest.", "Never delete one."]);
	// The reading was made once, before the kill: the resumed compaction took the stored account and started no reader.
	assert.equal(w.readerCalls().length, 1);
	assert.ok(account.includes("A reading of 2 turns by the stand-in reader."));
	// The resumed context: the account first, then the entries kept word for word.
	const view = await w.root.context(context);
	assert.equal(Number(view.head?.id), Number(compactions[0]!.id));
	const first = view.messages[0] as { role: string; content: { text: string }[] };
	assert.deepEqual([first.role, first.content[0]!.text], ["user", account]);
	// And the agent is asked what jumps out on its next request.
	await w.say("carry on", w.root, OPERATOR);
	assert.ok(lastText(w.requests.at(-1)!).startsWith(ASKED));
});

// ─── Round 7 (the second outside check): pacing, what a pass reads, a rewind that never fails, a slow broker ────────

test("a kill while the handoff reader is reading (nothing stored yet) resumes to one compaction with a reading: the reader is started again, in a folder of its own", { timeout: 60_000 }, async () => {
	const root = await killed("compaction", "during-reader");
	const w = await world({ root });
	assert.equal((await w.entries()).filter((entry) => entry.kind === "pi.compaction").length, 0, "the compaction was not placed");
	assert.equal(w.readerCalls().length, 1, "the reader had been started when the program died");
	w.readerControl({ mode: "ok" });
	w.harness.resume();
	await w.root.waitForIdle(context);
	const compactions = (await w.entries()).filter((entry) => entry.kind === "pi.compaction");
	assert.equal(compactions.length, 1, "one compaction");
	const account = textOf(compactions[0]);
	assert.ok(account.includes(MARK) && account.includes("A reading of 2 turns by the stand-in reader."), account.slice(0, 600));
	assert.equal(w.summaries(), 0, "no model wrote a summary");
	const calls = w.readerCalls();
	assert.equal(calls.length, 2, "started once more");
	const out = (call: (typeof calls)[number]) => call.args[call.args.indexOf("--out-dir") + 1];
	assert.notEqual(out(calls[0]!), out(calls[1]!), "the reader the kill left running cannot write where the new one reads");
});

// ── What an agent gets by default since Nov 29, 2026: JEV switched off, the reading by the handoff reader ─────────────
// Ryan, Nov 29, 2026, ThroughLine thread 708f03b5: "I want the main message an agent receives post-compact to match the
// output of the obsidian web clipper, plus the actual, correct, most useful and relevant list of files to read for the
// readback list, the agent's note it wrote prior to compacting, and my last message or ask." And: "I think it's a mistake
// for us to be trying to use Jev to answer whether an ask has been settled."
const AGENT = { by: "agent", source: "delegate", threadId: "708f03b5", scheduledTaskId: null, messageId: null } as const;

test("by default JEV is asked nothing: a run is recorded by code alone, with no item and no pending run, and the file beside the store is written", async () => {
	const w = await world({ settings: { jev: false } });
	await w.say("First, list the files in the store folder.", w.root, OPERATOR);
	await w.say("Then tell me which is the largest.", w.root, OPERATOR);
	assert.equal(w.jev.seen.length, 0, "no request left for the broker");
	const ledger = await w.doc();
	assert.deepEqual([ledger.runs, ledger.items.length, ledger.pending.length, ledger.unplacedSenders.length, ledger.jev.calls], [2, 0, 0, 0, 0]);
	assert.equal(ledger.processedThrough, Number((await w.entries()).at(-1)!.id));
	assert.deepEqual([fileOf(w).processedThrough, fileOf(w).runs], [ledger.processedThrough, 2]);
	assert.deepEqual(w.logs, []);
});

// Thread 27dc057f, Dec 11, 2026, compaction at its entry 19887: the files its open deliverables name as evidence were left
// off the readback list while old documents it had written twice were on it. The hook passes the work document's items.
test("a compaction lists the files the conversation's open or blocked deliverables name as evidence, with the deliverable as the reason; a settled one lists nothing", async () => {
	const w = await world({ settings: { jev: false, keepRecentTokens: 400 } });
	const design = join(w.tmp, "Design-Note.md");
	const concept = join(w.tmp, "Design-Concept.html");
	const done = join(w.tmp, "Done-Receipt.md");
	for (const [path, text] of [[design, "# Design\n"], [concept, "<p>concept</p>\n"], [done, "# Done\n"]] as const) writeFileSync(path, text);
	const item = (id: string, parent: string | null, title: string, status: WorkItem["status"], ref: string): WorkItem => ({ id, parent, title, deliverable: title, source: null, status, progress: "", evidence: [{ kind: "file", ref, note: "", check: "file-exists" }], blocker: null, taskId: 0 as WorkItem["taskId"], revision: 1, wake: 0, runtimeIssue: null, runtimeOutcome: null, mutations: {}, requested: null });
	await w.harness.commit(async (tx) => {
		const doc = await tx.doc(WorkDoc, w.root.id);
		doc.items.w1 = item("w1", null, "Make the reader quiet", "open", design);
		doc.items["w1.1"] = item("w1.1", "w1", "Layout round", "blocked", concept);
		doc.items.w2 = item("w2", null, "Audit fixes", "met", done);
	}, context);
	await w.say("Build it.", w.root, OPERATOR);
	await w.compact();
	const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction")!);
	assert.ok(account.includes(`READ ${design} | evidence of your open deliverable w1 (“Make the reader quiet”); not opened by you so far | 9 characters`), account);
	assert.ok(account.includes(`READ ${concept} | evidence of your blocked step w1.1 (“Layout round”); not opened by you so far | 15 characters`), account);
	assert.ok(!account.includes(done), "a met deliverable lists nothing");
	assert.deepEqual(w.logs.filter((line) => line.includes("deliverables were not read")), []);
	// Live Ledger 0.6.14 (thread 076a04d0, Dec 11, 2026: 28 evidence documents, 3 of them of the one deliverable that had
	// changed): at the next compaction, only the evidence of a deliverable that changed since is read again.
	await w.say("Go on.", w.root, OPERATOR);
	await w.harness.commit(async (tx) => {
		await tx.appendEntry(w.root.id, { kind: "throughline.work-change", data: { action: "updated", ids: ["w1"] } });
	}, context);
	await w.compact();
	const next = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction")!);
	assert.match(next, new RegExp(`READ ${design.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\| evidence of your open deliverable w1`), next);
	assert.ok(!next.includes(`READ ${concept}`) && /NAMED EARLIER — [^\n]*Design-Concept\.html \(evidence of your blocked step w1\.1 \(“Layout round”\), no change recorded/.test(next), next);
});

// Ryan, Dec 11, 2026, 7:52 AM PST, thread 88ac3fb1: "we have not implemented the tie in that you identified from how to wire
// workspace objects into the readback list … everything i touched in the workspace". The hook names the thread; Live Ledger
// 0.6.15 reads what that thread's shared workspace saved before Dec 10, 2026 from the workspace's own folder.
test("a compaction lists what the thread's shared workspace saved: a document kept from the page is read, and the shelf is named on one line", async () => {
	const w = await world({ settings: { jev: false, keepRecentTokens: 400 } });
	const saved = join(w.tmp, "saved-here-only");
	const folder = join(saved, "thread-test");
	const body = join(folder, "objects", "doc-20261209T044036Z-kmfg.body");
	mkdirSync(join(folder, "objects"), { recursive: true });
	writeFileSync(body, "the ask, nine parts");
	writeFileSync(join(folder, "objects", "doc-20261209T044036Z-kmfg.json"), JSON.stringify({ id: "doc-20261209T044036Z-kmfg", kind: "doc", title: "Ryan's ask, word for word", via: { how: "command" }, made_at: "2026-12-09T04:40:36.087Z" }));
	writeFileSync(join(folder, "workspace.json"), JSON.stringify({ id: "thread-test", threads: [basename(w.storeDir)], kept: [{ ref: "doc-20261209T044036Z-kmfg", at: "2026-12-09T06:30:00.000Z", via: { how: "page", login: "ryankschmidt@github" }, label: "the ask" }] }));
	writeFileSync(join(saved, "workspaces.json"), JSON.stringify({ "thread-test": folder }));
	const before = process.env.SURFACE_SAVED;
	process.env.SURFACE_SAVED = saved;
	try {
		await w.say("Build it.", w.root, OPERATOR);
		await w.compact();
	} finally {
		if (before === undefined) delete process.env.SURFACE_SAVED;
		else process.env.SURFACE_SAVED = before;
	}
	const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction")!);
	assert.ok(account.includes(`READ ${body} | kept on the shared workspace page, signed in as ryankschmidt@github, Dec 8, 2026, 10:30 PM PST; not opened by you so far | 19 characters`), account);
	assert.ok(account.includes("KEPT IN YOUR WORKSPACE — 1 thing on the shelf of this thread's shared workspace (thread-test)") && account.includes("the ask — doc-20261209T044036Z-kmfg.body, 19 characters; kept on the shared workspace page"), account);
});

// A program loads Live Ledger at its start (Dec 11, 2026: thread 076a04d0 compacted at 9:06 AM PST with a module older than
// the one installed at 9:05; thread 27dc057f, in one long run, compacted at 9:49 AM with the old one). At a compaction after
// a new copy is installed, that copy is loaded in place, from a copy of its own folder, and makes the account.
test("after a new Live Ledger copy is installed, the next compaction loads it in place and its account comes from the new copy", async () => {
	const root = mkdtempSync(join(tmpdir(), "live-ledger-copy-"));
	const installed = join(root, "installed");
	cpSync(MODULE, installed, { recursive: true });
	const w = await world({ settings: { jev: false, keepRecentTokens: 400 }, dir: installed, loadedCopies: join(root, "loaded") });
	await w.say("First, list the files in the store folder.", w.root, OPERATOR);
	await w.compact();
	const before = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction")!);
	assert.ok(before.includes("LOOKING BACK — ") && !before.includes("LOOKING BACK (new copy)"), before);
	// A new copy is installed: one line of its account changes, and its package.json with it.
	const boundary = join(installed, "dist", "Boundary.js");
	writeFileSync(boundary, readFileSync(boundary, "utf8").replace("'LOOKING BACK — ", "'LOOKING BACK (new copy) — "));
	writeFileSync(join(installed, "package.json"), `${readFileSync(join(installed, "package.json"), "utf8")}\n`);
	await w.say("Then tell me which is the largest.", w.root, OPERATOR);
	await w.compact();
	const after = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction")!);
	assert.ok(after.includes("LOOKING BACK (new copy) — "), after);
	assert.ok(w.logs.some((line) => line.includes("is loaded, from this compaction on")), w.logs.join("\n"));
	assert.equal(readdirSync(join(root, "loaded")).length, 1, "one copy of the new version");
	rmSync(root, { recursive: true, force: true });
});

test("by default the settings a new agent starts with name the shipped reader, ten minutes for one model call and twenty-five in all, and JEV off", () => {
	const settings = readLiveLedgerSettings(join(tmpdir(), "no-such-live-ledger-settings.json"), () => undefined);
	assert.deepEqual([settings.jev, settings.readerPassSeconds, settings.readerTotalSeconds], [false, 600, 1500]);
	assert.ok(settings.reader.endsWith("/core-root/src/tools/handoff-reader/dist/handoff-reader.js"));
});

test("by default a compaction carries the note first, Ryan's last message whole, the reader's reading with each message's recorded sender, and the documents the record names; the agent is asked what jumps out; ledger_view shows the thread's record", async () => {
	const w = await world({ settings: { jev: false, keepRecentTokens: 400 } });
	const order = join(w.tmp, "Work-Order.md");
	const lens = join(w.tmp, "Lens.md");
	writeFileSync(order, "# The order\nBuild the reader.\n");
	writeFileSync(lens, "# The lens\n");
	// The lead of another thread names the order; Ryan names the lens and the order. The agent opens the order only.
	await w.say(`Your whole order is this file. Read it in full first: ${order}`, w.root, AGENT);
	w.script.push(() => fauxAssistantMessage(fauxToolCall("read", { path: order }), { stopReason: "toolUse" }));
	await w.say(`Hold the lens ${lens} beside \`${order}\` while you build.\nDo not ship.`, w.root, OPERATOR);
	w.script.push(() => fauxAssistantMessage(fauxToolCall("ledger_note", { note: "I stopped after reading the order.\nNext: the lens." }), { stopReason: "toolUse" }));
	await w.say("A lead's follow-up: the review is in.", w.root, AGENT);
	const entries = await w.entries();
	const [first, second, third] = ["Your whole order", "Hold the lens", "A lead's follow-up"].map((opening) => Number(entries.find((entry) => entry.kind === "pi.user" && textOf(entry).startsWith(opening))!.id));
	const opened = Number(entries.find((entry) => entry.kind === "pi.assistant" && JSON.stringify(entry.model).includes('"name":"read"'))!.id);
	await w.compact();
	assert.equal(w.jev.seen.length, 0, "JEV was asked nothing, at the runs or at the compaction");
	assert.equal(w.summaries(), 0, "the agent's own model wrote no summary");
	const compaction = (await w.entries()).findLast((entry) => entry.kind === "pi.compaction")!;
	const account = textOf(compaction);
	const lines = account.split("\n");
	const at = (start: string) => {
		const i = lines.findIndex((line) => line.startsWith(start));
		assert.ok(i > 0, `${start}: ${account}`);
		return i;
	};
	assert.ok(lines[3]!.startsWith("Hi, this is Ryan. Your context was just compacted."), "Ryan's opening is the account's first line");
	assert.ok(lines[4]!.startsWith(MARK), "the line the asks after a compaction look for");
	const note = at("YOUR NOTE, word for word");
	assert.deepEqual(lines.slice(note + 1, note + 3), ["I stopped after reading the order.", "Next: the lens."]);
	const his = at(`RYAN'S LAST MESSAGE, whole — entry ${second}, `);
	assert.deepEqual(lines.slice(his + 1, his + 3), [`Hold the lens ${lens} beside \`${order}\` while you build.`, "Do not ship."]);
	assert.equal(lines[his + 3], `AFTER IT — 1 message not typed by Ryan arrived: [entry ${third}] another agent (thread 708f03b5): “A lead's follow-up: the review is in.”`);
	const reading = at("WHERE THE WORK STANDS — as an outside reader (stand-in at none effort) read it with Ryan's re-entry template: the whole conversation, 3 turns, entries ");
	// The reader's own text, as it gave it: here the stand-in's index, one row per message with the speaker it was told.
	assert.deepEqual(lines.slice(at("## Turn index") + 1, at("## Turn index") + 4), [`1. **agent-sent, E${first}** — about turn 1`, `2. **ryan, E${second}** — about turn 2`, `3. **agent-sent, E${third}** — about turn 3`]);
	const read = at("READBACK LIST — each with why it is listed");
	assert.deepEqual(lines.slice(read + 1, read + 3), [
		`READ ${lens} | named by Ryan at entry ${second}; not opened by you so far | 11 characters`,
		`READ ${order} | named by Ryan at entry ${second} (first named at entry ${first} by the agent that started this thread (thread 708f03b5)); you last opened it at entry ${opened} | 30 characters`,
	]);
	const back = at("LOOKING BACK — search_history shows any earlier entry whole by its number");
	assert.deepEqual([note, his, reading, read, back], [...[note, his, reading, read, back]].sort((a, b) => a - b), "in that order");
	// What the reader was given: the recorded sender of every message, and the note as the agent's own file.
	const call = w.readerCalls()[0]!;
	assert.deepEqual(call.facts, { [`E${first}`]: { speaker: "agent-sent", from: "thread 708f03b5" }, [`E${second}`]: { speaker: "ryan", from: null }, [`E${third}`]: { speaker: "agent-sent", from: "thread 708f03b5" } });
	assert.equal(call.note, "I stopped after reading the order.\nNext: the lens.");
	assert.equal(call.args[call.args.indexOf("--pass-timeout-ms") + 1], "600000");
	// The ask after it, word for word as Ryan had it restored; then the answer; and no second ask is due unless a listed document stays unopened.
	const asked = w.requests.length;
	w.script.push(() => fauxAssistantMessage(fauxToolCall("read", { path: lens }), { stopReason: "toolUse" }), () => fauxAssistantMessage(fauxToolCall("read", { path: order }), { stopReason: "toolUse" }));
	await w.say("carry on", w.root, OPERATOR);
	assert.equal(lastText(w.requests[asked]!), "[live ledger] Ryan's two questions at the end of the account have no answer from you yet. Read each document on the readback list in full. What jumps out at you, and how does it map to your work? Read “Choose the Strongest Design for the Outcome Requested” in full too. What jumps out at you about it? Do you notice anything defensible in your work or your environment, and what's the strongest design choice for each, measured against the words I used to ask for it?");
	const boundary = (await w.doc()).boundaries.at(-1)! as unknown as { entry: number; byLiveLedger: boolean; secondAsk: string; reading: { path: string; read: boolean }[]; reader: { ok: boolean; turns: number; folder: string; from: number | null }; answer: { asked: boolean; ownWords: number | null } };
	assert.deepEqual([boundary.entry, boundary.byLiveLedger, boundary.secondAsk], [Number(compaction.id), true, "none"]);
	assert.deepEqual(boundary.reading.map((listed) => [listed.path, listed.read]), [[lens, true], [order, true]], "the record of which listed documents were opened");
	assert.deepEqual([boundary.reader.ok, boundary.reader.turns, boundary.reader.from], [true, 3, null]);
	assert.ok(existsSync(join(boundary.reader.folder, "Reader-Prompt-Pass-1.txt")) && existsSync(join(boundary.reader.folder, "Reentry.md")), "the compaction's record says where what went in and what came out can be opened");
	assert.deepEqual([boundary.answer.asked, boundary.answer.ownWords], [true, null], "whether the answer repeated the account is JEV's question and was not asked");
	const next = w.requests.length;
	await w.say("go on", w.root, OPERATOR);
	assert.equal(lastText(w.requests[next]!), "go on");
	// ledger_view: the thread's record.
	w.script.push(() => fauxAssistantMessage(fauxToolCall("ledger_view", {}), { stopReason: "toolUse" }));
	await w.say("show me", w.root, OPERATOR);
	const view = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.tool-result" && textOf(entry).startsWith("LIVE LEDGER · this thread's record"))!);
	assert.ok(view.includes("MESSAGES THIS THREAD RECEIVED — 6; each with its entry number, sender, time and first words"), view);
	assert.match(view, new RegExp(`\\n\\[entry ${second}\\] Ryan · [^\\n]* characters · “Hold the lens `));
	assert.match(view, new RegExp(`\\n\\[entry ${Number(compaction.id)}\\] compacted by /compact · [^\\n]* · your note of 50 characters · reading of the conversation to entry \\d+, kept in [^\\n]*through-entry-\\d+ · listed documents opened: 2 of 2\\n`));
	assert.ok(view.includes("NO LIST OF OPEN ASKS OR PROMISES IS KEPT — ") && !view.includes("STILL OPEN"));
	assert.equal(w.jev.seen.length, 0);
});

// Ryan, Nov 29, 2026, ThroughLine thread 708f03b5: "I don't want the entire conversation processed again by a Terra agent.
// A Terra agent has already processed everything up to the last compacting." And: "The inputs are that full message, plus
// everything that happened from compacting one to compacting two". And: "on compacting number three, we would give Terra
// the exact message that was given to the agent after the 2nd compacting, plus everything that happened from compacting
// 2 to compacting 3".
test("the second and third compactions: the reader is given the whole message the agent received at the compaction before, word for word, and everything since, and nothing older; a compaction that made no reading is not such a start", async () => {
	const w = await world({ settings: { jev: false, keepRecentTokens: 400 } });
	const typed = (call: ReturnType<typeof w.readerCalls>[number]) => call.lines.filter((line) => line.message?.role === "user").map((line) => (Array.isArray(line.message!.content) ? (line.message!.content as { text: string }[])[0]!.text : String(line.message!.content)));
	const compactions = async () => (await w.entries()).filter((entry) => entry.kind === "pi.compaction");
	await w.say("alpha: list the files.", w.root, OPERATOR);
	await w.say("beta: name the largest.", w.root, OPERATOR);
	// One: the whole conversation.
	await w.compact();
	const first = (await compactions()).at(-1)!;
	assert.deepEqual([w.readerCalls()[0]!.args.includes("--continues"), typed(w.readerCalls()[0]!)], [false, ["alpha: list the files.", "beta: name the largest."]]);
	assert.ok(textOf(first).includes("read it with Ryan's re-entry template: the whole conversation, 2 turns, entries "));
	await w.say("gamma: and the smallest.", w.root, OPERATOR);
	await w.say("delta: count the lines.", w.root, AGENT);
	// Two: the message of compaction one, exactly as it is stored, then gamma and delta. Alpha and beta are not given again.
	await w.compact();
	const second = (await compactions()).at(-1)!;
	const two = w.readerCalls()[1]!;
	assert.ok(two.args.includes("--continues"));
	assert.deepEqual(typed(two), [textOf(first), "gamma: and the smallest.", "delta: count the lines."]);
	assert.equal(two.lines.find((line) => line.message?.role === "user")!.id, String(Number(first.id)), "the page starts at the compaction's own entry: no second copy of that message is kept anywhere");
	assert.ok(!JSON.stringify(two.lines.slice(2)).includes("alpha: list the files."), "nothing older than the compaction is among the entries given");
	assert.ok(textOf(second).includes(`read it with Ryan's re-entry template: the message you received at your last compaction (entry ${Number(first.id)}) and the 2 turns since, to entry `), textOf(second).slice(0, 900));
	assert.match(textOf(second), new RegExp(`\\nREADING · entries ${Number(first.id)} to \\d+ · 3 turns · 1 pass · \\d+ seconds · continued from the compaction at entry ${Number(first.id)} · what went in and what came out: [^\\n]*through-entry-\\d+\\n`));
	// The record of who sent what still covers the whole thread: the reader is told the sender of every message.
	assert.equal(Object.values(two.facts).filter((fact) => fact.speaker === "ryan").length, 3);
	// Three, after a compaction at which the reader gave nothing: that one is not a start, so the page starts at compaction two.
	await w.say("epsilon: sort them.", w.root, OPERATOR);
	w.readerControl({ mode: "fail" });
	await w.compact();
	const failed = (await compactions()).at(-1)!;
	assert.ok(textOf(failed).includes("READING · none · "));
	assert.ok(w.readerCalls()[2]!.args.includes("--continues") && typed(w.readerCalls()[2]!)[0] === textOf(second), "the reading that failed was itself started from compaction two");
	w.readerControl({ mode: "ok" });
	await w.say("zeta: carry on.", w.root, OPERATOR);
	await w.compact();
	const four = w.readerCalls()[3]!;
	assert.deepEqual(typed(four).map((text) => text.slice(0, 60)), [textOf(second), "epsilon: sort them.", textOf(failed), "zeta: carry on."].map((text) => text.slice(0, 60)));
	assert.equal(typed(four)[0], textOf(second), "the exact message given to the agent after the second compaction");
	// Each reading has its own folder beside the store, named by the last entry it reaches, with what went in and what came out.
	const folders = w.readerCalls().map((call) => call.args[call.args.indexOf("--out-dir") + 1]!);
	assert.equal(new Set(folders).size, 4);
	for (const folder of [folders[0]!, folders[1]!, folders[3]!]) assert.ok(existsSync(join(folder, "Reader-Prompt-Pass-1.txt")) && existsSync(join(folder, "Reentry.md")), folder);
	assert.equal(w.jev.seen.length, 0);
});

// Ryan, Dec 8, 2026, thread 076a04d0: "The strongest choice is every agent engaging with the lens, saying what jumps out at
// it, and not moving forward until it does." The account he approved that day says: "your answer is not taken until you
// have opened every document on the list."
// Real stores hold answers given before the rule existed. On Dec 8, 2026, for 31 minutes (programs 0.1.42 and 0.1.43, 6:39 to 7:10 AM PST),
// the rule was applied to them too, and an agent that had answered at 3:04 AM was locked again at 6:48 AM.
test("the rule binds only an account that states it, and a saved answer stays saved: a long answer to an older account stays taken with a listed document unopened; the same answer to an account that states the rule is not", () => {
	const tmp = mkdtempSync(join(tmpdir(), "live-ledger-rule-"));
	try {
		const plan = join(tmp, "plan.md");
		writeFileSync(plan, "the plan\n");
		const entry = (id: number, kind: string, role: string, content: unknown) => ({ id, kind, model: [{ role, content }] }) as unknown as Parameters<typeof unopenedSince>[1];
		const row = `READ ${plan} | named by Ryan at entry 2; not opened by you so far | 9 characters`;
		const older = entry(10, "pi.compaction", "user", `${MARK} entry 9 · compacted at the token line\n${row}\nYOUR POST-BOUNDARY ONBOARDING — your context was compacted.`);
		const stating = entry(10, "pi.compaction", "user", `${MARK} entry 9 · compacted at the token line\n${row}\n- Read first. Until your answer is saved only reading tools run, and your answer is not taken until you have opened every document on the list.`);
		const answer = entry(11, "pi.assistant", "assistant", [{ type: "text", text: LONG }]);
		const read = entry(12, "pi.assistant", "assistant", [{ type: "toolCall", id: "r1", name: "read", arguments: { path: plan } }]);
		const again = entry(14, "pi.assistant", "assistant", [{ type: "text", text: LONG }]);
		assert.deepEqual(unopenedSince([answer, older], older, tmp), [], "an account that never stated the rule lists nothing that must be opened");
		assert.equal(answeredSince([answer, older], older, tmp), true, "its long answer stands");
		assert.deepEqual(unopenedSince([answer, stating], stating, tmp), [plan]);
		assert.equal(answeredSince([answer, stating], stating, tmp), false, "the same answer to an account that states the rule is not taken");
		assert.equal(answeredSince([again, read, answer, stating], stating, tmp), true, "and the answer given after the read is");
		const saved = { id: 12, kind: "throughline.sender", data: { requestId: "live-ledger:keep-working:10" } } as unknown as Parameters<typeof unopenedSince>[1];
		assert.equal(answeredSince([saved, answer, stating], stating, tmp), true, "an answer this program said was saved stays saved, whatever rule is read afterwards");
		const other = { id: 12, kind: "throughline.sender", data: { requestId: "live-ledger:keep-working:9" } } as unknown as Parameters<typeof unopenedSince>[1];
		assert.equal(answeredSince([other, answer, stating], stating, tmp), false, "a saved answer to another compaction does not count for this one");
	} finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("an answer given before a listed document was opened is not taken: the run goes on, on a message that names the document, and the answer given after reading it is taken", async () => {
	const w = await world({ settings: { jev: false, keepRecentTokens: 400 } });
	const plan = join(w.tmp, "plan.md");
	writeFileSync(plan, "the plan\n");
	await w.say(`First, read ${plan} in full.`, w.root, OPERATOR);
	await w.say("Then tell me which step is the largest.", w.root, OPERATOR);
	await w.compact();
	const compaction = (await w.entries()).findLast((entry) => entry.kind === "pi.compaction")!;
	assert.ok(textOf(compaction).split("\n").some((line) => line.startsWith(`READ ${plan} | `)), "the document is on the readback list");
	assert.ok(textOf(compaction).includes("\n- Read first. Until your answer is saved only reading tools run, and your answer is not taken until you have opened every document on the list.\n"));
	const notTaken = `[live ledger] Your answer is not taken yet: you have not opened this document on your readback list: ${plan}. Read it in full, then answer Ryan's two questions again in one message.`;
	// A long answer with nothing read; then, told why, the read; then the answer.
	w.script.push(
		() => fauxAssistantMessage(LONG),
		() => fauxAssistantMessage(fauxToolCall("read", { path: plan }), { stopReason: "toolUse" }),
		() => fauxAssistantMessage(LONG),
	);
	const first = w.requests.length;
	const settled = await w.say("carry on", w.root, OPERATOR);
	assert.equal(w.requests.length, first + 3, "the answer that was not taken, the read, the answer that was");
	assert.ok(w.requests[first + 1]!.some((message) => message.role === "user" && lastText([message]) === notTaken));
	assert.ok(lastText(w.requests[first + 1]!).startsWith(ASKED), "the questions are still owed after the first answer");
	assert.ok(lastText(w.requests[first + 2]!).startsWith(ASKED), "and still owed while the document is being read");
	const entries = await w.entries();
	const senders = entries.filter((entry) => entry.kind === "throughline.sender").map((entry) => (entry.data as { requestId?: string }).requestId).filter((id) => id?.startsWith("live-ledger:"));
	assert.deepEqual(senders, [`live-ledger:answer-owed:${Number(compaction.id)}:1`]);
	assert.equal(settled.status, "done");
	// Taken: the next message is answered as any other, with no question before it.
	const next = w.requests.length;
	await w.say("and again", w.root, OPERATOR);
	assert.equal(lastText(w.requests[next]!), "and again");
	assert.equal(w.jev.seen.length, 0);
});

test("when the reader fails, the compaction is still Live Ledger's: it says why, and carries the note, the last message and every message as one row", async () => {
	const w = await world({ settings: { jev: false, keepRecentTokens: 400 } });
	w.readerControl({ mode: "fail" });
	await w.say("First, list the files in the store folder.", w.root, OPERATOR);
	await w.say("A lead's follow-up: the review is in.", w.root, AGENT);
	await w.compact();
	const compaction = (await w.entries()).findLast((entry) => entry.kind === "pi.compaction")!;
	const account = textOf(compaction);
	assert.ok(account.includes(MARK));
	assert.equal(w.summaries(), 0, "no model wrote a summary in its place");
	const lines = account.split("\n");
	const at = lines.findIndex((line) => line.startsWith("WHERE THE WORK STANDS — no reading of the conversation was made at this compaction: the reader exited 3: pi model call failed on pass 1 (exit 1): not signed in. Every message this thread received follows, one row each"));
	assert.ok(at > 0, account);
	assert.deepEqual(lines.slice(at + 1, at + 3).map((line) => line.replace(/\[entry \d+\]/, "[entry N]").replace(/ · [A-Z][a-z]{2} \d+, \d{4}, [^·]* · /, " · ")), ["1. [entry N] Ryan · “First, list the files in the store folder.”", "2. [entry N] another agent (thread 708f03b5) · “A lead's follow-up: the review is in.”"]);
	assert.match(account, /\nRYAN'S LAST MESSAGE, whole — entry \d+, [^\n]*\nFirst, list the files in the store folder\.\nAFTER IT — 1 message not typed by Ryan arrived: /);
	assert.ok(account.includes("\nREADING · none · the reader exited 3: pi model call failed on pass 1 (exit 1): not signed in\n"));
	assert.ok(w.logs.some((line) => line === "live ledger: no reading of the conversation was made at this compaction; the reader exited 3: pi model call failed on pass 1 (exit 1): not signed in"), w.logs.join("\n"));
	// The ask follows as after any compaction of Live Ledger's, and the record keeps why there was no reading.
	const asked = w.requests.length;
	await w.say("carry on", w.root, OPERATOR);
	assert.ok(lastText(w.requests[asked]!).startsWith(ASKED));
	assert.deepEqual(((await w.doc()).boundaries.at(-1)! as unknown as { reader: unknown }).reader, { ok: false, reason: "the reader exited 3: pi model call failed on pass 1 (exit 1): not signed in" });
});

test("a reader that does not answer is stopped at the limit the settings file gives, and the compaction goes on without a reading", { timeout: 60_000 }, async () => {
	const w = await world({ settings: { jev: false, keepRecentTokens: 400, readerTotalSeconds: 1 } });
	w.readerControl({ mode: "slow", ms: 30_000 });
	await w.say("First, list the files in the store folder.", w.root, OPERATOR);
	await w.say("Then tell me which is the largest.", w.root, OPERATOR);
	const started = Date.now();
	await w.compact();
	assert.ok(Date.now() - started < 6000, `the compaction waited ${Date.now() - started} ms`);
	const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction"));
	assert.ok(account.includes(MARK) && account.includes("no reading of the conversation was made at this compaction: the reader was stopped after 1 seconds without an answer."), account);
	assert.equal(w.summaries(), 0);
});

test("with no reader on disk the agent starts, says so once, and a compaction goes on without a reading", async () => {
	const missing = join(tmpdir(), "no-such-handoff-reader.js");
	const w = await world({ settings: { jev: false, keepRecentTokens: 400, reader: missing } });
	assert.deepEqual(w.logs, [`live ledger: the handoff reader is not at ${missing}; until it is, the message after a compaction has no reading of the conversation with Ryan's re-entry template`]);
	await w.say("First, list the files in the store folder.", w.root, OPERATOR);
	await w.say("Then tell me which is the largest.", w.root, OPERATOR);
	await w.compact();
	const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction"));
	assert.ok(account.includes(MARK) && account.includes(`no reading of the conversation was made at this compaction: the handoff reader is not at ${missing}.`), account);
});

test("the jev setting is read at each run end: switched on in the file, the next run is filed by JEV with no restart; a run that ended while it was off is not read afterwards", async () => {
	const w = await world({ settings: { jev: false } });
	await w.say("alpha: list the files.", w.root, OPERATOR);
	assert.equal(w.jev.seen.length, 0);
	const file = join(w.tmp, "live-ledger.json");
	writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), jev: true }));
	await w.say("beta: name the largest.", w.root, OPERATOR);
	assert.ok(w.jev.seen.length > 0, "the run that ended after the edit was sent to JEV");
	const ledger = await w.doc();
	assert.deepEqual(ledger.items.filter((item) => item.by === "operator").map((item) => item.words), ["beta: name the largest."]);
	assert.deepEqual(ledger.pending, []);
	assert.ok(!w.jev.seen.some((request) => request.state.includes("alpha: list the files.") && request.questions.some((q) => q.startsWith("one_task_"))), "the earlier run's message was not sent to be filed");
});

test("round 7, change 1: a thread with a history is caught up one pass of rule 16's size per run end, and the run that just ended is read first", async () => {
	const w = await world({ contextWindow: 10_000_000 });
	// Ten earlier runs, each a typed line of 200,000 characters and a short answer, stored before Live Ledger ran here.
	const line = (n: number) => `Run ${n}: ${"keep this exact wording in the notes ".repeat(5400)}`.slice(0, 200_000);
	for (let n = 1; n <= 10; n++) await w.stored(line(n), `Noted run ${n}.`);
	const order: string[] = [];
	w.jev.answered = (n) => {
		const state = w.jev.seen[n - 1]!.state;
		const run = state.match(/"text":"(Run \d+|Now carry on|And once more)/)?.[1];
		if (run !== undefined && order.at(-1) !== run) order.push(run);
	};
	assert.equal((await w.say("Now carry on.")).status, "done", w.logs.join("\n"));
	// One pass: the run that just ended first, then history oldest first until 1,440,000 characters of line requests
	// went out (seven runs stay under it, the eighth passes it and is finished). The rest waits for the next run end.
	assert.deepEqual(order, ["Now carry on", "Run 1", "Run 2", "Run 3", "Run 4", "Run 5", "Run 6", "Run 7", "Run 8"]);
	const first = await w.doc();
	assert.equal(first.runs, 11, "every run has its place in order");
	assert.equal(first.processedThrough, Number((await w.entries()).at(-1)!.id), "the ledger is current for the run that just ended");
	assert.deepEqual(first.pending.map((run) => [run.run, run.reason]), [
		[9, "not read by JEV yet: this run ended before the fold reached it; it is read at a later run end"],
		[10, "not read by JEV yet: this run ended before the fold reached it; it is read at a later run end"],
	]);
	assert.equal(first.items.filter((item) => item.kind === "ask").length, 9);
	assert.equal(await w.foldOf(), undefined, "no fold goes on by itself");
	const asked = w.jev.seen.length;
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(w.jev.seen.length, asked, "nothing more is asked until a run ends");
	// The next run end: its own run first, then the two that were left.
	await w.say("And once more.");
	assert.deepEqual(order.slice(9), ["And once more", "Run 9", "Run 10"]);
	const second = await w.doc();
	assert.deepEqual([second.runs, second.pending], [12, []]);
	assert.equal(second.items.filter((item) => item.kind === "ask").length, 12);
});

test("round 7, change 1: a pass reads only the entries of the runs it records or folds, also when runs piled up while the broker was down", { timeout: 60_000 }, async () => {
	const scans = countingScans();
	const w = await world({ storage: scans.storage });
	// Runs written straight into the store, so that every entry read after a run's end is read by the fold.
	const alpha = await w.stored("alpha: list the files.", "Listed.");
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	w.jev.before = () => gate;
	await w.runEnded(alpha);
	// Three more runs end while the first run's fold waits on the broker; then the broker fails as a timeout does.
	for (const word of ["beta", "gamma", "delta"]) await w.runEnded(await w.stored(`${word}: name the largest.`, "Named."));
	w.jev.timingOut = true;
	release();
	w.jev.before = undefined;
	await w.folded();
	assert.deepEqual((await w.doc()).pending.map((run) => run.run), [1], "the run JEV did not answer is pending; the three behind it stay queued");
	// One more run ends while the broker is still down. Its pass reads the three queued runs once, to give each its
	// place in order and its record (no request), and the run that just ended, which is asked about and fails.
	const epsilon = await w.stored("epsilon: count the lines.", "Counted.");
	let asked = w.jev.seen.length;
	scans.reset();
	await w.runEnded(epsilon);
	await w.folded();
	assert.equal(scans.entriesRead(), 3 * 2 + 2, "the two entries of each of the three queued runs and of the run that just ended");
	assert.ok(w.jev.seen.length > asked, "the run that just ended was asked about");
	assert.ok(!w.jev.seen.slice(asked).some((request) => /alpha:|beta:|gamma:|delta:|Listed\.|Named\./.test(request.state)), "and no other run");
	const down = await w.doc();
	assert.deepEqual(down.pending.map((run) => run.run), [1, 2, 3, 4, 5], "every run is recorded, in order, with its messages");
	assert.equal(down.processedThrough, Number((await w.entries()).at(-1)!.id));
	assert.equal(down.pending[1]!.reason, "not read by JEV yet: this run ended before the fold reached it; it is read at a later run end");
	// Another run ends, the broker still down: the fold reads that run's two entries and no other entry, however many
	// runs are waiting.
	const zeta = await w.stored("zeta: and the smallest.", "Found.");
	scans.reset();
	await w.runEnded(zeta);
	await w.folded();
	assert.equal(scans.entriesRead(), 2, "the run that just ended, and no other entry");
	assert.deepEqual((await w.doc()).pending.map((run) => run.run), [1, 2, 3, 4, 5, 6]);
	// The broker is back. The next run end reads its own run, then each waiting run once.
	w.jev.timingOut = false;
	const eta = await w.stored("eta: and the newest.", "Found.");
	asked = w.jev.seen.length;
	scans.reset();
	await w.runEnded(eta);
	await w.folded();
	assert.equal(scans.entriesRead(), 2 + 6 * 2, "its own two entries and the two of each waiting run");
	const back = await w.doc();
	assert.deepEqual([back.runs, back.pending], [7, []]);
	assert.equal(back.items.filter((item) => item.kind === "ask").length, 7);
});

// A compaction with a broker that is slow and still answers. The requests go through the module's own post (fetch with a
// timeout a try) to a real endpoint; only the timeout is scaled, 2,000 ms for the module's 30,000, so "just under the
// timeout" is 1,500 ms. The tries, the 1 and 2 second waits between them and the six at once are the module's own.
// The broker records when each try of each request reached it, so the tests read the six at once, the seventh's wait
// and the waits between tries from the requests themselves.
// Dec 11, 2026: until then the timeout was 400 ms, the answer came at 300 ms, and the tests read the six at once and
// the waits from the whole compaction's time against a window 300 ms wide. Both measured the Mac's load as well: the ship
// test that morning failed all three with 607, 4,827 and 956 ms while the load average was 30 to 85, every count right,
// and at a load of 161 one answer missed the 100 ms left before the timeout, because the broker and the compaction share
// one process. 500 ms is left now.
const TRY_TIMEOUT_MS = 2000;
const ANSWER_DELAY_MS = 1500;
async function slowBroker() {
	const broker = {
		/** For each request (its state and questions), when each of its tries reached the broker, in milliseconds. */
		arrivals: new Map<string, number[]>(),
		/** How many requests first reached the broker after it had sent its first answer. */
		arrivedAfterFirstAnswer: 0,
		/** Milliseconds before each answer. */
		delay: ANSWER_DELAY_MS,
		/** How many tries of each request get no answer before one does. */
		unanswered: 0,
		received: 0,
		/** How many requests were with the broker when it sent its first answer. */
		heldAtFirstAnswer: 0,
		url: "",
		close: () => server.close(),
	};
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			// A try the module's timeout aborted can arrive with part of its body; a real broker drops it, and so does this one.
			let request: { state: unknown; questions: Record<string, { type: string }> };
			try {
				request = JSON.parse(raw) as typeof request;
			} catch {
				return;
			}
			// A try of the same request carries a new request id; its state and questions are the same.
			const key = JSON.stringify([request.state, request.questions]);
			const times = broker.arrivals.get(key) ?? [];
			times.push(Date.now());
			broker.arrivals.set(key, times);
			const n = times.length;
			if (n === 1) {
				broker.received++;
				if (broker.heldAtFirstAnswer > 0) broker.arrivedAfterFirstAnswer++;
			}
			if (n <= broker.unanswered) return;
			setTimeout(() => {
				if (broker.heldAtFirstAnswer === 0) broker.heldAtFirstAnswer = broker.received;
				const answers = Object.fromEntries(Object.entries(request.questions).map(([id, question]) => [id, question.type === "score" ? { type: "score", score: 1, confidence: 1 } : { type: "noul", noul: 0.9 }]));
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ status: "OK", result: { answers, usage: { input_tokens: 10, output_tokens: 1 }, model: "fake" }, meta: {} }));
			}, broker.delay);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	broker.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	return broker;
}

/** One compaction whose reading list is `shapes` shape statements (40 a request), asked of `broker` through the module's post. */
async function slowCompaction(shapes: number, broker: Awaited<ReturnType<typeof slowBroker>>): Promise<{ took: number; account: string }> {
	const dir = mkdtempSync(join(tmpdir(), "live-ledger-shapes-"));
	for (let n = 0; n < shapes; n++) writeFileSync(join(dir, `SHAPE-2026-01-01-ryan-rule-${String(n).padStart(3, "0")}.yaml`), `status: shape statement\nstatement: |\n  Rule ${n}: keep the exact words.\n`);
	try {
		const w = await world({ settings: { keepRecentTokens: 400, shapes: dir } });
		await w.say("First, list the files in the store folder.", w.root, OPERATOR);
		await w.say("Then tell me which is the largest.", w.root, OPERATOR);
		// From here on: the module's own post, with the scaled timeout, to the slow broker.
		const { fetchPost } = (await import(pathToFileURL(join(MODULE, "dist/Commands.js")).href)) as { fetchPost: (broker: string | null, timeoutMs?: number) => typeof w.jev.post };
		w.jev.post = fetchPost(broker.url, TRY_TIMEOUT_MS);
		const started = Date.now();
		await w.compact();
		return { took: Date.now() - started, account: textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction")) };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
const READ_SHAPE = /\nREAD [^\n]*SHAPE-2026-01-01-ryan-rule-\d+\.yaml \| shape statement, JEV scored 1\.0 of 4 for this work \|/;

test("round 7, change 3: a broker that answers each request just under the timeout: the six requests of a compaction's reading list are asked at once and the compaction waits one answer", { timeout: 60_000 }, async () => {
	const broker = await slowBroker();
	try {
		// 240 shape statements are six requests of 40: as many as the reading list makes from the corpora on this Mac today.
		const compaction = await slowCompaction(240, broker);
		assert.equal(broker.received, 6);
		assert.equal(broker.heldAtFirstAnswer, 6, "all six were with the broker before its first answer");
		assert.deepEqual([...broker.arrivals.values()].map((times) => times.length), [1, 1, 1, 1, 1, 1], "each was answered at its first try");
		assert.ok(compaction.took >= ANSWER_DELAY_MS, `the compaction took ${compaction.took} ms: it waited for the answers`);
		assert.match(compaction.account, READ_SHAPE);
	} finally {
		broker.close();
	}
});

test("round 7, change 3: the longest a compaction can wait for one request: two tries time out and the third is answered just under the timeout", { timeout: 60_000 }, async () => {
	const broker = await slowBroker();
	broker.unanswered = 2;
	try {
		const compaction = await slowCompaction(240, broker);
		// 2,000 + 1,000 + 2,000 + 2,000 + 1,500 ms: with the module's 30-second timeout that is 30 + 1 + 30 + 2 + 30 = 93 seconds.
		const requests = [...broker.arrivals.values()];
		assert.deepEqual(requests.map((times) => times.length), [3, 3, 3, 3, 3, 3], "each of the six was tried three times");
		for (const [first, second, third] of requests) {
			// Between two tries: the try's timeout, then the module's wait. A first try can reach the broker late while the
			// compaction builds the other five in the same process (2,766 ms between tries at a load of 107), so each window
			// runs from halfway between the wait and the next shorter one to halfway to the next longer one: no wait, 1 second,
			// 2 seconds, 4 seconds.
			assert.ok(second! - first! >= TRY_TIMEOUT_MS + 500 && second! - first! < TRY_TIMEOUT_MS + 1500, `the second try came ${second! - first!} ms after the first: a timeout and the 1 second wait`);
			assert.ok(third! - second! >= TRY_TIMEOUT_MS + 1500 && third! - second! < TRY_TIMEOUT_MS + 3000, `the third try came ${third! - second!} ms after the second: a timeout and the 2 second wait`);
		}
		assert.ok(compaction.took >= TRY_TIMEOUT_MS + 1000 + TRY_TIMEOUT_MS + 2000 + ANSWER_DELAY_MS, `the compaction took ${compaction.took} ms: it waited for the third tries' answers`);
		assert.match(compaction.account, READ_SHAPE);
	} finally {
		broker.close();
	}
});

test("round 7, change 3: a seventh request waits for a second round, because the page sends six at once: the compaction then waits two answers", { timeout: 60_000 }, async () => {
	const broker = await slowBroker();
	try {
		// 241 shape statements are seven requests.
		const compaction = await slowCompaction(241, broker);
		assert.equal(broker.received, 7);
		assert.equal(broker.heldAtFirstAnswer, 6);
		assert.equal(broker.arrivedAfterFirstAnswer, 1, "the seventh was sent when an answer freed one of the six places");
		assert.deepEqual([...broker.arrivals.values()].map((times) => times.length), [1, 1, 1, 1, 1, 1, 1], "each was answered at its first try");
		assert.ok(compaction.took >= 2 * ANSWER_DELAY_MS, `the compaction took ${compaction.took} ms: it waited for the seventh's answer after a first one`);
		assert.match(compaction.account, READ_SHAPE);
	} finally {
		broker.close();
	}
});

// ─── Round 8 (the lead's ruling of Nov 21, 2026): history from before Live Ledger first loaded is never sent to JEV ──

const EARLIER = ["alpha: list the files.", "beta: name the largest.", "gamma: name the smallest."];
/** A store that held three runs before Live Ledger first loaded on it, opened now with Live Ledger. */
async function loadedLater(options: Parameters<typeof world>[0] = {}) {
	const plain = await world({ dir: join(tmpdir(), "no-such-live-ledger-module") });
	for (const text of EARLIER) await plain.say(text);
	const newest = Number((await plain.entries()).at(-1)!.id);
	await plain.harness.close(context);
	return { w: await world({ ...options, root: plain.tmp }), newest };
}
const mentionsEarlier = (w: World, from = 0) => w.jev.seen.slice(from).some((request) => /alpha:|beta:|gamma:/.test(request.state));

test("round 8: the first load on a store that already has entries records where the ledger begins, once; nothing at or below it is ever asked about", async () => {
	const { w, newest } = await loadedLater();
	assert.equal(await w.began(), newest, "the newest entry the store held when Live Ledger first loaded");
	assert.equal(await w.doc(), undefined, "no fold has run yet");
	// The first run after it: one run is read, the three before it are not, and none of them waits.
	assert.equal((await w.say("delta: count the lines.", w.root, OPERATOR)).status, "done", w.logs.join("\n"));
	const first = await w.doc();
	assert.deepEqual([first.began, first.runs, first.pending], [newest, 1, []]);
	assert.equal(first.processedThrough, Number((await w.entries()).at(-1)!.id));
	assert.deepEqual(first.items.filter((item) => item.kind === "ask").map((item) => item.words), ["delta: count the lines."]);
	assert.ok(w.jev.seen.length > 0 && !mentionsEarlier(w), "JEV was asked about the new run and about nothing before it");
	assert.ok(!w.jev.seen.some((request) => request.state.includes(LONG.slice(0, 40)) && !request.state.includes("delta:") && request.questions.some((id) => id.startsWith("one_task"))));
	// Nor at any later run end.
	const asked = w.jev.seen.length;
	await w.say("epsilon: and the newest.", w.root, OPERATOR);
	assert.ok(!mentionsEarlier(w, asked));
	assert.deepEqual([(await w.doc()).runs, (await w.doc()).pending], [2, []]);
	// Written once: the program stops and starts again, and the ledger still begins where it began.
	await w.harness.close(context);
	const again = await world({ root: w.tmp });
	assert.equal(await again.began(), newest);
	assert.equal((await again.doc()).began, newest);
	await again.say("zeta: once more.", again.root, OPERATOR);
	assert.deepEqual([(await again.doc()).began, (await again.doc()).runs], [newest, 3]);
	// The file beside the store says it.
	assert.equal((JSON.parse(readFileSync(again.file, "utf8")) as { began: number }).began, newest);
});

test("round 8: a store with no entry at first load: the ledger begins with the thread and every run is read", async () => {
	const w = await world({ settings: { keepRecentTokens: 400 } });
	assert.equal(await w.began(), 0);
	await w.say("First, list the files in the store folder.", w.root, OPERATOR);
	await w.say("Then tell me which is the largest.", w.root, OPERATOR);
	const ledger = await w.doc();
	assert.deepEqual([ledger.began, ledger.runs], [0, 2]);
	await w.compact();
	const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction"));
	assert.ok(account.includes(MARK) && !account.includes("BEFORE THE LEDGER BEGAN"));
	assert.ok(account.includes("A reading of 2 turns by the stand-in reader."));
});

test("round 8: a compaction's reading covers the messages typed before the ledger began, and JEV is asked nothing about them, also not inside an account", async () => {
	// A shape corpus on this host, so a reading list would be asked for if there were anything to score it against.
	const shapes = mkdtempSync(join(tmpdir(), "live-ledger-shapes-"));
	writeFileSync(join(shapes, "SHAPE-2026-01-01-ryan-rule-000.yaml"), "status: shape statement\nstatement: |\n  Keep the exact words.\n");
	try {
		const { w, newest } = await loadedLater({ settings: { keepRecentTokens: 400, shapes } });
		const entries = await w.entries();
		// A compaction before any run has ended since: the ledger holds nothing yet.
		await w.compact();
		const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction"));
		assert.ok(account.includes(MARK), account);
		// The reader is given the whole conversation: the three messages typed before the ledger began are in it, each
		// with what the record says of its sender (none was recorded then), and the last of them is carried whole.
		const given = w.readerCalls().at(-1)!;
		assert.deepEqual(given.lines.filter((line) => line.message?.role === "user").map((line) => [line.message!.content, given.facts[`E${line.id}`]?.speaker]), EARLIER.map((text) => [text, "sender-not-recorded"]));
		assert.ok(account.includes(`THE LAST MESSAGE THIS THREAD RECEIVED, whole — from sender not recorded, entry ${userEntry(entries, EARLIER.at(-1)!)}, `) && account.includes(`\n${EARLIER.at(-1)!}\n`));
		assert.ok(!account.includes("BEFORE THE LEDGER BEGAN") && !account.includes("NOT YET READ BY JEV"), "no section of the earlier account is in it");
		assert.ok(newest > 0);
		// No answer from before the ledger began was sent as the work to score a reading list against.
		assert.equal(w.jev.seen.length, 0);
		assert.ok(account.includes("no open work to score against"));
		assert.equal(w.summaries(), 0);
		// After a run, the next compaction carries them again, with the new run's ask from the ledger.
		await w.say("delta: count the lines.", w.root, OPERATOR);
		const asked = w.jev.seen.length;
		await w.compact();
		const second = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction"));
		assert.match(second, /\nRYAN'S LAST MESSAGE, whole — entry \d+, [^\n]*\ndelta: count the lines\.\n/);
		// The second reading is given the message of the first compaction and what came after it, and nothing older.
		const again = w.readerCalls().at(-1)!;
		assert.ok(again.args.includes("--continues"));
		const said = again.lines.filter((line) => line.message?.role === "user").map((line) => (Array.isArray(line.message!.content) ? (line.message!.content as { text: string }[])[0]!.text : String(line.message!.content)));
		assert.deepEqual(said, [account, "delta: count the lines."], "the first compaction's message as it is stored, then what came after it");
		assert.ok(w.jev.seen.length > asked && !mentionsEarlier(w, asked), "the reading list's requests carry nothing from before the ledger began");
		// The next run's fold compares the agent's answer with that account (rule 14, JEV's filing being on here). The
		// account's reading covers the whole thread, so on a ledger that began later it goes to JEV without its last
		// message and without the reading: nothing typed before the ledger began is sent.
		const beforeAnswer = w.jev.seen.length;
		await w.say("epsilon: and what jumps out at you?", w.root, OPERATOR);
		const compared = w.jev.seen.slice(beforeAnswer).filter((request) => request.state.includes("LIVE LEDGER ACCOUNT v1"));
		assert.ok(compared.length > 0, "the answer was compared with the account");
		assert.ok(compared.every((request) => !request.state.includes("A reading of") && !request.state.includes("RYAN'S LAST MESSAGE") && request.state.includes("READBACK LIST")));
		assert.ok(!mentionsEarlier(w, beforeAnswer));
	} finally {
		rmSync(shapes, { recursive: true, force: true });
	}
});

test("round 8: ledger_view lists every message with its entry number, the ones typed before the ledger began too, one row each; a rewind to before the ledger began leaves the fork with no ledger of the removed work", async () => {
	const { w, newest } = await loadedLater();
	await w.say("delta: count the lines.", w.root, OPERATOR);
	// ledger_view, called by the agent in the middle of work: each message is one row of code's, whoever typed it and whenever.
	w.script.push(
		() => fauxAssistantMessage(fauxToolCall("ledger_view", {}), { stopReason: "toolUse" }),
		() => fauxAssistantMessage(LONG),
	);
	await w.say("epsilon: show me the ledger.", w.root, OPERATOR);
	const view = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.tool-result" && textOf(entry).startsWith("LIVE LEDGER · this thread's record · as of entry")));
	const rows = view.split("\n").filter((line) => /^\[entry \d+\] /.test(line) && line.includes(" characters · “"));
	assert.deepEqual(rows.slice(0, 5).map((line) => line.replace(/^\[entry \d+\] /, "").replace(/ · [A-Z][a-z]{2} \d+, \d{4}, [^·]* · /, " · ")), [
		...EARLIER.map((text) => `sender not recorded · ${text.length} characters · “${text}”`),
		"Ryan · 23 characters · “delta: count the lines.”",
		"Ryan · 28 characters · “epsilon: show me the ledger.”",
	], view);
	assert.ok(!view.includes("BEFORE THE LEDGER BEGAN"), "the filed view's line that they are not listed is not printed: they are listed");
	assert.ok(newest > 0);
	// A rewind to before "delta" forks at an entry from before the ledger began: the fork has no ledger of the removed
	// work, nothing is asked at the rewind, and the ledger its first run begins is the store's, from the same entry.
	const asked = w.jev.seen.length;
	const { next } = await w.rewind(w.root, userEntry(await w.entries(), "delta: count the lines."));
	assert.equal(w.jev.seen.length, asked, "a rewind asks JEV nothing");
	assert.equal(await w.doc(next), undefined);
	const requests = w.requests.length;
	assert.equal((await w.say("eta: carry on from here.", next, OPERATOR)).status, "done");
	assert.ok(!JSON.stringify(w.requests[requests]!).includes("[live ledger]") && !JSON.stringify(w.requests[requests]!).includes("delta"), "no ask, and nothing of the removed run");
	const ledger = await w.doc(next);
	assert.deepEqual([ledger.began, ledger.runs, ledger.items.map((item) => item.words)], [newest, 1, ["eta: carry on from here."]]);
	assert.ok(!mentionsEarlier(w, asked));
});

test("round 8: a run that was going when Live Ledger first loaded: its message is before the ledger began, only what came after is read", async () => {
	const plain = await world({ dir: join(tmpdir(), "no-such-live-ledger-module") });
	await plain.say(EARLIER[0]!);
	// A run in flight: its message and a first step are stored; the program stops.
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const first = await plain.harness.commit(async (tx) => Number((await tx.appendEntry(plain.root.id, { kind: "pi.user", model: [{ role: "user", content: "beta: a message typed before the restart.", timestamp: 1 } as never] })).id), context);
	await plain.harness.close(context);
	const w = await world({ root: plain.tmp });
	assert.equal(await w.began(), first);
	// The run goes on after the restart and ends.
	const answer = await w.harness.commit(
		async (tx) => Number((await tx.appendEntry(w.root.id, { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "Done after the restart. I will send the summary tomorrow." }], stopReason: "stop", timestamp: 1, api: "faux", provider: "faux", model: "tiny", usage } as never] })).id),
		context,
	);
	await w.runEnded({ first, answer, last: answer });
	await w.folded();
	const ledger = await w.doc();
	assert.deepEqual([ledger.began, ledger.runs, ledger.pending, ledger.processedThrough], [first, 1, [], answer]);
	assert.ok(w.jev.seen.length > 0, "the answer written after the restart was read");
	assert.ok(!w.jev.seen.some((request) => /alpha:|beta:/.test(request.state)), "the message typed before it was not");
});

test("round 8: when the start step did not record it, the first run end does: the ledger begins before that run and the history is not asked about", async () => {
	const { w } = await loadedLater({ begin: false });
	assert.equal(await w.began(), null);
	await w.say("delta: count the lines.", w.root, OPERATOR);
	const delta = userEntry(await w.entries(), "delta: count the lines.");
	const began = await w.began();
	assert.ok(began !== null && began < delta && began >= userEntry(await w.entries(), EARLIER[2]!));
	const ledger = await w.doc();
	assert.deepEqual([ledger.began, ledger.runs, ledger.pending], [began, 1, []]);
	assert.ok(!mentionsEarlier(w));
});

// ─── Round 10 (the lead's order of Nov 22, 2026): a rewind adds nothing ───────────────────────────────────────────
// After a rewind the agent's next answer is the answer to the next message, as on a thread with no Live Ledger. Live
// Ledger has no part in a rewind: Pi Durable gives the fork the ledger document as it was stored at the entry the fork
// was made at, so the fork's ledger holds nothing from above that entry.

/** The entry just before the removed message: the newest entry the fork still shows. */
const pointBefore = (entries: EntryRecord[], removed: number) => Number(entries.findLast((entry) => Number(entry.id) < removed)?.id ?? 0);
/** Every text a request carries, joined: what the model was sent. */
const sentText = (messages: Parameters<typeof lastText>[0]) => JSON.stringify(messages);
/** A ledger's asks in the order they were typed. */
const asks = (ledger: Ledger) => ledger.items.filter((item) => item.kind === "ask").sort((a, b) => a.entry - b.entry);
/** A broker under which a run's report closes every open ask it is asked about. */
const closing = (q: string) => (q === "one_task" || q === "own_words" || q === "mentions" || q === "says_done" ? 0.9 : 0.1);

test("round 10: a rewind appends nothing: the fork ends at the entry before the removed message, and the next request ends with the next message", async () => {
	const w = await world();
	for (const text of ["alpha: list the files.", "beta: name the largest.", "gamma: name the smallest."]) await w.say(text, w.root, OPERATOR);
	const rootEntries = await w.entries();
	const removed = userEntry(rootEntries, "gamma: name the smallest.");
	const asked = w.jev.seen.length;
	const { next, rewound } = await w.rewind(w.root, removed);
	const fork = await w.entries(next);
	assert.deepEqual(fork.map((entry) => Number(entry.id)), rootEntries.filter((entry) => Number(entry.id) < removed).map((entry) => Number(entry.id)), "the fork shows the entries before the removed message and no other");
	assert.equal(rewound.head, pointBefore(rootEntries, removed));
	assert.equal(w.jev.seen.length, asked, "a rewind asks JEV nothing");
	assert.deepEqual(w.logs, []);
	const requests = w.requests.length;
	await w.say("delta: count the lines.", next, OPERATOR);
	const request = w.requests[requests]!;
	assert.equal(lastText(request), "delta: count the lines.", "the request ends with the message, not with an ask");
	assert.ok(!sentText(request).includes("[live ledger]") && !sentText(request).includes(MARK) && !sentText(request).includes("gamma"), sentText(request));
	assert.ok(!(await w.entries(next)).some((entry) => entry.kind === "liveledger.packet"));
});

test("round 10: the fork's ledger is the ledger as it was stored at the rewind point: an ask a later run closed is open again, and nothing from above is in it", async () => {
	const w = await world();
	await w.say("alpha: list the files.", w.root, OPERATOR);
	// The ledger as stored while the second run was written: the first run folded, alpha open.
	const atPoint = await w.doc();
	assert.deepEqual(atPoint.items.map((item) => [item.words, item.state]), [["alpha: list the files.", "open"]]);
	await w.say("beta: name the largest.", w.root, OPERATOR);
	// The third run's report closes alpha.
	w.jev.score = closing;
	await w.say("gamma: name the smallest.", w.root, OPERATOR);
	w.jev.score = fakeJev().score;
	const rootLedger = await w.doc();
	assert.equal(rootLedger.items.find((item) => item.words === "alpha: list the files.")!.state, "reported_done", JSON.stringify(rootLedger.items));
	const rootEntries = await w.entries();
	const removed = userEntry(rootEntries, "gamma: name the smallest.");
	const { next } = await w.rewind(w.root, removed);
	const carried = await w.doc(next);
	assert.deepEqual(carried, atPoint, "the document stored at the entry before the removed message");
	assert.ok(carried.processedThrough <= pointBefore(rootEntries, removed));
	assert.ok(!JSON.stringify(carried).includes("gamma"));
	assert.deepEqual(await w.doc(), rootLedger, "the conversation that was left keeps its own ledger");
	assert.deepEqual([fileOf(w).conversationId, fileOf(w).runs], [Number(next.id), atPoint.runs], "the thread's file describes the fork");
	// The fork's first fold reads the run the stored ledger had not reached (beta, below the rewind point) and the new one.
	await w.say("delta: count the lines.", next, OPERATOR);
	const after = await w.doc(next);
	assert.deepEqual([after.runs, after.pending], [3, []]);
	// The new run is read first, then the run that was waiting: the items are compared in the order they were typed.
	assert.deepEqual(asks(after).map((item) => [item.words, item.state]), [["alpha: list the files.", "open"], ["beta: name the largest.", "open"], ["delta: count the lines.", "open"]]);
	assert.ok(!JSON.stringify(after).includes("gamma"), "nothing of the removed run is in the fork's ledger");
	assert.deepEqual(after.boundaries, []);
});

// Nov 26, 2026: the first real fork into a new thread, made at the newest turn, started with its source's ledger as it
// stood at the answer's commit, four runs behind: the folds of those runs land after the answer, in the background, and
// Pi Durable's asOf copy is taken at the fork entry's commit. Those folds read only entries up to the answer, all inside
// the fork, so the fork takes the source's ledger as it is now. A ledger that has read past the fork entry keeps asOf.
test("a fork for another thread at a turn's answer starts with its source's ledger as it is now when that ledger has read nothing past the answer; the asOf copy alone is behind; a fork at an older turn keeps asOf", async () => {
	const w = await world();
	const first = await w.say("alpha: list the files.", w.root, OPERATOR);
	const second = await w.say("beta: name the largest.", w.root, OPERATOR);
	const now = await w.doc();
	assert.equal(now.runs, 2);
	const at = Number((second as { answer: number }).answer);
	const carry = await w.ledger.carryToFork!(w.harness, w.root.id, at, context);
	assert.ok(carry, "the source's ledger has read nothing past the answer");
	const made = await forkConversation(w.harness, w.root, { at }, context, "pi-forked-thread", (tx, id) => carry(tx, id as ConversationId));
	const forked = (await w.harness.conversation(made.conversationId as ConversationId, context))!;
	assert.deepEqual(await w.doc(forked), now, "the fork's ledger is the source's as it is now");
	const plain = await forkConversation(w.harness, w.root, { at }, context, "pi-another-thread");
	const behind = await w.doc((await w.harness.conversation(plain.conversationId as ConversationId, context))!);
	assert.ok(behind.runs < now.runs, `the asOf copy alone is behind: ${behind.runs} of ${now.runs} runs`);
	const older = Number((first as { answer: number }).answer);
	assert.equal(await w.ledger.carryToFork!(w.harness, w.root.id, older, context), undefined, "a ledger that read past the fork entry is not carried");
});

test("round 10: a rewind from a fork to an entry the root owns starts from the root's ledger as it was stored at that entry", async () => {
	const w = await world();
	await w.say("alpha: list the files.", w.root, OPERATOR);
	const afterAlpha = await w.doc();
	for (const text of ["beta: name the largest.", "gamma: name the smallest.", "delta: count the lines."]) await w.say(text, w.root, OPERATOR);
	const rootEntries = await w.entries();
	const { next: f1 } = await w.rewind(w.root, userEntry(rootEntries, "delta: count the lines."));
	await w.say("epsilon: sort them.", f1, OPERATOR);
	assert.equal((await w.doc(f1)).runs, 4);
	// From the fork to before gamma: the entry before it is the root's, so Pi Durable forks the root at it.
	const { next: f2, rewound } = await w.rewind(f1, userEntry(rootEntries, "gamma: name the smallest."));
	assert.equal(rewound.parent.conversationId, Number(w.root.id));
	const carried = await w.doc(f2);
	assert.deepEqual(carried, afterAlpha);
	for (const word of ["gamma", "delta", "epsilon"]) assert.ok(!JSON.stringify(carried).includes(word), word);
	assert.ok(!(await w.entries(f2)).some((entry) => entry.kind === "liveledger.packet"));
});

test("round 10: a rewind to before the first message leaves the fork with no ledger of the removed work; its first run begins one", async () => {
	const w = await world();
	await w.say("alpha: list the files.", w.root, OPERATOR);
	const { next } = await w.rewind(w.root, userEntry(await w.entries(), "alpha: list the files."));
	const asked = w.jev.seen.length;
	// rewind.ts forks at the first message itself and resets the context in the same commit: the entry is in the store's
	// history of the fork and the model is shown nothing of it. Live Ledger appends nothing.
	assert.deepEqual((await w.entries(next)).map((entry) => entry.kind), ["pi.user", "pi.reset"]);
	assert.equal(await w.doc(next), undefined);
	assert.deepEqual([fileOf(w).conversationId, fileOf(w).runs, fileOf(w).open], [Number(next.id), 0, []], "the thread's file no longer describes the conversation that was left");
	const requests = w.requests.length;
	await w.say("beta: name the largest.", next, OPERATOR);
	assert.equal(lastText(w.requests[requests]!), "beta: name the largest.");
	assert.ok(!sentText(w.requests[requests]!).includes("alpha"));
	// The fold reads nothing at or below the reset: the removed message is not in the fork's ledger, pending or folded.
	const ledger = await w.doc(next);
	assert.deepEqual([ledger.runs, ledger.pending, ledger.items.map((item) => item.words)], [1, [], ["beta: name the largest."]]);
	assert.ok(!JSON.stringify(ledger).includes("alpha"));
	assert.ok(!w.jev.seen.slice(asked).some((request) => request.state.includes("alpha")), "and JEV is asked nothing about it");
	// ledger_view in the fork, before and after: none of it.
	w.script.push(
		() => fauxAssistantMessage(fauxToolCall("ledger_view", {}), { stopReason: "toolUse" }),
		() => fauxAssistantMessage(LONG),
	);
	await w.say("gamma: show me the ledger.", next, OPERATOR);
	const view = textOf((await w.entries(next)).findLast((entry) => textOf(entry).includes("LIVE LEDGER · as of entry")));
	assert.ok(view.includes("LIVE LEDGER · as of entry") && !view.includes("alpha"), view);
});

test("round 10: messages rewound away that no fold had read (an aborted run, a run JEV did not answer) are in nothing the fork holds, and a later compaction does not bring them back", async () => {
	const w = await world({ settings: { keepRecentTokens: 400 } });
	await w.say("alpha: list the files.", w.root, OPERATOR);
	await w.say("beta: name the largest.", w.root, OPERATOR);
	w.jev.refusing = true;
	await w.say("gamma: write the summary to notes.md.", w.root, OPERATOR);
	w.jev.refusing = false;
	assert.equal((await w.doc()).pending.length, 1);
	await sayAndAbort(w, "delta: stop using the cache from now on.");
	const rootEntries = await w.entries();
	const { next } = await w.rewind(w.root, userEntry(rootEntries, "gamma: write the summary to notes.md."));
	const removed = ["gamma", "notes.md", "delta", "stop using the cache"];
	const carried = await w.doc(next);
	assert.deepEqual(carried.pending, []);
	for (const word of removed) assert.ok(!JSON.stringify(carried).includes(word), word);
	for (const word of removed) assert.ok(!JSON.stringify(await w.entries(next)).includes(word), word);
	// The thread goes on in the fork and is compacted: the account is written from the fork's ledger and the fork's entries.
	await w.say("epsilon: sort them.", next, OPERATOR);
	await w.compact(undefined, next);
	const compaction = (await w.entries(next)).findLast((entry) => entry.kind === "pi.compaction")!;
	const account = textOf(compaction);
	assert.ok(account.includes(MARK), account);
	for (const word of removed) assert.ok(!account.includes(word), `${word}: ${account}`);
	// What the reader was given is the fork's conversation: the two messages it inherited and its own, nothing rewound away.
	const given = w.readerCalls().at(-1)!.lines.filter((line) => line.message?.role === "user").map((line) => String(line.message!.content));
	assert.deepEqual(given, ["alpha: list the files.", "beta: name the largest.", "epsilon: sort them."]);
	assert.match(account, /\nRYAN'S LAST MESSAGE, whole — entry \d+, [^\n]*\nepsilon: sort them\.\n/);
	const requests = w.requests.length;
	await w.say("zeta: carry on.", next, OPERATOR);
	assert.ok(lastText(w.requests[requests]!).startsWith(ASKED), "the ask after a compaction is unchanged");
});

test("round 10: a rewind reads the entries it reads without Live Ledger", async () => {
	const messages = ["alpha: list the files.", "beta: name the largest.", "gamma: name the smallest."];
	const plainScans = countingScans();
	const plain = await world({ dir: join(tmpdir(), "no-such-live-ledger-module"), storage: plainScans.storage });
	for (const text of messages) await plain.say(text);
	const plainBefore = userEntry(await plain.entries(), messages[2]!);
	plainScans.reset();
	const without = await rewind(plain.harness, plain.root, String(plainBefore), context);
	const baseline = plainScans.entriesRead();
	assert.ok(baseline > 0 && baseline < 6, `rewind.ts read ${baseline} entries`);
	const scans = countingScans();
	const w = await world({ storage: scans.storage });
	for (const text of messages) await w.say(text, w.root, OPERATOR);
	await sayAndAbort(w, "delta: a message no fold has read.");
	const before = userEntry(await w.entries(), messages[2]!);
	const asked = w.jev.seen.length;
	scans.reset();
	const rewound = await rewind(w.harness, w.root, String(before), context);
	assert.equal(scans.entriesRead(), baseline, "no entry is read for Live Ledger");
	assert.equal(w.jev.seen.length, asked);
	// The same answer as on a thread with no Live Ledger: the fork's head and its parent edge are the entry before the removed message.
	const plainPoint = pointBefore(await plain.entries(), plainBefore);
	assert.deepEqual([without.head, without.parent.at], [plainPoint, plainPoint]);
	const point = pointBefore(await w.entries(), before);
	assert.deepEqual([rewound.head, rewound.parent.at], [point, point]);
});

test("round 10: a rewind account an earlier version stored in a thread gets no ask after it", async () => {
	const w = await world();
	await w.say("alpha: list the files.", w.root, OPERATOR);
	const text = `${MARK} entry 9 · rewound\nYou were rewound to entry 3.\nEntries after it are no longer in your context; what was asked, promised and done in them still stands.`;
	await w.harness.commit(async (tx) => {
		await tx.appendEntry(w.root.id, { kind: "liveledger.packet", model: [{ role: "user", content: [{ type: "text", text }], timestamp: 1 } as never], data: { reason: "rewind", forkedAt: 3 } });
	}, context);
	const requests = w.requests.length;
	await w.say("beta: name the largest.", w.root, OPERATOR);
	assert.equal(lastText(w.requests[requests]!), "beta: name the largest.");
	// That the fold does not read such an entry as a compaction is the logic module's rule (its Facts test, from 0.5.2).
});

/** The ledger document as 0.5.0 and 0.5.1 declared it: only its current value kept, copied whole into a fork. */
const olderLedgerDoc = defineDoc<JsonObject>({ kind: "liveledger.ledger", version: 1, scope: "conversation", history: "latest", fork: "current", checkpointWhen: () => true, initial: () => ({}) });

test("round 10: a store whose ledger was written by 0.5.0 or 0.5.1 keeps it when the store is opened, and a rewind to a point before that begins the fork's ledger from the entries", async () => {
	const w = await world({ begin: false });
	const alpha = await w.stored("alpha: list the files.", LONG);
	const beta = await w.stored("beta: name the largest.", LONG);
	// What the earlier version left: the store's ledgers begin with the thread, and the root's ledger has read both runs.
	const older = { schema: "liveledger.v1", began: 0, processedThrough: beta.last, pending: [], unplacedSenders: [], runs: 2, recentAnswerLines: [], items: [{ id: `${beta.first}.0`, kind: "ask", kinds: ["ask"], by: "operator", from: null, words: "beta: name the largest.", entry: beta.first, run: 2, at: 1, state: "open", standing: false, owed: true, lastTouchedRun: 2, events: [] }], filesWritten: [], filesRead: [], threads: [], ownAnswers: {}, lastContext: null, boundaries: [], jev: { calls: 4, questions: 9, failures: 0, inputTokens: 40, outputTokens: 4 } };
	await w.harness.commit(async (tx) => {
		(await tx.doc(w.ledger.began)).entry = 0;
		Object.assign(await tx.doc(olderLedgerDoc, w.root.id), older);
	}, context);
	// What the program does once the store is open, before anything resumes.
	await w.ledger.begin!(w.harness, context);
	assert.deepEqual(w.logs, []);
	assert.equal(await w.harness.snapshot(olderLedgerDoc, w.root.id, context), undefined, "the earlier document is retired");
	assert.deepEqual(await w.doc(), older, "its ledger is the thread's ledger");
	await w.ledger.begin!(w.harness, context);
	assert.deepEqual(await w.doc(), older, "a second start changes nothing");
	await w.say("gamma: name the smallest.", w.root, OPERATOR);
	assert.deepEqual((await w.doc()).items.map((item) => item.words), ["beta: name the largest.", "gamma: name the smallest."]);
	// A rewind to before beta: at that entry the store held no ledger this version can fork from.
	const { next } = await w.rewind(w.root, beta.first);
	assert.equal(await w.doc(next), undefined);
	assert.equal(await w.harness.snapshot(olderLedgerDoc, next.id, context), undefined);
	await w.say("delta: count the lines.", next, OPERATOR);
	const ledger = await w.doc(next);
	assert.deepEqual([ledger.began, ledger.runs, ledger.pending], [0, 2, []]);
	assert.deepEqual(asks(ledger).map((item) => item.words), ["alpha: list the files.", "delta: count the lines."]);
	assert.ok(!/beta|gamma/.test(JSON.stringify(ledger)));
	void alpha;
});

test("round 10: a kill before the commit that creates a rewind's fork leaves no fork; the rewind then works", { timeout: 60_000 }, async () => {
	const root = await killed("rewind", "before-fork");
	const w = await world({ root });
	const conversations = async () => (await w.harness.commit((tx) => tx.scanConversations({}, 100), context)).items.map((conversation) => Number(conversation.id));
	assert.deepEqual(await conversations(), [Number(w.root.id)], "nothing was created");
	assert.equal((await w.doc()).runs, 3);
	const rootEntries = await w.entries();
	const removed = userEntry(rootEntries, "gamma: name the smallest.");
	const { next } = await w.rewind(w.root, removed);
	assert.equal(Number((await w.entries(next)).at(-1)!.id), pointBefore(rootEntries, removed));
	assert.equal((await w.doc(next)).runs, 1);
});

test("round 10: a kill after the commit that creates a rewind's fork leaves a whole fork (the entries before the removed message, the ledger stored at that point) that nothing follows", { timeout: 60_000 }, async () => {
	const root = await killed("rewind", "after-fork");
	const w = await world({ root });
	const conversations = (await w.harness.commit((tx) => tx.scanConversations({}, 100), context)).items;
	assert.equal(conversations.length, 2, "the root and the fork");
	const fork = (await w.harness.conversation(conversations[1]!.id as ConversationId, context))!;
	const rootEntries = await w.entries();
	const removed = userEntry(rootEntries, "gamma: name the smallest.");
	assert.equal(Number((await w.entries(fork)).at(-1)!.id), pointBefore(rootEntries, removed));
	const carried = await w.doc(fork);
	assert.deepEqual([carried.runs, carried.items.map((item) => item.words)], [1, ["alpha: list the files."]]);
	// No answer left the process, so the client never moved its thread: it goes on in the root, which runs and folds as before.
	await w.say("delta: count the lines.", w.root, OPERATOR);
	assert.equal((await w.doc()).runs, 4);
	assert.equal(fileOf(w).conversationId, Number(w.root.id), "the file is the root's: it holds the newest message");
	// The client's rewind, sent again, makes a second fork; the first stays as it is.
	const again = await w.rewind(w.root, userEntry(await w.entries(), "delta: count the lines."));
	assert.notEqual(Number(again.next.id), Number(fork.id));
	assert.equal((await w.doc(fork)).runs, 1);
});

// ─── Round 11 (Nov 22, 2026): the word ────────────────────────────────────────────────────────────────────────────
// Ryan ordered one word out of everything Live Ledger shows an agent or a reader: the three-letter word the add-on had
// used for a compaction. His words for the thing are "boundary", "compacting", "compaction" and "crossing the
// boundary". The word is spelled in pieces here so that this file does not carry it.
const WORD = ["c", "u", "t"].join("");
const WORD_SHOWN = new RegExp(`\\b${WORD}(s|ting)?\\b`, "i");
const WORD_NAMED = new RegExp(`\\b${WORD}(s|ting)?\\b|${WORD.toUpperCase()}|[a-z]C${WORD.slice(1)}|[Cc]${WORD.slice(1)}[A-Z]`);
const withWord = (text: string, pattern: RegExp): string[] => text.split("\n").filter((line) => pattern.test(line)).map((line) => line.slice(0, 180));

test("round 11: nothing the add-on puts in front of a model carries the word Ryan ordered out: the asks, the two tools, the account, the logged lines", async () => {
	const w = await world({ settings: { keepRecentTokens: 400, noteWindowTokens: 2200 }, jev: fakeJev((q) => (q === "one_task" ? 0.9 : q === "own_words" ? 0.2 : 0.1)) });
	const note = "Halfway through the importer.";
	await w.say("First, list the files in the store folder.");
	// The ask for a note, ledger_view, ledger_note and the ask's second form.
	w.script.push(
		() => fauxAssistantMessage(fauxToolCall("ledger_view", {}), { stopReason: "toolUse" }),
		() => fauxAssistantMessage(fauxToolCall("ledger_note", { note }), { stopReason: "toolUse" }),
	);
	await w.say("Then tell me which is the largest.");
	// A compaction, the ask after it, and the ask made once more.
	await w.compact();
	await w.say("carry on");
	await w.say("go on");
	const asks = [...new Set(w.requests.map(lastText).filter((text) => text.startsWith("[live ledger]")))];
	assert.ok(asks.some((text) => text.startsWith("[live ledger] Your context is at ")), "the ask for a note was made");
	assert.ok(asks.some((text) => text.startsWith("[live ledger] Your note is saved")), "its second form was made");
	assert.ok(asks.some((text) => text.startsWith(ASKED)), "the ask after the compaction was made");
	assert.ok(asks.some((text) => text.startsWith("[live ledger] Your answer after ")), "the ask was made once more");
	const entries = await w.entries();
	const results = entries.filter((entry) => entry.kind === "pi.tool-result").map(textOf);
	assert.ok(results.some((text) => text.startsWith("LIVE LEDGER · this thread's record · as of entry ")) && results.some((text) => text.startsWith("Note saved")), "both tools answered");
	const account = textOf(entries.findLast((entry) => entry.kind === "pi.compaction")!);
	assert.ok(account.includes(MARK));
	const tools = (w.ledger.extension.tools ?? []).map((tool) => `${tool.name}: ${tool.description}`);
	assert.equal(tools.length, 2);
	const shown = [...asks, ...results, account, ...tools, ...w.logs];
	assert.deepEqual(shown.flatMap((text) => withWord(text, WORD_SHOWN)), []);
	// The numbers ledger_view ends with: no key carries the word.
	const facts = results.find((text) => text.startsWith("LIVE LEDGER · this thread's record · as of entry "))!.split("\n").at(-1)!;
	assert.deepEqual(withWord(facts, WORD_NAMED), []);
});

test("round 11: no source file of the add-on carries the word, as a word or inside a name; its settings are autoCompact, boundaryTokens and boundaryFraction", async () => {
	const root = fileURLToPath(new URL("..", import.meta.url));
	const files = ["src/live-ledger.ts", "src/setup.ts", "src/rewind.ts", "src/main.ts", "test/live-ledger.test.ts", "test/fixtures/live-ledger-world.ts", "test/fixtures/live-ledger-kill-program.ts", "test/rewind.test.ts"];
	assert.deepEqual(files.flatMap((file) => withWord(readFileSync(join(root, file), "utf8"), WORD_NAMED).map((line) => `${file}: ${line}`)), []);
	const set = await world({ settings: { boundaryTokens: 4000, boundaryFraction: 0.5, autoCompact: false } });
	assert.deepEqual(set.ledger.boundary!(), { autoCompact: false, boundaryTokens: 4000, boundaryFraction: 0.5, modelBoundaryTokens: {}, keepRecentTokens: 1 });
	assert.deepEqual(set.logs.filter((line) => line.startsWith("live ledger settings:")), []);
});
