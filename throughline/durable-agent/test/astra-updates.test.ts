import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareResponsesPrompt } from '@earendil-works/pi-ai/api/openai-responses-shared';
import { OPENAI_CODEX_MODELS } from '@earendil-works/pi-ai/providers/openai-codex.models';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import type { Message, Model } from '@earendil-works/pi-ai';
import { restoreAstraUpdates } from '../src/astra-updates.ts';
const synthetic:Model<'openai-codex-responses'>={...OPENAI_CODEX_MODELS['gpt-6.2-astra'],id:'gpt-6.3-astra',compat:undefined};
const base:Message[]=[{role:'system',content:[],timestamp:1,sections:{work_policy:'Keep instructions',conversation_work:'First record'}},{role:'user',content:'Continue',timestamp:2}];
const update:Message={role:'system',timestamp:3,content:[],sections:{conversation_work:'Replacement record'}};
const payload=(m:typeof synthetic,messages:Message[])=>prepareResponsesPrompt(m,normalizeContext({messages}),new Set(['openai-codex']),{supportsMidConvoSystemMessages:m.compat?.supportsMidConvoSystemMessages??false}).input;
test('a missing capability no longer rewrites the opening and the new record stays a developer item',()=>{
 const before=payload(synthetic,base),bad=payload(synthetic,[...base,update]);
 assert.notDeepEqual(bad[0],before[0]);
 const fixed=restoreAstraUpdates(synthetic);
 assert.ok(fixed);
 const after=payload(fixed,[...base,update]);assert.deepEqual(after.slice(0,before.length),before);
 assert.match(JSON.stringify(after.at(-1)),/Replacement record/);assert.match(JSON.stringify(after.at(-1)),/developer/);
 assert.equal(synthetic.compat,undefined);
 console.log({before:before.length,unfixed:bad.length,fixed:after.length,prefixUnchanged:true});
});
test('no provider or model change; explicit settings win',()=>{
 for(const m of [undefined,{...synthetic,provider:'other'},{...synthetic,id:'gpt-6.2-astra'},{...synthetic,api:'openai-responses' as const},...[true,false].map(value=>({...synthetic,compat:{supportsMidConvoSystemMessages:value}}))])assert.equal(restoreAstraUpdates(m),m);
});
