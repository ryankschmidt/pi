// Exercise the watched module path and the next request of the same conversation, never a live provider.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineExtension, Harness, MemoryStorage, section } from '@earendil-works/pi-durable';
import { loadToolModules, watchToolModules } from '../src/tool-modules.ts';

test('watched request module replaces, isolates failure and unloads without altering history', {timeout:10000},async()=>{
 const dir=mkdtempSync(join(tmpdir(),'pi-hook-'));
 const write=(name:string,body:string)=>{
  mkdirSync(join(dir,name),{recursive:true});
  writeFileSync(join(dir,name,'pi-tools.mjs'),body);
 };
 const logs:string[]=[];
 const load=(fresh:string)=>loadToolModules(dir,{dir,fresh,log:s=>logs.push(s)});
 const registry=createRegistry();
 const models=createModels();const fake=fauxProvider();models.setProvider(fake.provider);
 registry.install(defineExtension({name:'policy',sections:[section('work_policy',()=> 'Do not change this policy.'),section('conversation_work',()=> 'record body'),section('conversation_work_changes',()=> 'current changes')]}));
 write('broken',`export function piBeforeRequest(){throw Error('do not log request data')}`);
 write('invalid',`export const piBeforeRequest=1`);
 write('demo',`export function piBeforeRequest(facts){if('messages' in facts) throw Error('unexpected');return {append:'v1',workAtEnd:true}}`);
 const initial=await load('one');
 assert.deepEqual(initial.hooks.beforeRequest,['broken','demo']);
 assert.match(initial.unavailable[0].reason,/piBeforeRequest/);
 registry.install(initial.extension);
 const harness=await Harness.open(new MemoryStorage(),{models,registry},context);
 const seen:string[]=[];
 const root=await harness.root(context,{agent:{model:{provider:'faux',modelId:'faux-1'}}});
 const turn=async()=>{
  fake.setResponses([request=>{seen.push(JSON.stringify(request.messages));return fauxAssistantMessage('answer')}]);
  await (await root.submit({type:'input',content:'Continue'},context)).wait(context);
  assert.match(seen.at(-1)!,/Do not change this policy/);
 };
 let stop=()=>{};
 try {
  await turn();assert.match(seen[0],/v1/);
  assert.ok(seen[0].indexOf('record body')>seen[0].indexOf('Continue'));
  assert.ok(seen[0].includes('current changes'));
  const changed=new Promise<string[]>(resolve=>{stop=watchToolModules(initial.watched,resolve,{everyMs:10})});
  write('demo',`export const piBeforeRequest=()=>({append:'version two',messages:[]})`);
  assert.ok((await changed).some(path=>path.endsWith('demo/pi-tools.mjs')));
  registry.install((await load('two')).extension);
  await turn();assert.doesNotMatch(seen[1],/v1/);assert.match(seen[1],/version two/);
  assert.ok(seen[1].indexOf('record body')<seen[1].indexOf('Continue'));
  write('demo',`export const piBeforeRequest=()=>({append:'x'.repeat(9000)})`);
  registry.install((await load('over')).extension);
  await turn();assert.doesNotMatch(seen[2],/xxxx/);
  write('demo',`export function piAfterTool(){}`);
  registry.install((await load('off')).extension);
  await turn();assert.doesNotMatch(seen[3],/version two|v1/);
  assert.equal(logs.filter(x=>x.includes('broken')).length,4);
  assert.doesNotMatch(logs.join(' '),/do not log request data/);
  assert.doesNotMatch(JSON.stringify((await root.context(context)).messages),/version two|v1/);
 } finally {stop();await harness.close(context);rmSync(dir,{recursive:true,force:true});}
});
