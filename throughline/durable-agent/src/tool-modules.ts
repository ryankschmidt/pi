// Tools that shipped components offer, as native Durable tools: one loader for every such component, so a new tool
// needs no new file in this program. A component offers tools by shipping `pi-tools.mjs` in its folder, exporting
//   piTools    [{ name, description, parameters (a JSON Schema object), readOnly, deferred? }]
//   runPiTool  (name, args, { cwd, signal, callId }) => { text, isError? }
//   piFiles    (optional) the other files of the component pi-tools.mjs needs, as paths inside its folder
// The program loads each component's pi-tools.mjs from the folder Ship Warden ships it to (shipped.ts) when it starts;
// a running program keeps what it loaded. A component that does not load or breaks the contract never stops the agent:
// it starts without that component's tools and says why. `ryan ship check durable` and `ryan ship status durable` run
// `toolModule`, the loader the start uses, on every shipped component (component-check.ts).
//
// `readOnly: true` means approvals pass the tool as they pass `read`, and Durable may run it again after a restart
// (`replay: "safe"`). A tool that writes is asked about and is not run again: a call a restart cut off ends with
// Durable's interrupted error. `callId` is the same on a rerun, for a component that sends it on as a request id.
// Nothing is kept in this process: a call's state is the tool task Durable stores.
//
// image-tools.ts and live-ledger.ts are the earlier form (a loader and an installer block per component); they stay
// until they are moved onto this one.

import { existsSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import { compile, type JsonSchema } from "@earendil-works/pi-schema";
import {
	defineExtension,
	defineTool,
	type Extension,
	type ToolExecutionApi,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { TOOL_FEATURES } from "./shipped.ts";

/** The file a shipped component offers its tools in. */
export const TOOL_MODULE_FILE = "pi-tools.mjs";
const EXTENSION_NAME = "tool-modules";
/** The extension with no tools: what holds the modules' place in the registry until they are loaded. */
export const NO_TOOL_MODULES: Extension = defineExtension({ name: EXTENSION_NAME });
/** ThroughLine's own tools arrive under this prefix (throughline-extensions.ts); a component may not take a name in it. */
const THROUGHLINE_PREFIX = "throughline__";
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

type RunPiTool = (name: string, args: unknown, ctx: { cwd: string; signal: AbortSignal | undefined; callId: string }) => Promise<unknown>;

/** One component's tools as this program runs them. */
export type ToolModule = {
	tools: ToolRegistration[];
	/** The names approvals pass like read. */
	readOnly: string[];
	/** What an install pins of the component: pi-tools.mjs, then its piFiles. */
	files: string[];
};

/**
 * The tools the component folder `dir` offers, or why it offers none. Loading the file, checking what it exports and
 * building the tools sit inside one boundary: whatever the copy does wrong becomes a reason, never a thrown error at
 * start. A failure while a tool runs stays that tool call's failure.
 */
export async function toolModule(dir: string, defaultCwd: string): Promise<ToolModule | string> {
	const file = join(dir, TOOL_MODULE_FILE);
	if (!existsSync(file)) return `no installed copy at ${file}`;
	let exports: Record<string, unknown>;
	try {
		// A dynamic import on purpose: the copy lives outside this program's source and its absence must not stop the start.
		exports = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
	} catch (error) {
		return `the copy at ${dir} did not load (${message(error)})`;
	}
	try {
		return { ...toolsOf(exports, defaultCwd), files: [TOOL_MODULE_FILE, ...filesOf(exports, dir)] };
	} catch (error) {
		return `the copy at ${dir} does not provide usable tools (${message(error)})`;
	}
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

function toolsOf(exports: Record<string, unknown>, defaultCwd: string): { tools: ToolRegistration[]; readOnly: string[] } {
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
				const result = await (run as RunPiTool)(name, input, { cwd: api.env?.cwd ?? defaultCwd, signal: context.abortSignal, callId: api.callId });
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
};

/**
 * Every component pinned under `dir`, in name order, as one extension. `taken` holds the tool names this program
 * already offers: a component that declares one of them, or a name an earlier component declared, is left out whole,
 * since half of a component's tools would be a different capability than the one it ships.
 */
export async function loadToolModules(defaultCwd: string, options: { dir?: string; taken?: ReadonlySet<string> } = {}): Promise<LoadedToolModules> {
	const empty = NO_TOOL_MODULES;
	// The components the features manifest names, each in its own Tier 2 folder; a test names one folder of stand-ins.
	const modules = options.dir === undefined ? TOOL_FEATURES.map((feature) => ({ name: feature.id, dir: feature.folder })) : foldersIn(options.dir);
	if (modules.length === 0) {
		return { extension: empty, empty, readOnly: [], loaded: [], unavailable: [], missing: [`tool modules: none named ${options.dir === undefined ? "in the features manifest" : `at ${options.dir}`}; this agent has only its own tools and ThroughLine's`] };
	}
	const owner = new Map<string, string>();
	const tools: ToolRegistration[] = [];
	const readOnly: string[] = [];
	const loaded: LoadedToolModules["loaded"] = [];
	const unavailable: LoadedToolModules["unavailable"] = [];
	for (const { name: folder, dir } of modules) {
		const module = await toolModule(dir, defaultCwd);
		if (typeof module === "string") {
			unavailable.push({ module: folder, reason: module });
			continue;
		}
		const clash = module.tools.find((tool) => options.taken?.has(tool.name) || owner.has(tool.name));
		if (clash !== undefined) {
			unavailable.push({ module: folder, reason: `its tool ${clash.name} is already offered by ${owner.get(clash.name) ?? "this program"}` });
			continue;
		}
		for (const tool of module.tools) owner.set(tool.name, folder);
		tools.push(...module.tools);
		readOnly.push(...module.readOnly);
		loaded.push({ module: folder, tools: module.tools.map((tool) => tool.name) });
	}
	const missing = unavailable.map(({ module, reason }) => `tool module ${module} unavailable: ${reason}`);
	return { extension: defineExtension({ name: EXTENSION_NAME, tools }), empty, readOnly, loaded, unavailable, missing };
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
