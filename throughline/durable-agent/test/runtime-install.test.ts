// Tests the installer, the setup check and drift measurement against fixture git repos, a loopback descriptor and a minimal asar.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ASAR_SOURCES, compare, git, SCOPES, serverFinding, shellFinding } from "../install/drift.ts";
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

describe("install", () => {
	test("copies the program read-only and pins it; check sees an edit; rollback returns to the previous copy", async () => {
		const fork = fakeFork();
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		const first = install(fork, runtime);
		assert.equal(readlinkSync(join(runtime, "current")), join("versions", first.id));
		const entry = join(runtime, "versions", first.id, "throughline/durable-agent/src/main.ts");
		assert.equal(statSync(entry).mode & 0o222, 0, "the installed entry is read-only");
		assert.equal(readlinkSync(join(runtime, "versions", first.id, "node_modules/@earendil-works/pi-durable")), "../../packages/durable");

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

		// A dirty fork is refused; a second clean install records the first as previous; rollback returns to it.
		assert.throws(() => install(fork, runtime), /differs from its commit/);
		git(fork, "checkout", "--", ".");
		const second = install(fork, runtime);
		assert.equal(second.previous, first.id);
		assert.equal(rollback(runtime).id, first.id);
		assert.equal(readPin(runtime)?.id, first.id);
	});

	test("a stale dist is rebuilt from committed source, so the copy holds the rebuilt dist", () => {
		const fork = fakeFork();
		write(fork, { "packages/durable/dist/index.js": "export const x = 'stale';\n" });
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		const pin = install(fork, runtime);
		assert.equal(readFileSync(join(runtime, "versions", pin.id, "packages/durable/dist/index.js"), "utf8"), "export const x = 1;\n");
	});

	test("an untracked file under the agent program's source is refused and current is unchanged", () => {
		const fork = fakeFork();
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		const first = install(fork, runtime);
		write(fork, { "throughline/durable-agent/src/extra.ts": "export {};\n" });
		assert.throws(() => install(fork, runtime), /before the build[\s\S]*durable-agent\/src\/extra\.ts/);
		assert.equal(readPin(runtime)?.id, first.id);
	});

	test("a build that rewrites a tracked file is refused and current is unchanged", () => {
		const fork = fakeFork(`${BUILD};f.writeFileSync('throughline/durable-agent/src/main.ts','rewritten')`);
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		assert.throws(() => install(fork, runtime), /after the build[\s\S]*main\.ts/);
		assert.equal(readPin(runtime), null);
	});
});

describe("Pi agent drift by file", () => {
	const pi = () => repo("pi-drift-", { "package.json": "{}", "throughline/durable-agent/src/main.ts": "1\n", "throughline/hooks/pre-commit": "#\n" });

	test("hooks and the seam ledger moving on main is not drift", () => {
		const { root, first } = pi();
		commit(root, { "throughline/hooks/pre-commit": "# 2\n", "throughline-seam.json": "{}" });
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

	test("a running commit without the Durable client is a problem", async () => {
		const { root } = throughlineFork();
		git(root, "rm", "-q", "-r", "apps/server/src/throughline");
		git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "drop client");
		const live = await descriptor({ serverCommit: git(root, "rev-parse", "HEAD") });
		try {
			assert.match((await serverFinding(root, live.url)).problem ?? "", /no Pi Durable client/);
		} finally {
			await live.close();
		}
	});
});

/** Writes a minimal asar: its header, then package.json as the only file body. */
function asar(dir: string, packageJson: object, extraTop: string[] = []): string {
	const body = Buffer.from(JSON.stringify(packageJson));
	const files: Record<string, unknown> = {
		"package.json": { size: body.length, offset: "0" },
		apps: { files: { desktop: { files: {} }, server: { files: {} } } },
		node_modules: { files: {} },
	};
	for (const name of extraTop) files[name] = { files: {} };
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
	test("t3codeCommitHash is read; desktop changes are main-ahead, mobile changes are not", () => {
		const { root, first } = throughlineFork();
		const archive = asar(mkdtempSync(join(tmpdir(), "tl-asar-")), { t3codeCommitHash: first.slice(0, 12) });
		commit(root, { "apps/mobile/a.ts": "2\n" });
		const equal = shellFinding(root, archive);
		assert.equal(equal.finding.result, "equal");
		assert.deepEqual(equal.problems, []);
		commit(root, { "apps/desktop/a.ts": "a\n" });
		const ahead = shellFinding(root, archive).finding;
		assert.equal(ahead.result, "main-ahead");
		assert.equal(ahead.installed_commit, first);
		assert.deepEqual(ahead.files, ["apps/desktop/a.ts"]);
	});

	test("a packaged entry no scope covers fails and is named", () => {
		const { root, first } = throughlineFork();
		const archive = asar(mkdtempSync(join(tmpdir(), "tl-asar-")), { t3codeCommitHash: first }, ["extra"]);
		assert.deepEqual(shellFinding(root, archive).problems, ["app.asar packages extra, which no drift scope covers"]);
	});

	test("every packaged entry's source sits in a ThroughLine scope", () => {
		const covered = [...SCOPES["throughline-server"], ...SCOPES["throughline-shell"]];
		for (const source of Object.values(ASAR_SOURCES)) assert.ok(covered.includes(source), source);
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

	test("Pi main reverting installed work is still reported on the row (labelled main-ahead)", async () => {
		const fork = fakeFork();
		commit(fork, { "throughline/durable-agent/src/y.ts": "y\n" });
		const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
		install(fork, runtime);
		git(fork, "rm", "-q", "throughline/durable-agent/src/y.ts");
		git(fork, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "revert y");
		const { env, live } = await fixtureEnv(runtime);
		try {
			const result = await check(runtime, env);
			assert.notEqual(result.status, "ok");
			const f = result.findings.find((x) => x.part === "pi-agent");
			assert.deepEqual(f?.files, ["throughline/durable-agent/src/y.ts"]);
			assert.equal(f?.result, "main-ahead", "a revert on main is classed main-ahead (warn), not main-lacks-installed (fail)");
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
		assert.equal(written.check_version, "drift-by-file.v2");
	});
});
