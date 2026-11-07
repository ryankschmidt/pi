// Read guard: a Pi Durable extension that stops a whole large file from landing in the agent's context.
//
// Ryan, Nov 3, 2026: "the MASSIVE token wasting reads ... is my most pressing problem to solve first (even before i
// establish durable state)". This sits at the tool boundary (JEV level 6): after the `read` tool runs and before its
// result is committed, code measures the file. A small file, a small returned output, or a read whose `limit` is at
// most maxLines passes untouched; `offset` alone or a larger `limit` is measured like an unranged read. A large read is
// replaced by the file's outline plus the passages JEV picks for the agent's stated reason, each with its exact line
// range. `offset=1 limit>=<line count>` is the explicit full read: it passes and is recorded in details.readGuard.
// If JEV refuses or cannot be reached, the agent gets the outline only, never the whole file.
//
// JEV in this module (one place, one decision):
//   where:     the afterTool hook, once per guarded read.
//   questions: `where` (choice over the file's line windows plus `none`): which window best answers `query` using
//              `document`; `exists` (noul): does `document` contain information that addresses `query`.
//   threshold: passages are returned only when `where` is not `none` and `exists.noul >= EXISTS_THRESHOLD`; windows
//              are ranked by their `where` probability and kept while >= PASSAGE_PROBABILITY_FLOOR, up to `topK`.
//   receiver:  the replaced tool result the model reads, and `details.readGuard` on the committed result entry,
//              which records the request id, answers and verdict for anyone auditing what the agent was shown.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Cursor, defineExtension, type Extension, type HookApi, hook, ToolTask } from "@earendil-works/pi-durable";

/** The tower broker's JEV route, the same one the ask-jev mod's search_jev_file uses. */
export const JEV_BROKER_URL = "http://100.96.34.116:19445/v1/jev-capability";
export const EXISTS_THRESHOLD = 0.3;
export const PASSAGE_PROBABILITY_FLOOR = 0.05;

export type ReadGuardSettings = {
	/** Above either limit an unranged read is guarded. */
	readonly maxBytes: number;
	readonly maxLines: number;
	/** Most passages returned. */
	readonly topK: number;
	/** Most passage lines quoted in full; further picked windows are named by range only. */
	readonly quoteLines: number;
	/** Files above this are not sent to JEV (the broker refuses large states); outline only. */
	readonly jevMaxBytes: number;
	/** Most outline entries listed. */
	readonly outlineEntries: number;
	readonly jevTimeoutMs: number;
};

export const DEFAULT_SETTINGS: ReadGuardSettings = {
	maxBytes: 24_000,
	maxLines: 400,
	topK: 4,
	quoteLines: 160,
	jevMaxBytes: 1_500_000,
	outlineEntries: 80,
	jevTimeoutMs: 15_000,
};

export type OutlineEntry = { readonly line: number; readonly kind: "heading" | "symbol"; readonly text: string };
export type Window = { readonly id: string; readonly start: number; readonly end: number; readonly label: string };

export type JevAnswers = {
	readonly requestId: string;
	readonly where: { readonly choice: string; readonly probabilities: Readonly<Record<string, number>> };
	readonly exists: number;
};

/** Asks JEV the two questions; rejects with a reason when the broker refuses or answers badly. */
export type JevSelect = (state: Record<string, unknown>, criteria: Record<string, string>, signal?: AbortSignal) => Promise<JevAnswers>;

/** What the read tool actually returned: the fallback source when the file cannot be measured on this host. */
export type ObservedRead = {
	readonly text: string;
	/** From the read tool's `details.truncation`, present when the read tool truncated its output. */
	readonly totalLines?: number;
	readonly totalBytes?: number;
};

/** One read as the guard decides it. */
export type GuardInput = {
	readonly path: string;
	readonly absolute: string;
	readonly offset?: unknown;
	readonly limit?: unknown;
	readonly reason?: string;
	readonly observed?: ObservedRead;
	readonly signal?: AbortSignal;
};

/** `pass` keeps the read tool's result; a `record` on a pass is still written to `details.readGuard` for audit. */
export type GuardDecision =
	| { readonly action: "pass"; readonly why: string; readonly record?: Record<string, unknown> }
	| { readonly action: "replace"; readonly text: string; readonly record: Record<string, unknown> };

const HEADING = /^(#{1,6})\s+(.+)$/;
const SYMBOL =
	/^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var|namespace|def|fn|func|struct|impl|trait|module)\s+[A-Za-z_$][\w$]*/;

