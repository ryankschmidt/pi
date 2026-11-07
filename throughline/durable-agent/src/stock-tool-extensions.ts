// Stock Pi extensions whose whole surface is tools, installed into every Pi Durable agent as Durable tools.
// Today that is the subscription image extension (generate_image, edit_image, inspect_image). Stock Pi sessions
// discover it in pi's agent folder (<agent dir>/extensions/subscription-images.js); a Durable agent installs the same
// file here, so the image tools are in every Pi session, stock and Durable, from one copy.
//
// ThroughLine's title and commit-message helper runs stock Pi with --no-extensions --no-tools, and ryan-pi routes any
// --mode launch to stock Pi, never to this program, so nothing installed here reaches that helper.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Context } from "@earendil-works/chord";
import { defineExtension, defineTool, type Extension, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { ToolContent } from "./throughline-extensions.ts";

/** A tool as a stock Pi extension hands it to `pi.registerTool`. */
export type StockTool = {
	name: string;
	description: string;
	parameters: object;
	execute(
		toolCallId: string,
		params: unknown,
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		context: { cwd: string },
	): Promise<{ content: ToolContent[]; details?: unknown }>;
};

/** What loading one stock extension found: its tools, or why none are installed. */
export type StockToolsLoad =
	| { status: "loaded"; path: string; tools: StockTool[] }
	| { status: "missing"; path: string }
	| { status: "refused"; path: string; reason: string };

/** Name the image tools install under; stored conversations resolve it after every restart. */
export const IMAGES_EXTENSION_NAME = "throughline-images";
/** File name stock Pi discovers the image extension by. */
export const IMAGES_EXTENSION_FILE = "subscription-images.js";

/** Where stock Pi discovers the image extension: `<PI_CODING_AGENT_DIR or ~/.pi/agent>/extensions/<file>`. */
export function imagesExtensionPath(env: NodeJS.ProcessEnv): string {
	const agentDir = env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	return join(agentDir, "extensions", IMAGES_EXTENSION_FILE);
}

/**
 * Runs a stock extension's default export against a recorder that accepts only `registerTool`. An extension that
 * registers anything else (event hooks, commands, providers) is refused whole: installing only its tools would drop
 * behaviour silently.
 */
export async function loadStockTools(path: string): Promise<StockToolsLoad> {
	if (!existsSync(path)) return { status: "missing", path };
	// The file lives in pi's agent folder, outside this program, and is found at start: discovery is a runtime import.
	const module = (await import(pathToFileURL(path).href)) as { default?: unknown };
	if (typeof module.default !== "function") {
		return { status: "refused", path, reason: "the file has no default export function" };
	}
	const tools: StockTool[] = [];
	const other = new Set<string>();
	const recorder = new Proxy(
		{},
		{
			get: (_target, key) =>
				key === "registerTool"
					? (tool: StockTool) => {
							tools.push(tool);
						}
					: () => {
							other.add(String(key));
						},
		},
	);
	await (module.default as (pi: unknown) => unknown)(recorder);
	if (other.size > 0) {
		return { status: "refused", path, reason: `the extension uses more than registerTool: ${[...other].join(", ")}` };
	}
	return { status: "loaded", path, tools };
}

const READ_ONLY_STOCK_TOOLS = new Set(["inspect_image"]);

/**
 * The loaded tools as one Durable extension, offered directly (not behind tool_search). A missing or refused file
 * still installs the extension under the same name with no tools, so stored names resolve after a restart.
 */
export function createStockToolsExtension(
	name: string,
	load: StockToolsLoad,
	defaultCwd: string,
): { extension: Extension; readOnly: Set<string> } {
	const stock = load.status === "loaded" ? load.tools : [];
	const readOnly = new Set(stock.map((tool) => tool.name).filter((tool) => READ_ONLY_STOCK_TOOLS.has(tool)));
	const tools = stock.map((tool) =>
		defineTool({
			name: tool.name,
			description: tool.description,
			// TypeBox schemas carry symbol keys; the JSON form is the schema the model and the validator need.
			parameters: JSON.parse(JSON.stringify(tool.parameters)) as object,
			execute: async (args: unknown, api: ToolExecutionApi, context: Context) => {
				const result = await tool.execute(api.callId, args, context.abortSignal, undefined, {
					cwd: api.env?.cwd ?? defaultCwd,
				});
				return {
					output: result.content,
					details: JSON.parse(JSON.stringify(result.details ?? { tool: tool.name })),
				};
			},
		} as never),
	);
	return { extension: defineExtension({ name, tools }), readOnly };
}

/** One stderr line saying what the program installed, so a missing image tool is visible at start. */
export function describeStockLoad(name: string, load: StockToolsLoad): string {
	if (load.status === "loaded") {
		return `${name}: installed ${load.tools.map((tool) => tool.name).join(", ")} from ${load.path}`;
	}
	if (load.status === "missing") return `${name}: no tools installed; ${load.path} does not exist`;
	return `${name}: no tools installed; ${load.path} refused: ${load.reason}`;
}
