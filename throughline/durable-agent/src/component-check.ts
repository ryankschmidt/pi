// `main.ts --check-components`: whether each shipped component this program loads at start would load, checked with the
// loaders the start runs, on the shipped bytes. `ryan ship check durable` runs it with a candidate build and
// `ryan ship status durable` with the shipped one; it replaces the checks the old installer ran on its copies (Nov 23, 2026).
// Read only: it starts no agent and opens no store.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { loadSkills, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { imageModuleTools } from "./image-tools.ts";
import { liveLedgerModule } from "./live-ledger.ts";
import { IMAGE_FEATURE, LIVE_LEDGER_FEATURE, MANIFEST_PATH, SHIPPED_IMAGE_MODULE, SHIPPED_LIVE_LEDGER, SHIPPED_SHOW_ME, SHIPPED_SHOW_ME_SKILL, SHOW_ME_FEATURE, TOOL_FEATURES } from "./shipped.ts";
import { loadToolModules, toolModule } from "./tool-modules.ts";

/** One shipped component as the program would load it. */
export type ComponentState = {
	name: string;
	kind: "image-tools" | "show-me" | "live-ledger" | "tool-module";
	path: string;
	ok: boolean;
	/** Why the program would start without it, or with a broken copy; absent when ok. */
	problem?: string;
	/** A true statement that is not a fault, such as Live Ledger not shipped. */
	note?: string;
	/** The version its package.json declares, when it has one. */
	version?: string;
	/** sha256 over the files the loader reads, as sorted "path\0hash" lines. */
	sha256?: string;
	tools?: string[];
	/** The hook exports a tool module offers (piBeforeRequest, piAfterTool, piAfterRun), as the program installs them. */
	hooks?: string[];
};

/** Every component's state; `ok` is false when any one has a problem. */
export type ComponentCheck = { ok: boolean; manifest: string; components: ComponentState[] };

// Every file, part and field below comes from the features manifest's contracts (src/shipped.ts).
const IMAGE_FILES = [...IMAGE_FEATURE.contract.files, IMAGE_FEATURE.contract.checker];
const LIVE_LEDGER_PARTS = LIVE_LEDGER_FEATURE.contract.parts;
const SHOW_ME_PARTS = [SHOW_ME_FEATURE.contract.file, ...(SHOW_ME_FEATURE.contract.tool ? [SHOW_ME_FEATURE.contract.tool.split("/")[0]!] : []), ...(SHOW_ME_FEATURE.contract.references ? [SHOW_ME_FEATURE.contract.references] : [])];

/** Checks every shipped component the program loads at start. */
export async function checkComponents(cwd: string): Promise<ComponentCheck> {
	const components = [await imageState(), showMeState(cwd), await liveLedgerState(), ...(await toolModuleStates(cwd))].map((state) => ({ ...state, ...versionOf(state.kind === "show-me" ? SHIPPED_SHOW_ME : state.path) }));
	return { ok: components.every((component) => component.ok), manifest: MANIFEST_PATH, components };
}

/** One shipped component as this program loaded it at start: whether it loaded, its version and the hash of its files then. */
export type LoadedComponent = { name: string; loaded: boolean; reason?: string; version?: string; sha256?: string; tools?: string[] };

/**
 * What the program loaded at start, for the read socket's `status`: each component's version and the hash of the files the
 * loader read, taken when it read them, so a later ship does not change what a running agent reports.
 */
export function loadedAtStart(start: { images: string | undefined; showMe: boolean; liveLedger: string | undefined; toolModules: { module: string; tools: string[] }[]; unavailableTools: { module: string; reason: string }[] }): LoadedComponent[] {
	const one = (name: string, dir: string, parts: string[], missing: string | undefined, tools?: string[]): LoadedComponent => ({
		name,
		loaded: missing === undefined,
		...(missing === undefined ? { sha256: filesHash(dir, parts) } : { reason: missing }),
		...versionOf(dir),
		...(tools === undefined ? {} : { tools }),
	});
	return [
		one(IMAGE_FEATURE.id, SHIPPED_IMAGE_MODULE, IMAGE_FILES, start.images),
		one(SHOW_ME_FEATURE.id, SHIPPED_SHOW_ME, SHOW_ME_PARTS, start.showMe ? undefined : "not shipped"),
		one(LIVE_LEDGER_FEATURE.id, SHIPPED_LIVE_LEDGER, LIVE_LEDGER_PARTS, start.liveLedger),
		...start.toolModules.map((entry) => one(entry.module, toolFolder(entry.module), ["pi-tools.mjs"], undefined, entry.tools)),
		...start.unavailableTools.map((entry) => one(entry.module, toolFolder(entry.module), [], entry.reason)),
	];
}

/** The version in a component folder's package.json, when there is one. */
function versionOf(dir: string): { version?: string } {
	try {
		const version = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version?: unknown }).version;
		return typeof version === "string" ? { version } : {};
	} catch {
		return {};
	}
}

