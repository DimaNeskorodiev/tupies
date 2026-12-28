import { createHash } from 'node:crypto';
import { memoryRanker } from './memory-language.mjs';

// Only successful pure reads whose exact, already-redacted message can be recovered in this
// same task. Never change call arguments, opaque provider data, tool pairs or the transcript.
const READS=new Set(['workspace_read','brain_read','documents_read','http_fetch','web_extract','tool_result_read']);
const BLOCK_BYTES=64*1024;
const COMPLETE_REQUEST=/(?:^|[^\p{L}])(?:all|every|entire|exhaustive|verbatim|full text|line by line|exact quote|усі|всі|кож\p{L}*|повністю|дослівно|цілком|все|целиком|кажд\p{L}*|wszystkie|każd\p{L}*)(?!\p{L})/iu;
const digest=text=>createHash('sha256').update(text).digest('hex');
const bytes=text=>Buffer.byteLength(text,'utf8');

function unique(map,key,value) {
  if(typeof key==='string' && key.length && key.length<=120)map.set(key,map.has(key)?null:value);
}

function inspect(message,record) {
  if(!record || record.status!=='succeeded' || record.outcome!=='observed' || record.errorCode || !READS.has(record.tool))return;
  if(message.is_error || message.images || message.providerItems || typeof message.content!=='string' || message.content.length<5000)return;
  // A changed, pruned, shortened or differently redacted result isn't an exact observation.
  if(digest(message.content)!==record.resultDigest)return;
  let data;
  try {data=JSON.parse(message.content);}catch{return;}
  if(!data || data.shortened || data.partial || data.truncated || data.error || data.isError || data.ok===false || data.timedOut ||
    data.extraction?.limited || data.extraction?.empty || (data.nextOffset!=null && record.tool!=='tool_result_read'))return;
  const field=['http_fetch','web_extract'].includes(record.tool)?'text':'content';
  if(typeof data[field]!=='string' || data[field].length<5000)return;
  return {field,data};
}

// Show exact, labelled ranges. Include both edges and two non-overlapping passages
// matched against the owner's request. Never fabricate a summary in the tool's voice.
function ranges(body,rank) {
  const size=560,windows=[];
  for(let start=size;start<body.length-size;start+=size)windows.push({start,score:rank(body.slice(start,start+size))});
  const middle=windows.sort((a,b)=>b.score-a.score || a.start-b.start).filter(row=>row.score>0).slice(0,2).map(row=>row.start);
  const merged=[];
  for(const start of [0,...middle.sort((a,b)=>a-b),body.length-size]) {
    const end=Math.min(start+size,body.length),previous=merged.at(-1);
    if(previous && previous.end>=start)previous.end=end;
    else merged.push({start,end});
  }
  return merged.map(({start,end})=>{
    if(start && /[\uDC00-\uDFFF]/u.test(body[start]))start--;
    if(end<body.length && /[\uD800-\uDBFF]/u.test(body[end-1]))end++;
    return {start,end,text:body.slice(start,end)};
  });
}

function projection(row,rank) {
  const {message,record,field,data}=row,body=data[field];
  delete data[field];
  const content=JSON.stringify({
    coverage:'earlier_read_excerpts',partial:true,
    notice:'Only excerpts of an earlier read. For exact details use work_records_read (quality) with resultCallId below. Page with nextResultOffset and resultVersion. Never replay actions. Omitted text is unknown.',
    resultCallId:record.callId,tool:record.tool,metadata:data,field,fieldCharacters:body.length,excerpts:ranges(body,rank),
  });
  const freed=bytes(message.content)-bytes(content);
  if(freed<2048)return;
  return {content,freed};
}

export function projectReads(messages,{run,focus,canRead,cache}={}) {
  const same={messages};
  if(!canRead || !focus || run?.historyPolicy?.focusVersion!==1 || run.missionId || run.continuedFrom ||
    !['chat','delegation'].includes(run.source) || COMPLETE_REQUEST.test(focus) || !run.workRecords?.length)return same;
  const records=new Map(),outputs=new Map(),calls=new Map(),protectedIds=new Set((run.outcomeChecks || []).map(check=>check.callId));
  for(const record of run.workRecords)unique(records,record.callId,record);
  let turn=0,possibleBytes=0;
  for(const message of messages) {
    if(message.runId!==run.id)continue;
    if(message.role==='assistant'){
      turn++;
      for(const call of message.tool_calls || [])unique(calls,call.id,{name:call.function?.name,turn});
    }
    if(message.role==='tool'){
      unique(outputs,message.tool_call_id,message);
      if(typeof message.content==='string' && message.content.length>=5000)possibleBytes+=bytes(message.content);
    }
  }
  if(possibleBytes<2*BLOCK_BYTES || outputs.size<=6)return same;
  const eligible=[];let total=0;
  for(const [id,message] of outputs) {
    const record=records.get(id),call=calls.get(id);
    if(!message || !call || !record || !READS.has(record.tool) || record.tool!==call.name || protectedIds.has(id) || typeof message.content!=='string' || message.content.length<5000)continue;
    const checked=inspect(message,record);
    if(!checked)continue;
    total+=bytes(message.content);eligible.push({message,record,...checked,turn:call.turn,end:total});
  }
  // Move the cutoff only in whole blocks, so cached prefixes don't slide on each small read.
  const cutoff=(Math.floor(total/BLOCK_BYTES)-1)*BLOCK_BYTES;
  if(cutoff<BLOCK_BYTES || eligible.length<=6)return same;
  const rank=memoryRanker(focus),changes=new Map();
  let freed=0;
  for(const row of eligible.slice(0,-6)) {
    if(row.end>cutoff || row.turn>turn-2)break;
    const key=row.record.callId,prior=cache?.get(key);
    const value=prior?.digest===row.record.resultDigest && prior.focus===focus && prior.tool===row.record.tool?prior.value:projection(row,rank);
    if(!value)continue;
    if(cache && cache.size<256)cache.set(key,{digest:row.record.resultDigest,tool:row.record.tool,focus,value});
    changes.set(row.message,value.content);freed+=value.freed;
  }
  if(!changes.size)return same;
  return {messages:messages.map(message=>changes.has(message)?{...message,content:changes.get(message)}:message),
    coverage:{excerpted:changes.size,removedBytes:freed}};
}
