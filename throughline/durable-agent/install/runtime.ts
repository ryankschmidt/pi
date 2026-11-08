#!/usr/bin/env node
// Installs the Pi Durable agent program into a versioned, read-only runtime folder, and checks that the
// working setup is still in place and that both forks' main lines hold what is installed (Nov 7-8, 2026).
//
// Live ThroughLine Pi threads start `ryan-pi agent`, which runs the agent program's main.ts. Running it from the
// Pi fork's working tree meant any edit, branch switch, rebuild or upstream fold there changed every live thread at
// its next start. This program builds the fork (npm run build:offline), copies what the agent program needs (its own
// folder, the workspace packages' built dist, node_modules) into <runtime>/versions/<id>/, makes it read-only, pins
// its hash, and points <runtime>/current at it. The launcher's agent path is
// <runtime>/current/throughline/durable-agent/src/main.ts.
//
//   node install/runtime.ts install  [--from <pi fork root>] [--runtime <dir>] [--skip-tests]
//   node install/runtime.ts rollback [--runtime <dir>]
//   node install/runtime.ts check    [--runtime <dir>] [--service <health hub service json>] [--json]
//
// check also measures drift between each installed part and its fork's main (install/drift.ts). It exits 0 when
// everything holds, 1 on drift or a regression, 3 when it could not run; with --service it writes a Health Hub row.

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
import { compare, DESCRIPTOR_URL, type Finding, git, serverFinding, shellFinding } from "./drift.ts";

export const PIN_SCHEMA = "throughline.pi-durable-agent-pin.v1";
/** Shown on the row and in --json, so a rollback to a copy with an older guard is visible. */
export const CHECK_VERSION = "drift-by-file.v2";
const HOME = homedir();
export const DEFAULT_RUNTIME = join(HOME, ".local/share/pi-durable-agent");
const DEFAULT_FROM = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ENTRY = "throughline/durable-agent/src/main.ts";

/** What the copy holds: the top-level paths taken from the Pi fork root. */
const COPIED = ["package.json", "node_modules", "packages", "throughline/durable-agent"];
/** The agent program's own tests, run inside a new copy before it is switched in. */
const AGENT_TESTS = ["test/program.test.ts", "test/carry.test.ts", "test/reaper.test.ts"];
/** The program hash covers the code that runs: the agent program and every workspace package's dist. */
function programRoots(root: string): string[] {
	const roots = [join(root, "throughline/durable-agent/src"), join(root, "throughline/durable-agent/package.json")];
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
	program_sha256: string;
	program_files: number;
	tree_sha256: string;
	tree_files: number;
	entry: string;
	previous: string | null;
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

export function readPin(runtime: string): Pin | null {
	const file = join(runtime, "current", "Pin.json");
	return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Pin) : null;
}

