#!/usr/bin/env node
// Builds the Pi Durable agent program into the files Ship Warden ships to /Users/Admin/core-root/src/tools/pi-durable-agent/
// (Nov 23, 2026). It replaced install/runtime.ts, which copied the whole fork (about 0.76 GB) into a new folder per install.
//
//   node build.ts <out folder>
//
// Writes into <out folder>, after emptying it:
//   main.mjs            the program in one file: this folder's src/main.ts with the workspace packages' built dist and
//                       node_modules, Photon's WebAssembly, the reaper's own built source, which it starts with
//                       `node -e`, and Code Mode's QuickJS WebAssembly and worker module (src/codemode-sandbox.ts).
//                       A running program reads nothing from this folder after it starts.
//   rpc.mjs             the RPC program on Pi Durable in one file (src/rpc.ts): what T3 Code starts as its Pi binary. It
//                       speaks Pi's RPC on its own stdin and stdout and starts the main.mjs beside it; it carries none
//                       of main.mjs's packages, so it starts in a fraction of the time.
//   pi/                 the coding agent's package.json, README.md and docs/ (the prompt names them, and the
//                       coding agent reads its package.json as it loads; built-env.ts points it here)
//   pi-durable/         Pi Durable's package.json, README.md and docs/ (the prompt names them)
//   Pi-Features-Manifest.json  the Pi features manifest (infra/pi-harness in Workbench, or PI_DURABLE_FEATURES): the
//                       program reads this copy at start for every shared feature's folder and contract (src/shipped.ts)
//   Build-Record.json   the fork commit, Pi Durable's version, and the sha256 and size of every file above
//
// The fork must be on main with no tracked change; the commit is read before and after the build, so an edit made while
// it runs is refused rather than built under a commit that does not hold it. The same commit always gives the same bytes.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClaudeCodeFacts } from "./src/claude-code-version.ts";
import { MANIFEST_FILE, sharedFeatures, TIER1_MANIFEST } from "./src/shipped.ts";

export const BUILD_RECORD_SCHEMA = "throughline.pi-durable-agent-build.v1";
const PROGRAM = dirname(fileURLToPath(import.meta.url));
const FORK = resolve(PROGRAM, "../..");
const require = createRequire(join(PROGRAM, "package.json"));
const esbuild = require(join(FORK, "node_modules/esbuild")) as typeof import("esbuild");
// The packages' built dist, as the installed program ran them; never their TypeScript source through a tsconfig path.
const TSCONFIG = join(PROGRAM, "tsconfig.json");
// CommonJS packages inside an ES module bundle call `require` (undici: "Dynamic require of node:assert").
const BANNER = 'import { createRequire as __piDurableRequire } from "node:module"; const require = __piDurableRequire(import.meta.url);';

export type BuildRecord = {
	schema: typeof BUILD_RECORD_SCHEMA;
	commit: string;
	durable_version: string;
	/**
	 * What this build's Claude subscription requests announce, read by `ryan model check` (Nov 23, 2026,
	 * Build-Record-Fields-Needed.md): Pi's built-in Claude Code version in the pi-ai output the bundle carries, and
	 * whether the program replaces it with the pinned Claude Code's (`pinned`) or sends it unchanged (`builtin`). Both
	 * are the built program's own answer (`builtClaudeCodeFacts`), never read from source text.
	 */
	claude_code: ClaudeCodeFacts;
	/**
	 * Each workspace package's compiled output (`packages/<name>/dist`) the bundle was made from, as one sha256 over its
	 * files' paths and hashes: that output is not in git, so the commit alone does not say what was compiled.
	 */
	compiled: { package: string; sha256: string; files: number }[];
	files: { path: string; sha256: string; bytes: number }[];
};

/**
 * The Claude Code facts of the built program, from the built program: one run of `main.mjs --check-components` (one
 * child; it starts the image feature's checker, one at a time), whose `claude_code` is found by sending one request
 * through the program's own models and wiring, caught before it leaves the machine (src/claude-code-version.ts). Until
 * Nov 23, 2026 this matched three text patterns in main.ts, the fault the engine was removing from `ryan model check`.
 */
