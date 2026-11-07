// Live proof of fork-at-turn: reads a real Durable store read-only, forks it at a user turn into a throwaway store
// beside the output file, asks the tower JEV broker the forked-turn question, and writes what happened as JSON.
//   node proof/fork-at-turn-live.ts <source store dir> <output.json> [entry id]
// The source store is never written; its program may keep running.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { carryDurable } from "../src/carry.ts";
import { brokerJudge } from "../src/turn-check.ts";

const [source, output, chosen] = process.argv.slice(2);
if (!source || !output) throw new Error("usage: fork-at-turn-live.ts <source store dir> <output.json> [entry id]");
const db = new DatabaseSync(join(source, "store.sqlite"), { readOnly: true });
const users = db.prepare("SELECT id FROM entries WHERE json_extract(record, '$.kind') = 'pi.user' ORDER BY id").all() as { id: number }[];
const total = (db.prepare("SELECT count(*) AS n FROM entries").get() as { n: number }).n;
db.close();
const upto = chosen ? Number(chosen) : users[Math.floor(users.length / 2)]!.id;
const destDir = join(dirname(output), `fork-at-turn-live-store-${upto}-${Date.now()}`);
mkdirSync(destDir, { recursive: true });
const harness = await Harness.open(
	await openNodeSqliteStorage(join(destDir, "store.sqlite")),
	{ models: createModels(), registry: createRegistry(), env: () => new NodeExecutionEnv({ cwd: destDir }) },
	BACKGROUND_CONTEXT,
);
const conversation = await harness.root(BACKGROUND_CONTEXT, { agent: { cwd: destDir } });
const started = Date.now();
const summary = await carryDurable(harness, conversation, source, upto, destDir, brokerJudge, BACKGROUND_CONTEXT);
await harness.close(BACKGROUND_CONTEXT);
const result = { source, sourceEntries: total, sourceUserTurns: users.length, upto, destDir, ms: Date.now() - started, summary };
writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ upto, carried: summary.sourceEntries, verdict: summary.turnCheck?.verdict, noul: summary.turnCheck?.noul })}\n`);
