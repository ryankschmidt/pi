// The loader of shipped tool modules (src/tool-modules.ts): what a component's pi-tools.mjs must export, what the
// loader makes of it, and what a missing or bad copy costs (its own tools, never the agent's start). The real program
// with a module pinned, killed mid-call, is in agent.test.ts; the checks run on the shipped components are in component-check's use in agent.test.ts.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { TOOL_FEATURES } from "../src/shipped.ts";
import { loadToolModules, toolModule } from "../src/tool-modules.ts";
import { moduleSource, type StubTool, writeModule } from "./fixtures/tool-module.ts";

const roots: string[] = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});
/** A fresh tools folder standing in for Ship Warden's: every case imports from a path no earlier case imported. */
function pinned(): string {
	const dir = mkdtempSync(join(tmpdir(), "tool-modules-"));
	roots.push(dir);
	return dir;
}
const tool = (name: string, extra: Partial<StubTool> = {}): StubTool => ({ name, description: `The ${name} tool`, parameters: { type: "object", properties: { text: { type: "string" } } }, readOnly: false, ...extra });
/** Runs a loaded tool as Durable would: validated arguments, the call's id, and its working folder. */
async function run(registration: unknown, args: unknown, callId = "call-1", cwd?: string) {
	const execute = (registration as { execute: (args: unknown, api: unknown, context: unknown) => Promise<{ output: { type: string; text: string }[]; isError?: boolean }> }).execute;
	return await execute(args, { callId, env: cwd === undefined ? undefined : { cwd } }, BACKGROUND_CONTEXT);
}

test("two shipped modules load into one extension: each tool keeps its name, description and schema, and read-only names are reported", async () => {
	const dir = pinned();
	writeModule(join(dir, "ask-jev"), [tool("ask_jev", { readOnly: true }), tool("ask_jev_file", { readOnly: true })]);
	writeModule(join(dir, "tracker"), [tool("tracker_get", { readOnly: true }), tool("tracker_comment"), tool("tracker_rare", { deferred: true })]);
	const loaded = await loadToolModules("/work", { dir });
	assert.deepEqual(loaded.missing, []);
	assert.equal(loaded.extension.name, "tool-modules");
	assert.equal(loaded.empty.name, "tool-modules", "the same name with no tools, so stored conversations resolve it");
	assert.deepEqual((loaded.extension.tools ?? []).map((entry) => entry.name), ["ask_jev", "ask_jev_file", "tracker_get", "tracker_comment", "tracker_rare"]);
	assert.deepEqual(loaded.readOnly, ["ask_jev", "ask_jev_file", "tracker_get"]);
	assert.deepEqual(loaded.loaded, [
		{ module: "ask-jev", tools: ["ask_jev", "ask_jev_file"] },
		{ module: "tracker", tools: ["tracker_get", "tracker_comment", "tracker_rare"] },
	]);
	const byName = Object.fromEntries((loaded.extension.tools ?? []).map((entry) => [entry.name, entry as unknown as Record<string, unknown>]));
	assert.equal(byName.tracker_get.description, "The tracker_get tool");
	assert.deepEqual(byName.tracker_get.parameters, { type: "object", properties: { text: { type: "string" } } });
	// Read-only tools are run again after a restart; a writing tool is not (Durable's default).
	assert.equal(byName.tracker_get.replay, "safe");
	assert.equal(byName.tracker_comment.replay, undefined);
	assert.equal(byName.tracker_rare.deferred, true);
	assert.equal(byName.tracker_get.deferred, undefined);
});

