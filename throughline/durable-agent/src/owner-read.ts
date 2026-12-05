// The agent's read socket: a reader on this host (show-me, `ryan session show`) asks the running program for its
// thread's live branch, or for its status. The socket's path is written in the store's owner.lock, so it belongs to the
// live owner. Each connection carries one request: entries/status returns one reply; explicit-id observe streams a
// metadata-only Chord projection without becoming a control watcher. Requests and replies are bounded in bytes, and
// each phase has an absolute deadline, so a reader can neither hold the agent's memory or database nor keep a slot. A
// read is a page of the conversation ThroughLine last named to the program (the one its thread shows) up to a fixed last
// entry: the first page fixes it, later pages name the same conversation and last entry. A rewind never waits on a read:
// the program's generation (AddressedNow) moves whenever the named conversation changes, in one synchronous step, so no
// read starts mid-change; a change abandons every read in flight with REWOUND, and a reply is sent only if the
// generation has not moved since its read began, in the same step as the send. So a reply is
// the branch live for the whole read, never a withdrawn one, and the reader starts again on REWOUND. Before ThroughLine
// names any conversation (a program just restarted), reads are refused with NOT_ADDRESSED rather than guessing the root.
// `entries` retires (decided Nov 23, 2026, Pi Durable commands program): the store read (store-read.ts) reads the same
// pages with or without a running program. Remove `entries` once both of its readers have moved to the store read:
// session-lifecycle's Pi reader (behind `ryan session show`) and show-me. `status` stays: it exists nowhere else.

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation, EntryId } from "@earendil-works/pi-durable";
import { encode, type ProgramMessage } from "./protocol.ts";
import type { ParentView } from "./parent-view.ts";
import { streamObservation } from "./owner-observe.ts";

/** A read-only view borrowed from this program's Harness; never a second store owner. */
export type OwnerObserve = (conversationId: number, context: Context) => Promise<ParentView>;

/**
 * The reply to `status` (since Nov 23, 2026): the store, the conversation ThroughLine named, and what the program reports
 * of itself (program.ts, `ownerStatus`). Its fields are written in Interface-Owner-Status.md for `ryan session show`.
 */
export type StatusReply = { store: string; conversationId: number } & Record<string, unknown>;
/** What the program reports for the named conversation; read only. */
export type OwnerStatus = (conversation: Conversation, context: Context) => Promise<Record<string, unknown>>;
/** One page of a read: the conversation and last entry it is fixed to, the entries after `after`, and whether more follow. */
export type ReadPage = { store: string; conversationId: number; lastEntryId: number; items: unknown[]; more: boolean };
/** `abandon` ends every read in flight with REWOUND; the program calls it when the named conversation changes. */
export type OwnerReads = { readonly socket: string; abandon(nextConversationId?: number): void; close(): Promise<void> };
/** The conversation ThroughLine last named (none yet after a start), and the generation that moves when it changes. */
/**
 * `other`: the conversation with that id when it belongs to another thread than the store's own (threads.ts), else
 * undefined. A reader that names such a conversation reads it as named: it is not the followed one, so it is never
 * refused REWOUND and never abandoned by the own thread's rewind.
 */
export type AddressedNow = { generation(): number; conversation(): Conversation | undefined; other?(conversationId: number): Promise<Conversation | undefined> };

/** Limits of one connection, in bytes and milliseconds from the moment the phase starts. */
export type ReadLimits = {
	requestBytes: number;
	replyBytes: number;
	pageEntries: number;
	requestTimeoutMs: number;
	replyTimeoutMs: number;
	connections: number;
};
export const READ_LIMITS: ReadLimits = {
	requestBytes: 64 * 1024,
	replyBytes: 64 * 1024 * 1024,
	pageEntries: 200,
	requestTimeoutMs: 5_000,
	replyTimeoutMs: 30_000,
	connections: 16,
};

/**
 * Listen on a socket in a new private folder under the per-user temporary folder (store folders reach 149 characters,
 * past the macOS socket path limit, so the path lives in the owner record) and answer one `entries` or `status` request
 * per connection. Throws if the socket cannot be created; the program then runs without it (program.ts).
 */
