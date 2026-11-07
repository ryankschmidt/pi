// The stock Pi agent's JEV tools: ask_jev_file, ask_jev_files and ask_jev, registered through Pi's extension API.
// Load it as a Pi extension (package.json "pi.extensions", or a path in the extensions setting). All logic lives in
// tools.ts; this file only adapts it to registerTool. The tower broker answers; no credential is read or sent.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fetchPost, type Host, runJevTool, TOOL_SPECS } from "./tools.ts";

/** Dan's level-10 nudge (extensions/ask-jev.ts), without the command clause: added to the prompt guidelines while ask_jev is active. */
export const NUDGE =
	"You have ask_jev. When you need a classification, a risk score, or a yes or no with a confidence, prefer it over reasoning it out yourself. Give it paths instead of pasting content. It answers in about 300 ms and costs almost nothing.";

export function registerJevTools(pi: Pick<ExtensionAPI, "registerTool">, post: Host["post"] = fetchPost): void {
	for (const spec of TOOL_SPECS) {
		pi.registerTool({
			name: spec.name,
			label: spec.label,
			description: spec.description,
			promptSnippet: `${spec.name}: ${spec.label.toLowerCase()} with typed questions; returns answers, never the content.`,
			...(spec.name === "ask_jev" ? { promptGuidelines: [NUDGE] } : {}),
			parameters: spec.inputSchema as never,
			executionMode: "parallel",
			execute: async (_toolCallId: string, params: unknown, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: { cwd: string }) => {
				const output = await runJevTool(spec.name, params, { post, cwd: ctx.cwd });
				return { content: [{ type: "text", text: JSON.stringify(output) }], details: output, isError: output.ok !== true };
			},
		} as never);
	}
}

export default function jevTools(pi: ExtensionAPI): void {
	registerJevTools(pi);
}
