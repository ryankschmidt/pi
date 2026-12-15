// Tools that shipped components offer, as native Durable tools: one loader for every such component, so a new tool
// needs no new file in this program. A component offers tools by shipping `pi-tools.mjs` in its folder, exporting
//   piTools    [{ name, description, parameters (a JSON Schema object), readOnly, deferred? }]
//   runPiTool  (name, args, { cwd, signal, callId, store, conversation }) => { text, isError? }
//   (a component that offers only hooks exports neither; it must then export at least one of the hooks below)
//   piFiles    (optional) the other files of the component pi-tools.mjs needs, as paths inside its folder
//   piWatch    (optional) absolute paths outside the folder whose change makes the component's tools out of date
//              (agent-instruments names the ryan launcher, which every engine install rewrites, for ryan_commands)
//   piBeforeRequest (optional) (facts, {signal}) => {append:string} | undefined. See request-hooks.ts.
//   piAfterTool (optional) (call, result, ctx) => { append? } | undefined: text to add to a top-level tool call's result
//   piAfterRun  (optional) (run, ctx) => unknown: what a finished run did, as plain steps, for the component to record
// Hooks from shipped components (added Nov 29, 2026, for image-notes): the two hook exports arrive the way tools do, so
// a component that needs to see a tool's result or a finished run ships them and nothing in this program changes. The
// program installs one `afterTool` hook on ToolTask and one `afterRun` hook on GenerationTask for all of them:
//   afterTool  for a call the model made (not a nested one), the component gets the tool's name, arguments and call id,
//              the result's text, how many images it holds and whether it failed, and the conversation's working
//              folder; text it returns is added to the result before the result is committed, so it is stored with the
//              call and a replay or a fork shows the same text;
//   afterRun   a run's end asks for one task, `tool-modules.after-run`, whose input is the run's first and last entry. The
//              task reads those entries from the store, turns them into plain steps ({kind: "call", id, name, input, at,
//              who}, {kind: "result", id, text}, {kind: "text", text, at, who}), and gives each component
//              { session, cwd, steps }. A program killed while the task runs starts it again after the restart: a
//              component's afterRun must be safe to run twice for one run. The run waits for the task, so each
//              component gets at most AFTER_RUN_LIMIT_MS; one that throws or takes longer costs only its own record.
// A hook that throws is caught and logged; it never costs the call's result or the run.
// The program loads each component's pi-tools.mjs from the folder Ship Warden ships it to (shipped.ts) when it starts.
// When one of the paths it loaded from (`watched`: each pi-tools.mjs, its piFiles and its piWatch) changes,
// `watchToolModules` tells it, and it loads every module again (`fresh`: a new import of each pi-tools.mjs, with the
// files it required dropped from Node's require cache) and installs the new extension in the old one's place. Durable
// keeps tools by name, so every conversation gets the new tools from its next request, with no restart: "Extensions and
// tools are passed as objects and stored by name, so a stored name outlives its code" and "a change applies from the
// next request" (pi-durable README). A module is reloaded whole only when it is one file or requires its other files;
// a relative ES import inside it would keep its first copy (every shipped component today is one bundled file or uses
// createRequire). Ryan, Dec 7, 2026, on the ryan command list in the tool list: "an easy way to update it when as the
// commands grow so its not constantly stale", and on a restart instead: "It should reload for agents." A component that does not load or breaks the contract never stops the agent:
// it starts without that component's tools and says why. `ryan ship check durable` and `ryan ship status durable` run
// `toolModule`, the loader the start uses, on every shipped component (component-check.ts).
//
// `readOnly: true` means approvals pass the tool as they pass `read`, and Durable may run it again after a restart
// (`replay: "safe"`). A tool that writes is asked about and is not run again: a call a restart cut off ends with
// Durable's interrupted error. `callId` is the same on a rerun, for a component that sends it on as a request id.
// Nothing is kept in this process: a call's state is the tool task Durable stores.
// `store` and `conversation` say which conversation the call is for: the store's folder and the conversation's number,
// the pair every command the agent runs gets as PI_DURABLE_STORE and PI_DURABLE_CONVERSATION (setup.ts). A shipped tool
// runs inside this process, whose own environment names neither and which serves every conversation of its store, so
// the call is the only place a tool can learn them (ask-jev keeps them with each answer). Both are absent when the
// loader was given no store (`ryan ship check durable`, a test).
//
// image-tools.ts and live-ledger.ts are the earlier form (a loader and an installer block per component); they stay
// until they are moved onto this one.