/** Code's half: headings and top-level symbols with their 1-based line numbers. */
export function outline(lines: readonly string[]): OutlineEntry[] {
	const entries: OutlineEntry[] = [];
	let fenced = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (line.startsWith("```")) fenced = !fenced;
		if (fenced) continue;
		const heading = HEADING.exec(line);
		if (heading) entries.push({ line: i + 1, kind: "heading", text: line.trim().slice(0, 160) });
		else if (SYMBOL.test(line)) entries.push({ line: i + 1, kind: "symbol", text: line.trim().slice(0, 160) });
	}
	return entries;
}

/** Line windows JEV chooses among: outline sections split to at most `span` lines, or fixed chunks. At most 254. */
export function windows(lines: readonly string[], entries: readonly OutlineEntry[], span = 80): Window[] {
	const starts = [1, ...entries.map((e) => e.line).filter((l) => l > 1)];
	const ranges: Array<[number, number]> = [];
	for (let i = 0; i < starts.length; i++) {
		const start = starts[i]!;
		const end = i + 1 < starts.length ? starts[i + 1]! - 1 : lines.length;
		for (let s = start; s <= end; s += span) ranges.push([s, Math.min(end, s + span - 1)]);
	}
	let picked = ranges;
	if (picked.length > 254) {
		const size = Math.ceil(lines.length / 250);
		picked = [];
		for (let s = 1; s <= lines.length; s += size) picked.push([s, Math.min(lines.length, s + size - 1)]);
	}
	return picked.map(([start, end], i) => {
		const first = lines.slice(start - 1, end).find((l) => l.trim().length > 0) ?? "";
		return { id: `W${i + 1}`, start, end, label: `Lines ${start}-${end}: ${first.trim().slice(0, 100)}` };
	});
}

/** The file's lines as the read tool numbers them: a trailing newline adds no line, and empty text has none. */
export function splitLines(text: string): string[] {
	if (text.length === 0) return [];
	const lines = text.split(/\r?\n/);
	if (text.endsWith("\n")) lines.pop();
	return lines;
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function outlineText(path: string, lines: readonly string[], bytes: number, hash: string, entries: readonly OutlineEntry[], settings: ReadGuardSettings): string {
	const shown = entries.slice(0, settings.outlineEntries);
	const rows = shown.map((e) => `  L${e.line}  ${e.text}`);
	if (entries.length > shown.length) rows.push(`  … ${entries.length - shown.length} more headings or symbols`);
	return [
		`Read guard: ${path} is ${lines.length} lines, ${bytes} bytes (sha256 ${hash.slice(0, 16)}). It is above the`,
		`${settings.maxLines}-line / ${settings.maxBytes}-byte limit, so its whole text was not returned.`,
		`Read exactly what you need with read offset=<line> limit=<count>. To read the whole file anyway, call read with`,
		`offset=1 limit=${lines.length}.`,
		"",
		`Outline (${entries.length} headings and symbols):`,
		...(rows.length > 0 ? rows : ["  (no headings or top-level symbols found)"]),
	].join("\n");
}

/**
 * The guard's decision for one read. `reason` is what the agent said it is reading the file for; without one, or
 * when JEV does not answer, the result is the outline alone.
 */
export async function guardRead(input: GuardInput, jev: JevSelect | undefined, settings: ReadGuardSettings = DEFAULT_SETTINGS): Promise<GuardDecision> {
	const ranged = rangeRule(input, settings);
	if (ranged !== undefined) return ranged;
	const measured = await measureFile(input.absolute, settings);
	if (measured.kind === "pass") return measured.why === "not measurable" && input.observed !== undefined && (splitLines(input.observed.text).length > settings.maxLines || Buffer.byteLength(input.observed.text) > settings.maxBytes) ? observedOutline(input, "path not resolvable on this host", settings) : { action: "pass", why: measured.why };
	if (measured.kind === "too-large") return binaryRule(input.path, measured.head, measured.size) ?? observedOutline(input, `file is ${measured.size} bytes, above ${settings.jevMaxBytes}; outline from the read tool's output`, settings, measured.size);
	const binary = binaryRule(input.path, measured.text, measured.size);
	if (binary !== undefined) return binary;
	return selectPassages(input, measured.text, measured.size, jev, settings);
}

/** Range rule: a small observed output, the exact explicit full read, or a bounded `limit` skips the guard. */
export function rangeRule(input: GuardInput, settings: ReadGuardSettings): GuardDecision | undefined {
	const observed = input.observed;
	if (observed !== undefined && splitLines(observed.text).length <= settings.maxLines && Buffer.byteLength(observed.text) <= settings.maxBytes) {
		return { action: "pass", why: "small output" };
	}
	const { offset, limit } = input;
	if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 0) return undefined;
	if (offset === 1) {
		let lineCount: number | undefined;
		if (observed !== undefined) lineCount = observed.totalLines ?? splitLines(observed.text).length;
		else {
			try {
				lineCount = splitLines(readFileSync(input.absolute, "utf8")).length;
			} catch {
				lineCount = undefined;
			}
		}
		if (lineCount !== undefined && limit >= lineCount) {
			return { action: "pass", why: "explicit full read", record: { path: input.path, verdict: "explicit-full-read", offset, limit } };
		}
	}
	if (limit <= settings.maxLines) return { action: "pass", why: "bounded range" };
	return undefined;
}

