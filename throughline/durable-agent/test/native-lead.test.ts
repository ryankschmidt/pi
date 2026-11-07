import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { CompactionTask, GenerationTask } from "@earendil-works/pi-durable";
import { leadBoundary } from "../src/native/lead-boundary.ts";

test("the native lead decision uses the shared threshold and survives a Durable reopen", async () => {
	const file = new URL("../src/native/lead-boundary.ts", import.meta.url);
	assert.ok(existsSync(file), "the native lead adapter must exist");
	const { leadBoundary } = await import(file.href);
	const sharedPath: string = "/Users/Admin/core-root/vault/01_Projects/workbench/tools/boundary-gate/dist/shared.mjs";
	const shared = await import(sharedPath);
	const opts = { agentId: "durable-1", cwd: "/tmp", transcript: "/tmp/history.txt", windowSize: () => 200000, config: () => ({ thresholdTokens: 1 }) };
	const entries: unknown[] = [];
	const saved = new Map<string, unknown>();
	const api = { conversationId: 1, entries: async () => ({ items: [...entries].reverse() }), memo: async (key: string, ...args: unknown[]) => { if (args.length === 1) return saved.get(key); if (!saved.has(key)) saved.set(key, args[0]); return saved.get(key); } };
	const ctx = { abortSignal: new AbortController().signal };
	const response = { provider: "test", model: "test", usage: { input: 4, output: 1, cacheRead: 0, cacheWrite: 0 } };
	const ext = leadBoundary(shared, opts);
	const gen = ext.hooks.find((h: {task: string}) => h.task === GenerationTask.definition.name).handlers;
	const compact = ext.hooks.find((h: {task: string}) => h.task === CompactionTask.definition.name).handlers;
	await gen.afterResponse(response, api, ctx);
	assert.equal(typeof gen.beforeRequest, "function", "the lead notice must reach the next request after a tool round");
	const nextRequest = await gen.beforeRequest({ messages: [{ role: "user", content: "continue current work", timestamp: 1 }] }, api, ctx);
	assert.match(nextRequest.messages.at(-1).content, /Pi lead handoff boundary/);
	const result = await gen.onYield({}, api, ctx);
	assert.match(result.continue, /Pi lead handoff boundary/);
	assert.match(result.continue, /not a stock Pi session file/);
	entries.push({ kind: "pi.user", model: [{ role: "user", content: result.continue }] });
	const reopened = leadBoundary(shared, opts);
	const again = reopened.hooks.find((h: {task: string}) => h.task === GenerationTask.definition.name).handlers;
	await again.afterResponse(response, api, ctx);
	assert.equal(await again.onYield({}, api, ctx), undefined);
	entries.push({ kind: "pi.reset", model: [] });
	assert.ok((await again.onYield({}, api, ctx))?.continue, "a new context may fire its own lead boundary");
	assert.deepEqual(await compact.beforeCompact({ reason: "threshold" }), { decline: true });
	assert.equal(await compact.beforeCompact({ reason: "manual" }), undefined);
});


test("lead threshold decisions do not depend on state lost when the adapter restarts", async () => {
	let threshold = 100;
	const policy = {
		LEAD_BOUNDARY_MARKER: "test-marker",
		cancelLeadCompaction: () => false,
		readLeadConfig: () => ({ thresholdTokens: threshold }),
		leadBoundaryDecision: (input: { usage: { tokens: number } | undefined; config: { thresholdTokens?: number } }) =>
			input.usage && input.usage.tokens >= (input.config.thresholdTokens ?? 100) ? { instruction: "handoff" } : undefined,
	};
	const opts = { agentId: "durable-1", cwd: "/tmp", transcript: "/tmp/history.txt", windowSize: () => 200000 };
	const memos = new Map<string, unknown>();
	const api = { conversationId: 1, entries: async () => ({ items: [] }), memo: async (key: string, ...args: unknown[]) => { if (args.length === 1) return memos.get(key); if (!memos.has(key)) memos.set(key, args[0]); return memos.get(key); } };
	const ctx = { abortSignal: new AbortController().signal };
	// Hook definitions retain typed handlers at runtime; this narrows their heterogeneous registry for this test.
	type TestHooks = { afterResponse: (message: unknown, api: unknown, context: unknown) => Promise<void>; onYield: (answer: unknown, api: unknown, context: unknown) => Promise<unknown> };
	const hooks = () => leadBoundary(policy, opts).hooks!.find((h) => h.task === GenerationTask.definition.name)!.handlers as unknown as TestHooks;
	const running = hooks();
	await running.afterResponse({ provider: "test", model: "test", usage: { input: 4 } }, api, ctx);
	threshold = 1;
	const reopened = hooks();
	assert.deepEqual(await running.onYield({}, api, ctx), await reopened.onYield({}, api, ctx), "restart must not change the lead decision");
});