import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, isAbsolute, join, normalize, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import { compile, type JsonSchema } from "@earendil-works/pi-schema";
import {
	AgentDoc,
	defineExtension,
	defineTask,
	defineTool,
	type EntryId,
	type EntryRecord,
	type Extension,
	GenerationTask,
	hook,
	hookTask,
	type ToolExecutionApi,
	type ToolRegistration,
	ToolTask,
} from "@earendil-works/pi-durable";
import { requestHook, type BeforeRequest } from "./request-hooks.ts";
import { TOOL_FEATURES } from "./shipped.ts";

/** The file a shipped component offers its tools in. */
export const TOOL_MODULE_FILE = "pi-tools.mjs";
export const EXTENSION_NAME = "tool-modules";
/** The run-end task's name; defined in every form of the extension, so a store holding one always finds it. */
export const AFTER_RUN_TASK = "tool-modules.after-run";
/** How long one component's afterRun may hold a run's end: the run waits for its task. */
export const AFTER_RUN_LIMIT_MS = 30_000;
/** How often a running program looks at the paths its tool modules were loaded from. */
export const WATCH_EVERY_MS = 30_000;

type RunRange = { first: number; last: number };
type AfterRunCaller = (range: RunRange, runtime: { conversationId: unknown; entries: (...args: never[]) => unknown; snapshot: (...args: never[]) => unknown }, context: Context) => Promise<void>;
const done = { status: "terminal", outcome: { status: "completed", result: null } } as const;
/** The run-end task: `call` records the run; with no component to give it to, it ends at once. */
function afterRunTask(call: AfterRunCaller | undefined) {
	return defineTask<RunRange, { phase: "record" }, null>({
		name: AFTER_RUN_TASK,
		version: 1,
		initial: () => ({ phase: "record" }),
		phases: {
			record: async (running, runtime, context) => {
				if (call !== undefined) await call(running.input, runtime as never, context);
				return runtime.commit(() => done, context);
			},
		},
		abort: async (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }) as const, context),
	});
}

/** The extension with no tools: what holds the modules' place in the registry until they are loaded. */
export const NO_TOOL_MODULES: Extension = defineExtension({ name: EXTENSION_NAME, tasks: [afterRunTask(undefined)] });
/** ThroughLine's own tools arrive under this prefix (throughline-extensions.ts); a component may not take a name in it. */
const THROUGHLINE_PREFIX = "throughline__";
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

type RunPiTool = (name: string, args: unknown, ctx: { cwd: string; signal: AbortSignal | undefined; callId: string; store?: string; conversation?: number }) => Promise<unknown>;
/** What a component's piAfterTool is given, and may answer. */
export type AfterTool = (
	call: { name: string; arguments: Record<string, unknown>; callId: string },
	result: { text: string; images: number; isError: boolean },
	ctx: { cwd: string },
) => Promise<{ append?: unknown } | undefined>;
/** One step of a finished run, as a component's piAfterRun is given it. */
export type RunStep =
	| { kind: "call"; id: string; name: string; input: Record<string, unknown>; at: string; who: string }
	| { kind: "result"; id: string; text: string }
	| { kind: "text"; text: string; at: string; who: string };
export type AfterRun = (run: { session: string; cwd: string; steps: RunStep[] }, ctx: { signal: AbortSignal | undefined }) => Promise<unknown>;

/** One component's tools as this program runs them. */
export type ToolModule = {
	tools: ToolRegistration[];
	/** The names approvals pass like read. */
	readOnly: string[];
	/** What an install pins of the component: pi-tools.mjs, then its piFiles. */
	files: string[];
	/** Its hook exports, when it offers them. */
	beforeRequest?: BeforeRequest;
	afterTool?: AfterTool;
	afterRun?: AfterRun;
	/** Absolute paths whose change makes these tools out of date: pi-tools.mjs, its piFiles, then its piWatch. */
	watch: string[];
};

/**
 * The tools the component folder `dir` offers, or why it offers none. Loading the file, checking what it exports and
 * building the tools sit inside one boundary: whatever the copy does wrong becomes a reason, never a thrown error at
 * start. A failure while a tool runs stays that tool call's failure.
 */
