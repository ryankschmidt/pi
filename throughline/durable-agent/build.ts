#!/usr/bin/env node
// Builds the Pi Durable agent program into the files Ship Warden ships to /Users/Admin/core-root/src/tools/pi-durable-agent/
// (Nov 23, 2026). It replaced install/runtime.ts, which copied the whole fork (about 0.76 GB) into a new folder per install.
//
//   node build.ts <out folder>
//
// Writes into <out folder>, after emptying it:
//   main.mjs            the program in one file: this folder's src/main.ts with the workspace packages' built dist and
//                       node_modules, Photon's WebAssembly, and the reaper's own built source, which it starts with
//                       `node -e`. A running program reads nothing from this folder after it starts.
//   pi/                 the coding agent's package.json, README.md and docs/ (the prompt names them, and the
//                       coding agent reads its package.json as it loads; built-env.ts points it here)
//   pi-durable/         Pi Durable's package.json, README.md and docs/ (the prompt names them)
//   Pi-Features-Manifest.json  the Pi features manifest (infra/pi-harness in Workbench, or PI_DURABLE_FEATURES): the
//                       program reads this copy at start for every shared feature's folder and contract (src/shipped.ts)
//   Build-Record.json   the fork commit, Pi Durable's version, and the sha256 and size of every file above
//
// The fork must be on main with no tracked change; the commit is read before and after the build, so an edit made while
// it runs is refused rather than built under a commit that does not hold it. The same commit always gives the same bytes.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
	files: { path: string; sha256: string; bytes: number }[];
};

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
	const value = { commit, durableVersion: durable.version, reaperSource: reaper.outputFiles[0].text, photonWasm: wasm.toString("base64") };
	await esbuild.build({
		...common(),
		entryPoints: [join(PROGRAM, "src/main.ts")],
		outfile: join(out, "main.mjs"),
		banner: { js: BANNER },
		define: { PI_DURABLE_BUILD: JSON.stringify(value) },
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
	const record: BuildRecord = { schema: BUILD_RECORD_SCHEMA, commit, durable_version: durable.version, files: filesOf(out) };
	writeFileSync(join(out, "Build-Record.json"), `${JSON.stringify(record, null, 2)}\n`);
	return record;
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
