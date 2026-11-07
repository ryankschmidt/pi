import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import * as carryClaude from "../src/carry-claude.ts";
import { brokerClassifier, carryClaudeSession, type PersonClassifier } from "../src/carry-claude.ts";

const roots: string[] = [];
const servers: Server[] = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
	for (const server of servers) {
		server.closeAllConnections();
		server.close();
	}
});

async function open(storeDir: string) {
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(storeDir, "store.sqlite")),
		{ models: createModels(), registry: createRegistry(), env: () => new NodeExecutionEnv({ cwd: storeDir }) },
		BACKGROUND_CONTEXT,
	);
	return { harness, conversation: await harness.root(BACKGROUND_CONTEXT, { agent: { cwd: storeDir } }) };
}

/** A session file of `count` typed user prompts, each one a JEV question. */
function sessionOf(count: number): { root: string; session: string } {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-f3-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	const lines: string[] = [];
	for (let i = 0; i < count; i++) {
		lines.push(JSON.stringify({ type: "user", uuid: `u${i}`, timestamp: "2026-11-06T00:00:00.000Z", message: { role: "user", content: `prompt ${i}` } }));
	}
	writeFileSync(session, `${lines.join("\n")}\n`);
	return { root, session };
}

test("JEV_TIMEOUT_MS bounds each JEV batch at 30 seconds", () => {
	assert.equal(carryClaude.JEV_TIMEOUT_MS, 30_000);
});

test("brokerClassifier stops when its signal fires, even if the broker never answers", async () => {
	const server = createServer(() => {
		// Accept the request and never answer.
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	const classify = brokerClassifier(`http://127.0.0.1:${port}/v1/jev-capability`);
	const started = Date.now();
	const call = classify([{ key: "k", text: "hello" }], AbortSignal.timeout(200));
	let guard: NodeJS.Timeout | undefined;
	const outcome = await Promise.race([
		call.then(
			() => "resolved",
			() => "rejected",
		),
		new Promise<string>((resolve) => {
			guard = setTimeout(() => resolve("still waiting after 3 s"), 3000);
		}),
	]);
	clearTimeout(guard);
	assert.equal(outcome, "rejected");
	assert.ok(Date.now() - started < 3000);
});

test("batches run at most four at a time and decisions keep input order", async () => {
	const { root, session } = sessionOf(24 * 7);
	const { harness, conversation } = await open(root);
	let active = 0;
	let peak = 0;
	const classify: PersonClassifier = async (texts) => {
		active++;
		peak = Math.max(peak, active);
		await new Promise((resolve) => setTimeout(resolve, 20));
		active--;
		return { requestId: texts[0]!.key, noul: texts.map(() => 0.9) };
	};
	const summary = await carryClaudeSession(harness, conversation, session, root, classify, BACKGROUND_CONTEXT);
	assert.ok(peak > 1, `peak concurrency ${peak}`);
	assert.ok(peak <= 4, `peak concurrency ${peak}`);
	assert.deepEqual(
		summary.decisions.map((d) => d.key),
		Array.from({ length: 24 * 7 }, (_, i) => `u${i}#0`),
	);
	assert.equal(summary.carried["pi.user"], 24 * 7);
});

test("cancelling the carry context aborts the in-flight JEV call and the carry writes nothing", async () => {
	const { root, session } = sessionOf(3);
	const { harness, conversation } = await open(root);
	const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
	let sawAbort = false;
	const classify: PersonClassifier = (_texts, signal) =>
		new Promise((_resolve, reject) => {
			signal?.addEventListener("abort", () => {
				sawAbort = true;
				reject(signal.reason);
			});
			setTimeout(() => cancel(new Error("carry cancelled")), 10);
		});
	let guard: NodeJS.Timeout | undefined;
	const outcome = await Promise.race([
		carryClaudeSession(harness, conversation, session, root, classify, context).then(
			() => "resolved",
			() => "rejected",
		),
		new Promise<string>((resolve) => {
			guard = setTimeout(() => resolve("still waiting after 3 s"), 3000);
		}),
	]);
	clearTimeout(guard);
	assert.equal(sawAbort, true);
	assert.equal(outcome, "rejected");
	assert.equal(existsSync(join(root, "carried-from.json")), false);
	const view = await conversation.context(BACKGROUND_CONTEXT);
	assert.equal(view.messages.length, 0);
});