export function builtClaudeCodeFacts(mainMjs: string): ClaudeCodeFacts {
	const run = spawnSync(process.execPath, [mainMjs, "--check-components"], { cwd: dirname(mainMjs), encoding: "utf8", timeout: 120_000 });
	return claudeCodeFactsFromCheck(run.stdout ?? "", `${run.stderr ?? ""}${run.error ? String(run.error) : ""}`);
}

/** The `claude_code` facts in a `--check-components` line, refused in words unless both fields are well formed. */
export function claudeCodeFactsFromCheck(stdout: string, stderr = ""): ClaudeCodeFacts {
	const line = stdout.split("\n").find((candidate) => candidate.startsWith("{"));
	const facts = (line === undefined ? undefined : (JSON.parse(line) as { claude_code?: Partial<ClaudeCodeFacts> & { error?: string } }).claude_code) ?? undefined;
	if (facts === undefined) throw new Error(`refused: the built program's --check-components gave no claude_code: ${stderr.trim() || stdout.trim() || "no output"}`);
	if (facts.error !== undefined) throw new Error(`refused: the built program could not say which Claude Code version it announces: ${facts.error}`);
	if (typeof facts.builtin_version !== "string" || !/^\d+\.\d+\.\d+$/.test(facts.builtin_version) || (facts.announces !== "pinned" && facts.announces !== "builtin")) {
		throw new Error(`refused: the built program's claude_code is not well formed: ${JSON.stringify(facts)}`);
	}
	return { builtin_version: facts.builtin_version, announces: facts.announces };
}

/** Every workspace package's compiled output under `fork`, with one sha256 over its sorted files' paths and hashes. */
export function compiledOutputs(fork: string): BuildRecord["compiled"] {
	const packages = join(fork, "packages");
	return readdirSync(packages)
		.sort()
		.filter((name) => existsSync(join(packages, name, "dist")))
		.map((name) => {
			const files = filesOf(join(packages, name, "dist"));
			const sha256 = createHash("sha256").update(files.map((file) => `${file.path} ${file.sha256}\n`).join("")).digest("hex");
			return { package: name, sha256, files: files.length };
		});
}

/** Builds the program at the fork's current commit into `out` and returns its record. */
export async function build(out: string): Promise<BuildRecord> {
	const commit = cleanMainCommit();
	const record = await bundle(out, commit);
	if (cleanMainCommit() !== commit) throw new Error(`refused: the fork moved off ${commit.slice(0, 12)} while it was built; build again`);
	return record;
}

/** Bundles the fork's working tree into `out` under the name `commit`, with no git check: `build` is the one that ships. */
export async function bundle(out: string, commit: string): Promise<BuildRecord> {
	const durable = JSON.parse(readFileSync(join(FORK, "packages/durable/package.json"), "utf8")) as { version: string };
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out, { recursive: true });
	const reaper = await esbuild.build({
		...common(),
		entryPoints: [join(PROGRAM, "src/reaper.ts")],
		define: { PI_DURABLE_BUILD: "undefined" },
		write: false,
	});
	const wasm = readFileSync(require.resolve("@silvia-odwyer/photon/photon_rs_bg.wasm"));
	const value = { commit, durableVersion: durable.version, reaperSource: reaper.outputFiles[0].text, photonWasm: wasm.toString("base64"), ...(await codemodeParts()) };
	await esbuild.build({
		...common(),
		entryPoints: [join(PROGRAM, "src/main.ts")],
		outfile: join(out, "main.mjs"),
		banner: { js: BANNER },
		define: { PI_DURABLE_BUILD: JSON.stringify(value) },
	});
	await esbuild.build({
		...common(),
		entryPoints: [join(PROGRAM, "src/rpc.ts")],
		outfile: join(out, "rpc.mjs"),
		banner: { js: BANNER },
		define: { PI_DURABLE_BUILD: "undefined" },
	});
	const codingAgent = join(FORK, "packages/coding-agent");
	// Not examples/: its TypeScript sources may not ship to a runtime folder (Ryan, Aug 10, 2026: "we never ship raw source
	// like .ts"), and Ship Warden's contract validator refuses them; a built program's prompt names no examples folder.
	for (const part of ["package.json", "README.md", "docs"]) cpSync(join(codingAgent, part), join(out, "pi", part), { recursive: true });
	for (const part of ["package.json", "README.md", "docs"]) cpSync(join(FORK, "packages/durable", part), join(out, "pi-durable", part), { recursive: true });
	// The manifest the program will read: refused here, before it ships, when it is not one the loader can read.
	const manifest = process.env.PI_DURABLE_FEATURES ?? TIER1_MANIFEST;
	sharedFeatures(JSON.parse(readFileSync(manifest, "utf8")));
	cpSync(manifest, join(out, MANIFEST_FILE));
	const record: BuildRecord = {
		schema: BUILD_RECORD_SCHEMA,
		commit,
		durable_version: durable.version,
		claude_code: builtClaudeCodeFacts(join(out, "main.mjs")),
		compiled: compiledOutputs(FORK),
		files: filesOf(out),
	};
	writeFileSync(join(out, "Build-Record.json"), `${JSON.stringify(record, null, 2)}\n`);
	return record;
}

