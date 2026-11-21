// Live Ledger's native add-on (live-ledger.ts) on a real Durable store with a faux model and a fake JEV broker: build
// steps 4 and 6 of the Live Ledger specification of Nov 11, 2026, section 16, with the later amendments (case (b)
// widened) and the lead's rulings of Nov 20, 2026. The logic module is loaded from the pinned copy, else the shipped
// one, else its Tier 1 folder on this Mac, built to dist/.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import {
	type Conversation,
	type ConversationId,
	createRegistry,
	defineExtension,
	defineTool,
	type EntryRecord,
	Harness,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Binding } from "../src/binding.ts";
import { type LiveLedger, loadLiveLedger } from "../src/live-ledger.ts";
import { admit, textSha256 } from "../src/program.ts";
import { rewindAt } from "../src/rewind.ts";
import { compactionSettings, cutLine, harnessSettings } from "../src/setup.ts";
import { builtLiveLedgerModule } from "./fixtures/live-ledger-module.ts";

const context = BACKGROUND_CONTEXT;
const MARK = "LIVE LEDGER ACCOUNT v1 ·";
const MODULE = builtLiveLedgerModule();

const roots: string[] = [];
const opened: Harness[] = [];
after(async () => {
	for (const harness of opened) await harness.close(context).catch(() => undefined);
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Ledger = {
	processedThrough: number;
	runs: number;
	pending: { run: number; reason: string }[];
	unplacedSenders: unknown[];
	items: { id: string; by: string; kind: string; words: string; entry: number; state: string }[];
	note?: { words: string };
	boundaries: { entry: number; reason: string; byLiveLedger: boolean; answer: { entry: number; ownWords: number | null; asked: boolean } | null; answer2: { entry: number } | null; secondAsk: string; note: unknown }[];
	jev: { calls: number };
};

/** A JEV broker that answers every question from its id: every typed line is an ask, an answer is the agent's own words. */
function fakeJev(score: (question: string) => number = (q) => (q === "one_task" || q === "own_words" ? 0.9 : 0.1)) {
	const seen: { state: string; questions: string[] }[] = [];
	const jev = {
		seen,
		/** Awaited before a request is answered; `n` is the request's number, from 1. */
		before: undefined as ((n: number) => Promise<void> | void) | undefined,
		score,
		post: async (_url: string, body: string) => {
			const request = JSON.parse(body) as { state: unknown; questions: Record<string, { type: string }> };
			seen.push({ state: JSON.stringify(request.state), questions: Object.keys(request.questions) });
			await jev.before?.(seen.length);
			const answers = Object.fromEntries(
				Object.entries(request.questions).map(([id, question]) => {
					const p = jev.score(id.replace(/_\d+$/, ""));
					return [id, question.type === "score" ? { type: "score", score: 1, confidence: 1 } : { type: "noul", noul: p }];
				}),
			);
			return { status: 200, text: JSON.stringify({ status: "OK", result: { answers, usage: { input_tokens: 10, output_tokens: 1 }, model: "fake" }, meta: {} }) };
		},
	};
	return jev;
}

const LONG = `What I notice is this. ${"I keep the reasons beside the request. ".repeat(14)}`;
assert.ok(LONG.length >= 400);

/** One store, one faux model with a 3,000-token window unless `contextWindow` names another, the add-on loaded from `dir`. */
async function world(options: { dir?: string; settings?: Record<string, unknown>; jev?: ReturnType<typeof fakeJev>; realBroker?: boolean; contextWindow?: number } = {}) {
	const tmp = mkdtempSync(join(tmpdir(), "live-ledger-test-"));
	roots.push(tmp);
	const storeDir = join(tmp, "store");
	mkdirSync(storeDir);
	const settingsFile = join(tmp, "live-ledger.json");
	// No corpus on this host: the reading list asks JEV nothing. The note is asked for only at the cut line itself.
	const none = join(tmp, "none");
	writeFileSync(settingsFile, JSON.stringify({ noteWindowTokens: 0, shapes: none, corrections: none, lenses: none, designDocument: join(none, "d.md"), ...options.settings }));
	const logs: string[] = [];
	const jev = options.jev ?? fakeJev();
	// Without `post` the add-on sends through the module's own fetch to the broker its settings name (the real one by default).
	const ledger: LiveLedger = await loadLiveLedger({ storeDir, cwd: tmp, dir: options.dir ?? MODULE, settingsFile, ...(options.realBroker ? {} : { post: jev.post }), log: (line) => logs.push(line) });

	const requests: Message[][] = [];
	let summaries = 0;
	const script: ((transcript: TranscriptContext) => AssistantMessage | Promise<AssistantMessage>)[] = [];
	const respond = async (transcript: TranscriptContext): Promise<AssistantMessage> => {
		const first = transcript.messages[0];
		if (first?.role === "system" && typeof first.content === "string" && first.content.includes("summarization")) {
			summaries++;
			return fauxAssistantMessage("## Goal\nA summary the model wrote.");
		}
		requests.push([...transcript.messages]);
		const next = script.shift();
		return next === undefined ? fauxAssistantMessage(LONG) : await next(transcript);
	};
	const faux = fauxProvider({ models: [{ id: "tiny", contextWindow: options.contextWindow ?? 3000, maxTokens: 1000 }] });
	faux.setResponses(Array.from({ length: 300 }, () => respond));
	const models = createModels();
	models.setProvider(faux.provider);
	const extras = defineExtension({
		name: "test-tools",
		tools: [
			defineTool({
				name: "subagent",
				description: "Run one task in a child conversation this call owns.",
				parameters: { type: "object", properties: { task: { type: "string" } } } as never,
				replay: "safe",
				execute: async (args: unknown, api, callContext) => {
					const child = await api.commit(async (tx) => {
						const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
						return (existing ?? (await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } }))).id;
					}, callContext);
					const handle = (await api.conversation(child, callContext))!;
					const settled = await (await handle.submit({ type: "input", content: (args as { task: string }).task, requestId: `sub:${api.taskId}` }, callContext)).wait(callContext);
					return { output: [{ type: "text", text: `child ${Number(child)} ${settled.status}` }] };
				},
			}),
		],
	});
	const base = {
		tmp,
		storeDir,
		logs,
		jev,
		ledger,
		requests,
		script,
		summaries: () => summaries,
		harness: undefined as unknown as Harness,
		root: undefined as unknown as Conversation,
	};
	const open = async (): Promise<void> => {
		const registry = createRegistry();
		registry.install(extras);
		registry.install(ledger.extension);
		const settings = harnessSettings(SettingsManager.inMemory({}), ledger.cut === undefined ? undefined : { ...ledger.cut, models: () => models.getModels() });
		base.harness = await Harness.open(await openNodeSqliteStorage(join(storeDir, "store.sqlite")), { models, registry, settings }, context);
		opened.push(base.harness);
		base.root = await base.harness.root(context, {
			agent: { model: { provider: "faux", modelId: "tiny" }, cwd: tmp },
			init: async (tx) => {
				(await tx.doc(Binding)).agentId = "test-agent";
			},
		});
	};
	/** One message, its answer, and the run's fold. */
	const say = async (text: string, conversation: Conversation = base.root, sender?: Parameters<typeof admit>[2]) => {
		const id = await admit(conversation, { type: "input", content: text }, sender, context);
		const settled = await (await base.harness.submission(id, context))!.wait(context);
		await conversation.waitForIdle(context);
		return settled;
	};
	const doc = async (conversation: Conversation = base.root): Promise<Ledger> => (await base.harness.snapshot(ledger.doc!, conversation.id, context)) as unknown as Ledger;
	const entries = async (conversation: Conversation = base.root): Promise<EntryRecord[]> => [...(await conversation.entries({ order: "ascending" }, 1000, undefined, context)).items];
	const compact = async (instructions?: string, conversation: Conversation = base.root): Promise<void> => {
		await base.harness.waitForTask(await conversation.compact(instructions, context), context);
		await conversation.waitForIdle(context);
	};
	const w = Object.assign(base, { open, say, doc, entries, compact });
	await w.open();
	return w;
}

