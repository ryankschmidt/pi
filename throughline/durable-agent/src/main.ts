#!/usr/bin/env node
// Command line of the Pi Durable agent program.
//   node src/main.ts --store <dir> --agent <id> --cwd <dir> [--model provider/model] [--runtime-mode <mode>]
//                    [--tools <file>] [--carry-from <session file> [--carry-kind pi|claude|codex]]
//                    [--carry-from-durable <source store dir> --upto <source entry id>]
// Models, logins, settings and skills come from pi's agent folder (PI_CODING_AGENT_DIR, default ~/.pi/agent).
// ThroughLine passes the list of its tools as a JSON file (--tools) and its orchestration instructions
// (T3_CODE_ORCHESTRATION_INSTRUCTIONS) in the environment. Tool calls go back to ThroughLine over stdin and stdout;
// no MCP endpoint or credential is passed to the agent.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { createClaudeStandardPromptExtension } from "./claude-standard-prompt.ts";
import { type CarryKind, runProgram } from "./program.ts";
import { brokerJev, createReadGuardExtension } from "./read-guard.ts";
import {
	configureHttp,
	createAgentRegistry,
	ExecutionEnvs,
	harnessSettings,
	initialModel,
	ModelRuntime,
	SettingsManager,
} from "./setup.ts";
import {
	createStockToolsExtension,
	describeStockLoad,
	IMAGES_EXTENSION_NAME,
	imagesExtensionPath,
	loadStockTools,
} from "./stock-tool-extensions.ts";
import {
	Approvals,
	createApprovalsExtension,
	createOrchestrationExtension,
	createThroughLineToolsExtension,
	type RuntimeMode,
	type ToolDescriptor,
	ToolLink,
} from "./throughline-extensions.ts";

const { values } = parseArgs({
	options: {
		store: { type: "string" },
		agent: { type: "string" },
		cwd: { type: "string" },
		model: { type: "string" },
		"runtime-mode": { type: "string" },
		tools: { type: "string" },
		"carry-from": { type: "string" },
		"carry-kind": { type: "string" },
		"carry-from-durable": { type: "string" },
		upto: { type: "string" },
	},
});
const CARRY_KINDS: readonly string[] = ["pi", "claude", "codex"];
// A Durable fork needs both its source store and the entry it is taken at; a carry kind needs a file to carry.
if (
	!values.store ||
	!values.agent ||
	(values["carry-from-durable"] === undefined) !== (values.upto === undefined) ||
	(values["carry-kind"] !== undefined && (values["carry-from"] === undefined || !CARRY_KINDS.includes(values["carry-kind"])))
) {
	process.stderr.write(
		"usage: main.ts --store <dir> --agent <id> --cwd <dir> [--model provider/model] [--runtime-mode <mode>] [--tools <file>] [--carry-from <file> [--carry-kind pi|claude|codex]] [--carry-from-durable <dir> --upto <entry id>]\n",
	);
	process.exit(2);
}
const log = (line: string) => process.stderr.write(`${line}\n`);
const cwd = resolve(values.cwd ?? process.cwd());
const settings = SettingsManager.create(cwd);
configureHttp(settings);
const models = await ModelRuntime.create();
const envs = new ExecutionEnvs(cwd);
const initial = await initialModel(settings, models, values.model);
const approvals = new Approvals();
if (values["runtime-mode"]) approvals.mode = values["runtime-mode"] as RuntimeMode;
const toolLink = new ToolLink();
const descriptors: ToolDescriptor[] = values.tools ? JSON.parse(readFileSync(resolve(values.tools), "utf8")) : [];
const tools = createThroughLineToolsExtension(descriptors, toolLink);
// The image extension stock Pi discovers in pi's agent folder, so Durable agents have the same image tools.
const imagesLoad = await loadStockTools(imagesExtensionPath(process.env));
log(describeStockLoad(IMAGES_EXTENSION_NAME, imagesLoad));
const images = createStockToolsExtension(IMAGES_EXTENSION_NAME, imagesLoad, cwd);
const registry = createAgentRegistry(settings, cwd, {
	// Claude Code's standard prompt renders before every other section.
	first: [createClaudeStandardPromptExtension((provider, modelId) => models.getModel(provider, modelId)?.api)],
	after: [
		createToolSearchExtension(),
		tools.extension,
		images.extension,
		// A large unranged read returns an outline plus JEV-picked passages instead of the whole file.
		createReadGuardExtension({ cwd, jev: brokerJev() }),
		createOrchestrationExtension(process.env),
		createApprovalsExtension(approvals, new Set([...tools.readOnly, ...images.readOnly])),
	],
});
const code = await runProgram({
	storeDir: resolve(values.store),
	agentId: values.agent,
	initialAgent: {
		cwd,
		...(initial.model === undefined ? {} : { model: initial.model }),
		...(initial.thinkingLevel === undefined ? {} : { thinkingLevel: initial.thinkingLevel }),
	},
	harness: { models, registry, settings: harnessSettings(settings), env: envs.env },
	approvals,
	tools: toolLink,
	...(values["carry-from"] ? { carryFrom: resolve(values["carry-from"]), carryKind: (values["carry-kind"] ?? "pi") as CarryKind } : {}),
	...(values["carry-from-durable"] && values.upto
		? { carryFromDurable: { storeDir: resolve(values["carry-from-durable"]), upto: Number(values.upto) } }
		: {}),
	reap: true,
	input: process.stdin,
	output: process.stdout,
	log,
});
await envs.cleanup(BACKGROUND_CONTEXT);
process.exit(code);