/**
 * Code Mode's two parts that a one-file program cannot find beside itself: QuickJS's WebAssembly and the worker module
 * each script runs in. src/codemode-sandbox.ts hands them to the codemode package through its `wasm` and `workerUrl` options.
 */
export async function codemodeParts(): Promise<{ quickjsWasm: string; codemodeWorkerSource: string }> {
	const codemode = join(FORK, "packages/codemode");
	const worker = await esbuild.build({
		...common(),
		entryPoints: [join(codemode, "dist/runtime/worker.js")],
		define: { PI_DURABLE_BUILD: "undefined" },
		write: false,
	});
	const wasm = readFileSync(createRequire(join(codemode, "package.json")).resolve("quickjs-wasi/quickjs.wasm"));
	return { quickjsWasm: wasm.toString("base64"), codemodeWorkerSource: worker.outputFiles[0].text };
}

function common() {
	return {
		bundle: true,
		platform: "node" as const,
		format: "esm" as const,
		target: "node24",
		tsconfig: TSCONFIG,
		legalComments: "none" as const,
		logLevel: "warning" as const,
		// Durable and the coding agent load packages by optional dynamic import; those stay out unless reached.
		external: ["bun:*"],
	};
}

/** The fork's HEAD, refused unless it is main with no tracked change. */
function cleanMainCommit(): string {
	const git = (...args: string[]) => execFileSync("git", ["-C", FORK, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	const branch = git("rev-parse", "--abbrev-ref", "HEAD");
	if (branch !== "main") throw new Error(`refused: the Pi fork is on ${branch}; the program is built only from main`);
	const dirty = git("status", "--porcelain", "--untracked-files=no");
	if (dirty) throw new Error(`refused: the Pi fork has tracked changes no commit holds:\n${dirty}\nCommit them, then build again.`);
	return git("rev-parse", "HEAD");
}

/** Every file under `out`, sorted, with its sha256 and size. */
export function filesOf(out: string): BuildRecord["files"] {
	const files: BuildRecord["files"] = [];
	const walk = (path: string): void => {
		const stat = lstatSync(path);
		if (stat.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
		else if (stat.isFile() && relative(out, path) !== "Build-Record.json") {
			const bytes = readFileSync(path);
			files.push({ path: relative(out, path), sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length });
		}
	};
	if (existsSync(out)) walk(out);
	return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const out = process.argv[2];
	if (!out) {
		process.stderr.write("usage: node build.ts <out folder>\n");
		process.exit(2);
	}
	try {
		const record = await build(resolve(out));
		process.stdout.write(`${JSON.stringify({ ok: true, commit: record.commit, files: record.files.length, bytes: record.files.reduce((sum, file) => sum + file.bytes, 0) })}\n`);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	}
}