const textOf = (entry: EntryRecord | undefined): string =>
	(entry?.model ?? []).map((message) => {
		const content = (message as { content?: unknown }).content;
		return typeof content === "string" ? content : Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("") : "";
	}).join("\n");
const lastText = (messages: Message[]): string => {
	const content = (messages.at(-1) as { content?: unknown } | undefined)?.content;
	return typeof content === "string" ? content : Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("") : "";
};
const OPERATOR = { by: "user", source: "native", threadId: null, scheduledTaskId: null, messageId: "m-1" } as const;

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
	const file = JSON.parse(readFileSync(join(w.storeDir, "live-ledger.json"), "utf8")) as { schema: string; agentId: string; storeDir: string; conversationId: number; processedThrough: number; counts: { open: number }; lastAccount: unknown };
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
	await w.root.waitForIdle(context);
	for (const state of answered) assert.equal(w.jev.seen.filter((request) => request.state === state).length, 1, "an answered request is read from the fold task's memo");
	assert.ok(w.jev.seen.length > 3, "the reopened task went on asking what was not answered");
	const ledger = await w.doc();
	assert.equal(ledger.runs, 1);
	assert.deepEqual(ledger.pending, []);
	assert.equal(ledger.items.length, 1);
});

test("(b, widened) the fold task of a folded run, started again after a reopen, sends no request and leaves the document unchanged", async () => {
	const w = await world();
	await w.say("Name the newest entry.");
	const entries = await w.entries();
	const user = entries.find((entry) => entry.kind === "pi.user")!;
	const answer = entries.findLast((entry) => entry.kind === "pi.assistant")!;
	const before = JSON.stringify(await w.doc());
	await w.harness.close(context);
	await w.open();
	const asked = w.jev.seen.length;
	const taskId = await w.root.commit((tx) => tx.createTask(w.ledger.foldTask!, { first: Number(user.id), answer: Number(answer.id), last: Number(entries.at(-1)!.id) }, { ownership: { kind: "conversation" } }), context);
	const settled = await w.harness.waitForTask(taskId, context);
	assert.equal(settled.state.outcome.status, "completed");
	assert.equal(w.jev.seen.length, asked, "no request");
	assert.equal(JSON.stringify(await w.doc()), before, "the document is byte for byte the same");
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
	const file = JSON.parse(readFileSync(join(w.storeDir, "live-ledger.json"), "utf8")) as { lastAccount: string };
	assert.equal(file.lastAccount, account, "the file beside the store carries the account as the agent received it");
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
	assert.deepEqual((await w.doc()).items.map((item) => [item.by, item.words]), [["operator", typed]]);
	const record = (await w.entries()).find((entry) => entry.kind === "throughline.sender")!.data as { textSha256: string };
	assert.equal(record.textSha256, textSha256(typed));
	assert.equal(record.textSha256, textSha256([{ type: "text", text: typed }]));
});

