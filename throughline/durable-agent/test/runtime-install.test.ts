// Tests the installer, the setup check and drift measurement against fixture git repos, a loopback descriptor and a minimal asar.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { COPIED, compare, git, inScope, serverFinding, shellFinding } from "../install/drift.ts";
import { type CheckEnv, check, install, readPin, rollback, rowMessage } from "../install/runtime.ts";

/** Writes files into a directory, creating parents. */
function write(root: string, files: Record<string, string>): void {
	for (const [rel, body] of Object.entries(files)) {
		mkdirSync(join(root, rel, ".."), { recursive: true });
		writeFileSync(join(root, rel), body);
	}
}

/** Writes files, commits them on the current branch and returns the new commit. */
function commit(root: string, files: Record<string, string>, message = "change"): string {
	write(root, files);
	git(root, "add", "--", ...Object.keys(files));
	git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", message);
	return git(root, "rev-parse", "HEAD");
}

function repo(prefix: string, files: Record<string, string>): { root: string; first: string } {
	const root = mkdtempSync(join(tmpdir(), prefix));
	git(root, "init", "-q", "-b", "main");
	return { root, first: commit(root, files, "first") };
}

// The fake fork's build regenerates the gitignored dist from committed source, as build:offline does in the real fork.
const BUILD = "const f=require('fs');f.mkdirSync('packages/durable/dist',{recursive:true});f.copyFileSync('packages/durable/src/index.js','packages/durable/dist/index.js')";

/** A tiny stand-in for the Pi fork: one workspace package built from src to dist, a node_modules link to it, the agent entry. */
function fakeFork(build = BUILD): string {
	const { root } = repo("pi-fork-", {
		".gitignore": "node_modules\npackages/*/dist/\n",
		"package.json": JSON.stringify({ name: "pi-monorepo", private: true, scripts: { "build:offline": `node -e "${build}"` } }),
		"packages/durable/package.json": '{"name":"@earendil-works/pi-durable"}',
		"packages/durable/src/index.js": "export const x = 1;\n",
		"throughline/durable-agent/package.json": '{"name":"agent"}',
		"throughline/durable-agent/src/main.ts": 'console.log("agent");\n',
	});
	mkdirSync(join(root, "node_modules/@earendil-works"), { recursive: true });
	symlinkSync("../../packages/durable", join(root, "node_modules/@earendil-works/pi-durable"));
	return root;
}

/** The installed copy's agent entry for a pin. */
const entryOf = (runtime: string, id: string) => join(runtime, "versions", id, "throughline/durable-agent/src/main.ts");

