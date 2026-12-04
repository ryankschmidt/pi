import assert from "node:assert/strict";
import { connect, createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WatchEnd } from "@earendil-works/chord/watch";
import { streamObservation } from "../src/owner-observe.ts";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage, type ConversationId } from "@earendil-works/pi-durable";
import { CodemodeStoreDoc } from "@earendil-works/pi-durable/codemode";
import { openParentView } from "../src/parent-view.ts";
import { READ_LIMITS, serveOwnerReads } from "../src/owner-read.ts";

const context=BACKGROUND_CONTEXT;
test("an oversized update ends with a safe actionable code and leaves the parent usable",async()=>{
 const h=await Harness.open(new MemoryStorage(),{models:createModels(),registry:createRegistry()},context);
 const parent=await h.root(context);
 await parent.commit(async tx=>{await tx.doc(CodemodeStoreDoc,parent.id);},context);
 const server=await serveOwnerReads("/store",{generation:()=>0,conversation:()=>undefined},async()=>({}),context,{...READ_LIMITS,replyBytes:1000},(id,c)=>openParentView(h,id as ConversationId,c));
 const client=connect(server.socket);client.setEncoding("utf8");let text="";const frames:any[]=[];
 client.on("data",chunk=>{text+=chunk;for(;;){const i=text.indexOf("\n");if(i<0)break;frames.push(JSON.parse(text.slice(0,i)));text=text.slice(i+1);}});
 const waitFor=async(test:(f:any)=>boolean)=>{for(let i=0;i<150;i++){const f=frames.find(test);if(f)return f;await new Promise(r=>setTimeout(r,5));}throw Error("Missing stream frame");};
 try {
  await new Promise<void>(r=>client.once("connect",r));client.write(JSON.stringify({kind:"call",id:"size",method:"observe",params:{conversationId:Number(parent.id)}})+"\n");
  await waitFor(f=>f.event==="snapshot");
  await parent.commit(async tx=>{for(let i=0;i<50;i++)await tx.appendEntry(parent.id,{kind:"test.big",data:{text:"HARMLESS_PRIVATE_MARKER"}});},context);
  const ended=await waitFor(f=>f.event==="end");assert.equal(ended.code,"FRAME_TOO_LARGE");assert.equal(ended.retryable,false);assert.match(ended.reason,/byte limit/);assert.equal(JSON.stringify(frames).includes("HARMLESS_PRIVATE_MARKER"),false);
  await parent.commit(tx=>tx.appendEntry(parent.id,{kind:"test.after-end"}),context);
 }finally{client.destroy();await server.close();await h.close(context);}
});
test("a non-reading socket hits its write deadline and detaches the view",async()=>{
 const h=await Harness.open(new MemoryStorage(),{models:createModels(),registry:createRegistry()},context);
 const p=await h.root(context), view=await openParentView(h,p.id,context);
 const dir=await mkdtemp(join(tmpdir(),"obs-time-"));let finish!:()=>void;const finished=new Promise<void>(r=>{finish=r;});
 let detached=false;const server=createServer(socket=>{socket.on("error",()=>{});void streamObservation(socket,"slow","/store",{
  ...view,value:{...view.value,conversation:{...view.value.conversation,entries:Array.from({length:200000},(_,id)=>({id,kind:"custom"}))}},
  close:async()=>{await view.close();detached=true;},
 },{replyBytes:64*1024*1024,replyTimeoutMs:30}).finally(finish);});
 await new Promise<void>(r=>server.listen(join(dir,"s"),r));const client=connect(join(dir,"s"));client.pause();
 try {await Promise.race([finished,new Promise<never>((_,j)=>setTimeout(()=>j(Error("Writer did not expire")),2000).unref())]);assert.equal(detached,true);await p.commit(tx=>tx.appendEntry(p.id,{kind:"test.after-timeout"}),context);}
 finally{client.destroy();await new Promise<void>(r=>server.close(()=>r()));await view.close();await h.close(context);await rm(dir,{recursive:true,force:true});}
});
test("source failure ends with a fixed code and never exports exception contents",async()=>{
 const h=await Harness.open(new MemoryStorage(),{models:createModels(),registry:createRegistry()},context);
 const p=await h.root(context), view=await openParentView(h,p.id,context);
 const dir=await mkdtemp(join(tmpdir(),"obs-fail-"));let finished!:()=>void;const ended=new Promise<void>(r=>{finished=r;});
 const server=createServer(socket=>{socket.on("error",()=>{});void streamObservation(socket,"failed","/store",{...view,closed:Promise.resolve({kind:"failed",error:Error("HARMLESS_PRIVATE_MARKER")} as WatchEnd)},{replyBytes:10000,replyTimeoutMs:100}).finally(finished);});
 await new Promise<void>(r=>server.listen(join(dir,"s"),r));const client=connect(join(dir,"s"));let body="";client.setEncoding("utf8");client.on("data",v=>{body+=v;});
 try {await new Promise<void>(r=>client.once("end",r));await ended;const end=body.trim().split("\n").map(v=>JSON.parse(v)).at(-1);assert.equal(end.code,"SOURCE_FAILED");assert.equal(body.includes("HARMLESS_PRIVATE_MARKER"),false);}
 finally{client.destroy();await new Promise<void>(r=>server.close(()=>r()));await view.close();await h.close(context);await rm(dir,{recursive:true,force:true});}
});
test("the read-only socket streams a real Chord observation; disconnect and rebind never submit or abort work",async()=>{
 const h=await Harness.open(new MemoryStorage(),{models:createModels(),registry:createRegistry()},context);
 const parent=await h.root(context);
 await parent.commit(async tx=>{(await tx.doc(CodemodeStoreDoc,parent.id)).values.test={revision:1};},context);
 const server=await serveOwnerReads("/store",{generation:()=>0,conversation:()=>undefined},async()=>({}),context,READ_LIMITS,(id,c)=>openParentView(h,id as ConversationId,c));
 const client=connect(server.socket);client.setEncoding("utf8");let pending="";const received:any[]=[];let waiting:((x:any)=>void)|undefined;
 client.on("data",chunk=>{pending+=chunk;for(;;){const i=pending.indexOf("\n");if(i<0)break;const frame=JSON.parse(pending.slice(0,i));pending=pending.slice(i+1);if(waiting){const ready=waiting;waiting=undefined;ready(frame);}else received.push(frame);}});
 const next=()=>received.length?Promise.resolve(received.shift()):new Promise<any>((resolve,reject)=>{waiting=resolve;setTimeout(()=>reject(Error("No observation frame")),1000).unref();});
 try{
  await new Promise<void>((resolve,reject)=>{client.once("connect",resolve);client.once("error",reject);});
  client.write(JSON.stringify({kind:"call",id:"view",method:"observe",params:{conversationId:Number(parent.id)}})+"\n");
  const initial=await next();assert.equal(initial.kind,"observation");assert.equal(initial.event,"snapshot");assert.equal(initial.value.applicationData.valueCount,1);
  // The idle parent need not have reconnected a control watcher yet. Its later same-address binding is harmless.
  server.abandon(Number(parent.id));
  await parent.commit(async tx=>{(await tx.doc(CodemodeStoreDoc,parent.id)).values.test={revision:2};},context);
  const update=await next();assert.equal(update.event,"update");assert.ok(update.value.applicationData.revision > initial.value.applicationData.revision);
  server.abandon();const ended=await next();assert.equal(ended.code,"REWOUND");
  await parent.commit(tx=>tx.appendEntry(parent.id,{kind:"test.still-usable"}),context);
 }finally{client.destroy();await server.close();await h.close(context);}
});
