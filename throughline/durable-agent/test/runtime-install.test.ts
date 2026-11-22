import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { check, copiedFilesNotInCommit, DURABLE_CLIENT_MARKERS, install, missingClientMarkers, readPin, rollback } from "../install/runtime.ts";
import * as runtimeInstaller from "../install/runtime.ts";
import { builtLiveLedgerModule } from "./fixtures/live-ledger-module.ts";
import { moduleSource, type StubTool, writeModule } from "./fixtures/tool-module.ts";

const pinHash = (runtime: string, id: string) => createHash("sha256").update(readFileSync(join(runtime, "versions", id, "Pin.json"))).digest("hex");

/** A tiny stand-in for the Pi fork: one workspace package with dist, a node_modules link to it, the agent entry. */
function fakeFork(): string {
	const root = mkdtempSync(join(tmpdir(), "pi-fork-"));
	const file = (rel: string, body: string) => {
		mkdirSync(join(root, rel, ".."), { recursive: true });
		writeFileSync(join(root, rel), body);
	};
	file("package.json", '{"name":"pi-monorepo","private":true}');
	file("packages/durable/package.json", '{"name":"@earendil-works/pi-durable"}');
	file("packages/durable/dist/index.js", "export const x = 1;\n");
	file("throughline/durable-agent/package.json", '{"name":"agent"}');
	file("throughline/durable-agent/src/main.ts", 'console.log("agent");\n');
	for (const name of ["program", "carry", "reaper", "agent", "setup"]) file(`throughline/durable-agent/test/${name}.test.ts`, 'import { test } from "node:test"; test("fixture", () => {});\n');
	mkdirSync(join(root, "node_modules/@earendil-works"), { recursive: true });
	symlinkSync("../../packages/durable", join(root, "node_modules/@earendil-works/pi-durable"));
	const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
	git("init", "-q", "-b", "main");
	git("add", "package.json", "throughline", "packages/durable/package.json");
	git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "fork");
	return root;
}

test("stage leaves current alone; promotion rejects changed candidates and changed current", async () => {
	assert.equal(typeof (runtimeInstaller as Record<string, unknown>).stage, "function", "the installer must stage without switching");
	assert.equal(typeof (runtimeInstaller as Record<string, unknown>).promote, "function", "the installer must promote the exact staged copy");
	const { stage, promote } = runtimeInstaller as typeof runtimeInstaller & {
		stage: typeof install;
		promote: (runtime: string, id: string, hash: string) => ReturnType<typeof readPin>;
	};
	const fork = fakeFork();
	const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-stage-"));
	const options = { imageModule: fakeImageModule(), showMe: fakeShowMe(), runTests: true };
	const first = await install(fork, runtime, null, options);
	const candidate = await stage(fork, runtime, null, options);
	assert.equal(readPin(runtime)?.id, first.id, "staging does not switch the live link");
	assert.equal(candidate.previous, first.id);
	const file = join(runtime, "versions", candidate.id, "throughline/durable-agent/src/main.ts");
	chmodSync(file, 0o644);
	writeFileSync(file, 'console.log("changed after proof");\n');
	assert.throws(() => promote(runtime, candidate.id, pinHash(runtime, candidate.id)), /changed|hash/i);
	assert.equal(readPin(runtime)?.id, first.id);
	const later = await stage(fork, runtime, null, options);
	const replacement = await install(fork, runtime, null, options);
	assert.throws(() => promote(runtime, later.id, pinHash(runtime, later.id)), /current|previous/i);
	assert.equal(readPin(runtime)?.id, replacement.id);
	const good = await stage(fork, runtime, null, options);
	assert.equal(promote(runtime, good.id, pinHash(runtime, good.id))?.id, good.id, "the tested copy itself becomes current");
	assert.equal(rollback(runtime).id, replacement.id, "ordinary rollback returns to the old version");
	const unsafe = await install(fork, runtime, null, { ...options, runTests: false });
	assert.throws(() => promote(runtime, unsafe.id, pinHash(runtime, unsafe.id)), /tests have not passed/i);
	assert.equal(readPin(runtime)?.id, unsafe.id, "ordinary install retains its existing test option");
});