/** A file measured on this host: small enough to pass, too big (with its text), or not measurable here. */
export type Measured =
	| { readonly kind: "pass"; readonly why: string }
	| { readonly kind: "large"; readonly text: string; readonly size: number }
	| { readonly kind: "too-large"; readonly head: string; readonly size: number };

/** Measures the file on this host. */
export async function measureFile(absolute: string, settings: ReadGuardSettings): Promise<Measured> {
	let size: number;
	try {
		const info = await stat(absolute);
		if (!info.isFile()) return { kind: "pass", why: "not a file" };
		size = info.size;
	} catch {
		return { kind: "pass", why: "not measurable" };
	}
	if (size > settings.jevMaxBytes) {
		const handle = await open(absolute, "r");
		try {
			const { buffer, bytesRead } = await handle.read(Buffer.alloc(8192), 0, 8192, 0);
			return { kind: "too-large", head: buffer.subarray(0, bytesRead).toString("utf8"), size };
		} finally {
			await handle.close();
		}
	}
	const text = await readFile(absolute, "utf8");
	// Count lines only for files small in bytes; a big file is guarded on bytes alone.
	if (size <= settings.maxBytes && splitLines(text).length <= settings.maxLines) return { kind: "pass", why: "small file" };
	return { kind: "large", text, size };
}

/** An outline built from what the read tool returned, for when the file itself cannot be read here; never the text. */
export function observedOutline(input: GuardInput, why: string, settings: ReadGuardSettings, size?: number): GuardDecision {
	const observed = input.observed ?? { text: "" };
	const lines = splitLines(observed.text);
	const entries = outline(lines);
	const totalLines = observed.totalLines ?? lines.length;
	const bytes = size ?? observed.totalBytes ?? Buffer.byteLength(observed.text);
	const rows = entries.slice(0, settings.outlineEntries).map((e) => `  L${e.line}  ${e.text}`);
	const text = [
		`Read guard: ${input.path} is about ${totalLines} lines, ${bytes} bytes. Its text was not returned (${why}).`,
		`Read exactly what you need with read offset=<line> limit=<count>, at most ${settings.maxLines} lines at a time.`,
		"",
		`Outline of the part the read tool returned (lines 1-${lines.length}, ${entries.length} headings and symbols):`,
		...(rows.length > 0 ? rows : ["  (no headings or top-level symbols found)"]),
	].join("\n");
	return { action: "replace", text, record: { path: input.path, lines: totalLines, bytes, verdict: "outline-only", why, source: "observed-output" } };
}

/** Binary rule: what the guard does with a large file that is not text. */
export function binaryRule(path: string, text: string, size: number): GuardDecision | undefined {
	if (!text.slice(0, 8192).includes("\u0000")) return undefined;
	const hash = sha256(text);
	const note = `Read guard: ${path} is a binary file, ${size} bytes (sha256 ${hash.slice(0, 16)}), so its text was not returned. Inspect it with bash, for example: file ${path}; xxd -l 256 ${path}.`;
	return { action: "replace", text: note, record: { path, bytes: size, sha256: hash, verdict: "binary-not-shown" } };
}