test("a call reaches runPiTool with the tool's name, its arguments, the call id and the working folder, and its text is the result", async () => {
	const dir = pinned();
	writeModule(join(dir, "echo"), [tool("echo_say")]);
	const loaded = await loadToolModules("/default-cwd", { dir });
	const say = (loaded.extension.tools ?? [])[0];
	const first = await run(say, { text: "hello" }, "toolu_ABC", "/thread-cwd");
	assert.deepEqual(JSON.parse(first.output[0].text), { name: "echo_say", args: { text: "hello" }, cwd: "/thread-cwd", callId: "toolu_ABC", signal: true });
	assert.equal(first.isError, undefined);
	const second = await run(say, { text: "again" }, "call-2");
	assert.equal(JSON.parse(second.output[0].text).cwd, "/default-cwd", "without an execution environment the program's folder is used");
	const failed = await run(say, { text: "fail" });
	assert.equal(failed.isError, true, "isError from the module is the tool's error result");
	assert.match(failed.output[0].text, /refused by the module/);
	await assert.rejects(run(say, { text: "garbage" }), /echo_say returned no text/);
});

test("an absent folder gives no tools and says so; a bad module costs only its own tools and names the reason", async () => {
	const none = await loadToolModules("/work", { dir: join(pinned(), "not-there") });
	assert.deepEqual(none.extension.tools ?? [], []);
	assert.match(none.missing.join("\n"), /tool modules: none named at .*not-there/);

	// Ship Warden's tools folder holds every shipped component; one with no pi-tools.mjs offers no tools and is not named.
	const plain = pinned();
	writeModule(join(plain, "good"), [tool("good_read", { readOnly: true })]);
	mkdirSync(join(plain, "no-tools"), { recursive: true });
	const onlyGood = await loadToolModules("/work", { dir: plain });
	assert.deepEqual(onlyGood.loaded.map((entry) => entry.module), ["good"]);
	assert.deepEqual(onlyGood.missing, []);

	const cases: [string, string, RegExp][] = [
		["throws on import", "throw new Error('broken copy');\n", /did not load \(broken copy\)/],
		["no piTools", "export const runPiTool = async () => ({ text: '' });\n", /piTools is not an array/],
		["no tools", moduleSource([]), /piTools is empty/],
		["no runPiTool", "export const piTools = [];\n", /runPiTool is not a function/],
		["a name that is not a tool name", moduleSource([tool("Bad-Name")]), /"Bad-Name" is not a tool name/],
		["a name in ThroughLine's own prefix", moduleSource([tool("throughline__x")]), /throughline__x .*ThroughLine/],
		["no description", moduleSource([tool("x_one", { description: "" })]), /x_one has no description/],
		["no object schema", moduleSource([tool("x_one", { parameters: { type: "object" } })]), /x_one has no object parameter schema/],
		["a property schema that is not a schema", moduleSource([tool("x_one", { parameters: { type: "object", properties: { a: 5 } } })]), /A schema must be an object or a boolean, got 5/],
		["readOnly missing", moduleSource([{ ...tool("x_one"), readOnly: undefined as never }]), /x_one does not say readOnly true or false/],
		["the same name twice", moduleSource([tool("x_one"), tool("x_one")]), /declares x_one twice/],
		["piFiles outside the folder", `${moduleSource([tool("x_one")])}export const piFiles = ["../other.js"];\n`, /piFiles entry "\.\.\/other\.js" is not a path inside the component/],
		["piFiles naming a file that is not there", `${moduleSource([tool("x_one")])}export const piFiles = ["dist/gone.js"];\n`, /piFiles names dist\/gone\.js, which is not in the copy/],
	];
	for (const [name, source, reason] of cases) {
		const dir = pinned();
		writeModule(join(dir, "good"), [tool("good_read", { readOnly: true })]);
		mkdirSync(join(dir, "bad"), { recursive: true });
		writeFileSync(join(dir, "bad", "pi-tools.mjs"), source);
		const loaded = await loadToolModules("/work", { dir });
		assert.deepEqual((loaded.extension.tools ?? []).map((entry) => entry.name), ["good_read"], name);
		assert.equal(loaded.missing.length, 1, `${name}: ${loaded.missing.join(" | ")}`);
		assert.match(loaded.missing[0], /^tool module bad unavailable: /, name);
		assert.match(loaded.missing[0], reason, name);
	}
});

