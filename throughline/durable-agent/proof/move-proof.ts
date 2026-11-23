// The proof, with a real model, of how a ship moves every Pi agent onto the build it shipped (Nov 23, 2026). The ship
// sends SIGUSR2 to every agent program started before it; a built program closes between turns (program.ts,
// closeBetweenTurns), and a program built before that handler is ended by the signal and started again.
//
// The harness plays ThroughLine's Pi adapter as apps/server/src/throughline/pi/durable/adapter.ts does: on exit 0 it
// waits and starts the program at the next turn; on any other stop it starts it again on the same store and waits for
// the same submission, counting restarts against the same limit of 5. A "ship" copies the second build's main.mjs over
// the first in the shipped folder, as Ship Warden's window copies, then sends the signal.
//
//   node proof/move-proof.ts <build v1 folder> <build v2 folder> <old program entry> <run dir> <evidence dir> [model]
//
// Five outcomes, each recorded in results.json for the lane tool to decide:
//   idle         an idle agent closes and its next turn runs on the new build
//   inTurn       an agent in a turn finishes it uncut, then closes; its next turn runs on the new build
//   approval     an agent waiting on an approval keeps it pending and answerable; after the answer it finishes and closes
//   noHandler    a program built before the handler is ended by the signal, started again once, and resumes its turn
//   noHandlerApproval  the same, while it waits on an approval: asked again after the restart, answerable, runs once
//   manyShips    seven ships in a row: an attached agent never stops non-zero, so it never nears the restart limit

import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { type AgentProgram, startProgram } from "../src/client.ts";

type Json = Record<string, any>;
const [v1, v2, oldEntry, runDir, evidenceDir, model = "anthropic/claude-opus-5-5"] = process.argv.slice(2) as [string, string, string, string, string, string?];
const MAX_RESTARTS = 5;
const log: string[] = [];
const note = (line: string) => {
	const stamped = `${new Date().toISOString()} ${line}`;
	log.push(stamped);
	process.stdout.write(`${stamped}\n`);
};
mkdirSync(evidenceDir, { recursive: true });
const shipped = join(runDir, "tier2");
cpSync(v1, shipped, { recursive: true });
const SHIPPED_ENTRY = join(shipped, "main.mjs");
const ship = (from: string) => copyFileSync(join(from, "main.mjs"), SHIPPED_ENTRY);

