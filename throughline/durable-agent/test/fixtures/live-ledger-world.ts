// One store with Live Ledger's add-on, a faux model and a fake JEV broker, for test/live-ledger.test.ts and for
// test/fixtures/live-ledger-kill-program.ts, the child process the kill tests start on the same store folder.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import {
	type Conversation,
	type ConversationId,
	createRegistry,
	defineExtension,
	defineTool,
	type EntryRecord,
	type Extension,
	Harness,
	type Report,
	type Storage,
	type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Binding } from "../../src/binding.ts";
import { type LiveLedger, loadLiveLedger } from "../../src/live-ledger.ts";
import { admit } from "../../src/program.ts";
import { rewind as rewindTo } from "../../src/rewind.ts";
import { harnessSettings } from "../../src/setup.ts";
import { builtLiveLedgerModule } from "./live-ledger-module.ts";
import { standInReader } from "./stand-in-reader.ts";

export const context = BACKGROUND_CONTEXT;
export const MARK = "LIVE LEDGER ACCOUNT v1 ·";
export const MODULE = builtLiveLedgerModule();
// A human typed this in ThroughLine. A user-account message from a program (source: native) is not Ryan.
export const OPERATOR = { by: "user", source: "web", threadId: null, scheduledTaskId: null, messageId: "m-1" } as const;
export const LONG = `What I notice is this. ${"I keep the reasons beside the request. ".repeat(14)}`;

const roots: string[] = [];
const opened: Harness[] = [];
/** Closes every harness a world opened and removes every folder a world made. */
export async function cleanup(): Promise<void> {
	for (const harness of opened) await harness.close(context).catch(() => undefined);
	for (const root of roots) rmSync(root, { recursive: true, force: true });
}

export type Ledger = {
	/** The newest entry that existed when Live Ledger first loaded on the store; 0 when it had none. */
	began?: number;
	processedThrough: number;
	runs: number;
	pending: { run: number; from: number; to: number; reason: string }[];
	unplacedSenders: unknown[];
	items: { id: string; by: string; kind: string; words: string; entry: number; state: string }[];
	note?: { words: string };
	boundaries: { entry: number; reason: string; byLiveLedger: boolean; answer: { entry: number; ownWords: number | null; asked: boolean } | null; answer2: { entry: number } | null; secondAsk: string; note: unknown }[];
	jev: { calls: number; questions: number; failures: number; inputTokens: number };
};

/** A JEV broker that answers every question from its id: every typed line is an ask, an answer is the agent's own words. */
export function fakeJev(score: (question: string) => number = (q) => (q === "one_task" || q === "own_words" ? 0.9 : 0.1)) {
	const seen: { state: string; questions: string[] }[] = [];
	const jev = {
		seen,
		/** Awaited before a request is answered; `n` is the request's number, from 1. */
		before: undefined as ((n: number) => Promise<void> | void) | undefined,
		/** Called when a request's answer is ready, before it is returned; `n` is the request's number, from 1. */
		answered: undefined as ((n: number) => void) | undefined,
		/** While true the broker refuses every request at once, with a refusal the module does not retry. */
		refusing: false,
		/** Milliseconds each answer takes: a broker that is slow and still answers. */
		delay: 0,
		/** While true every request fails as a timeout does, which the module tries three times. */
		timingOut: false,
		score,
		post: async (_url: string, body: string) => {
			const request = JSON.parse(body) as { state: unknown; questions: Record<string, { type: string }> };
			const n = seen.push({ state: JSON.stringify(request.state), questions: Object.keys(request.questions) });
			await jev.before?.(n);
			if (jev.delay > 0) await new Promise((resolve) => setTimeout(resolve, jev.delay));
			if (jev.timingOut) throw new Error("The operation was aborted due to timeout");
			if (jev.refusing) return { status: 200, text: JSON.stringify({ status: "REFUSED", state: "down", reason: "the test broker refuses" }) };
			const answers = Object.fromEntries(
				Object.entries(request.questions).map(([id, question]) => {
					const p = jev.score(id.replace(/_\d+$/, ""));
					return [id, question.type === "score" ? { type: "score", score: 1, confidence: 1 } : { type: "noul", noul: p }];
				}),
			);
			jev.answered?.(n);
			return { status: 200, text: JSON.stringify({ status: "OK", result: { answers, usage: { input_tokens: 10, output_tokens: 1 }, model: "fake" }, meta: {} }) };
		},
	};
	return jev;
}

