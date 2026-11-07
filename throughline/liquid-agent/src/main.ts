#!/usr/bin/env node
// Liquid surface agent program: Pi Durable's Harness on SQLite, served over the durable-agent program's JSON-lines
// protocol (runProgram), with the client's UI tools as direct (not deferred) Durable tools and a scripted model.
// The scripted model stands in for a real provider while the tower model broker is off; the store, entries, tool
// calls, forks and resume are Pi Durable's own. The real-model path is the stock throughline/durable-agent program.
//   node src/main.ts --store <dir> --agent <id> --cwd <dir> --tools <file> --planner <module exporting planPatch>
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { runProgram } from "../../durable-agent/src/program.ts";
import { type ToolDescriptor, ToolLink } from "../../durable-agent/src/throughline-extensions.ts";

type Planner = (text: string, spec: unknown) => { ops: unknown[]; summary: string };

const PROVIDER = "liquid-scripted";
const MODEL_ID = "patch-planner";
const TOOL_PREFIX = "throughline__";

const { values } = parseArgs({
	options: {
		store: { type: "string" },
		agent: { type: "string" },
		cwd: { type: "string" },
		tools: { type: "string" },
		planner: { type: "string" },
	},
});
if (!values.store || !values.agent || !values.planner) {
	process.stderr.write("usage: main.ts --store <dir> --agent <id> --cwd <dir> --tools <file> --planner <module>\n");
	process.exit(2);
}
// The planner is the client's module, named on the command line, so this program carries no UI vocabulary.
const plannerModule = (await import(pathToFileURL(resolve(values.planner)).href)) as { planPatch: Planner };
const descriptors: ToolDescriptor[] = values.tools ? JSON.parse(readFileSync(resolve(values.tools), "utf8")) : [];
const link = new ToolLink();
const instructions = process.env.T3_CODE_ORCHESTRATION_INSTRUCTIONS?.trim();
const uiTools = defineExtension({
	name: "liquid-ui-tools",
	sections: [section("liquid_ui", () => (instructions && instructions.length > 0 ? instructions : undefined))],
	tools: descriptors.map((descriptor) =>
		defineTool({
			name: `${TOOL_PREFIX}${descriptor.name}`,
			description: descriptor.description ?? descriptor.name,
			parameters: { ...(descriptor.inputSchema ?? {}), type: "object", properties: descriptor.inputSchema?.properties ?? {} },
			execute: async (args: unknown) => {
				const result = await link.call(descriptor.name, args);
				if (result.isError === true) throw new Error(result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"));
				return { output: result.content, details: { tool: descriptor.name } };
			},
		} as never),
	),
});

const textOf = (message: Message): string =>
	typeof message.content === "string"
		? message.content
		: message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

/** One scripted model step: plan a patch_ui call for a new request, then report the tool's result in one sentence. */
function step(messages: Message[]): AssistantMessage {
	let last = -1;
	messages.forEach((m, i) => {
		if (m.role === "user") last = i;
	});
	const user = last >= 0 ? textOf(messages[last] as Message) : "";
	const results = messages.slice(last + 1).filter((m) => m.role === "toolResult");
	if (results.length > 0) {
		const text = textOf(results[results.length - 1] as Message);
		const planned = messages.slice(last + 1).find((m) => m.role === "assistant");
		const version = text.match(/"version":(\d+)/)?.[1];
		const said = planned ? textOf(planned).replace(/^patch_ui: /, "") : "change";
		return fauxAssistantMessage(fauxText(version ? `Done — ${said} (UI spec v${version}).` : `The patch was refused: ${text.slice(0, 200)}`));
	}
	const match = user.match(/<ui_spec>([\s\S]*)<\/ui_spec>/);
	const request = user.replace(/<ui_spec>[\s\S]*<\/ui_spec>/, "").trim();
	// A hand edit from the settings window carries its exact ops; they go through patch_ui so the store records them.
	const hand = request.match(/<hand_patch>([\s\S]*)<\/hand_patch>/);
	const plan = hand?.[1]
		? { ops: JSON.parse(hand[1]) as unknown[], summary: "Settings window change." }
		: plannerModule.planPatch(request, match?.[1] ? JSON.parse(match[1]) : {});
	if (plan.ops.length === 0) return fauxAssistantMessage(fauxText(plan.summary));
	return fauxAssistantMessage([fauxText(plan.summary), fauxToolCall(`${TOOL_PREFIX}patch_ui`, { request, ops: plan.ops } as never)], {
		stopReason: "toolUse",
	});
}

const models = createModels();
const faux = fauxProvider({
	provider: PROVIDER,
	models: [{ id: MODEL_ID, name: "Scripted patch planner", contextWindow: 200_000, maxTokens: 8_000 }],
	tokensPerSecond: 1_000_000,
});
const reply = (context: { messages: Message[] }): AssistantMessage => {
	faux.appendResponses([reply as never]);
	return step(context.messages);
};
faux.setResponses([reply as never]);
models.setProvider(faux.provider);

const registry = createRegistry();
registry.install(uiTools);
const code = await runProgram({
	storeDir: resolve(values.store),
	agentId: values.agent,
	initialAgent: { cwd: resolve(values.cwd ?? process.cwd()), model: { provider: PROVIDER, modelId: MODEL_ID }, thinkingLevel: "off" } as never,
	harness: {
		models,
		registry,
		settings: {
			extensions: [uiTools],
			compaction: { enabled: false },
			retry: { enabled: false },
			progress: { partialIntervalMs: 50, outputIntervalMs: 50 },
		},
	} as never,
	tools: link,
	input: process.stdin,
	output: process.stdout,
	log: (line) => process.stderr.write(`${line}\n`),
});
process.exit(code);
