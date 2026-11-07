// Dry run of the Codex carry over real rollout files: each file is carried into a throwaway store under the given
// stores folder (never ~/.t3), the model context Durable would send is built, user-role text is classified through the
// tower JEV broker, and the source file's sha256 is checked unchanged. Files over 30 MB are skipped. Nothing moves.
//   node proof/carry-codex-dry-run.ts <out.json> <stores dir> <rollout file>...

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { brokerClassifier, carryCodexSession, JEV_BROKER_URL, TYPED_THRESHOLD, type UserDecision } from "../src/carry-codex.ts";

const MAX_BYTES = 30_000_000;
const [out, storesDir, ...files] = process.argv.slice(2) as [string, string, ...string[]];
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const results = [];
for (const [index, file] of files.entries()) {
	const size = statSync(file).size;
	if (size > MAX_BYTES) {
		results.push({ file, size, skipped: "over 30 MB" });
		continue;
	}
	const before = sha(file);
	const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.trim().length > 0).length;
	const root = join(storesDir, `store-${index}`);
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
		const classify = brokerClassifier(JEV_BROKER_URL, `carry-codex-dry-${basename(file, ".jsonl").slice(-12)}`);
		const summary = await carryCodexSession(harness, conversation, file, root, classify, BACKGROUND_CONTEXT);
		const view = await conversation.context(BACKGROUND_CONTEXT);
		const accounted = Object.values(summary.sourceLines).reduce((a, b) => a + b, 0);
		const roles: Record<string, number> = {};
		let images = 0;
		for (const message of view.messages) {
			roles[message.role] = (roles[message.role] ?? 0) + 1;
			if (Array.isArray(message.content)) images += message.content.filter((p) => (p as { type: string }).type === "image").length;
		}
		results.push({
			file,
			size,
			sourceLines: lines,
			linesAccounted: accounted,
			// A torn last line is left for the next carry by design; every complete line must be accounted for.
			allCarried: accounted === lines - (summary.tornLastLine ? 1 : 0),
			tornLastLine: summary.tornLastLine,
			seat: summary.seat,
			compactions: summary.compactions,
			contextAgentMessages: view.messages.filter((m) => JSON.stringify(m.content).includes("<carried-agent-message")).length,
			contextMarked: view.messages.filter((m) => JSON.stringify(m.content).includes("[carried:")).length,
			contextFirst: JSON.stringify(view.messages[0]?.content ?? "").slice(0, 200),
			entriesByKind: summary.carried,
			sourceLinesByKind: summary.sourceLines,
			contextMessages: view.messages.length,
			contextRoles: roles,
			contextImages: images,
			jev: summary.jev,
			decisions: summary.decisions,
			sourceSha256: before,
			sourceUnchanged: sha(file) === before,
			ms: Date.now() - started,
		});
		await harness.close(BACKGROUND_CONTEXT);
	} catch (error) {
		results.push({ file, size, error: error instanceof Error ? error.message : String(error) });
	}
}
const ok = results.filter((r) => "allCarried" in r && r.allCarried && r.sourceUnchanged).length;
const decisions: UserDecision[] = results.flatMap((r) => ("decisions" in r && r.decisions !== undefined ? r.decisions : []));
const byRoute: Record<string, number> = {};
for (const d of decisions) byRoute[`${d.by}:${d.verdict}`] = (byRoute[`${d.by}:${d.verdict}`] ?? 0) + 1;
// Answers near the threshold, listed so a reader can check the ones JEV was least sure about.
const nearThreshold = decisions.filter((d) => d.probability !== null && Math.abs(d.probability - TYPED_THRESHOLD) < 0.15);
const report = {
	schema: "throughline.carry-codex.dry-run.v1",
	at: new Date().toISOString(),
	files: files.length,
	ok,
	failed: results.length - ok,
	decisionsByRoute: byRoute,
	nearThreshold,
	results,
};
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ files: files.length, ok, failed: results.length - ok, decisionsByRoute: byRoute }));
