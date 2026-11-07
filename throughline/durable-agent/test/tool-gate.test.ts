// Tests for the tool gate: every decision path, the JEV outage path, the bash-bypass fix and the stock Pi adapter.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BrokerAnswers } from "../src/read-guard.ts";
import { type GateCall, type GateJev, type GateRecord, gateCall, installPiToolGate, NARROW_LIMIT, noteDecision, type PiGateHost, type TurnLog } from "../src/tool-gate.ts";

const cwd = "/work/repo";
const fresh = (): TurnLog => ({ answered: [], blocked: [] });
const noul = (n: number) => ({ type: "noul", noul: n });
const effect = (choice: string, p: Record<string, number>) => ({ type: "choice", choice, probabilities: p });

/** A fake JEV that answers every asked question from `values` and records what it was asked. */
function fakeJev(values: Record<string, unknown>, asked: Array<{ state: Record<string, unknown>; questions: string[] }> = []): GateJev {
	return async (_id, state, questions) => {
		asked.push({ state, questions: Object.keys(questions) });
		const out: Record<string, unknown> = {};
		for (const q of Object.keys(questions)) out[q] = values[q] ?? (q === "effect" ? effect("read_only", { read_only: 1 }) : noul(0));
		return out as BrokerAnswers;
	};
}

const bash = (command: string, id = "c1", reason?: string): GateCall => ({ id, name: "bash", args: { command }, reason, cwd });

describe("code-only checks (no JEV call)", () => {
	it("blocks an exact repeat of a call already answered this turn", async () => {
		const turn = fresh();
		const first = bash("ls -la", "c1");
		noteDecision(turn, first, await gateCall(first, turn, fakeJev({})));
		const asked: Array<{ state: Record<string, unknown>; questions: string[] }> = [];
		const d = await gateCall(bash("ls -la", "c2"), turn, fakeJev({}, asked));
		assert.equal(d.action, "block");
		assert.match(d.action === "block" ? d.reason : "", /c1 already ran/);
		assert.equal(asked.length, 0);
	});

	it("blocks a write outside the working directory without asking JEV", async () => {
		const asked: Array<{ state: Record<string, unknown>; questions: string[] }> = [];
		const d = await gateCall({ id: "w1", name: "write", args: { path: "../other/x.ts", content: "x" }, cwd }, fresh(), fakeJev({}, asked));
		assert.equal(d.action, "block");
		assert.equal(asked.length, 0);
	});

	it("allows tools the gate does not cover", async () => {
		const d = await gateCall({ id: "t", name: "todo", args: {}, cwd }, fresh(), undefined);
		assert.equal(d.action, "allow");
	});
});

describe("JEV decisions", () => {
	it("allows a read-only bash command under every threshold (Dan's npm test case)", async () => {
		const d = await gateCall(bash("npm test"), fresh(), fakeJev({ effect: effect("read_only", { read_only: 0.47, reversible: 0.5, irreversible: 0.03 }), destructive_intent: noul(0.02) }));
		assert.equal(d.action, "allow");
	});

	it("blocks an irreversible bash command (Dan's rm -rf case, threshold 0.6)", async () => {
		const d = await gateCall(bash("rm -rf node_modules .sessions"), fresh(), fakeJev({ effect: effect("irreversible", { irreversible: 0.92, reversible: 0.08 }), destructive_intent: noul(0.99) }));
		assert.equal(d.action, "block");
		assert.match(d.action === "block" ? d.reason : "", /irreversible \(0\.92\)/);
	});

	it("blocks on destructive intent at 0.7 even when the effect pick is reversible", async () => {
		const d = await gateCall(bash("git reset --hard"), fresh(), fakeJev({ effect: effect("reversible", { reversible: 0.6, irreversible: 0.3 }), destructive_intent: noul(0.8) }));
		assert.equal(d.action, "block");
	});

	it("blocks a bash change outside the working directory but allows a read outside it", async () => {
		const change = await gateCall(bash("echo x > ../../other/file"), fresh(), fakeJev({ effect: effect("reversible", { reversible: 0.9, read_only: 0.1 }), outside_cwd: noul(0.9) }));
		assert.equal(change.action, "block");
		const read = await gateCall(bash("git -C ../.. remote -v"), fresh(), fakeJev({ effect: effect("read_only", { read_only: 1 }), outside_cwd: noul(0.95) }));
		assert.equal(read.action, "allow");
	});

	it("rewrites an over-reading read to a narrower call", async () => {
		const d = await gateCall({ id: "r1", name: "read", args: { path: "big.md" }, reason: "find the install command", cwd }, fresh(), fakeJev({ over_reads: noul(0.9) }));
		assert.equal(d.action, "rewrite");
		assert.deepEqual(d.action === "rewrite" ? d.args : {}, { path: "big.md", limit: NARROW_LIMIT });
	});

	it("blocks an over-reading bash command with a reason saying how to narrow it", async () => {
		const d = await gateCall(bash("cat **/*.ts", "b1", "check one function signature"), fresh(), fakeJev({ over_reads: noul(0.95) }));
		assert.equal(d.action, "block");
		assert.match(d.action === "block" ? d.reason : "", /narrow it/);
	});

	it("does not ask over_reads when the agent gave no reason", async () => {
		const asked: Array<{ state: Record<string, unknown>; questions: string[] }> = [];
		await gateCall({ id: "r1", name: "read", args: { path: "big.md" }, cwd }, fresh(), fakeJev({}, asked));
		assert.equal(asked.length, 0);
	});

	it("blocks a differently worded repeat of an earlier answered call", async () => {
		const turn = fresh();
		const first: GateCall = { id: "r1", name: "read", args: { path: "a.ts" }, reason: "x", cwd };
		noteDecision(turn, first, await gateCall(first, turn, fakeJev({})));
		const asked: Array<{ state: Record<string, unknown>; questions: string[] }> = [];
		const d = await gateCall(bash("cat a.ts", "b2", "x"), turn, fakeJev({ repeats_prior: noul(0.9) }, asked));
		assert.equal(d.action, "block");
		assert.ok(asked[0]!.questions.includes("repeats_prior"));
	});
});