test("first use on a thread with a history: one fold catches up until rule 16's limit and the next run end goes on", async () => {
	const w = await world({ contextWindow: 10_000_000 });
	// Ten earlier runs, each a typed line of 200,000 characters and a short answer, stored before Live Ledger ran here.
	const line = (n: number) => `Run ${n}: ${"keep this exact wording in the notes ".repeat(5400)}`.slice(0, 200_000);
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const lastOfRun: number[] = [];
	for (let n = 1; n <= 10; n++) {
		lastOfRun.push(
			await w.harness.commit(async (tx) => {
				await tx.appendEntry(w.root.id, { kind: "pi.user", model: [{ role: "user", content: line(n), timestamp: n } as never] });
				const told = await tx.appendEntry(w.root.id, { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: `Noted run ${n}.` }], stopReason: "stop", timestamp: n, api: "faux", provider: "faux", model: "tiny", usage } as never] });
				return Number(told.id);
			}, context),
		);
	}
	const settled = await w.say("Now carry on.");
	assert.equal(settled.status, "done", `${JSON.stringify(settled)}\n${w.logs.join("\n")}`);
	// 1,440,000 characters of typed-line and answer-line requests: seven runs stay under it, the eighth passes it and is
	// finished, and the fold stops there.
	const first = await w.doc();
	assert.deepEqual([first.runs, first.processedThrough], [8, lastOfRun[7]]);
	assert.deepEqual(first.pending, []);
	await w.say("And once more.");
	const second = await w.doc();
	assert.equal(second.runs, 12, "the two remaining earlier runs and the two new ones");
	assert.equal(second.processedThrough, Number((await w.entries()).at(-1)!.id));
	assert.equal(second.items.filter((item) => item.kind === "ask").length, 12);
});

