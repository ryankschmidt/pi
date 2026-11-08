// Measures drift between what is installed and each fork's main line, per installed part and by file (Nov 8, 2026).
//
// Three parts are installed: the Pi Durable agent copy, ThroughLine's running server and ThroughLine's desktop shell.
// Each part's real commit is read from what is installed or running (the pin, the server's public descriptor, the
// app.asar package.json), then compared with that fork's refs/heads/main over every tracked file the part is built
// from. A part's scope is every tracked path minus a short list of paths it is not built from, so a new build input is
// reported by default instead of missed. Direction is decided by content: a file main would take back to an earlier
// installed state, or drop, is work main lacks (a failure); only new content is main ahead. Reads git, files and one
// HTTP route; keeps no state.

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
	/** main-ahead: commits on main and not installed that touch the files. main-lacks-installed: commits on either side, not shared, that touch them. */
	commits: number;
	/** In-scope files that differ: what main would add (main-ahead) or what main would drop or take back (main-lacks-installed). */
	files: string[];
	detail: string | null;
}

/** Tracked paths a part is not built from. Everything else tracked is in the part's scope. */
export interface NotBuilt {
	/** Path prefixes, each ending in "/". */
	folders: string[];
	/** Exact paths. */
	files: string[];
	/** Folder names that exclude everything below them wherever they appear. */
	segments: string[];
	/** Substrings of a file name that exclude it. */
	nameParts: string[];
	/** Under each prefix, only the listed paths count. */
	onlyUnder: Record<string, string[]>;
}

// The core-root git on PATH is a wrapper that cuts long output; the Homebrew binary is the real one on this Mac.
const GIT = existsSync("/opt/homebrew/bin/git") ? "/opt/homebrew/bin/git" : "git";

