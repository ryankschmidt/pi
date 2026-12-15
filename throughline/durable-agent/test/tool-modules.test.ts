// The loader of shipped tool modules (src/tool-modules.ts): what a component's pi-tools.mjs must export, what the
// loader makes of it, and what a missing or bad copy costs (its own tools, never the agent's start). The real program
// with a module pinned, killed mid-call, is in agent.test.ts; the checks run on the shipped components are in component-check's use in agent.test.ts.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { TOOL_FEATURES } from "../src/shipped.ts";
import { AFTER_RUN_TASK, loadToolModules, runSteps, toolModule, watchToolModules } from "../src/tool-modules.ts";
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

test("a call reaches runPiTool with the tool's name, its arguments, the call id, the working folder and the conversation it is for, and its text is the result", async () => {
	const dir = pinned();
	writeModule(join(dir, "echo"), [tool("echo_say")]);
	const loaded = await loadToolModules("/default-cwd", { dir });
	const say = (loaded.extension.tools ?? [])[0];
	const first = await run(say, { text: "hello" }, "toolu_ABC", "/thread-cwd");
	assert.deepEqual(JSON.parse(first.output[0].text), { name: "echo_say", args: { text: "hello" }, cwd: "/thread-cwd", callId: "toolu_ABC", signal: true, ctx: ["callId", "cwd", "signal"] });
	assert.equal(first.isError, undefined);
	const second = await run(say, { text: "again" }, "call-2");
	assert.equal(JSON.parse(second.output[0].text).cwd, "/default-cwd", "without an execution environment the program's folder is used");
	const failed = await run(say, { text: "fail" });
	assert.equal(failed.isError, true, "isError from the module is the tool's error result");
	assert.match(failed.output[0].text, /refused by the module/);
	await assert.rejects(run(say, { text: "garbage" }), /echo_say returned no text/);
	// Which conversation the call is for: the pair a command gets as PI_DURABLE_STORE and PI_DURABLE_CONVERSATION. This
	// process's own environment names neither, so the call is the only place a shipped tool can learn them.
	// Above, a loader given no store handed the call no conversation (`ctx` lists what the call was given).
	const stored = pinned();
	writeModule(join(stored, "echo"), [tool("echo_say")]);
	const inStore = await loadToolModules("/default-cwd", { dir: stored, storeDir: "/stores/pi-1d53b924" });
	const execute = ((inStore.extension.tools ?? [])[0] as unknown as { execute: (args: unknown, api: unknown, context: unknown) => Promise<{ output: { text: string }[] }> }).execute;
	const fork = await execute({ text: "who asks" }, { callId: "toolu_F", conversationId: 1290 }, BACKGROUND_CONTEXT);
	assert.deepEqual(JSON.parse(fork.output[0].text).ctx, ["callId", "conversation", "cwd", "signal", "store"]);
	assert.deepEqual([JSON.parse(fork.output[0].text).store, JSON.parse(fork.output[0].text).conversation], ["/stores/pi-1d53b924", 1290], "a fork's call names the fork, not the thread the store began with");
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
		["piWatch naming a relative path", `${moduleSource([tool("x_one")])}export const piWatch = ["bin/ryan"];\n`, /piWatch entry "bin\/ryan" is not an absolute path/],
		["a hook export that is not a function", `${moduleSource([tool("x_one")])}export const piAfterTool = "text";\n`, /piAfterTool is not a function/],
		["no tools and no hooks", "export const piFiles = [];\n", /exports no tools \(piTools, runPiTool\) and no hooks/],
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

test("a running program sees a change in what its modules were loaded from: once, after it holds still, naming the paths", async () => {
	const dir = pinned();
	const launcher = join(dir, "ryan");
	writeFileSync(launcher, "engine 1\n");
	writeModule(join(dir, "lister"), [tool("lister_list", { readOnly: true })], `${moduleSource([tool("lister_list", { readOnly: true })])}export const piWatch = ${JSON.stringify([launcher])};\n`);
	mkdirSync(join(dir, "broken"), { recursive: true });
	writeFileSync(join(dir, "broken", "pi-tools.mjs"), "throw new Error('half shipped');\n");
	const loaded = await loadToolModules("/work", { dir });
	// The loaded module's own file and its piWatch path, and the file of the one that did not load, so a fixed copy counts.
	assert.deepEqual(loaded.watched, [join(dir, "broken", "pi-tools.mjs"), join(dir, "lister", "pi-tools.mjs"), launcher]);

	const calls: string[][] = [];
	const stop = watchToolModules(loaded.watched, (changed) => calls.push(changed), { everyMs: 20 });
	const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	await wait(80);
	assert.deepEqual(calls, [], "nothing changed: no call");
	writeFileSync(launcher, "engine 2, with one more command\n");
	await wait(150);
	assert.deepEqual(calls, [[launcher]], "one call, after the change held still, naming the launcher");
	writeFileSync(launcher, "engine 3\n");
	await wait(100);
	assert.equal(calls.length, 1, "the watch has ended: the program is closing");
	stop();

	const none: string[][] = [];
	watchToolModules([], (changed) => none.push(changed), { everyMs: 5 })();
	assert.deepEqual(none, []);
});

test("a reload reads the installed copy again: a changed pi-tools.mjs and a changed file it requires both show, as a ship or an engine install leaves them", async () => {
	const dir = pinned();
	const component = join(dir, "lister");
	const write = (version: string) => {
		mkdirSync(join(component, "dist"), { recursive: true });
		writeFileSync(join(component, "dist", "list.cjs"), `module.exports = { commands: ${JSON.stringify(`commands of engine ${version}`)} };\n`);
		writeFileSync(join(component, "pi-tools.mjs"), [
			'import { createRequire } from "node:module";',
			'const list = createRequire(import.meta.url)("./dist/list.cjs");',
			`export const piTools = [{ name: "lister_list", description: \`tools ${version}; \${list.commands}\`, parameters: { type: "object", properties: {} }, readOnly: true }];`,
			'export async function runPiTool() { return { text: "ok" }; }',
			'export const piFiles = ["dist/list.cjs"];',
			"",
		].join("\n"));
	};
	const description = (loaded: Awaited<ReturnType<typeof loadToolModules>>) => (loaded.extension.tools ?? []).map((entry) => entry.description).join(" | ");
	write("1");
	assert.equal(description(await loadToolModules("/work", { dir })), "tools 1; commands of engine 1");
	write("2");
	assert.equal(description(await loadToolModules("/work", { dir })), "tools 1; commands of engine 1", "without fresh, Node hands back what it loaded first");
	assert.equal(description(await loadToolModules("/work", { dir, fresh: "a" })), "tools 2; commands of engine 2");
	writeFileSync(join(component, "dist", "list.cjs"), 'module.exports = { commands: "commands of engine 3" };\n');
	assert.equal(description(await loadToolModules("/work", { dir, fresh: "b" })), "tools 2; commands of engine 3", "a required file alone changed: the reload reads it");
});

test("a reloaded extension installed in the old one's place reaches a running conversation at its next request, with no restart", async () => {
	const dir = pinned();
	const component = join(dir, "lister");
	const write = (version: string) => writeModule(component, [tool("lister_list", { readOnly: true, description: `commands of engine ${version}` })]);
	write("1");
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install((await loadToolModules("/work", { dir })).extension);
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
	// What each request offered as lister_list's description: the last system message that added it.
	const offered: string[] = [];
	const answer = (text: string) => (context: { messages: { role: string; toolsAdded?: { name: string; description: string }[] }[] }) => {
		const added = context.messages.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : [])).filter((entry) => entry.name === "lister_list");
		offered.push(added.at(-1)?.description ?? "none");
		return fauxAssistantMessage(text);
	};
	try {
		const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		faux.setResponses([answer("first") as never, answer("second") as never]);
		await (await root.submit({ type: "input", content: "one" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
		await root.waitForIdle(BACKGROUND_CONTEXT);
		write("2");
		registry.install((await loadToolModules("/work", { dir, fresh: "2" })).extension);
		await (await root.submit({ type: "input", content: "two" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
		await root.waitForIdle(BACKGROUND_CONTEXT);
		assert.deepEqual(offered, ["commands of engine 1", "commands of engine 2"]);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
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
test("the shipped agent-instruments module loads beside a stand-in ask-jev: eight linear_ tools, two youtube_ tools, video_watch, ryan_commands and two market reads, the four Linear reads and ryan_commands read-only", async (t) => {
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
	assert.deepEqual(linear, ["linear_get_issue", "linear_list_issues", "linear_search_issues", "linear_list_comments", "linear_create_issue", "linear_comment", "linear_set_state", "linear_update_issue", "youtube_resolve", "youtube_transcript", "video_watch", "ryan_commands", "coinglass_read", "coinbase_read", "x_read"]);
	assert.deepEqual(loaded.readOnly, ["linear_get_issue", "linear_list_issues", "linear_search_issues", "linear_list_comments", "ryan_commands", "ask_jev"]);
});

test("the program loads the tool modules the features manifest names, each from its own Ship Warden folder", () => {
	assert.deepEqual(TOOL_FEATURES.map((feature) => [feature.id, feature.folder]), [["agent-instruments", join(homedir(), "core-root/src/tools/agent-instruments")], ["ask-jev", join(homedir(), "core-root/src/tools/ask-jev")], ["image-notes", join(homedir(), "core-root/src/tools/image-notes")], ["conversation-index", join(homedir(), "core-root/src/tools/conversation-index")]]);
});

test("hooks from shipped components: only modules that offer them get a hook; the run-end task is defined in every form of the extension; a run's entries become plain steps", async () => {
	const dir = pinned();
	writeModule(join(dir, "plain"), [tool("plain_read", { readOnly: true })]);
	writeModule(join(dir, "seer"), [tool("seer_read", { readOnly: true })], `${moduleSource([tool("seer_read", { readOnly: true })])}export async function piAfterTool() { return undefined; }\nexport async function piAfterRun() {}\n`);
	const loaded = await loadToolModules("/work", { dir });
	assert.deepEqual(loaded.hooks, { beforeRequest: [], afterTool: ["seer"], afterRun: ["seer"] });
	assert.equal(loaded.extension.hooks?.length, 2, "one afterTool hook and one afterRun hook for all modules");
	const none = await loadToolModules("/work", { dir: join(pinned(), "not-there") });
	for (const form of [loaded.extension, loaded.empty, none.extension]) assert.ok((form.tasks ?? []).some((task) => task.definition.name === AFTER_RUN_TASK), "a store holding the task finds its definition");
	const withoutHooks = pinned();
	writeModule(join(withoutHooks, "plain"), [tool("plain_read", { readOnly: true })]);
	assert.equal((await loadToolModules("/work", { dir: withoutHooks })).extension.hooks?.length ?? 0, 0, "no module with hooks, no hook");
	// A component may offer only a hook (conversation-index's run-end feed): it loads with no tools and its hook is installed.
	const hookOnly = pinned();
	writeModule(join(hookOnly, "plain"), [tool("plain_read", { readOnly: true })]);
	mkdirSync(join(hookOnly, "feeder"), { recursive: true });
	writeFileSync(join(hookOnly, "feeder", "pi-tools.mjs"), "export async function piAfterRun() {}\n");
	const fed = await loadToolModules("/work", { dir: hookOnly });
	assert.deepEqual(fed.missing, []);
	assert.deepEqual(fed.loaded, [{ module: "feeder", tools: [] }, { module: "plain", tools: ["plain_read"] }]);
	assert.deepEqual(fed.hooks, { beforeRequest: [], afterTool: [], afterRun: ["feeder"] });
	assert.deepEqual((fed.extension.tools ?? []).map((entry) => entry.name), ["plain_read"]);
	const at = Date.UTC(2026, 10, 30, 2, 0, 0);
	const steps = runSteps([
		{ id: 3, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", model: "claude-opus-5-5", timestamp: at, content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "Looking." }, { type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "a.png" } }] }] },
		{ id: 4, conversationId: 1, kind: "pi.toolResult", model: [{ role: "toolResult", toolCallId: "toolu_1", toolName: "read", timestamp: at, content: [{ type: "text", text: "Read image file" }, { type: "image", data: "AAAA", mimeType: "image/png" }, { type: "text", text: "[image-notes] row" }] }] },
	] as never);
	assert.deepEqual(steps, [
		{ kind: "text", text: "Looking.", at: "2026-11-30T02:00:00.000Z", who: "claude-opus-5-5 (Pi Durable)" },
		{ kind: "call", id: "toolu_1", name: "read", input: { path: "a.png" }, at: "2026-11-30T02:00:00.000Z", who: "claude-opus-5-5 (Pi Durable)" },
		{ kind: "result", id: "toolu_1", text: "Read image file\n[image-notes] row" },
	]);
});
