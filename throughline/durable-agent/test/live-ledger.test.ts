// Live Ledger's native add-on (live-ledger.ts) on a real Durable store with a faux model and a fake JEV broker: build
// steps 4 and 6 of the Live Ledger specification of Nov 11, 2026, section 16, with the later amendments (case (b)
// widened), the lead's rulings of Nov 20, 2026, and the rebuild after the outside check of round 5 (the fold in the
// background, the rewind as one commit, the thread's file from the store, real process kills). The world the tests
// run in is test/fixtures/live-ledger-world.ts; the kill tests start test/fixtures/live-ledger-kill-program.ts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { admit, textSha256 } from "../src/program.ts";
import { compactionSettings, cutLine, harnessSettings } from "../src/setup.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { rewindAt } from "../src/rewind.ts";
import { cleanup, context, countingScans, fakeJev, type Ledger, LONG, lastText, MARK, MODULE, OPERATOR, textOf, userEntry, type World, world } from "./fixtures/live-ledger-world.ts";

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

test("(c) the compaction getter: each model's cut line, no overrides without autoCut, today's settings without cut settings", () => {
	const settings = SettingsManager.inMemory({ compaction: { reserveTokens: 9000, modelOverrides: { "a/b": { reserveTokens: 7000 } } } });
	const models = () => [
		{ provider: "p", id: "big", contextWindow: 872000 },
		{ provider: "p", id: "small", contextWindow: 200000 },
		{ provider: "p", id: "unknown", contextWindow: 0 },
	];
	const cut = { autoCut: true, cutTokens: 500000, cutFraction: 0.75, keepRecentTokens: 20000, models };
	assert.equal(cutLine(872000, cut), 500000);
	assert.equal(cutLine(200000, cut), 150000);
	assert.deepEqual(harnessSettings(settings, cut).compaction, {
		enabled: true,
		backgroundTokens: 0,
		keepRecentTokens: 20000,
		reserveTokens: 16384,
		modelOverrides: { "p/big": { reserveTokens: 372000 }, "p/small": { reserveTokens: 50000 } },
	});
	assert.deepEqual(harnessSettings(settings, { ...cut, autoCut: false }).compaction, { enabled: true, backgroundTokens: 0, keepRecentTokens: 20000, reserveTokens: 16384 });
	// Without cut settings (Live Ledger absent or switched off): exactly what the program does today.
	assert.deepEqual(harnessSettings(settings).compaction, compactionSettings(settings));
	assert.deepEqual(harnessSettings(settings, undefined).compaction, compactionSettings(settings));
});

test("(d, e) a cut carries Live Ledger's account, no model writes a summary, and the agent is asked what jumps out until it answers", async () => {
	const w = await world({ settings: { keepRecentTokens: 400 } });
	await w.say("First, list the files in the store folder.");
	await w.say("Then tell me which is the largest.");
	await w.compact("check the tests before anything else");
	const cut = (await w.entries()).findLast((entry) => entry.kind === "pi.compaction")!;
	assert.ok(cut, "a pi.compaction entry");
	const account = textOf(cut);
	assert.ok(account.includes(MARK), account.slice(0, 200));
	assert.ok(account.includes("Ryan typed with this compact: check the tests before anything else"));
	assert.ok(account.includes("sender not recorded: First, list the files in the store folder."), "the ask in the sender's exact words");
	assert.ok(account.includes("J · You wrote no note before this cut."));
	assert.ok(account.includes("shape statements: not on this host"));
	assert.equal(w.summaries(), 0, "the faux provider received no request with the summarizer's system prompt");

	// (e) The next request ends with the ask; it is in no stored entry; a 400-character answer ends it.
	const asked = w.requests.length;
	await w.say("carry on");
	assert.ok(lastText(w.requests[asked]!).startsWith("[live ledger] Your context was cut. The account above replaced everything before the entries that follow it. Before any other work: read each document under READ THESE in full. Then tell me what jumps out at you and how this material maps to the work you are doing. Use your own words, with no headings."));
	for (const entry of await w.entries()) assert.ok(!textOf(entry).includes("[live ledger]"), `entry ${Number(entry.id)} holds the ask`);
	const next = w.requests.length;
	await w.say("and now the smallest");
	assert.equal(lastText(w.requests[next]!), "and now the smallest");
	const ledger = await w.doc();
	const boundary = ledger.boundaries.at(-1)!;
	assert.deepEqual([boundary.entry, boundary.reason, boundary.byLiveLedger, boundary.secondAsk], [Number(cut.id), "manual", true, "none"]);
	assert.equal(boundary.answer?.ownWords, 0.9);
	assert.equal(fileOf(w).lastAccount, account, "the file beside the store carries the account as the agent received it");
});

test("an answer after a cut that JEV reads as a repeat is asked for once more, and never a third time", async () => {
	const w = await world({ settings: { keepRecentTokens: 400 }, jev: fakeJev((q) => (q === "one_task" ? 0.9 : q === "own_words" ? 0.2 : 0.1)) });
	await w.say("First, list the files in the store folder.");
	await w.say("Then tell me which is the largest.");
	await w.compact();
	await w.say("carry on");
	assert.equal((await w.doc()).boundaries.at(-1)!.secondAsk, "due");
	const second = w.requests.length;
	await w.say("go on");
	assert.equal(lastText(w.requests[second]!), "[live ledger] Your answer after the cut repeated the account, or came before you opened these listed documents: none. Read them, then say in your own words what jumps out at you and how it bears on the work. This is asked once more and not again.");
	assert.equal((await w.doc()).boundaries.at(-1)!.secondAsk, "done");
	const third = w.requests.length;
	await w.say("and again");
	assert.equal(lastText(w.requests[third]!), "and again");
});