/** One ThroughLine thread: its program, restarted as the adapter restarts it. */
class Thread {
	program: AgentProgram | null = null;
	restarts = 0;
	readonly exits: { code: number | null; signal: string | null; at: string }[] = [];
	view: Json | undefined;
	failed: string | undefined;
	readonly questions: Json[] = [];
	readonly name: string;
	readonly store: string;
	readonly cwd: string;
	entry: string;
	readonly runtimeMode: string;
	constructor(name: string, store: string, cwd: string, entry: string, runtimeMode = "full-access") {
		this.name = name;
		this.store = store;
		this.cwd = cwd;
		this.entry = entry;
		this.runtimeMode = runtimeMode;
		mkdirSync(cwd, { recursive: true });
	}
	async start(): Promise<AgentProgram> {
		const program = startProgram(process.execPath, [this.entry, "--store", this.store, "--agent", this.name, "--cwd", this.cwd, "--model", model], { env: process.env });
		this.program = program;
		await program.hello;
		program.onView((view) => (this.view = view.value as Json));
		program.onQuestion((question) => this.questions.push(question));
		const root = await program.root();
		await program.call("watch", { conversationId: root });
		await program.call("configure", { conversationId: root, runtimeMode: this.runtimeMode });
		void program.exited.then((code) => this.exited(program, code));
		return program;
	}
	private exited(program: AgentProgram, code: number | null): void {
		if (this.program !== program) return;
		const signal = (program.child as unknown as { signalCode: string | null }).signalCode;
		this.exits.push({ code, signal, at: new Date().toISOString() });
		if (code === 0) {
			this.program = null; // "Exit 0 is a close … the next turn reconnects."
			return;
		}
		if (this.restarts++ >= MAX_RESTARTS) {
			this.failed = `stopped ${MAX_RESTARTS + 1} times in a row and was not started again`;
			this.program = null;
			return;
		}
		void this.start();
	}
	/** The submission's settled status, waiting again on each restarted program, as the adapter does. */
	async settle(submissionId: number): Promise<string> {
		for (;;) {
			const program = this.program;
			if (program === null) throw new Error(`${this.name}: no program (${this.failed ?? "closed"}) while a turn was open`);
			try {
				return String(((await program.call("wait", { submissionId })) as Json).status);
			} catch {
				await new Promise((resolve) => setTimeout(resolve, 300));
			}
		}
	}
	async submit(content: string, requestId: string): Promise<number> {
		const program = this.program ?? (await this.start());
		return ((await program.call("submit", { conversationId: await program.root(), requestId, content })) as { submissionId: number }).submissionId;
	}
	async turn(content: string, requestId: string): Promise<string> {
		return this.settle(await this.submit(content, requestId));
	}
	signal(): void {
		this.program?.child.kill("SIGUSR2");
	}
	async status(): Promise<Json | null> {
		const owner = JSON.parse(readFileSync(join(this.store, "owner.lock"), "utf8")) as Json;
		if (!owner.reads?.socket) return null;
		return await new Promise<Json | null>((resolve) => {
			const client = connect(owner.reads.socket);
			let data = "";
			client.setEncoding("utf8");
			client.on("connect", () => client.write(`${JSON.stringify({ kind: "call", id: "m", method: "status", params: {} })}\n`));
			client.on("data", (chunk: string) => (data += chunk));
			client.on("error", () => resolve(null));
			client.on("close", () => resolve(((JSON.parse(data.trim() || "null") as Json | null)?.value as Json) ?? null));
		});
	}
	async build(): Promise<string | null> {
		return ((await this.status())?.program?.build?.commit as string | undefined) ?? null;
	}
	async entries(): Promise<Json[]> {
		const program = this.program ?? (await this.start());
		return ((await program.call("entries", { conversationId: await program.root(), limit: 1000, order: "ascending" })) as { items: Json[] }).items;
	}
	async closed(timeoutMs = 60_000): Promise<boolean> {
		const until = Date.now() + timeoutMs;
		while (this.program !== null && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
		return this.program === null;
	}
	async drain(): Promise<void> {
		const program = this.program;
		if (program === null) return;
		this.program = null;
		await program.call("drain").catch(() => undefined);
		await program.exited;
	}
}

const partialText = (view: Json | undefined) =>
	((view?.docs?.["pi.live"]?.generation?.message?.content ?? []) as Json[]).filter((c) => c.type === "text").map((c) => String(c.text)).join("");
const stopReasons = (entries: Json[]) => entries.map((e) => (e.model ?? [])[0]).filter((m: Json | undefined) => m?.role === "assistant").map((m: Json) => m.stopReason);
async function until(what: string, test: () => boolean | Promise<boolean>, timeoutMs = 120_000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (!(await test())) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

const results: Json = { model, v1, v2, oldEntry, startedAt: new Date().toISOString() };
const buildOf = (folder: string) => (JSON.parse(readFileSync(join(folder, "Build-Record.json"), "utf8")) as { commit: string }).commit;
const [b1, b2] = [buildOf(v1), buildOf(v2)];

// ── idle ─────────────────────────────────────────────────────────────────────────────────────────────
{
	ship(v1);
	const t = new Thread("move-idle", join(runDir, "idle-store"), join(runDir, "idle-cwd"), SHIPPED_ENTRY);
	const first = await t.turn("Reply with the single word: ready", "idle-1");
	const before = await t.build();
	ship(v2);
	t.signal();
	const closed = await t.closed(10_000);
	const next = await t.turn("Reply with the single word: again", "idle-2");
	results.idle = { first, before, closedOnSignal: closed, exits: [...t.exits], next, after: await t.build(), restarts: t.restarts };
	note(`idle: closed ${closed}, build ${before} → ${results.idle.after}, restarts ${t.restarts}`);
	await t.drain();
}

// ── in a turn ───────────────────────────────────────────────────────────────────────────────────────
{
	ship(v1);
	const t = new Thread("move-in-turn", join(runDir, "turn-store"), join(runDir, "turn-cwd"), SHIPPED_ENTRY);
	await t.start();
	const submissionId = await t.submit("Without using any tool, count from 1 to 120, one number per line, each followed by one English word.", "turn-1");
	await until("the answer to stream", () => partialText(t.view).length > 200);
	ship(v2);
	t.signal();
	await new Promise((resolve) => setTimeout(resolve, 1500));
	const aliveAfterSignal = t.program !== null;
	const status = await t.settle(submissionId);
	const closedAfterTurn = await t.closed(30_000);
	const reasons = stopReasons(await t.entries());
	const next = await t.turn("Reply with the single word: next", "turn-2");
	results.inTurn = { aliveAfterSignal, status, closedAfterTurn, stopReasons: reasons, exits: [...t.exits], next, after: await t.build(), restarts: t.restarts };
	note(`in turn: alive after signal ${aliveAfterSignal}, turn ${status}, closed after ${closedAfterTurn}, next on ${results.inTurn.after}`);
	await t.drain();
}

// ── waiting on an approval ──────────────────────────────────────────────────────────────────────────
{
	ship(v1);
	const t = new Thread("move-approval", join(runDir, "approval-store"), join(runDir, "approval-cwd"), SHIPPED_ENTRY, "approval-required");
	await t.start();
	const submissionId = await t.submit("Use the bash tool exactly once to run: echo APPROVED >> approval.txt\nThen reply with the single word: done", "approval-1");
	await until("the approval question", () => t.questions.length > 0);
	ship(v2);
	t.signal();
	await new Promise((resolve) => setTimeout(resolve, 3000));
	const aliveWhileWaiting = t.program !== null;
	const waiting = ((await t.status())?.waiting ?? []) as Json[];
	const answered = await t.program!.call("answer", { key: t.questions[0]!.key, answer: "accept" });
	const status = await t.settle(submissionId);
	const closedAfterTurn = await t.closed(30_000);
	const file = existsSync(join(t.cwd, "approval.txt")) ? readFileSync(join(t.cwd, "approval.txt"), "utf8").split("\n").filter(Boolean) : [];
	const next = await t.turn("Reply with the single word: next", "approval-2");
	results.approval = { aliveWhileWaiting, waiting, answered, status, closedAfterTurn, file, exits: [...t.exits], next, after: await t.build(), restarts: t.restarts };
	note(`approval: alive while waiting ${aliveWhileWaiting}, waiting ${waiting.length}, turn ${status}, closed after ${closedAfterTurn}`);
	await t.drain();
}

// ── a program built before the handler (skipped, "-", once no old tree is left to start one from) ─────
if (oldEntry !== "-") {
	ship(v2);
	const t = new Thread("move-no-handler", join(runDir, "old-store"), join(runDir, "old-cwd"), oldEntry);
	await t.start();
	const submissionId = await t.submit("Without using any tool, count from 1 to 120, one number per line, each followed by one English word.", "old-1");
	await until("the answer to stream", () => partialText(t.view).length > 200);
	t.entry = SHIPPED_ENTRY; // the launcher starts the shipped build from now on
	t.signal();
	const status = await t.settle(submissionId);
	const reasons = stopReasons(await t.entries());
	results.noHandler = { status, stopReasons: reasons, exits: [...t.exits], restarts: t.restarts, after: await t.build(), failed: t.failed ?? null };
	note(`no handler: exits ${JSON.stringify(t.exits)}, turn ${status}, restarts ${t.restarts}, now on ${results.noHandler.after}`);
	await t.drain();
}

// ── a program built before the handler, waiting on an approval (the first switch, Nov 23, 2026) ──────────
// The signal ends it; it is started again on the shipped build on the same store; Pi Durable resumes the turn, the
// approval is asked again and still answerable, and the tool runs exactly once.
if (oldEntry !== "-") {
	ship(v2);
	const t = new Thread("move-no-handler-approval", join(runDir, "old-approval-store"), join(runDir, "old-approval-cwd"), oldEntry, "approval-required");
	await t.start();
	const submissionId = await t.submit("Use the bash tool exactly once to run: echo APPROVED >> approval.txt\nThen reply with the single word: done", "old-approval-1");
	await until("the approval question", () => t.questions.length > 0);
	const askedBefore = t.questions.length;
	t.entry = SHIPPED_ENTRY; // the launcher starts the shipped build from now on
	t.signal();
	await until("the program to be started again", () => t.restarts > 0 && t.program !== null, 60_000);
	await until("the approval to be asked again by the restarted program", () => t.questions.length > askedBefore, 120_000);
	const waiting = ((await t.status())?.waiting ?? []) as Json[];
	const question = t.questions.at(-1)!;
	const answered = await t.program!.call("answer", { key: question.key, answer: "accept" });
	const status = await t.settle(submissionId);
	const file = existsSync(join(t.cwd, "approval.txt")) ? readFileSync(join(t.cwd, "approval.txt"), "utf8").split("\n").filter(Boolean) : [];
	results.noHandlerApproval = { askedBefore, askedAfter: t.questions.length - askedBefore, waiting, answered, status, file, exits: [...t.exits], restarts: t.restarts, after: await t.build(), failed: t.failed ?? null };
	note(`no handler, approval: exits ${JSON.stringify(t.exits)}, asked again ${results.noHandlerApproval.askedAfter}, waiting ${waiting.length}, turn ${status}, file ${JSON.stringify(file)}, now on ${results.noHandlerApproval.after}`);
	await t.drain();
}

// ── seven ships in a row ───────────────────────────────────────────────────────────────────────────
{
	ship(v1);
	const t = new Thread("move-many", join(runDir, "many-store"), join(runDir, "many-cwd"), SHIPPED_ENTRY);
	const builds: (string | null)[] = [];
	for (let n = 1; n <= 7; n++) {
		await t.turn(`Reply with the single word: ship${n}`, `many-${n}`);
		ship(n % 2 === 1 ? v2 : v1);
		t.signal();
		await t.closed(10_000);
		builds.push(null);
	}
	await t.turn("Reply with the single word: last", "many-last");
	builds[6] = await t.build();
	results.manyShips = { ships: 7, exits: [...t.exits], restarts: t.restarts, failed: t.failed ?? null, lastBuild: builds[6] };
	note(`seven ships: exits ${t.exits.map((e) => e.code).join(",")}, restarts ${t.restarts}`);
	await t.drain();
}

results.builds = { v1: b1, v2: b2 };
results.finishedAt = new Date().toISOString();
writeFileSync(join(evidenceDir, "move-results.json"), `${JSON.stringify(results, null, 2)}\n`);
writeFileSync(join(evidenceDir, "move-log.txt"), `${log.join("\n")}\n`);
note(`results written to ${join(evidenceDir, "move-results.json")}`);
