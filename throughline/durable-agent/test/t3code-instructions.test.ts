// Proof that `t3CodeInstructions` (src/t3code-instructions.ts) reads out of T3 Code's Pi add-on exactly the text that
// add-on adds to stock Pi's system prompt: against upstream's own add-on source and its own two instruction constants,
// read from the T3 Code checkout the new install is built from (T3CODE_CHECKOUT, else ~/throughline/t3code), and against
// the add-on file T3 Code wrote on this Mac (T3CODE_HOME, else ~/throughline/data). Both are skipped, and say so, where
// they are absent, as on the tower.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { t3CodeInstructions } from "../src/t3code-instructions.ts";

const UPSTREAM = process.env.T3CODE_CHECKOUT ?? "/Users/Admin/throughline/t3code";
const addOnFile = join(UPSTREAM, "packages/provider-pi/src/server/mcpExtensionSource.ts");
const upstream = existsSync(addOnFile)
	? {
			addOn: (await import(addOnFile)) as { PI_T3_MCP_EXTENSION_SOURCE: string },
			orchestration: (await import(join(UPSTREAM, "packages/provider-core/src/server/orchestrationInstructions.ts"))) as { T3_CODE_ORCHESTRATION_INSTRUCTIONS: string },
			pullRequests: (await import(join(UPSTREAM, "packages/provider-core/src/server/runtimeInstructions.ts"))) as { PULL_REQUEST_LINKING_INSTRUCTIONS: string },
		}
	: undefined;
const written = join(process.env.T3CODE_HOME ?? "/Users/Admin/throughline/data", "caches/pi-t3-mcp-extension.ts");

test("upstream's own add-on source: the text read out is the text its before_agent_start hook adds", { skip: upstream === undefined ? `no T3 Code checkout at ${UPSTREAM}` : false }, () => {
	const expected = `${upstream!.orchestration.T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim()}\n\n${upstream!.pullRequests.PULL_REQUEST_LINKING_INSTRUCTIONS}`;
	assert.equal(t3CodeInstructions(upstream!.addOn.PI_T3_MCP_EXTENSION_SOURCE), expected);
});

test("the add-on file T3 Code wrote on this Mac carries both paragraphs", { skip: existsSync(written) ? false : `no add-on file at ${written}` }, () => {
	const text = t3CodeInstructions(readFileSync(written, "utf8"));
	assert.ok(text?.startsWith("## T3 Code orchestration"), "the orchestration paragraph comes first");
	assert.ok(text?.includes("<pull_request_linking>"), "the pull-request paragraph follows it");
});

test("a source without the orchestration paragraph gives nothing, and a missing pull-request paragraph is left out", () => {
	assert.equal(t3CodeInstructions(""), undefined);
	assert.equal(t3CodeInstructions('const ORCHESTRATION_INSTRUCTIONS = "";\n'), undefined);
	assert.equal(t3CodeInstructions('const ORCHESTRATION_INSTRUCTIONS = "## A\\n\\n- one \\"quoted\\" line";\n'), '## A\n\n- one "quoted" line');
	assert.equal(t3CodeInstructions('const ORCHESTRATION_INSTRUCTIONS = "## A";\nconst PULL_REQUEST_LINKING_INSTRUCTIONS = "<p>";\n'), "## A\n\n<p>");
	assert.equal(t3CodeInstructions('  const ORCHESTRATION_INSTRUCTIONS = "## A";\n'), undefined, "only a top-level constant counts");
});
