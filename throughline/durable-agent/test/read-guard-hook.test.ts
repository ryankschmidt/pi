// Read guard on its hook path (review L5): a scripted model issues `read` in a real Pi Durable conversation, the real
// read tool runs, the guard's afterTool hook decides, and each test checks the committed `pi.tool-result` entry, which
// is exactly what the model's next context is built from. No real provider, network or JEV broker: the faux provider
// answers, storage is in memory, and no `jev` is passed, so a guarded read gets the outline only.
//
// Registration mirrors setup.ts createAgentRegistry (stock CodingTools first, extra extensions after); setup.ts itself is
// not imported because it loads packages/coding-agent/dist, which a worktree may not have built.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type ToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { createReadGuardExtension } from "../src/read-guard.ts";

const context = BACKGROUND_CONTEXT;
const root = mkdtempSync(join(tmpdir(), "read-guard-hook-"));
const cwd = join(root, "cwd");
const home = join(root, "home");
after(() => rmSync(root, { recursive: true, force: true }));

const BIG_LINES = 3000;
function bigText(): string {
	const lines: string[] = ["# Big guide", ""];
	for (let i = 1; lines.length < BIG_LINES; i++) {
		lines.push(i % 250 === 0 ? `## Part ${i / 250}` : `payload body line ${i} of the guarded file`);
	}
	return lines.join("\n");
}
mkdirSync(cwd);
mkdirSync(home);
writeFileSync(join(cwd, "big.md"), bigText());
writeFileSync(join(home, "home-big.md"), bigText());
writeFileSync(join(cwd, "small.md"), "# Small\n\nshort file\n");

/** Runs one conversation turn in which the scripted model calls `read` with `args`; returns the committed result. */
async function readThroughConversation(args: ToolCall["arguments"]): Promise<ToolResultMessage> {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses([
		fauxAssistantMessage([fauxText("I need the install steps from this guide."), fauxToolCall("read", args, { id: "read-1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const registry = createRegistry();
	registry.install(CodingTools);
	registry.install(createReadGuardExtension({ cwd }));
	const harness = await Harness.open(new MemoryStorage(), { models, registry, env: () => new NodeExecutionEnv({ cwd }) }, context);
	try {
		const conversation = await harness.root(context, { agent: { cwd, model: { provider: "faux", modelId: "faux-1" } } });
		const settled = await (await conversation.submit({ type: "input", content: "read the guide" }, context)).wait(context);
		assert.equal(settled.status, "done");
		const page = await conversation.entries({}, 1000, undefined, context);
		const entry = page.items.find((e) => e.kind === "pi.tool-result");
		assert.ok(entry, "a pi.tool-result entry was committed");
		const message = entry.model?.[0];
		assert.ok(message !== undefined && message.role === "toolResult" && message.toolCallId === "read-1");
		return message;
	} finally {
		await harness.close(context);
	}
}

/** Every text the model sees in the committed result: output plus rendered diagnostics. */
function seen(message: ToolResultMessage): string {
	return message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

function readGuardRecord(message: ToolResultMessage): unknown {
	return (message.details as { readGuard?: unknown } | undefined)?.readGuard;
}

function assertGuarded(message: ToolResultMessage): void {
	const text = seen(message);
	assert.ok(readGuardRecord(message) !== undefined, "details.readGuard is recorded on the committed result");
	assert.match(text, /Read guard: /);
	assert.match(text, /Outline \(/);
	assert.match(text, /L252 {2}## Part 1/);
	assert.doesNotMatch(text, /payload body line/, "no line of the file body reaches the model");
}

test("an unranged read of a 3000-line file commits the outline with details.readGuard and no file body", async () => {
	assertGuarded(await readThroughConversation({ path: "big.md" }));
});

test("an unranged read of a 3000-line file commits no 'Showing lines' or 'Use offset=' text (H2)", async () => {
	const text = seen(await readThroughConversation({ path: "big.md" }));
	assert.doesNotMatch(text, /Showing lines/);
	assert.doesNotMatch(text, /Use offset=/);
});

test("a read with offset=1 alone is guarded (H1)", async () => {
	assertGuarded(await readThroughConversation({ path: "big.md", offset: 1 }));
});

test("a read with limit=100000 is guarded (H1)", async () => {
	assertGuarded(await readThroughConversation({ path: "big.md", limit: 100000 }));
});

test("a bounded read offset=1 limit=200 passes untouched", async () => {
	const message = await readThroughConversation({ path: "big.md", offset: 1, limit: 200 });
	const text = seen(message);
	assert.equal(readGuardRecord(message), undefined);
	assert.doesNotMatch(text, /Read guard: /);
	assert.match(text, /payload body line 2 of the guarded file/);
	assert.match(text, /payload body line 198 of the guarded file/);
	assert.doesNotMatch(text, /payload body line 199 of the guarded file/);
});

test("a read of '~/<name>' with HOME holding the big file is guarded (H3)", async () => {
	const saved = process.env.HOME;
	// NodeExecutionEnv expands '~' with os.homedir(), which reads HOME on POSIX at call time.
	process.env.HOME = home;
	try {
		assertGuarded(await readThroughConversation({ path: "~/home-big.md" }));
	} finally {
		if (saved === undefined) delete process.env.HOME;
		else process.env.HOME = saved;
	}
});

test("a small file passes untouched", async () => {
	const message = await readThroughConversation({ path: "small.md" });
	assert.equal(readGuardRecord(message), undefined);
	assert.match(seen(message), /short file/);
	assert.doesNotMatch(seen(message), /Read guard: /);
});
