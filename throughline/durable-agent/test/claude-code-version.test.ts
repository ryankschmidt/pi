// The announced Claude Code version (src/claude-code-version.ts): only a `claude-cli/` user-agent is changed, the
// request's own fetch still sends it, and a pin that names no version changes nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createModels, type FetchFunction } from "@earendil-works/pi-ai";
import { claudeCliFetch, withPinnedClaudeCodeVersion } from "../src/claude-code-version.ts";

/** A fetch that records the user-agent of each request it is given. */
function recorder() {
	const agents: (string | null)[] = [];
	const fetch: FetchFunction = async (_input, init) => {
		agents.push(new Headers(init?.headers).get("user-agent"));
		return new Response("{}");
	};
	return { agents, fetch };
}

test("a claude-cli user-agent is sent with the pinned version, in plain-object and Headers form", async () => {
	const { agents, fetch } = recorder();
	const send = claudeCliFetch("2.1.322", fetch);
	await send("https://api.anthropic.com/v1/messages", { headers: { "user-agent": "claude-cli/2.1.280", "x-app": "cli" } });
	await send("https://api.anthropic.com/v1/messages", { headers: new Headers({ "User-Agent": "claude-cli/2.1.280" }) });
	assert.deepEqual(agents, ["claude-cli/2.1.322", "claude-cli/2.1.322"]);
});

test("every other request goes out exactly as given", async () => {
	const { agents, fetch } = recorder();
	const send = claudeCliFetch("2.1.322", fetch);
	const init = { headers: { "User-Agent": "pi/1.5.0 (darwin; node/v26.0.0; arm64)" } };
	await send("https://api.anthropic.com/v1/messages", init);
	await send("https://example.com/");
	assert.deepEqual(agents, ["pi/1.5.0 (darwin; node/v26.0.0; arm64)", null]);
});

test("a pin that names no version leaves the models as they are and says so", () => {
	const models = createModels();
	const kept = withPinnedClaudeCodeVersion(models, "claude");
	assert.equal(kept.models, models);
	assert.match(kept.log, /not a version; Pi's built-in version is announced/);
	const wrapped = withPinnedClaudeCodeVersion(models, "2.1.322-beta.1");
	assert.notEqual(wrapped.models, models);
	assert.equal(wrapped.log, "claude code version: claude-cli/2.1.322-beta.1 announced on Claude subscription requests");
});

test("only a call on an Anthropic Messages model is given the fetch; every other call reaches Pi with the caller's options as given", () => {
	// Pi's own models with the seven request methods recording what the wrapper hands down; nothing is sent.
	const CALLS = ["stream", "complete", "streamSimple", "completeSimple", "streamDeferred", "fetchDeferred", "cancelDeferred"] as const;
	const seen: { call: string; api: string; options: unknown }[] = [];
	const recording = new Proxy(createModels(), {
		get: (target, property, receiver) =>
			(CALLS as readonly string[]).includes(String(property))
				? (model: { api: string }, _second: unknown, options: unknown) => void seen.push({ call: String(property), api: model.api, options })
				: Reflect.get(target, property, receiver),
	});
	const wrapped = withPinnedClaudeCodeVersion(recording, "2.1.322").models as unknown as Record<string, (model: unknown, second: unknown, options?: unknown) => unknown>;
	// The adapters that refuse a custom fetch: Google's on Pi 1.5.2 (both dead Gemini stores, Nov 21 and Dec 4, 2026: "Custom fetch
	// is not supported by the Google Generative AI adapter") and Amazon Bedrock's on Pi 1.9.1. The others stand for every other API.
	const others = ["google-generative-ai", "google-interactions", "bedrock-converse-stream", "openai-codex-responses"];
	const given = { maxRetries: 0 };
	for (const call of CALLS) {
		wrapped[call]!({ api: "anthropic-messages" }, {}, given);
		for (const api of others) {
			wrapped[call]!({ api }, {}, given);
			wrapped[call]!({ api }, {});
		}
	}
	assert.equal(seen.length, CALLS.length * (1 + others.length * 2));
	for (const { call, api, options } of seen) {
		if (api === "anthropic-messages") {
			assert.equal(typeof (options as { fetch?: unknown }).fetch, "function", `${call} on a Claude model carries the fetch`);
			assert.equal((options as { maxRetries?: number }).maxRetries, 0, `${call} on a Claude model keeps the caller's options`);
		} else assert.ok(options === given || options === undefined, `${call} on ${api} reached Pi with the caller's own options, not a copy with a fetch`);
	}
});