test("(h) with the module folder absent the add-on is empty, one line is logged, and compaction is what it is today", async () => {
	const w = await world({ dir: join(tmpdir(), "no-such-live-ledger-module") });
	assert.match(w.ledger.missing ?? "", /^live ledger unavailable: no installed copy at /);
	assert.deepEqual(w.logs, [w.ledger.missing]);
	assert.equal(w.ledger.extension.name, "live-ledger");
	assert.deepEqual([w.ledger.extension.tools, w.ledger.extension.hooks, w.ledger.extension.tasks], [undefined, undefined, undefined]);
	assert.equal(w.ledger.cut, undefined);
	assert.equal(w.ledger.afterRewind, undefined);
	assert.deepEqual(w.ledger.readOnlyTools, []);
	const settings = SettingsManager.inMemory({});
	assert.deepEqual(harnessSettings(settings, w.ledger.cut).compaction, compactionSettings(settings));
	// The agent runs as it does today: an answer, no document, no file.
	assert.equal((await w.say("hello")).status, "done");
	assert.ok(!existsSync(join(w.storeDir, "live-ledger.json")));
});

test("the settings file: enabled false is the whole off switch; a wrong value takes its default with one line", async () => {
	const off = await world({ settings: { enabled: false } });
	assert.equal(off.ledger.missing, "live ledger is switched off in its settings file");
	assert.equal(off.ledger.cut, undefined);
	assert.equal(off.ledger.extension.hooks, undefined);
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
	const childLedger = await w.doc(child);
	assert.deepEqual(childLedger.items.map((item) => item.words), ["Check the child store."]);
	const file = JSON.parse(readFileSync(join(w.storeDir, "live-ledger.json"), "utf8")) as { conversationId: number; open: { words: string }[] };
	assert.equal(file.conversationId, Number(w.root.id));
	assert.deepEqual(file.open.map((item) => item.words), ["Ask a sub-agent to check the child store."]);
});

// ─── Build step 6: the rewind ───────────────────────────────────────────────

async function rewindTo(w: Awaited<ReturnType<typeof world>>, from: Conversation, before: number) {
	const { rewound, forkedAt } = await rewindAt(w.harness, from, String(before), context);
	const next = (await w.harness.conversation(rewound.conversationId as ConversationId, context))!;
	await w.ledger.afterRewind!(w.harness, from, next, forkedAt, context);
	return { next, forkedAt, rewound };
}
const userEntry = (entries: EntryRecord[], text: string) => Number(entries.find((entry) => entry.kind === "pi.user" && textOf(entry) === text)!.id);

test("step 6: after two runs, a rewind to before the second run carries the ledger and lists the second run's ask", async () => {
	const w = await world();
	await w.say("First, list the files in the store folder.", w.root, OPERATOR);
	await w.say("Then tell me which is the largest.", w.root, OPERATOR);
	const before = await w.doc();
	const rootEntries = await w.entries();
	const second = userEntry(rootEntries, "Then tell me which is the largest.");
	const { next, forkedAt } = await rewindTo(w, w.root, second);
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
	// The fork answer's head is the packet: an idle write is placed in the commit that admits it.
	assert.equal(Number((await next.entries({ order: "descending" }, 1, undefined, context)).items[0]!.id), Number(newest.id));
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
	const file = JSON.parse(readFileSync(join(w.storeDir, "live-ledger.json"), "utf8")) as { conversationId: number };
	assert.equal(file.conversationId, Number(next.id), "the thread's file follows the conversation that runs");
});

test("step 6: a rewind from a fork to an entry the root owns carries the fork's ledger, not the root's", async () => {
	const w = await world();
	await w.say("alpha: list the files.", w.root, OPERATOR);
	await w.say("beta: name the largest.", w.root, OPERATOR);
	await w.say("gamma: name the smallest.", w.root, OPERATOR);
	const rootEntries = await w.entries();
	const { next: f1 } = await rewindTo(w, w.root, userEntry(rootEntries, "gamma: name the smallest."));
	await w.say("delta: count the lines.", f1, OPERATOR);
	const inFork = await w.doc(f1);
	assert.equal(inFork.runs, 4);
	// From the fork to before beta: the entry before it is the root's, so Pi Durable forks the root, whose own document
	// stopped at gamma and never heard delta.
	const { next: f2, rewound, forkedAt } = await rewindTo(w, f1, userEntry(rootEntries, "beta: name the largest."));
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
	const { next, forkedAt } = await rewindTo(w, w.root, userEntry(await w.entries(), "alpha: list the files."));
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
