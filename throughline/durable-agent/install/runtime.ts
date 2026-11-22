#!/usr/bin/env node
// Installs the Pi Durable agent program into a versioned, read-only runtime folder, and checks that the
// working setup is still in place (Nov 7, 2026).
//
// Live ThroughLine Pi threads start `ryan-pi agent`, which runs the agent program's main.ts. Running it from the
// Pi fork's working tree meant any edit, branch switch, rebuild or upstream fold there changed every live thread at
// its next start. This program copies what the agent program needs (its own folder, the workspace packages' built
// dist, node_modules, the shipped subscription-images module the image tools run, and the shipped Live Ledger logic
// module once it has shipped) into <runtime>/versions/<id>/,
// makes it read-only, pins its hash, and points <runtime>/current at it. The launcher's agent path is <runtime>/current/throughline/durable-agent/src/main.ts.
//
//   node install/runtime.ts install  [--from <pi fork root>] [--runtime <dir>] [--throughline-commit <sha>] [--skip-tests]
//                                    [--image-module <shipped subscription-images folder>] [--show-me <shipped show-me.md>]
//                                    [--live-ledger <shipped live-ledger folder>] [--tool-modules <shipped tools folder>]
//   node install/runtime.ts stage    [--from <pi fork root>] [--runtime <dir>] [--throughline-commit <sha>]
//   node install/runtime.ts promote <id> --pin-sha256 <reviewed pin hash> [--runtime <dir>]
//   node install/runtime.ts rollback [--runtime <dir>]
//   node install/runtime.ts check    [--runtime <dir>] [--service <health hub service json>] [--json]
//
// check exits 0 when everything holds, 1 when something regressed; with --service it writes a Health Hub row.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadSkills, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { imageModuleTools } from "../src/image-tools.ts";
import { liveLedgerModule } from "../src/live-ledger.ts";
import { loadToolModules, TOOL_MODULE_FILE, toolModule } from "../src/tool-modules.ts";
import { copyTree } from "./copy-tree.ts";

export const PIN_SCHEMA = "throughline.pi-durable-agent-pin.v1";
const HOME = homedir();
export const DEFAULT_RUNTIME = join(HOME, ".local/share/pi-durable-agent");
const DEFAULT_FROM = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ENTRY = "throughline/durable-agent/src/main.ts";
const APP_ASAR = "/Applications/ThroughLine.app/Contents/Resources/app.asar";
const THROUGHLINE_FORK = join(HOME, "throughline");
const STATIC_CONFIG = join(HOME, ".local/state/ryan/fccl/static-shim-config.sh");
const LAUNCHER = join(HOME, ".local/bin/ryan-pi");
/**
 * String literals that survive bundling into app.asar and exist only in ThroughLine's Pi Durable client: the first in
 * the client (apps/server/src/throughline/pi/durable/connection.ts), the second in the one-route mount that sends every
 * Pi thread to it (apps/server/src/throughline/pi/PiAdapterGuards.ts, durableClientDeps). The earlier marker
 * "routePiAdapter" lived in routing.ts, deleted with the stock Pi provider change (ThroughLine 7225a57952).
 */
export const DURABLE_CLIENT_MARKERS = ["Pi Durable agent program exited", "THROUGHLINE_PI_LAUNCHER"];

/** The markers absent from an installed app's bytes; empty when the app carries the Pi Durable client and its mount. */
export function missingClientMarkers(app: Buffer): string[] {
	return DURABLE_CLIENT_MARKERS.filter((m) => app.indexOf(m) < 0);
}
/** The shipped image module (Ship Warden's Tier 2 copy); each install pins the two files the image tools import. */
export const SHIPPED_IMAGE_MODULE = join(HOME, "core-root/src/tools/subscription-images");
/**
 * The shipped Live Ledger logic module (Ship Warden's Tier 2 copy: dist/, commands/ and package.json); each install pins
 * it as the copy live-ledger.ts loads. Until it has shipped the folder is absent, and an install goes in without it.
 */
export const SHIPPED_LIVE_LEDGER = join(HOME, "core-root/src/tools/live-ledger");
const CAPABILITIES = "throughline/durable-agent/capabilities";
const IMAGE_COPY = `${CAPABILITIES}/subscription-images`;
const LIVE_LEDGER_COPY = `${CAPABILITIES}/live-ledger`;
/** What Ship Warden ships of the logic module, and what an install pins: the compiled code, the JEV command files, the package file. */
const LIVE_LEDGER_PARTS = ["dist", "commands", "package.json"];
const LIVE_LEDGER_TEST = "test/live-ledger.test.ts";
/**
 * Where Ship Warden puts shipped tools. A folder there that holds pi-tools.mjs offers tools to Pi Durable agents
 * (src/tool-modules.ts): each install pins that file and the files it names, so shipping a component with a
 * pi-tools.mjs is all it takes to add its tools, and no list here has to be kept in step with what has shipped.
 */