/** A storage wrapper that counts the entries every scan returns: what the program read from the store's entries. */
export function countingScans() {
	let read = 0;
	return {
		entriesRead: () => read,
		reset: () => {
			read = 0;
		},
		storage: (storage: Storage): Storage =>
			new Proxy(storage, {
				get(target, property) {
					if (property === "scanEntries") {
						const scan: Storage["scanEntries"] = async (...args) => {
							const page = await target.scanEntries(...args);
							read += page.items.length;
							return page;
						};
						return scan;
					}
					const value = Reflect.get(target, property) as unknown;
					return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
				},
			}),
	};
}

export type WorldOptions = {
	/** The module copy; a folder that does not exist gives the add-on with Live Ledger absent. */
	dir?: string;
	settings?: Record<string, unknown>;
	jev?: ReturnType<typeof fakeJev>;
	/** Send through the module's own fetch to the broker its settings name (the real one by default). */
	realBroker?: boolean;
	/** The faux model's window; 3,000 tokens by default. */
	contextWindow?: number;
	/** An existing world's folder, to open its store again (after a kill, or with another module). */
	root?: string;
	/** Wraps the store's storage, for a child process that kills itself at a commit. */
	storage?: (storage: Storage) => Storage;
	/** False leaves out the program's start step that records where the ledger begins (a start where that step failed). */
	begin?: boolean;
	/** Extensions installed after Live Ledger's, as main.ts installs the end-of-answer deliverables check. */
	after?: Extension[];
	/** Messages record what they owe, as the program admits them (program.ts `admit` with `owed`). */
	owed?: boolean;
	/** Where a newly installed module copy is copied before it is loaded (LiveLedgerOptions.loadedCopies). */
	loadedCopies?: string;
};

