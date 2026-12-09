// The RPC program on Pi Durable (rpc.ts) as the new T3 Code drives it, for a fork of a thread: T3 Code's short --fork
// process (packages/provider-pi/src/server/adapter.ts, forkSessionIntoCwd), then the new thread's own process on the
// session file it returned, while the source thread's process still runs. One store, one program, two threads.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const RPC = fileURLToPath(new URL("../src/rpc.ts", import.meta.url));
const ENGINE = fileURLToPath(new URL("./fixtures/faux-rpc-engine.ts", import.meta.url));
const STOCK = fileURLToPath(new URL("./fixtures/fake-stock-pi.ts", import.meta.url));
const roots: string[] = [];
const children: ChildProcess[] = [];
after(async () => {
	for (const child of children) child.kill("SIGKILL");
	for (const root of roots) await rm(root, { recursive: true, force: true });
});

type Json = Record<string, any>;
/** One Pi RPC process as T3 Code holds it: commands by id, responses and events read back. */
function pi(root: string, args: string[], thread?: string) {
	const child = spawn(process.execPath, [RPC, "--mode", "rpc", ...args], {
		cwd: join(root, "work"),
		env: { ...process.env, HOME: root, PI_RPC_ENGINE: ENGINE, PI_RPC_STORES: join(root, "stores"), PI_RPC_STOCK: STOCK, T3_PI_RUNTIME_MODE: "full-access", ...(thread ? { T3CODE_THREAD_ID: thread } : {}), T3_MCP_URL: "", T3_MCP_BEARER_TOKEN: "" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	children.push(child);
	let serial = 0;
	let rest = "";
	let errors = "";
	const waiting = new Map<string, (record: Json) => void>();
	const events: Json[] = [];
	const eventWaiters: { test: (event: Json) => boolean; done: (event: Json) => void }[] = [];
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => (errors += chunk));
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		rest += chunk;
		for (let at = rest.indexOf("\n"); at >= 0; at = rest.indexOf("\n")) {
			const record = JSON.parse(rest.slice(0, at)) as Json;
			rest = rest.slice(at + 1);
			if (record.type === "response" && waiting.has(record.id)) {
				waiting.get(record.id)!(record);
				waiting.delete(record.id);
				continue;
			}
			events.push(record);
			for (const waiter of [...eventWaiters]) if (waiter.test(record)) {
				eventWaiters.splice(eventWaiters.indexOf(waiter), 1);
				waiter.done(record);
			}
		}
	});
	const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
	const send = (command: Json): Promise<Json> =>
		new Promise((resolve) => {
			const id = `t${++serial}`;
			waiting.set(id, resolve);
			child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
		});
	const event = (test: (event: Json) => boolean) => new Promise<Json>((done) => eventWaiters.push({ test, done }));
	/** A prompt, answered: resolves at the run's end. */
	const turn = async (message: string) => {
		const ended = event((record) => record.type === "agent_end");
		const sent = await send({ type: "prompt", message });
		assert.equal(sent.success, true, `${JSON.stringify(sent)}\n${errors}`);
		await ended;
	};
	return { child, send, turn, exited, errors: () => errors, stop: () => child.stdin.end() };
}
const userTexts = (entries: Json[]) => entries.filter((line) => line.type === "message" && line.message?.role === "user").map((line) => (Array.isArray(line.message.content) ? line.message.content.map((part: Json) => part.text ?? "").join("") : String(line.message.content)));