/** Installs the build of the Pi fork's main commit as a new read-only copy and points current at it. */
export function install(from: string, runtime: string, options: { runTests?: boolean } = {}): Pin {
	refuseUnclean(from, "before the build");
	const branch = git(from, "rev-parse", "--abbrev-ref", "HEAD");
	if (branch !== "main") throw new Error(`refused: the Pi fork is on ${branch}; install only from main.`);
	const commit = git(from, "rev-parse", "HEAD");
	// The workspace packages' dist is gitignored, so it is rebuilt from the commit's source rather than copied as found:
	// a stale dist would run while the pin names a commit whose source differs.
	try {
		execFileSync("npm", ["run", "build:offline"], { cwd: from, stdio: "pipe" });
	} catch (error) {
		const failed = error as { stdout?: Buffer; stderr?: Buffer };
		const out = `${String(failed.stdout ?? "")}${String(failed.stderr ?? "")}`.trim().split("\n").slice(-20);
		throw new Error(`refused: npm run build:offline failed in ${from}; current is unchanged:\n${out.join("\n")}`);
	}
	refuseUnclean(from, "after the build");
	const previous = readPin(runtime)?.id ?? null;
	const id = `${commit.slice(0, 12)}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
	const target = join(runtime, "versions", id);
	mkdirSync(join(target, "throughline"), { recursive: true });
	for (const path of COPIED) {
		// APFS clones: a later edit in the fork never reaches this copy.
		execFileSync("cp", ["-cR", join(from, path), join(target, dirname(path) === "." ? "" : dirname(path))]);
	}
	if (!existsSync(join(target, ENTRY))) throw new Error(`refused: the copy has no ${ENTRY}`);
	if (options.runTests) {
		// The copy's own tests run inside the copy before anything points at it; a fold or rebuild that breaks the
		// agent program is refused here and live threads keep the version they have.
		try {
			execFileSync(process.execPath, ["--test", ...AGENT_TESTS], { cwd: join(target, "throughline/durable-agent"), stdio: "pipe" });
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
		program_sha256: program.sha256,
		program_files: program.files,
		tree_sha256: tree.sha256,
		tree_files: tree.files,
		entry: join(runtime, "current", ENTRY),
		previous,
	};
	writeFileSync(join(target, "Pin.json"), `${JSON.stringify(pin, null, 2)}\n`);
	setWritable(target, false);
	pointCurrent(runtime, id);
	return pin;
}

/**
 * Refuses a fork whose working tree is not exactly its commit: changed tracked files anywhere, or files git neither
 * tracks nor ignores under the copied paths (they would be copied and run while the pin names a commit without them).
 */
function refuseUnclean(from: string, when: string): void {
	const dirty = git(from, "status", "--porcelain", "--untracked-files=no");
	const untracked = git(from, "status", "--porcelain", "--untracked-files=all", "--", ...COPIED.filter((p) => p !== "node_modules"))
		.split("\n")
		.filter((line) => line.startsWith("??"));
	if (!dirty && !untracked.length) return;
	throw new Error(
		`refused: ${when}, the Pi fork at ${from} differs from its commit:\n${[dirty, ...untracked].filter(Boolean).join("\n")}\n` +
			"The installed agent program must be the build of a commit on the fork's main, so a later build from main carries it. Commit or set them aside, then install again.",
	);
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

/** Overall status: fail on a regression, lost installed work or an unknown identity; warn on main ahead or an unread server. */
export type CheckStatus = "ok" | "warn" | "fail";

export interface CheckResult {
	status: CheckStatus;
	problems: string[];
	findings: Finding[];
	facts: Record<string, unknown>;
}

/** Where check reads the setup from; tests point these at fixtures. */
export interface CheckEnv {
	throughlineFork: string;
	appAsar: string;
	descriptorUrl: string;
	staticConfig: string;
	launcher: string;
}

/** The live Mac setup. */
export const DEFAULT_CHECK_ENV: CheckEnv = {
	throughlineFork: join(HOME, "throughline"),
	appAsar: "/Applications/ThroughLine.app/Contents/Resources/app.asar",
	descriptorUrl: DESCRIPTOR_URL,
	staticConfig: join(HOME, ".local/state/ryan/fccl/static-shim-config.sh"),
	launcher: join(HOME, ".local/bin/ryan-pi"),
};

function shellValue(file: string, name: string): string | null {
	if (!existsSync(file)) return null;
	const m = readFileSync(file, "utf8").match(new RegExp(`^\\s*${name}='([^']*)'`, "m"));
	return m ? m[1] : null;
}

/** Checks the installed copy, the launcher and ThroughLine, and measures each installed part against its fork's main. */
export async function check(runtime: string, env: CheckEnv = DEFAULT_CHECK_ENV): Promise<CheckResult> {
	const problems: string[] = [];
	const findings: Finding[] = [];
	const facts: Record<string, unknown> = { check_version: CHECK_VERSION };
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
		findings.push(compare("pi-agent", pin.pi_fork, pin.pi_commit, `pi_commit in ${join(versionDir, "Pin.json")}`));
	}
	const node = shellValue(env.staticConfig, "RYAN_FCCL_REAL_NODE");
	facts.launcher_node = node;
	if (!node || !existsSync(node)) problems.push(`the node the launcher runs the agent with is missing (${node ?? "unset"}); a Homebrew node upgrade removes old versions`);
	const configured = shellValue(env.staticConfig, "RYAN_FCCL_PI_DURABLE_AGENT");
	const embedded = shellValue(env.launcher, "EMBEDDED_PI_DURABLE_AGENT");
	facts.launcher_agent_path = configured;
	if (configured !== expectedEntry) problems.push(`the launcher's agent path is ${configured ?? "unset"}, expected ${expectedEntry}`);
	if (embedded !== expectedEntry) problems.push(`the launcher's built-in agent path is ${embedded ?? "unset"}, expected ${expectedEntry}`);
	const server = await serverFinding(env.throughlineFork, env.descriptorUrl);
	findings.push(server.finding);
	if (server.problem) problems.push(server.problem);
	if (!existsSync(env.appAsar)) {
		problems.push(`ThroughLine is not installed at ${env.appAsar}`);
	} else {
		const shell = shellFinding(env.throughlineFork, env.appAsar);
		findings.push(shell.finding);
		problems.push(...shell.problems);
	}
	return { status: statusOf(problems, findings), problems, findings, facts };
}

