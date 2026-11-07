// JEV levels 8-10 as three agent tools, with no engine dependency, so the stock Pi extension, the Durable agent
// program and the tests all run this same code.
//
// Built from IndyDevDan's ask-jev-file.ts (8), ask-jev-files.ts (9) and ask-jev.ts (10), keeping only what fits
// Ryan's system:
//   kept    - code reads the files and sends {path, content}; the agent gets typed answers, never the text (8);
//           - many files, one JEV call per file, run 16 at a time; directories pruned of node_modules, .git,
//             .sessions, dist, build, coverage and .pi (9);
//           - the agent writes its own typed questions against named fields (10).
//   dropped - the three per-type level-8 tools (one tool takes noul, choice and score questions together);
//           - the 240,000-character and 255-file caps (the tower broker turns long context on by itself);
//           - level 10's `command` field, which ran a shell command through a bash gate (no raw shell wrapper);
//           - questions passed as a JSON string (typed objects, checked by the shared client before sending);
//           - the TYPESAFE_API_KEY / OPENROUTER_API_KEY client (the credential-free tower broker answers instead).
// The client (client.ts) is the ask-jev 0.3.6 shared core, copied unchanged.

import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { checkQuestions, evaluate, type JevResult, type Post, type Questions, type Usage } from "./client.ts";

export type Host = {
	/** Sends one request body to the broker. Tests pass a stub; live use passes fetch. */
	post: Post;
	/** The agent's working directory; relative paths resolve against it. */
	cwd: string;
};

/** Directories level 9 never walks into (Dan's prune list). */
export const PRUNED_DIRECTORIES = new Set(["node_modules", ".git", ".sessions", "dist", "build", "coverage", ".pi"]);
/** Level 9 runs this many file calls at once (Dan's concurrency). */
export const FILE_CONCURRENCY = 16;
/** Default code threshold for listing the files whose noul answer counts as yes. */
export const DEFAULT_THRESHOLD = 0.5;

const QUESTION_ITEM = {
	type: "object",
	properties: {
		type: { type: "string", enum: ["noul", "choice", "score"] },
		instructions: { type: "string" },
		criteria: {},
	},
	required: ["type", "instructions"],
};
const QUESTIONS_SCHEMA = {
	type: "object",
	description:
		"Map of your own question ids to {type: noul|choice|score, instructions, criteria}. Ids are never sent to the model: put the whole question in instructions and name the field it reads.",
	additionalProperties: QUESTION_ITEM,
};
const LONG_CONTEXT = {
	type: "boolean",
	description: "Force the 262k context. The tower broker also turns it on by itself when the input passes the default.",
};
const ADVISORY =
	"Answers are advisory: they never grant a permission, prove that tests ran, or replace reading a source you will cite.";

export type ToolSpec = { name: string; label: string; description: string; inputSchema: Record<string, unknown> };

export const TOOL_SPECS: readonly ToolSpec[] = [
	{
		name: "ask_jev_file",
		label: "Ask JEV about a file",
		description: [
			"Ask JEV, a fast and inexpensive decision model, typed questions about one file without reading the file into your context.",
			"Code reads the file and sends state {file: {path, content}}; you get back the answers, the model, its token usage and the file's sha256, never the text.",
			"Write each question against `file.content` and ask whether a condition is present: noul for yes or no (the answer is the probability of yes), choice for one of named options (add a `none` option when nothing may fit), score for an ordered scale of 2 to 10 levels.",
			"Use the read tool instead when you need the code itself, to edit or quote it. Exact lookups (does a string appear, how many lines) belong to grep, not here.",
			ADVISORY,
		].join(" "),
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string", description: "The file, absolute or relative to the working directory." },
				questions: QUESTIONS_SCHEMA,
				long_context: LONG_CONTEXT,
			},
			required: ["path", "questions"],
		},
	},
	{
		name: "ask_jev_files",
		label: "Ask JEV about many files",
		description: [
			"Ask the same typed JEV questions about many files, one call per file, 16 at a time, without reading any file into your context.",
			"paths takes files and directories; directories are walked, skipping node_modules, .git, .sessions, dist, build, coverage and .pi, and binary files are listed as skipped.",
			"Each file is sent as state {file: {path, content}}; write questions against `file.content`. You get back per-file answers and sha256, the model, total usage, and for each noul question the files at or above `threshold` (default 0.5).",
			ADVISORY,
		].join(" "),
		inputSchema: {
			type: "object",
			properties: {
				paths: { type: "array", items: { type: "string" }, minItems: 1, description: "Files and directories." },
				questions: QUESTIONS_SCHEMA,
				threshold: { type: "number", minimum: 0, maximum: 1, description: "Noul probability that counts as yes in the per-question file lists." },
				long_context: LONG_CONTEXT,
			},
			required: ["paths", "questions"],
		},
	},
	{
		name: "ask_jev",
		label: "Ask JEV",
		description: [
			"Ask many independent typed JEV questions in one call about state you supply and, optionally, files code reads for you.",
			"Prefer it over reasoning it out yourself when you need a classification, a risk score, or a yes or no with a confidence. Give it paths instead of pasting content.",
			"The model sees {state: <your state>, files: [{path, content}]}; write questions against `state.<field>` or `files`. You get back answers, the model, usage, each file's sha256 and the state's sha256, never the state or the files.",
			"Code owns any dependent follow-up call and every action taken on the answers.",
			ADVISORY,
		].join(" "),
		inputSchema: {
			type: "object",
			properties: {
				state: { description: "Any JSON value: the record the questions are about." },
				paths: { type: "array", items: { type: "string" }, description: "Files code reads and adds to state as files[]." },
				questions: QUESTIONS_SCHEMA,
				long_context: LONG_CONTEXT,
			},
			required: ["questions"],
		},
	},
];