export async function toolModule(dir: string, defaultCwd: string, storeDir?: string, fresh?: string): Promise<ToolModule | string> {
	const file = join(dir, TOOL_MODULE_FILE);
	if (!existsSync(file)) return `no installed copy at ${file}`;
	let exports: Record<string, unknown>;
	try {
		if (fresh !== undefined) forgetRequired(dir);
		// A dynamic import on purpose: the copy lives outside this program's source and its absence must not stop the start.
		// A reload imports it under a new address, since Node keeps every module it imported under its address.
		exports = (await import(`${pathToFileURL(file).href}${fresh === undefined ? "" : `?loaded=${encodeURIComponent(fresh)}`}`)) as Record<string, unknown>;
	} catch (error) {
		return `the copy at ${dir} did not load (${message(error)})`;
	}
	try {
		// A component may offer hooks and no tools (work-record's run-end feed, Dec 6, 2026); one that offers neither is refused.
		const hooks = hooksOf(exports);
		const offersTools = exports.piTools !== undefined || exports.runPiTool !== undefined;
		if (!offersTools && hooks.beforeRequest === undefined && hooks.afterTool === undefined && hooks.afterRun === undefined) throw new Error("it exports no tools (piTools, runPiTool) and no hooks (piBeforeRequest, piAfterTool, piAfterRun)");
		const files = [TOOL_MODULE_FILE, ...filesOf(exports, dir)];
		return { ...(offersTools ? toolsOf(exports, defaultCwd, storeDir) : { tools: [], readOnly: [] }), files, ...hooks, watch: [...files.map((entry) => join(dir, entry)), ...watchOf(exports)] };
	} catch (error) {
		return `the copy at ${dir} does not provide usable tools (${message(error)})`;
	}
}

/** The optional hook exports; a name that is present and not a function breaks the contract. */
function hooksOf(exports: Record<string, unknown>): { beforeRequest?: BeforeRequest; afterTool?: AfterTool; afterRun?: AfterRun } {
	for (const name of ["piBeforeRequest", "piAfterTool", "piAfterRun"]) {
		if (exports[name] !== undefined && typeof exports[name] !== "function") throw new Error(`${name} is not a function`);
	}
	return {
		...(typeof exports.piBeforeRequest === "function" ? { beforeRequest: exports.piBeforeRequest as BeforeRequest } : {}),
		...(typeof exports.piAfterTool === "function" ? { afterTool: exports.piAfterTool as AfterTool } : {}),
		...(typeof exports.piAfterRun === "function" ? { afterRun: exports.piAfterRun as AfterRun } : {}),
	};
}

function filesOf(exports: Record<string, unknown>, dir: string): string[] {
	const files = exports.piFiles ?? [];
	if (!Array.isArray(files)) throw new Error("piFiles is not an array");
	for (const entry of files) {
		// Only the component's own files are pinned: a path that leaves its folder would pin, or run, something else.
		if (typeof entry !== "string" || entry.length === 0 || isAbsolute(entry) || normalize(entry) !== entry || entry.split("/").includes("..") || entry === TOOL_MODULE_FILE) {
			throw new Error(`piFiles entry ${JSON.stringify(entry)} is not a path inside the component`);
		}
		if (!existsSync(join(dir, entry))) throw new Error(`piFiles names ${entry}, which is not in the copy`);
	}
	return files as string[];
}

/** The optional piWatch export: absolute paths, which need not exist yet (a path that appears is a change too). */
function watchOf(exports: Record<string, unknown>): string[] {
	const paths = exports.piWatch ?? [];
	if (!Array.isArray(paths)) throw new Error("piWatch is not an array");
	for (const entry of paths) if (typeof entry !== "string" || !isAbsolute(entry)) throw new Error(`piWatch entry ${JSON.stringify(entry)} is not an absolute path`);
	return paths as string[];
}

/** Drops every file under `dir` from Node's require cache, so the next require of one reads the installed copy. */
function forgetRequired(dir: string): void {
	let root: string;
	try {
		root = `${realpathSync(dir)}${sep}`;
	} catch {
		return;
	}
	const cache = createRequire(import.meta.url).cache;
	for (const path of Object.keys(cache)) if (path.startsWith(root)) delete cache[path];
}

/** What one watched path is now: its identity, size and change time, or that it is absent. */
function stampOf(path: string): string {
	try {
		const stat = statSync(path);
		return `${stat.ino} ${stat.size} ${stat.mtimeMs}`;
	} catch {
		return "absent";
	}
}

/**
 * Calls `onChange` once, with the paths that changed, when a path the modules were loaded from changed and then held
 * still for one more interval (a ship writing several files is seen once, when it is done). The program answers by
 * loading the modules again and watching what the new ones were loaded from. The timer never keeps the program alive.
 * Returns what stops the watch.
 */