export const SHIPPED_TOOLS_ROOT = join(HOME, "core-root/src/tools");
const TOOL_MODULES_COPY = `${CAPABILITIES}/tool-modules`;
const TOOL_MODULES_TEST = "test/tool-modules.test.ts";
const IMAGE_FILES = ["shared.mjs", "effects.mjs", "check-image-schemas.mjs"];
/** The image module's own schema check, shipped with it and bundled with its validator; run on the copied bytes. */
const IMAGE_CHECKER = "check-image-schemas.mjs";
/** The show-me frontmatter field that says it reads a Pi Durable thread from the agent that owns it (owner-read.ts). */
const SHOW_ME_TRANSCRIPT_FIELD = "pi-durable-transcript";
/** One request per connection, fixed last entry, marker-aware (build round 13); show-me 2.0.13 spoke the earlier socket. */
const SHOW_ME_TRANSCRIPT_VALUE = "owner-2";
/**
 * The shipped show-me skill (Ship Warden's Tier 2 copy of show-me.md); each install pins it as a skill the program
 * loads, so `/show-me` and `/skill:show-me` are listed as commands in every Durable thread without an edit to pi's settings.
 */
export const SHIPPED_SHOW_ME = join(HOME, "core-root/src/tools/show-me/show-me.md");
const SHOW_ME_COPY = `${CAPABILITIES}/skills/show-me/SKILL.md`;
/** The folders of the shipped show-me pinned beside its skill: its tool and its visual standard. */
const SHOW_ME_PARTS = ["dist", "references"];

/** What the copy holds: the top-level paths taken from the Pi fork root. */
const COPIED = ["package.json", "node_modules", "packages", "throughline/durable-agent"];
/** The agent program's own tests, run inside a new copy before it is switched in. */
const AGENT_TESTS = ["test/program.test.ts", "test/carry.test.ts", "test/reaper.test.ts", "test/agent.test.ts", "test/setup.test.ts"];
/** The program hash covers the code that runs: the agent program and every workspace package's dist. */
function programRoots(root: string): string[] {
	const roots = [join(root, "throughline/durable-agent/src"), join(root, "throughline/durable-agent/package.json"), join(root, CAPABILITIES)];
	for (const name of readdirSync(join(root, "packages")).sort()) {
		const dist = join(root, "packages", name, "dist");
		if (existsSync(dist)) roots.push(dist, join(root, "packages", name, "package.json"));
	}
	return roots;
}

export interface Pin {
	schema: typeof PIN_SCHEMA;
	id: string;
	installed_at: string;
	pi_fork: string;
	pi_commit: string;
	throughline_commit: string | null;
	program_sha256: string;
	program_files: number;
	tree_sha256: string;
	tree_files: number;
	entry: string;
	previous: string | null;
	tests_passed?: boolean;
	/** `pinned` with the module's hash, or why this install runs without Live Ledger. */
	live_ledger?: { pinned: true; sha256: string } | { pinned: false; reason: string };
	/** The shipped tool modules this install pins: each one's folder name, pinned files, their hash and its tools. */
	tool_modules?: { name: string; files: string[]; sha256: string; tools: string[] }[];
}

/**
 * The tracked agent-program files in a copy whose bytes are not the ones the named commit holds. The clean check runs
 * before the copy, so an edit made between the two (another agent working in the fork) would otherwise be installed
 * under a commit id that never contained it.
 */
export function copiedFilesNotInCommit(from: string, target: string, commit: string): string[] {
	const listed = git(from, "ls-tree", "-r", commit, "--", "throughline/durable-agent").split("\n").filter(Boolean);
	const differing: string[] = [];
	for (const line of listed) {
		const [meta, path] = line.split("\t");
		const [mode, type, blob] = meta.split(" ");
		if (type !== "blob" || mode === "120000") continue;
		const copied = join(target, path);
		if (!existsSync(copied)) continue;
		const bytes = readFileSync(copied);
		const sha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
		if (sha !== blob) differing.push(path);
	}
	return differing;
}

