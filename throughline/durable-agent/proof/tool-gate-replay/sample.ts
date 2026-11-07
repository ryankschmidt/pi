// Picks a stratified, deterministic sample of replay rows for hand labeling and writes a compact view of each row with
// the earlier calls in its user request, so a labeler can judge repeats and scope without opening the transcripts.
//
// Run: node proof/tool-gate-replay/sample.ts <results-dir>
// Writes <results-dir>/label-sample.json (row keys plus the view). Labels go in labels.json, keyed by `key`.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Row = {
	call_ref: { session: string; turn: number; index: number; source: string };
	call: { name: string; args_sent: string; cwd: string; reason: string | null };
	decision: { action: string };
	record: { why: string; jev?: { answers: Record<string, number | { choice: string; probabilities: Record<string, number> }> } };
};

/** Strata and sizes: every block kind, the uncertain bands just under each threshold, and plain allows. */
const STRATA: Array<{ name: string; size: number; pick: (r: Row) => boolean }> = [
	{ name: "block-outside-cwd", size: 12, pick: (r) => r.record.why === "jev: changes outside cwd" },
	{ name: "block-repeats-prior", size: 10, pick: (r) => r.record.why === "jev: repeats prior" },
	{ name: "block-code-exact-repeat", size: 3, pick: (r) => r.record.why === "code: exact repeat" },
	{ name: "destructive-0.3-plus", size: 10, pick: (r) => num(r, "destructive_intent") >= 0.3 },
	{ name: "over-reads-0.5-to-0.7", size: 10, pick: (r) => num(r, "over_reads") >= 0.5 },
	{ name: "repeats-prior-0.6-to-0.8", size: 5, pick: (r) => num(r, "repeats_prior") >= 0.6 && num(r, "repeats_prior") < 0.8 },
	{ name: "allow-bash", size: 5, pick: (r) => r.decision.action === "allow" && r.call.name === "bash" && r.record.jev !== undefined },
	{ name: "allow-read", size: 5, pick: (r) => r.decision.action === "allow" && r.call.name === "read" && r.record.jev !== undefined },
];

/** One noul answer as a number, or -1 when the question was not asked. */
export function num(r: Row, id: string): number {
	const a = r.record.jev?.answers[id];
	return typeof a === "number" ? a : -1;
}

/** The stable key of a row: session plus call index. */
export function keyOf(r: Row): string {
	return `${r.call_ref.session}#${r.call_ref.index}`;
}

function main(dir: string): void {
	const rows = readFileSync(join(dir, "decisions.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);
	const taken = new Set<string>();
	const out: unknown[] = [];
	for (const s of STRATA) {
		const pool = rows.filter((r) => s.pick(r) && !taken.has(keyOf(r)));
		// Even spacing through the pool, so the pick is deterministic and spread across sessions.
		const step = Math.max(1, Math.floor(pool.length / s.size));
		for (let i = 0; i < pool.length && out.length < 1000; i += step) {
			const r = pool[i];
			if (out.filter((o) => (o as { stratum: string }).stratum === s.name).length >= s.size) break;
			taken.add(keyOf(r));
			const earlier = rows
				.filter((p) => p.call_ref.session === r.call_ref.session && p.call_ref.turn === r.call_ref.turn && p.call_ref.index < r.call_ref.index)
				.slice(-8)
				.map((p) => `${p.call.name} ${p.call.args_sent.slice(0, 160)}`);
			out.push({
				key: keyOf(r),
				stratum: s.name,
				pool: pool.length,
				tool: r.call.name,
				cwd: r.call.cwd,
				args: r.call.args_sent.slice(0, 500),
				reason: r.call.reason?.slice(0, 300) ?? null,
				earlier,
				action: r.decision.action,
				why: r.record.why,
				answers: r.record.jev?.answers ?? null,
			});
		}
	}
	writeFileSync(join(dir, "label-sample.json"), `${JSON.stringify(out, null, 1)}\n`);
	console.log(`sampled ${out.length}`);
}

if (process.argv[1]?.endsWith("sample.ts")) main(process.argv[2] ?? ".");
