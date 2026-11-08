// Measures drift between what is installed and each fork's main line, per installed part and by file (Nov 8, 2026).
//
// Three parts are installed: the Pi Durable agent copy, ThroughLine's running server and ThroughLine's desktop shell.
// Each part's real commit is read from what is installed or running (the pin, the server's public descriptor, the
// app.asar package.json), then compared with that fork's refs/heads/main over only the paths the part is built from.
// So a fold or edit sitting on main is reported before the next install puts it on live threads, and work that main
// would drop is reported as a failure. Reads git, files and one HTTP route; keeps no state.

import { execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, readSync } from "node:fs";

/** What the comparison found for one installed part. */
export type DriftResult = "equal" | "main-ahead" | "main-lacks-installed" | "unknown" | "unread";

/** The installed parts this check covers. */
export type Part = "pi-agent" | "throughline-server" | "throughline-shell";

/** One typed finding per installed part; the Health Hub row and --json are generated from these. */
export interface Finding {
	part: Part;
	installed_commit: string | null;
	identity_source: string;
	main_commit: string | null;
	result: DriftResult;
	/** Commits touching the part's paths: on main and not installed (main-ahead), or installed and not on main. */
	commits: number;
	/** Scoped files that differ: what main would add (main-ahead) or what main would drop (main-lacks-installed). */
	files: string[];
	detail: string | null;
}

// The core-root git on PATH is a wrapper that cuts long output; the Homebrew binary is the real one on this Mac.
const GIT = existsSync("/opt/homebrew/bin/git") ? "/opt/homebrew/bin/git" : "git";

/** Runs a read-only git command in a repository and returns trimmed stdout. */
export function git(cwd: string, ...args: string[]): string {
	return execFileSync(GIT, ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// Files that never enter ThroughLine's bundle; a change to them alone is not drift.
const THROUGHLINE_EXCLUDES = [":(exclude,glob)**/*.test.*", ":(exclude,glob)**/testing/**", ":(exclude,glob)**/*.testkit.*", ":(exclude)apps/server/integration"];
const THROUGHLINE_ROOT = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "patches", ".pnpmfile.cjs", "tsconfig.base.json", "vite.config.ts", "scripts/lib", "packages"];

/**
 * The paths each part is built from, as git pathspecs. Pi: the tracked part of what the installer copies plus its build
 * inputs. ThroughLine: what its server and shell bundles are built from.
 */
export const SCOPES: Record<Part, string[]> = {
	"pi-agent": ["package.json", "packages", "throughline/durable-agent", "package-lock.json", "tsconfig.base.json", "tsconfig.json", "scripts"],
	"throughline-server": ["apps/server", "apps/web", ...THROUGHLINE_ROOT, ...THROUGHLINE_EXCLUDES],
	"throughline-shell": ["apps/desktop", ...THROUGHLINE_ROOT, ...THROUGHLINE_EXCLUDES],
};

/**
 * Compares an installed commit with refs/heads/main over a part's paths. Content decides, not ancestry: installed work
 * that main holds through another commit is not reported as lost.
 */
export function compare(part: Part, repo: string, installed: string, identitySource: string): Finding {
	const finding: Finding = { part, installed_commit: installed, identity_source: identitySource, main_commit: null, result: "unknown", commits: 0, files: [], detail: null };
	try {
		finding.main_commit = git(repo, "rev-parse", "--verify", "refs/heads/main^{commit}");
	} catch {
		return { ...finding, detail: `${repo} has no readable refs/heads/main` };
	}
	let commit: string;
	let base: string;
	try {
		commit = git(repo, "rev-parse", "--verify", `${installed}^{commit}`);
		base = git(repo, "merge-base", commit, finding.main_commit);
	} catch {
		return { ...finding, detail: `the installed commit ${installed} is not a commit that shares history with main in ${repo}` };
	}
	finding.installed_commit = commit;
	const scope = SCOPES[part];
	const changed = (from: string, to: string) => git(repo, "diff", "--no-renames", "--name-only", "-z", from, to, "--", ...scope).split("\0").filter(Boolean);
	const count = (range: string) => Number(git(repo, "rev-list", "--count", range, "--", ...scope));
	const differing = changed(commit, finding.main_commit);
	const installedOnly = new Set(changed(base, commit));
	const dropped = differing.filter((file) => installedOnly.has(file));
	if (dropped.length) return { ...finding, result: "main-lacks-installed", files: dropped, commits: count(`${finding.main_commit}..${commit}`) };
	if (differing.length) return { ...finding, result: "main-ahead", files: differing, commits: count(`${commit}..${finding.main_commit}`) };
	return { ...finding, result: "equal" };
}

/** The ThroughLine server's public descriptor route, the same one upstream's pair command probes. */
export const DESCRIPTOR_URL = "http://127.0.0.1:3773/.well-known/t3/environment";
const DESCRIPTOR_TIMEOUT_MS = 2_000;
const APP_COMMIT_REMEDY = "build the server with APP_COMMIT set to the full commit it is built from, so its descriptor states it";

/**
 * Reads the running server's identity from serverCommit in its descriptor (compiled in from APP_COMMIT, so it survives
 * every install path) and compares it with ThroughLine main. Also returns a problem when that commit has no Durable client.
 */
export async function serverFinding(repo: string, url: string): Promise<{ finding: Finding; problem: string | null }> {
	const source = `serverCommit at ${url}`;
	const blank: Finding = { part: "throughline-server", installed_commit: null, identity_source: source, main_commit: null, result: "unread", commits: 0, files: [], detail: null };
	let body: unknown;
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(DESCRIPTOR_TIMEOUT_MS) });
		if (!response.ok) return { finding: { ...blank, detail: `the descriptor answered ${response.status}` }, problem: null };
		body = await response.json();
	} catch (error) {
		return { finding: { ...blank, detail: `ThroughLine's server did not answer (${error instanceof Error ? error.message : String(error)})` }, problem: null };
	}
	// Wire input from another process: only a non-empty string can name a commit.
	const stated = (body as { serverCommit?: unknown } | null)?.serverCommit;
	if (typeof stated !== "string" || !stated) {
		return { finding: { ...blank, result: "unknown", detail: `the running server states no commit; ${APP_COMMIT_REMEDY}` }, problem: null };
	}
	const finding = compare("throughline-server", repo, stated, source);
	if (finding.result === "unknown") return { finding: { ...finding, detail: `${finding.detail}; ${APP_COMMIT_REMEDY}` }, problem: null };
	try {
		git(repo, "cat-file", "-e", `${finding.installed_commit}:apps/server/src/throughline/pi/durable`);
		return { finding, problem: null };
	} catch {
		return { finding, problem: `the running ThroughLine server (${stated.slice(0, 12)}) has no Pi Durable client; Durable threads will not start` };
	}
}

