// Proof that `restoreCitationLinks` (src/t3code-citations.ts) undoes exactly what upstream T3 Code does to a message, on
// Ryan's real messages (test/fixtures/t3code-citation-messages.json: five of his from thread 158a6648 of the new T3 Code,
// Dec 8, 2026, each as T3 Code keeps it and as it reached the agent) and against upstream's own code. The upstream checks
// read the T3 Code checkout the new install is built from (T3CODE_CHECKOUT, else ~/throughline/t3code); they are skipped,
// and say so, where that checkout is absent, as on the tower.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { restoreCitationLinks } from "../src/t3code-citations.ts";

const here = dirname(fileURLToPath(import.meta.url));
const real = JSON.parse(readFileSync(join(here, "fixtures/t3code-citation-messages.json"), "utf8")) as {
	pairs: { store_entry: number; as_t3_code_keeps_it: string; as_it_reached_the_agent: string }[];
};
const UPSTREAM = process.env.T3CODE_CHECKOUT ?? "/Users/Admin/throughline/t3code";
const upstreamFile = join(UPSTREAM, "packages/shared/src/assistantCitations.ts");
const upstream = existsSync(upstreamFile) ? ((await import(upstreamFile)) as { expandAssistantCitationsForProvider(prompt: string): string; serializeAssistantCitation(citation: unknown): string }) : undefined;
const skip = upstream === undefined ? `no T3 Code checkout at ${UPSTREAM}` : false;

const LINK = /\[Assistant quote\]\(t3-citation:\/\/v1\/[^\s)]+\)/g;
// A message with an attached image or file differs from T3 Code's kept text in one more way, which ThroughLine has too
// and this file leaves alone: T3 Code writes the attachment's chip as a marker and adds a block that describes it.
const hasAttachment = (kept: string): boolean => kept.includes("](t3-context://v1/");

test("Ryan's five real messages: every comment link comes back byte for byte as T3 Code keeps it, in his order, and a message with no attachment is the same text whole", () => {
	assert.equal(real.pairs.length, 5);
	let whole = 0;
	for (const pair of real.pairs) {
		const result = restoreCitationLinks(pair.as_it_reached_the_agent);
		assert.equal(result.left, undefined, `entry ${pair.store_entry}`);
		const kept = pair.as_t3_code_keeps_it.match(LINK) ?? [];
		assert.ok(kept.length > 0, `entry ${pair.store_entry}`);
		assert.deepEqual(result.text.match(LINK), kept, `entry ${pair.store_entry}`);
		assert.equal(result.restored, new Set(kept).size, `entry ${pair.store_entry}`);
		assert.ok(!result.text.includes("<assistant_citations>"), `entry ${pair.store_entry}`);
		assert.ok(!/\[assistant-quote-\d+\]/.test(result.text), `entry ${pair.store_entry}`);
		if (hasAttachment(pair.as_t3_code_keeps_it)) continue;
		assert.equal(result.text, pair.as_t3_code_keeps_it, `entry ${pair.store_entry}`);
		whole += 1;
	}
	assert.ok(whole >= 3, `${whole} of 5 compared whole`);
});

test("upstream's own code turns each restored message back into exactly what it sent", { skip }, () => {
	for (const pair of real.pairs) {
		const sent = pair.as_it_reached_the_agent;
		// What follows the block (the description of an attachment) is added by upstream after it has written the block.
		const after = sent.slice(sent.lastIndexOf("\n</assistant_citations>") + "\n</assistant_citations>".length);
		const restored = restoreCitationLinks(sent).text;
		assert.ok(restored.endsWith(after), `entry ${pair.store_entry}`);
		assert.equal(upstream!.expandAssistantCitationsForProvider(restored.slice(0, restored.length - after.length)) + after, sent, `entry ${pair.store_entry}`);
	}
});

const cite = (text: string, comment?: string) => ({ version: 1, environmentId: "env (1)", threadId: "thread", messageId: "message:provider:pi:a%3Ab", text, ...(comment === undefined ? {} : { comment }), start: 3, end: 3 + text.length, prefix: "before ", suffix: " after" });

test("a link used twice, a quote with no comment, angle brackets, text after the block and the block's own words typed in the message all come back", { skip }, () => {
	const a = upstream!.serializeAssistantCitation(cite("one <b> & two\n\n", "why? (really) [assistant-quote-9]"));
	const b = upstream!.serializeAssistantCitation(cite("no comment here"));
	const typed = `He wrote "\n\n<assistant_citations>\nnot a block" ${a} then ${b} and ${a} again.`;
	for (const message of [typed, `${a}`, `${b} only`]) {
		const sent = upstream!.expandAssistantCitationsForProvider(message);
		assert.notEqual(sent, message);
		assert.equal(restoreCitationLinks(sent).text, message);
		const withContext = `${sent}\n\n<t3-context version="1">\n<entry kind="file">x</entry>\n</t3-context>`;
		assert.equal(restoreCitationLinks(withContext).text, `${message}\n\n<t3-context version="1">\n<entry kind="file">x</entry>\n</t3-context>`);
	}
});

test("a message with no block, and a block this file cannot prove is upstream's, are handed on exactly as they came", () => {
	const plain = "No comments here, only [assistant-quote-1] typed by hand.";
	assert.deepEqual(restoreCitationLinks(plain), { text: plain, restored: 0 });
	const sent = real.pairs[0]!.as_it_reached_the_agent;
	const changed = [
		sent.replace('"version": 1', '"version": 2'),
		sent.replace('"start":', '"added": true,\n      "start":'),
		sent.replace("[assistant-quote-1]", ""),
		sent.replace("</assistant_citations>", "</assistant_citation>"),
		sent.replace('"id": "assistant-quote-1"', '"id": "assistant-quote-7"'),
	];
	for (const message of changed) {
		assert.notEqual(message, sent);
		const result = restoreCitationLinks(message);
		assert.equal(result.text, message);
		assert.equal(result.restored, 0);
		assert.equal(typeof result.left, "string");
	}
});
