// The messages between a client and the Pi Durable agent program: one JSON object per line.
// Kinds borrow Chord v2's meanings (hello, call, result, error, cancel, ping); method names are Pi Durable's.
// This file and connection.ts are the only files that know the wire.

// 3: the program keeps no binding; every conversation-scoped call names its conversation, and a rewind is one `fork`.
// 4: a watch's whole view is sent once, when the watch is opened; every later view message is a `ViewUpdate`.
// Still 4, added Nov 25, 2026 without a new number because a client that does not know them loses nothing: a `question`
// and a `tool` message name their conversation; `fork` also takes `after` (the submission of the turn to fork at) and
// `thread` (a fork for another ThroughLine thread, threads.ts); `configure` takes `cwd`; the answer to `watch` names
// what its conversation is asking (`asking`); the hello says `threadForks`.
// Still 4, added Dec 8, 2026 for the same reason: `fork` also takes `at` (an entry the conversation shows, the last the
// fork keeps), and the same messages are served on the owner's control socket (owner-control.ts) to a second client.
export const PROTOCOL_VERSION = 4;
export const ENGINE = "pi-durable";

export type Hello = {
	kind: "hello";
	protocol: number;
	engine: string;
	/** Pi Durable package version the program runs; the client's own version for a client hello. */
	version: string;
	/** Absolute store directory (program hello only). */
	store?: string;
	agent?: string;
	pid: number;
	/** The store's root conversation (program hello only); a new thread shows it until a rewind moves the thread. */
	rootConversationId?: number;
	/** Program hello only: `fork` takes `after` and `thread`, so a fork into a new thread can live in this store (threads.ts). */
	threadForks?: boolean;
};
export type Call = { kind: "call"; id: string; method: Method; params?: Record<string, unknown> };
export type Result = { kind: "result"; id: string; value: unknown };
export type ErrorMessage = { kind: "error"; id?: string; code: string; message: string };
export type Cancel = { kind: "cancel"; id: string };
export type Ping = { kind: "ping"; id: string };
export type Pong = { kind: "pong"; id: string };
/**
 * A watch the client opened: first the whole view (`value`), then one message per commit holding only what that
 * commit changed. An entry costs its size once on the link, however many commits follow while it is in the window.
 */
export type View = { kind: "view"; watch: string; value: unknown } | ({ kind: "view"; watch: string } & ViewUpdate);

/** The parts of Pi Durable's `ConversationView` the wire relies on: entries in id order, appended only, and whole documents. */
export type WireView = {
	readonly entries: readonly { readonly id: number }[];
	readonly before?: number;
	readonly docs: Readonly<Record<string, unknown>>;
	readonly conversation?: unknown;
};

/** What one commit changed in a view. Every field is absent when that part did not change. */
export type ViewUpdate = {
	/** Entries appended since the last message, in id order. */
	entries?: readonly { readonly id: number }[];
	/** The window dropped its oldest entries: every entry at or below this id has left it. */
	before?: number;
	/** Documents whose value changed, each whole, by kind. */
	docs?: Record<string, unknown>;
	/** Kinds of documents that are gone. */
	gone?: string[];
	conversation?: unknown;
};

/** The change from the view last sent to `next`, or undefined when nothing the wire carries changed. */
export function viewUpdate(sent: WireView, next: WireView): ViewUpdate | undefined {
	const update: ViewUpdate = {};
	const newest = sent.entries.at(-1)?.id ?? sent.before ?? 0;
	const appended = next.entries.filter((entry) => entry.id > newest);
	if (appended.length > 0) update.entries = appended;
	if (next.before !== undefined && next.before !== sent.before) update.before = next.before;
	const docs: Record<string, unknown> = {};
	for (const [kind, value] of Object.entries(next.docs)) if (sent.docs[kind] !== value) docs[kind] = value;
	if (Object.keys(docs).length > 0) update.docs = docs;
	const gone = Object.keys(sent.docs).filter((kind) => !(kind in next.docs));
	if (gone.length > 0) update.gone = gone;
	if (next.conversation !== sent.conversation) update.conversation = next.conversation;
	return Object.keys(update).length === 0 ? undefined : update;
}

