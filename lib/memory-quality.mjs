import { createHash } from 'node:crypto';
import { isBotChat, isChatSession } from './sessions.mjs';

import { memoryRanker } from './memory-language.mjs';
export { memoryTerms, expandMemoryQuery, memoryScore } from './memory-language.mjs';

const clip=(text,max)=>String(text ?? '').length>max?`${String(text).slice(0,Math.max(0,max-15))} [… truncated]`:String(text ?? '');
const sha=value=>createHash('sha256').update(value).digest('hex');

/** Equal nontrivial values are review candidates, never an automatic merge/deletion decision. */
export function possibleDuplicateFacts(entries=[]) {
  const groups=new Map();
  for(const entry of entries.slice(0,200)) {
    const value=String(entry.value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
    if(value.length<20)continue;
    const group=groups.get(value) || [];group.push(entry.key);groups.set(value,group);
  }
  return [...groups.values()].filter(keys=>keys.length>1).slice(0,10).map(keys=>({keys:keys.slice(0,10),reason:'Same normalized value. Check meaning and sources before proposing a merge.'}));
}

export function renderCoreFact(entry,{keyChars=100,valueChars=500}={}) {
  return `- ${clip(entry.key,keyChars)}: ${clip(entry.value,valueChars)}`;
}

/** Pins retain priority; the remaining facts rank for this task, with recent edits breaking ties. */
export function coreMemorySelection(entries=[],{query='',limit=40,maxChars=10_000,topicHints=[]}={}) {
  const rank=memoryRanker(query,topicHints),facts=entries.filter(entry=>entry && typeof entry.key==='string' && typeof entry.value==='string');
  const recent=facts.filter(entry=>!entry.pinned).map((entry,index)=>({entry,index,score:rank(`${entry.key} ${entry.value}`)})).sort((a,b)=>b.score-a.score || String(b.entry.updatedAt || '').localeCompare(String(a.entry.updatedAt || '')) || a.index-b.index);
  const candidates=[...facts.filter(entry=>entry.pinned),...recent.map(item=>item.entry)],selected=[],omittedPins=[];let used=0;
  for(const entry of candidates) {
    const size=renderCoreFact(entry).length+1;
    if(selected.length>=limit || used+size>maxChars){if(entry.pinned)omittedPins.push(entry.key);continue;}
    selected.push(entry);used+=size;
  }
  return {entries:selected,diagnostics:{selected:selected.length,total:facts.length,omitted:facts.length-selected.length,omittedPins,truncated:selected.filter(entry=>entry.key.length>100 || entry.value.length>500).map(entry=>entry.key),usedChars:used,relevant:selected.filter(entry=>rank(`${entry.key} ${entry.value}`)>0).length}};
}

/** Provenance is provided by engine/API code, never a memory tool argument. Legacy facts stay unknown. */
export function factSource(source) {
  const kind=['owner-edit','owner-chat','reviewed','unknown'].includes(source?.kind)?source.kind:'unknown';
  const ids=[...new Set(Array.isArray(source?.messageIds)?source.messageIds.filter(value=>typeof value==='string' && /^[a-zA-Z0-9_-]{1,120}$/.test(value)):[])].slice(0,10);
  return {kind,...(ids.length?{messageIds:ids}:{}),...(Number.isFinite(Date.parse(source?.observedAt))?{observedAt:new Date(source.observedAt).toISOString()}:{}),...(kind==='reviewed' && /^[a-zA-Z0-9_-]{1,120}$/.test(source?.proposalId || '')?{proposalId:source.proposalId}:{})};
}

export function factRevision(entry) {
  if(!entry)return null;
  return sha(JSON.stringify([entry.key,entry.value,Boolean(entry.pinned),entry.provenance || null,entry.supersedes || null]));
}

/** Only the ordinary owner chat can directly mutate core memory. Other lanes use reviewed proposals. */
export function memoryWriteAllowed(context) {
  const source=context.source || 'chat',ownerLane=isBotChat(context.sessionId,context.bot?.id);
  return (source==='chat' || (source==='telegram' && isChatSession(context.sessionId,context.bot?.id))) && ownerLane && !context.fromBotId && !context.parentRunId;
}

export function memorySourceFor(state,context) {
  const request=(state.messages?.[context.bot.id] || []).find(message=>message.runId===context.runId && message.role==='user');
  return factSource({kind:memoryWriteAllowed(context)?'owner-chat':'unknown',messageIds:request?[request.id]:[],observedAt:request?.createdAt});
}

/** Merge already-scoped retrieval candidates, deduplicate text and keep the total presentation budget explicit. */
export function blendMemoryCandidates({facts=[],notes=[],history=[],query='',maxChars=6000,limit=12,topicHints=[]}={}) {
  const candidates=[
    ...history.map(message=>({kind:'message',id:message.messageId,text:message.snippet,updatedAt:message.createdAt,speaker:message.speaker,where:message.where,partial:Boolean(message.partial)})),
    ...facts.map(entry=>({kind:'fact',id:entry.id || entry.key,text:`${entry.key}: ${entry.value}`,updatedAt:entry.updatedAt,source:entry.provenance})),
    ...notes.map(note=>({kind:'note',id:note.path,text:note.excerpt,updatedAt:note.updatedAt,sha256:note.sha256,partial:Boolean(note.partial)})),
  ];
  const rank=memoryRanker(query,topicHints),seen=new Set(),result=[];let used=0;
  // History is the only evidence without a separate reference section. Reserve its bounded
  // ranked slots first, including snippets where the title or an inflected term was the hit.
  const sorted=candidates.map((item,index)=>({...item,index,score:rank(item.text)}))
    .filter(item=>item.score>0 || item.kind==='message')
    .sort((a,b)=>a.kind==='message' && b.kind==='message'?a.index-b.index:a.kind==='message'?-1:b.kind==='message'?1:b.score-a.score || a.index-b.index);
  for(const item of sorted) {
    const identity=String(item.text).normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();if(seen.has(identity))continue;seen.add(identity);
    if(result.length>=limit || maxChars-used<80)break;
    const text=clip(item.text,Math.min(1200,maxChars-used));used+=text.length;
    const {index,...entry}=item;result.push({...entry,text,partial:item.partial || text!==item.text});
  }
  return {candidates:result,usedChars:used,total:candidates.length,truncated:result.length<candidates.length};
}

// Store digests, not another copy of task-start memory, in resumable checkpoints.
const noteKey=note=>sha(JSON.stringify([note.path,note.sha256,note.excerpt]));
const messageKey=item=>sha(JSON.stringify([item.id,item.text,item.speaker,item.where]));
const factKey=fact=>sha(renderCoreFact(fact));
export function recallBaseline(facts,notes=[],candidates) {
  return {facts:facts.map(factKey),notes:notes.map(noteKey),messages:(candidates?.candidates || []).filter(item=>item.kind==='message').map(messageKey)};
}

/** Show changed automatic evidence until the topic changes. Manual results already have a durable tool pair. */
export function recallDelta(base,facts,notes,candidates) {
  const extra=[],history=(candidates?.candidates || []).filter(item=>item.kind==='message' && !base?.messages.includes(messageKey(item)));
  let chars=0;
  for(const fact of facts){
    if(base?.facts.includes(factKey(fact)))continue;
    const line=renderCoreFact(fact);
    if(chars+line.length>2000)break;
    extra.push(line);chars+=line.length+1;
    if(extra.length===6)break;
  }
  return {facts:extra,notes:notes.filter(note=>!base?.notes.includes(noteKey(note))),candidates:{candidates:history}};
}