/** Outline plus the passages JEV picks for the stated reason. */
async function selectPassages(input: GuardInput, text: string, size: number, jev: JevSelect | undefined, settings: ReadGuardSettings): Promise<GuardDecision> {
	const lines = splitLines(text);
	const hash = sha256(text);
	const entries = outline(lines);
	const head = outlineText(input.path, lines, size, hash, entries, settings);
	const record: Record<string, unknown> = { path: input.path, lines: lines.length, bytes: size, sha256: hash, outline_entries: entries.length };
	const reason = input.reason?.trim();
	if (reason === undefined || reason.length === 0) {
		return { action: "replace", text: `${head}\n\nNo stated reason was found for this read, so no passages were selected.`, record: { ...record, verdict: "outline-only", why: "no stated reason" } };
	}
	if (jev === undefined || size > settings.jevMaxBytes) {
		const why = jev === undefined ? "no JEV client" : `file above ${settings.jevMaxBytes} bytes, not sent to JEV`;
		return { action: "replace", text: `${head}\n\nPassages not selected: ${why}.`, record: { ...record, verdict: "outline-only", why } };
	}
	const wins = windows(lines, entries);
	const document = wins.map((w) => `[${w.id} lines ${w.start}-${w.end}]\n${lines.slice(w.start - 1, w.end).join("\n")}`).join("\n");
	const criteria = Object.fromEntries([...wins.map((w) => [w.id, w.label] as const), ["none", "None of these windows addresses the query."]]);
	let answers: JevAnswers;
	try {
		answers = await jev({ source: { path: input.path, document }, query: reason }, criteria, AbortSignal.any([...(input.signal ? [input.signal] : []), AbortSignal.timeout(settings.jevTimeoutMs)]));
	} catch (error) {
		const why = error instanceof Error ? error.message : String(error);
		return { action: "replace", text: `${head}\n\nPassages not selected: JEV did not answer (${why}).`, record: { ...record, verdict: "outline-only", why: `jev: ${why}` } };
	}
	const jevRecord = { request_id: answers.requestId, where: answers.where.choice, exists: answers.exists, query: reason };
	if (answers.where.choice === "none" || answers.exists < EXISTS_THRESHOLD) {
		return {
			action: "replace",
			text: `${head}\n\nJEV found no passage that addresses: "${reason}" (answer-exists ${answers.exists.toFixed(2)}).`,
			record: { ...record, verdict: "outline-only", why: "jev found none", jev: jevRecord },
		};
	}
	const ranked = wins
		.map((w) => ({ w, p: answers.where.probabilities[w.id] ?? (w.id === answers.where.choice ? 1 : 0) }))
		.filter(({ w, p }) => w.id === answers.where.choice || p >= PASSAGE_PROBABILITY_FLOOR)
		.sort((a, b) => b.p - a.p || a.w.start - b.w.start)
		.slice(0, settings.topK);
	const parts = quotePassages(lines, ranked, settings);
	return {
		action: "replace",
		text: `${head}\n\nPassages JEV picked for: "${reason}" (answer-exists ${answers.exists.toFixed(2)}; advisory, not exhaustive):\n\n${parts.join("\n\n")}`,
		record: { ...record, verdict: "outline-and-passages", passages: ranked.map(({ w, p }) => ({ start: w.start, end: w.end, probability: p })), jev: jevRecord },
	};
}

/** Quotes picked windows up to `quoteLines` lines in all; the rest are named by range. */
export function quotePassages(lines: readonly string[], ranked: ReadonlyArray<{ readonly w: Window; readonly p: number }>, settings: ReadGuardSettings): string[] {
	const parts: string[] = [];
	let quoted = 0;
	for (const { w, p } of ranked) {
		const span = w.end - w.start + 1;
		const room = settings.quoteLines - quoted;
		const head = `Lines ${w.start}-${w.end} (JEV ${p.toFixed(2)})`;
		if (room <= 0) {
			parts.push(`${head}: read offset=${w.start} limit=${span}`);
			continue;
		}
		const shown = Math.min(span, room);
		quoted += shown;
		const last = w.start + shown - 1;
		const body = lines.slice(w.start - 1, last).map((l, i) => `${String(w.start + i).padStart(6)}  ${l}`).join("\n");
		if (shown === span) parts.push(`${head}:\n${body}`);
		else parts.push(`${head}: quoted ${w.start}-${last} below; read offset=${last + 1} limit=${w.end - last} for the rest\n${body}`);
	}
	return parts;
}

export type Post = (url: string, body: string, signal?: AbortSignal) => Promise<{ status: number; text: string }>;

