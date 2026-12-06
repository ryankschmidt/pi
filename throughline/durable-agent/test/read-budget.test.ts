// Native file reads keep complete sources reachable without repeating the body.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, type JsonObject } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createReadBudgetExtension, NESTED_TEXT_BYTES } from '../src/read-budget.ts';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';
import { createThroughLineToolsExtension, ToolLink } from '../src/throughline-extensions.ts';

test('large first reads and ordinary repeats return a menu; explicit tail reads and changed files return text', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'read-budget-'));
 const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
 const registry = createRegistry(); registry.install(CodingTools); registry.install(createReadBudgetExtension(dir));
 const sandbox = new CodemodeSandbox(); registry.install(createCodemodeExtension({sandbox,models:false}));
 const link=new ToolLink(); let remoteCalls=0;
 link.connect(call=>{remoteCalls++;link.answer(call.id,{content:[{type:'text',text:JSON.stringify({bulk:'x'.repeat(70000),tail:'TAIL EVIDENCE'})}]});});
 registry.install(createThroughLineToolsExtension([{name:'t3_thread_read',readOnly:true,inputSchema:{type:'object',properties:{}}}],link).extension);
 const open=async()=>Harness.open(await openNodeSqliteStorage(join(dir,'store.sqlite')), {models, registry, env: () => new NodeExecutionEnv({cwd:dir})}, context);
 let harness = await open();
 try {
  let root = await harness.root(context, {agent:{model:{provider:'faux',modelId:'faux-1'}}});
  async function call(name:string, args:JsonObject) {
   faux.setResponses([fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'}),fauxAssistantMessage('answer')]);
   await (await root.submit({type:'input',content:'Read the source.'},context)).wait(context);
   const entries = await root.entries({order:'descending'},20,undefined,context);
   const result = entries.items.find(e=>e.kind==='pi.tool-result')!.model![0];
   assert.equal(result.role,'toolResult');
   if(result.role!=='toolResult') throw Error('missing result');
   return result.content.flatMap(p=>p.type==='text'?[p.text]:[]).join('\n');
  }
  await writeFile(join(dir,'large.txt'), 'prefix\n'.repeat(3000)+'NEEDED CONDITION\n');
  const large=await call('read',{path:'large.txt'});
  assert.ok(large.includes('questions'),large.slice(0,100));
  assert.ok(!large.includes('prefix\nprefix'));
  const tail=await call('read',{path:'large.txt',offset:3001,limit:1});
  assert.ok(tail.includes('NEEDED CONDITION'));
  const hard=await call('read',{path:'large.txt',mode:'whole'});
  assert.ok(!hard.includes('prefix\nprefix'));
  await writeFile(join(dir,'short.txt'),'first body');
  assert.ok((await call('read',{path:'short.txt'})).includes('first body'));
  assert.ok(!(await call('read',{path:'short.txt'})).includes('first body'));
  const registered=JSON.parse(await call('file_query',{path:'short.txt',question:'What is the first body?',offset:1,limit:1}));
  assert.equal(registered.text,'first body');
  await harness.close(context); harness=await open(); root=await harness.root(context); harness.resume();
  assert.ok((await call('read',{path:'short.txt'})).includes(registered.id));
  assert.equal(JSON.parse(await call('file_query',{path:'short.txt',question_id:registered.id})).text,'first body');
  await writeFile(join(dir,'short.txt'),'changed body');
  assert.ok((await call('read',{path:'short.txt'})).includes('changed body'));
  assert.equal(JSON.parse(await call('file_query',{path:'short.txt'})).questions.length,0);
  const composed=await call('codemode',{code:'const s = await tools.read({path:"short.txt",offset:1,limit:1}); console.log(s.toUpperCase());'});
  assert.ok(composed.includes('CHANGED BODY'),composed);
  const saved=JSON.parse(await call('bash',{command:"printf '%15000s' '' | tr ' ' x"}));
  assert.equal((await readFile(saved.path,'utf8')).length,15000);
  assert.ok(saved.next);
  const largeOutput=JSON.parse((await call('bash',{command:"printf '%70000s' '' | tr ' ' z"})).split('\n')[0]);
  assert.equal((await readFile(largeOutput.producer_full_output,'utf8')).length,70000);
  assert.ok((await call('read',{path:largeOutput.producer_full_output,byte_offset:69000,byte_limit:1000})).startsWith('z'.repeat(1000)));
  await writeFile(join(dir,'unicode.txt'),'é'.repeat(7000));
  const unicode=await call('read',{path:'unicode.txt',byte_offset:0,byte_limit:5});
  assert.ok(unicode.startsWith('éé'));
  assert.ok(!unicode.includes('�'));
  assert.ok(unicode.includes('"byte_offset":4'));
  // A read made inside a script does not enter the model's context, so the limits above do not apply to it: it returns all
  // the text it asked for, or fails with the size. Dec 5, 2026: a script could read a file over 12,000 bytes only by paging it
  // blind, and two scripts handed back the first part of a document as the whole.
  const scripted=await call('codemode',{code:'const s = await tools.read({path:"large.txt"}); console.log(s.length, s.endsWith("NEEDED CONDITION\\n"));'});
  assert.ok(scripted.includes('21017 true'),scripted);
  await writeFile(join(dir,'huge.txt'),'x'.repeat(NESTED_TEXT_BYTES+1));
  const refused=await call('codemode',{code:'try { const s = await tools.read({path:"huge.txt"}); console.log("read " + s.length); } catch (error) { console.log("refused: " + error.message); }'});
  assert.ok(refused.includes('refused: ')&&refused.includes(String(NESTED_TEXT_BYTES+1)),refused);
  // The saved-question tool puts its passage into its own result, which does enter the context: it keeps the direct limit.
  assert.ok((await call('file_query',{path:'large.txt',question:'All of it?',offset:1,limit:3001})).includes('too large'));
  assert.ok(!(await root.agent(context)).tools.some(t=>t.name==='throughline__t3_thread_read'));
  const joined=await call('codemode',{code:'const blocks=await tools.throughline__t3_thread_read({}); console.log(JSON.parse(blocks[0].text).tail);'});
  assert.ok(joined.includes('TAIL EVIDENCE'));
  assert.ok(joined.length<2000);
  assert.equal(remoteCalls,1);
  const parent=root;
  const prior=(await root.entries({order:'ascending'},500,undefined,context)).items.find(e=>e.kind==='pi.user')!;
  root=await parent.fork(prior.id,{ownership:{kind:'ownerless'}},context);
  assert.ok((await call('read',{path:'short.txt'})).includes('changed body'));
 } finally {await harness.close(context); await sandbox.close(); await rm(dir,{recursive:true,force:true});}
});
