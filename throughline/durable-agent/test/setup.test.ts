// The agent program's model choice at start (initialModel) and its HTTP setup (configureHttp), against pi's real
// model runtime and settings and real local servers: these parts replaced coding-agent code and are owned here now.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { retryDelayMs } from "@earendil-works/pi-ai/utils/retry";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { DEFAULT_COMPACTION_POLICY } from "@earendil-works/pi-durable";
import { compactionSettings, harnessSettings, initialModel, KEEP_TRYING_RETRIES } from "../src/setup.ts";
import { forChildren } from "../src/built-env.ts";
import { loadStandardPrompt, pinnedClaude } from "../src/claude-standard-prompt.ts";

const PROBE = fileURLToPath(new URL("./fixtures/http-probe.ts", import.meta.url));
const closers: (() => void)[] = [];
after(() => {
	for (const close of closers) close();
});

test("Claude pin uses the FCCL config when present and otherwise resolves the first executable on PATH", () => {
	const root = mkdtempSync(join(tmpdir(), "durable-claude-pin-"));
	try {
		const versions = join(root, "versions");
		const bin = join(root, "bin");
		mkdirSync(versions); mkdirSync(bin);
		const real = join(versions, "2.1.327");
		writeFileSync(real, "#!/bin/sh\nexit 1\n"); chmodSync(real, 0o755);
		symlinkSync(real, join(bin, "claude"));
		const config = join(root, "config.json");
		assert.equal(pinnedClaude(config, bin), realpathSync(real), "without config the PATH symlink resolves to the pinned binary");
		const configured = join(versions, "2.1.326");
		writeFileSync(configured, "#!/bin/sh\nexit 1\n"); chmodSync(configured, 0o755);
		writeFileSync(config, JSON.stringify({ real_targets: { claude: configured } }));
		assert.equal(pinnedClaude(config, bin), configured, "an existing FCCL config remains authoritative");
		rmSync(configured);
		assert.throws(() => pinnedClaude(config, bin), /ENOENT|not found|missing/i, "a missing configured binary must not fall back");
		const directory = join(versions, "2.1.325"); mkdirSync(directory);
		writeFileSync(config, JSON.stringify({ real_targets: { claude: directory } }));
		assert.throws(() => pinnedClaude(config, bin), /file|binary|executable/i, "a directory is not an executable Claude binary");
		writeFileSync(config, "{broken");
		assert.throws(() => pinnedClaude(config, bin), /JSON|property|position/i, "a broken config must not fall back");
		rmSync(config);
		assert.throws(() => pinnedClaude(config, join(root, "missing")), /claude|PATH/i);
		const unversioned = join(root, "plain-claude");
		writeFileSync(unversioned, "#!/bin/sh\nexit 1\n"); chmodSync(unversioned, 0o755);
		rmSync(join(bin, "claude")); symlinkSync(unversioned, join(bin, "claude"));
		assert.throws(() => pinnedClaude(config, bin), /version/i, "the PATH target must be versioned");
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("Claude prompt cache takes the version from a versioned executable directory", async () => {
	const root = mkdtempSync(join(tmpdir(), "durable-claude-version-"));
	try {
		const folder = join(root, "versions", "2.1.327", "bin");
		const state = join(root, "state"); mkdirSync(folder, { recursive: true }); mkdirSync(state);
		const binary = join(folder, "claude"); writeFileSync(binary, "#!/bin/sh\nexit 1\n"); chmodSync(binary, 0o755);
		const text = "Valid standard prompt. ".repeat(80);
		writeFileSync(join(state, "standard-prompt-2.1.327.json"), JSON.stringify({ claude_bin: binary, claude_version: "2.1.327", text, sha256: createHash("sha256").update(text).digest("hex"), first_line: text, captured_at: "2026-01-01T00:00:00Z" }));
		assert.equal((await loadStandardPrompt(binary, state)).claude_version, "2.1.327");
	} finally { rmSync(root, { recursive: true, force: true }); }
});

async function runtimeWithModels(): Promise<ModelRuntime> {
	const dir = mkdtempSync(join(tmpdir(), "durable-models-"));
	const models = join(dir, "models.json");
	writeFileSync(
		models,
		JSON.stringify({
			providers: {
				local: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "local", models: [{ id: "echo" }, { id: "other" }] },
			},
		}),
	);
	return await ModelRuntime.create({ modelsPath: models, authPath: join(dir, "auth.json") });
}

test("the start model: --model wins, else pi's default with its thinking level; no default or an unknown one starts modelless, never another model", async () => {
	const models = await runtimeWithModels();
	const withDefault = SettingsManager.inMemory({ defaultProvider: "local", defaultModel: "echo", defaultThinkingLevel: "high" });
	assert.deepEqual(initialModel(withDefault, models, "local/other"), { model: { provider: "local", modelId: "other" }, thinkingLevel: "high" });
	assert.deepEqual(initialModel(withDefault, models, undefined), { model: { provider: "local", modelId: "echo" }, thinkingLevel: "high" });
	// Models with a login exist, but with no default the agent waits for ThroughLine's configure instead of picking one.
	assert.deepEqual(initialModel(SettingsManager.inMemory({}), models, undefined), {});
	// A saved default naming a model that is gone starts modelless, not on a made-up custom model.
	assert.deepEqual(initialModel(SettingsManager.inMemory({ defaultProvider: "local", defaultModel: "gone" }), models, undefined), {});
	// An explicit id under a known provider passes through as stock pi's --model does; an unknown provider refuses.
	assert.deepEqual(initialModel(withDefault, models, "local/new-id").model, { provider: "local", modelId: "new-id" });
	assert.throws(() => initialModel(withDefault, models, "nowhere/echo"), /MODEL_NOT_RESOLVED/);
});

test("compaction: pi's token keys and per-model overrides reach Durable; pi's enabled:false (stock Pi's) does not turn it off", () => {
	// Ryan's settings file shape: compaction off for stock Pi threads, nothing else set.
	assert.deepEqual(compactionSettings(SettingsManager.inMemory({ compaction: { enabled: false } })), {
		enabled: true,
		reserveTokens: DEFAULT_COMPACTION_POLICY.reserveTokens,
		keepRecentTokens: DEFAULT_COMPACTION_POLICY.keepRecentTokens,
		modelOverrides: {},
	});
	// The live test's lever: one model's reserve raised, so its blocking threshold drops to window - reserve.
	const lowered = SettingsManager.inMemory({
		compaction: { enabled: false, keepRecentTokens: 8000, modelOverrides: { "anthropic/claude-opus-5-5": { reserveTokens: 920000 } } },
	});
	const resolved = compactionSettings(lowered);
	assert.deepEqual(resolved.modelOverrides, { "anthropic/claude-opus-5-5": { reserveTokens: 920000, keepRecentTokens: 8000 } });
	assert.deepEqual(harnessSettings(lowered).compaction, resolved);
	// An invalid value fails with pi's own message; main.ts reads once at start and exits on it.
	assert.throws(() => compactionSettings(SettingsManager.inMemory({ compaction: { reserveTokens: -1 } })), /Invalid compaction\.reserveTokens/);
});

test("retries: with nothing set in pi's settings a run keeps trying for about six minutes, not 15 seconds; a value in pi's settings file is kept", () => {
	// Ryan's settings file shape: no retry block.
	const unset = harnessSettings(SettingsManager.inMemory({})).retry!;
	assert.equal(unset.maxRetries, KEEP_TRYING_RETRIES);
	assert.equal(KEEP_TRYING_RETRIES, 10);
	// pi's own waits are untouched (2 s doubling, at most 60 s each), so ten tries last 362 seconds. Stock pi's three: 14.
	assert.deepEqual({ enabled: unset.enabled, baseDelayMs: unset.baseDelayMs, maxAgentDelayMs: unset.maxAgentDelayMs }, { enabled: true, baseDelayMs: 2000, maxAgentDelayMs: 60000 });
	const waited = (tries: number) => Array.from({ length: tries }, (_, index) => retryDelayMs({ baseDelayMs: unset.baseDelayMs!, maxAgentDelayMs: unset.maxAgentDelayMs }, index + 1)).reduce((sum, ms) => sum + ms, 0);
	assert.equal(waited(unset.maxRetries!), 362_000);
	assert.equal(waited(3), 14_000);
	// A value in pi's settings file wins, stock pi's own default and zero included, and so does its switch.
	assert.equal(harnessSettings(SettingsManager.inMemory({ retry: { maxRetries: 3 } })).retry!.maxRetries, 3);
	assert.equal(harnessSettings(SettingsManager.inMemory({ retry: { maxRetries: 0 } })).retry!.maxRetries, 0);
	assert.equal(harnessSettings(SettingsManager.inMemory({ retry: { maxRetries: 40, baseDelayMs: 500 } })).retry!.baseDelayMs, 500);
	assert.equal(harnessSettings(SettingsManager.inMemory({ retry: { enabled: false } })).retry!.enabled, false);
	assert.equal(harnessSettings(SettingsManager.inMemory({ retry: { enabled: false } })).retry!.maxRetries, KEEP_TRYING_RETRIES);
});

async function server(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<number> {
	const listening = createServer(handler);
	await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
	closers.push(() => {
		listening.closeAllConnections();
		listening.close();
	});
	return (listening.address() as AddressInfo).port;
}

/** Runs the probe process; its env carries no proxy variables of the caller's. */
function probe(
	args: string[],
	extraEnv: Record<string, string> = {},
): Promise<{ code: number | null; result: Record<string, unknown>; alive: boolean; stderr: string }> {
	const env = {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(https?|no|all)_proxy$/i.test(key))),
		...extraEnv,
	};
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [PROBE, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
		// A probe that never finishes (no idle timeout, say) is a failed probe, not a hung test run. Its 8 seconds start when
		// it says it is set up: starting node and loading pi took up to about 8 seconds on Dec 11, 2026 at a load average
		// near 100 and over 20 at 289, and the ship test killed a probe that had already been cut off on time. A probe that
		// never gets set up is killed at 45 seconds; the tests' own timeouts leave room for that.
		let deadline = setTimeout(() => child.kill("SIGKILL"), 45_000);
		let out = "";
		let err = "";
		child.stdout.on("data", (chunk) => {
			if (!out.startsWith("ready\n") && `${out}${chunk}`.startsWith("ready\n")) {
				clearTimeout(deadline);
				deadline = setTimeout(() => child.kill("SIGKILL"), 8_000);
			}
			out += chunk;
		});
		child.stderr.on("data", (chunk) => {
			err += chunk;
		});
		child.on("exit", (code) => {
			clearTimeout(deadline);
			const lines = out.trim().split("\n").filter((line) => line !== "ready");
			resolve({ code, result: lines[0] ? (JSON.parse(lines[0]) as Record<string, unknown>) : {}, alive: lines.includes("alive"), stderr: err });
		});
	});
}

