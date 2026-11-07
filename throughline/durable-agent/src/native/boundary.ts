import { resolve } from "node:path";
import type { Context, JsonValue } from "@earendil-works/chord";
import { CompactionTask, defineExtension, hook, ToolTask, type EntryRecord, type HookApi, type ToolHookCall } from "@earendil-works/pi-durable";

type Answer = { edit_half_done: number; at_boundary: number; model: string; request_id: string };
type BoundaryPolicy = {
	turnsFromEntries(entries: readonly unknown[]): unknown[];
	buildJevState(turns: readonly unknown[]): Record<string, unknown>;
	askJev(state: Record<string, unknown>, signal?: AbortSignal): Promise<Answer>;
	decideBoundary(input: { reason: string; usage: undefined; answers: Answer | null; deferrals: number; reserveTokens: number }): { action: string; why: string };
	composeKickoff(input: { greeting: string; target: string; reading: string; questions: string; drive: string; return_contract: string }): { text: string; fits: boolean };
	composeHandoffSummary(input: Record<string, unknown>): string;
	recentRequests(turns: readonly unknown[]): string[];
	readingListPaths(text: string, kickoffPath: string | null): string[];
	readsOnList(reads: ReadonlySet<string>, paths: readonly string[]): string[];
	checkReEntryAnswer(input: { text: string; anchorPrefix: string; targetId: string | null }): { ok: boolean };
	toolBlockedDuringHold(tool: string): boolean;
	holdBlockReason(target: string | null): string;
};
type Options = { cwd: string; transcript: string };
type BoundaryState = { reading: string[]; target: string | null };
type Decision = { result: "decline" | "hold"; summary: string; answers: Answer | null; error: string | null; why: string };
const PREFIX = "DURABLE_BOUNDARY_STATE:";

/** Read the committed boundary and its subsequent actions on the actual conversation, including after a restart. */
async function activeHold(policy: BoundaryPolicy, api: HookApi, context: Context, cwd: string): Promise<boolean> {
	const since: EntryRecord[] = [];
	let state: BoundaryState | undefined;
	let cursor: Parameters<HookApi["entries"]>[2];
	search: do {
		const page = await api.entries({ order: "descending" }, 250, cursor, context);
		for (const entry of page.items) {
			if (entry.kind === "pi.reset") return false;
			if (entry.kind === "pi.compaction") {
				const text = (entry.model ?? []).flatMap((message) => typeof message.content === "string" ? [message.content] : message.content.filter((item) => item.type === "text").map((item) => item.text)).join("\n");
				const value = text.match(/DURABLE_BOUNDARY_STATE:([A-Za-z0-9_-]+)/)?.[1];
				if (text.includes(PREFIX) && !value) throw new Error("BOUNDARY_STATE_INVALID: recovery state is unreadable; allowing writes would lose the read-first protection.");
				if (value) {
					const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as BoundaryState;
					if (!Array.isArray(parsed.reading) || parsed.reading.some((path) => typeof path !== "string")) throw new Error("BOUNDARY_STATE_INVALID: the recovery reading list is malformed; allowing writes would lose the read-first protection.");
					state = parsed; break search;
				}
			}
			since.push(entry);
		}
		cursor = page.next;
	} while (cursor !== undefined);
	if (!state) return false;
	const calls = new Map<string, string>();
	const reads = new Set<string>();
	for (const entry of since.reverse()) for (const message of entry.model ?? []) {
		if (message.role === "assistant") {
			const text = message.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
			for (const item of message.content) if (item.type === "toolCall" && item.name === "read" && typeof item.arguments.path === "string") calls.set(item.id, resolve(cwd, item.arguments.path));
			if (policy.checkReEntryAnswer({ text, anchorPrefix: "RE-ENTRY ", targetId: state.target }).ok && (state.reading.length === 0 || policy.readsOnList(reads, state.reading).length > 0)) return false;
		} else if (message.role === "toolResult" && !message.isError) {
			const path = calls.get(message.toolCallId); if (path) reads.add(path);
		}
	}
	return true;
}

export function boundaryGate(policy: BoundaryPolicy, options: Options) {
	return defineExtension({ name: "boundary-gate", hooks: [
		hook(CompactionTask, { beforeCompact: async (input: { reason: "manual" | "threshold" | "overflow"; messages: readonly unknown[]; instructions?: string }, api: HookApi, context: Context) => {
			const key = "boundary-gate.native.decision";
			let receipt = await api.memo<Decision & JsonValue>(key, context);
			if (!receipt) {
				const turns = policy.turnsFromEntries(input.messages.map((message) => ({ type: "message", message })));
				let answers: Answer | null = null; let error: string | null = null;
				try { answers = await policy.askJev(policy.buildJevState(turns), context.abortSignal); } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
				const verdict = policy.decideBoundary({ reason: input.reason, usage: undefined, answers, deferrals: 0, reserveTokens: 16384 });
				let summary = "";
				if (verdict.action !== "defer") {
					const kickoff = policy.composeKickoff({ greeting: "Durable agent; no lifecycle record was supplied to this adapter.", target: "No bound target was supplied; do not invent one.", reading: `Read the Durable transcript projection at ${options.transcript}.`, questions: "What jumps out and what changes about the next step?", drive: "Read before changing files.", return_contract: "RE-ENTRY <agent> <record if known>; INTENT ONBOARDED: <files>; name any target only if known" });
					if (!kickoff.fits) throw new Error("BOUNDARY_KICKOFF_TOO_LARGE: the recovery instructions cannot fit, so compaction cannot preserve the read-first contract.");
					const state: BoundaryState = { reading: policy.readingListPaths(kickoff.text, null), target: null };
					summary = policy.composeHandoffSummary({ transport: "durable", lane: "durable", kickoffPath: null, kickoffText: kickoff.text, checkVerdict: "NOT-RUN", checkFailures: [], reason: input.reason, usage: undefined, decisionWhy: verdict.why, anchorPrefix: "RE-ENTRY ", targetId: null, requests: policy.recentRequests(turns), customInstructions: input.instructions });
					summary += `\n\n${PREFIX}${Buffer.from(JSON.stringify(state)).toString("base64url")}`;
				}
				receipt = await api.memo(key, { result: verdict.action === "defer" ? "decline" : "hold", summary, answers, error, why: verdict.why } as Decision & JsonValue, context);
			}
			return receipt.result === "decline" ? { decline: true as const } : { summary: receipt.summary };
		} }),
		hook(ToolTask, { beforeTool: async (call: ToolHookCall, api: HookApi, context: Context) => policy.toolBlockedDuringHold(call.name) && await activeHold(policy, api, context, options.cwd) ? { block: policy.holdBlockReason(null) } : undefined }),
	] });
}
