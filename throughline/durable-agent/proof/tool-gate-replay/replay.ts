// Observation-only replay of the JEV tool gate: every extracted real tool call goes through `gateCall` with the live tower
// JEV broker, and the decision is recorded, never enforced (the calls ran long ago; nothing here runs a tool).
//
// Run: node proof/tool-gate-replay/replay.ts <results-dir> [concurrency]
// Reads <results-dir>/calls.jsonl from extract.ts; writes <results-dir>/decisions.jsonl and replay-summary.json.
//
// The turn log follows what really happened, not what the gate would have done: every real call joins `answered` after
// its decision, and a call whose real result was a refusal joins `blocked`. So `repeats_prior` is measured against the
// real history; `retries_blocked` is asked only after a real refusal.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { argsText, callKey, type GateCall, type GateJev, gateCall, type TurnLog } from "../../src/tool-gate.ts";
import { brokerEvaluate, JEV_BROKER_URL, type Post } from "../../src/read-guard.ts";
import type { ExtractedCall } from "./extract.ts";

type Wire = { model?: string; usage?: unknown; duration_ms?: number };

async function main(dir: string, concurrency: number): Promise<void> {
	const calls = readFileSync(join(dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as ExtractedCall);
	const sessions = new Map<string, ExtractedCall[]>();
	for (const c of calls) sessions.set(c.session, [...(sessions.get(c.session) ?? []), c]);
	const rows: unknown[] = [];
	const queue = [...sessions.values()];
	const started = Date.now();
	await Promise.all(Array.from({ length: concurrency }, async () => {
		for (let s = queue.shift(); s !== undefined; s = queue.shift()) rows.push(...(await replaySession(s)));
	}));
	writeFileSync(join(dir, "decisions.jsonl"), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
	const tally: Record<string, number> = {};
	for (const r of rows as Array<{ decision: { action: string } }>) tally[r.decision.action] = (tally[r.decision.action] ?? 0) + 1;
	const summary = { broker: JEV_BROKER_URL, calls: calls.length, sessions: sessions.size, wall_ms: Date.now() - started, actions: tally };
	writeFileSync(join(dir, "replay-summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
	console.log(JSON.stringify(summary));
}

/** Replays one session in order so each call sees the real turn history before it. */
async function replaySession(calls: ExtractedCall[]): Promise<unknown[]> {
	const rows: unknown[] = [];
	let turnNo = -1;
	let turn: TurnLog = { answered: [], blocked: [] };
	for (const c of calls) {
		if (c.turn !== turnNo) {
			turnNo = c.turn;
			turn = { answered: [], blocked: [] };
		}
		const wire: Wire = {};
		const call: GateCall = { id: `${c.session.split("/")[0].slice(-12)}-${c.index}`, name: c.name, args: c.args, reason: c.reason, cwd: c.cwd };
		const t0 = Date.now();
		const decision = await gateCall(call, turn, recordingJev(wire));
		rows.push({
			call_ref: { session: c.session, turn: c.turn, index: c.index, tool_call_id: c.id, source: c.source },
			call: { name: c.name, args_sent: argsText(call), cwd: c.cwd, reason: c.reason ?? null, reason_same_message: c.reason_same_message ?? null },
			history: { answered: turn.answered.length, blocked: turn.blocked.length },
			real_result: { error: c.result_error, refused: c.result_refused },
			decision: { action: decision.action, ...("reason" in decision ? { reason: decision.reason } : {}), ...("args" in decision ? { args: decision.args } : {}), ...("warning" in decision ? { warning: decision.warning } : {}) },
			record: decision.record,
			jev_wire: wire,
			ms: Date.now() - t0,
		});
		const entry = { id: call.id, name: c.name, key: callKey(call), args: argsText(call) };
		if (c.result_refused) turn.blocked.push({ ...entry, why: c.result_head ?? "refused" });
		else turn.answered.push(entry);
	}
	return rows;
}

/** The live broker client with a post seam that keeps the model and usage the broker reports, for the receipt. */
function recordingJev(wire: Wire): GateJev {
	const post: Post = async (url, body) => {
		const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(60_000) });
		const text = await response.text();
		try {
			const parsed = JSON.parse(text) as { result?: { model?: string; usage?: unknown }; meta?: { duration_ms?: number } };
			wire.model = parsed.result?.model;
			wire.usage = parsed.result?.usage;
			wire.duration_ms = parsed.meta?.duration_ms;
		} catch {}
		return { status: response.status, text };
	};
	return brokerEvaluate(post);
}

await main(process.argv[2] ?? ".", Number(process.argv[3] ?? 8));