async function imageState(): Promise<ComponentState> {
	const base = { name: IMAGE_FEATURE.id, kind: "image-tools" as const, path: SHIPPED_IMAGE_MODULE };
	const absent = IMAGE_FILES.filter((file) => !existsSync(join(SHIPPED_IMAGE_MODULE, file)));
	if (absent.length > 0) return { ...base, ok: false, problem: `lacks ${absent.join(", ")}; every new Pi thread would start without image tools` };
	const tools = await imageModuleTools(SHIPPED_IMAGE_MODULE);
	if (typeof tools === "string") return { ...base, ok: false, problem: tools };
	// The module's own schema check (JSON Schema 2020-12, Ajv strict, bundled in the checker) on the shipped bytes.
	try {
		execFileSync(process.execPath, [join(SHIPPED_IMAGE_MODULE, IMAGE_FEATURE.contract.checker), SHIPPED_IMAGE_MODULE], { stdio: "pipe", timeout: 60_000 });
	} catch (error) {
		const detail = String((error as { stderr?: Buffer }).stderr ?? "").trim() || (error instanceof Error ? error.message : String(error));
		return { ...base, ok: false, problem: `its schema check refused the shipped files (${detail})` };
	}
	return { ...base, ok: true, sha256: filesHash(SHIPPED_IMAGE_MODULE, IMAGE_FILES), tools: tools.map((tool) => tool.name) };
}

function showMeState(cwd: string): ComponentState {
	const base = { name: SHOW_ME_FEATURE.id, kind: "show-me" as const, path: SHIPPED_SHOW_ME_SKILL };
	const problem = (text: string): ComponentState => ({ ...base, ok: false, problem: `${text}; /show-me would not work as a command in new Durable threads` });
	if (!existsSync(SHIPPED_SHOW_ME_SKILL)) return problem("the skill is not shipped");
	const { skills } = loadSkills({ cwd, agentDir: SHIPPED_SHOW_ME, skillPaths: [SHIPPED_SHOW_ME_SKILL], includeDefaults: false });
	const skill = skills.find((candidate) => candidate.name === "show-me");
	if (skill === undefined) return problem("pi's skill loader finds no skill named show-me in it");
	if (!skill.disableModelInvocation) return problem("it is not marked disable-model-invocation, so it is not listed as a command");
	// This program keeps no transcript file; only a show-me that reads the live owner over its socket works here.
	const { frontmatter } = parseFrontmatter<Record<string, unknown>>(readFileSync(SHIPPED_SHOW_ME_SKILL, "utf8"));
	for (const [field, value] of Object.entries(SHOW_ME_FEATURE.contract.frontmatter)) {
		if (frontmatter[field] !== value) return problem(`it does not declare ${field}: ${String(value)}`);
	}
	if (SHOW_ME_FEATURE.contract.tool && !existsSync(join(SHIPPED_SHOW_ME, SHOW_ME_FEATURE.contract.tool))) return problem(`its tool ${SHOW_ME_FEATURE.contract.tool} is not shipped`);
	return { ...base, ok: true, sha256: filesHash(SHIPPED_SHOW_ME, SHOW_ME_PARTS) };
}

async function liveLedgerState(): Promise<ComponentState> {
	const base = { name: LIVE_LEDGER_FEATURE.id, kind: "live-ledger" as const, path: SHIPPED_LIVE_LEDGER };
	if (!existsSync(SHIPPED_LIVE_LEDGER)) {
		return LIVE_LEDGER_FEATURE.required ? { ...base, ok: false, problem: "not shipped, and the features manifest marks it required" } : { ...base, ok: true, note: "not shipped; agents run without Live Ledger" };
	}
	const module = await liveLedgerModule(SHIPPED_LIVE_LEDGER);
	if (typeof module === "string") return { ...base, ok: false, problem: `${module}; new Pi threads would run without Live Ledger` };
	return { ...base, ok: true, sha256: filesHash(SHIPPED_LIVE_LEDGER, LIVE_LEDGER_PARTS) };
}

async function toolModuleStates(cwd: string): Promise<ComponentState[]> {
	const loaded = await loadToolModules(cwd);
	const states: ComponentState[] = [];
	for (const entry of loaded.loaded) {
		const dir = toolFolder(entry.module);
		const module = await toolModule(dir, cwd);
		const files = typeof module === "string" ? [] : module.files;
		const hooks = [...(loaded.hooks.beforeRequest.includes(entry.module) ? ["beforeRequest"] : []), ...(loaded.hooks.afterTool.includes(entry.module) ? ["afterTool"] : []), ...(loaded.hooks.afterRun.includes(entry.module) ? ["afterRun"] : [])];
		states.push({ name: entry.module, kind: "tool-module", path: dir, ok: true, sha256: filesHash(dir, files), tools: entry.tools, ...(hooks.length > 0 ? { hooks } : {}) });
	}
	for (const { module, reason } of loaded.unavailable) {
		const required = TOOL_FEATURES.find((feature) => feature.id === module)?.required !== false;
		states.push(required ? { name: module, kind: "tool-module", path: toolFolder(module), ok: false, problem: reason } : { name: module, kind: "tool-module", path: toolFolder(module), ok: true, note: `not loaded (${reason}); the features manifest marks it optional` });
	}
	return states.sort((a, b) => a.name.localeCompare(b.name));
}

/** A tool module's Tier 2 folder, from the features manifest. */
const toolFolder = (id: string): string => TOOL_FEATURES.find((feature) => feature.id === id)?.folder ?? id;

/** sha256 over sorted "relative path\0content hash" lines of `parts` (files or folders) under `base`. */
function filesHash(base: string, parts: string[]): string {
	const lines: string[] = [];
	const walk = (path: string): void => {
		const stat = lstatSync(path);
		if (stat.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
		else if (stat.isFile()) lines.push(`${relative(base, path)}\0${createHash("sha256").update(readFileSync(path)).digest("hex")}`);
	};
	for (const part of parts) if (existsSync(join(base, part))) walk(join(base, part));
	return createHash("sha256").update(lines.sort().join("\n")).digest("hex");
}

