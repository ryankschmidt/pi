#!/usr/bin/env node
// Command line of the Pi Durable agent program.
//   node main.mjs --store <dir> --agent <id> --cwd <dir> [--model provider/model] [--runtime-mode <mode>]
//                 [--carry-from <stock Pi session file>]
//   node main.mjs --check-components [--cwd <dir>]
//   node main.mjs --read-store <store> [--conversation <id>] [--after <id>] [--last-entry <id>] [--out <file>]
//   node main.mjs --read-work <store> --conversation <id>
//   node main.mjs --read-owed <folder of stores, or one store> [--thread <start of its name>] [--all-conversations] [--text]
// main.mjs is the built program Ship Warden ships (build.ts); src/main.ts runs the same program from source.
// Models, logins, settings and skills come from pi's agent folder (PI_CODING_AGENT_DIR, default ~/.pi/agent).
// ThroughLine sends the list of its tools in `configure` (stored with the session) and its orchestration instructions
// (T3_CODE_ORCHESTRATION_INSTRUCTIONS) in the environment. Tool calls go back to ThroughLine over stdin and stdout;
// no MCP endpoint or credential is passed to the agent.

// First: in a built program it points the coding agent at its package files before that package loads (built-env.ts).
import "./built-env.ts";
import { restoreAstraUpdates } from "./astra-updates.ts";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { createReadBudgetExtension } from "./read-budget.ts";
import { createPhotonImages } from "@earendil-works/pi-durable/images";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { claudeCodeFacts, withPinnedClaudeCodeVersion } from "./claude-code-version.ts";
import { claudeStandardPromptAtStart } from "./claude-standard-prompt.ts";
import { SEARCH_HISTORY_TOOL } from "./history.ts";
import { createHistoryExtension } from "./history-tool.ts";
import { checkSkills } from "./skill-request.ts";
import { checkComponents, loadedAtStart } from "./component-check.ts";
import { configureHttp } from "./http.ts";
import { loadImageTools, NO_IMAGE_TOOLS, READ_ONLY_IMAGE_TOOLS } from "./image-tools.ts";
import { loadLiveLedger } from "./live-ledger.ts";
import { createWorkCheckExtension, WORK_TOOL_NAMES } from "./work.ts";
import { EXIT, runProgram } from "./program.ts";
import {
	AgentResources,
	compactionSettings,
	createAgentRegistry,
	ExecutionEnvs,
	harnessSettings,
	ignoredCompactionKeys,
	initialModel,
	ModelRuntime,
	SettingsManager,
} from "./setup.ts";
import { checkCodeMode, createCodeSandbox } from "./codemode-sandbox.ts";
import { BUILD, SHIPPED_SHOW_ME_SKILL } from "./shipped.ts";
import { owedReadCommand } from "./owed-read.ts";
import { storeReadCommand } from "./store-read.ts";
import { workReadCommand } from "./workspace-read.ts";
import { ConversationThreadMap } from "./threads.ts";
import { EXTENSION_NAME as TOOL_MODULES, loadToolModules, NO_TOOL_MODULES, watchToolModules, type LoadedToolModules } from "./tool-modules.ts";
import { ExecutionConfinement } from "./execution-confinement.ts";
import {
	Approvals,
	createApprovalsExtension,
	createOrchestrationExtension,
	createThroughLineToolsExtension,
	type RuntimeMode,
	ToolLink,
} from "./throughline-extensions.ts";