export async function serveOwnerReads(store: string, addressed: AddressedNow, status: OwnerStatus, context: Context, limits: ReadLimits = READ_LIMITS, observe?: OwnerObserve): Promise<OwnerReads> {
	// mkdtemp makes the folder 0700 before the socket exists, so no other user can reach the socket at any moment.
	const folder = mkdtempSync(join(tmpdir(), "pi-durable-"));
	const socketPath = join(folder, "read.sock");
	const open = new Set<Socket>();
	const inFlight = new Set<(nextConversationId?: number) => void>();
	const observing = new Set<Socket>();
	const observationWork = new Set<Promise<void>>();
	const server = createServer((socket) => {
		open.add(socket);
		socket.on("close", () => { open.delete(socket); observing.delete(socket); });
		answerOne(socket, store, addressed, status, inFlight, context, limits, observe, observing, observationWork);
	});
	server.maxConnections = limits.connections;
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socketPath, () => resolve());
		});
	} catch (error) {
		rmSync(folder, { recursive: true, force: true });
		throw error;
	}
	return {
		socket: socketPath,
		abandon: (nextConversationId) => {
			for (const end of [...inFlight]) end(nextConversationId);
		},
		close: async () => {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				for (const socket of open) socket.destroy();
				rmSync(folder, { recursive: true, force: true });
			});
			// Detach borrowed views before the program closes its owning Harness.
			await Promise.allSettled([...observationWork]);
		},
	};
}

/** Read one request line within the byte limit and deadline, answer it within the reply deadline, and close. */
function answerOne(socket: Socket, store: string, addressed: AddressedNow, status: OwnerStatus, inFlight: Set<(nextConversationId?: number) => void>, context: Context, limits: ReadLimits, observe: OwnerObserve | undefined, observing: Set<Socket>, observationWork: Set<Promise<void>>): void {
	const chunks: Buffer[] = [];
	let received = 0;
	let answered = false;
	// Absolute deadlines, not idle timeouts: a peer sending a byte now and then still loses its slot on time.
	let deadline = setTimeout(() => socket.destroy(), limits.requestTimeoutMs);
	socket.on("close", () => clearTimeout(deadline));
	socket.on("error", () => socket.destroy());
	let replied = false;
	const reply = (message: ProgramMessage) => {
		if (replied) return;
		replied = true;
		if (!socket.destroyed) socket.end(encode(message));
	};
	socket.on("data", (chunk: Buffer) => {
		if (answered) return;
		const newline = chunk.indexOf(0x0a);
		const taken = newline < 0 ? chunk : chunk.subarray(0, newline);
		received += taken.length;
		// Counted before parsing, whether or not the newline arrived in this chunk.
		if (received > limits.requestBytes) {
			answered = true;
			return reply({ kind: "error", code: "REQUEST_TOO_LARGE", message: `a request is at most ${limits.requestBytes} bytes` });
		}
		chunks.push(taken);
		if (newline < 0) return;
		answered = true;
		clearTimeout(deadline);
		deadline = setTimeout(() => socket.destroy(), limits.replyTimeoutMs);
		const request = parseRequest(Buffer.concat(chunks).toString("utf8"));
		if ("error" in request) return reply({ kind: "error", code: "BAD_REQUEST", message: request.error });
		if (request.method === "observe") {
			if (observe === undefined) return reply({ kind: "error", id: request.id, code: "OBSERVE_UNAVAILABLE", message: "This owner does not expose Chord observations" });
			// Leave one of the existing connection slots for ordinary entries/status readers.
			if (observing.size >= Math.max(0, limits.connections - 1)) return reply({ kind: "error", id: request.id, code: "OBSERVATION_LIMIT", message: "Observation slots are occupied; an ordinary read slot stays reserved" });
			observing.add(socket);
		}
		const rewound = (nextConversationId?: number) => {
			if (request.method === "observe" && nextConversationId === request.params.conversationId) return;
			reply({ kind: "error", id: request.id, code: "REWOUND", message: "the thread was rewound during the read; read it again" });
		};
		const began = addressed.generation();
		// Abandoned at a change of the named conversation, or by a reader that left: the read's own work is not awaited by anything.
		inFlight.add(rewound);
		socket.on("close", () => inFlight.delete(rewound));
		let named = false;
		const read: Promise<unknown> = (async () => {
			const other = request.params.conversationId === undefined ? undefined : await addressed.other?.(request.params.conversationId);
			named = other !== undefined;
			if (named) inFlight.delete(rewound);
			const bound = other ?? addressed.conversation();
			if (request.method === "observe") {
				// The named lookup above may outlive its socket or owner; never begin an acquisition after that boundary.
				if (replied || socket.destroyed) throw new ReadRefused("REWOUND", "The observation ended before acquisition");
				// An explicit branch can be observed before an idle parent reconnects its control channel.
				// The owning Harness validates existence; never guess root or the caller's fork.
				return observe!(request.params.conversationId!, context);
			}
			return request.method === "status" ? readStatus(store, bound, request.params, status, context) : readPage(store, bound, request.params, context, limits, request.id);
		})();
		void read.then(
			async (page) => {
				if (request.method !== "observe") return named || addressed.generation() === began ? reply({ kind: "result", id: request.id, value: page }) : rewound();
				const view = page as ParentView;
				if (replied || socket.destroyed || (!named && addressed.generation() !== began && Number(addressed.conversation()?.id) !== request.params.conversationId)) { await view.close(); rewound(); return; }
				clearTimeout(deadline); // Each stream write has its own absolute deadline; idle observations are intentional.
				// Shutdown drains acquired views, never an acquisition that may not return. The branch above detaches a late view.
				const streaming = streamObservation(socket, request.id, store, view, limits);
				observationWork.add(streaming);
				try { await streaming; } finally { observationWork.delete(streaming); }
			},
			(error: unknown) =>
				reply({
					kind: "error",
					id: request.id,
					code: error instanceof ReadRefused ? error.code : "FAILED",
					message: request.method === "observe" ? "Cannot acquire the named observation; source error contents are omitted" : error instanceof Error ? error.message : String(error),
				}),
		).catch(() => { socket.destroy(); }).finally(() => { inFlight.delete(rewound); });
	});
}

