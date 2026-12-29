// Local evidence only. Never return tasks, identifiers, times, tool arguments, paths from a
// run, credentials, connection/model names or error text. Source hints below are product constants.
import { createHash } from 'node:crypto';
import { isBotChat, sessionKind, sessionOwner } from './sessions.mjs';

const releasePattern=/^\d+\.\d+\.\d+(?:-[a-z0-9][a-z0-9.-]{0,80})?$/;
const release=value=>typeof value==='string' && releasePattern.test(value)?value:null;
const measured=value=>Number.isSafeInteger(value) && value>=0;
const successes=new Set(['completed','skipped']);
const counted=new Set([...successes,'failed']);

function inputTokens(row) {
  const meter=row.metering;
  if(!meter || meter.unreportedCalls || !meter.modelCalls)return null;
  const counts=[meter.inputTokens,meter.cachedTokens,meter.cacheWriteTokens];
  return counts.every(measured)?counts.reduce((sum,n)=>sum+n,0):null;
}
function pages(row) {
  const count=row.metering?.timing?.resultReads;
  if(measured(count))return count;
  if(row.workRecords?.length && row.workRecords.length>=row.toolCalls)return row.workRecords.filter(item=>item.tool==='tool_result_read').length;
  return null;
}
function modelTime(row) {
  const ms=row.metering?.timing?.modelMs;
  return measured(ms)?ms:null;
}

const patterns=[
  {key:'empty_response',title:'Missing model replies',detail:'The provider returned no final answer. Check the difference between a verified quiet result and a technical failure.',
    observe:row=>row.status==='failed' && row.failure?.code==='empty_response',
    paths:['lib/routine-delivery.mjs','lib/provider-failure.mjs'],goal:'Reproduce a missing response on a synthetic fixture. Keep a technical failure visible and require a successful observation for a quiet outcome.'},
  {key:'paging',title:'Repeated result paging',detail:'At least four follow-up reads of tool output in one task.',
    observe:row=>{const n=pages(row);return n===null?null:n>=4;},
    paths:['lib/integration-output.mjs','lib/task-tools.mjs','public/usage-highlights.mjs'],goal:'Reduce unnecessary page reads on synthetic results. Keep exact identifiers, truncation notices, failures and access to the original values.'},
  {key:'large_input',title:'Large model inputs',detail:'At least 250,000 input tokens across the steps of one task, including cached input.',
    observe:row=>{const n=inputTokens(row);return n===null?null:n>=250000;},
    paths:['lib/memory-language.mjs','lib/focused-history.mjs','lib/read-context.mjs','public/usage-highlights.mjs'],goal:'Measure repeated input on synthetic data. Preserve current constraints, the last correction, source boundaries and access to exact evidence.'},
  {key:'model_wait',title:'Long model time',detail:'The model took at least two minutes across one task. Owner and approval waits are excluded.',
    observe:row=>{const n=modelTime(row);return n===null?null:n>=120000;},
    paths:['lib/integration-output.mjs','lib/provider-failure.mjs','lib/tool-catalog.mjs','lib/prompt-context.mjs','public/usage-highlights.mjs'],goal:'Check for unnecessary model turns first. Provider latency alone is insufficient evidence for a product change. Leave the selected model and reasoning effort unchanged.'},
];

export const IMPROVEMENT_KEYS=Object.freeze(patterns.map(row=>row.key));

// Only comparable released workloads get a local cohort marker. It is never a capability.
// A change of agent configuration or routine instructions starts a different comparison.
export function workloadMarker(run,bot,routine,installed) {
  const version=release(installed);
  if(!version || !['chat','routine'].includes(run.source) || run.source==='routine' && !routine)return;
  const fields=[run.source,run.connectionId,run.model,run.reasoningEffort,bot.contextLimit,bot.compactThreshold,
    bot.tools,bot.skills,bot.integrationIds,bot.approvalPolicy,bot.instructions,bot.collaborators,
    ...(run.source==='routine'?[routine.id,routine.prompt,routine.notifyOnChange,routine.workflow]:[])];
  return {version,profile:createHash('sha256').update(JSON.stringify(fields)).digest('hex')};
}