/** Runs a read-only git command in a repository and returns trimmed stdout. */
export function git(cwd: string, ...args: string[]): string {
	return execFileSync(GIT, ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** What the Pi installer copies from the Pi fork root into a version folder; node_modules is the only untracked entry. */
export const COPIED = ["package.json", "node_modules", "packages", "throughline/durable-agent"];

const THROUGHLINE_NOT_BUILT: NotBuilt = {
	folders: ["apps/mobile/", "apps/marketing/", "apps/server/integration/", "docs/", ".github/", "evals/", ".agents/", ".claude/", ".cursor/", ".vscode/", ".devcontainer/", ".macroscope/", ".vite-hooks/"],
	files: ["throughline-seam.json", "AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "README.md", ".coderabbit.config.ts", ".task-cache.json"],
	segments: ["testing"],
	nameParts: [".test.", ".testkit."],
	onlyUnder: {},
};

/**
 * What each part is not built from. Pi: of the fork's throughline/ folder only what the installer copies counts; package
 * docs and changelogs stay in scope because the agent reads them at run time. ThroughLine: scripts/ stays in both
 * parts because scripts/build-desktop-artifact.ts decides what goes into the app.
 */
export const NOT_BUILT: Record<Part, NotBuilt> = {
	"pi-agent": {
		folders: ["docs/", ".github/", ".husky/", ".pi/", "nix/"],
		files: ["throughline-seam.json", "AGENTS.md", "CONTRIBUTING.md", "README.md", "SECURITY.md", "LICENSE", "biome.json", "flake.nix", "flake.lock", "test.sh", "pi-test.sh", "pi-test.bat", "pi-test.ps1", "vitest.base.ts"],
		segments: ["test"],
		nameParts: [".test."],
		onlyUnder: { "throughline/": COPIED.filter((path) => path.startsWith("throughline/")) },
	},
	"throughline-server": { ...THROUGHLINE_NOT_BUILT, folders: [...THROUGHLINE_NOT_BUILT.folders, "apps/desktop/"] },
	"throughline-shell": { ...THROUGHLINE_NOT_BUILT, folders: [...THROUGHLINE_NOT_BUILT.folders, "apps/server/", "apps/web/"] },
};

/** Whether a tracked path is one the part is built from. */
export function inScope(part: Part, path: string): boolean {
	const rule = NOT_BUILT[part];
	for (const [prefix, kept] of Object.entries(rule.onlyUnder)) {
		if (path.startsWith(prefix) && !kept.some((k) => path === k || path.startsWith(`${k}/`))) return false;
	}
	if (rule.files.includes(path) || rule.folders.some((folder) => path.startsWith(folder))) return false;
	const segments = path.split("/");
	const name = segments.pop() ?? "";
	return !segments.some((segment) => rule.segments.includes(segment)) && !rule.nameParts.some((piece) => name.includes(piece));
}

const NO_BLOB = /^0+$/;

/** One in-scope file that differs between the installed commit and main. */
interface Difference {
	path: string;
	installed: string | null;
	main: string | null;
}

/**
 * Compares an installed commit with refs/heads/main over a part's scope. Content decides, not ancestry: installed work
 * that main holds through another commit is not reported, and a main that reverts installed work is reported as lacking it.
 */
export function compare(part: Part, repo: string, installed: string, identitySource: string): Finding {
	const finding: Finding = { part, installed_commit: installed, identity_source: identitySource, main_commit: null, result: "unknown", commits: 0, files: [], detail: null };
	try {
		finding.main_commit = git(repo, "rev-parse", "--verify", "refs/heads/main^{commit}");
	} catch {
		return { ...finding, detail: `${repo} has no readable refs/heads/main` };
	}
	let commit: string;
	try {
		commit = git(repo, "rev-parse", "--verify", `${installed}^{commit}`);
	} catch {
		return { ...finding, detail: `the installed commit ${installed} is not a commit in ${repo}` };
	}
	finding.installed_commit = commit;
	const differences = differing(repo, commit, finding.main_commit).filter((d) => inScope(part, d.path));
	if (!differences.length) return { ...finding, result: "equal" };
	const lacking = lacksInstalled(repo, commit, differences);
	if (lacking.length) return { ...finding, result: "main-lacks-installed", files: lacking, commits: touching(repo, `${commit}...${finding.main_commit}`, lacking) };
	const files = differences.map((d) => d.path);
	return { ...finding, result: "main-ahead", files, commits: touching(repo, `${commit}..${finding.main_commit}`, files) };
}

/** Every file whose blob differs between two commits, with both blobs. */
function differing(repo: string, from: string, to: string): Difference[] {
	// --raw -z: ":<mode> <mode> <blob> <blob> <status>\0<path>\0" per file.
	const tokens = git(repo, "diff", "--raw", "-z", "--no-abbrev", "--no-renames", from, to).split("\0");
	const out: Difference[] = [];
	for (let i = 0; i + 1 < tokens.length; i += 2) {
		const [, , installed, main] = tokens[i].split(" ");
		out.push({ path: tokens[i + 1], installed: NO_BLOB.test(installed) ? null : installed, main: NO_BLOB.test(main) ? null : main });
	}
	return out;
}

/**
 * The files main would drop or take back: present at the installed commit and absent on main, or holding on main a
 * content the file had earlier in the installed commit's history (a revert). One history walk covers all files.
 */
function lacksInstalled(repo: string, installed: string, differences: Difference[]): string[] {
	const dropped = differences.filter((d) => d.main === null).map((d) => d.path);
	const others = differences.filter((d): d is Difference & { main: string } => d.main !== null);
	if (!others.length) return dropped;
	const earlier = new Map<string, Set<string>>();
	const tokens = git(repo, "--literal-pathspecs", "log", "--format=", "--raw", "-z", "--no-abbrev", "--no-renames", installed, "--", ...others.map((d) => d.path)).split("\0");
	for (let i = 0; i + 1 < tokens.length; i++) {
		if (!tokens[i].startsWith(":")) continue;
		const [, , before, after] = tokens[i].split(" ");
		const path = tokens[++i];
		const blobs = earlier.get(path) ?? new Set<string>();
		for (const blob of [before, after]) if (!NO_BLOB.test(blob)) blobs.add(blob);
		earlier.set(path, blobs);
	}
	const reverted = others.filter((d) => d.main !== d.installed && earlier.get(d.path)?.has(d.main)).map((d) => d.path);
	return [...dropped, ...reverted];
}

/** Counts the commits in a range that touch the given files. */
function touching(repo: string, range: string, files: string[]): number {
	return Number(git(repo, "--literal-pathspecs", "rev-list", "--count", range, "--", ...files));
}

/** The ThroughLine server's public descriptor route, the same one upstream's pair command probes. */
export const DESCRIPTOR_URL = "http://127.0.0.1:3773/.well-known/t3/environment";
const DESCRIPTOR_TIMEOUT_MS = 2_000;
const APP_COMMIT_REMEDY = "the server build must set APP_COMMIT to the full commit of a clean tree, so its descriptor states it";

/**
 * Reads the running server's identity from serverCommit in its descriptor (compiled in from APP_COMMIT, so it survives
 * every install path) and compares it with ThroughLine main. Also returns a problem when the server states it has no
 * Pi Durable client.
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
	// Wire input from another process: only a non-empty string can name a commit, and only a boolean states a capability.
	const descriptor = body as { serverCommit?: unknown; capabilities?: { piDurableClient?: unknown } } | null;
	const stated = descriptor?.serverCommit;
	if (typeof stated !== "string" || !stated) {
		return { finding: { ...blank, result: "unknown", detail: `the running server states no commit; ${APP_COMMIT_REMEDY}` }, problem: null };
	}
	if (stated.endsWith("-dirty")) {
		return { finding: { ...blank, result: "unknown", detail: `the running server was built from uncommitted changes (${stated}); its source is no commit, so drift cannot be measured` }, problem: null };
	}
	const finding = compare("throughline-server", repo, stated, source);
	if (finding.result === "unknown") return { finding: { ...finding, detail: `${finding.detail}; ${APP_COMMIT_REMEDY}` }, problem: null };
	const durable = descriptor?.capabilities?.piDurableClient;
	if (durable === undefined) return { finding: { ...finding, detail: "the descriptor does not state capabilities.piDurableClient; whether this server has the Pi Durable client is not checked" }, problem: null };
	if (durable !== true) return { finding, problem: `the running ThroughLine server (${stated.slice(0, 12)}) states it has no Pi Durable client; Durable threads will not start` };
	return { finding, problem: null };
}

/** Reads the shell's identity from t3codeCommitHash in app.asar's package.json and compares it with ThroughLine main. */
export function shellFinding(repo: string, asarPath: string): Finding {
	const source = `t3codeCommitHash in ${asarPath}`;
	const hash = readAsarPackageJson(asarPath).t3codeCommitHash;
	if (typeof hash !== "string" || !hash) {
		return { part: "throughline-shell", installed_commit: null, identity_source: source, main_commit: null, result: "unknown", commits: 0, files: [], detail: "app.asar's package.json states no t3codeCommitHash" };
	}
	return compare("throughline-shell", repo, hash, source);
}

interface AsarNode {
	files?: Record<string, AsarNode>;
	size?: number;
	offset?: string;
}

/** Reads app.asar's top-level package.json from its header and body. */
function readAsarPackageJson(path: string): Record<string, unknown> {
	const fd = openSync(path, "r");
	try {
		// asar layout: uint32 4, uint32 header pickle size, then the pickle: uint32 payload size, int32 JSON length, JSON.
		const prefix = Buffer.alloc(16);
		readSync(fd, prefix, 0, 16, 0);
		const headerSize = prefix.readUInt32LE(4);
		const json = Buffer.alloc(prefix.readInt32LE(12));
		readSync(fd, json, 0, json.length, 16);
		const manifest = ((JSON.parse(json.toString("utf8")) as AsarNode).files ?? {})["package.json"];
		if (manifest?.size === undefined || manifest.offset === undefined) return {};
		const bytes = Buffer.alloc(manifest.size);
		readSync(fd, bytes, 0, manifest.size, 8 + headerSize + Number(manifest.offset));
		return JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
	} finally {
		closeSync(fd);
	}
}