/** sha256 over sorted "relative path\0kind\0content-hash" lines; symlinks hash their link text. */
export function treeHash(base: string, roots: string[]): { sha256: string; files: number } {
	const lines: string[] = [];
	const walk = (path: string) => {
		const st = lstatSync(path);
		const rel = relative(base, path);
		if (st.isSymbolicLink()) lines.push(`${rel}\0l\0${readlinkSync(path)}`);
		else if (st.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
		else if (st.isFile()) lines.push(`${rel}\0f\0${createHash("sha256").update(readFileSync(path)).digest("hex")}`);
	};
	for (const root of roots) if (existsSync(root)) walk(root);
	lines.sort();
	return { sha256: createHash("sha256").update(lines.join("\n")).digest("hex"), files: lines.length };
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function setWritable(path: string, writable: boolean): void {
	const st = lstatSync(path);
	if (st.isSymbolicLink()) return;
	if (st.isDirectory()) for (const name of readdirSync(path)) setWritable(join(path, name), writable);
	const mode = st.mode & 0o7777;
	chmodSync(path, writable ? mode | 0o200 : mode & ~0o222);
}

function pointCurrent(runtime: string, id: string): void {
	const tmp = join(runtime, `.current-${process.pid}`);
	rmSync(tmp, { force: true });
	symlinkSync(join("versions", id), tmp);
	renameSync(tmp, join(runtime, "current")); // atomic swap of the link
}

/** Undefined when pi's own skill loader reads `file` as the command-only skill `name`; otherwise why not. */
function skillProblem(file: string, name: string): string | undefined {
	if (!existsSync(file)) return `the shipped ${name} skill is missing at ${file}`;
	const { skills } = loadSkills({ cwd: dirname(file), agentDir: dirname(file), skillPaths: [file], includeDefaults: false });
	const skill = skills.find((candidate) => candidate.name === name);
	if (skill === undefined) return `pi's skill loader finds no skill named ${name} in ${file}`;
	if (!skill.disableModelInvocation) return `${file} is not marked disable-model-invocation, so /${name} would not be listed as a command`;
	// This program writes no transcript file; a show-me that reads one would find nothing, or stale words, in every
	// Durable thread. The skill declares where its transcript comes from, and only the owner read is accepted.
	const { frontmatter } = parseFrontmatter<Record<string, unknown>>(readFileSync(file, "utf8"));
	if (frontmatter[SHOW_ME_TRANSCRIPT_FIELD] !== SHOW_ME_TRANSCRIPT_VALUE) {
		return `${file} does not declare ${SHOW_ME_TRANSCRIPT_FIELD}: ${SHOW_ME_TRANSCRIPT_VALUE}, so it would read a transcript file this agent does not keep current or speak an older read socket (show-me 2.0.13 and older)`;
	}
	return undefined;
}

/**
 * Undefined when the module's own shipped checker passes the copied files; otherwise its refusal. The check reads the
 * schemas themselves (JSON Schema 2020-12, Ajv strict, bundled in the checker), so no hand-made record can stand in for
 * it, and this installer carries no validator of its own. It runs in a child process with a time limit.
 */
function imageCheckProblem(dir: string): string | undefined {
	try {
		execFileSync(process.execPath, [join(dir, IMAGE_CHECKER), dir], { stdio: "pipe", timeout: 60_000 });
		return undefined;
	} catch (error) {
		const detail = String((error as { stderr?: Buffer }).stderr ?? "").trim() || (error instanceof Error ? error.message : String(error));
		return `its schema check refused the copied files (${detail})`;
	}
}

export type InstallOptions = { runTests?: boolean; imageModule?: string; showMe?: string; liveLedger?: string; toolModules?: string };

/** The folders of `root` that offer Pi tools, in name order. */
function shippedToolModules(root: string): string[] {
	if (!existsSync(root)) return [];
	return readdirSync(root).filter((name) => existsSync(join(root, name, TOOL_MODULE_FILE))).sort();
}

/** The hash of a tool module's pinned files as they are in `dir`; a file that is gone changes it. */
function toolModuleHash(dir: string, files: string[]): string {
	return treeHash(dir, files.map((file) => join(dir, file))).sha256;
}

/**
 * Pins every shipped tool module into the copy at `target` and returns what was pinned. The shipped pi-tools.mjs is
 * loaded once to learn which of its component's files it needs; those are copied, and the copied bytes then go through
 * the loader the agent runs at start. A component that offers tools and cannot give them is refused here, by name.
 */
async function pinToolModules(root: string, target: string): Promise<NonNullable<Pin["tool_modules"]>> {
	const refuse = (name: string, problem: string): never => {
		throw new Error(
			`refused: the shipped tool module ${name} at ${join(root, name)}: ${problem}; the new copy is left unused at ${target}; current is unchanged.\n` +
				`An install with it would start every new Pi thread without ${name}'s tools. Ship a working ${name} through Ship Warden, then install again.`,
		);
	};
	const pins: NonNullable<Pin["tool_modules"]> = [];
	for (const name of shippedToolModules(root)) {
		const shipped = await toolModule(join(root, name), target);
		if (typeof shipped === "string") return refuse(name, shipped);
		const copy = join(target, TOOL_MODULES_COPY, name);
		for (const file of shipped.files) {
			mkdirSync(dirname(join(copy, file)), { recursive: true });
			copyTree(join(root, name, file), join(copy, file));
		}
		pins.push({ name, files: shipped.files, sha256: toolModuleHash(copy, shipped.files), tools: shipped.tools.map((tool) => tool.name) });
	}
	if (pins.length === 0) return pins;
	const loaded = await loadToolModules(target, { dir: join(target, TOOL_MODULES_COPY) });
	for (const { module, reason } of loaded.unavailable) refuse(module, reason);
	return pins;
}

/** The hash of a Live Ledger module folder's shipped parts, or undefined when the folder is absent. */
function liveLedgerHash(dir: string): string | undefined {
	return existsSync(dir) ? treeHash(dir, LIVE_LEDGER_PARTS.map((part) => join(dir, part))).sha256 : undefined;
}

export function readPin(runtime: string): Pin | null {
	const file = join(runtime, "current", "Pin.json");
	return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Pin) : null;
}

async function stageCopy(
	from: string,
	runtime: string,
	throughlineCommit: string | null,
	options: InstallOptions = {},
): Promise<Pin> {
	const imageModule = options.imageModule ?? SHIPPED_IMAGE_MODULE;
	const showMe = options.showMe ?? SHIPPED_SHOW_ME;
	const liveLedger = options.liveLedger ?? SHIPPED_LIVE_LEDGER;
	const toolModules = options.toolModules ?? SHIPPED_TOOLS_ROOT;
	const absent = IMAGE_FILES.filter((name) => !existsSync(join(imageModule, name)));
	if (absent.length > 0) {
		throw new Error(
			`refused: the shipped image module at ${imageModule} lacks ${absent.join(", ")}; current is unchanged.\n` +
				"An install without it would give every new Pi thread no image tools. Ship subscription-images through Ship Warden, then install again.",
		);
	}
	const showMeProblem = skillProblem(showMe, "show-me") ?? (existsSync(join(dirname(showMe), "dist/cli.js")) ? undefined : `the show-me tool is missing at ${join(dirname(showMe), "dist/cli.js")}`);
	if (showMeProblem !== undefined) {
		throw new Error(
			`refused: ${showMeProblem}; current is unchanged.\n` +
				"An install without it would leave /show-me unlisted as a command in every new Durable thread. Ship show-me through Ship Warden, then install again.",
		);
	}
	const dirty = git(from, "status", "--porcelain", "--untracked-files=no");
	if (dirty) {
		throw new Error(
			`refused: the Pi fork at ${from} has uncommitted changes to tracked files:\n${dirty}\n` +
				"The installed agent program must be a commit on the fork's main, so a later build from main carries it. Commit or set them aside, then install again.",
		);
	}
	const branch = git(from, "rev-parse", "--abbrev-ref", "HEAD");
	if (branch !== "main") throw new Error(`refused: the Pi fork is on ${branch}; install only from main.`);
	const commit = git(from, "rev-parse", "HEAD");
	const previous = readPin(runtime)?.id ?? null;
	const id = `${commit.slice(0, 12)}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
	const target = join(runtime, "versions", id);
	mkdirSync(join(target, "throughline"), { recursive: true });
	for (const path of COPIED) copyTree(join(from, path), join(target, path));
	if (!existsSync(join(target, ENTRY))) throw new Error(`refused: the copy has no ${ENTRY}`);
	const drifted = copiedFilesNotInCommit(from, target, commit);
	if (drifted.length > 0) {
		throw new Error(
			`refused: the copy holds agent files that differ from commit ${commit.slice(0, 12)}: ${drifted.join(", ")}. ` +
				`The fork was edited while it was being copied; the new copy is left unused at ${target}; current is unchanged.\n` +
				"Installing it would run edits no commit holds. Find the thread editing the fork, let it commit, then install again.",
		);
	}
	mkdirSync(join(target, IMAGE_COPY), { recursive: true });
	for (const name of IMAGE_FILES) copyTree(join(imageModule, name), join(target, IMAGE_COPY, name));
	mkdirSync(dirname(join(target, SHOW_ME_COPY)), { recursive: true });
	copyTree(showMe, join(target, SHOW_ME_COPY));
	// Its tool and visual standard are pinned beside it: the skill names them through SHOW_ME_HOME, which the program sets
	// to this folder, so every host runs the bytes this install checked instead of a Mac-only path (Rereview10-3 #1).
	for (const part of SHOW_ME_PARTS) copyTree(join(dirname(showMe), part), join(dirname(join(target, SHOW_ME_COPY)), part));
	// The same loader and checks the agent runs at start, on the bytes this install will run: the copied files, not their
	// source (a source that loads only beside files the install does not copy is refused here). Then the module's own
	// schema check, run on those same copied bytes.
	const checked = await imageModuleTools(join(target, IMAGE_COPY));
	const imageProblem = typeof checked === "string" ? checked : imageCheckProblem(join(target, IMAGE_COPY));
	if (imageProblem !== undefined) {
		throw new Error(
			`refused: ${imageProblem}; the new copy is left unused at ${target}; current is unchanged.\n` +
				"An install with it would give every new Pi thread no image tools. Ship a working subscription-images through Ship Warden, then install again.",
		);
	}
	// Live Ledger's logic module, when it has shipped. Absent: the install goes in without it, the agents run as they
	// do without Live Ledger, and the pin, this command's output and `check` say so; refusing here would refuse every
	// install until the module ships. Present: the copied bytes go through the same loader and checks the agent runs
	// at start (every export, every command file through the module's own checkQuestions), and a bad copy is refused.
	let liveLedgerPin: NonNullable<Pin["live_ledger"]>;
	if (!existsSync(liveLedger)) {
		liveLedgerPin = { pinned: false, reason: `no shipped module at ${liveLedger}; agents run without Live Ledger until it ships and the agent is installed again` };
	} else {
		const lacking = LIVE_LEDGER_PARTS.filter((part) => !existsSync(join(liveLedger, part)));
		for (const part of LIVE_LEDGER_PARTS.filter((name) => !lacking.includes(name))) copyTree(join(liveLedger, part), join(target, LIVE_LEDGER_COPY, part));
		const checked = lacking.length > 0 ? `the shipped Live Ledger module at ${liveLedger} lacks ${lacking.join(", ")}` : await liveLedgerModule(join(target, LIVE_LEDGER_COPY));
		if (typeof checked === "string") {
			throw new Error(
				`refused: ${checked}; the new copy is left unused at ${target}; current is unchanged.\n` +
					"An install with it would start every new Pi thread without Live Ledger: no ledger, and a model-written summary at every compaction. Ship a working live-ledger through Ship Warden, then install again.",
			);
		}
		liveLedgerPin = { pinned: true, sha256: liveLedgerHash(join(target, LIVE_LEDGER_COPY))! };
	}
	const toolModulePins = await pinToolModules(toolModules, target);
	if (options.runTests) {
		// The copy's own tests run inside the copy before anything points at it; a fold or rebuild that breaks the
		// agent program is refused here and live threads keep the version they have. Live Ledger's add-on test joins them
		// when its module is pinned, so it runs against the pinned bytes.
		// The tool-module loader's test joins them too, so the pinned Linear module is loaded from the pinned bytes.
		const present = (test: string) => existsSync(join(target, "throughline/durable-agent", test));
		const tests = [...AGENT_TESTS, ...(liveLedgerPin.pinned && present(LIVE_LEDGER_TEST) ? [LIVE_LEDGER_TEST] : []), ...(present(TOOL_MODULES_TEST) ? [TOOL_MODULES_TEST] : [])];
		try {
			execFileSync(process.execPath, ["--test", ...tests], { cwd: join(target, "throughline/durable-agent"), stdio: "pipe" });
		} catch (error) {
			const out = String((error as { stdout?: Buffer }).stdout ?? "").split("\n").filter((l) => /✖|^ℹ (pass|fail)/.test(l));
			throw new Error(`refused: the agent program's tests fail in the new copy (left unused at ${target}; current is unchanged):\n${out.join("\n")}`);
		}
	}
	const program = treeHash(target, programRoots(target));
	const tree = treeHash(target, COPIED.map((p) => join(target, p)));
	const pin: Pin = {
		schema: PIN_SCHEMA,
		id,
		installed_at: new Date().toISOString(),
		pi_fork: from,
		pi_commit: commit,
		throughline_commit: throughlineCommit,
		program_sha256: program.sha256,
		program_files: program.files,
		tree_sha256: tree.sha256,
		tree_files: tree.files,
		entry: join(runtime, "current", ENTRY),
		previous,
		tests_passed: options.runTests === true,
		live_ledger: liveLedgerPin,
		tool_modules: toolModulePins,
	};
	writeFileSync(join(target, "Pin.json"), `${JSON.stringify(pin, null, 2)}\n`);
	setWritable(target, false);
	return pin;
}

