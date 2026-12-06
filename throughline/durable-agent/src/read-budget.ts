// Native text reads with branch-local delivery records and explicit saved passage questions.
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defineDoc, defineExtension, defineTool, hook, ToolTask, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { getOrThrow, type BinaryReader } from '@earendil-works/pi-durable/env';
import { createReadTool, type ReadToolOptions } from '@earendil-works/pi-durable/tools';
import { lit, num, obj, opt, str, union } from '@earendil-works/pi-schema';
import type { Context } from '@earendil-works/chord/context';
import { characterEnd } from '@earendil-works/chord/output';

export const DEFAULT_TEXT_BYTES = 4000;
export const MAX_TEXT_BYTES = 12000;
// The two limits above protect the model's context. A nested read, one another tool made (a Code Mode script, file_query),
// does not enter it: its text goes to that caller. So a nested read returns all the text it asked for, or fails with the
// size; it is never cut silently and never answered with a menu it did not ask for. Before Dec 6, 2026 a script could read a
// file over MAX_TEXT_BYTES only by paging it, and Code Mode keeps the "Continue with read" notice off a script's value, so
// scripts handed back the first part of a file as the whole. This limit is for memory and the store, not for context.
export const NESTED_TEXT_BYTES = 1048576;
type Question = { id: string; question: string; offset: number; limit: number };
type Source = { path: string; hash: string; returned: { call: string; offset?: number; limit?: number; byte_start?: number; byte_end?: number }[]; questions: Question[] };
export const ReadSources = defineDoc<{ sources: Record<string, Source> }>({
 kind: 'throughline.read-sources', version: 1, scope: 'conversation', history: 'rewindable', fork: 'asOf',
 initial: () => ({sources:{}}), checkpointWhen: () => false,
});
const textResult = (text: string) => ({output:[{type:'text' as const,text}], structuredOutput:text});