test("promotion refuses a missing previous version or changed source, and stage refuses skipped tests", async () => {
	const api = runtimeInstaller as typeof runtimeInstaller & { stage: typeof install; promote: (runtime: string, id: string, hash: string) => unknown };
	const fork = fakeFork();
	const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-refusal-"));
	const options = { imageModule: fakeImageModule(), showMe: fakeShowMe(), runTests: true };
	await assert.rejects(api.stage(fork, runtime, null, { ...options, runTests: false }), /requires.*tests/i);
	const first = await install(fork, runtime, null, options);
	const candidate = await api.stage(fork, runtime, null, options);
	writeFileSync(join(fork, "throughline/durable-agent/src/main.ts"), "// changed after stage\n");
	assert.throws(() => api.promote(runtime, candidate.id, pinHash(runtime, candidate.id)), /fork commit or tracked files changed/i);
	assert.equal(readPin(runtime)?.id, first.id);
	execFileSync("git", ["-C", fork, "checkout", "--", "throughline/durable-agent/src/main.ts"]);
	const previousPin = join(runtime, "versions", first.id, "Pin.json");
	chmodSync(dirname(previousPin), 0o755);
	chmodSync(previousPin, 0o644);
	rmSync(previousPin);
	assert.throws(() => api.promote(runtime, candidate.id, pinHash(runtime, candidate.id)), /ENOENT|previous|current/i);
});

test("promotion refuses a changed candidate pin even when its program bytes are unchanged", async () => {
	const api = runtimeInstaller as typeof runtimeInstaller & { stage: typeof install; promote: (runtime: string, id: string, pinSha256: string) => unknown };
	const fork = fakeFork();
	const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-pin-"));
	const candidate = await api.stage(fork, runtime, null, { imageModule: fakeImageModule(), showMe: fakeShowMe(), runTests: true });
	const path = join(runtime, "versions", candidate.id, "Pin.json");
	const bytes = readFileSync(path);
	const pinHash = createHash("sha256").update(bytes).digest("hex");
	chmodSync(path, 0o644);
	writeFileSync(path, `${JSON.stringify({ ...JSON.parse(bytes.toString()), throughline_commit: "unreviewed" }, null, 2)}\n`);
	assert.throws(() => api.promote(runtime, candidate.id, pinHash), /pin.*hash/i);
	assert.equal(readPin(runtime), null, "the active program is unchanged");
});

const IMAGE_TOOLS = ["generate_image", "edit_image", "inspect_image"];

/** A stand-in for the shipped subscription-images folder exporting the contract for `tools` (all three by default). */
function fakeImageModule(tools: string[] = IMAGE_TOOLS, schemas: Record<string, unknown> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-images-"));
	const descriptions = Object.fromEntries(tools.map((name) => [name, `The ${name} tool`]));
	const parameters = Object.fromEntries(tools.map((name) => [name, schemas[name] ?? { type: "object", properties: {} }]));
	writeFileSync(
		join(dir, "shared.mjs"),
		`export const imageToolDescriptions = ${JSON.stringify(descriptions)};\nexport const imageToolParameters = ${JSON.stringify(parameters)};\n`,
	);
	writeFileSync(join(dir, "effects.mjs"), "export const runImageTool = () => undefined;\n");
	writeChecker(dir);
	return dir;
}

/**
 * A stand-in for the shipped check-image-schemas.mjs (the real one bundles Ajv; its cases are tested in
 * subscription-images). This one refuses a required name with no property, the reviewers' case, by reading the schemas.
 */
function writeChecker(dir: string): void {
	writeFileSync(
		join(dir, "check-image-schemas.mjs"),
		[
			'import { join } from "node:path";',
			'import { pathToFileURL } from "node:url";',
			'const { imageToolParameters } = await import(pathToFileURL(join(process.argv[2], "shared.mjs")).href);',
			"for (const [name, schema] of Object.entries(imageToolParameters ?? {})) {",
			'\tfor (const key of schema?.required ?? []) if (!schema.properties || !(key in schema.properties)) { process.stderr.write(name + \': strict mode: required property "\' + key + \'" is not defined\\n\'); process.exit(1); }',
			"}",
		].join("\n"),
	);
}