/** One store, one faux model, the add-on loaded from `dir`. */
export async function world(options: WorldOptions = {}) {
	const tmp = options.root ?? mkdtempSync(join(tmpdir(), "live-ledger-test-"));
	if (options.root === undefined) roots.push(tmp);
	const storeDir = join(tmp, "store");
	mkdirSync(storeDir, { recursive: true });
	const settingsFile = join(tmp, "live-ledger.json");
	// No corpus on this host: the reading list asks JEV nothing. The note is asked for only at the boundary line itself.
	const none = join(tmp, "none");
	// The handoff reader is a stand-in in the world's own folder (stand-in-reader.ts); `readerControl` says how it answers.
	const reader = standInReader(tmp);
	// JEV's filing is switched on here: most of this suite was written for it, the path the `jev` setting keeps
	// reachable. The tests of what an agent gets by default pass `jev: false`.
	if (options.settings !== undefined || !existsSync(settingsFile)) {
		writeFileSync(settingsFile, JSON.stringify({ noteWindowTokens: 0, shapes: none, corrections: none, lenses: none, designDocument: join(none, "d.md"), jev: true, reader: reader.path, ...options.settings }));
	}
	const logs: string[] = [];
	const reports: Report[] = [];
	const jev = options.jev ?? fakeJev();
	// Without `post` the add-on sends through the module's own fetch to the broker its settings name.
	const ledger: LiveLedger = await loadLiveLedger({ storeDir, cwd: tmp, dir: options.dir ?? MODULE, settingsFile, ...(options.loadedCopies ? { loadedCopies: options.loadedCopies } : {}), ...(options.realBroker ? {} : { post: (url: string, body: string) => jev.post(url, body) }), log: (line) => logs.push(line) });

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
			// The agent's own read tool, by its name and its `path` argument: what the ledger counts as a document opened.
			defineTool({
				name: "read",
				description: "Read a file.",
				parameters: { type: "object", properties: { path: { type: "string" } } } as never,
				replay: "safe",
				execute: async (args: unknown) => ({ output: [{ type: "text", text: readFileSync((args as { path: string }).path, "utf8") }] }),
			}),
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
		/** How the stand-in reader answers from now on. */
		readerControl: reader.control,
		/** What the stand-in reader was given, one record for each time it was started. */
		readerCalls: reader.calls,
		tmp,
		storeDir,
		file: join(storeDir, "live-ledger.json"),
		logs,
		reports,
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
		for (const extension of options.after ?? []) registry.install(extension);
		const settings = harnessSettings(SettingsManager.inMemory({}), ledger.boundary === undefined ? undefined : (boundary => () => ({ ...boundary(), models: () => models.getModels() }))(ledger.boundary));
		const storage = await openNodeSqliteStorage(join(storeDir, "store.sqlite"));
		base.harness = await Harness.open(options.storage === undefined ? storage : options.storage(storage), { models, registry, settings, onReport: (report) => reports.push(report) }, context);
		opened.push(base.harness);
		// As the program does once the store is open, before anything resumes: where the ledger begins is recorded, once.
		if (options.begin !== false) await ledger.begin?.(base.harness, context);
		base.root = await base.harness.root(context, {
			agent: { model: { provider: "faux", modelId: "tiny" }, cwd: tmp },
			init: async (tx) => {
				(await tx.doc(Binding)).agentId = "test-agent";
			},
		});
	};
	/** The fold the conversation's queue names, or undefined when none is live. */
	const foldOf = async (conversation: Conversation = base.root): Promise<TaskId | undefined> => {
		const queue = await base.harness.snapshot(ledger.queue, conversation.id, context);
		if (queue?.task == null) return undefined;
		const task = await base.harness.getTask(queue.task as TaskId, context);
		return task === undefined || task.state.status === "terminal" ? undefined : (queue.task as TaskId);
	};
	/** Resolves once no fold is live in the conversation: the fold runs in the background, outside the run and idle waits. */
	const folded = async (conversation: Conversation = base.root): Promise<void> => {
		for (let task = await foldOf(conversation); task !== undefined; task = await foldOf(conversation)) await base.harness.waitForTask(task, context);
	};
	/** One message and its answer; then, unless `fold` is false, the background fold of the run. */
	const say = async (text: string, conversation: Conversation = base.root, sender?: Parameters<typeof admit>[2], wait: { fold?: boolean } = {}) => {
		const id = await admit(conversation, { type: "input", content: text }, sender, context, undefined, true, options.owed === true ? { lost: (error) => logs.push(`owed work not recorded: ${String(error)}`) } : undefined);
		const settled = await (await base.harness.submission(id, context))!.wait(context);
		await conversation.waitForIdle(context);
		if (wait.fold !== false) await folded(conversation);
		return settled;
	};
	const doc = async (conversation: Conversation = base.root): Promise<Ledger> => (await base.harness.snapshot(ledger.doc!, conversation.id, context)) as unknown as Ledger;
	const entries = async (conversation: Conversation = base.root): Promise<EntryRecord[]> => [...(await conversation.entries({ order: "ascending" }, 1000, undefined, context)).items];
	const compact = async (instructions?: string, conversation: Conversation = base.root): Promise<void> => {
		await base.harness.waitForTask(await conversation.compact(instructions, context), context);
		await conversation.waitForIdle(context);
	};
	/** A rewind as the program makes one: the fork, then the file. */
	const rewind = async (from: Conversation, before: number) => {
		const rewound = await rewindTo(base.harness, from, String(before), context);
		const next = (await base.harness.conversation(rewound.conversationId as ConversationId, context))!;
		await ledger.syncFile?.(base.harness, context);
		return { next, rewound };
	};
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	/** A run written straight into the store (a user message and its answer), with no model call: history, or a run whose end is then signalled by `runEnded`. */
	const stored = async (said: string, replied: string, conversation: Conversation = base.root) =>
		await base.harness.commit(async (tx) => {
			const asked = await tx.appendEntry(conversation.id, { kind: "pi.user", model: [{ role: "user", content: said, timestamp: 1 } as never] });
			const told = await tx.appendEntry(conversation.id, { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: replied }], stopReason: "stop", timestamp: 1, api: "faux", provider: "faux", model: "tiny", usage } as never] });
			return { first: Number(asked.id), answer: Number(told.id), last: Number(told.id) };
		}, context);
	/** What a run's end does: the run-end task, with that run's entries. Resolves when the task is done (one commit). */
	const runEnded = async (run: { first: number; answer: number; last: number }, conversation: Conversation = base.root) => {
		const task = await conversation.commit((tx) => tx.createTask(ledger.startTask, run, { ownership: { kind: "conversation" } }), context);
		await base.harness.waitForTask(task, context);
	};
	/** The entry the store's ledgers begin after, or null when that was never recorded. */
	const began = async (): Promise<number | null> => (await base.harness.snapshot(ledger.began, context))?.entry ?? null;
	const w = Object.assign(base, { open, say, doc, entries, compact, rewind, foldOf, folded, stored, runEnded, began });
	await w.open();
	return w;
}
export type World = Awaited<ReturnType<typeof world>>;

export const textOf = (entry: EntryRecord | undefined): string =>
	(entry?.model ?? [])
		.map((message) => {
			const content = (message as { content?: unknown }).content;
			return typeof content === "string" ? content : Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("") : "";
		})
		.join("\n");
export const lastText = (messages: Message[]): string => {
	const content = (messages.at(-1) as { content?: unknown } | undefined)?.content;
	return typeof content === "string" ? content : Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("") : "";
};
export const userEntry = (entries: EntryRecord[], text: string) => Number(entries.find((entry) => entry.kind === "pi.user" && textOf(entry) === text)!.id);