const defaultPost: Post = async (url, body, signal) => {
	const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal });
	return { status: response.status, text: await response.text() };
};

/** Answers keyed by question id, as the broker returns them. */
export type BrokerAnswers = Readonly<Record<string, Readonly<Record<string, unknown>> | undefined>>;

/** One broker `jev.evaluate` call with any question set; rejects when the broker refuses or returns no answers. Shared by the read guard and the tool gate. */
export function brokerEvaluate(post: Post = defaultPost, url = JEV_BROKER_URL) {
	return async (requestId: string, state: Record<string, unknown>, questions: Record<string, unknown>, signal?: AbortSignal): Promise<BrokerAnswers> => {
		const response = await post(url, JSON.stringify({ schema: "admin-capability-broker.request.v1", request_id: requestId, operation: "jev.evaluate", state, questions }), signal);
		let parsed: { status?: unknown; state?: unknown; reason?: unknown; result?: { answers?: BrokerAnswers } };
		try {
			parsed = JSON.parse(response.text);
		} catch {
			throw new Error(`broker answered status ${response.status} with a body that is not JSON`);
		}
		if (parsed.status !== "OK") throw new Error(`broker refused (${String(parsed.state ?? "no state")}): ${String(parsed.reason ?? "no reason given")}`);
		if (parsed.result?.answers === undefined) throw new Error("broker answered OK with no answers");
		return parsed.result.answers;
	};
}

/** The broker envelope the ask-jev mod sends (`admin-capability-broker.request.v1`, `jev.evaluate`). */
export function brokerJev(post: Post = defaultPost, url = JEV_BROKER_URL): JevSelect {
	const evaluate = brokerEvaluate(post, url);
	let serial = 0;
	return async (state, criteria, signal) => {
		const requestId = `read-guard-${Date.now()}-${++serial}`;
		const questions = {
			where: { type: "choice", instructions: "Which window in source.document best answers query? Choose none if no window addresses it.", criteria },
			exists: {
				type: "noul",
				instructions: "Does source.document contain information that addresses query?",
				criteria: { true: "At least one window states or directly implies relevant information.", false: "No window addresses the query." },
			},
		};
		const answers = await evaluate(requestId, state, questions, signal);
		const where = answers.where;
		const exists = answers.exists;
		if (where?.type !== "choice" || typeof where.choice !== "string" || exists?.type !== "noul" || typeof exists.noul !== "number") {
			throw new Error("broker answered OK without a valid where/exists answer");
		}
		return { requestId, where: { choice: where.choice, probabilities: (where.probabilities ?? {}) as Record<string, number> }, exists: exists.noul };
	};
}

/** The text of the assistant message that made this call: the agent's stated reason for the read. */
export function statedReason(model: readonly unknown[] | undefined, callId: string): string | undefined {
	for (const message of model ?? []) {
		const m = message as { role?: unknown; content?: unknown };
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		const parts = m.content as Array<{ type?: unknown; text?: unknown; id?: unknown }>;
		if (!parts.some((p) => p.type === "toolCall" && p.id === callId)) continue;
		const text = parts
			.filter((p) => p.type === "text" && typeof p.text === "string")
			.map((p) => String(p.text))
			.join("\n")
			.trim();
		return text.length > 0 ? text.slice(0, 2000) : undefined;
	}
	return undefined;
}

/** The entries page reader the reason lookup needs (a subset of the hook's `api`). */
export type EntryPages = Pick<HookApi, "entries">;

/** Most entries scanned for the calling assistant entry. */
const REASON_SCAN_LIMIT = 64;