/** A stand-in for the shipped show-me.md: a command-only skill named show-me. */
function fakeShowMe(body = "Show it."): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-show-me-"));
	const file = join(dir, "show-me.md");
	// The shipped show-me folder: the skill, its tool and its visual standard.
	mkdirSync(join(dir, "dist"));
	writeFileSync(join(dir, "dist/cli.js"), "console.log(\"show-me\");\n");
	mkdirSync(join(dir, "references"));
	writeFileSync(join(dir, "references/Show-Me-Visual-Standard.html"), "<p>standard</p>\n");
	writeFileSync(file, `---\nname: show-me\ndescription: Show the work.\ndisable-model-invocation: true\npi-durable-transcript: owner-2\n---\n${body}\n`);
	return file;
}

test("install copies the program read-only and pins it; check sees an edit; rollback returns to the previous copy", async () => {
	const fork = fakeFork();
	const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
	const imageModule = fakeImageModule();
	const showMe = fakeShowMe();
	const first = await install(fork, runtime, null, { imageModule, showMe });
	assert.equal(readlinkSync(join(runtime, "current")), join("versions", first.id));
	const entry = join(runtime, "versions", first.id, "throughline/durable-agent/src/main.ts");
	assert.equal(statSync(entry).mode & 0o222, 0, "the installed entry is read-only");
	assert.equal(readlinkSync(join(runtime, "versions", first.id, "node_modules/@earendil-works/pi-durable")), "../../packages/durable");

	// An edit in the fork after install does not reach the installed copy.
	writeFileSync(join(fork, "throughline/durable-agent/src/main.ts"), 'console.log("edited");\n');
	const facts = check(runtime, imageModule, showMe);
	assert.ok(!facts.problems.some((p) => p.includes("changed after install")), facts.problems.join("; "));

	// An edit to the installed copy itself is caught.
	chmodSync(entry, 0o644);
	writeFileSync(entry, 'console.log("tampered");\n');
	const tampered = check(runtime, imageModule, showMe);
	assert.ok(tampered.problems.some((p) => p.includes("changed after install")));
	assert.ok(tampered.problems.some((p) => p.includes("writable again")));

	// A dirty fork is refused; a second clean install records the first as previous; rollback returns to it.
	await assert.rejects(install(fork, runtime, null, { imageModule, showMe }), /uncommitted changes/);
	execFileSync("git", ["-C", fork, "checkout", "--", "."]);
	const second = await install(fork, runtime, null, { imageModule, showMe });
	assert.equal(second.previous, first.id);
	assert.equal(rollback(runtime).id, first.id);
	assert.equal(readPin(runtime)?.id, first.id);
});

// Nov 19, 2026: a stage began while another agent was editing the fork. The clean check passed, then the copy picked up
// three half-edited agent files. The copy is now compared with the commit it names, whatever the timing.
test("a copy whose tracked agent files differ from the commit it names is found, file by file", async () => {
	const fork = fakeFork();
	const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
	const pin = await install(fork, runtime, null, { imageModule: fakeImageModule(), showMe: fakeShowMe() });
	const copy = join(runtime, "versions", pin.id);
	assert.deepEqual(copiedFilesNotInCommit(fork, copy, pin.pi_commit), []);
	const entry = join(copy, "throughline/durable-agent/src/main.ts");
	chmodSync(entry, 0o644);
	writeFileSync(entry, 'console.log("half-edited by another agent");\n');
	assert.deepEqual(copiedFilesNotInCommit(fork, copy, pin.pi_commit), ["throughline/durable-agent/src/main.ts"]);
});

