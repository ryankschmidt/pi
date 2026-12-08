// T3 Code's instructions for an agent, read for the RPC program (src/rpc.ts). T3 Code hands its Pi binary an add-on file
// (`--extension <path>`, and T3_PI_MCP_EXTENSION_PATH; upstream packages/provider-pi/src/server/mcpInjection.ts) whose
// before_agent_start hook adds two texts to stock Pi's system prompt: its orchestration paragraph and its pull-request
// linking paragraph (upstream mcpExtensionSource.ts). The RPC program does not load that add-on, so until Dec 8, 2026
// neither text reached an agent on Pi Durable in the new T3 Code. This reads the two texts out of the add-on file and
// joins them the way the add-on does; the RPC program hands the result to the agent program in
// T3_CODE_ORCHESTRATION_INSTRUCTIONS, the slot the agent program already fills its system prompt from
// (throughline-extensions.ts createOrchestrationExtension). Tested against upstream's own add-on source
// (test/t3code-instructions.test.ts).

/** A string constant of the add-on, as upstream writes it: `const NAME = "<JSON string>";` on one line. */
function constant(source: string, name: string): string | undefined {
	const match = new RegExp(`^const ${name} = ("(?:[^"\\\\]|\\\\.)*");$`, "m").exec(source);
	if (match === null) return undefined;
	try {
		const value = JSON.parse(match[1]!) as unknown;
		return typeof value === "string" ? value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The text T3 Code's add-on adds to the system prompt, or undefined when the source does not carry its orchestration
 * paragraph. The pull-request paragraph is added after it when present, joined by one blank line as the add-on joins them.
 */
export function t3CodeInstructions(source: string): string | undefined {
	const orchestration = constant(source, "ORCHESTRATION_INSTRUCTIONS");
	if (orchestration === undefined || orchestration.trim().length === 0) return undefined;
	const pullRequests = constant(source, "PULL_REQUEST_LINKING_INSTRUCTIONS");
	return pullRequests === undefined || pullRequests.trim().length === 0 ? orchestration : `${orchestration}\n\n${pullRequests}`;
}