test("(f) the agent is asked for a note near the cut line, ledger_note saves it, and it is in the next account byte for byte", async () => {
	// Asked from 2,200 tokens before the cut line of 2,250 (75 percent of 3,000): from a context of 50 tokens.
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
	assert.match(ask, /^\[live ledger\] Your context is at [\d,]+ tokens\. At 2,250 it is cut: you keep the last 400 tokens word for word and get the ledger's account of everything before them\. /);
	assert.ok(ask.endsWith("Call ledger_note with it. It comes back to you word for word."));
	const results = (await w.entries()).filter((entry) => entry.kind === "pi.tool-result").map(textOf);
	const view = results.find((text) => text.startsWith("LIVE LEDGER · as of entry "))!;
	assert.ok(view, results.join("\n---\n").slice(0, 400));
	assert.ok(view.includes("A · STILL OPEN — asked for and not reported done"));
	const facts = JSON.parse(view.split("\n").at(-1)!) as { context_tokens: number; note_asked_from: number; cut_at: number; note_saved_chars: number };
	assert.deepEqual([facts.note_asked_from, facts.cut_at, facts.note_saved_chars], [50, 2250, 0]);
	assert.ok(facts.context_tokens > 0);
	assert.ok(results.includes(`Note saved (${note.length} characters). It comes back to you word for word after the cut. Keep working; write a new one if your work moves on.`));
	// The request after the note carries the second form.
	assert.ok(lastText(w.requests.at(-1)!).startsWith(`[live ledger] Your note is saved (${note.length} characters). The cut comes at 2,250 tokens.`));
	assert.equal((await w.doc()).note?.words, note);
	await w.compact();
	const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction" && textOf(entry).includes(MARK)));
	assert.ok(account.includes(`\n${note}\nK · `) || account.includes(`\n${note}\nL · `) || account.includes(`\n${note}\nM · `), "the note, byte for byte, under J");
	assert.match(account, /\nJ · YOUR NOTE, word for word/);
	// An empty note is refused and the stored note stays.
	w.script.push(() => fauxAssistantMessage(fauxToolCall("ledger_note", { note: "  \n " }), { stopReason: "toolUse" }));
	await w.say("One more.");
	assert.ok((await w.entries()).filter((entry) => entry.kind === "pi.tool-result").map(textOf).some((text) => text.includes("Note not saved: it was empty.")));
});

test("(g) a submit with a sender gives items by the operator, one without gives unrecorded, and a queued message gets its sender once placed", async () => {
	const w = await world();
	await w.say("Summarize the first file.", w.root, OPERATOR);
	await w.say("Summarize the second file.");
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
		"Summarize the third file.": "operator",
		"Summarize the fourth file.": "other-agent",
	});
	assert.deepEqual(ledger.unplacedSenders, []);
	const senders = (await w.entries()).filter((entry) => entry.kind === "throughline.sender");
	assert.equal(senders.length, 3);
	// The same request id again admits nothing and writes no second sender entry.
	assert.equal(await admit(w.root, { type: "input", content: "Summarize the third file.", requestId: "third" }, OPERATOR, context), busy);
	assert.equal((await w.entries()).filter((entry) => entry.kind === "throughline.sender").length, 3);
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
	// Its two task names stay defined, as tasks that end at once (a store may still hold one from an earlier start).
	assert.deepEqual(w.ledger.extension.tasks?.map((task) => task.definition.name), ["liveledger.fold-start", "liveledger.fold"]);
	assert.equal(w.ledger.cut, undefined);
	assert.deepEqual([w.ledger.rewindInit, w.ledger.syncFile], [undefined, undefined]);
	assert.deepEqual(w.ledger.readOnlyTools, []);
	const settings = SettingsManager.inMemory({});
	assert.deepEqual(harnessSettings(settings, w.ledger.cut).compaction, compactionSettings(settings));
	// The agent runs as it does today: an answer, no document, no file.
	assert.equal((await w.say("hello")).status, "done");
	assert.ok(!existsSync(w.file));
	assert.deepEqual(w.reports, []);
});

test("the settings file: enabled false is the whole off switch; a wrong value takes its default with one line", async () => {
	const off = await world({ settings: { enabled: false } });
	assert.equal(off.ledger.missing, "live ledger is switched off in its settings file");
	assert.equal(off.ledger.cut, undefined);
	assert.equal(off.ledger.extension.hooks, undefined);
	assert.equal(off.ledger.rewindInit, undefined);
	const odd = await world({ settings: { cutTokens: 12, cutFraction: 2, autoCut: "yes", keepRecentTokens: 4000 } });
	assert.deepEqual(odd.ledger.cut, { autoCut: true, cutTokens: 500000, cutFraction: 0.75, keepRecentTokens: 4000 });
	assert.deepEqual(odd.logs.map((line) => line.replace(/ in .*$/, "")).sort(), [
		"live ledger settings: autoCut is not a boolean; its default is used",
		"live ledger settings: cutFraction is not a number above 0 and at most 1; its default is used",
		"live ledger settings: cutTokens is not an integer of 1,000 or more; its default is used",
	]);
});

