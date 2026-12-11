// The Claude Code version Pi Durable's Claude requests announce: the pinned Claude Code's, never Pi's built-in constant.
// Pi's Anthropic provider, on a Claude subscription login, sends `user-agent: claude-cli/<version>` with a version fixed
// in its source (packages/ai/src/api/anthropic-messages.ts, `claudeCodeVersion`; "2.1.280" at upstream v1.5.0).
// Anthropic refuses a model newer than that version with 400 `claude_code_version_too_old`: on Nov 17, 2026 every
// Claude Fable 5.2 turn on ThroughLine's Pi Provider was refused ("Claude Code 2.1.280 does not support this model;
// version 2.1.290 or newer is required"), while the pinned Claude Code was 2.1.322.
// The version comes from the same pin the standard prompt is captured from (claude-standard-prompt.ts, the FCCL
// config's real_targets.claude, which `ryan model list` reports as pinned_claude), so it moves with every pin move and
// needs no fork edit. The stock file is not edited: the program's model runtime is wrapped. Only a call on a model that
// speaks Anthropic Messages is given the wrapper's fetch, and in it only a request header that already says `claude-cli/` is
// changed, so an API-key request goes out as Pi sends it and every other API's call reaches Pi with the caller's options as
// given. Until Dec 11, 2026 the fetch was added to every model call. An adapter that refuses a custom fetch then failed every
// call at once: Pi 1.5.2's Google adapter ("Custom fetch is not supported by the Google Generative AI adapter": the only
// answer in two Gemini conversations, Nov 21 and Dec 4, 2026), and Pi 1.9.1's Amazon Bedrock adapter refuses one the same way.
import type { FetchFunction, Models } from "@earendil-works/pi-ai";

/** The product prefix of the `user-agent` Pi's Anthropic provider sends as Claude Code. */
export const CLAUDE_CLI_PREFIX = "claude-cli/";

/** The one API of Pi's whose requests can carry that `user-agent` (packages/ai/src/api/anthropic-messages.ts, the subscription path). */
const ANTHROPIC_MESSAGES = "anthropic-messages";

/** A version the pin may name: digits and dots, with an optional suffix (`2.1.322`, `2.1.322-beta.1`). */
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/** The result of choosing the announced version: the models to hand Durable, and what the program logs about it. */
export interface AnnouncedVersion {
	models: Models;
	log: string;
}

/**
 * `models` with the `user-agent: claude-cli/<x>` of every Anthropic Messages request replaced by `claude-cli/<version>`; a
 * call on any other API is handed to `models` with its options untouched. A `version` that is
 * not a version (the pinned binary's folder name is not one) leaves `models` unchanged: Pi's own constant is sent, and
 * the log line says so.
 */
export function withPinnedClaudeCodeVersion(models: Models, version: string): AnnouncedVersion {
	if (!VERSION.test(version)) {
		return { models, log: `claude code version: the pin names "${version}", not a version; Pi's built-in version is announced` };
	}
	const withFetch = <T extends { fetch?: FetchFunction }>(model: { api: string }, options: T | undefined): T | undefined =>
		model.api === ANTHROPIC_MESSAGES ? ({ ...options, fetch: claudeCliFetch(version, options?.fetch) } as T) : options;
	const wrapped: Models = {
		getProviders: () => models.getProviders(),
		getProvider: (id) => models.getProvider(id),
		getModels: (provider) => models.getModels(provider),
		getModel: (provider, id) => models.getModel(provider, id),
		getModelsOfType: (type, provider) => models.getModelsOfType(type, provider),
		getModelOfType: (type, provider, id) => models.getModelOfType(type, provider, id),
		getAllModels: (provider) => models.getAllModels(provider),
		refresh: (options) => models.refresh(options),
		checkAuth: (providerId, options) => models.checkAuth(providerId, options),
		getAvailable: (providerId, options) => models.getAvailable(providerId, options),
		getAvailableOfType: (type, providerId, options) => models.getAvailableOfType(type, providerId, options),
		getAllAvailable: (providerId, options) => models.getAllAvailable(providerId, options),
		getAuth: models.getAuth.bind(models),
		login: (providerId, type, interaction, options) => models.login(providerId, type, interaction, options),
		logout: (providerId, options) => models.logout(providerId, options),
		stream: (model, context, options) => models.stream(model, context, withFetch(model, options)),
		complete: (model, context, options) => models.complete(model, context, withFetch(model, options)),
		streamSimple: (model, context, options) => models.streamSimple(model, context, withFetch(model, options)),
		completeSimple: (model, context, options) => models.completeSimple(model, context, withFetch(model, options)),
		streamDeferred: (model, handle, options) => models.streamDeferred(model, handle, withFetch(model, options)),
		fetchDeferred: (model, handle, options) => models.fetchDeferred(model, handle, withFetch(model, options)),
		cancelDeferred: (model, handle, options) => models.cancelDeferred(model, handle, withFetch(model, options)),
		generateImages: (model, context, options) => models.generateImages(model, context, options),
		classify: (model, context, options) => models.classify(model, context, options),
	};
	return { models: wrapped, log: `claude code version: ${CLAUDE_CLI_PREFIX}${version} announced on Claude subscription requests` };
}