export type Source = { path: string; chars: number; bytes: number; sha256: string };
export type ToolOutput = { ok: boolean; [key: string]: unknown };

function sha256(data: string | Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

function requestId(tool: string): string {
	return `pi-${tool}-${randomUUID()}`;
}

async function readText(host: Host, path: string): Promise<{ source: Source; content: string } | { skip: string; path: string }> {
	const real = await realpath(isAbsolute(path) ? path : resolve(host.cwd, path));
	const bytes = await readFile(real);
	if (bytes.includes(0)) return { skip: "binary file (contains a NUL byte)", path: real };
	const content = bytes.toString("utf8");
	return { source: { path: real, chars: content.length, bytes: bytes.length, sha256: sha256(bytes) }, content };
}

/** Files under the given paths; directories are walked without entering the pruned names. Order is stable. */
export async function expandPaths(host: Host, paths: readonly string[]): Promise<string[]> {
	const out: string[] = [];
	const seen = new Set<string>();
	const walk = async (path: string): Promise<void> => {
		const real = await realpath(path);
		if (seen.has(real)) return;
		seen.add(real);
		const info = await stat(real);
		if (info.isFile()) {
			out.push(real);
			return;
		}
		if (!info.isDirectory()) return;
		const entries = (await readdir(real, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (entry.isDirectory() && PRUNED_DIRECTORIES.has(entry.name)) continue;
			await walk(join(real, entry.name));
		}
	};
	for (const path of paths) await walk(isAbsolute(path) ? path : resolve(host.cwd, path));
	return out;
}

function questionsFrom(args: Record<string, unknown>): { ok: true; questions: Questions } | { ok: false; reason: string } {
	const questions = args.questions;
	if (!questions || typeof questions !== "object" || Array.isArray(questions)) {
		return { ok: false, reason: "questions is required: a map of your ids to {type, instructions, criteria}" };
	}
	const problems = checkQuestions(questions as Questions);
	if (problems.length > 0) return { ok: false, reason: problems.join("; ") };
	return { ok: true, questions: questions as Questions };
}

function answered(result: JevResult & { ok: true }) {
	return {
		request_id: result.requestId,
		model: result.model,
		answers: result.answers,
		usage: result.usage,
		attempts: result.attempts,
		duration_ms: result.durationMs,
		long_context: result.longContext,
	};
}

async function askFile(host: Host, args: Record<string, unknown>): Promise<ToolOutput> {
	if (typeof args.path !== "string" || args.path.trim() === "") return { ok: false, reason: "path is required: the file to ask about" };
	const q = questionsFrom(args);
	if (!q.ok) return { ok: false, reason: q.reason };
	const read = await readText(host, args.path);
	if ("skip" in read) return { ok: false, path: read.path, reason: read.skip };
	const result = await evaluate(host.post, {
		requestId: requestId("ask_jev_file"),
		state: { file: { path: read.source.path, content: read.content } },
		questions: q.questions,
		...(args.long_context === true ? { long_context: true } : {}),
	});
	if (!result.ok) return { ok: false, source: read.source, request_id: result.requestId, reason: result.reason };
	return { ok: true, source: read.source, ...answered(result), note: "Advisory answers from JEV. Read the file before you edit or quote it." };
}

async function inPool<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const lane = async (): Promise<void> => {
		while (next < items.length) {
			const index = next++;
			results[index] = await work(items[index] as T);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
	return results;
}

async function askFiles(host: Host, args: Record<string, unknown>): Promise<ToolOutput> {
	const paths = args.paths;
	if (!Array.isArray(paths) || paths.length === 0 || !paths.every((p) => typeof p === "string" && p.trim() !== "")) {
		return { ok: false, reason: "paths is required: a nonempty list of files and directories" };
	}
	const q = questionsFrom(args);
	if (!q.ok) return { ok: false, reason: q.reason };
	const threshold = typeof args.threshold === "number" && args.threshold >= 0 && args.threshold <= 1 ? args.threshold : DEFAULT_THRESHOLD;
	let files: string[];
	try {
		files = await expandPaths(host, paths as string[]);
	} catch (error) {
		return { ok: false, reason: `could not list paths: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (files.length === 0) return { ok: false, reason: "no files found under paths" };

	const perFile = await inPool(files, FILE_CONCURRENCY, async (file) => {
		const read = await readText(host, file);
		if ("skip" in read) return { path: read.path, ok: false as const, skipped: read.skip };
		const result = await evaluate(host.post, {
			requestId: requestId("ask_jev_files"),
			state: { file: { path: read.source.path, content: read.content } },
			questions: q.questions,
			...(args.long_context === true ? { long_context: true } : {}),
		});
		if (!result.ok) return { path: read.source.path, ok: false as const, source: read.source, reason: result.reason };
		return { path: read.source.path, ok: true as const, source: read.source, ...answered(result) };
	});

	const usage: Usage = { input_tokens: 0, output_tokens: 0 };
	const models = new Set<string>();
	const atOrAbove: Record<string, string[]> = {};
	for (const id of Object.keys(q.questions)) if (q.questions[id]?.type === "noul") atOrAbove[id] = [];
	for (const entry of perFile) {
		if (!entry.ok) continue;
		usage.input_tokens += entry.usage.input_tokens;
		usage.output_tokens += entry.usage.output_tokens;
		models.add(entry.model);
		for (const [id, answer] of Object.entries(entry.answers)) {
			if (answer.type === "noul" && answer.noul >= threshold) atOrAbove[id]?.push(entry.path);
		}
	}
	const failed = perFile.filter((entry) => !entry.ok);
	return {
		ok: failed.length === 0,
		files: perFile,
		file_count: perFile.length,
		answered: perFile.length - failed.length,
		failed: failed.map((entry) => entry.path),
		models: [...models],
		usage,
		threshold,
		at_or_above_threshold: atOrAbove,
		note: "Advisory answers from JEV, one call per file. A failed or skipped file is listed, never dropped.",
	};
}

async function ask(host: Host, args: Record<string, unknown>): Promise<ToolOutput> {
	const q = questionsFrom(args);
	if (!q.ok) return { ok: false, reason: q.reason };
	const paths = args.paths ?? [];
	if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string" && p.trim() !== "")) {
		return { ok: false, reason: "paths must be a list of file paths" };
	}
	if (args.state === undefined && paths.length === 0) return { ok: false, reason: "give state, paths, or both: the questions need something to read" };
	const sources: Source[] = [];
	const files: Array<{ path: string; content: string }> = [];
	for (const path of paths as string[]) {
		const read = await readText(host, path);
		if ("skip" in read) return { ok: false, path: read.path, reason: read.skip };
		sources.push(read.source);
		files.push({ path: read.source.path, content: read.content });
	}
	const state = { ...(args.state === undefined ? {} : { state: args.state }), ...(files.length > 0 ? { files } : {}) };
	const stateHash = args.state === undefined ? null : sha256(JSON.stringify(args.state));
	const result = await evaluate(host.post, {
		requestId: requestId("ask_jev"),
		state,
		questions: q.questions,
		...(args.long_context === true ? { long_context: true } : {}),
	});
	if (!result.ok) return { ok: false, sources, state_sha256: stateHash, request_id: result.requestId, reason: result.reason };
	return { ok: true, sources, state_sha256: stateHash, ...answered(result), note: "Advisory answers from JEV. Code owns any follow-up call and every action." };
}

/** Runs one of the three tools. Never throws: a failure comes back as ok:false with a reason. */
export async function runJevTool(name: string, args: unknown, host: Host): Promise<ToolOutput> {
	const record = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
	try {
		if (name === "ask_jev_file") return await askFile(host, record);
		if (name === "ask_jev_files") return await askFiles(host, record);
		if (name === "ask_jev") return await ask(host, record);
		return { ok: false, reason: `unknown JEV tool ${name}` };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

/** The broker post for live use: Node's fetch, nothing else. No credential is read or sent. */
export const fetchPost: Post = async (url, body) => {
	const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
	return { status: response.status, text: await response.text() };
};