export function watchToolModules(paths: readonly string[], onChange: (changed: string[]) => void, options: { everyMs?: number } = {}): () => void {
	if (paths.length === 0) return () => {};
	const stamps = () => new Map(paths.map((path) => [path, stampOf(path)]));
	const loaded = stamps();
	let previous: Map<string, string> | undefined;
	const timer = setInterval(() => {
		const now = stamps();
		const changed = paths.filter((path) => now.get(path) !== loaded.get(path));
		const still = previous !== undefined && paths.every((path) => now.get(path) === previous?.get(path));
		previous = changed.length === 0 ? undefined : now;
		if (changed.length === 0 || !still) return;
		clearInterval(timer);
		onChange(changed);
	}, options.everyMs ?? WATCH_EVERY_MS);
	timer.unref();
	return () => clearInterval(timer);
}

function toolsOf(exports: Record<string, unknown>, defaultCwd: string, storeDir?: string): { tools: ToolRegistration[]; readOnly: string[] } {
	const declared = exports.piTools;
	const run = exports.runPiTool;
	if (!Array.isArray(declared)) throw new Error("piTools is not an array");
	if (typeof run !== "function") throw new Error("runPiTool is not a function");
	if (declared.length === 0) throw new Error("piTools is empty");
	const names = new Set<string>();
	const readOnly: string[] = [];
	const tools = declared.map((entry: unknown) => {
		if (!isRecord(entry)) throw new Error("a piTools entry is not an object");
		const { name, description, parameters } = entry;
		if (typeof name !== "string" || !TOOL_NAME.test(name)) throw new Error(`${JSON.stringify(name)} is not a tool name (lower-case letters, digits and _, at most 64)`);
		if (name.startsWith(THROUGHLINE_PREFIX)) throw new Error(`${name} is in the prefix of ThroughLine's own tools`);
		if (names.has(name)) throw new Error(`the copy declares ${name} twice`);
		names.add(name);
		if (typeof description !== "string" || description.length === 0) throw new Error(`${name} has no description`);
		if (!isRecord(parameters) || parameters.type !== "object" || !isRecord(parameters.properties)) throw new Error(`${name} has no object parameter schema`);
		if (typeof entry.readOnly !== "boolean") throw new Error(`${name} does not say readOnly true or false`);
		if (entry.deferred !== undefined && typeof entry.deferred !== "boolean") throw new Error(`${name} says deferred, which is not true or false`);
		// Pi's own compiler validates the tool's arguments at run time, so it must accept the schema.
		compile(parameters as JsonSchema);
		if (entry.readOnly) readOnly.push(name);
		return defineTool({
			name,
			description,
			parameters,
			...(entry.readOnly ? { replay: "safe" as const } : {}),
			...(entry.deferred === true ? { deferred: true as const } : {}),
			execute: async (input: unknown, api: ToolExecutionApi, context: Context) => {
				const result = await (run as RunPiTool)(name, input, { cwd: api.env?.cwd ?? defaultCwd, signal: context.abortSignal, callId: api.callId, ...(storeDir === undefined ? {} : { store: storeDir, conversation: Number(api.conversationId) }) });
				if (!isRecord(result) || typeof result.text !== "string") throw new Error(`${name} returned no text`);
				return { output: [{ type: "text" as const, text: result.text }], ...(result.isError === true ? { isError: true } : {}) };
			},
		} as never) as ToolRegistration;
	});
	return { tools, readOnly };
}

export type LoadedToolModules = {
	/** Always under the same name, so stored conversations resolve it after a restart. */
	extension: Extension;
	/** The same extension with no tools: what the registry holds until the modules are loaded. */
	empty: Extension;
	readOnly: string[];
	loaded: { module: string; tools: string[] }[];
	/** The components that give no tools, and why; the installer refuses an install that has any. */
	unavailable: { module: string; reason: string }[];
	/** What the start says: one line per unavailable component, or one line when no component is pinned. */
	missing: string[];
	/** The components whose hooks are installed, by hook. */
	hooks: { beforeRequest: string[]; afterTool: string[]; afterRun: string[] };
	/** What `watchToolModules` watches: each loaded module's `watch`, and the pi-tools.mjs of each that did not load. */
	watched: string[];
};

/**
 * Every component pinned under `dir`, in name order, as one extension. `taken` holds the tool names this program
 * already offers: a component that declares one of them, or a name an earlier component declared, is left out whole,
 * since half of a component's tools would be a different capability than the one it ships.
 */