type Params = { conversationId?: number; lastEntryId?: number; after: number };

/**
 * The one request a connection may carry: `{kind:"call", id, method:"entries", params:{conversationId?, lastEntryId?, after?}}`
 * or `{kind:"call", id, method:"status", params:{conversationId?}}`.
 */
function parseRequest(line: string): { id: string; method: "entries" | "status" | "observe"; params: Params } | { error: string } {
	let message: unknown;
	try {
		message = JSON.parse(line);
	} catch {
		return { error: "the request was not JSON" };
	}
	if (typeof message !== "object" || message === null) return { error: "the request was not an object" };
	const { kind, id, method, params } = message as { kind?: unknown; id?: unknown; method?: unknown; params?: Record<string, unknown> };
	if (kind !== "call" || typeof id !== "string" || id.length > 128) return { error: "send one call with an id of at most 128 characters" };
	if (method !== "entries" && method !== "status" && method !== "observe") return { error: "this socket answers entries, status and read-only observe" };
	const number = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);
	const conversationId = number(params?.conversationId);
	if (method === "observe") return conversationId === undefined || conversationId < 1 ? { error: "observe needs an explicit positive conversationId" } : { id, method, params: { conversationId, after: 0 } };
	if (method === "status") return { id, method, params: { ...(conversationId === undefined ? {} : { conversationId }), after: 0 } };
	const lastEntryId = number(params?.lastEntryId);
	// A first page may name its conversation alone: a reader inside a thread forked into this store knows only that
	// (PI_DURABLE_CONVERSATION), and the page it gets fixes the last entry for the pages after it.
	if (lastEntryId !== undefined && conversationId === undefined) return { error: "lastEntryId needs its conversationId" };
	return { id, method, params: { ...(conversationId === undefined ? {} : { conversationId }), ...(lastEntryId === undefined ? {} : { lastEntryId }), after: number(params?.after) ?? 0 } };
}