/** Prepare one tested, read-only version without changing the active program. */
export async function stage(
	from: string,
	runtime: string,
	throughlineCommit: string | null,
	options: InstallOptions = {},
): Promise<Pin> {
	if (options.runTests === false) throw new Error("refused: staging requires the candidate's tests; current is unchanged.");
	return stageCopy(from, runtime, throughlineCommit, { ...options, runTests: true });
}

function activate(runtime: string, id: string, requireTests: boolean, expectedPinSha256: string): Pin {
	if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new Error("refused: invalid staged version ID; current is unchanged.");
	const target = join(runtime, "versions", id);
	const pinBytes = readFileSync(join(target, "Pin.json"));
	if (!/^[a-f0-9]{64}$/.test(expectedPinSha256) || createHash("sha256").update(pinBytes).digest("hex") !== expectedPinSha256) {
		throw new Error("refused: candidate pin does not match the reviewed pin hash; current is unchanged.");
	}
	const pin = JSON.parse(pinBytes.toString("utf8")) as Pin;
	if (pin.schema !== PIN_SCHEMA || pin.id !== id) throw new Error("refused: candidate pin does not match the staged version; current is unchanged.");
	if (requireTests && pin.tests_passed !== true) throw new Error("refused: candidate tests have not passed; current is unchanged.");
	const current = readPin(runtime)?.id ?? null;
	if (current !== pin.previous) throw new Error("refused: current version changed since staging; current is unchanged.");
	if (current !== null) {
		if (readlinkSync(join(runtime, "current")) !== join("versions", current)) throw new Error("refused: current link changed since staging.");
		const previous = JSON.parse(readFileSync(join(runtime, "versions", current, "Pin.json"), "utf8")) as Pin;
		if (previous.id !== current) throw new Error("refused: previous version pin is missing or mismatched; current is unchanged.");
	}
	if (git(pin.pi_fork, "rev-parse", "HEAD") !== pin.pi_commit || git(pin.pi_fork, "status", "--porcelain", "--untracked-files=no")) {
		throw new Error("refused: fork commit or tracked files changed since staging; current is unchanged.");
	}
	const program = treeHash(target, programRoots(target));
	const tree = treeHash(target, COPIED.map((p) => join(target, p)));
	if (program.sha256 !== pin.program_sha256 || program.files !== pin.program_files || tree.sha256 !== pin.tree_sha256 || tree.files !== pin.tree_files) {
		throw new Error("refused: staged program or capability hash changed after testing; current is unchanged.");
	}
	pointCurrent(runtime, id);
	return pin;
}