test("the image module is pinned inside the install: missing or incompatible refuses, present is read-only, a newer ship is reported", async () => {
	const fork = fakeFork();
	const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
	const showMe = fakeShowMe();
	const missing = mkdtempSync(join(tmpdir(), "pi-images-missing-"));
	await assert.rejects(install(fork, runtime, null, { imageModule: missing, showMe }), /lacks shared\.mjs, effects\.mjs, check-image-schemas\.mjs; current is unchanged/);
	assert.equal(existsSync(join(runtime, "current")), false);
	// Both files present and loadable, exporting the wrong names: refused before current moves.
	const wrong = mkdtempSync(join(tmpdir(), "pi-images-wrong-"));
	writeFileSync(join(wrong, "shared.mjs"), "export const unrelated = 1;\n");
	writeFileSync(join(wrong, "effects.mjs"), "export const alsoUnrelated = 2;\n");
	writeChecker(wrong);
	await assert.rejects(install(fork, runtime, null, { imageModule: wrong, showMe }), /imageToolDescriptions is not an object\); the new copy is left unused at .*; current is unchanged/);
	assert.equal(existsSync(join(runtime, "current")), false);

	const imageModule = fakeImageModule();
	const pin = await install(fork, runtime, null, { imageModule, showMe });
	const copy = join(runtime, "versions", pin.id, "throughline/durable-agent/capabilities/subscription-images/effects.mjs");
	assert.equal(statSync(copy).mode & 0o222, 0, "the pinned image module is read-only");
	assert.ok(!check(runtime, imageModule, showMe).problems.some((p) => p.includes("image module")));

	// A copy missing any one of the three tools is refused and the installed version stays current.
	for (const lacking of IMAGE_TOOLS) {
		const partial = fakeImageModule(IMAGE_TOOLS.filter((name) => name !== lacking));
		await assert.rejects(install(fork, runtime, null, { imageModule: partial, showMe }), new RegExp(`the copy lacks ${lacking}\\); the new copy is left unused`));
		assert.equal(readPin(runtime)?.id, pin.id, `current is unchanged after a copy without ${lacking}`);
	}
	await assert.rejects(install(fork, runtime, null, { imageModule: fakeImageModule([...IMAGE_TOOLS, "erase_image"]), showMe }), /does not know: erase_image/);
	// Schemas are validated by subscription-images' build (Ajv, strict), which then writes the manifest; the installer
	// still runs pi's compiler through the shared loader, which refuses a property given as a number.
	const nested: [unknown, RegExp][] = [
		[{ type: "object", properties: { prompt: 5 } }, /A schema must be an object or a boolean, got 5\); the new copy is left unused/],
	];
	for (const [schema, reason] of nested) {
		await assert.rejects(install(fork, runtime, null, { imageModule: fakeImageModule(IMAGE_TOOLS, { generate_image: schema }), showMe }), reason);
		assert.equal(readPin(runtime)?.id, pin.id);
	}
	// Rereview8-1 #1: a malformed schema with a matching hand-made hash list was installed. The installer now runs the
	// module's own shipped checker on the copied bytes, so no record can stand in for the check.
	const forged = fakeImageModule(IMAGE_TOOLS, { generate_image: { type: "object", properties: {}, required: ["ghost"] } });
	const sha = (name: string) => createHash("sha256").update(readFileSync(join(forged, name))).digest("hex");
	writeFileSync(join(forged, "image-tools.manifest.json"), JSON.stringify({ schema: "subscription-images.image-tools-manifest.v1", tools: IMAGE_TOOLS, files: { "shared.mjs": sha("shared.mjs"), "effects.mjs": sha("effects.mjs") } }));
	await assert.rejects(install(fork, runtime, null, { imageModule: forged, showMe }), /its schema check refused the copied files[\s\S]*required property "ghost" is not defined[\s\S]*current is unchanged/);
	assert.equal(readPin(runtime)?.id, pin.id);
	// The check runs on the copied files: this source loads only beside a file the install does not copy.
	const leaning = fakeImageModule();
	writeFileSync(join(leaning, "helper.mjs"), "export const ready = true;\n");
	writeFileSync(join(leaning, "effects.mjs"), 'import "./helper.mjs";\nexport const runImageTool = () => undefined;\n');
	await assert.rejects(install(fork, runtime, null, { imageModule: leaning, showMe }), /did not load .*helper\.mjs[\s\S]*current is unchanged/);
	assert.equal(readPin(runtime)?.id, pin.id);

	writeFileSync(join(imageModule, "effects.mjs"), "export const runImageTool = () => 'newer';\n");
	assert.ok(check(runtime, imageModule, showMe).problems.includes("image module pinned older than shipped; the next agent install picks it up"));
	assert.ok(!check(runtime, imageModule, showMe).problems.some((p) => p.includes("changed after install")), "the pin itself is unchanged");
});