/** `view` after `update`: what a client holds once it has merged one view message into the view it kept. */
export function applyViewUpdate(view: WireView, update: ViewUpdate): WireView {
	const before = update.before ?? view.before;
	let entries = update.entries === undefined ? view.entries : [...view.entries, ...update.entries];
	if (update.before !== undefined) entries = entries.filter((entry) => entry.id > update.before!);
	let docs = view.docs;
	if (update.docs !== undefined || update.gone !== undefined) {
		const merged: Record<string, unknown> = { ...view.docs, ...update.docs };
		for (const kind of update.gone ?? []) delete merged[kind];
		docs = merged;
	}
	const conversation = "conversation" in update ? update.conversation : view.conversation;
	return {
		...(conversation === undefined ? {} : { conversation }),
		entries,
		...(before === undefined ? {} : { before }),
		docs,
	};
}
/**
 * Who sent a submitted message, as ThroughLine holds it: `submit` params may carry it as `sender`. The program stores it
 * with the message's admission (entry kind `throughline.sender`, program.ts) and never guesses one that is absent.
 */
export type SubmitSender = {
	by: "user" | "agent" | "system" | "unrecorded";
	source: string | null;
	threadId: string | null;
	scheduledTaskId: string | null;
	messageId: string | null;
};

/**
 * The sender in a `submit` call's params, or undefined when it carries none. Wire input: a malformed sender never
 * refuses the message; a field of the wrong type reads as not recorded.
 */
export function submitSender(value: unknown): SubmitSender | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const sender = value as Record<string, unknown>;
	const text = (field: unknown): string | null => (typeof field === "string" && field.length > 0 ? field : null);
	const by = sender.by === "user" || sender.by === "agent" || sender.by === "system" ? sender.by : "unrecorded";
	return { by, source: text(sender.source), threadId: text(sender.threadId), scheduledTaskId: text(sender.scheduledTaskId), messageId: text(sender.messageId) };
}

/** A tool call waits for the client's decision; answered with the `answer` call and the same key. */
export type Question = {
	kind: "question";
	question: { conversationId: number; key: string; tool: string; title: string; message: string };
};

/** A ThroughLine tool call by `conversationId`; ThroughLine makes it for that conversation's thread and answers with `toolResult`. */
export type ToolCall = { kind: "tool"; id: string; conversationId: number; name: string; arguments: unknown };
/** ThroughLine's answer to a `tool` message: model-ready text and image content. */
export type ToolResult = {
	kind: "toolResult";
	id: string;
	content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
	isError?: boolean;
};

export type Method =
	| "submit"
	| "wait"
	| "abort"
	| "compact"
	| "fork"
	| "watch"
	| "unwatch"
	| "entries"
	| "abortTask"
	| "status"
	| "drain"
	| "answer"
	| "configure"
	| "contextUsage";

export const METHODS: readonly Method[] = [
	"submit",
	"wait",
	"abort",
	"compact",
	"fork",
	"watch",
	"unwatch",
	"entries",
	"abortTask",
	"status",
	"drain",
	"answer",
	"configure",
	"contextUsage",
];

/** Methods that act on one conversation: their params carry `conversationId`, and none falls back to the root. */
export const CONVERSATION_METHODS: readonly Method[] = ["submit", "abort", "compact", "fork", "watch", "entries", "configure", "contextUsage"];

/** A refusal the client reads by its wire `code` (the error's name); nothing was changed. */
export class Refused extends Error {
	constructor(code: string, message: string) {
		super(message);
		this.name = code;
	}
}

export type ClientMessage = Hello | Call | Cancel | Ping | ToolResult;
export type ProgramMessage = Hello | Result | ErrorMessage | Pong | View | Question | ToolCall;

/** Encode one message as one line. */
export function encode(message: ClientMessage | ProgramMessage): string {
	return `${JSON.stringify(message)}\n`;
}

/** Split a stream of text into lines: the feeder hands each complete non-empty line on and keeps the rest. */
export function lineSplitter(onLine: (line: string) => void): (chunk: string) => void {
	let rest = "";
	return (chunk) => {
		// Look for a line end only in what just arrived: a line of tens of megabytes comes in hundreds of chunks.
		let index = chunk.indexOf("\n");
		if (index >= 0) index += rest.length;
		rest += chunk;
		while (index >= 0) {
			const line = rest.slice(0, index).trim();
			rest = rest.slice(index + 1);
			if (line.length > 0) onLine(line);
			index = rest.indexOf("\n");
		}
	};
}

export function isClientMessage(value: unknown): value is ClientMessage {
	if (typeof value !== "object" || value === null || !("kind" in value)) return false;
	const kind = (value as { kind: unknown }).kind;
	return kind === "hello" || kind === "call" || kind === "cancel" || kind === "ping" || kind === "toolResult";
}