describe("install", () => {
	test("copies the program read-only and pins it; check sees an edit; rollback returns to the previous copy", async () => {
		const fork = fakeFork();
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		const first = install(fork, runtime);
		assert.equal(readlinkSync(join(runtime, "current")), join("versions", first.id));
		const entry = entryOf(runtime, first.id);
		assert.equal(statSync(entry).mode & 0o222, 0, "the installed entry is read-only");
		assert.equal(readlinkSync(join(runtime, "versions", first.id, "node_modules/@earendil-works/pi-durable")), "../../packages/durable");
		assert.deepEqual(readdirSync(join(runtime, "versions")), [first.id], "no staging folder or archive is left behind");

		// An edit in the fork after install does not reach the installed copy.
		writeFileSync(join(fork, "throughline/durable-agent/src/main.ts"), 'console.log("edited");\n');
		const { env, live } = await fixtureEnv(runtime);
		try {
			const facts = await check(runtime, env);
			assert.deepEqual(facts.problems, []);

			// An edit to the installed copy itself is caught.
			chmodSync(entry, 0o644);
			writeFileSync(entry, 'console.log("tampered");\n');
			const tampered = await check(runtime, env);
			assert.equal(tampered.status, "fail");
			assert.ok(tampered.problems.some((p) => p.includes("changed after install")));
			assert.ok(tampered.problems.some((p) => p.includes("writable again")));
		} finally {
			await live.close();
		}

		// The fork's uncommitted edit never reaches a copy; a second install records the first as previous; rollback returns to it.
		const second = install(fork, runtime);
		assert.equal(readFileSync(entryOf(runtime, second.id), "utf8"), 'console.log("agent");\n');
		assert.equal(second.previous, first.id);
		assert.equal(rollback(runtime).id, first.id);
		assert.equal(readPin(runtime)?.id, first.id);
	});

	test("the copy's dist is built from committed source, never taken from the fork", () => {
		const fork = fakeFork();
		write(fork, { "packages/durable/dist/index.js": "export const x = 'stale';\n" });
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		const pin = install(fork, runtime);
		assert.equal(readFileSync(join(runtime, "versions", pin.id, "packages/durable/dist/index.js"), "utf8"), "export const x = 1;\n");
	});

	test("an untracked file in the fork never reaches the copy", () => {
		const fork = fakeFork();
		write(fork, { "throughline/durable-agent/src/extra.ts": "export {};\n" });
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		const pin = install(fork, runtime);
		assert.equal(existsSync(join(runtime, "versions", pin.id, "throughline/durable-agent/src/extra.ts")), false);
	});

	test("the pin names the exported commit and the copy holds its source, even when main moves during the build", () => {
		const fork = fakeFork();
		// The build itself moves the fork's main: it commits a new main.ts there while the copy is being built.
		const moving = `${BUILD};const c=require('child_process');f.writeFileSync('${fork}/throughline/durable-agent/src/main.ts','moved');c.execFileSync('git',['-C','${fork}','-c','user.email=t@t','-c','user.name=t','commit','-qam','moved'])`;
		const exported = commit(fork, { "package.json": JSON.stringify({ name: "pi-monorepo", private: true, scripts: { "build:offline": `node -e "${moving}"` } }) });
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		const pin = install(fork, runtime);
		assert.equal(pin.pi_commit, exported);
		assert.notEqual(git(fork, "rev-parse", "refs/heads/main"), exported, "main moved during the build");
		assert.equal(readFileSync(entryOf(runtime, pin.id), "utf8"), 'console.log("agent");\n');
	});

	test("a build that rewrites a committed file in the copy is refused, current is unchanged and the staging folder is removed", () => {
		const fork = fakeFork(`${BUILD};f.writeFileSync('throughline/durable-agent/src/main.ts','rewritten')`);
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		assert.throws(() => install(fork, runtime), /rewrote or removed committed files[\s\S]*main\.ts/);
		assert.equal(readPin(runtime), null);
		assert.deepEqual(readdirSync(join(runtime, "versions")), []);
	});

	test("node_modules that do not match the commit's package-lock.json are refused", () => {
		const fork = fakeFork();
		const link = { "node_modules/@earendil-works/pi-durable": { resolved: "packages/durable", link: true } };
		commit(fork, { "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "pi-monorepo" }, ...link } }) });
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		assert.throws(() => install(fork, runtime), /no node_modules\/\.package-lock\.json/);
		write(fork, { "node_modules/.package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: link }) });
		const pin = install(fork, runtime);
		commit(fork, { "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "pi-monorepo" }, ...link, "node_modules/left-pad": { version: "1.3.0" } } }) });
		assert.throws(() => install(fork, runtime), /node_modules\/left-pad is not installed/);
		assert.equal(readPin(runtime)?.id, pin.id);
	});

	test("the ai package's untracked model data is brought into the copy for the build", () => {
		const fork = fakeFork();
		write(fork, { "packages/ai/src/providers/data/openai.json": "{}" });
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		const pin = install(fork, runtime);
		assert.equal(readFileSync(join(runtime, "versions", pin.id, "packages/ai/src/providers/data/openai.json"), "utf8"), "{}");
	});
});

describe("Pi agent drift by file", () => {
	const pi = () => repo("pi-drift-", { "package.json": "{}", "throughline/durable-agent/src/main.ts": "1\n", "throughline/hooks/pre-commit": "#\n" });

	test("hooks, the seam ledger, docs and tests moving on main are not drift", () => {
		const { root, first } = pi();
		commit(root, { "throughline/hooks/pre-commit": "# 2\n", "throughline-seam.json": "{}", "docs/a.md": "d\n", "throughline/durable-agent/test/a.test.ts": "t\n" });
		assert.equal(compare("pi-agent", root, first, "pin").result, "equal");
	});

	test("build inputs count: package-lock.json or scripts/ on main is main-ahead", () => {
		const { root, first } = pi();
		commit(root, { "package-lock.json": "{}" });
		commit(root, { "scripts/build.mjs": "//\n" });
		const finding = compare("pi-agent", root, first, "pin");
		assert.equal(finding.result, "main-ahead");
		assert.deepEqual(finding.files.sort(), ["package-lock.json", "scripts/build.mjs"]);
		assert.equal(finding.commits, 2);
	});

	test("main rewritten so it lacks the installed commit names the installed files it would drop", () => {
		const { root, first } = pi();
		const installed = commit(root, { "throughline/durable-agent/src/y.ts": "y\n" });
		git(root, "reset", "-q", "--hard", first);
		commit(root, { "throughline/durable-agent/src/z.ts": "z\n" });
		const finding = compare("pi-agent", root, installed, "pin");
		assert.equal(finding.result, "main-lacks-installed");
		assert.deepEqual(finding.files, ["throughline/durable-agent/src/y.ts"]);
		assert.equal(finding.commits, 1);
	});

	test("installed work that main holds through another commit is not reported as lost", () => {
		const { root, first } = pi();
		const installed = commit(root, { "throughline/durable-agent/src/y.ts": "y\n" });
		git(root, "reset", "-q", "--hard", first);
		commit(root, { "throughline/durable-agent/src/y.ts": "y\n" }, "same change, rewritten");
		assert.equal(compare("pi-agent", root, installed, "pin").result, "equal");
	});

	test("a new top-level build input is reported by default", () => {
		const { root, first } = pi();
		commit(root, { "newtool/build.mjs": "//\n" });
		const finding = compare("pi-agent", root, first, "pin");
		assert.equal(finding.result, "main-ahead");
		assert.deepEqual(finding.files, ["newtool/build.mjs"]);
	});

	test("main taking a file back to an earlier installed content is main-lacks-installed", () => {
		const { root } = pi();
		const installed = commit(root, { "throughline/durable-agent/src/main.ts": "2\n" });
		commit(root, { "throughline/durable-agent/src/main.ts": "1\n" }, "revert");
		const finding = compare("pi-agent", root, installed, "pin");
		assert.equal(finding.result, "main-lacks-installed");
		assert.deepEqual(finding.files, ["throughline/durable-agent/src/main.ts"]);
		assert.equal(finding.commits, 1);
	});

	test("main deleting an installed file is main-lacks-installed", () => {
		const { root } = pi();
		const installed = commit(root, { "throughline/durable-agent/src/y.ts": "y\n" });
		git(root, "rm", "-q", "throughline/durable-agent/src/y.ts");
		git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "drop y");
		assert.deepEqual(compare("pi-agent", root, installed, "pin").files, ["throughline/durable-agent/src/y.ts"]);
		assert.equal(compare("pi-agent", root, installed, "pin").result, "main-lacks-installed");
	});

	test("every tracked path the installer copies is in the Pi scope; other throughline folders are not", () => {
		for (const path of COPIED.filter((p) => p !== "node_modules")) assert.ok(inScope("pi-agent", `${path}/src/a.ts`) || inScope("pi-agent", path), path);
		assert.equal(inScope("pi-agent", "throughline/durable-lab/a.ts"), false);
		assert.equal(inScope("pi-agent", "packages/coding-agent/CHANGELOG.md"), true, "the agent reads its changelog at run time");
	});

	test("a commit main does not know is unknown", () => {
		const { root } = pi();
		assert.equal(compare("pi-agent", root, "0123456789abcdef0123456789abcdef01234567", "pin").result, "unknown");
	});
});

/** A stand-in for the ThroughLine fork with its server, desktop and mobile apps. */
function throughlineFork(): { root: string; first: string } {
	return repo("tl-fork-", {
		"package.json": "{}",
		"pnpm-lock.yaml": "lock\n",
		"apps/server/src/main.ts": "1\n",
		"apps/server/src/throughline/pi/durable/client.ts": "1\n",
		"apps/desktop/main.ts": "1\n",
		"apps/mobile/a.ts": "1\n",
	});
}

/** Serves a fixed descriptor body on a loopback port. */
async function descriptor(body: unknown): Promise<{ url: string; close: () => Promise<void> }> {
	const server = createServer((_req, res) => {
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify(body));
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address() as AddressInfo;
	return { url: `http://127.0.0.1:${port}/.well-known/t3/environment`, close: () => new Promise<void>((done) => server.close(() => done())) };
}

describe("ThroughLine server drift", () => {
	test("equal, then main-ahead on a server file, and test-only changes stay equal", async () => {
		const { root, first } = throughlineFork();
		const live = await descriptor({ serverCommit: first });
		try {
			assert.equal((await serverFinding(root, live.url)).finding.result, "equal");
			commit(root, { "apps/server/src/foo.test.ts": "t\n", "apps/server/src/testing/kit.ts": "t\n", "docs/a.md": "d\n" });
			assert.equal((await serverFinding(root, live.url)).finding.result, "equal");
			commit(root, { "apps/server/src/foo.ts": "f\n" });
			const { finding, problem } = await serverFinding(root, live.url);
			assert.equal(finding.result, "main-ahead");
			assert.deepEqual(finding.files, ["apps/server/src/foo.ts"]);
			assert.equal(finding.commits, 1);
			assert.equal(problem, null);
		} finally {
			await live.close();
		}
	});

	test("serverCommit null or a commit the fork lacks is unknown, with the APP_COMMIT remedy", async () => {
		const { root } = throughlineFork();
		for (const serverCommit of [null, "0123456789ab"]) {
			const live = await descriptor({ serverCommit });
			try {
				const { finding } = await serverFinding(root, live.url);
				assert.equal(finding.result, "unknown");
				assert.match(finding.detail ?? "", /APP_COMMIT/);
			} finally {
				await live.close();
			}
		}
	});

	test("a closed port is unread within the timeout", async () => {
		const { root } = throughlineFork();
		const live = await descriptor({});
		await live.close();
		const started = Date.now();
		assert.equal((await serverFinding(root, live.url)).finding.result, "unread");
		assert.ok(Date.now() - started < 2_500);
	});

	test("a serverCommit marked -dirty is unknown: its source is no commit", async () => {
		const { root, first } = throughlineFork();
		const live = await descriptor({ serverCommit: `${first}-dirty` });
		try {
			const { finding } = await serverFinding(root, live.url);
			assert.equal(finding.result, "unknown");
			assert.match(finding.detail ?? "", /uncommitted changes/);
		} finally {
			await live.close();
		}
	});

	test("a server that states piDurableClient false is a problem; one that does not state it is noted, not failed", async () => {
		const { root, first } = throughlineFork();
		const without = await descriptor({ serverCommit: first, capabilities: { piDurableClient: false } });
		const silent = await descriptor({ serverCommit: first, capabilities: {} });
		try {
			assert.match((await serverFinding(root, without.url)).problem ?? "", /no Pi Durable client/);
			const quiet = await serverFinding(root, silent.url);
			assert.equal(quiet.problem, null);
			assert.match(quiet.finding.detail ?? "", /piDurableClient/);
		} finally {
			await without.close();
			await silent.close();
		}
	});
});

/** Writes a minimal asar: its header, then package.json as the only file body. */
function asar(dir: string, packageJson: object): string {
	const body = Buffer.from(JSON.stringify(packageJson));
	const files = { "package.json": { size: body.length, offset: "0" }, apps: { files: { desktop: { files: {} }, server: { files: {} } } }, node_modules: { files: {} } };
	const json = Buffer.from(JSON.stringify({ files }));
	const padded = Math.ceil(json.length / 4) * 4;
	const pickle = Buffer.alloc(8 + padded);
	pickle.writeUInt32LE(4 + padded, 0);
	pickle.writeInt32LE(json.length, 4);
	json.copy(pickle, 8);
	const prefix = Buffer.alloc(8);
	prefix.writeUInt32LE(4, 0);
	prefix.writeUInt32LE(pickle.length, 4);
	const path = join(dir, "app.asar");
	writeFileSync(path, Buffer.concat([prefix, pickle, body]));
	return path;
}

describe("ThroughLine shell drift", () => {
	test("t3codeCommitHash is read; desktop changes are main-ahead, mobile and server changes are not", () => {
		const { root, first } = throughlineFork();
		const archive = asar(mkdtempSync(join(tmpdir(), "tl-asar-")), { t3codeCommitHash: first.slice(0, 12) });
		commit(root, { "apps/mobile/a.ts": "2\n", "apps/server/src/main.ts": "2\n" });
		assert.equal(shellFinding(root, archive).result, "equal");
		commit(root, { "apps/desktop/a.ts": "a\n" });
		const ahead = shellFinding(root, archive);
		assert.equal(ahead.result, "main-ahead");
		assert.equal(ahead.installed_commit, first);
		assert.deepEqual(ahead.files, ["apps/desktop/a.ts"]);
	});

	test("scripts/ counts for both server and shell; a new top-level folder is reported by default", () => {
		for (const path of ["scripts/build-desktop-artifact.ts", "native/x.c"]) {
			assert.ok(inScope("throughline-server", path), path);
			assert.ok(inScope("throughline-shell", path), path);
		}
		assert.equal(inScope("throughline-shell", "apps/web/src/a.ts"), false);
		assert.equal(inScope("throughline-server", "apps/desktop/src/a.ts"), false);
		assert.equal(inScope("throughline-server", "packages/x/src/testing/kit.ts"), false);
	});
});

/** A whole setup in fixtures: launcher files naming the runtime's entry, a ThroughLine fork, its running server and its asar, all equal. */
async function fixtureEnv(runtime: string): Promise<{ env: CheckEnv; live: { close: () => Promise<void> } }> {
	const tl = throughlineFork();
	const dir = mkdtempSync(join(tmpdir(), "pi-env-"));
	const entry = join(runtime, "current/throughline/durable-agent/src/main.ts");
	write(dir, {
		"static.sh": `RYAN_FCCL_REAL_NODE='${process.execPath}'\nRYAN_FCCL_PI_DURABLE_AGENT='${entry}'\n`,
		"ryan-pi": `EMBEDDED_PI_DURABLE_AGENT='${entry}'\n`,
	});
	const live = await descriptor({ serverCommit: tl.first });
	const env: CheckEnv = {
		throughlineFork: tl.root,
		appAsar: asar(dir, { t3codeCommitHash: tl.first }),
		descriptorUrl: live.url,
		staticConfig: join(dir, "static.sh"),
		launcher: join(dir, "ryan-pi"),
	};
	return { env, live };
}

describe("check", () => {
	test("Pi main moving ahead of the installed copy in an installed path is reported as DRIFT on the row", async () => {
		const fork = fakeFork();
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		install(fork, runtime);
		const { env, live } = await fixtureEnv(runtime);
		try {
			const before = await check(runtime, env);
			assert.equal(before.status, "ok", rowMessage(before));
			commit(fork, { "throughline/durable-agent/src/x.ts": "export {};\n" });
			const after = await check(runtime, env);
			assert.equal(after.status, "warn");
			const pi = after.findings.find((f) => f.part === "pi-agent");
			assert.equal(pi?.result, "main-ahead");
			assert.deepEqual(pi?.files, ["throughline/durable-agent/src/x.ts"]);
			assert.match(rowMessage(after), /^DRIFT · pi-agent: .*throughline\/durable-agent\/src\/x\.ts/);
		} finally {
			await live.close();
		}
	});

	test("run through a link (as the Health Hub adapter runs it) reports a missing install and exits 1", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-guard-link-"));
		symlinkSync(fileURLToPath(new URL("../install/runtime.ts", import.meta.url)), join(dir, "runtime.ts"));
		const run = spawnSync(process.execPath, [join(dir, "runtime.ts"), "check", "--runtime", join(dir, "empty")], { encoding: "utf8" });
		assert.equal(run.status, 1, run.stderr);
		assert.match(run.stdout, /REGRESSED/);
		assert.match(run.stdout, /no installed agent program/);
	});

	test("a check that throws exits 3", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-guard-broken-"));
		write(dir, { "runtime/current/Pin.json": "not json" });
		const run = spawnSync(process.execPath, [fileURLToPath(new URL("../install/runtime.ts", import.meta.url)), "check", "--runtime", join(dir, "runtime")], { encoding: "utf8" });
		assert.equal(run.status, 3, run.stdout);
	});
});

// Added by the behavior checker (Nov 8, 2026): the done test names both forks and either direction, on the watched row.
describe("check: drift in both forks and both directions reaches the row", () => {
	test("ThroughLine main moving ahead of the running server is DRIFT on the row, naming the file", async () => {
		const fork = fakeFork();
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		install(fork, runtime);
		const { env, live } = await fixtureEnv(runtime);
		try {
			assert.equal((await check(runtime, env)).status, "ok");
			commit(env.throughlineFork, { "apps/server/src/throughline/admission/IntakeAdmission.ts": "x\n" });
			const after = await check(runtime, env);
			assert.equal(after.status, "warn");
			assert.equal(after.findings.find((f) => f.part === "throughline-server")?.result, "main-ahead");
			assert.match(rowMessage(after), /^DRIFT · throughline-server: .*IntakeAdmission\.ts/);
		} finally {
			await live.close();
		}
	});

	test("ThroughLine main rewritten without the running server's work is REGRESSED on the row", async () => {
		const fork = fakeFork();
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		install(fork, runtime);
		const tl = throughlineFork();
		const running = commit(tl.root, { "apps/server/src/only-installed.ts": "y\n" });
		git(tl.root, "reset", "-q", "--hard", tl.first);
		commit(tl.root, { "apps/server/src/other.ts": "z\n" });
		const { env, live } = await fixtureEnv(runtime);
		const server = await descriptor({ serverCommit: running });
		try {
			const result = await check(runtime, { ...env, throughlineFork: tl.root, descriptorUrl: server.url, appAsar: asar(mkdtempSync(join(tmpdir(), "tl-asar-")), { t3codeCommitHash: tl.first }) });
			assert.equal(result.status, "fail");
			const f = result.findings.find((x) => x.part === "throughline-server");
			assert.equal(f?.result, "main-lacks-installed");
			assert.deepEqual(f?.files, ["apps/server/src/only-installed.ts"]);
			assert.match(rowMessage(result), /^REGRESSED · .*throughline-server: .*lacks installed work .*only-installed\.ts/);
		} finally {
			await live.close();
			await server.close();
		}
	});

	test("Pi main rewritten without the installed commit is REGRESSED on the row", async () => {
		const fork = fakeFork();
		const before = git(fork, "rev-parse", "HEAD");
		commit(fork, { "throughline/durable-agent/src/y.ts": "y\n" });
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		install(fork, runtime);
		git(fork, "reset", "-q", "--hard", before);
		const { env, live } = await fixtureEnv(runtime);
		try {
			const result = await check(runtime, env);
			assert.equal(result.status, "fail");
			assert.equal(result.findings.find((f) => f.part === "pi-agent")?.result, "main-lacks-installed");
			assert.match(rowMessage(result), /^REGRESSED · pi-agent: .*durable-agent\/src\/y\.ts/);
		} finally {
			await live.close();
		}
	});

	test("Pi main reverting installed work is REGRESSED on the row", async () => {
		const fork = fakeFork();
		commit(fork, { "throughline/durable-agent/src/y.ts": "y\n" });
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		install(fork, runtime);
		git(fork, "rm", "-q", "throughline/durable-agent/src/y.ts");
		git(fork, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "revert y");
		const { env, live } = await fixtureEnv(runtime);
		try {
			const result = await check(runtime, env);
			assert.equal(result.status, "fail");
			const f = result.findings.find((x) => x.part === "pi-agent");
			assert.deepEqual(f?.files, ["throughline/durable-agent/src/y.ts"]);
			assert.equal(f?.result, "main-lacks-installed");
			assert.match(rowMessage(result), /^REGRESSED · pi-agent: .*the next install from main would drop it/);
		} finally {
			await live.close();
		}
	});

	test("--service writes the Health Hub row atomically with status, message and check_version", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-guard-row-"));
		const row = join(dir, "services/pi-durable-guard.json");
		const run = spawnSync(process.execPath, [fileURLToPath(new URL("../install/runtime.ts", import.meta.url)), "check", "--runtime", join(dir, "empty"), "--service", row], { encoding: "utf8" });
		assert.equal(run.status, 1, run.stderr);
		const written = JSON.parse(readFileSync(row, "utf8")) as { name: string; status: string; message: string; check_version: string };
		assert.equal(written.name, "pi-durable-guard");
		assert.equal(written.status, "fail");
		assert.match(written.message, /^REGRESSED · no installed agent program/);
		assert.equal(written.check_version, "drift-by-content.v3");
	});
});
