// The Pi Durable agent program's JEV tools: the same three tools as Durable tools, installed by
// throughline/durable-agent/src/main.ts. A JEV call reads files and asks the broker; it changes nothing, so a
// replayed call after a restart is safe.

import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import { fetchPost, type Host, runJevTool, TOOL_SPECS } from "./tools.ts";

export const JEV_TOOLS_EXTENSION = "throughline-jev-tools";
/** The tool names, for callers that treat them as read-only (they read files and ask the broker; nothing changes). */
export const JEV_TOOL_NAMES: readonly string[] = TOOL_SPECS.map((spec) => spec.name);

export function createJevToolsExtension(cwd: string, post: Host["post"] = fetchPost): Extension {
	const tools = TOOL_SPECS.map((spec) =>
		defineTool({
			name: spec.name,
			description: spec.description,
			parameters: spec.inputSchema as never,
			replay: "safe",
			execute: async (args: unknown) => {
				const output = await runJevTool(spec.name, args, { post, cwd });
				if (output.ok !== true && !Array.isArray(output.files)) throw new Error(JSON.stringify(output));
				return { output: [{ type: "text", text: JSON.stringify(output) }], details: { tool: spec.name } };
			},
		} as never),
	);
	return defineExtension({ name: JEV_TOOLS_EXTENSION, tools });
}