export async function loadToolModules(defaultCwd: string, options: { dir?: string; taken?: ReadonlySet<string>; storeDir?: string; log?: (line: string) => void; fresh?: string } = {}): Promise<LoadedToolModules> {
	const empty = NO_TOOL_MODULES;
	// The components the features manifest names, each in its own Tier 2 folder; a test names one folder of stand-ins.
	const modules = options.dir === undefined ? TOOL_FEATURES.map((feature) => ({ name: feature.id, dir: feature.folder })) : foldersIn(options.dir);
	if (modules.length === 0) {
		return { extension: empty, empty, readOnly: [], loaded: [], unavailable: [], hooks: { beforeRequest: [], afterTool: [], afterRun: [] }, watched: [], missing: [`tool modules: none named ${options.dir === undefined ? "in the features manifest" : `at ${options.dir}`}; this agent has only its own tools and ThroughLine's`] };
	}
	const owner = new Map<string, string>();
	const tools: ToolRegistration[] = [];
	const readOnly: string[] = [];
	const loaded: LoadedToolModules["loaded"] = [];
	const unavailable: LoadedToolModules["unavailable"] = [];
	const beforeRequests: { module: string; run: BeforeRequest }[] = [];
	const afterTools: { module: string; run: AfterTool }[] = [];
	const afterRuns: { module: string; run: AfterRun }[] = [];
	const watched: string[] = [];
	for (const { name: folder, dir } of modules) {
		const module = await toolModule(dir, defaultCwd, options.storeDir, options.fresh);
		if (typeof module === "string") {
			unavailable.push({ module: folder, reason: module });
			watched.push(join(dir, TOOL_MODULE_FILE));
			continue;
		}
		watched.push(...module.watch);
		const clash = module.tools.find((tool) => options.taken?.has(tool.name) || owner.has(tool.name));
		if (clash !== undefined) {
			unavailable.push({ module: folder, reason: `its tool ${clash.name} is already offered by ${owner.get(clash.name) ?? "this program"}` });
			continue;
		}
		for (const tool of module.tools) owner.set(tool.name, folder);
		if (module.beforeRequest) beforeRequests.push({ module: folder, run: module.beforeRequest });
		if (module.afterTool) afterTools.push({ module: folder, run: module.afterTool });
		if (module.afterRun) afterRuns.push({ module: folder, run: module.afterRun });
		tools.push(...module.tools);
		readOnly.push(...module.readOnly);
		loaded.push({ module: folder, tools: module.tools.map((tool) => tool.name) });
	}
	const missing = unavailable.map(({ module, reason }) => `tool module ${module} unavailable: ${reason}`);
	const parts = componentHooks(afterTools, afterRuns, defaultCwd, options.storeDir ?? defaultCwd, options.log ?? (() => {}));
	return {
		extension: defineExtension({ name: EXTENSION_NAME, tools, tasks: [parts.task], hooks: beforeRequests.length ? [requestHook(beforeRequests, options.log ?? (() => {})), ...parts.hooks] : parts.hooks }),
		empty,
		readOnly,
		loaded,
		unavailable,
		missing,
		hooks: { beforeRequest: beforeRequests.map((entry) => entry.module), afterTool: afterTools.map((entry) => entry.module), afterRun: afterRuns.map((entry) => entry.module) },
		watched,
	};
}

// ─── Hooks from shipped components ─────────────────────────────────────────────────────────────────────────────────

