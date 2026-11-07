import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { GenerationTask } from "@earendil-works/pi-durable";

test("the Durable request uses the shared show-me expansion and preserves unrelated messages", async () => {
	const file = new URL("../src/native/show-me.ts", import.meta.url);
	assert.ok(existsSync(file), "the native show-me adapter must exist");
	const { showMePrompt } = await import(file.href);
	const inputs: string[] = [];
	const ext = showMePrompt({ expandShowMePrompt: (input: string) => { inputs.push(input); return input === "/show-me" ? "expanded" : input; } });
	const generation = ext.hooks.find((h: { task: string }) => h.task === GenerationTask.definition.name).handlers;
	const messages = [{ role: "user", content: "/show-me" }, { role: "assistant", content: [{ type: "text", text: "unchanged" }] }];
	const result = await generation.beforeRequest({ messages });
	assert.equal(result.messages[0].content, "expanded");
	assert.equal(result.messages[1].content[0].text, "unchanged");
	assert.equal(messages[0]?.content, "/show-me");
	assert.deepEqual(inputs, ["/show-me"]);
	assert.equal(await generation.beforeRequest({ messages: [{ role: "user", content: "ordinary" }] }), undefined);
});