test("a stream that stalls is cut off near pi's idle timeout, and the process lives on", { timeout: 60_000 }, async () => {
	const port = await server((_req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write("data: first\n\n"); // then nothing more, connection held open
	});
	const run = await probe([`http://127.0.0.1:${port}/stall`, "400"]);
	assert.equal(run.result.ok, false, JSON.stringify(run.result));
	assert.equal(run.result.cause, "UND_ERR_BODY_TIMEOUT");
	assert.ok((run.result.ms as number) >= 350 && (run.result.ms as number) < 5_000, `cut off after ${String(run.result.ms)} ms`);
	assert.ok(run.alive && run.code === 0, run.stderr);
});

test("a body closed mid-stream fails that fetch only; the process does not end", { timeout: 120_000 }, async () => {
	const port = await server((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain", "content-length": "1000" });
		res.write("partial");
		setTimeout(() => res.socket?.destroy(), 50);
	});
	const run = await probe([`http://127.0.0.1:${port}/cut`, "10000"]);
	assert.equal(run.result.ok, false, JSON.stringify(run.result));
	assert.ok(run.alive && run.code === 0, `exit ${String(run.code)}: ${run.stderr}`);
	// The caller abandoning a stream after its first chunk (an aborted turn) also leaves the process running.
	const streaming = await server((_req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write("data: first\n\n");
		const timer = setInterval(() => res.write("data: more\n\n"), 20);
		res.on("close", () => clearInterval(timer));
	});
	const abandoned = await probe([`http://127.0.0.1:${streaming}/stream`, "10000"], { PROBE_ABANDON: "1" });
	assert.equal(abandoned.result.ok, false, JSON.stringify(abandoned.result));
	assert.ok(abandoned.alive && abandoned.code === 0, `exit ${String(abandoned.code)}: ${abandoned.stderr}`);
});