function statusOf(problems: string[], findings: Finding[]): CheckStatus {
	if (problems.length || findings.some((f) => f.result === "unknown" || f.result === "main-lacks-installed")) return "fail";
	return findings.some((f) => f.result === "main-ahead" || f.result === "unread") ? "warn" : "ok";
}

/** The Health Hub row text, generated from the findings: DRIFT for warn, REGRESSED for fail. */
export function rowMessage(result: CheckResult): string {
	if (result.status === "ok") {
		return `holds · agent ${String(result.facts.version ?? "").slice(0, 12)} pinned and read-only · launcher path right · ${result.findings.map(describeFinding).join(" · ")}`;
	}
	const drift = result.findings.filter((f) => f.result !== "equal").map(describeFinding);
	return `${result.status === "fail" ? "REGRESSED" : "DRIFT"} · ${[...result.problems, ...drift].join(" · ")}`;
}

const SHOWN_FILES = 3;

function describeFinding(f: Finding): string {
	const at = (c: string | null) => (c ? c.slice(0, 12) : "none");
	const files = f.files.slice(0, SHOWN_FILES).join(", ") + (f.files.length > SHOWN_FILES ? ` (+${f.files.length - SHOWN_FILES} more)` : "");
	switch (f.result) {
		case "equal":
			return `${f.part} ${at(f.installed_commit)} equal to main`;
		case "main-ahead":
			return `${f.part}: main ${at(f.main_commit)} is ${f.commits} commit(s) ahead of installed ${at(f.installed_commit)} in ${files}; the next install puts them on live threads at once`;
		case "main-lacks-installed":
			return `${f.part}: main ${at(f.main_commit)} lacks installed work from ${at(f.installed_commit)} in ${files}; the next install from main would drop it`;
		case "unknown":
			return `${f.part}: installed identity unknown (${f.detail ?? f.identity_source}); drift cannot be measured`;
		case "unread":
			return `${f.part}: not read (${f.detail ?? f.identity_source})`;
	}
}

function writeService(file: string, result: CheckResult): void {
	const row = {
		name: "pi-durable-guard",
		display_name: "Pi Durable setup",
		status: result.status,
		message: rowMessage(result),
		check_version: CHECK_VERSION,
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
			service: { type: "string" },
			json: { type: "boolean", default: false },
			"skip-tests": { type: "boolean", default: false },
		},
	});
	const runtime = resolve(values.runtime as string);
	const verb = positionals[0];
	try {
		if (verb === "install") {
			const pin = install(resolve(values.from as string), runtime, { runTests: !values["skip-tests"] });
			console.log(JSON.stringify(pin, null, 2));
		} else if (verb === "rollback") {
			console.log(JSON.stringify(rollback(runtime), null, 2));
		} else if (verb === "check") {
			const result = await check(runtime);
			if (values.service) writeService(values.service as string, result);
			console.log(values.json ? JSON.stringify(result, null, 2) : `pi-durable-guard: ${rowMessage(result)}`);
			process.exitCode = result.status === "ok" ? 0 : 1;
		} else {
			console.error("usage: runtime.ts install|rollback|check [--runtime <dir>] [--from <pi root>] [--service <file>] [--json] [--skip-tests]");
			process.exitCode = 2;
		}
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		// A check that could not run exits 3, so the Health Hub adapter tells it apart from a check that found drift or a regression.
		process.exitCode = verb === "check" ? 3 : 1;
	}
}

// Compared through realpath: the adapter runs this file through the <runtime>/current link, while import.meta.url is resolved.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main();