/** Install bounded native reads, saved-question lookup, and outer text-result preservation. */
export function createReadBudgetExtension(storeDir: string, options: ReadToolOptions = {}) {
 const native = createReadTool(options);
 const parameters = obj({path:str(),offset:opt(num({minimum:1})),limit:opt(num({minimum:1})),byte_offset:opt(num({minimum:0})),byte_limit:opt(num({minimum:1})),mode:opt(union([lit('whole'),lit('menu')]))});
 const read = defineTool({
  name:'read', replay:'safe', parameters, structuredOutputSchema:{type:'string'},
  description:'Read a file. Small first text reads return its body. Large or repeat ordinary reads return a receipt, saved questions and exact next calls. Request offset/limit for a passage, byte_offset/byte_limit for a long single line, or mode=whole for a moderate whole file. Text never exceeds 12000 UTF-8 bytes; images use native image handling. Inside a script a read returns all the text it asks for, or fails with its size.',
  async execute(args,api,context) {
   if(!api.env) throw Error('read needs an execution environment');
   const env=api.env;
   const path=getOrThrow(await env.canonicalPath(getOrThrow(await env.absolutePath(args.path,context)),context));
   const reader=getOrThrow(await env.openBinaryReader(path,undefined,context));
   try {
    const header=getOrThrow(await reader.read(0,12,context));
    if(isImage(header)) return native.execute(args,api,context);
    const before=getOrThrow(await reader.info(context));
    const digest=createHash('sha256');
    for(let at=0;at<before.size;) {const part=getOrThrow(await reader.read(at,Math.min(65536,before.size-at),context));if(!part.length) throw Error('File changed while reading');digest.update(part);at+=part.length;}
    const hash=digest.digest('hex');
    const key=createHash('sha256').update(env.id+'\n'+path).digest('hex');
    const saved=(await api.snapshot(ReadSources,api.conversationId,context))?.sources[key];
    const source:Source=saved?.hash===hash?saved:{path,hash,returned:[],questions:[]};
    const offset=Math.trunc(args.offset??1),limit=args.limit===undefined?undefined:Math.trunc(args.limit);
    const scan=getOrThrow(await reader.scanLines({startLine:offset-1,...(limit===undefined?{}:{endLine:offset-1+limit})},context));
    if(offset>scan.newlines+1) throw Error(`Offset ${offset} is beyond the file's ${scan.newlines+1} lines`);
    // Pi Durable names a nested call `<the calling call's ID>/<key>` (ToolExecutionApi.executeTool).
    const nested=api.callId.includes('/');
    const byByte=args.byte_offset!==undefined||args.byte_limit!==undefined;
    if(byByte&&(args.offset!==undefined||args.limit!==undefined)) throw Error('Choose either line ranges or byte ranges, not both');
    const byteStart=Math.trunc(args.byte_offset??0),byteEnd=Math.min(before.size,byteStart+Math.trunc(args.byte_limit??(nested?before.size:DEFAULT_TEXT_BYTES)));
    if(byByte&&byteStart>before.size) throw Error('Byte offset is beyond the file');
    const explicit=byByte||args.offset!==undefined||args.limit!==undefined||args.mode==='whole';
    const repeated=source.returned.some(r=>r.call!==api.callId);
    const cap=nested?NESTED_TEXT_BYTES:explicit?MAX_TEXT_BYTES:DEFAULT_TEXT_BYTES;
    const selected=byByte?byteEnd-byteStart:scan.selectedBytes;
    if(nested&&args.mode!=='menu'&&selected>cap) throw Error(`This read asks for ${selected} bytes and a nested read returns at most ${cap}; ask for lines with offset and limit (mode "menu" gives the line count)`);
    const menu=args.mode==='menu'||(!nested&&((!explicit&&repeated)||selected>cap));
    let body:string|undefined;
    let byteRange:{byte_start:number;byte_end:number}|undefined;
    if(!menu&&byByte) {
     const bytes=getOrThrow(await reader.read(byteStart,Math.min(before.size-byteStart,byteEnd-byteStart+4),context));
     let begin=0; while(begin<bytes.length&&(bytes[begin]!&0xc0)===0x80) begin++;
     const end=characterEnd(bytes,byteEnd-byteStart);
     if(end<=begin&&byteEnd<before.size) throw Error('Byte window is shorter than one character; use byte_limit of at least 4');
     body=Buffer.from(bytes.subarray(begin,end)).toString('utf8');
     byteRange={byte_start:byteStart+begin,byte_end:byteStart+end};
    } else if(!menu) body=await selectedText(reader,scan.start,scan.end,context);
    const after=getOrThrow(await reader.info(context));
    if(after.size!==before.size||after.mtimeMs!==before.mtimeMs) throw Error('File changed while reading; request it again');
    if(body!==undefined&&Buffer.byteLength(body)>cap) throw Error('Decoded passage exceeds text budget; request fewer lines');
    const returnedRange=byteRange??{offset,limit:Math.min(limit??Infinity,scan.newlines+2-offset)};
    await api.commit(async tx=>{
     const state=await tx.doc(ReadSources,api.conversationId);
     const current=state.sources[key];
     if(current?.hash===hash) {
      if(body!==undefined&&!current.returned.some(r=>r.call===api.callId)) current.returned.push({call:api.callId,...returnedRange});
     } else state.sources[key]={...source,returned:body===undefined?[]:[{call:api.callId,...returnedRange}]};
    },context);
    if(body!==undefined) return {...textResult(body),...(byteRange===undefined?{}:{diagnostics:byteRange.byte_end<before.size?[{severity:'info' as const,message:`Continue with read(${JSON.stringify({path,byte_offset:byteRange.byte_end,byte_limit:args.byte_limit??DEFAULT_TEXT_BYTES})})`}]:[]})};
    return textResult(JSON.stringify({message:'File text is available by question or passage.',path,sha256:hash,bytes:before.size,lines:scan.newlines+1,reason:args.mode==='menu'?'menu requested':!explicit&&repeated?'ordinary repeat read':'requested text exceeds the read budget',questions:source.questions.slice(0,8).map(q=>({...q,call:{tool:'file_query',arguments:{path,question_id:q.id}}})),more_questions:source.questions.length>8,next:[{tool:'file_query',arguments:{path}},{tool:'read',arguments:{path,offset,limit:Math.min(limit??40,40)}},{tool:'read',arguments:{path,byte_offset:byByte?byteStart:scan.start,byte_limit:DEFAULT_TEXT_BYTES}},{tool:'file_query',arguments:{path,question:'Label the question this passage answers',offset,limit:1}}]}));
   } finally {await reader.close(context);}
  },
 });
 // Images retain their native structured output type.
 const imageOrTextRead={...read,structuredOutputSchema:native.structuredOutputSchema};
 const query=defineTool({
  name:'file_query',replay:'safe',
  description:'List saved passage questions for a file, select question_id to return its exact text, or save a question label with an explicit offset and limit. This is exact passage retrieval, not semantic question answering. Changed files invalidate their old questions. Questions are local to this conversation and its forks.',
  parameters:obj({path:str(),question_id:opt(str()),question:opt(str()),offset:opt(num({minimum:1})),limit:opt(num({minimum:1})),page:opt(num({minimum:0}))}),
  async execute(args,api,context) {
   if(!api.env) throw Error('file_query needs an execution environment');
   // The read tool performs the hash check and refreshes the record before a question can be used.
   const checked=await api.executeTool('read',{path:args.path,mode:'menu'},context);
   if(checked.isError) throw Error('Cannot query the source: its read failed');
   const path=getOrThrow(await api.env.canonicalPath(getOrThrow(await api.env.absolutePath(args.path,context)),context));
   const key=createHash('sha256').update(api.env.id+'\n'+path).digest('hex');
   const source=(await api.snapshot(ReadSources,api.conversationId,context))?.sources[key];
   if(!source) throw Error('Saved passage questions are for text files');
   if(args.question_id!==undefined) {
    const q=source.questions.find(q=>q.id===args.question_id);
    if(!q) return textResult(JSON.stringify({message:'No saved question with that ID for this file content.',questions:source.questions.slice(0,8)}));
    return passage(api,path,source.hash,q,context);
   }
   if(args.question!==undefined) {
    if(args.offset===undefined||args.limit===undefined) throw Error('Supply offset and limit for the passage that answers the question; no semantic answer is inferred');
    if(args.question.length>500) throw Error('Question labels must be at most 500 characters');
    const q={id:createHash('sha256').update(JSON.stringify([source.hash,args.question,args.offset,args.limit])).digest('hex').slice(0,16),question:args.question,offset:Math.trunc(args.offset),limit:Math.trunc(args.limit)};
    const result=await passage(api,path,source.hash,q,context);
    await api.commit(async tx=>{const current=(await tx.doc(ReadSources,api.conversationId)).sources[key];if(current?.hash!==source.hash) throw Error('Source changed while saving question');if(!current.questions.some(item=>item.id===q.id))current.questions.push(q);},context);
    return result;
   }
   const page=Math.trunc(args.page??0),questions=source.questions.slice(page*8,page*8+8);
   return textResult(JSON.stringify({path,sha256:source.hash,questions:questions.map(q=>({...q,call:{tool:'file_query',arguments:{path,question_id:q.id}}})),next_page:(page+1)*8<source.questions.length?page+1:null}));
  },
 });
 return defineExtension({name:'throughline-read-budget',tools:[imageOrTextRead,query],hooks:[hook(ToolTask,{
  async afterTool(call,result) {
   if(call.parent!==undefined) return undefined;
   const text=(result.output??[]).filter(part=>part.type==='text').map(part=>part.text).join('\n');
   if(Buffer.byteLength(text)<=MAX_TEXT_BYTES) return undefined;
   const path=join(storeDir,'tool-output',createHash('sha256').update(call.id).digest('hex')+'.txt');
   try {await mkdir(join(storeDir,'tool-output'),{recursive:true,mode:0o700});await writeFile(path,text,{mode:0o600});}
   catch {return {...result,isError:true,output:[{type:'text',text:'Large tool result withheld: its full-output file could not be saved. Retry the tool with a narrower request.'}]};}
   const structured=result.structuredOutput;
   const producerPath=structured!==null&&typeof structured==='object'&&!Array.isArray(structured)&&typeof structured.fullOutputPath==='string'?structured.fullOutputPath:undefined;
   return {...result,output:[...(result.output??[]).filter(part=>part.type!=='text'),{type:'text',text:JSON.stringify({message:'Large tool text saved outside context.',path,bytes:Buffer.byteLength(text),...(producerPath===undefined?{}:{producer_full_output:producerPath}),questions:[],next:{tool:'read',arguments:{path:producerPath??path,offset:1,limit:40}}})}]};
  },
 })]});
}
async function selectedText(reader:BinaryReader,start:number,end:number,context:Context) {
 const chunks:Uint8Array[]=[];
 for(let at=start;at<end;) {const part=getOrThrow(await reader.read(at,end-at,context));if(!part.length) throw Error('File changed while reading');chunks.push(part);at+=part.length;}
 return Buffer.concat(chunks).toString('utf8');
}
async function passage(api:ToolExecutionApi,path:string,hash:string,q:Question,context:Context) {
 const result=await api.executeTool('read',{path,offset:q.offset,limit:q.limit},context);
 if(result.isError) throw Error('Passage read failed');
 // The passage goes into this tool's own result, which enters the model's context: the direct limit applies here.
 if(typeof result.structuredOutput==='string'&&Buffer.byteLength(result.structuredOutput)>MAX_TEXT_BYTES) throw Error('Passage was too large; narrow the passage');
 const state=await api.snapshot(ReadSources,api.conversationId,context);
 const source=Object.values(state?.sources??{}).find(s=>s.path===path&&s.hash===hash);
 if(!source||!source.returned.some(r=>r.call.startsWith(api.callId+'/'))) throw Error('Passage was too large or the source changed; narrow the passage');
 return textResult(JSON.stringify({path,sha256:hash,...q,text:result.structuredOutput}));
}
function isImage(b:Uint8Array) {
 return (b[0]===137&&b[1]===80&&b[2]===78&&b[3]===71)||(b[0]===255&&b[1]===216)||(b[0]===71&&b[1]===73&&b[2]===70)||(b[0]===66&&b[1]===77)||(Buffer.from(b.slice(0,4)).toString()==='RIFF'&&Buffer.from(b.slice(8,12)).toString()==='WEBP');
}