test("(i) a beforeCompact that throws leaves the model's own summary, and the fold records the cut as not Live Ledger's", async () => {
	const w = await world({ settings: { keepRecentTokens: 400 } });
	await w.say("First, list the files in the store folder.");
	await w.say("Then tell me which is the largest.");
	// A document the account cannot be rendered from.
	await w.root.commit(async (tx) => {
		((await tx.doc(w.ledger.doc!, w.root.id)) as Record<string, unknown>).items = 5;
	}, context);
	await w.compact();
	const cut = (await w.entries()).findLast((entry) => entry.kind === "pi.compaction")!;
	assert.ok(textOf(cut).includes("A summary the model wrote."));
	assert.ok(!textOf(cut).includes(MARK));
	assert.equal(w.summaries(), 1);
	assert.ok(w.logs.some((line) => line.startsWith("live ledger: the account was not written, Pi Durable writes its own summary: ")), w.logs.join("\n"));
	await w.root.commit(async (tx) => {
		((await tx.doc(w.ledger.doc!, w.root.id)) as Record<string, unknown>).items = [];
	}, context);
	await w.say("carry on");
	const boundary = (await w.doc()).boundaries.at(-1)!;
	assert.deepEqual([boundary.entry, boundary.byLiveLedger], [Number(cut.id), false]);
	assert.equal(lastText(w.requests.at(-1)!), "carry on", "no ask after a cut that is not Live Ledger's");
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

// ─── Build step 6: the rewind ───────────────────────────────────────────────

test("step 6: after two runs, a rewind to before the second run carries the ledger and lists the second run's ask", async () => {
	const w = await world();
	await w.say("First, list the files in the store folder.", w.root, OPERATOR);
	await w.say("Then tell me which is the largest.", w.root, OPERATOR);
	const before = await w.doc();
	const rootEntries = await w.entries();
	const second = userEntry(rootEntries, "Then tell me which is the largest.");
	const { next, forkedAt, rewound } = await w.rewind(w.root, second);
	assert.equal(forkedAt, Number(rootEntries.findLast((entry) => Number(entry.id) < second)!.id), "the entry just before the cut message");
	const fork = await w.entries(next);
	const newest = fork.at(-1)!;
	assert.equal(newest.kind, "liveledger.packet");
	assert.deepEqual(newest.data, { reason: "rewind", forkedAt });
	const lines = textOf(newest).split("\n");
	assert.deepEqual(lines.slice(0, 4), [
		`${MARK} entry ${before.processedThrough} · rewound`,
		`You were rewound to entry ${forkedAt}.`,
		"Entries after it are no longer in your context; what was asked, promised and done in them still stands.",
		"AFTER THE POINT YOU WERE REWOUND TO",
	]);
	const a = lines.findIndex((line) => /^[A-M] · /.test(line));
	assert.ok(lines.slice(4, a).includes(`[entry ${second}] Ryan: Then tell me which is the largest.`), lines.slice(0, a).join("\n"));
	assert.ok(!lines.slice(4, a).some((line) => line.includes("First, list the files")), "the first run is before the rewind point");
	// The fork answer's head is the account entry: it was appended in the commit that created the fork.
	assert.equal(rewound.head, Number(newest.id));
	// The thread's file describes the fork at once, before any run in it.
	assert.deepEqual([fileOf(w).conversationId, fileOf(w).runs], [Number(next.id), before.runs]);
	const carried = await w.doc(next);
	assert.deepEqual([carried.items, carried.runs, carried.processedThrough], [before.items, before.runs, before.processedThrough]);
	// A third run in the new conversation is folded, and the agent is asked what jumps out first.
	const asked = w.requests.length;
	await w.say("Now the smallest.", next, OPERATOR);
	assert.ok(lastText(w.requests[asked]!).startsWith("[live ledger] Your context was cut."));
	const after = await w.doc(next);
	assert.equal(after.runs, 3);
	assert.deepEqual(after.items.filter((item) => item.kind === "ask").map((item) => item.words), ["First, list the files in the store folder.", "Then tell me which is the largest.", "Now the smallest."]);
	const boundary = after.boundaries.at(-1)!;
	assert.deepEqual([boundary.entry, boundary.reason, boundary.byLiveLedger], [Number(newest.id), "rewind", true]);
	assert.deepEqual([fileOf(w).conversationId, fileOf(w).runs], [Number(next.id), 3], "the thread's file follows the conversation that runs");
});

test("step 6: a rewind from a fork to an entry the root owns carries the fork's ledger, not the root's", async () => {
	const w = await world();
	await w.say("alpha: list the files.", w.root, OPERATOR);
	await w.say("beta: name the largest.", w.root, OPERATOR);
	await w.say("gamma: name the smallest.", w.root, OPERATOR);
	const rootEntries = await w.entries();
	const { next: f1 } = await w.rewind(w.root, userEntry(rootEntries, "gamma: name the smallest."));
	await w.say("delta: count the lines.", f1, OPERATOR);
	const inFork = await w.doc(f1);
	assert.equal(inFork.runs, 4);
	// From the fork to before beta: the entry before it is the root's, so Pi Durable forks the root, whose own document
	// stopped at gamma and never heard delta.
	const { next: f2, rewound, forkedAt } = await w.rewind(f1, userEntry(rootEntries, "beta: name the largest."));
	assert.equal(rewound.parent.conversationId, Number(w.root.id));
	const carried = await w.doc(f2);
	assert.deepEqual([carried.runs, carried.processedThrough], [inFork.runs, inFork.processedThrough]);
	assert.deepEqual(carried.items.filter((item) => item.kind === "ask").map((item) => item.words), ["alpha: list the files.", "beta: name the largest.", "gamma: name the smallest.", "delta: count the lines."]);
	const packet = (await w.entries(f2)).at(-1)!;
	assert.equal(packet.kind, "liveledger.packet");
	const lines = textOf(packet).split("\n");
	const a = lines.findIndex((line) => /^[A-M] · /.test(line));
	const listed = lines.slice(4, a).filter((line) => line.includes("] Ryan: "));
	assert.deepEqual(listed.map((line) => line.replace(/^\[entry \d+\] Ryan: /, "")), ["beta: name the largest.", "gamma: name the smallest.", "delta: count the lines."]);
	assert.equal(lines[1], `You were rewound to entry ${forkedAt}.`);
});

test("step 6: a rewind to before the first message starts the new conversation with the whole ledger and forkedAt 0", async () => {
	const w = await world();
	await w.say("alpha: list the files.", w.root, OPERATOR);
	const { next, forkedAt } = await w.rewind(w.root, userEntry(await w.entries(), "alpha: list the files."));
	assert.equal(forkedAt, 0);
	const packet = (await w.entries(next)).at(-1)!;
	assert.equal(packet.kind, "liveledger.packet");
	assert.ok(textOf(packet).includes("You were rewound to entry 0."));
	assert.equal((await w.doc(next)).runs, 1);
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

// ─── Round 6, the lead's ruling 2: a rewind never drops a message from what the agent sees ────────────────────────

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
const packetOf = async (w: World, conversation: Conversation) => {
	const newest = (await w.entries(conversation)).at(-1)!;
	return { kind: newest.kind, lines: textOf(newest).split("\n") };
};

test("ruling 2: a message whose run was aborted before any fold, rewound away, is in the rewind account whole", async () => {
	const w = await world();
	const text = "Before anything else: never touch the lock file.\nThen list the store folder.";
	await sayAndAbort(w, text);
	assert.equal(await w.doc(), undefined, "no fold has run in this conversation");
	const { next, forkedAt } = await w.rewind(w.root, userEntry(await w.entries(), text));
	assert.equal(forkedAt, 0);
	const packet = await packetOf(w, next);
	assert.equal(packet.kind, "liveledger.packet");
	const at = packet.lines.findIndex((line) => line.startsWith("I · NOT YET READ BY JEV — entries "));
	assert.ok(at > 0, packet.lines.join("\n"));
	assert.deepEqual(packet.lines.slice(at + 1, at + 3), [`[entry ${userEntry(await w.entries(), text)}] Ryan: Before anything else: never touch the lock file.`, "Then list the store folder."]);
});

test("ruling 2: after a folded run, a message whose run was aborted, rewound away, is in the rewind account whole", async () => {
	const w = await world();
	await w.say("alpha: list the files.", w.root, OPERATOR);
	const folded = await w.doc();
	const text = "beta: stop using the cache from now on.";
	await sayAndAbort(w, text);
	assert.equal((await w.doc()).processedThrough, folded.processedThrough, "the aborted run was never folded");
	const before = userEntry(await w.entries(), text);
	const { next, forkedAt } = await w.rewind(w.root, before);
	assert.ok(forkedAt >= folded.processedThrough, "nothing folded lies above the rewind point");
	const packet = await packetOf(w, next);
	assert.equal(packet.kind, "liveledger.packet", "an account is written although processedThrough is not above the rewind point");
	assert.equal(packet.lines[1], `You were rewound to entry ${forkedAt}.`);
	assert.ok(packet.lines.includes(`[entry ${before}] Ryan: ${text}`), packet.lines.join("\n"));
	assert.equal((await w.doc(next)).runs, 1, "the ledger is carried");
});

test("ruling 2: a pending run (JEV did not answer), rewound away, is in the rewind account whole and leaves the new document", async () => {
	const w = await world();
	await w.say("alpha: list the files.", w.root, OPERATOR);
	w.jev.refusing = true;
	const text = "gamma: write the summary to notes.md.";
	await w.say(text, w.root, OPERATOR);
	w.jev.refusing = false;
	const pending = (await w.doc()).pending;
	assert.equal(pending.length, 1);
	assert.match(pending[0]!.reason, /^JEV did not answer: broker refused \(down\): the test broker refuses/);
	const before = userEntry(await w.entries(), text);
	const { next } = await w.rewind(w.root, before);
	const packet = await packetOf(w, next);
	assert.equal(packet.kind, "liveledger.packet");
	assert.ok(packet.lines.includes(`[entry ${before}] Ryan: ${text}`), packet.lines.join("\n"));
	assert.deepEqual((await w.doc(next)).pending, [], "a pending run that cannot be retried in the new conversation leaves its document");
});

test("ruling 3: a rewind account that cannot be rendered still carries the rewound messages, in a plain account from the entries alone", async () => {
	const w = await world();
	await w.say("alpha: list the files.", w.root, OPERATOR);
	const text = "beta: stop using the cache from now on.";
	await sayAndAbort(w, text);
	// A document the module cannot render an account from.
	await w.root.commit(async (tx) => {
		((await tx.doc(w.ledger.doc!, w.root.id)) as Record<string, unknown>).items = 5;
	}, context);
	const before = userEntry(await w.entries(), text);
	const { next, forkedAt } = await w.rewind(w.root, before);
	const packet = await packetOf(w, next);
	assert.equal(packet.kind, "liveledger.packet");
	assert.deepEqual(packet.lines.slice(0, 3), [
		`${MARK} entry ${(await w.doc()).processedThrough} · rewound`,
		`You were rewound to entry ${forkedAt}.`,
		"Entries after it are no longer in your context; what was asked, promised and done in them still stands.",
	]);
	assert.match(packet.lines[3]!, /^The ledger's account could not be written \(.+\); ledger_view shows what the ledger holds\. These messages were sent after that point and JEV has not read them:$/);
	assert.deepEqual(packet.lines.slice(4), [`[entry ${before}] ${text}`]);
	assert.ok(w.logs.some((line) => line.startsWith("live ledger: the rewind account was not rendered, the messages are carried plainly: ")));
});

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
	// A cut does not wait on it either: the account carries both messages whole, as not yet read by JEV.
	await w.say("gamma: and the smallest.", w.root, OPERATOR, { fold: false });
	const cutStart = Date.now();
	await w.compact();
	assert.ok(Date.now() - cutStart < 1000, "the cut did not wait for the fold");
	const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction"));
	assert.ok(account.includes(MARK));
	const lines = account.split("\n");
	const at = lines.findIndex((line) => line.startsWith("I · NOT YET READ BY JEV — entries 1 to "));
	assert.ok(at > 0, account.slice(0, 600));
	assert.deepEqual(lines.slice(at + 1, at + 4).map((line) => line.replace(/^\[entry \d+\] /, "")), ["Ryan: alpha: list the files.", "Ryan: beta: name the largest.", "Ryan: gamma: and the smallest."]);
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
	// A cut now carries all three messages whole: one pending, two not yet read.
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

// ─── Round 6: the cut ─────────────────────────────────────────────────────────────────────────────────────────────

test("a cut's reading list ends its asking at the first request JEV does not answer: one request's tries, not one per batch", { timeout: 60_000 }, async () => {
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
		assert.ok(took < 6000, `the cut took ${took} ms`);
		const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction"));
		assert.ok(account.includes(MARK), "the cut is still Live Ledger's account");
		assert.ok(account.includes("shape statements: JEV did not answer"));
		assert.ok(account.includes("Ryan: First, list the files in the store folder."));
		assert.equal(w.summaries(), 0);
	} finally {
		rmSync(shapes, { recursive: true, force: true });
	}
});

test("a reading list that cannot be picked does not cost the account", async () => {
	const w = await world({ settings: { keepRecentTokens: 400 } });
	const named = join(w.tmp, "plan.md");
	writeFileSync(named, "the plan\n");
	await w.say(`First, read ${named} in full.`, w.root, OPERATOR);
	await w.say("Then tell me which step is the largest.", w.root, OPERATOR);
	// The named document can no longer be read when the cut comes.
	chmodSync(named, 0o000);
	try {
		await w.compact();
	} finally {
		chmodSync(named, 0o644);
	}
	const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction"));
	assert.ok(account.includes(MARK), w.logs.join("\n"));
	assert.match(account, /\nreading list: not picked \(EACCES[^\n]*\)\n/);
	assert.ok(account.includes(`Ryan: First, read ${named} in full.`));
	assert.equal(w.summaries(), 0, "no model wrote a summary");
	assert.ok(w.logs.some((line) => line.startsWith("live ledger: the reading list was not picked for this cut: ")));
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
	assert.deepEqual([fileOf(w).conversationId, fileOf(w).runs], [Number(next.id), 1]);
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

test("ruling 5: a kill in the middle of a cut (the account stored, the cut not placed) resumes to one cut that carries the pending message whole", { timeout: 60_000 }, async () => {
	const root = await killed("cut", "before-placement");
	const w = await world({ root });
	const before = await w.entries();
	assert.equal(before.filter((entry) => entry.kind === "pi.compaction").length, 0, "the cut was not placed");
	const pending = (await w.doc()).pending;
	assert.equal(pending.length, 1);
	w.harness.resume();
	await w.root.waitForIdle(context);
	const cuts = (await w.entries()).filter((entry) => entry.kind === "pi.compaction");
	assert.equal(cuts.length, 1, "one cut");
	const account = textOf(cuts[0]);
	assert.equal(account.split(MARK).length - 1, 1);
	assert.equal(w.summaries(), 0, "no model wrote a summary");
	const lines = account.split("\n");
	assert.ok(lines.includes("Ryan typed with this compact: check the tests before anything else"));
	// The exact pending text: the run JEV did not answer, its message whole with its line break.
	const second = userEntry(before, "Then tell me which is the largest.\nNever delete one.");
	const at = lines.indexOf(`I · NOT YET READ BY JEV — entries ${pending[0]!.from} to ${pending[0]!.to}; messages whole, including the one you are working on`);
	assert.ok(at > 0, account);
	assert.deepEqual(lines.slice(at + 1, at + 3), [`[entry ${second}] Ryan: Then tell me which is the largest.`, "Never delete one."]);
	// The resumed context: the account first, then the entries kept word for word.
	const view = await w.root.context(context);
	assert.equal(Number(view.head?.id), Number(cuts[0]!.id));
	const first = view.messages[0] as { role: string; content: { text: string }[] };
	assert.deepEqual([first.role, first.content[0]!.text], ["user", account]);
	// And the agent is asked what jumps out on its next request.
	await w.say("carry on", w.root, OPERATOR);
	assert.ok(lastText(w.requests.at(-1)!).startsWith("[live ledger] Your context was cut."));
});

test("ruling 3: a kill before the commit that creates a rewind's fork leaves no fork; the rewind then works", { timeout: 60_000 }, async () => {
	const root = await killed("rewind", "before-fork");
	const w = await world({ root });
	const conversations = async () => (await w.harness.commit((tx) => tx.scanConversations({}, 100), context)).items.map((conversation) => Number(conversation.id));
	assert.deepEqual(await conversations(), [Number(w.root.id)], "nothing was created");
	const rootLedger = await w.doc();
	assert.equal(rootLedger.runs, 2);
	const { next } = await w.rewind(w.root, userEntry(await w.entries(), "beta: name the largest."));
	assert.equal((await w.entries(next)).at(-1)!.kind, "liveledger.packet");
	assert.equal(ledgerFacts(await w.doc(next)), ledgerFacts(rootLedger));
});

test("ruling 3: a kill after the commit that creates a rewind's fork leaves a whole fork (its ledger and its account) that nothing follows", { timeout: 60_000 }, async () => {
	const root = await killed("rewind", "after-fork");
	const w = await world({ root });
	const conversations = (await w.harness.commit((tx) => tx.scanConversations({}, 100), context)).items;
	assert.equal(conversations.length, 2, "the root and the fork");
	const fork = (await w.harness.conversation(conversations[1]!.id as ConversationId, context))!;
	// The fork is whole: the calling conversation's ledger and the rewind account, in the commit that made it.
	assert.equal(ledgerFacts(await w.doc(fork)), ledgerFacts(await w.doc()));
	const packet = (await w.entries(fork)).at(-1)!;
	assert.equal(packet.kind, "liveledger.packet");
	assert.ok(textOf(packet).split("\n").some((line) => line.endsWith("] Ryan: beta: name the largest.")));
	// No answer left the process, so the client never moved its thread: it goes on in the root, which runs and folds as before.
	await w.say("gamma: name the smallest.", w.root, OPERATOR);
	assert.equal((await w.doc()).runs, 3);
	assert.equal(fileOf(w).conversationId, Number(w.root.id), "the file is the root's: it holds the newest message");
	// The client's rewind, sent again, makes a second whole fork; the first stays as it is.
	const again = await w.rewind(w.root, userEntry(await w.entries(), "gamma: name the smallest."));
	assert.notEqual(Number(again.next.id), Number(fork.id));
	assert.equal((await w.entries(again.next)).at(-1)!.kind, "liveledger.packet");
});

// ─── Round 7 (the second outside check): pacing, what a pass reads, a rewind that never fails, a slow broker ────────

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

test("round 7, change 2: a rewind reads no entry for its account when every run above the rewind point is folded, and otherwise only the entries no fold has read", async () => {
	const messages = ["alpha: list the files.", "beta: name the largest.", "gamma: name the smallest."];
	// The same rewind without Live Ledger: what rewind.ts itself reads (the cut message, the entry before it, the fork's head).
	const plainScans = countingScans();
	const plain = await world({ dir: join(tmpdir(), "no-such-live-ledger-module"), storage: plainScans.storage });
	for (const text of messages) await plain.say(text);
	const plainBefore = userEntry(await plain.entries(), messages[2]!);
	plainScans.reset();
	await plain.rewind(plain.root, plainBefore);
	const baseline = plainScans.entriesRead();
	assert.ok(baseline > 0 && baseline < 6, `rewind.ts read ${baseline} entries`);
	// With it, every run folded: the account lists the rewound run from the ledger, and no entry is read for it.
	const scans = countingScans();
	const w = await world({ storage: scans.storage });
	for (const text of messages) await w.say(text, w.root, OPERATOR);
	const before = userEntry(await w.entries(), messages[2]!);
	scans.reset();
	const withIt = await w.rewind(w.root, before);
	// The rewind itself reads what it reads without Live Ledger. After its commit the page file's rule reads one entry:
	// the fork's own newest entry, which is the account just written.
	assert.equal(scans.entriesRead(), baseline + 1);
	assert.ok(textOf((await w.entries(withIt.next)).at(-1)).includes(`[entry ${before}] Ryan: gamma: name the smallest.`));
	// A message no fold has read is read for the account, and only it: one aborted run of two entries (its message and
	// the entry that records who sent it).
	await sayAndAbort(w, "delta: a message no fold has read.");
	const unreadBefore = userEntry(await w.entries(), "delta: a message no fold has read.");
	const unreadCount = (await w.entries()).filter((entry) => Number(entry.id) >= unreadBefore).length;
	assert.equal(unreadCount, 2);
	scans.reset();
	const again = await w.rewind(w.root, unreadBefore);
	assert.equal(scans.entriesRead(), baseline + 1 + unreadCount, "and the two entries no fold has read");
	assert.ok(textOf((await w.entries(again.next)).at(-1)).includes(`[entry ${unreadBefore}] Ryan: delta: a message no fold has read.`));
});

test("round 7, change 2: when Live Ledger cannot read the store, the rewind still happens, answered as without the add-on, with one logged line", async () => {
	const w = await world();
	for (const text of ["alpha: list the files.", "beta: name the largest."]) await w.say(text, w.root, OPERATOR);
	await sayAndAbort(w, "gamma: a message no fold has read.");
	const before = userEntry(await w.entries(), "beta: name the largest.");
	// The answer of this rewind without the add-on, in this same store.
	const without = (await rewindAt(w.harness, w.root, String(before), context)).rewound;
	const sameAnswer = (rewound: typeof without) => {
		assert.deepEqual({ parent: rewound.parent, head: rewound.head }, { parent: without.parent, head: without.head });
		assert.ok(rewound.conversationId > without.conversationId, "a new conversation of its own");
	};
	// A conversation whose reads fail for Live Ledger; rewind.ts's own reads of it do not.
	const failing = (conversation: Conversation, ...reads: string[]): Conversation =>
		new Proxy(conversation, {
			get(target, property) {
				if (reads.includes(String(property))) return () => Promise.reject(new Error("the store cannot be read"));
				const value = Reflect.get(target, property) as unknown;
				return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
			},
		});
	const withLiveLedger = async (extend: Parameters<typeof rewindAt>[4]) => {
		const logged = w.logs.length;
		const failures: string[] = [];
		const { rewound } = await rewindAt(w.harness, w.root, String(before), context, extend, (error) => failures.push(String(error)));
		const fork = (await w.harness.conversation(rewound.conversationId as ConversationId, context))!;
		return { rewound, fork, lines: [...w.logs.slice(logged), ...failures], account: (await w.entries(fork)).find((entry) => entry.kind === "liveledger.packet") };
	};

	// 1. The entries cannot be read: no account can be made; the fork still carries the calling conversation's ledger.
	const unread = await withLiveLedger((harness, from, at, callContext) => w.ledger.rewindInit!(harness, failing(from, "entries", "agent"), at, callContext));
	sameAnswer(unread.rewound);
	assert.equal(unread.account, undefined);
	assert.deepEqual(unread.lines, ["live ledger: the rewind goes on without an account: the store cannot be read"]);
	assert.equal((await w.doc(unread.fork)).runs, 2);
	assert.equal((await w.say("delta: carry on.", unread.fork, OPERATOR)).status, "done");

	// 2. The ledger cannot be read: Live Ledger adds nothing, and the rewind is the one made without it.
	const noLedger = await withLiveLedger((harness, from, at, callContext) =>
		w.ledger.rewindInit!(new Proxy(harness, { get: (target, property) => (property === "snapshot" ? () => Promise.reject(new Error("the ledger cannot be read")) : Reflect.get(target, property)) }), from, at, callContext),
	);
	sameAnswer(noLedger.rewound);
	assert.equal(noLedger.account, undefined);
	assert.deepEqual(noLedger.lines, ["live ledger: the rewind goes on without an account: the ledger cannot be read"]);

	// 3. Its part throws before the commit, or makes the creating commit fail: the fork is created without it.
	const thrown = await withLiveLedger(() => Promise.reject(new Error("thrown before the commit")));
	sameAnswer(thrown.rewound);
	assert.deepEqual(thrown.lines, ["Error: thrown before the commit"]);
	const inCommit = await withLiveLedger(async () => async () => {
		throw new Error("thrown inside the commit");
	});
	sameAnswer(inCommit.rewound);
	assert.deepEqual(inCommit.lines, ["Error: thrown inside the commit"]);
	assert.equal((await w.say("epsilon: and on.", inCommit.fork, OPERATOR)).status, "done");

	// With nothing failing the answer differs from the plain one only by the account: the head is the account's entry.
	const whole = await withLiveLedger(w.ledger.rewindInit);
	assert.deepEqual(whole.rewound.parent, without.parent);
	assert.equal(whole.rewound.head, Number(whole.account!.id));
	assert.ok(textOf(whole.account).includes("gamma: a message no fold has read."));
	assert.deepEqual(whole.lines, []);
});

// A cut with a broker that is slow and still answers. The requests go through the module's own post (fetch with a
// timeout a try) to a real endpoint; only the timeout is scaled, 400 ms for the module's 30,000, so "just under the
// timeout" is 300 ms. The tries, the 1 and 2 second waits between them and the six at once are the module's own.
async function slowBroker() {
	const tries = new Map<string, number>();
	const broker = {
		/** Milliseconds before each answer. */
		delay: 300,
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
			const request = JSON.parse(raw) as { state: unknown; questions: Record<string, { type: string }> };
			// A try of the same request carries a new request id; its state and questions are the same.
			const key = JSON.stringify([request.state, request.questions]);
			const n = (tries.get(key) ?? 0) + 1;
			tries.set(key, n);
			if (n === 1) broker.received++;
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

/** One cut whose reading list is `shapes` shape statements (40 a request), asked of `broker` through the module's post. */
async function slowCut(shapes: number, broker: Awaited<ReturnType<typeof slowBroker>>): Promise<{ took: number; account: string }> {
	const dir = mkdtempSync(join(tmpdir(), "live-ledger-shapes-"));
	for (let n = 0; n < shapes; n++) writeFileSync(join(dir, `SHAPE-2026-01-01-ryan-rule-${String(n).padStart(3, "0")}.yaml`), `status: shape statement\nstatement: |\n  Rule ${n}: keep the exact words.\n`);
	try {
		const w = await world({ settings: { keepRecentTokens: 400, shapes: dir } });
		await w.say("First, list the files in the store folder.", w.root, OPERATOR);
		await w.say("Then tell me which is the largest.", w.root, OPERATOR);
		// From here on: the module's own post, with the scaled timeout, to the slow broker.
		const { fetchPost } = (await import(pathToFileURL(join(MODULE, "dist/Commands.js")).href)) as { fetchPost: (broker: string | null, timeoutMs?: number) => typeof w.jev.post };
		w.jev.post = fetchPost(broker.url, 400);
		const started = Date.now();
		await w.compact();
		return { took: Date.now() - started, account: textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction")) };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
const READ_SHAPE = /\nREAD [^\n]*SHAPE-2026-01-01-ryan-rule-\d+\.yaml \| shape statement, JEV scored 1\.0 of 4 for this work \|/;

test("round 7, change 3: a broker that answers each request just under the timeout: the six requests of a cut's reading list are asked at once and the cut waits one answer", { timeout: 60_000 }, async () => {
	const broker = await slowBroker();
	try {
		// 240 shape statements are six requests of 40: as many as the reading list makes from the corpora on this Mac today.
		const cut = await slowCut(240, broker);
		assert.equal(broker.received, 6);
		assert.equal(broker.heldAtFirstAnswer, 6, "all six were with the broker before its first answer");
		assert.ok(cut.took >= 300 && cut.took < 600, `the cut took ${cut.took} ms: one answer's time`);
		assert.match(cut.account, READ_SHAPE);
	} finally {
		broker.close();
	}
});

test("round 7, change 3: the longest a cut can wait for one request: two tries time out and the third is answered just under the timeout", { timeout: 60_000 }, async () => {
	const broker = await slowBroker();
	broker.unanswered = 2;
	try {
		const cut = await slowCut(240, broker);
		// 400 + 1,000 + 400 + 2,000 + 300 ms: with the module's 30-second timeout that is 30 + 1 + 30 + 2 + 30 = 93 seconds.
		assert.ok(cut.took >= 4100 && cut.took < 4700, `the cut took ${cut.took} ms: one request's tries`);
		assert.match(cut.account, READ_SHAPE);
	} finally {
		broker.close();
	}
});

test("round 7, change 3: a seventh request waits for a second round, because the page sends six at once: the cut then waits two answers", { timeout: 60_000 }, async () => {
	const broker = await slowBroker();
	try {
		// 241 shape statements are seven requests.
		const cut = await slowCut(241, broker);
		assert.equal(broker.received, 7);
		assert.equal(broker.heldAtFirstAnswer, 6);
		assert.ok(cut.took >= 600 && cut.took < 900, `the cut took ${cut.took} ms: two answers' time`);
		assert.match(cut.account, READ_SHAPE);
	} finally {
		broker.close();
	}
});

// ─── Round 8 (the lead's ruling of Nov 21, 2026): history from before Live Ledger first loaded is never sent to JEV ──

/** The heading over the messages typed before the ledger began, for these lines. */
const BEFORE = (began: number, lines: string[]) =>
	`BEFORE THE LEDGER BEGAN — entries up to ${began}; ${lines.length} message${lines.length === 1 ? "" : "s"}, ${lines.join("\n").length} characters, typed before the ledger began on this thread and not read by JEV; messages whole; search_history finds each by its entry number`;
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
	assert.ok(account.includes("your first answer of this session [entry "));
});

test("round 8: a cut carries the messages typed before the ledger began, whole, under their own heading, and asks JEV nothing about them", async () => {
	// A shape corpus on this host, so a reading list would be asked for if there were anything to score it against.
	const shapes = mkdtempSync(join(tmpdir(), "live-ledger-shapes-"));
	writeFileSync(join(shapes, "SHAPE-2026-01-01-ryan-rule-000.yaml"), "status: shape statement\nstatement: |\n  Keep the exact words.\n");
	try {
		const { w, newest } = await loadedLater({ settings: { keepRecentTokens: 400, shapes } });
		const entries = await w.entries();
		// A cut before any run has ended since: the ledger holds nothing yet.
		await w.compact();
		const account = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction"));
		assert.ok(account.includes(MARK), account);
		const lines = account.split("\n");
		const earlierLines = EARLIER.map((text) => `[entry ${userEntry(entries, text)}] sender not recorded: ${text}`);
		const at = lines.indexOf(BEFORE(newest, earlierLines));
		assert.ok(at > 0, account);
		assert.deepEqual(lines.slice(at + 1, at + 4), earlierLines);
		assert.ok(!account.includes("I · NOT YET READ BY JEV"), "they are not waiting to be read");
		// No answer from before the ledger began was sent as the work to score a reading list against.
		assert.equal(w.jev.seen.length, 0);
		assert.ok(account.includes("no open work to score against"));
		assert.equal(w.summaries(), 0);
		// After a run, the next cut carries them again, with the new run's ask from the ledger.
		await w.say("delta: count the lines.", w.root, OPERATOR);
		const asked = w.jev.seen.length;
		await w.compact();
		const second = textOf((await w.entries()).findLast((entry) => entry.kind === "pi.compaction"));
		assert.ok(second.includes(BEFORE(newest, earlierLines)) && second.includes(earlierLines[0]!));
		assert.ok(second.includes("Ryan: delta: count the lines."));
		assert.ok(second.includes("your first answer after the ledger began [entry "));
		assert.ok(w.jev.seen.length > asked && !mentionsEarlier(w, asked), "the reading list's requests carry nothing from before the ledger began");
		// The next run's fold compares the agent's answer with that account (rule 14): the account goes to JEV without
		// the messages typed before the ledger began.
		const beforeAnswer = w.jev.seen.length;
		await w.say("epsilon: and what jumps out at you?", w.root, OPERATOR);
		const compared = w.jev.seen.slice(beforeAnswer).filter((request) => request.state.includes("LIVE LEDGER ACCOUNT v1"));
		assert.ok(compared.length > 0, "the answer was compared with the account");
		assert.ok(compared.every((request) => !request.state.includes("BEFORE THE LEDGER BEGAN") && request.state.includes("delta: count the lines.")));
		assert.ok(!mentionsEarlier(w, beforeAnswer));
	} finally {
		rmSync(shapes, { recursive: true, force: true });
	}
});

test("round 8: a rewind's account carries the messages typed before the ledger began; ledger_view says where the ledger began and lists none of them", async () => {
	const { w, newest } = await loadedLater();
	await w.say("delta: count the lines.", w.root, OPERATOR);
	const entries = await w.entries();
	const earlierLines = EARLIER.map((text) => `[entry ${userEntry(entries, text)}] sender not recorded: ${text}`);
	// ledger_view, called by the agent in the middle of work: one line, none of those messages.
	w.script.push(
		() => fauxAssistantMessage(fauxToolCall("ledger_view", {}), { stopReason: "toolUse" }),
		() => fauxAssistantMessage(LONG),
	);
	await w.say("epsilon: show me the ledger.", w.root, OPERATOR);
	const view = textOf((await w.entries()).find((entry) => entry.kind === "pi.tool" && textOf(entry).startsWith("LIVE LEDGER · as of entry")) ?? (await w.entries()).findLast((entry) => textOf(entry).includes("LIVE LEDGER · as of entry")));
	assert.ok(view.includes(`BEFORE THE LEDGER BEGAN — what was typed at or before entry ${newest} was typed before the ledger began on this thread and not read by JEV; it is not listed here: the account at a cut carries those messages whole, and search_history finds each by its entry number`), view);
	for (const text of EARLIER) assert.ok(!view.includes(text), view);
	// A rewind to before "delta": the account lists what was rewound, and the earlier messages whole.
	const before = userEntry(await w.entries(), "delta: count the lines.");
	const { next } = await w.rewind(w.root, before);
	const packet = textOf((await w.entries(next)).at(-1)).split("\n");
	assert.equal(packet[1], `You were rewound to entry ${newest}.`);
	const at = packet.indexOf(BEFORE(newest, earlierLines));
	assert.ok(at > 0, packet.join("\n"));
	assert.deepEqual(packet.slice(at + 1, at + 4), earlierLines);
	assert.ok(packet.includes(`[entry ${before}] Ryan: delta: count the lines.`));
	assert.equal((await w.doc(next)).began, newest);
	// A rewind to a point before the ledger began: the messages above that point are still carried, and nothing of them is asked.
	const asked = w.jev.seen.length;
	const early = await w.rewind(w.root, userEntry(await w.entries(), EARLIER[1]!));
	const earlyPacket = textOf((await w.entries(early.next)).at(-1));
	for (const line of earlierLines) assert.ok(earlyPacket.includes(line), earlyPacket);
	assert.equal(w.jev.seen.length, asked, "a rewind asks JEV nothing");
	assert.equal((await w.say("eta: carry on from here.", early.next, OPERATOR)).status, "done");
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