test("undici's internal Client error, raised when a cut response meets a finished handler, does not end the process", { timeout: 60_000 }, async () => {
	// The socket is cut mid-response; the request's error handler throws, so undici emits "error" on the origin Client.
	// Without the listener configureHttp puts on every Client and Pool, EventEmitter throws it and the process ends.
	const port = await server((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.write("partial");
		setTimeout(() => res.socket?.destroy(), 30);
	});
	const run = await probe([`http://127.0.0.1:${port}/cut`, "10000"], { PROBE_HANDLER_THROWS: "1" });
	assert.ok(run.alive && run.code === 0, `exit ${String(run.code)}: ${run.stderr}`);
	assert.doesNotMatch(run.stderr, /Unhandled 'error' event/);
});

test("pi's httpProxy setting sends requests through the proxy as a tunnel", { timeout: 120_000 }, async () => {
	const target = await server((_req, res) => res.end("from target"));
	// The dispatcher tunnels every request (proxyTunnel, as the coding agent sets it), so the proxy sees a CONNECT.
	const tunnels: string[] = [];
	const proxyServer = createServer((_req, res) => res.writeHead(405).end());
	proxyServer.on("connect", (req: IncomingMessage, client: Socket) => {
		tunnels.push(req.url ?? "");
		const [host, port] = (req.url ?? "").split(":");
		const upstream = connect(Number(port), host, () => {
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			upstream.pipe(client);
			client.pipe(upstream);
		});
		upstream.on("error", () => client.destroy());
		client.on("error", () => upstream.destroy());
	});
	await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
	closers.push(() => {
		proxyServer.closeAllConnections();
		proxyServer.close();
	});
	const proxy = (proxyServer.address() as AddressInfo).port;
	const run = await probe([`http://127.0.0.1:${target}/x`, "10000", `http://127.0.0.1:${proxy}`]);
	assert.equal(run.result.body, "from target", JSON.stringify(run.result));
	assert.deepEqual(tunnels, [`127.0.0.1:${target}`]);
	const direct = await probe([`http://127.0.0.1:${target}/x`, "10000"]);
	assert.equal(direct.result.body, "from target");
	assert.equal(tunnels.length, 1, "without the setting the request goes direct");
});

test("a process the program starts gets each variable the program set for its own libraries as the program was started: put back, or absent", () => {
	const own = { PI_PACKAGE_DIR: "/program/pi" };
	const env = { PI_PACKAGE_DIR: "/program/pi", PATH: "/usr/bin", SHOW_ME_HOME: "/shipped/show-me", LEFT_OUT: undefined };
	assert.deepEqual(forChildren(env, own, { PI_PACKAGE_DIR: undefined }), { PATH: "/usr/bin", SHOW_ME_HOME: "/shipped/show-me" }, "started without it: absent");
	assert.deepEqual(forChildren(env, own, { PI_PACKAGE_DIR: "/launcher/pi" }), { PATH: "/usr/bin", SHOW_ME_HOME: "/shipped/show-me", PI_PACKAGE_DIR: "/launcher/pi" }, "started with it: that value");
	assert.deepEqual(forChildren(env, {}, {}), { PI_PACKAGE_DIR: "/program/pi", PATH: "/usr/bin", SHOW_ME_HOME: "/shipped/show-me" }, "from source nothing is set, so nothing changes");
});
