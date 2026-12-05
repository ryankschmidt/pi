// Native graph/document observations, with structural metadata in the existing sink and no authority over execution.
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, HarnessOptions, TaskGraph, TaskGraphNode } from "@earendil-works/pi-durable";
import { WorkDoc, type WorkState } from "./work.ts";

type Telemetry = NonNullable<HarnessOptions["telemetry"]>;
type Counter = ReturnType<NonNullable<Telemetry["metrics"]>["counter"]>;
type Attributes = NonNullable<Parameters<Counter["add"]>[1]>;
type ItemMetadata = Record<string, string | number | boolean>;
export type WorkObservation = {
	readonly conversations: number;
	readonly graphObserved: boolean;
	readonly commitsObserved: boolean;
	readonly telemetryErrors: number;
	close(): void;
};

/** Observe the existing owner; telemetry failure cannot detach a view or become an execution/shutdown condition. */
export async function observeWork(harness: Harness, initial: readonly ConversationId[], telemetry: Telemetry, context: Context, log: (message: string) => void): Promise<WorkObservation> {
	let graph: TaskGraph = { tasks: {} };
	let closed = false, advanced = false, graphActive = true, commitsActive = true, errors = 0;
	const documents = new Map<ConversationId, () => void>();
	const attaching = new Set<ConversationId>();
	const itemMetadata = new Map<ConversationId, Map<string, ItemMetadata>>();
	const failedEmission = () => { errors += 1; if (errors === 1) log("work telemetry emission failed; native observations remain attached"); };
	const counter = (name: string): Counter | undefined => {
		try { return telemetry.metrics?.counter(name); } catch { failedEmission(); return undefined; }
	};
	const graphChanges = counter("throughline.work.graph.changed");
	const documentChanges = counter("throughline.work.document.changed");
	const itemChanges = counter("throughline.work.item.changed");
	const taskEnds = counter("throughline.work.task.ended");
	const observationEnds = counter("throughline.work.observation.ended");
	const emit = (counter: Counter | undefined, attributes: Attributes) => {
		try { counter?.add(1, attributes); } catch { failedEmission(); }
	};
	const recordDocument = (id: ConversationId, value: WorkState, retired: boolean) => {
		const items = Object.values(value.items);
		emit(documentChanges, { "conversation.id": Number(id), "document.retired": retired, "work.items": retired ? 0 : items.length, "work.open": retired ? 0 : items.filter((item) => item.status === "open").length, "work.blocked": retired ? 0 : items.filter((item) => item.status === "blocked").length });
	};
	const recordItems = (id: ConversationId, value: WorkState, seq: number) => {
		const previous = itemMetadata.get(id) ?? new Map<string, ItemMetadata>();
		const next = new Map<string, ItemMetadata>();
		for (const item of Object.values(value.items)) {
			const metadata: ItemMetadata = {
				"conversation.id": Number(id), "work.item.id": item.id, "work.parent.id": item.parent ?? "", "task.id": Number(item.taskId),
				"work.status": item.status, "work.revision": item.revision, "work.settlement_requested": item.requested?.status ?? "none",
				"work.runtime_outcome": item.runtimeOutcome ?? "none", "work.evidence_count": item.evidence.length, "work.has_blocker": item.blocker !== null,
				"source.entry.id": item.source?.entryId ?? 0, "source.conversation.id": item.source?.conversationId ?? 0,
			};
			next.set(item.id, metadata);
			const old = previous.get(item.id);
			if (old !== undefined && Object.keys(metadata).every((key) => metadata[key] === old[key])) continue;
			const change = old === undefined ? "snapshot" : old["task.id"] !== metadata["task.id"] ? "rebound" : old["work.status"] !== item.status ? item.status : old["work.settlement_requested"] !== metadata["work.settlement_requested"] ? (item.requested === null ? "settlement-ended" : "settlement-requested") : "updated";
			emit(itemChanges, { ...metadata, change, "commit.seq": seq });
		}
		for (const [key, metadata] of previous) if (!next.has(key)) emit(itemChanges, { ...metadata, change: "removed", "commit.seq": seq });
		itemMetadata.set(id, next);
	};
	const recordNode = (node: TaskGraphNode, change: "upsert" | "remove") => emit(graphChanges, {
		change, "task.id": Number(node.id), "task.kind": node.kind, "conversation.id": Number(node.conversationId),
		"task.owner": Number(node.owner ?? 0), "task.background": node.background, "task.abort_requested": node.abortRequested,
		"task.blocked": node.blocked ?? "none", "task.state": change === "remove" ? "terminal" : node.state.status,
		"task.conversations": node.conversations.map(Number),
	});
	const recordGraph = (next: TaskGraph) => {
		const previous = graph;
		graph = next;
		for (const node of Object.values(next.tasks)) if (node !== previous.tasks[String(node.id)]) recordNode(node, "upsert");
		for (const node of Object.values(previous.tasks)) if (next.tasks[String(node.id)] === undefined) recordNode(node, "remove");
	};
	async function attach(id: ConversationId): Promise<void> {
		if (closed || documents.has(id) || attaching.has(id)) return;
		attaching.add(id);
		try {
			let changed = false, ended = false;
			const observation = await harness.observeDoc(WorkDoc, id, {
				advance(call) { if (!closed && call.kind === "value") { changed = true; recordDocument(id, call.value, call.retired); } },
				end(end) { ended = true; documents.delete(id); if (!closed) emit(observationEnds, { scope: "document", "conversation.id": Number(id), reason: end.kind }); },
			}, context);
			if (closed || ended) { observation?.detach(); return; }
			if (observation !== undefined) {
				documents.set(id, observation.detach);
				if (!changed) { recordDocument(id, observation.value, false); recordItems(id, observation.value, 0); }
			}
		} finally { attaching.delete(id); }
	}
	// A reconnect rebuilds the live graph; a task that ended before a crash must not remain as a phantom node.
	emit(graphChanges, { change: "reset" });
	const graphObservation = await harness.observeTaskGraph({
		advance(call) { if (!closed && call.kind === "value") { advanced = true; recordGraph(call.value); } },
		end(end) { graphActive = false; if (!closed) emit(observationEnds, { scope: "graph", reason: end.kind }); },
	}, context);
	if (!advanced) recordGraph(graphObservation.value);
	const commits = harness.observeCommits({
		advance(publication) {
			for (const change of publication.changes) {
				if (change.type === "task" && change.value.state.status === "terminal") {
					const task = change.value;
					emit(taskEnds, { "task.id": Number(task.id), "task.kind": task.kind, "conversation.id": Number(task.conversationId), "task.owner": Number(task.owner ?? 0), "task.background": task.background, "task.outcome": change.value.state.outcome.status, "commit.seq": Number(publication.seq) });
				}
				if ((change.type === "document" || change.type === "document.copy") && change.record.kind === WorkDoc.definition.kind && change.conversationId !== undefined) {
					const id = change.conversationId;
					// This kind's value is written by WorkDoc's typed definition; no source/evidence text is copied to telemetry.
					if (change.type === "document" && change.kind === "change") recordItems(id, change.value as WorkState, Number(publication.seq));
					if (change.type === "document" && change.kind === "retire") { recordItems(id, { items: {} }, Number(publication.seq)); itemMetadata.delete(id); }
					queueMicrotask(() => { void attach(id).catch(() => { if (!closed) log("work document observation could not attach; its observer count remains absent"); }); });
				}
			}
		},
		end(end) { commitsActive = false; if (!closed) emit(observationEnds, { scope: "commits", reason: end.kind }); },
	});
	const close = () => {
		closed = true; graphActive = false; commitsActive = false;
		commits.detach(); graphObservation.detach();
		for (const detach of documents.values()) detach();
		documents.clear(); itemMetadata.clear();
	};
	try {
		for (const id of initial) await attach(id);
		return {
			get conversations() { return documents.size; },
			get graphObserved() { return graphActive; },
			get commitsObserved() { return commitsActive; },
			get telemetryErrors() { return errors; },
			close,
		};
	} catch (error) { close(); throw error; }
}