test("a show-me that does not read a Durable thread from its owner is refused before it is pinned (Rereview5-2 #3, 5-3)", async () => {
	const fork = fakeFork();
	const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
	const imageModule = fakeImageModule();
	// show-me 2.0.7's shape: a command skill whose transcript step reads the transcript.jsonl path the prompt used to name.
	const older = fakeShowMe("Pi Durable: the transcript.jsonl path your system prompt names under transcript.");
	writeFileSync(older, readFileSync(older, "utf8").replace("pi-durable-transcript: owner-2\n", ""));
	await assert.rejects(install(fork, runtime, null, { imageModule, showMe: older }), /does not declare pi-durable-transcript: owner-2[\s\S]*current is unchanged/);
	assert.equal(existsSync(join(runtime, "current")), false);
	// show-me 2.0.13 (never shipped) spoke round 12's socket: many calls per connection, no marker.
	const round12 = fakeShowMe();
	writeFileSync(round12, readFileSync(round12, "utf8").replace("pi-durable-transcript: owner-2\n", "pi-durable-transcript: owner\n"));
	await assert.rejects(install(fork, runtime, null, { imageModule, showMe: round12 }), /does not declare pi-durable-transcript: owner-2/);
	const pin = await install(fork, runtime, null, { imageModule, showMe: fakeShowMe() });
	assert.match(readFileSync(join(runtime, "versions", pin.id, "throughline/durable-agent/capabilities/skills/show-me/SKILL.md"), "utf8"), /pi-durable-transcript: owner-2/);
});

test("the show-me skill is pinned inside the install: missing or model-callable refuses, a newer ship is reported", async () => {
	const fork = fakeFork();
	const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
	const imageModule = fakeImageModule();
	await assert.rejects(
		install(fork, runtime, null, { imageModule, showMe: join(tmpdir(), "no-such-show-me.md") }),
		/show-me skill is missing at .*; current is unchanged/,
	);
	const modelCallable = fakeShowMe();
	writeFileSync(modelCallable, "---\nname: show-me\ndescription: Show the work.\n---\nShow it.\n");
	await assert.rejects(install(fork, runtime, null, { imageModule, showMe: modelCallable }), /not marked disable-model-invocation/);
	assert.equal(existsSync(join(runtime, "current")), false);

	const showMe = fakeShowMe();
	const pin = await install(fork, runtime, null, { imageModule, showMe });
	const copy = join(runtime, "versions", pin.id, "throughline/durable-agent/capabilities/skills/show-me/SKILL.md");
	assert.equal(statSync(copy).mode & 0o222, 0, "the pinned skill is read-only");
	assert.ok(!check(runtime, imageModule, showMe).problems.some((p) => p.includes("show-me")));
	writeFileSync(showMe, "---\nname: show-me\ndescription: Show the work.\ndisable-model-invocation: true\npi-durable-transcript: owner-2\n---\nShow it better.\n");
	assert.ok(check(runtime, imageModule, showMe).problems.includes("show-me skill pinned older than shipped; the next agent install picks it up"));
});

