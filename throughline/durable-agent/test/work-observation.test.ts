// Observer health follows actual native lifetimes, including an acquisition returned after its source has ended.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { createWorkExtension, initializeConversationWork } from "../src/work.ts";
import { observeWork, type WorkObservation } from "../src/work-observation.ts";
import { createSpanLog } from "../src/span-log.ts";

const context = BACKGROUND_CONTEXT;
async function world() {
	const folder = mkdtempSync(join(tmpdir(), "work-observe-"));
	const registry = createRegistry(); registry.install(createWorkExtension());
	const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry, conversationCreated: initializeConversationWork }, context);
	const root = await harness.root(context);
	return { folder, harness, root, telemetry: createSpanLog(folder) };
}

test("observer health becomes false when the native Harness ends", async () => {
	const w = await world();
	try {
		const observation = await observeWork(w.harness, [w.root.id], w.telemetry, context, () => {});
		assert.equal(observation.graphObserved, true);
		assert.equal(observation.commitsObserved, true);
		assert.equal(observation.conversations, 1);
		await w.harness.close(context);
		assert.equal(observation.graphObserved, false);
		assert.equal(observation.commitsObserved, false);
		assert.equal(observation.conversations, 0);
		observation.close();
	} finally { await w.harness.close(context); rmSync(w.folder, { recursive: true, force: true }); }
});

test("a document observation ended before acquisition returns is never reported as live", async () => {
	const w = await world();
	let release!: () => void, obtained!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const acquired = new Promise<void>((resolve) => { obtained = resolve; });
	// Only the return is delayed; the real public owner observation attaches and receives its real end.
	const delayed = new Proxy(w.harness, {
		get(target, property) {
			if (property === "observeDoc") return async (...args: unknown[]) => {
				const result = await Reflect.apply(target.observeDoc, target, args);
				obtained(); await gate; return result;
			};
			const value = Reflect.get(target, property) as unknown;
			return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
		},
	});
	let observation: WorkObservation | undefined;
	try {
		const starting = observeWork(delayed, [w.root.id], w.telemetry, context, () => {});
		await acquired;
		await w.harness.close(context);
		release();
		observation = await starting;
		assert.equal(observation.graphObserved, false);
		assert.equal(observation.conversations, 0, "an ended observation must not be inserted into the live observer map");
	} finally { release(); observation?.close(); await w.harness.close(context); rmSync(w.folder, { recursive: true, force: true }); }
});
