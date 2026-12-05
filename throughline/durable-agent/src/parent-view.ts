// A metadata-only Chord projection over the existing owner. Never opens storage, creates documents, or closes the Harness.
import { createHost, defineFacet, local, unknown as jsonValue } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import type { WatchEnd } from "@earendil-works/chord/watch";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationId, ConversationView, Harness, Observer, TaskGraph } from "@earendil-works/pi-durable";
import { CodemodeStoreDoc } from "@earendil-works/pi-durable/codemode";
import { WorkTask } from "./work.ts";

type ApplicationData = { present: boolean; valueCount: number; revision: number };
type TaskState = { status: string; waitingOn: number[] };
export type ParentProjection = {
 conversationId: number;
 conversation: { id: number; entries: { id: number; kind: string }[]; before?: number; runtime: { active: boolean; rounds: number; generationAttempt: number; tools: number; nestedTools: number; compactions: number; queuedInputs: number } };
 taskGraph: { tasks: Record<string, { id: number; kind: string; conversationId: number; owner?: number; background: boolean; abortRequested: boolean; blocked: boolean; state: TaskState; conversations: number[] }> };
 includedConversations: number[];
 applicationData: ApplicationData;
};
export type ParentView = {
 readonly value: ParentProjection;
 start(listener: (value: ParentProjection) => void | Promise<void>, failed?: (error: unknown) => void): void;
 readonly closed: Promise<WatchEnd>;
 close(): Promise<void>;
};

const entryKinds = new Set(["pi.user", "pi.assistant", "pi.tool-result", "pi.system", "pi.reset", "pi.compaction", "pi.context"]);
const taskKinds = new Set(["pi.generation", "pi.tool", "pi.compaction", WorkTask.definition.name]);
const object = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const count = (v: unknown): number => Array.isArray(v) ? v.length : 0;
const number = (v: unknown): number => typeof v === "number" && Number.isFinite(v) ? v : 0;

function project(view: ConversationView, graph: TaskGraph, parent: ConversationId, applicationData: ApplicationData): ParentProjection {
 // Task ownership, never historical fork ancestry, admits descendants.
 const included = new Set<number>([parent]);
 for (;;) {
  const before = included.size;
  for (const node of Object.values(graph.tasks)) if (included.has(node.conversationId)) for (const id of node.conversations) included.add(id);
  if (included.size === before) break;
 }
 const live = object(view.docs["pi.live"]), run = object(live.run);
 return {
  conversationId: Number(parent),
  conversation: {
   id: Number(view.conversation.id),
   entries: view.entries.map(entry => ({ id: Number(entry.id), kind: entryKinds.has(entry.kind) ? entry.kind : "custom" })),
   ...(view.before === undefined ? {} : { before: Number(view.before) }),
   runtime: { active: live.run !== undefined, rounds: number(run.turns), generationAttempt: number(object(live.generation).attempt), tools: count(live.tools), nestedTools: count(live.nestedTools), compactions: count(live.compactions), queuedInputs: count(object(view.docs["pi.inbox"]).items) },
  },
  taskGraph: { tasks: Object.fromEntries(Object.entries(graph.tasks).filter(([, node]) => included.has(node.conversationId)).map(([id, node]) => [id, {
   id: Number(node.id), kind: taskKinds.has(node.kind) ? node.kind : "custom", conversationId: Number(node.conversationId),
   ...(node.owner === undefined ? {} : { owner: Number(node.owner) }), background: node.background, abortRequested: node.abortRequested,
   blocked: node.blocked !== undefined, state: { status: node.state.status, waitingOn: node.state.status === "waiting" ? node.state.on.map(Number) : [] }, conversations: node.conversations.map(Number),
  }])) },
  includedConversations: [...included].sort((a, b) => a - b), applicationData,
 };
}

