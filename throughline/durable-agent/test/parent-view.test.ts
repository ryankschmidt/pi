import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineTask, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { CodemodeStoreDoc } from "@earendil-works/pi-durable/codemode";
import { openParentView } from "../src/parent-view.ts";

const context = BACKGROUND_CONTEXT;

test("the exported projection contains metadata, never arbitrary transcript or application content", async () => {
 const h = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
 const p = await h.root(context);
 const marker = "HARMLESS_PRIVATE_MARKER";
 await p.commit(async tx => {
  (await tx.doc(CodemodeStoreDoc, p.id)).values[marker] = { text: marker };
  await tx.appendEntry(p.id, { kind: marker, data: { text: marker } });
 }, context);
 const view = await openParentView(h, p.id, context);
 try { assert.equal(JSON.stringify(view.value).includes(marker), false); }
 finally { await view.close(); await h.close(context); }
});

test("Chord follows the exact parent conversation and its document, not the fork; closing the view leaves the Harness usable", async () => {
 const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
 const parent = await harness.root(context);
 const marker = await parent.commit(async tx => {
  (await tx.doc(CodemodeStoreDoc, parent.id)).values["work"] = { phase: "before fork" };
  return tx.appendEntry(parent.id, { kind: "test.before" });
 }, context);
 const fork = await parent.fork(marker.id, { ownership: { kind: "ownerless" } }, context);
 const view = await openParentView(harness, parent.id, context);
 try {
  assert.equal(view.value.conversation.id, parent.id);
  assert.equal(view.value.applicationData.valueCount, 1);
  const initialRevision = view.value.applicationData.revision;
  let seen!: (value: typeof view.value) => void;
  const changed = new Promise<typeof view.value>(resolve => { seen = resolve; });
  view.start(value => { if (value.applicationData.revision > initialRevision) seen(value); });
  await fork.commit(async tx => { (await tx.doc(CodemodeStoreDoc, fork.id)).values.work = { phase: "fork changed" }; }, context);
  await parent.commit(async tx => {
   (await tx.doc(CodemodeStoreDoc, parent.id)).values.work = { phase: "parent changed" };
   await tx.appendEntry(parent.id, { kind: "test.parent-changed" });
  }, context);
  const next = await Promise.race([changed, new Promise<never>((_, reject) => setTimeout(() => reject(Error("No parent update")), 1000).unref())]);
  assert.equal(next.conversation.id, parent.id);
  assert.equal(next.conversation.entries.at(-1)?.kind, "custom");
  assert.equal(next.applicationData.valueCount, 1);
  assert.ok(next.applicationData.revision > initialRevision);
  assert.deepEqual((await harness.snapshot(CodemodeStoreDoc, fork.id, context))?.values.work, { phase: "fork changed" });
 } finally { await view.close(); }
 await parent.commit(async tx => { await tx.appendEntry(parent.id, { kind: "test.after-detach" }); }, context);
 assert.equal((await parent.entries({ order: "descending" }, 1, undefined, context)).items[0].kind, "test.after-detach");
 await harness.close(context);
});

test("the graph excludes fork tasks; an absent application document does not block observation or create state", async () => {
 const registry = createRegistry();
 const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, context);
 const parent = await harness.root(context);
 const absent = await openParentView(harness, parent.id, context);
 assert.equal(absent.value.applicationData.present, false);
 assert.equal(await harness.snapshot(CodemodeStoreDoc, parent.id, context), undefined);
 const frames: typeof absent.value[] = [];
 absent.start(value => { frames.push(value); });
 const waitFor = async (test: (v: typeof absent.value) => boolean) => {
  for (let i=0;i<100;i++) { const found=frames.find(test); if(found)return found; await new Promise(r=>setTimeout(r,5)); }
  throw Error("Missing application transition");
 };
 const originalObserve = harness.observeDoc.bind(harness);
 let interleave = true;
 harness.observeDoc = (async (...args: unknown[]) => {
  const observation = await (originalObserve as (...args: unknown[]) => Promise<any>)(...args);
  if (observation && interleave) { interleave=false; await parent.commit(async tx=>{(await tx.doc(CodemodeStoreDoc,parent.id)).values.duringAttach=true;},context); }
  return observation;
 }) as typeof harness.observeDoc;
 await parent.commit(async tx => { (await tx.doc(CodemodeStoreDoc, parent.id)).values.first = true; }, context);
 await waitFor(v=>v.applicationData.present && v.applicationData.valueCount===2);
 await new Promise(r=>setTimeout(r,20));
 assert.equal(absent.value.applicationData.valueCount,2,"attachment must not overwrite a newer callback with its older base");
 harness.observeDoc = originalObserve;
 frames.length=0;
 await parent.commit(tx => tx.retireDoc(CodemodeStoreDoc, parent.id), context);
 await waitFor(v=>!v.applicationData.present && v.applicationData.valueCount===0);
 frames.length=0;
 await parent.commit(async tx => { const doc=await tx.doc(CodemodeStoreDoc,parent.id);doc.values.a=true;doc.values.b=true; }, context);
 await waitFor(v=>v.applicationData.present && v.applicationData.valueCount===2);
 await absent.close();
 const marker = await parent.commit(tx => tx.appendEntry(parent.id, { kind: "test.fork" }), context);
 const fork = await parent.fork(marker.id, { ownership: { kind: "ownerless" } }, context);
 const Waiting = defineTask<null, {phase:"wait"}, null>({name:"test.wait",version:1,initial:()=>({phase:"wait"}),phases:{wait:async(_t,r,c)=>r.sleepUntil(Date.now()+60000,{phase:"wait"},c)},abort:async(_t,r,c)=>r.commit(()=>({status:"terminal",outcome:{status:"aborted"}}),c)});
 // Definitions need not run for an observer to show their committed pending records.
 const parentTask = await parent.commit(tx => tx.createTask(Waiting, null, { ownership:{kind:"conversation"},background:true }), context);
 const forkTask = await fork.commit(tx => tx.createTask(Waiting, null, { ownership:{kind:"conversation"},background:true }), context);
 const view = await openParentView(harness, parent.id, context);
 try {
  assert.ok(view.value.taskGraph.tasks[String(parentTask)]);
  assert.equal(view.value.taskGraph.tasks[String(forkTask)], undefined);
 } finally { await view.close(); await harness.close(context); }
});