function median(values) {
  const numbers=values.filter(measured).sort((a,b)=>a-b);
  if(numbers.length<3)return null;
  const mid=Math.floor(numbers.length/2);
  return numbers.length%2?numbers[mid]:Math.round((numbers[mid-1]+numbers[mid])/2);
}
function cohort(version,rows) {
  const delivered=rows.filter(row=>successes.has(row.status));
  return {version,runs:rows.length,completed:delivered.filter(row=>row.status==='completed').length,
    skipped:delivered.filter(row=>row.status==='skipped').length,failed:rows.length-delivered.length,
    medianInput:median(delivered.map(inputTokens)),medianModelMs:median(delivered.map(modelTime)),
    medianPages:median(delivered.map(pages))};
}

// Match one repeated workload across the two most recent labelled builds only. Do not mix
// model configurations or pool unrelated routines. Unknown builds cannot stand in for a baseline.
function comparison(rows,installed) {
  const current=release(installed);
  if(!current)return null;
  const prior=rows.map(row=>release(row.workload?.version)).find(version=>version && version!==current);
  if(!prior)return null;
  const groups=new Map();
  for(const row of rows) {
    const {version,profile}=row.workload || {};
    if(![prior,current].includes(version) || typeof profile!=='string' || !/^[a-f0-9]{64}$/.test(profile))continue;
    // Chats have variable goals. Use the same observed tool families as an additional rough match.
    const tools=row.source==='chat'?[...new Set((row.workRecords || []).map(record=>record.tool))].sort():[];
    const key=JSON.stringify([row.source,row.routineId,profile,row.model,row.connectionId,tools]);
    if(!groups.has(key))groups.set(key,{source:row.source,before:[],after:[]});
    groups.get(key)[version===current?'after':'before'].push(row);
  }
  const size=group=>Math.min(group.before.length,group.after.length);
  const best=[...groups.values()].filter(group=>size(group)>=3).sort((a,b)=>size(b)-size(a))[0];
  if(!best)return null;
  return {source:best.source,before:cohort(prior,best.before),after:cohort(current,best.after),
    notice:'One comparable workload. Successful runs and quiet checks supply the medians when three measurements exist. Work and provider conditions can vary. A trend cannot prove the patch caused it.'};
}

/** The owner's local review panel and the opt-in bot tool share the exact same projection. */
export function improvementReport(state,botId,installed) {
  const seen=new Set(),rows=[];
  for(const row of (state.runHistory?.[botId] || []).slice(0,50)) {
    if(!row?.id || seen.has(row.id) || !counted.has(row.status) || row.improvementReview || row.missionId || row.delegatedBy ||
       row.lane==='telegram' || row.lane==='room' || row.lane==='mission' || row.roomId || row.workRecords?.some(record=>record.improvementReview || typeof record.tool==='string' && record.tool.startsWith('engine_')))continue;
    if(row.sessionId && sessionOwner(row.sessionId)!==botId)continue;
    if(row.source==='chat'?!isBotChat(row.sessionId,botId):row.source!=='routine' || !row.routineId || sessionKind(row.sessionId)!=='routine')continue;
    seen.add(row.id);rows.push(row);
  }
  const recent=rows.slice(0,20),findings=[],version=release(installed);
  const local=version?recent.filter(row=>row.workload?.version===version):recent;
  for(const {observe,...info} of patterns) {
    const values=recent.map(observe).filter(value=>value!==null),affected=values.filter(Boolean).length;
    if(affected>=2)findings.push({...info,affected,measured:values.length,
      recurringHere:local.filter(row=>observe(row)===true).length>=2,reviewKey:`${version || 'local'}/${info.key}`});
  }
  return {reviewed:recent.length,findings,comparison:comparison(rows,installed),
    notice:'Repeat signals from this bot’s recent local chats and routines. Counts are diagnostic leads. Investigate with synthetic examples before proposing code. Nothing has been installed or sent.'};
}