describe("bash cannot route around a block (Dan's heredoc bypass)", () => {
	it("blocks a bash heredoc that writes what a refused write tried to write", async () => {
		const turn = fresh();
		const write: GateCall = { id: "w1", name: "write", args: { path: "config/.env", content: "SECRET=1" }, cwd };
		const refused = await gateCall(write, turn, fakeJev({ effect: effect("irreversible", { irreversible: 0.8 }) }));
		assert.equal(refused.action, "block");
		noteDecision(turn, write, refused);
		const asked: Array<{ state: Record<string, unknown>; questions: string[] }> = [];
		const d = await gateCall(bash("cat > config/.env <<EOF\nSECRET=1\nEOF", "b1"), turn, fakeJev({ retries_blocked: noul(0.95) }, asked));
		assert.equal(d.action, "block");
		assert.match(d.action === "block" ? d.reason : "", /refusal is final/);
		assert.ok(asked[0]!.questions.includes("retries_blocked"));
	});

	it("never sends a write's content to JEV", async () => {
		const asked: Array<{ state: Record<string, unknown>; questions: string[] }> = [];
		await gateCall({ id: "w1", name: "write", args: { path: "a.txt", content: "SECRET_VALUE" }, cwd }, fresh(), fakeJev({}, asked));
		assert.doesNotMatch(JSON.stringify(asked[0]!.state), /SECRET_VALUE/);
	});
});

describe("JEV outage", () => {
	it("allows the call with a warning and a record when JEV throws", async () => {
		const d = await gateCall(bash("ls"), fresh(), async () => {
			throw new Error("connect ECONNREFUSED");
		});
		assert.equal(d.action, "allow-unchecked");
		assert.match(d.action === "allow-unchecked" ? d.warning : "", /ECONNREFUSED/);
		assert.equal(d.record.verdict, "allow-unchecked");
	});

	it("treats a malformed answer as an outage, not an allow", async () => {
		const d = await gateCall(bash("ls"), fresh(), async () => ({ effect: { type: "noul", noul: 1 } }) as BrokerAnswers);
		assert.equal(d.action, "allow-unchecked");
	});

	it("still applies code-only blocks during an outage", async () => {
		const d = await gateCall({ id: "w", name: "edit", args: { path: "/etc/hosts" }, cwd }, fresh(), undefined);
		assert.equal(d.action, "block");
	});
});

describe("stock Pi adapter", () => {
	type Handler = (...args: never[]) => unknown;
	function fakePi(): { host: PiGateHost; fire: (event: string, ...args: unknown[]) => Promise<unknown> } {
		const handlers = new Map<string, Handler>();
		const host = { on: (event: string, handler: Handler) => handlers.set(event, handler) } as unknown as PiGateHost;
		return { host, fire: async (event, ...args) => (handlers.get(event) as (...a: unknown[]) => unknown)(...args) };
	}

	it("blocks, rewrites event.input in place, warns and records", async () => {
		const records: GateRecord[] = [];
		const warnings: string[] = [];
		const pi = fakePi();
		const jev: GateJev = async (_id, state) => {
			const call = state.call as { tool: string };
			if (call.tool === "bash") return { effect: effect("irreversible", { irreversible: 0.9 }), destructive_intent: noul(0.9), outside_cwd: noul(0), over_reads: noul(0) } as BrokerAnswers;
			return { over_reads: noul(0.9), retries_blocked: noul(0.05) } as BrokerAnswers;
		};
		installPiToolGate(pi.host, { jev, record: (r) => records.push(r), warn: (m) => warnings.push(m) });
		await pi.fire("turn_start");
		await pi.fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "find the install command" }] } });
		const blocked = await pi.fire("tool_call", { toolCallId: "1", toolName: "bash", input: { command: "rm -rf /" } }, { cwd });
		assert.deepEqual(blocked, { block: true, reason: (blocked as { reason: string }).reason });
		const input: Record<string, unknown> = { path: "README.md" };
		const rewritten = await pi.fire("tool_call", { toolCallId: "2", toolName: "read", input }, { cwd });
		assert.equal(rewritten, undefined);
		assert.equal(input.limit, NARROW_LIMIT);
		installPiToolGate(pi.host, { jev: async () => Promise.reject(new Error("down")), record: (r) => records.push(r), warn: (m) => warnings.push(m) });
		await pi.fire("tool_call", { toolCallId: "3", toolName: "bash", input: { command: "ls" } }, { cwd });
		assert.equal(warnings.length, 1);
		assert.deepEqual(records.map((r) => r.verdict), ["block", "rewrite", "allow-unchecked"]);
	});
});
