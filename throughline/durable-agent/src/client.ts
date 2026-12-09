// A small client of the agent program, used by the tests, the proof scripts and the RPC program (rpc.ts). ThroughLine's
// Durable client speaks the same messages from the ThroughLine fork, naming the conversation its thread shows on every
// conversation-scoped call. Two ways to reach a program: start one (startProgram: its stdin and stdout), or reach the one
// that already owns a store on its control socket (connectProgram, owner-control.ts).

import { type ChildProcess, spawn } from "node:child_process";
import { connect } from "node:net";
import {
	applyViewUpdate,
	type Call,
	ENGINE,
	encode,
	type Hello,
	lineSplitter,
	type Method,
	PROTOCOL_VERSION,
	type ProgramMessage,
	type Question,
	type ToolCall,
	type ToolResult,
	type WireView,
} from "./protocol.ts";

/** A watch's current view, as the client holds it after merging every message of that watch so far. */
export type WatchedView = { watch: string; value: unknown };

export class ProgramError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(`${code}: ${message}`);
		this.code = code;
	}
}

/** A program this client reaches, started by it or not. */
export type ProgramLink = {
	/** The program's hello, or its first error when it refused to start. */
	readonly hello: Promise<Hello>;
	/** Resolves when the link ends: the started program exited (its code), or the socket to another's program closed (null). */
	readonly exited: Promise<number | null>;
	readonly stderr: () => string;
	/** The store's root conversation from the hello; conversation-scoped calls name it (or a fork) in `conversationId`. */
	root(): Promise<number>;
	call(method: Method, params?: Record<string, unknown>): Promise<unknown>;
	/** Called with the watch's whole current view after each view message. */
	onView(listener: (view: WatchedView) => void): void;
	onQuestion(listener: (question: Question["question"]) => void): void;
	/** A ThroughLine tool call the program sent; answer it with `answerTool`. */
	onToolCall(listener: (call: ToolCall) => void): void;
	answerTool(id: string, result: Omit<ToolResult, "kind" | "id">): void;
	/** End the link the ordinary way: a started program is sent SIGTERM; a socket to another's program is closed. */
	close(): void;
};

/**
 * Every entry one conversation shows, oldest first, read through the program's `entries` call page by page: a page's
 * continuation is its `next` (pi-durable's `Page`), sent back as `cursor`. The RPC program read `cursor` from the page
 * until Dec 9, 2026, so it stopped after its first 500 entries.
 */
export async function allEntries<T>(program: Pick<ProgramLink, "call">, conversationId: number, pageSize = 500): Promise<T[]> {
	const all: T[] = [];
	for (let cursor: unknown; ; ) {
		const page = (await program.call("entries", { conversationId, order: "ascending", limit: pageSize, ...(cursor === undefined ? {} : { cursor }) })) as { items: T[]; next?: unknown };
		all.push(...page.items);
		if (page.next === undefined || page.next === null || page.items.length === 0) return all;
		cursor = page.next;
	}
}

export type AgentProgram = ProgramLink & {
	readonly child: ChildProcess;
	/** Kill outright: no cleanup, as a crash or power cut would leave it. */
	kill(): void;
};