/**
 * What each packaged app.asar entry is built from. Every entry must be listed here and its source must sit in a
 * ThroughLine scope, or the check fails: a new packaged input outside the scopes would otherwise drift unseen.
 */
export const ASAR_SOURCES: Record<string, string> = {
	".pnpm-store": "pnpm-lock.yaml",
	node_modules: "pnpm-lock.yaml",
	"package.json": "package.json",
	patches: "patches",
	"pnpm-workspace.yaml": "pnpm-workspace.yaml",
	"apps/server": "apps/server",
	"apps/desktop": "apps/desktop",
};

/** Reads the shell's identity from t3codeCommitHash in app.asar's package.json and compares it with ThroughLine main. */
export function shellFinding(repo: string, asarPath: string): { finding: Finding; problems: string[] } {
	const source = `t3codeCommitHash in ${asarPath}`;
	const archive = readAsar(asarPath);
	const problems = archive.entries.filter((entry) => !(entry in ASAR_SOURCES)).map((entry) => `app.asar packages ${entry}, which no drift scope covers`);
	const hash = archive.packageJson.t3codeCommitHash;
	if (typeof hash !== "string" || !hash) {
		const finding: Finding = { part: "throughline-shell", installed_commit: null, identity_source: source, main_commit: null, result: "unknown", commits: 0, files: [], detail: "app.asar's package.json states no t3codeCommitHash" };
		return { finding, problems };
	}
	return { finding: compare("throughline-shell", repo, hash, source), problems };
}

interface AsarNode {
	files?: Record<string, AsarNode>;
	size?: number;
	offset?: string;
}

/** Reads app.asar's header: its top-level entries and apps/* children, and its package.json. */
function readAsar(path: string): { entries: string[]; packageJson: Record<string, unknown> } {
	const fd = openSync(path, "r");
	try {
		// asar layout: uint32 4, uint32 header pickle size, then the pickle: uint32 payload size, int32 JSON length, JSON.
		const prefix = Buffer.alloc(16);
		readSync(fd, prefix, 0, 16, 0);
		const headerSize = prefix.readUInt32LE(4);
		const json = Buffer.alloc(prefix.readInt32LE(12));
		readSync(fd, json, 0, json.length, 16);
		const root = (JSON.parse(json.toString("utf8")) as AsarNode).files ?? {};
		const entries = Object.keys(root).flatMap((name) => (name === "apps" ? Object.keys(root.apps.files ?? {}).map((child) => `apps/${child}`) : [name]));
		const manifest = root["package.json"];
		if (manifest?.size === undefined || manifest.offset === undefined) return { entries, packageJson: {} };
		const bytes = Buffer.alloc(manifest.size);
		readSync(fd, bytes, 0, manifest.size, 8 + headerSize + Number(manifest.offset));
		return { entries, packageJson: JSON.parse(bytes.toString("utf8")) as Record<string, unknown> };
	} finally {
		closeSync(fd);
	}
}
