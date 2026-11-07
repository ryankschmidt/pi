import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { brokerClassifier, carryClaudeSession, type PersonClassifier } from "../src/carry-claude.ts";
import { redecideUnavailable } from "../src/carry-claude-redecide.ts";

const roots: string[] = [];
const servers: Server[] = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
	for (const server of servers) server.close();
});

async function open(storeDir: string) {
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(storeDir, "store.sqlite")),
		{ models: createModels(), registry: createRegistry(), env: () => new NodeExecutionEnv({ cwd: storeDir }) },
		BACKGROUND_CONTEXT,
	);
	return { harness, conversation: await harness.root(BACKGROUND_CONTEXT, { agent: { cwd: storeDir } }) };
}

/** A local stand-in for the tower broker that answers every request with `status` and `body`. */
async function broker(status: number, body: (request: { request_id: string }) => unknown): Promise<string> {
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => (raw += chunk));
		req.on("end", () => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body(JSON.parse(raw) as { request_id: string })));
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/jev-capability`;
}

function session(texts: readonly string[]): { root: string; path: string } {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-f4-"));
	roots.push(root);
	const path = join(root, "session.jsonl");
	writeFileSync(
		path,
		texts
			.map((text, index) =>
				JSON.stringify({ type: "user", uuid: `u${index}`, isSidechain: false, timestamp: "2026-11-06T20:00:00.000Z", message: { role: "user", content: text } }),
			)
			.join("\n") + "\n",
	);
	return { root, path };
}

test("a refused broker body is recorded with its status and error, and the text is kept", async () => {
	const endpoint = await broker(200, () => ({ status: "refused", error: "device not allowed" }));
	const { root, path } = session(["please fix the build"]);
	const opened = await open(root);
	const summary = await carryClaudeSession(opened.harness, opened.conversation, path, root, brokerClassifier(endpoint), BACKGROUND_CONTEXT);
	assert.equal(summary.decisions.length, 1);
	const decision = summary.decisions[0]!;
	assert.equal(decision.source, "jev-unavailable");
	assert.equal(decision.verdict, "person");
	assert.equal(decision.brokerStatus, "refused");
	assert.equal(decision.httpStatus, 200);
	assert.equal(decision.error, "device not allowed");
	const view = await opened.conversation.context(BACKGROUND_CONTEXT);
	assert.match(JSON.stringify(view.messages), /please fix the build/);
	await opened.harness.close(BACKGROUND_CONTEXT);
});

test("noul outside [0,1] or not a number is treated as unavailable; the broker's response id is kept", async () => {
	const endpoint = await broker(200, () => ({
		status: "OK",
		request_id: "broker-side-7",
		result: { answers: { q0: { type: "noul", noul: 1.7 }, q1: { type: "noul", noul: "0.9" }, q2: { type: "noul", noul: 0.8 } } },
	}));
	const { root, path } = session(["first", "second", "third"]);
	const opened = await open(root);
	const summary = await carryClaudeSession(opened.harness, opened.conversation, path, root, brokerClassifier(endpoint), BACKGROUND_CONTEXT);
	assert.deepEqual(
		summary.decisions.map((d) => [d.noul, d.source]),
		[
			[null, "jev-unavailable"],
			[null, "jev-unavailable"],
			[0.8, "jev"],
		],
	);
	assert.equal(summary.decisions[2]!.responseId, "broker-side-7");
	assert.match(String(summary.decisions[2]!.requestId), /^carry-claude-/);
	assert.equal(summary.carried["pi.user"], 3);
	await opened.harness.close(BACKGROUND_CONTEXT);
});

test("carried-from.json keeps the JEV decisions", async () => {
	const { root, path } = session(["keep my decisions"]);
	const opened = await open(root);
	const classify: PersonClassifier = async (texts) => ({ requestId: "r1", noul: texts.map(() => 0.9) });
	await carryClaudeSession(opened.harness, opened.conversation, path, root, classify, BACKGROUND_CONTEXT);
	const written = JSON.parse(readFileSync(join(root, "carried-from.json"), "utf8")) as { decisions?: { noul: number; source: string }[] };
	assert.deepEqual(
		written.decisions?.map((d) => [d.noul, d.source]),
		[[0.9, "jev"]],
	);
	await opened.harness.close(BACKGROUND_CONTEXT);
});

test("a re-decide pass after a down broker appends correcting entries and changes no pi.user entry", async () => {
	const { root, path } = session(["typed by a person", "[relay] build finished"]);
	const opened = await open(root);
	const down: PersonClassifier = async () => {
		throw new Error("broker unreachable");
	};
	const first = await carryClaudeSession(opened.harness, opened.conversation, path, root, down, BACKGROUND_CONTEXT);
	assert.deepEqual(
		first.decisions.map((d) => [d.source, d.error]),
		[
			["jev-unavailable", "broker unreachable"],
			["jev-unavailable", "broker unreachable"],
		],
	);
	const read = async () => (await opened.conversation.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT)).items;
	const usersBefore = JSON.stringify((await read()).filter((e) => e.kind === "pi.user"));
	const asked: string[] = [];
	const up: PersonClassifier = async (texts) => {
		asked.push(...texts.map((t) => t.text));
		return { requestId: "again", noul: texts.map((t) => (t.text.startsWith("[relay") ? 0.1 : 0.9)) };
	};
	const result = await redecideUnavailable(opened.harness, opened.conversation, up, BACKGROUND_CONTEXT);
	assert.deepEqual(asked, ["typed by a person", "[relay] build finished"]);
	assert.equal(result.appended, 2);
	const entries = await read();
	assert.equal(JSON.stringify(entries.filter((e) => e.kind === "pi.user")), usersBefore);
	const corrections = entries.filter((e) => e.kind === "throughline.carried-claude-jev-redecision");
	assert.equal(corrections.length, 2);
	for (const entry of corrections) assert.equal(entry.model, undefined);
	const data = corrections.map((e) => e.data as { claudeUuid: string; entryId: string; decisions: { noul: number; verdict: string; source: string }[] });
	assert.deepEqual(
		data.map((d) => [d.claudeUuid, d.decisions.map((x) => [x.noul, x.verdict, x.source])]),
		[
			["u0", [[0.9, "person", "jev"]]],
			["u1", [[0.1, "runtime", "jev"]]],
		],
	);
	// A second pass finds every unavailable decision already corrected and asks nothing.
	const again = await redecideUnavailable(opened.harness, opened.conversation, up, BACKGROUND_CONTEXT);
	assert.equal(again.appended, 0);
	assert.equal(asked.length, 2);
	await opened.harness.close(BACKGROUND_CONTEXT);
});