/**
 * A fetch that sends `user-agent: claude-cli/<version>` where the request says `claude-cli/<anything>`, and leaves every
 * other request untouched. `base` is the request's own fetch; absent, the global fetch at call time (the program
 * installs undici's fetch at start, after this module loads).
 */
export function claudeCliFetch(version: string, base?: FetchFunction): FetchFunction {
	return (input, init) => {
		const send = base ?? globalThis.fetch;
		const headers = new Headers(init?.headers);
		if (!headers.get("user-agent")?.startsWith(CLAUDE_CLI_PREFIX)) return send(input, init);
		headers.set("user-agent", `${CLAUDE_CLI_PREFIX}${version}`);
		return send(input, { ...init, headers });
	};
}

/** The version the check pins to see whether the program's wiring replaces the built-in one; never a real version. */
const CHECK_VERSION = "0.0.0-announce-check";

/** What `ryan model check` reads from the build record (Build-Record-Fields-Needed.md in Order C). */
export type ClaudeCodeFacts = { builtin_version: string; announces: "pinned" | "builtin" };

/**
 * The Claude Code facts of this program, decided by behaviour, not by reading source text: `builtin_version` is the
 * version one Claude subscription request through Pi's own models announces, and `announces` is `pinned` when the same
 * request through `wiring` (the call main.ts makes on the models it hands the harness) announces the version it is
 * given. Two requests, each caught by its fetch before it leaves the machine; no network, no child process.
 */
export async function claudeCodeFacts(models: Models, wiring: (models: Models, version: string) => AnnouncedVersion = withPinnedClaudeCodeVersion): Promise<ClaudeCodeFacts> {
	const builtin = await announcedBy(models);
	if (builtin === undefined || !VERSION.test(builtin)) throw new Error(`Pi's Anthropic provider announces no Claude Code version on a subscription request (saw ${String(builtin)})`);
	const wired = await announcedBy(wiring(models, CHECK_VERSION).models);
	return { builtin_version: builtin, announces: wired === CHECK_VERSION ? "pinned" : "builtin" };
}

/** The Claude Code version one Claude subscription request through `models` announces, caught by its fetch. */
async function announcedBy(models: Models): Promise<string | undefined> {
	const model = models.getModels("anthropic").find((candidate) => candidate.api === ANTHROPIC_MESSAGES);
	if (model === undefined) throw new Error("Pi's models have no Anthropic Messages model to check the announced version on");
	let seen: string | undefined;
	// A token of the subscription's shape (`sk-ant-oat`) takes the provider's Claude Code path; the request is answered
	// here with a refusal, so nothing leaves the machine and no retry follows.
	const caught: FetchFunction = async (_input, init) => {
		seen = new Headers(init?.headers).get("user-agent") ?? undefined;
		return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "caught by the announced-version check" } }), { status: 400, headers: { "content-type": "application/json" } });
	};
	try {
		await models.complete(model, { messages: [{ role: "user", content: "check", timestamp: 0 }] }, { apiKey: "sk-ant-oat-announced-version-check", fetch: caught, maxRetries: 0 });
	} catch {}
	return seen?.startsWith(CLAUDE_CLI_PREFIX) ? seen.slice(CLAUDE_CLI_PREFIX.length) : seen;
}
