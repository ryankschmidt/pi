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
import { SHIPPED_IMAGE_MODULE, SHIPPED_LIVE_LEDGER, SHIPPED_SHOW_ME, SHIPPED_SHOW_ME_SKILL, SHIPPED_TOOLS } from "./shipped.ts";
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
};

/** Every component's state; `ok` is false when any one has a problem. */
export type ComponentCheck = { ok: boolean; components: ComponentState[] };

const IMAGE_FILES = ["shared.mjs", "effects.mjs", "check-image-schemas.mjs"];
const LIVE_LEDGER_PARTS = ["dist", "commands", "package.json"];
const SHOW_ME_TRANSCRIPT = { field: "pi-durable-transcript", value: "owner-2" };

/** Checks every shipped component the program loads at start. */
export async function checkComponents(cwd: string): Promise<ComponentCheck> {
	const components = [await imageState(), showMeState(cwd), await liveLedgerState(), ...(await toolModuleStates(cwd))].map((state) => ({ ...state, ...versionOf(state.kind === "show-me" ? SHIPPED_SHOW_ME : state.path) }));
	return { ok: components.every((component) => component.ok), components };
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
		one("subscription-images", SHIPPED_IMAGE_MODULE, IMAGE_FILES, start.images),
		one("show-me", SHIPPED_SHOW_ME, ["show-me.md", "dist", "references"], start.showMe ? undefined : "not shipped"),
		one("live-ledger", SHIPPED_LIVE_LEDGER, LIVE_LEDGER_PARTS, start.liveLedger),
		...start.toolModules.map((entry) => one(entry.module, join(SHIPPED_TOOLS, entry.module), ["pi-tools.mjs"], undefined, entry.tools)),
		...start.unavailableTools.map((entry) => one(entry.module, join(SHIPPED_TOOLS, entry.module), [], entry.reason)),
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
	const base = { name: "subscription-images", kind: "image-tools" as const, path: SHIPPED_IMAGE_MODULE };
	const absent = IMAGE_FILES.filter((file) => !existsSync(join(SHIPPED_IMAGE_MODULE, file)));
	if (absent.length > 0) return { ...base, ok: false, problem: `lacks ${absent.join(", ")}; every new Pi thread would start without image tools` };
	const tools = await imageModuleTools(SHIPPED_IMAGE_MODULE);
	if (typeof tools === "string") return { ...base, ok: false, problem: tools };
	// The module's own schema check (JSON Schema 2020-12, Ajv strict, bundled in the checker) on the shipped bytes.
	try {
		execFileSync(process.execPath, [join(SHIPPED_IMAGE_MODULE, "check-image-schemas.mjs"), SHIPPED_IMAGE_MODULE], { stdio: "pipe", timeout: 60_000 });
	} catch (error) {
		const detail = String((error as { stderr?: Buffer }).stderr ?? "").trim() || (error instanceof Error ? error.message : String(error));
		return { ...base, ok: false, problem: `its schema check refused the shipped files (${detail})` };
	}
	return { ...base, ok: true, sha256: filesHash(SHIPPED_IMAGE_MODULE, IMAGE_FILES), tools: tools.map((tool) => tool.name) };
}

function showMeState(cwd: string): ComponentState {
	const base = { name: "show-me", kind: "show-me" as const, path: SHIPPED_SHOW_ME_SKILL };
	const problem = (text: string): ComponentState => ({ ...base, ok: false, problem: `${text}; /show-me would not work as a command in new Durable threads` });
	if (!existsSync(SHIPPED_SHOW_ME_SKILL)) return problem("the skill is not shipped");
	const { skills } = loadSkills({ cwd, agentDir: SHIPPED_SHOW_ME, skillPaths: [SHIPPED_SHOW_ME_SKILL], includeDefaults: false });
	const skill = skills.find((candidate) => candidate.name === "show-me");
	if (skill === undefined) return problem("pi's skill loader finds no skill named show-me in it");
	if (!skill.disableModelInvocation) return problem("it is not marked disable-model-invocation, so it is not listed as a command");
	// This program keeps no transcript file; only a show-me that reads the live owner over its socket works here.
	const { frontmatter } = parseFrontmatter<Record<string, unknown>>(readFileSync(SHIPPED_SHOW_ME_SKILL, "utf8"));
	if (frontmatter[SHOW_ME_TRANSCRIPT.field] !== SHOW_ME_TRANSCRIPT.value) return problem(`it does not declare ${SHOW_ME_TRANSCRIPT.field}: ${SHOW_ME_TRANSCRIPT.value}`);
	if (!existsSync(join(SHIPPED_SHOW_ME, "dist/cli.js"))) return problem("its tool dist/cli.js is not shipped");
	return { ...base, ok: true, sha256: filesHash(SHIPPED_SHOW_ME, ["show-me.md", "dist", "references"]) };
}

async function liveLedgerState(): Promise<ComponentState> {
	const base = { name: "live-ledger", kind: "live-ledger" as const, path: SHIPPED_LIVE_LEDGER };
	if (!existsSync(SHIPPED_LIVE_LEDGER)) return { ...base, ok: true, note: "not shipped; agents run without Live Ledger" };
	const module = await liveLedgerModule(SHIPPED_LIVE_LEDGER);
	if (typeof module === "string") return { ...base, ok: false, problem: `${module}; new Pi threads would run without Live Ledger` };
	return { ...base, ok: true, sha256: filesHash(SHIPPED_LIVE_LEDGER, LIVE_LEDGER_PARTS) };
}

async function toolModuleStates(cwd: string): Promise<ComponentState[]> {
	const loaded = await loadToolModules(cwd);
	const states: ComponentState[] = [];
	for (const entry of loaded.loaded) {
		const dir = join(SHIPPED_TOOLS, entry.module);
		const module = await toolModule(dir, cwd);
		const files = typeof module === "string" ? [] : module.files;
		states.push({ name: entry.module, kind: "tool-module", path: dir, ok: true, sha256: filesHash(dir, files), tools: entry.tools });
	}
	for (const { module, reason } of loaded.unavailable) {
		states.push({ name: module, kind: "tool-module", path: join(SHIPPED_TOOLS, module), ok: false, problem: reason });
	}
	return states.sort((a, b) => a.name.localeCompare(b.name));
}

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