/** Promote the exact tested staged bytes, only if the fork and current version are unchanged. */
export function promote(runtime: string, id: string, pinSha256: string): Pin {
	return activate(runtime, id, true, pinSha256);
}

/** Keep the ordinary install's copy, test and immediate-switch behavior. */
export async function install(
	from: string,
	runtime: string,
	throughlineCommit: string | null,
	options: InstallOptions = {},
): Promise<Pin> {
	const pin = await stageCopy(from, runtime, throughlineCommit, options);
	const pinSha256 = createHash("sha256").update(`${JSON.stringify(pin, null, 2)}\n`).digest("hex");
	return activate(runtime, pin.id, false, pinSha256);
}

export function rollback(runtime: string): Pin {
	const pin = readPin(runtime);
	if (!pin?.previous) throw new Error("refused: the current install names no previous version to go back to.");
	if (!existsSync(join(runtime, "versions", pin.previous, "Pin.json"))) {
		throw new Error(`refused: the previous version ${pin.previous} is missing from ${join(runtime, "versions")}.`);
	}
	pointCurrent(runtime, pin.previous);
	return readPin(runtime) as Pin;
}

export interface CheckResult {
	ok: boolean;
	problems: string[];
	/** True statements that are not regressions, such as an install that runs without Live Ledger because none has shipped. */
	notes: string[];
	facts: Record<string, unknown>;
}

