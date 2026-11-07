import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { carryClaudeSession, type PersonClassifier } from "../src/carry-claude.ts";

const roots: string[] = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

async function open(storeDir: string) {
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(storeDir, "store.sqlite")),
		{ models: createModels(), registry: createRegistry(), env: () => new NodeExecutionEnv({ cwd: storeDir }) },
		BACKGROUND_CONTEXT,
	);
	return { harness, conversation: await harness.root(BACKGROUND_CONTEXT, { agent: { cwd: storeDir } }) };
}

const asked: { key: string; text: string }[] = [];
const classify: PersonClassifier = async (texts) => {
	asked.push(...texts);
	return { requestId: "f9", noul: texts.map(() => 0.9) };
};

const PNG = { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" };

async function carry(records: object[]) {
	const root = mkdtempSync(join(tmpdir(), "carry-claude-f9-"));
	roots.push(root);
	const session = join(root, "session.jsonl");
	writeFileSync(session, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
	const opened = await open(root);
	const summary = await carryClaudeSession(opened.harness, opened.conversation, session, root, classify, BACKGROUND_CONTEXT);
	const view = await opened.conversation.context(BACKGROUND_CONTEXT);
	const page = await opened.conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT);
	await opened.harness.close(BACKGROUND_CONTEXT);
	return { summary, view, page };
}

const at = (n: number) => `2026-11-06T20:00:0${n}.000Z`;
const assistantCall = {
	type: "assistant",
	uuid: "a1",
	isSidechain: false,
	timestamp: at(1),
	message: { id: "msg_1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }], stop_reason: "tool_use", usage: {} },
};

test("a user record with tool_result plus text and image carries the result and a pi.user with the text and image", async () => {
	asked.length = 0;
	const { summary, view, page } = await carry([
		{ type: "user", uuid: "u0", isSidechain: false, timestamp: at(0), message: { role: "user", content: "list files" } },
		assistantCall,
		{
			type: "user",
			uuid: "t1",
			isSidechain: false,
			timestamp: at(2),
			message: {
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "toolu_1", content: "carry.ts" },
					{ type: "text", text: "and also this" },
					{ type: "image", source: PNG },
				],
			},
		},
	]);
	assert.deepEqual(view.messages.map((m) => m.role), ["user", "assistant", "toolResult", "user"]);
	const last = view.messages[3]!.content as { type: string; text?: string; data?: string }[];
	assert.deepEqual(last.map((p) => p.type), ["text", "image"]);
	assert.equal(last[0]!.text, "and also this");
	assert.equal(last[1]!.data, "iVBORw0KGgo=");
	assert.equal(summary.images, 1);
	// The JEV key the carry asked about is the key the pi.user entry records its decision under.
	assert.ok(asked.some((a) => a.key === "t1#0" && a.text === "and also this"));
	const user = page.items.map((e) => e.data as { claudeUuid?: string; jev?: { key: string }[] }).find((d) => d.claudeUuid === "t1" && d.jev !== undefined)!;
	assert.deepEqual(user.jev!.map((d) => d.key), ["t1#0"]);
});

test("a document block beside text is held as data-only unsupported-block:document, the text still a pi.user", async () => {
	const document = { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } };
	const { summary, view, page } = await carry([
		{ type: "user", uuid: "u1", isSidechain: false, timestamp: at(0), message: { role: "user", content: [{ type: "text", text: "read this pdf" }, document] } },
	]);
	assert.deepEqual(summary.carried, { "pi.user": 1, "throughline.carried-claude-record": 1 });
	assert.deepEqual(summary.runtimeReasons, { "unsupported-block:document": 1 });
	assert.equal(view.messages.length, 1);
	assert.match(JSON.stringify(view.messages[0]), /read this pdf/);
	const held = page.items.find((e) => e.kind === "throughline.carried-claude-record")!.data as { reason: string; block: unknown };
	assert.deepEqual(held.block, document);
});

test("a url-source image is held as data-only unsupported-block:image-url and never sent as an empty image", async () => {
	const urlImage = { type: "image", source: { type: "url", url: "https://example.test/a.png" } };
	const { summary, view } = await carry([
		{ type: "user", uuid: "u1", isSidechain: false, timestamp: at(0), message: { role: "user", content: [{ type: "text", text: "see image" }, urlImage] } },
	]);
	assert.deepEqual(summary.runtimeReasons, { "unsupported-block:image-url": 1 });
	assert.equal(summary.images, 0);
	const parts = view.messages.flatMap((m) => (Array.isArray(m.content) ? (m.content as { type: string }[]) : []));
	assert.equal(parts.filter((p) => p.type === "image").length, 0);
	assert.match(JSON.stringify(view.messages), /see image/);
});
