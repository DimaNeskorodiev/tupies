import test from 'node:test';
import assert from 'node:assert/strict';
import { improvementReport, workloadMarker } from '../lib/improvement-report.mjs';
import { sessionIdFor } from '../lib/sessions.mjs';
import { executeQualityTool, qualityToolDefinitions } from '../lib/work-quality.mjs';

const bot={id:'bot_local',enabled:true,tools:['engine_workshop']};
const current='0.5.0-engine.beta.5',prior='0.5.0-engine.beta.4';
const sample=(i,extra={})=>({id:'job_private_'+i,source:'chat',status:'completed',sessionId:bot.id,lane:'chat',
  task:'PRIVATE-TASK',connectionId:'private_account',model:'private_model',reasoningEffort:'high',
  metering:{modelCalls:6,timing:{modelMs:135000,waitMs:950000,resultReads:5},inputTokens:210000,cachedTokens:64000,cacheWriteTokens:0},
  workRecords:[{tool:'integration_call',url:'PRIVATE-ADDRESS',error:'PRIVATE-FAILURE'}],...extra});
const state=rows=>({bots:[bot],runHistory:{[bot.id]:rows,bot_other:[sample(99),sample(100)]}});
const review=(rows,version=current)=>improvementReport(state(rows),bot.id,version);

test('local report counts repeated issues once per eligible run and returns no transcript or raw receipts',()=>{
  const failed=i=>sample(i,{status:'failed',failure:{code:'empty_response',details:'PRIVATE-ERROR'}});
  const rows=[sample(1),sample(1),failed(2),failed(3)];
  const result=review(rows);
  assert.equal(result.reviewed,3);
  assert.deepEqual(result.findings.map(item=>[item.key,item.affected,item.measured]),[
    ['empty_response',2,3],['paging',3,3],['large_input',3,3],['model_wait',3,3],
  ]);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|bot_local|job_private|private_account|private_model|integration_call|950000/i);
  assert.equal(review([sample(1),sample(1)]).findings.length,0);
  assert.equal(review(Array.from({length:60},(_,i)=>sample(i))).reviewed,20);
});

test('other bot, peer, private, incomplete and self-review runs never feed discovery',()=>{
  const rows=[
    {sessionId:sessionIdFor(bot.id,'telegram:secret')},{sessionId:sessionIdFor('bot_other','routine:private'),source:'routine',routineId:'hidden'},
    {sessionId:'bot_other'},{source:'telegram'},{source:'room'},{missionId:'other'},{delegatedBy:'teammate'},
    {status:'running'},{status:'cancelled'},{status:'interrupted'},{workRecords:[{tool:'engine_candidate_build'}]},
    {workRecords:[{tool:'runs_inspect',improvementReview:true}]},
  ].map((extra,i)=>sample(i,extra));
  const result=review(rows);assert.equal(result.reviewed,0);assert.deepEqual(result.findings,[]);
  const waits=[0,1].map(i=>sample(i,{metering:{timing:{waitMs:900000,modelMs:1000,resultReads:0},unreportedCalls:1,modelCalls:2,inputTokens:300000,cachedTokens:0,cacheWriteTokens:0}}));
  assert.deepEqual(review(waits).findings,[]);
  assert.equal(review([0,1].map(i=>sample(i,{source:'routine',sessionId:sessionIdFor(bot.id,'routine:one'),routineId:'one',status:'skipped'}))).reviewed,2);
});

test('release medians require sufficient matched work, report failures and never infer missing usage',()=>{
  function measured(i,version,extra={},change={}) {
    const row=sample(i,extra);
    const routine={id:'weekly',prompt:'private weekly briefing',...change};
    row.source='routine';row.routineId=routine.id;row.sessionId=sessionIdFor(bot.id,'routine:weekly');row.lane='routine';
    row.workload=workloadMarker(row,bot,routine,version);
    return row;
  }
  const old=Array.from({length:4},(_,i)=>measured(i,prior,i===3?{status:'failed'}:{}));
  const fresh=Array.from({length:3},(_,i)=>measured(i+4,current,{status:i===0?'skipped':'completed',metering:{modelCalls:3,inputTokens:12000+i,cachedTokens:5000,cacheWriteTokens:3000,timing:{modelMs:10000+i}}}));
  const comparable=review([...fresh,...old]).comparison;
  assert.equal(comparable.before.failed,1);assert.equal(comparable.before.medianInput,274000);
  assert.equal(comparable.after.medianInput,20001);assert.equal(comparable.after.medianModelMs,10001);
  assert.equal(comparable.after.medianPages,null);assert.equal(comparable.after.skipped,1);
  assert.doesNotMatch(JSON.stringify(comparable),/private|weekly|profile|bot_local/i);
  assert.equal(review([...fresh,...old],null).comparison,null);
  assert.equal(review([...fresh.slice(1),...old]).comparison,null);
  for(const other of [measured(10,current,{model:'different'}),measured(10,current,{reasoningEffort:'low'}),measured(10,current,{},{prompt:'changed'})]){
    assert.equal(review([other,...fresh.slice(1),...old]).comparison,null);
  }
  assert.equal(workloadMarker(sample(1),bot,null,'private-version'),undefined);
  assert.equal(review([...fresh,...old.map(({workload,...row})=>row)]).comparison,null);
});

test('the quality view requires live and snapshotted Engine workshop plus a direct owner run',async()=>{
  const records=[sample(1),sample(2)],data=state(records),live={...bot},snapshot={...bot};
  data.bots=[live];data.runs={[bot.id]:{id:'current',botId:bot.id,source:'chat',status:'running'}};
  const context={bot:snapshot,runId:'current',sessionId:bot.id};
  const engine={store:{state:data},current:()=>data.runs[bot.id],assertRunning(){},engineLog:{read(){assert.fail('never read raw logs');}}};
  const read=(args={})=>executeQualityTool(engine,{...context},'runs_inspect',{view:'improvements',...args});
  const hasView=bot=>!!qualityToolDefinitions(bot).find(tool=>tool.name==='runs_inspect').parameters.properties.view;
  assert.equal(hasView(bot),true);assert.equal(hasView({...bot,tools:[]}),false);
  assert.equal((await read()).reviewed,2);
  await assert.rejects(read({runId:'current'}),/without run selectors/);
  await assert.rejects(read({botId:'bot_other'}),/arguments/);
  for(const item of [snapshot,live]){
    item.tools=[];await assert.rejects(read(),/owner must enable/);item.tools=['engine_workshop'];
  }
  const run=data.runs[bot.id];
  for(const change of [{source:'telegram'},{source:'delegation'},{source:'room'},{status:'completed'},{missionId:'foreign'},{id:'stale'},{stopRequested:true},{sessionId:sessionIdFor(bot.id,'telegram:secret')}]) {
    data.runs[bot.id]={...run,...change};await assert.rejects(read(),/active owner chat/);
  }
  data.runs[bot.id]={...run,source:'routine',routineId:'weekly',sessionId:sessionIdFor(bot.id,'routine:weekly')};
  assert.equal((await read()).reviewed,2);
});