function shellValue(file: string, name: string): string | null {
	if (!existsSync(file)) return null;
	const m = readFileSync(file, "utf8").match(new RegExp(`^\\s*${name}='([^']*)'`, "m"));
	return m ? m[1] : null;
}

export function check(runtime: string, imageModule = SHIPPED_IMAGE_MODULE, showMe = SHIPPED_SHOW_ME, liveLedger = SHIPPED_LIVE_LEDGER, toolModules = SHIPPED_TOOLS_ROOT): CheckResult {
	const problems: string[] = [];
	const notes: string[] = [];
	const facts: Record<string, unknown> = {};
	const expectedEntry = join(runtime, "current", ENTRY);
	const pin = readPin(runtime);
	if (!pin) {
		problems.push(`no installed agent program at ${join(runtime, "current")}; live Pi threads cannot start from it`);
	} else {
		facts.version = pin.id;
		facts.pi_commit = pin.pi_commit;
		const versionDir = join(runtime, "versions", pin.id);
		const program = treeHash(versionDir, programRoots(versionDir));
		facts.program_sha256 = program.sha256;
		if (program.sha256 !== pin.program_sha256) {
			problems.push(`the installed agent program changed after install (hash ${program.sha256.slice(0, 12)}, pinned ${pin.program_sha256.slice(0, 12)})`);
		}
		if (statSync(join(versionDir, ENTRY)).mode & 0o222) problems.push("the installed agent program is writable again");
		// A newer ship of subscription-images reaches threads only through the next install; say when one is waiting.
		const pinned = treeHash(join(versionDir, IMAGE_COPY), IMAGE_FILES.map((name) => join(versionDir, IMAGE_COPY, name)));
		const shipped = treeHash(imageModule, IMAGE_FILES.map((name) => join(imageModule, name)));
		facts.image_module_sha256 = pinned.sha256;
		if (pinned.sha256 !== shipped.sha256) problems.push("image module pinned older than shipped; the next agent install picks it up");
		const pinnedShowMe = join(versionDir, SHOW_ME_COPY);
		if (!existsSync(pinnedShowMe)) problems.push("the install has no pinned show-me skill; /show-me is not listed as a command in Durable threads");
		else if (existsSync(showMe) && !readFileSync(pinnedShowMe).equals(readFileSync(showMe))) {
			problems.push("show-me skill pinned older than shipped; the next agent install picks it up");
		}
		// Live Ledger: pinned with the install, or absent from it. A module that shipped after the install, or a newer one,
		// reaches threads only through the next install.
		const pinnedLedger = liveLedgerHash(join(versionDir, LIVE_LEDGER_COPY));
		const shippedLedger = liveLedgerHash(liveLedger);
		facts.live_ledger = pinnedLedger === undefined ? "not installed" : pinnedLedger;
		if (pinnedLedger === undefined && shippedLedger === undefined) notes.push(`installed without Live Ledger: no shipped module at ${liveLedger}; agents run as they do without it`);
		else if (pinnedLedger === undefined) problems.push("Live Ledger has shipped and this install has none; the next agent install picks it up");
		else if (shippedLedger !== undefined && shippedLedger !== pinnedLedger) problems.push("live ledger module pinned older than shipped; the next agent install picks it up");
		// Tool modules: a newer ship of one, or a component that began to offer tools after this install, reaches threads
		// only through the next install. The shipped side is hashed over the files the pin names; a changed list of files
		// is a changed pi-tools.mjs, which is one of them.
		const pinnedModules = pin.tool_modules ?? [];
		facts.tool_modules = Object.fromEntries(pinnedModules.map((module) => [module.name, module.sha256]));
		const shippedModules = shippedToolModules(toolModules);
		for (const module of pinnedModules) {
			if (!shippedModules.includes(module.name)) problems.push(`tool module ${module.name} is pinned and no longer shipped at ${join(toolModules, module.name)}; the next agent install drops its tools`);
			else if (toolModuleHash(join(toolModules, module.name), module.files) !== module.sha256) problems.push(`tool module ${module.name} pinned older than shipped; the next agent install picks it up`);
		}
		for (const name of shippedModules) {
			if (!pinnedModules.some((module) => module.name === name)) problems.push(`tool module ${name} has shipped and this install has none; the next agent install picks it up`);
		}
		try {
			git(pin.pi_fork, "merge-base", "--is-ancestor", pin.pi_commit, "main");
		} catch {
			problems.push(`the Pi fork's main no longer contains the installed commit ${pin.pi_commit.slice(0, 12)}`);
		}
		if (pin.throughline_commit) {
			try {
				git(THROUGHLINE_FORK, "merge-base", "--is-ancestor", pin.throughline_commit, "main");
			} catch {
				problems.push(`the ThroughLine fork's main no longer contains the installed server build ${pin.throughline_commit.slice(0, 12)}`);
			}
		}
	}
	const node = shellValue(STATIC_CONFIG, "RYAN_FCCL_REAL_NODE");
	facts.launcher_node = node;
	if (!node || !existsSync(node)) problems.push(`the node the launcher runs the agent with is missing (${node ?? "unset"}); a Homebrew node upgrade removes old versions`);
	const configured = shellValue(STATIC_CONFIG, "RYAN_FCCL_PI_DURABLE_AGENT");
	const embedded = shellValue(LAUNCHER, "EMBEDDED_PI_DURABLE_AGENT");
	facts.launcher_agent_path = configured;
	if (configured !== expectedEntry) problems.push(`the launcher's agent path is ${configured ?? "unset"}, expected ${expectedEntry}`);
	if (embedded !== expectedEntry) problems.push(`the launcher's built-in agent path is ${embedded ?? "unset"}, expected ${expectedEntry}`);
	if (!existsSync(APP_ASAR)) {
		problems.push(`ThroughLine is not installed at ${APP_ASAR}`);
	} else {
		const asar = readFileSync(APP_ASAR);
		const missing = missingClientMarkers(asar);
		facts.app_has_durable_client = missing.length === 0;
		if (missing.length) problems.push(`the installed ThroughLine app lacks the Pi Durable client (missing ${missing.join(", ")}); Durable threads will not start`);
	}
	return { ok: problems.length === 0, problems, notes, facts };
}