const parsed = (() => {
	try {
		return parseArgs({
			options: {
				store: { type: "string" },
				agent: { type: "string" },
				cwd: { type: "string" },
				model: { type: "string" },
				"runtime-mode": { type: "string" },
				"carry-from": { type: "string" },
				"check-components": { type: "boolean" },
				"check-skills": { type: "boolean" },
				"read-store": { type: "string" },
				"read-work": { type: "string" },
				conversation: { type: "string" },
				after: { type: "string" },
				"last-entry": { type: "string" },
				out: { type: "string" },
				"read-owed": { type: "string" },
				thread: { type: "string" },
				"all-conversations": { type: "boolean" },
				text: { type: "boolean" },
			},
		});
	} catch (error) {
		if (process.argv.some((arg) => arg === "--read-work" || arg.startsWith("--read-work="))) return undefined;
		throw error;
	}
})();
if (parsed === undefined) {
	await new Promise<void>((done) => process.stdout.write(`${JSON.stringify({ code: "BAD_INPUT", message: "invalid work snapshot arguments" })}\n`, () => done()));
	process.exit(2);
}
const { values } = parsed;
if (values["read-work"] !== undefined) process.exit(await workReadCommand(values["read-work"], values.conversation));
// `--read-store <store>`: one read of a store's conversation to a file or stdout, then exit (store-read.ts). It opens
// the store read-only, starts no agent and no other process.
if (values["read-store"] !== undefined) process.exit(await storeReadCommand({ ...values, "read-store": values["read-store"] }));
// `--read-owed <folder>`: what each thread owes now, read from every store in the folder the same way, then exit
// (owed-read.ts). One process for all of them; it starts no agent and no other process.
if (values["read-owed"] !== undefined) process.exit(await owedReadCommand({ ...values, "read-owed": values["read-owed"] }));
// `--check-components`: whether each shipped component this program loads at start would load (component-check.ts),
// and whether Code Mode runs a script, as one JSON line; exit 0 when all would, 1 when one would not. It starts no agent. `claude_code` is the Claude Code
// version a Claude subscription request of this program announces, found by sending one request through the same
// models and wiring the program hands the harness (below), caught before it leaves the machine; the build record takes
// it from here (build.ts), and `ryan model check` reads it there.
if (values["check-skills"]) {
	const folder = resolve(values.cwd ?? process.cwd());
	const { skills, decisions } = new AgentResources(SettingsManager.create(folder), folder).folder();
	const result = checkSkills(skills, decisions ?? []);
	await new Promise<void>(done => process.stdout.write(`${JSON.stringify({ commit: BUILD?.commit, folder, ...result })}\n`, () => done()));
	process.exit(result.ok ? 0 : 1);
}
if (values["check-components"]) {
	const result = await checkComponents(resolve(values.cwd ?? process.cwd()));
	// One Code Mode script in this program's own sandbox: a build that cannot run one is refused here (codemode-sandbox.ts).
	const codeMode = await checkCodeMode(BUILD);
	const claudeCode = await claudeCodeFacts(await ModelRuntime.create()).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
	process.stdout.write(`${JSON.stringify({ build: BUILD === undefined ? null : { commit: BUILD.commit, durable_version: BUILD.durableVersion }, ...result, ok: result.ok && codeMode.ok, code_mode: codeMode, claude_code: claudeCode })}\n`);
	process.exit(result.ok && codeMode.ok && !("error" in claudeCode) ? 0 : 1);
}
if (!values.store || !values.agent?.trim()) {
	process.stderr.write(
		"usage: main.ts --store <dir> --agent <id> --cwd <dir> [--model provider/model] [--runtime-mode <mode>]\n",
	);
	process.exit(2);
}
const log = (line: string) => process.stderr.write(`${line}\n`);
const cwd = resolve(values.cwd ?? process.cwd());
const storeDir = resolve(values.store);
const confinement = ExecutionConfinement.load(cwd, storeDir);
if (confinement && process.platform !== "darwin") throw new Error("CONFINEMENT_REFUSED: this execution profile requires macOS; no host fallback is allowed");
if (confinement && values["carry-from"]) throw new Error("CONFINEMENT_REFUSED: a confined worker starts fresh; carrying prior session material is not allowed");
if (confinement) log(`execution confinement: ${confinement.profileHash}; ${confinement.profile.purpose}`);
const settings = SettingsManager.create(confinement?.profile.resourcesDir ?? cwd);
configureHttp(settings);
// Read once before anything is served, so an invalid compaction value stops the program here with pi's own error,
// never inside a run's prepare step, where Durable reads it again.
try {
	compactionSettings(settings);
} catch (error) {
	log(error instanceof Error ? error.message : String(error));
	process.exit(EXIT.failed);
}
const models = await ModelRuntime.create();
const resolveChatModel = models.getModel.bind(models);
models.getModel = (provider, id) => restoreAstraUpdates(resolveChatModel(provider, id));
// Before anything is served: a prompt that cannot be had stops the program here, never a Claude turn later.
const standard = await claudeStandardPromptAtStart((provider, modelId) => models.getModel(provider, modelId)?.api);
if (!standard.ok) {
	log(standard.refusal);
	process.exit(EXIT.promptUnavailable);
}
log(`claude standard prompt: claude ${standard.claude_version} sha ${standard.sha256.slice(0, 12)}`);
const claudeStandard = standard.extension;
// Claude requests announce the pinned Claude Code, the one the standard prompt came from, not Pi's built-in version.
// `--check-components` checks this same call (claudeCodeFacts' default wiring), so the build record says what it does.
const announced = withPinnedClaudeCodeVersion(models, standard.claude_version);
log(announced.log);
const envs = confinement ?? new ExecutionEnvs(cwd);
const initial = initialModel(settings, models, values.model);
const approvals = new Approvals();
if (values["runtime-mode"]) approvals.mode = values["runtime-mode"] as RuntimeMode;
const toolLink = new ToolLink();
// Installed empty under its name; the program installs the stored list before it resumes, and each changed list.
const tools = createThroughLineToolsExtension([], toolLink);
// Live Ledger (live-ledger.ts): the text of every compaction (the agent's note, Ryan's last message, the reading with
// his re-entry template, the documents to read again), the record of each one, and the note and "what jumps out" asks
// around one. Absent, switched off or unusable, the agent runs as it does without it and says why.
// PI_LIVE_LEDGER_SETTINGS names another settings file than the one in pi's agent folder, which every running agent
// reads again whenever it changes: a proof on a throwaway store uses it so that it changes no other agent's settings.
// The thread map is declared below; Live Ledger asks it only at a compaction, long after it is loaded.
const liveLedger = await loadLiveLedger({ storeDir, cwd, log, threadOf: (conversationId) => threads.of(conversationId), ...(process.env.PI_LIVE_LEDGER_SETTINGS ? { settingsFile: process.env.PI_LIVE_LEDGER_SETTINGS } : {}) });
if (liveLedger.boundary !== undefined) {
	// Its boundary settings take the place of pi's compaction keys (setup.ts, `boundaryCompaction`); say which set keys that leaves unread.
	const ignored = ignoredCompactionKeys(settings);
	if (ignored.length > 0) log(`live ledger sets where the context is compacted; these pi settings are set and not read: ${ignored.join(", ")}`);
}
// Native work and ledger tools change only the conversation's own state; like read, they need no external-effect approval.
const readOnlyTools = [...READ_ONLY_IMAGE_TOOLS, SEARCH_HISTORY_TOOL, ...liveLedger.readOnlyTools, ...WORK_TOOL_NAMES, "file_query", "codemode"]; // Nested calls still pass their own approval hook.
approvals.readOnly = new Set(readOnlyTools);
// The first SIGTERM or SIGINT closes the program as closing stdin does; a second one ends it outright.
const stop = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => stop.abort());
// SIGUSR2: a ship put a new build in place; close between turns (program.ts, closeBetweenTurns). A program built before
// this line has no handler, so Node ends it on the signal and ThroughLine starts it again, once, on the new build.
const newBuild = new AbortController();
process.once("SIGUSR2", () => newBuild.abort());
const resources = confinement?.resources(settings) ?? new AgentResources(settings, cwd);
if (!existsSync(SHIPPED_SHOW_ME_SKILL)) {
	log(`skill commands: no shipped show-me at ${SHIPPED_SHOW_ME_SKILL}; /show-me is listed as a command only if pi's skills list it`);
}
// Pi Durable's own image processor, for the images `read` returns and the images a user attaches (attachments.ts).
// pi's `images.autoResize` (default true) turns it off, as it does in stock Pi; without it images are stored as sent
// and `read` refuses one over the model's limits. A processor that cannot be made never stops the agent.
let imageProcessor: ImageProcessor | undefined;
if (settings.getImageAutoResize()) {
	try {
		// A built program carries Photon's WebAssembly in itself and prepares images on its own thread, the route Pi Durable
		// gives a single-file build (images/node.ts); from source, Durable's worker reads the installed package.
		imageProcessor = BUILD === undefined ? await createNodePhotonImages() : createPhotonImages(Buffer.from(BUILD.photonWasm, "base64"));
	} catch (error) {
		log(`image preparation unavailable: ${error instanceof Error ? error.message : String(error)}`);
	}
}
// Code Mode describes registered tools too: an unadmitted host tool must not enter this registry at all.
const images = confinement
	? { extension: NO_IMAGE_TOOLS, empty: NO_IMAGE_TOOLS, missing: "execution confinement: host image tools are not admitted" }
	: await loadImageTools(cwd);
