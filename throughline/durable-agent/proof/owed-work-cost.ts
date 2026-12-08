// What recording owed work costs, measured on Ryan's real Pi Durable stores (Order A, Dec 6, 2026). Read-only on the
// stores; one in-memory harness renders the deliverables section for real message texts with this build's own code.
//   node proof/owed-work-cost.ts <stores dir> <since ISO time> <out.json>
// Prints nothing but the output path; the JSON holds every number and how it was taken.
import { readdirSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Harness, MemoryStorage, type SubmissionId } from "@earendil-works/pi-durable";
import { admit } from "../src/program.ts";
import { AgentResources, createAgentRegistry, SettingsManager } from "../src/setup.ts";
import { owedFrom } from "../src/work.ts";
import type { SubmitSender } from "../src/protocol.ts";

const [storesDir, since, out] = process.argv.slice(2) as [string, string, string];
if (!storesDir || !since || !out) throw new Error("usage: owed-work-cost.ts <stores dir> <since ISO time> <out.json>");
const sinceMs = Date.parse(since);
const context = BACKGROUND_CONTEXT;

type Row = { record: string };
const json = <T>(text: string): T => JSON.parse(text) as T;
type Message = { role: string; content: unknown; timestamp?: number; usage?: { input?: number; cacheRead?: number; cacheWrite?: number }; stopReason?: string };
const textOf = (content: unknown) => (typeof content === "string" ? content : Array.isArray(content) ? (content as { type: string; text?: string }[]).filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n") : "");
const toolCalls = (message: Message | undefined) => (Array.isArray(message?.content) ? (message!.content as { type: string; name?: string; arguments?: { source?: { entryId?: number } } }[]).filter((p) => p.type === "toolCall") : []);

type Owed = { store: string; from: string; text: string; promptTokensAtAnswer: number | null; recordedInRun: boolean; workToolCalls: number };
const owed: Owed[] = [];
const delegations = { calls: 0, results: 0, resultsByStatus: {} as Record<string, number> };
for (const name of readdirSync(storesDir)) {
	const file = join(storesDir, name, "store.sqlite");
	if (!name.startsWith("pi-") || !existsSync(file)) continue;
	let db: DatabaseSync;
	try { db = new DatabaseSync(file, { readOnly: true }); } catch { continue; }
	try {
		const senders = db.prepare("select record from entries where json_extract(record,'$.kind')='throughline.sender'").all() as Row[];
		for (const row of senders) {
			const data = json<{ data: { submissionId: number; sender: SubmitSender } }>(row.record).data;
			const sub = db.prepare("select record from submissions where id = ?").get(data.submissionId) as Row | undefined;
			if (sub === undefined) continue;
			const record = json<{ entry?: number; answer?: number }>(sub.record);
			if (record.entry === undefined) continue;
			const user = db.prepare("select record from entries where id = ?").get(record.entry) as Row | undefined;
			const message = user === undefined ? undefined : json<{ model?: Message[] }>(user.record).model?.[0];
			if (message?.timestamp === undefined || message.timestamp < sinceMs) continue;
			const text = textOf(message.content);
			if (data.sender.by === "agent" && data.sender.source === "server" && text.startsWith("Delegated task ")) {
				delegations.results += 1;
				const status = /\[([a-z_]+)\]:/.exec(text.split("\n", 1)[0]!)?.[1] ?? "unknown";
				delegations.resultsByStatus[status] = (delegations.resultsByStatus[status] ?? 0) + 1;
			}
			const from = owedFrom(data.sender);
			if (from === undefined || record.answer === undefined) continue;
			const answer = db.prepare("select record from entries where id = ?").get(record.answer) as Row | undefined;
			const usage = answer === undefined ? undefined : json<{ model?: Message[] }>(answer.record).model?.[0]?.usage;
			const run = db.prepare("select record from entries where conversation_id = (select conversation_id from entries where id = ?) and id > ? and id <= ? and json_extract(record,'$.kind')='pi.assistant'").all(record.entry, record.entry, record.answer) as Row[];
			const calls = run.flatMap((r) => toolCalls(json<{ model?: Message[] }>(r.record).model?.[0]));
			owed.push({
				store: name, from, text,
				promptTokensAtAnswer: usage === undefined ? null : (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0),
				recordedInRun: calls.some((call) => call.name === "work_create" && call.arguments?.source?.entryId === record.entry) || calls.some((call) => call.name === "work_create" || call.name === "work_update"),
				workToolCalls: calls.filter((call) => call.name?.startsWith("work_")).length,
			});
		}
		for (const row of db.prepare("select record from entries where json_extract(record,'$.kind')='pi.assistant' and record like '%throughline__delegate_task%'").all() as Row[]) {
			const message = json<{ model?: Message[] }>(row.record).model?.[0];
			if ((message?.timestamp ?? 0) < sinceMs) continue;
			delegations.calls += toolCalls(message).filter((call) => call.name === "throughline__delegate_task").length;
		}
	} finally { db.close(); }
}

// The deliverables section this build renders, item by item, for the real texts: one harness, the default registry.
class Resources extends AgentResources {
	override folder() { return { contextFiles: [], skills: [] }; }
	override append() { return undefined; }
}
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const registry = createAgentRegistry(new Resources(SettingsManager.inMemory({}), process.cwd()), "/unused", "cost");
const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
const sectionLength = async () => {
	let length = 0;
	for (const message of (await root.context(context)).messages) if (message.role === "system") length = Math.max(length, ((message as { sections?: Record<string, string> }).sections?.conversation_work ?? "").length);
	return length;
};
const policyLength = async () => {
	for (const message of (await root.context(context)).messages) if (message.role === "system") { const policy = (message as { sections?: Record<string, string> }).sections?.work_policy; if (policy) return policy.length; }
	return 0;
};
const itemChars: number[] = [];
const ryan: SubmitSender = { by: "user", source: "web", threadId: null, scheduledTaskId: null, messageId: null };
for (const row of owed.slice(0, 60)) {
	const before = await sectionLength();
	faux.setResponses([fauxAssistantMessage("ok")]);
	const id: SubmissionId = await admit(root, { type: "input", content: row.text }, ryan, context, undefined, undefined, { lost: () => undefined });
	await (await harness.submission(id, context))!.wait(context);
	await root.waitForIdle(context);
	itemChars.push((await sectionLength()) - before);
}
const policyChars = await policyLength();
await harness.close(context);

const sorted = (values: number[]) => [...values].sort((a, b) => a - b);
const pct = (values: number[], p: number) => { const s = sorted(values); return s.length === 0 ? null : s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!; };
const prompts = owed.map((row) => row.promptTokensAtAnswer).filter((value): value is number => value !== null);
const byFrom = Object.fromEntries(["ryan", "agent", "scheduled"].map((from) => [from, owed.filter((row) => row.from === from).length]));
const result = {
	measured: new Date().toISOString(),
	since,
	stores: storesDir,
	method: "Read-only node:sqlite over every pi-* store.sqlite. A message owes when this build's owedFrom(sender) says so. Prompt tokens at the answer = input + cacheRead + cacheWrite of the run's final answer, the request a reminder continuation would repeat plus the answer and the reminder. Item characters = growth of this build's rendered conversation_work section per recorded message, for the first 60 real texts. Tokens from characters are an estimate at 4 characters per token.",
	messagesThatOwe: { total: owed.length, byFrom },
	todayAgentsAlreadyCallAWorkToolInTheAnsweringRun: { count: owed.filter((row) => row.recordedInRun).length, of: owed.length },
	promptTokensAtTheAnswer: { median: pct(prompts, 50), p90: pct(prompts, 90), max: pct(prompts, 100), samples: prompts.length },
	recordedItemCharacters: { median: pct(itemChars, 50), p90: pct(itemChars, 90), max: pct(itemChars, 100), samples: itemChars.length, estimatedTokensMedian: Math.round((pct(itemChars, 50) ?? 0) / 4) },
	policyCharacters: policyChars,
	delegations,
};
writeFileSync(out, JSON.stringify(result, null, 2));
console.log(out);