/** Finds the agent's stated reason for call `callId`, paging back to the newest assistant entry. */
export async function findReason(api: EntryPages, callId: string, context: Parameters<EntryPages["entries"]>[3]): Promise<string | undefined> {
	try {
		let cursor: Cursor | undefined;
		let scanned = 0;
		while (scanned < REASON_SCAN_LIMIT) {
			const page = await api.entries({ order: "descending" }, Math.min(8, REASON_SCAN_LIMIT - scanned), cursor, context);
			for (const entry of page.items.slice(0, REASON_SCAN_LIMIT - scanned)) {
				scanned++;
				if (!(entry.model ?? []).some((m) => m.role === "assistant")) continue;
				return statedReason(entry.model, callId);
			}
			if (page.next === undefined || page.items.length === 0) return undefined;
			cursor = page.next;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

/** The path the guard measures on this host for a read argument. */
export function localPath(path: string, cwd: string): string {
	const spaced = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
	let normalized = spaced.startsWith("@") ? spaced.slice(1) : spaced;
	if (normalized === "~") normalized = homedir();
	else if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) normalized = join(homedir(), normalized.slice(2));
	else if (normalized.startsWith("file://")) {
		try {
			normalized = fileURLToPath(normalized);
		} catch {
			// Kept as an ordinary path, as the read tool does.
		}
	}
	return existingVariant(isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized));
}

/** The first spelling of `resolved` that exists, tried in the read tool's order; else `resolved`. */
function existingVariant(resolved: string): string {
	const variants = [
		resolved,
		resolved.replace(/ (AM|PM)\./gi, "\u202F$1."),
		resolved.normalize("NFD"),
		resolved.replace(/'/g, "\u2019"),
		resolved.normalize("NFD").replace(/'/g, "\u2019"),
	];
	for (const variant of new Set(variants)) if (existsSync(variant)) return variant;
	return resolved;
}

/** A tool call as the guard reads it. */
export type GuardedCall = { readonly name: string; readonly id: string; readonly arguments?: unknown; readonly parent?: unknown };

/** A tool result as the guard reads and rewrites it. */
export type GuardedResult = {
	readonly output?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
	readonly structuredOutput?: unknown;
	readonly isError?: boolean;
	readonly details?: unknown;
	readonly diagnostics?: ReadonlyArray<{ readonly severity: string; readonly code?: string; readonly message: string }>;
};

/**
 * Whether this afterTool call is one the guard measures. Nested (code-mode) calls, with `call.parent` set, are guarded
 * too: their caller receives `structuredOutput`, which a replaced result carries as the guard text.
 */
export function isGuardedCall(call: GuardedCall, result: GuardedResult): boolean {
	if (call.name !== "read" || result.isError === true) return false;
	if ((result.output ?? []).some((part) => part.type !== "text")) return false;
	return typeof (call.arguments as { path?: unknown } | undefined)?.path === "string";
}

/** What the read tool returned, for fallbacks. */
export function observedRead(result: GuardedResult): ObservedRead {
	const text = (result.output ?? []).map((part) => part.text ?? "").join("");
	const truncation = (result.details as { truncation?: { totalLines?: unknown; totalBytes?: unknown } } | undefined)?.truncation;
	return {
		text,
		...(typeof truncation?.totalLines === "number" ? { totalLines: truncation.totalLines } : {}),
		...(typeof truncation?.totalBytes === "number" ? { totalBytes: truncation.totalBytes } : {}),
	};
}

/** The result the hook returns for a decision: `undefined` keeps the read tool's result as it is. */
export function applyDecision<R extends GuardedResult>(result: R, decision: GuardDecision): R | undefined {
	if (decision.action === "pass") {
		if (decision.record === undefined) return undefined;
		return { ...result, details: { ...(result.details as object | undefined), readGuard: decision.record } };
	}
	const diagnostics = (result.diagnostics ?? []).filter((d) => d.code !== "truncated" && !d.message.includes("Use offset="));
	return { ...result, output: [{ type: "text", text: decision.text }], structuredOutput: decision.text, details: { readGuard: decision.record }, diagnostics };
}

export type ReadGuardOptions = { readonly cwd: string; readonly jev?: JevSelect; readonly settings?: ReadGuardSettings };

/** The Durable extension: an afterTool hook on `read`. */
export function createReadGuardExtension(options: ReadGuardOptions): Extension {
	const settings = options.settings ?? DEFAULT_SETTINGS;
	return defineExtension({
		name: "throughline-read-guard",
		hooks: [
			hook(ToolTask, {
				afterTool: async (call, result, api, context) => {
					if (!isGuardedCall(call, result)) return undefined;
					const args = call.arguments as { path: string; offset?: unknown; limit?: unknown };
					const reason = await findReason(api, call.id, context);
					const input: GuardInput = { path: args.path, absolute: localPath(args.path, options.cwd), offset: args.offset, limit: args.limit, reason, observed: observedRead(result), signal: context.abortSignal };
					let decision: GuardDecision;
					try {
						decision = await guardRead(input, options.jev, settings);
					} catch (error) {
						decision = observedOutline(input, `read guard error: ${error instanceof Error ? error.message : String(error)}`, settings);
					}
					return applyDecision(result, decision) as typeof result | undefined;
				},
			}),
		],
	});
}