/** The conversation's working folder, from its agent document; the program's own when the agent names none. */
async function cwdOf(reader: { snapshot: (...args: never[]) => unknown }, conversationId: unknown, defaultCwd: string, context: Context): Promise<string> {
	const state = (await (reader.snapshot as (doc: unknown, id: unknown, context: Context) => Promise<unknown>)(AgentDoc, conversationId, context)) as { cwd?: unknown } | undefined;
	return typeof state?.cwd === "string" && state.cwd.length > 0 ? state.cwd : defaultCwd;
}
const textOf = (content: unknown): string =>
	Array.isArray(content) ? content.flatMap((part: { type?: string; text?: string }) => (part.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("\n") : typeof content === "string" ? content : "";

/** A run's entries as plain steps: what the model said and called, and each call's result text; images are left out. */
export function runSteps(entries: readonly EntryRecord[]): RunStep[] {
	const steps: RunStep[] = [];
	for (const entry of entries) {
		for (const message of entry.model ?? []) {
			const m = message as { role?: string; content?: unknown; model?: string; timestamp?: number; toolCallId?: string };
			const at = new Date(typeof m.timestamp === "number" ? m.timestamp : 0).toISOString();
			if (m.role === "assistant" && Array.isArray(m.content)) {
				const who = `${m.model ?? "an agent"} (Pi Durable)`;
				for (const part of m.content as { type?: string; text?: string; id?: string; name?: string; arguments?: unknown }[]) {
					if (part.type === "text" && part.text) steps.push({ kind: "text", text: part.text, at, who });
					else if (part.type === "toolCall" && part.id && part.name) steps.push({ kind: "call", id: part.id, name: part.name, input: (part.arguments ?? {}) as Record<string, unknown>, at, who });
				}
			} else if (m.role === "toolResult" && typeof m.toolCallId === "string") steps.push({ kind: "result", id: m.toolCallId, text: textOf(m.content) });
		}
	}
	return steps;
}

function componentHooks(afterTools: { module: string; run: AfterTool }[], afterRuns: { module: string; run: AfterRun }[], defaultCwd: string, storeDir: string, log: (line: string) => void) {
	const hooks = [];
	if (afterTools.length > 0) {
		hooks.push(
			hook(ToolTask, {
				afterTool: async (call, result, api, context) => {
					// A nested call's result goes to the tool that made it, not to the model.
					if (call.parent !== undefined) return undefined;
					const output = result.output ?? [];
					const facts = {
						text: output.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
						images: output.filter((part) => part.type === "image").length,
						isError: result.isError === true,
					};
					let cwd: string | undefined;
					const added: string[] = [];
					for (const { module, run } of afterTools) {
						try {
							cwd ??= await cwdOf(api, api.conversationId, defaultCwd, context);
							const answer = await run({ name: call.name, arguments: (call.arguments ?? {}) as Record<string, unknown>, callId: call.id }, facts, { cwd });
							if (answer !== undefined && typeof answer.append === "string" && answer.append.length > 0) added.push(answer.append);
						} catch (error) {
							log(`tool module ${module}: its afterTool failed on ${call.name} (${message(error)}); the result is unchanged`);
						}
					}
					return added.length === 0 ? undefined : { ...result, output: [...output, ...added.map((text) => ({ type: "text" as const, text }))] };
				},
			}),
		);
	}
	const record: AfterRunCaller | undefined =
		afterRuns.length === 0
			? undefined
			: async (range, runtime, context) => {
					const read = runtime.entries as unknown as (query: object, limit: number, cursor: unknown, context: Context) => Promise<{ items: EntryRecord[]; next?: unknown }>;
					const entries: EntryRecord[] = [];
					let cursor: unknown;
					do {
						const page = await read({ order: "ascending", minEntryId: range.first as EntryId, maxEntryId: range.last as EntryId }, 100, cursor, context);
						entries.push(...page.items);
						cursor = page.next;
					} while (cursor !== undefined && cursor !== null);
					const run = { session: `durable:${basename(storeDir)}#${String(runtime.conversationId)}`, cwd: await cwdOf(runtime, runtime.conversationId, defaultCwd, context), steps: runSteps(entries) };
					for (const { module, run: give } of afterRuns) {
						let timer: ReturnType<typeof setTimeout> | undefined;
						try {
							await Promise.race([
								give(run, { signal: context.abortSignal }),
								new Promise((_, reject) => {
									timer = setTimeout(() => reject(new Error(`no answer within ${AFTER_RUN_LIMIT_MS / 1000} seconds`)), AFTER_RUN_LIMIT_MS);
								}),
							]);
						} catch (error) {
							log(`tool module ${module}: its afterRun failed for entries ${range.first} to ${range.last} (${message(error)}); the run is unchanged`);
						} finally {
							clearTimeout(timer);
						}
					}
				};
	const task = afterRunTask(record);
	if (record !== undefined) hooks.push(hook(GenerationTask, { afterRun: (run) => ({ tasks: [hookTask(task, { first: Number(run.first), last: Number(run.last) })] }) }));
	return { hooks, task };
}

/** The folders of `dir` that hold a pi-tools.mjs, in name order, as modules named by their folder. */
function foldersIn(dir: string): { name: string; dir: string }[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => statSync(join(dir, name)).isDirectory() && existsSync(join(dir, name, TOOL_MODULE_FILE)))
		.sort()
		.map((name) => ({ name, dir: join(dir, name) }));
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