if (images.missing !== undefined) log(images.missing);
// Set when the read socket cannot be created (program.ts); the prompt then tells the thread.
let readsUnavailable: string | undefined;
// Which other thread each conversation belongs to (threads.ts): the program loads it from the store; the prompt, bash
// and search_history read it.
const threads = new ConversationThreadMap();
const threadOf = (conversationId: number) => threads.of(conversationId);
const codeSandbox = createCodeSandbox(BUILD);
const registryWith = (imageExtension: typeof images.extension) =>
	createAgentRegistry(resources, storeDir, values.agent!, {
		readsUnavailable: () => readsUnavailable,
		threadOf,
		...(imageProcessor === undefined ? {} : { images: imageProcessor }),
		// Claude Code's standard prompt renders before every other section.
		first: [claudeStandard, ...(confinement ? [confinement.extension()] : [])],
		after: [
			...(confinement ? [] : [createToolSearchExtension()]),
			createCodemodeExtension({ sandbox: codeSandbox, models: false }),
			createReadBudgetExtension(storeDir, imageProcessor === undefined ? {} : { images: imageProcessor }),
			createHistoryExtension(threadOf),
			imageExtension,
			// The shipped tool modules' place; their tools are installed under this name once the registry's own are known.
			NO_TOOL_MODULES,
			tools.extension,
			createOrchestrationExtension(process.env),
			liveLedger.extension,
			// After Live Ledger: Durable takes the first `onYield` result, and keep-working must keep its turn.
			createWorkCheckExtension(log),
			createApprovalsExtension(approvals),
		],
	});