/** A read refused with a code a reader can act on: the socket sends it as an error reply, the store read prints it. */
export class ReadRefused extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

/** The named conversation's id, refused as an `entries` read is: none named yet, or not the one the reader named. */
function namedConversation(bound: Conversation | undefined, params: Params): number {
	if (bound === undefined) throw new ReadRefused("NOT_ADDRESSED", "ThroughLine has not named this thread's conversation since the agent started; read it again once a turn starts");
	const conversationId = Number(bound.id);
	if (params.conversationId !== undefined && params.conversationId !== conversationId) {
		throw new ReadRefused("REWOUND", "the thread was rewound during the read; read it again");
	}
	return conversationId;
}

/** The program's status for the named conversation, with the same refusals as a page. */
async function readStatus(store: string, bound: Conversation | undefined, params: Params, status: OwnerStatus, context: Context): Promise<StatusReply> {
	const conversationId = namedConversation(bound, params);
	return { store, conversationId, ...(await status(bound!, context)) };
}

/** One page of the named conversation up to its last entry (fixed by the first page), trimmed so the whole reply fits. */
async function readPage(store: string, bound: Conversation | undefined, params: Params, context: Context, limits: ReadLimits, id: string): Promise<ReadPage> {
	const conversationId = namedConversation(bound, params);
	const scan: EntryScan = (query, limit) => bound!.entries(query, limit, undefined, context);
	const lastEntryId = params.lastEntryId ?? (await lastEntryOf(scan));
	return pageOf(scan, { store, conversationId, lastEntryId }, params.after, limits, (value) => encode({ kind: "result", id, value }));
}

/**
 * One scan of a conversation's lineage (oldest segment first, each up to its fork point, then the conversation's own):
 * the bound conversation's `entries` on the socket, the storage's `scanEntries` in the store read (store-read.ts).
 */
export type EntryScan = (
	query: { order: "ascending" | "descending"; minEntryId?: EntryId; maxEntryId?: EntryId },
	limit: number,
) => Promise<{ readonly items: readonly { readonly id: unknown }[]; readonly next?: unknown }>;

/** The entry a read is fixed to: the newest of the lineage now, or 0 when it has none. */
export async function lastEntryOf(scan: EntryScan): Promise<number> {
	return Number((await scan({ order: "descending" }, 1)).items[0]?.id ?? 0);
}

/**
 * One page after `after` up to `lastEntryId`, at most `pageEntries` entries, trimmed so `frame(page)` (the page as it is
 * sent: a socket reply, or one line of the store read) never exceeds `replyBytes`. Shared by the socket and the store read.
 */
export async function pageOf(
	scan: EntryScan,
	fixed: { store: string; conversationId: number; lastEntryId: number },
	after: number,
	limits: Pick<ReadLimits, "pageEntries" | "replyBytes">,
	frame: (page: ReadPage) => string,
): Promise<ReadPage> {
	const { store, conversationId, lastEntryId } = fixed;
	if (lastEntryId === 0 || after >= lastEntryId) return { store, conversationId, lastEntryId, items: [], more: false };
	const page = await scan({ order: "ascending", minEntryId: (after + 1) as EntryId, maxEntryId: lastEntryId as EntryId }, limits.pageEntries);
	// The page's bytes without items, then each item with its comma: the framed page never exceeds replyBytes.
	let bytes = Buffer.byteLength(frame({ store, conversationId, lastEntryId, items: [], more: true }));
	const items: unknown[] = [];
	for (const item of page.items) {
		const size = Buffer.byteLength(JSON.stringify(item)) + 1;
		if (bytes + size > limits.replyBytes) {
			if (items.length === 0) throw new ReadRefused("ENTRY_TOO_LARGE", `entry ${String(item.id)} is larger than one reply (${limits.replyBytes} bytes)`);
			return { store, conversationId, lastEntryId, items, more: true };
		}
		bytes += size;
		items.push(item);
	}
	return { store, conversationId, lastEntryId, items, more: page.next !== undefined };
}