// Rereview10-3 #1: the pinned skill named Mac-only paths for its tool and visual standard, absent on twr and mgr (measured
// by a full scratch install there). The install pins show-me's tool and references beside SKILL.md, so every host runs
// the bytes it pinned; a show-me folder without its tool is refused.
test("the pinned show-me carries its own tool and visual standard; a show-me folder without dist/cli.js is refused", async () => {
	const fork = fakeFork();
	const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
	const imageModule = fakeImageModule();
	const showMe = fakeShowMe();
	const pin = await install(fork, runtime, null, { imageModule, showMe });
	const pinned = join(runtime, "versions", pin.id, "throughline/durable-agent/capabilities/skills/show-me");
	assert.equal(readFileSync(join(pinned, "dist/cli.js"), "utf8"), readFileSync(join(dirname(showMe), "dist/cli.js"), "utf8"));
	assert.ok(existsSync(join(pinned, "references/Show-Me-Visual-Standard.html")));
	const toolless = fakeShowMe();
	rmSync(join(dirname(toolless), "dist"), { recursive: true });
	await assert.rejects(install(fork, mkdtempSync(join(tmpdir(), "pi-runtime-")), null, { imageModule, showMe: toolless }), /show-me tool is missing at .*dist\/cli\.js; current is unchanged/);
});

test("check run through a link (as the Health Hub adapter runs it) reports a missing install and exits 1", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-guard-link-"));
	symlinkSync(fileURLToPath(new URL("../install/runtime.ts", import.meta.url)), join(dir, "runtime.ts"));
	const run = spawnSync(process.execPath, [join(dir, "runtime.ts"), "check", "--runtime", join(dir, "empty")], { encoding: "utf8" });
	assert.equal(run.status, 1, run.stderr);
	assert.match(run.stdout, /REGRESSED/);
	assert.match(run.stdout, /no installed agent program/);
});

test("the app check's markers are all in ThroughLine main's Pi Durable client and mount, and a missing one is named", (t) => {
	const fork = join(process.env.HOME ?? "", "throughline");
	if (!existsSync(join(fork, ".git"))) return t.skip("no ThroughLine fork checkout on this machine");
	const patterns = DURABLE_CLIENT_MARKERS.flatMap((m) => ["-e", m]);
	const source = execFileSync("git", ["-C", fork, "grep", "-h", "-F", ...patterns, "main", "--", "apps/server/src/throughline/pi"], { encoding: "utf8" });
	for (const marker of DURABLE_CLIENT_MARKERS) assert.ok(source.includes(marker), `ThroughLine main's apps/server/src/throughline/pi no longer carries "${marker}"`);
	assert.deepEqual(missingClientMarkers(Buffer.from(DURABLE_CLIENT_MARKERS.join("\n"))), []);
	assert.deepEqual(missingClientMarkers(Buffer.from(`${DURABLE_CLIENT_MARKERS[0]} routePiAdapter`)), [DURABLE_CLIENT_MARKERS[1]]);
});