// observeDoc requires an existing address. The public commit notification bridges only initial absence;
// after attachment, observeDoc owns live/deferred changes and retirement/recreation. No polling or writes.
async function observeApplication(harness: Harness, parent: ConversationId, observer: Observer<ApplicationData>, context: Context) {
 let closed = false, revision = 0, requested = false, detachDoc: (() => void) | undefined;
 let attaching: Promise<ApplicationData | undefined> | undefined;
 const summarize = (value: { readonly values: object }, present: boolean): ApplicationData => ({ present, valueCount: present ? Object.keys(value.values).length : 0, revision: ++revision });
 const publish = (value: ApplicationData) => observer.advance({ kind: "value", value, ops: [["r", value]], retired: false }, context);
 const commits = harness.observeCommits({
  advance(publication) {
   if (closed || detachDoc) return;
   if (publication.changes.some(change => (change.type === "document" || change.type === "document.copy") && change.conversationId === parent && change.record.kind === CodemodeStoreDoc.definition.kind)) {
    requested = true;
    queueMicrotask(() => { void discover().catch(() => observer.end({ kind: "failed", error: Error("Application observation failed") })); });
   }
  },
  end(end) { if (!closed && !detachDoc) observer.end(end); },
 });
 async function attach(): Promise<ApplicationData | undefined> {
  return attaching ??= (async () => {
   const initialRevision = revision;
   let latest: ApplicationData | undefined;
   const attached = await harness.observeDoc(CodemodeStoreDoc, parent, {
    advance(call, c) {
     if (closed) return;
     if (call.kind !== "value") { observer.advance(call, c); return; }
     const value = latest = summarize(call.value, !call.retired);
     observer.advance({ kind: "value", value, ops: [["r", value]], retired: false }, c);
    },
    end(end) { if (!closed) observer.end(end); },
   }, context);
   if (closed) { attached?.detach(); return undefined; }
   if (!attached) return undefined;
   detachDoc = attached.detach; commits.detach();
   return latest ?? { present: true, valueCount: Object.keys(attached.value.values).length, revision: initialRevision };
  })().finally(() => { attaching = undefined; });
 }
 async function discover() {
  if (closed || detachDoc || !requested) return;
  if (attaching) { await attaching; }
  if (closed || detachDoc) return;
  requested = false;
  const value = await attach();
  if (!closed && value) publish(value);
  if (requested && !closed && !detachDoc) await discover();
 }
 try {
  const value = await attach();
  if (requested && !detachDoc) queueMicrotask(() => { void discover().catch(() => observer.end({ kind: "failed", error: Error("Application observation failed") })); });
  return { value: value ?? { present: false, valueCount: 0, revision: 0 }, detach() { closed = true; commits.detach(); detachDoc?.(); } };
 } catch (error) { closed = true; commits.detach(); detachDoc?.(); throw error; }
}

export async function openParentView(harness: Harness, parent: ConversationId, context: Context): Promise<ParentView> {
 if (await harness.conversation(parent, context) === undefined) throw new Error("The observed conversation does not exist");
 const View = local("throughline.parent-observation", { version: 2, params: {}, members: { projection: jsonValue() } });
 const host = createHost({ onError: error => { console.error("Parent observation host failure:", error.kind); } });
 try {
  await host.load([{ name: "@throughline/parent-observation", facet: defineFacet(h => {
   h.serve(View, (_params, self) => {
    const conversation = self.follow((observer, ctx) => harness.observeConversation(parent, observer, ctx));
    const graph = self.follow((observer, ctx) => harness.observeTaskGraph(observer, ctx));
    const application = self.follow((observer, ctx) => observeApplication(harness, parent, observer, ctx));
    const projection = self.derive([conversation, graph, application], ([view, tasks, data]) => project(view, tasks, parent, data) as unknown as JsonValue);
    return { projection };
   });
  }) }], context);
  const ref = await host.get(View, {}, context);
  const watch = await ref.projection.watch(context);
  let closing: Promise<void> | undefined;
  return {
   get value() { return watch.value as ParentProjection; },
   start(listener, failed) { watch.start(async call => { if (call.kind === "value") await listener(call.value as ParentProjection); else failed?.(Error("Parent observation source failed")); }); },
   closed: watch.closed,
   close() { return closing ??= (async () => { await watch.stop(); ref.release(); await host.close(context); })(); },
  };
 } catch (error) { await host.close(context); throw error; }
}
