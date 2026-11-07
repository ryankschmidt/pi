import type { Context, JsonValue } from "@earendil-works/chord";
import type { Message } from "@earendil-works/pi-ai";
import { CompactionTask, defineExtension, GenerationTask, hook, type HookApi } from "@earendil-works/pi-durable";

type Usage = { tokens: number; contextWindow: number };
type Measured = Usage & { timestamp: number };
type Config = { thresholdTokens?: number; testSessionThresholds?: Record<string, number> };
type LeadPolicy = {
	LEAD_BOUNDARY_MARKER: string;
	cancelLeadCompaction(reason: string): boolean;
	readLeadConfig(): Config;
	leadBoundaryDecision(input: { outcome: string; usage: Usage | undefined; session: string; transcript: string; cwd: string; alreadyFired: boolean; config: Config; durable: boolean }): { instruction: string } | undefined;
};
type Options = { agentId: string; transcript: string; cwd: string; windowSize(provider: string, model: string): number | undefined; config?: () => Config };

/** The marker is a Durable continuation entry; the current conversation's own history determines whether it fired. */
async function hasLeadNotice(api: HookApi, context: Context, marker: string): Promise<boolean> {
	let cursor: Parameters<HookApi["entries"]>[2];
	do {
		const page = await api.entries({ order: "descending" }, 250, cursor, context);
		for (const entry of page.items) {
			if (entry.kind === "pi.reset") return false;
			for (const message of entry.model ?? []) {
				if (message.role !== "user") continue;
				const text = typeof message.content === "string" ? message.content : message.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
				if (text.startsWith(marker)) return true;
			}
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return false;
}

export function leadBoundary(policy: LeadPolicy, options: Options) {
	const latestUsage = new Map<string, Usage>();
	const marker = `[${policy.LEAD_BOUNDARY_MARKER}]\n`;
	const key = "native-lead-boundary.threshold";
	const decisionFor = async (api: HookApi, context: Context) => {
		const recorded = await api.memo<Measured & JsonValue>(key, context);
		const usage = recorded ?? latestUsage.get(String(api.conversationId));
		const decision = policy.leadBoundaryDecision({ outcome: "completed", usage, session: options.agentId, transcript: options.transcript, cwd: options.cwd, alreadyFired: await hasLeadNotice(api, context, marker), config: options.config?.() ?? policy.readLeadConfig(), durable: true });
		return { decision, timestamp: recorded?.timestamp ?? 0 };
	};
	return defineExtension({ name: "pi-lead-boundary", hooks: [
		hook(GenerationTask, {
			afterResponse: async (message: { provider?: string; model?: string; timestamp?: number; usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } }, api: HookApi, context: Context) => {
				if (!message.usage || !message.provider || !message.model) return;
				const contextWindow = options.windowSize(message.provider, message.model);
				if (!contextWindow) return;
				const usage = message.usage;
				const measured = { contextWindow, tokens: (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) };
				latestUsage.set(String(api.conversationId), measured);
				const crossed = policy.leadBoundaryDecision({ outcome: "completed", usage: measured, session: options.agentId, transcript: options.transcript, cwd: options.cwd, alreadyFired: false, config: options.config?.() ?? policy.readLeadConfig(), durable: true });
				if (crossed) await api.memo(key, { ...measured, timestamp: message.timestamp ?? 0 } as Measured & JsonValue, context);
			},
			beforeRequest: async (request: { readonly messages: readonly Message[] }, api: HookApi, context: Context) => {
				const { decision, timestamp } = await decisionFor(api, context);
				return decision ? { messages: [...request.messages, { role: "user" as const, content: decision.instruction, timestamp }] } : undefined;
			},
			onYield: async (_answer: unknown, api: HookApi, context: Context) => {
				const { decision } = await decisionFor(api, context);
				return decision ? { continue: `${marker}This records the lead-boundary notice. If you already acted on it, do not repeat the action.\n\n${decision.instruction}` } : undefined;
			},
		}),
		hook(CompactionTask, { beforeCompact: async (event: { reason: string }) => policy.cancelLeadCompaction(event.reason) ? { decline: true as const } : undefined }),
	] });
}
