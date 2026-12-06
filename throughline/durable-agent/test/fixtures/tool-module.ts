// Stand-ins for a shipped component's pi-tools.mjs (src/tool-modules.ts states the contract), written to a folder a
// test names. `moduleSource` answers every call with what it was called with; `probeSource` leaves a witness line per
// run in the working folder and waits while a `hold` file is there, so a test can end the program mid-call.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type StubTool = { name: string; description: string; parameters: object; readOnly: boolean; deferred?: boolean };

/** A pi-tools.mjs declaring `tools`: `text: "fail"` is the module's own error, `text: "garbage"` a result with no text. */
export function moduleSource(tools: readonly StubTool[]): string {
	return [
		`export const piTools = ${JSON.stringify(tools)};`,
		"export async function runPiTool(name, args, ctx) {",
		'\tif (args.text === "fail") return { text: "refused by the module", isError: true };',
		'\tif (args.text === "garbage") return {};',
		'\treturn { text: JSON.stringify({ name, args, cwd: ctx.cwd, callId: ctx.callId, signal: "signal" in ctx, ctx: Object.keys(ctx).sort(), ...(ctx.store === undefined ? {} : { store: ctx.store, conversation: ctx.conversation }) }) };',
		"}",
		"",
	].join("\n");
}

export function writeModule(dir: string, tools: readonly StubTool[], source = moduleSource(tools)): string {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "pi-tools.mjs"), source);
	return dir;
}

const PROBE_SCHEMA = { type: "object", properties: {} };
/** The probe module's tools: one read-only, one that writes. */
export const PROBE_TOOLS: readonly StubTool[] = [
	{ name: "probe_read", description: "Reads the probe.", parameters: PROBE_SCHEMA, readOnly: true },
	{ name: "probe_write", description: "Writes the probe.", parameters: PROBE_SCHEMA, readOnly: false },
];

/**
 * Each run appends "<tool> <call id>" to witness.txt in the working folder, then waits for as long as a file named
 * `hold` is there (it never returns while held; the test ends the program), and answers "<tool> finished".
 */
export function probeSource(): string {
	return [
		'import { appendFileSync, existsSync } from "node:fs";',
		'import { join } from "node:path";',
		`export const piTools = ${JSON.stringify(PROBE_TOOLS)};`,
		"export async function runPiTool(name, args, ctx) {",
		'\tappendFileSync(join(ctx.cwd, "witness.txt"), `${name} ${ctx.callId}\\n`);',
		'\twhile (existsSync(join(ctx.cwd, "hold"))) await new Promise((resolve) => setTimeout(resolve, 25));',
		"\treturn { text: `${name} finished` };",
		"}",
		"",
	].join("\n");
}

/**
 * A module offering the two hook exports (tool-modules.ts, "Hooks from shipped components"). piAfterTool adds one line to
 * every `read` result, naming what it was given. piAfterRun writes what it was given to run-attempts.txt in the run's
 * working folder, waits for as long as a file named `hold-run` is there, then writes the same line to runs-recorded.txt.
 */
export function hooksProbeSource(): string {
	return [
		'import { appendFileSync, existsSync } from "node:fs";',
		'import { join } from "node:path";',
		`export const piTools = ${JSON.stringify([{ name: "probe_hooks", description: "The hooks probe.", parameters: PROBE_SCHEMA, readOnly: true }])};`,
		'export async function runPiTool() { return { text: "probe" }; }',
		"export async function piAfterTool(call, result, ctx) {",
		'\tif (call.name !== "read") return undefined;',
		"\treturn { append: `HANDED ${call.name} ${call.arguments.path} id=${call.callId} images=${result.images} error=${result.isError} cwd=${ctx.cwd} text=${JSON.stringify(result.text)}` };",
		"}",
		"export async function piAfterRun(run) {",
		'\tconst line = JSON.stringify({ session: run.session, cwd: run.cwd, steps: run.steps.map((s) => (s.kind === "result" ? { kind: s.kind, id: s.id, handed: s.text.includes("HANDED") } : s.kind === "call" ? { kind: s.kind, id: s.id, name: s.name, input: s.input, who: s.who } : { kind: s.kind, text: s.text, who: s.who })) });',
		'\tappendFileSync(join(run.cwd, "run-attempts.txt"), `${line}\\n`);',
		'\twhile (existsSync(join(run.cwd, "hold-run"))) await new Promise((resolve) => setTimeout(resolve, 25));',
		'\tappendFileSync(join(run.cwd, "runs-recorded.txt"), `${line}\\n`);',
		"}",
		"",
	].join("\n");
}