/** Speak the program's messages over one pair of streams: lines in, encoded messages out. */
function link(
	write: (text: string) => void,
	subscribe: (onLine: (line: string) => void) => void,
	exited: Promise<number | null>,
	stderr: () => string,
	close: () => void,
	protocol: number,
): ProgramLink {
	let serial = 0;
	const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	const listeners: ((view: WatchedView) => void)[] = [];
	const views = new Map<string, WireView>();
	const questionListeners: ((question: Question["question"]) => void)[] = [];
	const toolListeners: ((call: ToolCall) => void)[] = [];
	let settleHello: { resolve: (hello: Hello) => void; reject: (error: Error) => void } | undefined;
	const hello = new Promise<Hello>((resolve, reject) => {
		settleHello = { resolve, reject };
	});
	let ended: number | null | undefined;
	exited.then((code) => {
		ended = code;
		settleHello?.reject(new ProgramError("EXITED", `program exited ${code} before hello`));
		for (const waiter of pending.values()) waiter.reject(new ProgramError("EXITED", `program exited ${code}`));
		pending.clear();
	});
	subscribe((line) => {
		const message = JSON.parse(line) as ProgramMessage;
		if (message.kind === "hello") {
			settleHello?.resolve(message);
			settleHello = undefined;
			write(encode({ kind: "hello", protocol, engine: ENGINE, version: "test-client", pid: process.pid }));
		} else if (message.kind === "result") {
			pending.get(message.id)?.resolve(message.value);
			pending.delete(message.id);
		} else if (message.kind === "error") {
			const error = new ProgramError(message.code, message.message);
			if (message.id !== undefined && pending.has(message.id)) {
				pending.get(message.id)?.reject(error);
				pending.delete(message.id);
			} else if (settleHello) {
				settleHello.reject(error);
				settleHello = undefined;
			}
		} else if (message.kind === "view") {
			const { kind: _, watch, ...rest } = message;
			const held = views.get(watch);
			const value = "value" in rest ? (rest.value as WireView) : held === undefined ? undefined : applyViewUpdate(held, rest);
			if (value === undefined) return;
			views.set(watch, value);
			for (const listener of listeners) listener({ watch, value });
		} else if (message.kind === "question") {
			for (const listener of questionListeners) listener(message.question);
		} else if (message.kind === "tool") {
			for (const listener of toolListeners) listener(message);
		}
	});
	return {
		hello,
		exited,
		stderr,
		root: async () => Number((await hello).rootConversationId),
		call(method, params) {
			const id = `c${++serial}`;
			const call: Call = { kind: "call", id, method, ...(params === undefined ? {} : { params }) };
			return new Promise((resolve, reject) => {
				// A call after the link ended would wait forever: no answer can come.
				if (ended !== undefined) return reject(new ProgramError("EXITED", `program exited ${ended}`));
				pending.set(id, { resolve, reject });
				write(encode(call));
			});
		},
		onView(listener) {
			listeners.push(listener);
		},
		onQuestion(listener) {
			questionListeners.push(listener);
		},
		onToolCall(listener) {
			toolListeners.push(listener);
		},
		answerTool(id, result) {
			write(encode({ kind: "toolResult", id, ...result }));
		},
		close,
	};
}

export function startProgram(
	command: string,
	args: readonly string[],
	options: { cwd?: string; env?: NodeJS.ProcessEnv; protocol?: number } = {},
): AgentProgram {
	const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
	let errors = "";
	child.stderr?.setEncoding("utf8");
	child.stderr?.on("data", (chunk: string) => {
		errors += chunk;
	});
	const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
	child.stdout?.setEncoding("utf8");
	child.stdin?.on("error", () => undefined);
	const program = link(
		(text) => child.stdin?.write(text),
		(onLine) => child.stdout?.on("data", lineSplitter(onLine)),
		exited,
		() => errors,
		() => child.kill("SIGTERM"),
		options.protocol ?? PROTOCOL_VERSION,
	);
	return { ...program, child, kill: () => child.kill("SIGKILL") };
}

/** Reach the program that owns a store on its control socket (the path in the store's owner.lock, `control.socket`). */
export function connectProgram(socketPath: string, options: { protocol?: number } = {}): ProgramLink {
	const socket = connect(socketPath);
	socket.setEncoding("utf8");
	let failure = "";
	socket.on("error", (error) => {
		failure += `${error.message}\n`;
	});
	const exited = new Promise<number | null>((resolve) => socket.on("close", () => resolve(null)));
	return link(
		(text) => {
			if (!socket.destroyed && socket.writable) socket.write(text);
		},
		(onLine) => socket.on("data", lineSplitter(onLine)),
		exited,
		() => failure,
		() => socket.end(),
		options.protocol ?? PROTOCOL_VERSION,
	);
}