let registry: ReturnType<typeof registryWith>;
try {
	registry = registryWith(images.extension);
} catch (error) {
	// The image add-on clashed with another extension (a tool name ThroughLine also sends, say): start without it.
	if (images.missing !== undefined) throw error;
	log(`image tools unavailable: ${error instanceof Error ? error.message : String(error)}`);
	registry = registryWith(images.empty);
}
// Tools shipped components offer (tool-modules.ts), loaded once this program's own tool names are known: a component
// that takes one of them is left out and named. Their read-only tools pass approvals like read.
// Component hooks can do host-side file I/O too. A confined worker receives no unscoped component tools or hooks.
const toolModules: LoadedToolModules = confinement
	? { extension: NO_TOOL_MODULES, empty: NO_TOOL_MODULES, readOnly: [], loaded: [], unavailable: [], hooks: { beforeRequest: [], afterTool: [], afterRun: [] }, watched: [], missing: ["execution confinement: unscoped component tools and hooks are not admitted"] }
	: await loadToolModules(cwd, { taken: new Set(registry.snapshot().tools().map(({ tool }) => tool.name)), storeDir, log });
for (const line of toolModules.missing) log(line);
// A component shipped again, or a path one names changed (the ryan launcher, which every engine install rewrites): load
// the modules again and install them in the old extension's place. Durable keeps tools by name, so every conversation
// gets the new tools, and the current ryan command list, from its next request, without a restart.
const reloadToolModules = (watched: readonly string[]) =>
	watchToolModules(watched, (changed) => {
		const taken = new Set(registry.snapshot().tools().filter(({ extension }) => extension.name !== TOOL_MODULES).map(({ tool }) => tool.name));
		void loadToolModules(cwd, { taken, storeDir, log, fresh: new Date().toISOString() }).then(
			(next) => {
				registry.install(next.extension);
				approvals.readOnly = new Set([...readOnlyTools, ...next.readOnly]);
				for (const line of next.missing) log(line);
				log(`tool modules reloaded (beforeRequest: ${next.hooks.beforeRequest.join(", ") || "none"}) after ${changed.join(", ")} changed: ${next.loaded.map((entry) => `${entry.module} (${entry.tools.length} tools)`).join("; ") || "none"}`);
				reloadToolModules(next.watched);
			},
			(error: unknown) => {
				log(`tool modules: the reload after ${changed.join(", ")} changed failed (${error instanceof Error ? error.message : String(error)}); the tools loaded before stay`);
				reloadToolModules(watched);
			},
		);
	});