test("a side chat of a Pi Durable thread in the new T3 Code: the --fork process writes the fork's session file; the new thread's process makes the fork in the source's store on the source's running program; each thread shows its own turns; when the source stops, the fork's process goes on with a program of its own", async () => {
	const root = await mkdtemp(join(tmpdir(), "rpc-fork-test-"));
	roots.push(root);
	const { mkdirSync } = await import("node:fs");
	mkdirSync(join(root, "work"), { recursive: true });

	// The source thread: one turn.
	const source = pi(root, [], "source-thread");
	await source.turn("hello");
	const sourceFile = (await source.send({ type: "get_state" })).data.sessionFile as string;
	assert.deepEqual(userTexts((await source.send({ type: "get_entries" })).data.entries), ["hello"]);

	// T3 Code's short --fork process: get_state names a new file; no store is touched.
	const short = pi(root, ["--fork", sourceFile, "--offline", "--no-extensions", "--no-tools"]);
	const state = await short.send({ type: "get_state" });
	assert.equal(state.success, true, JSON.stringify(state));
	const forkFile = state.data.sessionFile as string;
	assert.notEqual(forkFile, sourceFile);
	short.stop();
	assert.equal(await short.exited, 0);
	const forkLines = readFileSync(forkFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Json);
	assert.equal(forkLines[0].parentSession, sourceFile);
	assert.deepEqual(userTexts(forkLines), ["hello"], "the new file starts with the source's turns");
	const pending = forkLines.at(-1)!;
	assert.equal(pending.customType, "pi-durable.binding");
	assert.equal(pending.data.conversationId, null);
	assert.equal(pending.data.forkOf.conversationId, 1);
	assert.deepEqual(readdirSync(join(root, "stores")).filter((name) => !name.endsWith(".log")), ["pi-source-thread"], "no new store");

	// The side chat's own process, while the source's still runs: the fork is made in the source's store.
	const side = pi(root, ["--session", forkFile], "side-thread");
	await side.turn("side question");
	const log = readFileSync(join(root, "stores", "pi-side-thread.rpc.log"), "utf8");
	assert.match(log, /on its control socket/, "the side chat reached the source's program");
	assert.match(log, /forked conversation 1 at entry \d+ for pi-side-thread: conversation \d+ of/);
	assert.deepEqual(userTexts((await side.send({ type: "get_entries" })).data.entries), ["hello", "side question"]);
	assert.deepEqual(userTexts((await source.send({ type: "get_entries" })).data.entries), ["hello"], "the source shows only its own turns");
	await source.turn("source again");
	assert.deepEqual(userTexts((await side.send({ type: "get_entries" })).data.entries), ["hello", "side question"]);
	assert.deepEqual(readdirSync(join(root, "stores")).filter((name) => !name.endsWith(".log")), ["pi-source-thread"], "still one store");

	// Fork into new thread at a turn: T3 Code reads the entries and names the user message to leave out.
	const atTurn = pi(root, ["--fork", sourceFile, "--offline", "--no-extensions", "--no-tools"]);
	const sourceEntries = (await atTurn.send({ type: "get_entries" })).data.entries as Json[];
	const again = sourceEntries.find((line) => line.type === "message" && line.message?.role === "user" && userTexts([line])[0] === "source again")!;
	assert.equal((await atTurn.send({ type: "fork", entryId: again.id })).data.cancelled, false);
	const turnFile = (await atTurn.send({ type: "get_state" })).data.sessionFile as string;
	atTurn.stop();
	await atTurn.exited;
	const third = pi(root, ["--session", turnFile], "third-thread");
	assert.deepEqual(userTexts((await third.send({ type: "get_entries" })).data.entries), ["hello"], "the fork ends before the turn left out");
	await third.turn("third question");
	assert.deepEqual(userTexts((await third.send({ type: "get_entries" })).data.entries), ["hello", "third question"]);
	third.stop();
	assert.equal(await third.exited, 0, third.errors());

	// The source's process stops (T3 Code stops an idle thread's process): the side chat goes on.
	source.stop();
	await source.exited;
	await side.turn("after the source stopped");
	assert.deepEqual(userTexts((await side.send({ type: "get_entries" })).data.entries), ["hello", "side question", "after the source stopped"]);
	side.stop();
	assert.equal(await side.exited, 0, side.errors());
	assert.ok(!existsSync(join(root, "stores", "pi-side-thread")), "the side chat never made a store of its own");
});