// Live Ledger's logic module (the lead's ruling of Nov 20, 2026): absent, the install goes in without it and says so;
// present, it is pinned and goes through the loader and checks the agent runs at start; a bad copy is refused.
test("the Live Ledger module: absent installs without it and says so; present is pinned and checked; a bad copy refuses; a newer ship is reported", async () => {
	const built = builtLiveLedgerModule();
	/** A stand-in for Ship Warden's shipped folder: the three parts an install pins. */
	const shipped = (change?: (dir: string) => void) => {
		const dir = mkdtempSync(join(tmpdir(), "live-ledger-shipped-"));
		for (const part of ["dist", "commands", "package.json"]) cpSync(join(built, part), join(dir, part), { recursive: true });
		change?.(dir);
		return dir;
	};
	const fork = fakeFork();
	const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
	const imageModule = fakeImageModule();
	const showMe = fakeShowMe();
	const copyOf = (id: string) => join(runtime, "versions", id, "throughline/durable-agent/capabilities/live-ledger");

	// Absent: installed without it; the pin and check say so, and it is not a regression.
	const none = join(tmpdir(), "no-live-ledger-shipped-here");
	const without = await install(fork, runtime, null, { imageModule, showMe, liveLedger: none });
	assert.deepEqual(without.live_ledger, { pinned: false, reason: `no shipped module at ${none}; agents run without Live Ledger until it ships and the agent is installed again` });
	assert.equal(existsSync(copyOf(without.id)), false);
	const quiet = check(runtime, imageModule, showMe, none);
	assert.deepEqual(quiet.notes, [`installed without Live Ledger: no shipped module at ${none}; agents run as they do without it`]);
	assert.ok(!quiet.problems.some((p) => /live ledger/i.test(p)), quiet.problems.join("; "));
	assert.equal(quiet.facts.live_ledger, "not installed");

	// It ships after that install: check says the next install picks it up; that install pins it read-only.
	const good = shipped();
	assert.ok(check(runtime, imageModule, showMe, good).problems.includes("Live Ledger has shipped and this install has none; the next agent install picks it up"));
	const withIt = await install(fork, runtime, null, { imageModule, showMe, liveLedger: good });
	assert.equal(withIt.live_ledger?.pinned, true);
	for (const part of ["dist/Fold.js", "commands/operator-lines/command.json", "package.json"]) assert.equal(statSync(join(copyOf(withIt.id), part)).mode & 0o222, 0, `${part} is pinned read-only`);
	const held = check(runtime, imageModule, showMe, good);
	assert.deepEqual([held.notes, held.problems.filter((p) => /live ledger/i.test(p))], [[], []]);
	writeFileSync(join(good, "dist/Lines.js"), `${readFileSync(join(good, "dist/Lines.js"), "utf8")}\n// a newer ship\n`);
	assert.ok(check(runtime, imageModule, showMe, good).problems.includes("live ledger module pinned older than shipped; the next agent install picks it up"));

	// Present and bad: refused before current moves, naming what is wrong.
	const emptied = shipped((dir) => {
		const file = join(dir, "commands/operator-lines/command.json");
		const command = JSON.parse(readFileSync(file, "utf8")) as { questions: Record<string, { instructions: string }> };
		command.questions.one_task!.instructions = "";
		writeFileSync(file, JSON.stringify(command));
	});
	await assert.rejects(install(fork, runtime, null, { imageModule, showMe, liveLedger: emptied }), /command files that cannot be asked \(operator-lines: question one_task has no instructions[\s\S]*the new copy is left unused at .*; current is unchanged/);
	const stub = shipped((dir) => writeFileSync(join(dir, "dist/Projection.js"), "export const nothing = 1;\n"));
	await assert.rejects(install(fork, runtime, null, { imageModule, showMe, liveLedger: stub }), /does not export projection; the new copy is left unused/);
	const lacking = shipped((dir) => rmSync(join(dir, "commands"), { recursive: true }));
	await assert.rejects(install(fork, runtime, null, { imageModule, showMe, liveLedger: lacking }), /lacks commands; the new copy is left unused/);
	const noCommand = shipped((dir) => rmSync(join(dir, "commands/own-answer"), { recursive: true }));
	await assert.rejects(install(fork, runtime, null, { imageModule, showMe, liveLedger: noCommand }), /own-answer: no command file/);
	assert.equal(readPin(runtime)?.id, withIt.id, "current is the last good install");
});

const stubTool = (name: string, readOnly = false): StubTool => ({ name, description: `The ${name} tool`, parameters: { type: "object", properties: {} }, readOnly });

test("shipped tool modules: every folder with pi-tools.mjs is pinned with the files it names and loaded by the agent's own loader; a bad one refuses; a newer, new or withdrawn ship is reported", async () => {
	const fork = fakeFork();
	const runtime = mkdtempSync(join(tmpdir(), "pi-runtime-"));
	const imageModule = fakeImageModule();
	const showMe = fakeShowMe();
	const tools = mkdtempSync(join(tmpdir(), "pi-shipped-tools-"));
	const options = { imageModule, showMe, toolModules: tools };
	// Nothing offers tools yet: the install goes in and pins none.
	const bare = await install(fork, runtime, null, options);
	assert.deepEqual(bare.tool_modules, []);
	assert.ok(!check(runtime, imageModule, showMe, undefined, tools).problems.some((p) => p.includes("tool module")));

	// Two components offer tools, one of them with files of its own; a third folder offers none.
	writeModule(join(tools, "ask-jev"), [stubTool("ask_jev", true)]);
	const tracker = join(tools, "tracker");
	mkdirSync(join(tracker, "dist"), { recursive: true });
	writeFileSync(join(tracker, "package.json"), '{"type":"commonjs"}');
	writeFileSync(join(tracker, "dist/logic.js"), "exports.answer = () => 'one';\n");
	writeFileSync(join(tracker, "dist/not-named.js"), "exports.unused = true;\n");
	writeFileSync(join(tracker, "pi-tools.mjs"), `${moduleSource([stubTool("tracker_get", true), stubTool("tracker_comment")])}export const piFiles = ["dist/logic.js", "package.json"];\n`);
	mkdirSync(join(tools, "no-tools"));
	writeFileSync(join(tools, "no-tools/cli.js"), "console.log(1);\n");
	assert.ok(check(runtime, imageModule, showMe, undefined, tools).problems.some((p) => p.includes("tool module ask-jev has shipped and this install has none")), "a component that began to offer tools after the install is reported");

	const pin = await install(fork, runtime, null, options);
	assert.deepEqual(pin.tool_modules?.map((module) => [module.name, module.files, module.tools]), [
		["ask-jev", ["pi-tools.mjs"], ["ask_jev"]],
		["tracker", ["pi-tools.mjs", "dist/logic.js", "package.json"], ["tracker_get", "tracker_comment"]],
	]);
	const pinned = join(runtime, "versions", pin.id, "throughline/durable-agent/capabilities/tool-modules");
	assert.equal(statSync(join(pinned, "tracker/dist/logic.js")).mode & 0o222, 0, "the pinned module is read-only");
	assert.equal(existsSync(join(pinned, "tracker/dist/not-named.js")), false, "only the files the module names are pinned");
	assert.equal(existsSync(join(pinned, "no-tools")), false);
	assert.equal(readPin(runtime)?.id, pin.id);
	assert.ok(!check(runtime, imageModule, showMe, undefined, tools).problems.some((p) => p.includes("tool module")));

	// The pinned module is part of the program's hash: an edit to it is an edit to the install.
	const pinnedLogic = join(pinned, "tracker/dist/logic.js");
	chmodSync(pinnedLogic, 0o644);
	writeFileSync(pinnedLogic, "exports.answer = () => 'tampered';\n");
	assert.ok(check(runtime, imageModule, showMe, undefined, tools).problems.some((p) => p.includes("changed after install")));
	writeFileSync(pinnedLogic, "exports.answer = () => 'one';\n");

	// A newer ship of a named file, and a component withdrawn, are each reported by name.
	writeFileSync(join(tracker, "dist/logic.js"), "exports.answer = () => 'two';\n");
	rmSync(join(tools, "ask-jev"), { recursive: true });
	const later = check(runtime, imageModule, showMe, undefined, tools).problems;
	assert.ok(later.some((p) => p.includes("tool module tracker pinned older than shipped")), later.join("; "));
	assert.ok(later.some((p) => p.includes("tool module ask-jev is pinned and no longer shipped")), later.join("; "));

	// A component that offers tools and cannot give them refuses the install, by name; current stays.
	const broken = mkdtempSync(join(tmpdir(), "pi-shipped-tools-broken-"));
	mkdirSync(join(broken, "half"));
	writeFileSync(join(broken, "half/pi-tools.mjs"), "export const piTools = [];\n");
	await assert.rejects(install(fork, runtime, null, { ...options, toolModules: broken }), /refused: the shipped tool module half at .*runPiTool is not a function\); the new copy is left unused at .*; current is unchanged/);
	assert.equal(readPin(runtime)?.id, pin.id);
	// Two components declaring one name: the agent would start without the second, so the install is refused.
	const clashing = mkdtempSync(join(tmpdir(), "pi-shipped-tools-clash-"));
	writeModule(join(clashing, "a"), [stubTool("same_name")]);
	writeModule(join(clashing, "b"), [stubTool("same_name")]);
	await assert.rejects(install(fork, runtime, null, { ...options, toolModules: clashing }), /refused: the shipped tool module b at .*its tool same_name is already offered by a; the new copy/);
	assert.equal(readPin(runtime)?.id, pin.id);
});