if (!confinement) reloadToolModules(toolModules.watched);
if (toolModules.loaded.length > 0) {
	registry.install(toolModules.extension);
	approvals.readOnly = new Set([...readOnlyTools, ...toolModules.readOnly]);
	log(`tool modules: ${toolModules.loaded.map((entry) => `${entry.module} (${entry.tools.join(", ")})`).join("; ")}`);
	if (toolModules.hooks.beforeRequest.length + toolModules.hooks.afterTool.length + toolModules.hooks.afterRun.length > 0) log(`tool module hooks: afterTool ${toolModules.hooks.afterTool.join(", ") || "none"}; afterRun ${toolModules.hooks.afterRun.join(", ") || "none"}; beforeRequest ${toolModules.hooks.beforeRequest.join(", ") || "none"}`);
}
// What this program loaded, as it loaded it: the read socket's status reports it (Interface-Owner-Status.md).
const loaded = loadedAtStart({
	images: images.missing,
	showMe: existsSync(SHIPPED_SHOW_ME_SKILL),
	liveLedger: liveLedger.missing,
	toolModules: toolModules.loaded,
	unavailableTools: toolModules.unavailable,
});
const code = await runProgram({
	loaded,
	storeDir,
	agentId: values.agent,
	initialAgent: {
		cwd,
		...(confinement ? { modelTools: registry.snapshot().tools().map(({ tool }) => tool).filter((tool) => confinement.permitsTool(tool.name)) } : {}),
		...(initial.model === undefined ? {} : { model: initial.model }),
		...(initial.thinkingLevel === undefined ? {} : { thinkingLevel: initial.thinkingLevel }),
	},
	harness: {
		models: announced.models,
		registry,
		settings: harnessSettings(settings, liveLedger.boundary === undefined ? undefined : (boundary => () => ({ ...boundary(), models: () => announced.models.getModels() }))(liveLedger.boundary)),
		env: envs.env,
	},
	approvals,
	threads,
	tools: {
		link: toolLink,
		install: (descriptors) => {
			const installed = createThroughLineToolsExtension(confinement ? [] : descriptors, toolLink);
			registry.install(installed.extension);
			// Which ThroughLine tools are read-only is each conversation's own (throughline-extensions.ts, `ConversationReadOnlyTools`).
		},
	},
	stop: stop.signal,
	closeBetweenTurns: newBuild.signal,
	...(imageProcessor === undefined ? {} : { images: imageProcessor }),
	...(values["carry-from"] ? { carryFrom: resolve(values["carry-from"]) } : {}),
	reap: true,
	...(liveLedger.syncFile === undefined ? {} : { syncThreadFile: liveLedger.syncFile }),
	...(liveLedger.begin === undefined ? {} : { beginLedger: liveLedger.begin }),
	...(liveLedger.carryToFork === undefined ? {} : { carryLedgerToFork: liveLedger.carryToFork }),
	onReadsUnavailable: (reason) => {
		readsUnavailable = reason;
	},
	input: process.stdin,
	output: process.stdout,
	log,
});
await codeSandbox.close();
await envs.cleanup(BACKGROUND_CONTEXT);
process.exit(code);
