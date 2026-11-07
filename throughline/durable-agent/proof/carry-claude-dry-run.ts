// Dry run of the Claude Code carry over real session files: each file is carried into a throwaway store under
// proof/.carry-claude-stores/ (deleted afterwards), the model context Durable would send is built, every JEV decision is
// recorded with its probability, and the source file's sha256 is checked unchanged. Nothing in ThroughLine or ~/.t3 moves.
//   node proof/carry-claude-dry-run.ts <out.json> <session file>...

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { brokerClassifier, carryClaudeSession, PERSON_QUESTION, PERSON_THRESHOLD } from "../src/carry-claude.ts";
import { type CheckedSourceRecord, checkContext } from "../src/carry-claude-check.ts";

const [out, ...files] = process.argv.slice(2) as [string, ...string[]];
const MAX_BYTES = 30 * 1024 * 1024;
const storesRoot = fileURLToPath(new URL("./.carry-claude-stores/", import.meta.url));
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const classify = brokerClassifier();
const results = [];
for (const file of files) {
	const size = statSync(file).size;
	if (size > MAX_BYTES) {
		results.push({ file, size, skipped: "over 30 MB" });
		continue;
	}
	const before = sha(file);
	const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.trim().length > 0);
	const sourceImages = lines.reduce((n, line) => n + (line.match(/"type":"image"/g)?.length ?? 0), 0);
	const root = join(storesRoot, basename(file, ".jsonl"));
	rmSync(root, { recursive: true, force: true });
	mkdirSync(root, { recursive: true });
	const started = Date.now();
	try {
		const harness = await Harness.open(
			await openNodeSqliteStorage(join(root, "store.sqlite")),
			{ models: createModels(), registry: createRegistry(), env: () => new NodeExecutionEnv({ cwd: root }) },
			BACKGROUND_CONTEXT,
		);
		const conversation = await harness.root(BACKGROUND_CONTEXT, { agent: { cwd: root } });
		const summary = await carryClaudeSession(harness, conversation, file, root, classify, BACKGROUND_CONTEXT);
		const view = await conversation.context(BACKGROUND_CONTEXT);
		const roles: Record<string, number> = {};
		for (const message of view.messages) roles[message.role] = (roles[message.role] ?? 0) + 1;
		const contextImages = view.messages.reduce(
			(n, m) => n + (Array.isArray(m.content) ? m.content.filter((p) => (p as { type: string }).type === "image").length : 0),
			0,
		);
		results.push({
			file,
			size,
			sourceRecords: lines.length,
			carriedEntries: Object.values(summary.carried).reduce((a, b) => a + b, 0),
			entriesByKind: summary.carried,
			runtimeReasons: summary.runtimeReasons,
			sourceImageBlocks: sourceImages,
			carriedImages: summary.images,
			contextImages,
			contextMessages: view.messages.length,
			// User texts JEV scored as likely software-made that stayed in the model context with their visible mark.
			markedInContext: view.messages.filter((m) => m.role === "user" && JSON.stringify(m.content).includes("[carried: JEV p(typed by a person)=")).length,
			contextRoles: roles,
			// Whether the context is a valid model request: tool-call pairing, tool names, image data, compaction.
			contextCheck: checkContext(view.messages, parseable(lines)),
			jevDecisions: summary.decisions,
			jevDecisionCounts: {
				person: summary.decisions.filter((d) => d.verdict === "person" && d.source === "jev").length,
				runtime: summary.decisions.filter((d) => d.verdict === "runtime").length,
				unavailable: summary.decisions.filter((d) => d.source === "jev-unavailable").length,
			},
			sourceSha256: before,
			sourceUnchanged: sha(file) === before,
			ms: Date.now() - started,
		});
		await harness.close(BACKGROUND_CONTEXT);
	} catch (error) {
		results.push({ file, size, error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
rmSync(storesRoot, { recursive: true, force: true });
const report = {
	schema: "throughline.carry-claude.dry-run.v1",
	at: new Date().toISOString(),
	jev: { question: PERSON_QUESTION, threshold: PERSON_THRESHOLD, receiver: "carry-claude.ts decidePersons: person -> pi.user, runtime -> throughline.carried-claude-record" },
	results,
};
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
const ok = results.filter((r) => "sourceUnchanged" in r && r.sourceUnchanged && r.contextCheck.valid).length;
console.log(JSON.stringify({ files: files.length, ok, failed: results.length - ok }));

/** The source lines that parse; the check reads records, and an unparseable line has none to compare. */
function parseable(lines: readonly string[]): CheckedSourceRecord[] {
	return lines.flatMap((line) => {
		try {
			return [JSON.parse(line) as CheckedSourceRecord];
		} catch {
			return [];
		}
	});
}