function writeService(file: string, result: CheckResult): void {
	const row = {
		name: "pi-durable-guard",
		display_name: "Pi Durable setup",
		status: result.ok ? "ok" : "fail",
		message: result.ok
			? `holds · agent ${String(result.facts.version ?? "").slice(0, 12)} pinned and read-only · launcher path right · app has the Durable client${result.notes.map((note) => ` · ${note}`).join("")}`
			: `REGRESSED · ${result.problems.join(" · ")}`,
		timestamp: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
		icon: "🧷",
	};
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(row, null, 2)}\n`);
	renameSync(tmp, file);
}

async function main(): Promise<void> {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		options: {
			from: { type: "string", default: DEFAULT_FROM },
			runtime: { type: "string", default: DEFAULT_RUNTIME },
			"throughline-commit": { type: "string" },
			service: { type: "string" },
			json: { type: "boolean", default: false },
			"skip-tests": { type: "boolean", default: false },
			"image-module": { type: "string", default: SHIPPED_IMAGE_MODULE },
			"show-me": { type: "string", default: SHIPPED_SHOW_ME },
			"live-ledger": { type: "string", default: SHIPPED_LIVE_LEDGER },
			"tool-modules": { type: "string", default: SHIPPED_TOOLS_ROOT },
			"pin-sha256": { type: "string" },
		},
	});
	const runtime = resolve(values.runtime as string);
	const verb = positionals[0];
	try {
		if (verb === "install" || verb === "stage") {
			if (verb === "stage" && values["skip-tests"]) throw new Error("refused: staging cannot skip the candidate tests; current is unchanged.");
			const prepare = verb === "stage" ? stage : install;
			const pin = await prepare(resolve(values.from as string), runtime, (values["throughline-commit"] as string) ?? null, {
					runTests: !values["skip-tests"],
					imageModule: resolve(values["image-module"] as string),
					showMe: resolve(values["show-me"] as string),
					liveLedger: resolve(values["live-ledger"] as string),
					toolModules: resolve(values["tool-modules"] as string),
				});
			console.log(JSON.stringify(pin, null, 2));
			if (pin.live_ledger?.pinned === false) console.error(`installed without Live Ledger: ${pin.live_ledger.reason}`);
		} else if (verb === "promote") {
			if (!positionals[1] || !values["pin-sha256"]) throw new Error("refused: name the staged version and its reviewed pin hash; current is unchanged.");
			console.log(JSON.stringify(promote(runtime, positionals[1], values["pin-sha256"] as string), null, 2));
		} else if (verb === "rollback") {
			console.log(JSON.stringify(rollback(runtime), null, 2));
		} else if (verb === "check") {
			const result = check(runtime);
			if (values.service) writeService(values.service as string, result);
			const noted = result.notes.map((note) => `\n- ${note}`).join("");
			console.log(values.json ? JSON.stringify(result, null, 2) : result.ok ? `pi-durable-guard: holds${noted}` : `pi-durable-guard: REGRESSED\n- ${result.problems.join("\n- ")}${noted}`);
			process.exitCode = result.ok ? 0 : 1;
		} else {
			console.error("usage: runtime.ts install|stage|promote <id> --pin-sha256 <sha>|rollback|check [--runtime <dir>] [--from <pi root>] [--throughline-commit <sha>] [--service <file>] [--json]");
			process.exitCode = 2;
		}
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		// A check that could not run exits 3, so the Health Hub adapter tells it apart from a check that found a regression.
		process.exitCode = verb === "check" ? 3 : 1;
	}
}

// Compared through realpath: the adapter runs this file through the <runtime>/current link, while import.meta.url is resolved.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main();