test("a module whose tool name is already taken, by the program or by an earlier module, is left out whole and says which name", async () => {
	const dir = pinned();
	writeModule(join(dir, "a-first"), [tool("shared_name"), tool("first_only")]);
	writeModule(join(dir, "b-second"), [tool("second_only"), tool("shared_name")]);
	writeModule(join(dir, "c-third"), [tool("third_only"), tool("read")]);
	const loaded = await loadToolModules("/work", { dir, taken: new Set(["read", "bash"]) });
	assert.deepEqual((loaded.extension.tools ?? []).map((entry) => entry.name), ["shared_name", "first_only"]);
	assert.match(loaded.missing[0], /^tool module b-second unavailable: its tool shared_name is already offered by a-first/);
	assert.match(loaded.missing[1], /^tool module c-third unavailable: its tool read is already offered by this program/);
});

test("the files a module names in piFiles are part of it: the loaded module lists them, and a CommonJS file beside its own package file loads", async () => {
	const dir = pinned();
	const folder = join(dir, "with-files");
	mkdirSync(join(folder, "dist"), { recursive: true });
	// The agent program's package is an ES module package; a pinned CommonJS file needs its own package file beside it.
	writeFileSync(join(folder, "package.json"), '{"type":"commonjs"}');
	writeFileSync(join(folder, "dist/logic.js"), "exports.answer = () => 'from commonjs';\n");
	writeFileSync(
		join(folder, "pi-tools.mjs"),
		`import { createRequire } from "node:module";\nconst logic = createRequire(import.meta.url)("./dist/logic.js");\nexport const piFiles = ["dist/logic.js", "package.json"];\nexport const piTools = ${JSON.stringify([tool("files_answer", { readOnly: true })])};\nexport const runPiTool = async () => ({ text: logic.answer() });\n`,
	);
	const module = await toolModule(folder, "/work");
	assert.ok(typeof module !== "string", String(module));
	assert.deepEqual(module.files, ["pi-tools.mjs", "dist/logic.js", "package.json"]);
	assert.equal((await run(module.tools[0], {})).output[0].text, "from commonjs");
});

// Linear, the first real module: agent-instruments' pi-tools.mjs as Ship Warden shipped it. It is loaded, never called:
// a call would reach the tower.
test("the shipped Linear module loads beside a stand-in ask-jev: nine linear_ tools, the four reads read-only", async (t) => {
	const source = process.env.PI_TOOL_MODULES_SOURCE ? join(process.env.PI_TOOL_MODULES_SOURCE, "agent-instruments") : TOOL_FEATURES.find((feature) => feature.id === "agent-instruments")!.folder;
	if (!existsSync(join(source, "pi-tools.mjs"))) {
		t.skip(`agent-instruments has not shipped pi-tools.mjs at ${source}`);
		return;
	}
	const shipped = await toolModule(source, "/work");
	assert.ok(typeof shipped !== "string", String(shipped));
	const dir = pinned();
	for (const file of shipped.files) {
		mkdirSync(dirname(join(dir, "agent-instruments", file)), { recursive: true });
		cpSync(join(source, file), join(dir, "agent-instruments", file), { recursive: true });
	}
	writeModule(join(dir, "ask-jev"), [tool("ask_jev", { readOnly: true })]);
	const loaded = await loadToolModules("/work", { dir });
	assert.deepEqual(loaded.missing, []);
	const linear = loaded.loaded.find((entry) => entry.module === "agent-instruments")?.tools ?? [];
	assert.deepEqual(linear, ["linear_get_issue", "linear_list_issues", "linear_search_issues", "linear_list_comments", "linear_create_issue", "linear_comment", "linear_set_state", "linear_update_description", "linear_update_issue"]);
	assert.deepEqual(loaded.readOnly, ["linear_get_issue", "linear_list_issues", "linear_search_issues", "linear_list_comments", "ask_jev"]);
});

test("the program loads the tool modules the features manifest names, each from its own Ship Warden folder", () => {
	assert.deepEqual(TOOL_FEATURES.map((feature) => [feature.id, feature.folder]), [["agent-instruments", join(homedir(), "core-root/src/tools/agent-instruments")], ["ask-jev", join(homedir(), "core-root/src/tools/ask-jev")]]);
});
