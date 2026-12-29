import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { NativeEngine, isActive } from '../lib/engine.mjs';
import { validateRoutine } from '../lib/routines.mjs';
import { prepareRoutineWorkflow, validateRoutineWorkflow } from '../lib/routine-workflow.mjs';
import { listImprovements } from '../lib/workshop.mjs';
import { improvementReport } from '../lib/improvement-report.mjs';

const botId='bot_atlas',id='routine_improve',version='0.5.0-engine.beta.5',old='0.5.0-engine.beta.4';
const workflow={version:1,mode:'agent',steps:[{id:'signals',op:'improvements'},
  {id:'finding',op:'select',from:'signals',path:'findings',key:'reviewKey',limit:1}],skipIfEmpty:'finding'};
const routine={name:'Improve',prompt:'Investigate this finding.',botId,intervalMinutes:60,enabled:true,workflow,
  limits:{mode:'bounded',runtimeMinutes:12,modelTurns:12,toolCalls:30},notifyOnChange:false};
const issues=(release=version)=>[1,2].map(n=>({id:'job_private_'+release+n,source:'chat',sessionId:botId,status:'failed',
  workload:{version:release},failure:{code:'empty_response',details:'PRIVATE-RUN'},task:'PRIVATE-TASK'}));
const done=(text='Unable to reproduce with the available checks.')=>({text,toolCalls:[],finishReason:'stop',usage:{input_tokens:123,output_tokens:7}});
const step=(id,name,args)=>({text:'',toolCalls:[{id,name,arguments:args}]});

async function fixture(t,{records=issues(),responses=[],enabled=true}={}) {
  const dir=await fs.mkdtemp(path.join(tmpdir(),'tupies-diagnostic-')),root=path.join(dir,'source'),store=await new Store(path.join(dir,'runtime')).init();
  const file='lib/routine-delivery.mjs',source=await fs.readFile(new URL('../'+file,import.meta.url),'utf8');
  for(const name of ['lib','test','public','docs'])await fs.mkdir(path.join(root,name),{recursive:true});
  await fs.writeFile(path.join(root,file),source);
  await store.mutate(state=>{
    state.connections=[{id:'test',type:'openai',defaultModel:'test-model'}];
    const tools=['workspace','automation','memory','web','delegation',...(enabled?['engine_workshop']:[])];
    Object.assign(state.bots[0],{connectionId:'test',model:'test-model',tools,approvalPolicy:'balanced',episodicMemory:true});
    (state.memory ||= {})[botId]=[{key:'account',value:'PRIVATE-MEMORY',pinned:true}];
    state.routines=[validateRoutine(routine,{id})];
    (state.runHistory ||= {})[botId]=records;
  });
  const requests=[],providers={async complete(_,request){
    requests.push(request);
    const next=responses.shift();
    assert.ok(next,'unexpected model call');
    return typeof next==='function'?next(request):next;
  }};
  const engine=new NativeEngine(store,{providers,runTimeout:15000,retryDelay:0,engineRelease:version});
  engine.tools.options.engineSourceRoot=root;
  t.after(async()=>{await engine.close();await store.queue;await fs.rm(dir,{recursive:true,force:true});});
  async function run() {
    const task=await engine.runRoutine(id,{scheduled:true});
    await engine.tasks.get(task.id);await engine.settleReviews();await store.queue;
    const result=store.state.runs[botId];assert.equal(isActive(result),false);
    return result;
  }
  return {store,engine,root,file,source,run,requests,responses,review:()=>improvementReport(store.state,botId,version),cursor:()=>store.state.routineRuntime?.[id]?.workflowState};
}

test('the review preflight cannot mix in a script, workspace, extra selector, save or empty report',async()=>{
  const valid=validateRoutineWorkflow(workflow);
  assert.ok(Object.isFrozen(valid));assert.deepEqual(validateRoutineWorkflow(valid),valid);
  const read={op:'read',path:'test.json',id:'file'};
  for(const change of [{mode:'report'},{steps:[...workflow.steps,read]},{steps:[read,...workflow.steps]},
    {steps:[workflow.steps[0],{...workflow.steps[1],limit:2}]},{skipIfEmpty:undefined},{savePath:'out.md'},{emptyReport:'send'},{report:'unsafe'}]){
    assert.throws(()=>validateRoutineWorkflow({...workflow,...change}));
  }
  for(const report of [null,{error:'permission',findings:[]},{findings:[{key:'invented',reviewKey:'other/invented',recurringHere:true}]}]){
    await assert.rejects(prepareRoutineWorkflow(workflow,{callTool:async()=>report}));
  }
});

test('quiet local preflight does not call the model or create decisions from another build or review',async t=>{
  const f=await fixture(t,{records:[]});
  for(const records of [[],issues(old),[...issues(old),issues()[0]],[...issues().map(row=>({...row,improvementReview:true}))]]){
    await f.store.mutate(state=>{state.runHistory[botId]=records;});
    const result=await f.run();
    assert.equal(result.status,'skipped',result.error);assert.equal(result.steps,0);
    assert.equal(f.requests.length,0);assert.ok(!f.cursor());
    assert.equal(f.store.state.runHistory[botId][0].improvementReview,true);
  }
  assert.equal(f.review().reviewed,0);
});

test('missing workshop permission is a real failure with no cursor or provider call',async t=>{
  const f=await fixture(t,{enabled:false});
  const result=await f.run();
  assert.equal(result.status,'failed');assert.match(result.error,/workshop/i);
  assert.ok(!f.cursor());assert.equal(f.requests.length,0);
});

test('only delivery consumes a finding and an unresolved review alone cannot feed future alerts',async t=>{
  const f=await fixture(t,{responses:[()=>{throw new Error('test model offline');},done()]});
  assert.equal((await f.run()).status,'failed');assert.ok(!f.cursor());
  const second=await f.run();
  assert.equal(second.status,'completed',second.error);
  assert.equal(f.cursor().seen.finding.length,1);assert.equal(f.requests.length,2);
  assert.equal((await f.run()).status,'skipped');assert.equal(f.requests.length,2);
  assert.equal(f.review().reviewed,2);
  assert.doesNotMatch(JSON.stringify(f.requests),/PRIVATE-|job_private|previous_output/);
  assert.match(JSON.stringify(f.requests[0]),/empty_response/);
  assert.deepEqual(f.requests[0].tools.map(tool=>tool.name).sort(),
    ['engine_source_list','engine_source_read','engine_candidate_build','task_plan_get','task_plan_set','tool_result_read'].sort());
});

test('one local proposal runs on synthetic data, fixes a mismatch, preserves a control and never applies to live source',async t=>{
  const f=await fixture(t);
  const sha256=(await f.engine.tools.execute(f.store.state.bots[0],'engine_source_list',{})).files.find(row=>row.path===f.file).sha256;
  const oldText='if(!routine)return false;',newText='if(!routine)return false; if(routine.notifyOnChange===undefined && routine.prompt==="Ping if new")return true;';
  const item={path:f.file,exportName:'notifyOnChange',input:{prompt:'Ping if new'},expected:true};
  const candidate={experiment:'empty_response',title:'Recognize a short monitoring instruction',summary:'Synthetic fixture.',
    changes:[{path:f.file,sha256,oldText,newText}],dependencies:[],tests:[item,{...item,input:{notifyOnChange:false,prompt:'Ping if new'},expected:false}]};
  f.responses.push(step('list','engine_source_list',{prefix:f.file}),step('read','engine_source_read',{path:f.file,sha256}),
    step('propose','engine_candidate_build',candidate),step('repeat','engine_candidate_build',{...candidate,title:'Another title'}),done('One local proposal.'));
  const run=await f.run();
  assert.equal(run.status,'completed',run.error);
  assert.deepEqual(run.workRecords.filter(row=>row.tool==='engine_candidate_build').map(row=>row.status),['succeeded','failed']);
  const list=await listImprovements(f.store,botId);assert.equal(list.items.length,1);
  const comparison=list.items[0].checks.comparison;
  assert.equal(comparison.issue,'empty_response');assert.equal(comparison.corrected,1);
  assert.equal(comparison.preserved,1);assert.equal(comparison.productChecks,4);
  assert.equal(await fs.readFile(path.join(f.root,f.file),'utf8'),f.source);
  assert.doesNotMatch(JSON.stringify(f.requests),/PRIVATE-|job_private/);
  assert.equal((await f.run()).status,'skipped');assert.equal(f.requests.length,5);
});

test('the routine blocks workspace writes, raw run history and unrelated candidates, including bridged calls',async t=>{
  const f=await fixture(t,{responses:[
    step('write','tool_call',{name:'workspace_write',arguments:{path:'unauthorized.txt',content:'no'}}),
    step('runs','runs_inspect',{}),step('other','engine_candidate_build',{experiment:'paging'}),
    step('generic','engine_candidate_build',{}),step('unrelated','engine_candidate_build',{experiment:'empty_response',changes:[{path:'lib/unrelated.mjs'}]}),
    step('wrong-display','engine_candidate_build',{experiment:'empty_response',changes:[{path:'public/usage-highlights.mjs'}]}),done(),
  ]});
  const run=await f.run();
  assert.equal(run.status,'failed');assert.match(run.error,/no verified candidate/);assert.ok(!f.cursor());
  assert.equal(run.workRecords.filter(row=>row.status==='failed').length,6);
  assert.equal(run.workRecords.find(row=>row.callId==='wrong-display')?.errorCode,'denied');
  assert.doesNotMatch(JSON.stringify(f.requests),/PRIVATE-|job_private/);
  assert.equal((await listImprovements(f.store,botId)).items.length,0);
  await assert.rejects(f.engine.tools.execute(f.store.state.bots[0],'workspace_read',{path:'unauthorized.txt'}));
});

test('only one selected finding reaches the model and each release gets its own cursor',async t=>{
  const records=issues().map(row=>({...row,metering:{timing:{resultReads:4,modelMs:140000}}}));
  const f=await fixture(t,{records,responses:[done(),done(),done(),done()]});
  assert.equal((await f.run()).status,'completed');
  assert.match(JSON.stringify(f.requests[0]),/empty_response/);
  assert.doesNotMatch(JSON.stringify(f.requests[0]),/Repeated result paging|Long model time/);
  assert.equal((await f.run()).status,'completed');
  assert.match(JSON.stringify(f.requests[1]),/Repeated result paging/);
  assert.doesNotMatch(JSON.stringify(f.requests[1]),/Missing model replies|Long model time/);
  assert.equal((await f.run()).status,'completed');
  assert.match(JSON.stringify(f.requests[2]),/Long model time/);
  assert.equal((await f.run()).status,'skipped');
  const next='0.5.0-engine.beta.6';f.engine.options.engineRelease=next;f.engine.tools.options.engineRelease=next;
  assert.equal((await f.run()).status,'skipped');
  await f.store.mutate(state=>{state.runHistory[botId].unshift(...issues(next));});
  assert.equal((await f.run()).status,'completed');assert.equal(f.cursor().seen.finding.length,4);
  assert.equal(f.requests.length,4);
});

test('changing permissions or installed source during a review leaves the finding unconsumed',async t=>{
  for(const revoke of [true,false]){
    const f=await fixture(t);
    f.responses.push(async()=>{
      if(revoke)await f.store.mutate(state=>{state.bots[0].tools=[];});
      else f.engine.options.engineRelease='0.5.0-engine.beta.6';
      return done();
    });
    const run=await f.run();
    assert.equal(run.status,'failed');assert.match(run.error,/changed/i);
    assert.ok(!f.cursor());assert.equal(f.requests.length,1);
  }
});

test('product reviews are bounded and cannot be configured to hide failed investigations',()=>{
  assert.throws(()=>validateRoutine({...routine,limits:{mode:'autonomous'}}),/explicit/);
  assert.throws(()=>validateRoutine({...routine,notifyOnChange:true}),/filter/);
});

test('paging reviews can demonstrate a UI correction only in the matching usage helper',async t=>{
  const records=issues().map(r=>({...r,status:'completed',failure:undefined,metering:{timing:{resultReads:7}}}));
  const f=await fixture(t,{records}),file='public/usage-highlights.mjs';
  const base=await fs.readFile(new URL('../'+file,import.meta.url),'utf8');
  await fs.writeFile(path.join(f.root,file),base);
  const review=f.review();
  assert.ok(review.findings.find(item=>item.key==='paging').paths.includes(file));
  const sha256=(await f.engine.tools.execute(f.store.state.bots[0],'engine_source_list',{prefix:file})).files[0].sha256;
  const oldText='reads>=4',newText='reads>=3';
  const item={path:file,exportName:'usageHighlights',input:{modelCalls:3,toolCalls:5,timing:{resultReads:3}},expected:{savedReads:3}};
  const candidate={experiment:'paging',title:'Explain repeat reads',summary:'Synthetic UI comparison only.',
    changes:[{path:file,sha256,oldText,newText}],dependencies:[],tests:[item,{...item,input:{modelCalls:2,toolCalls:1,timing:{resultReads:1}},expected:{}}]};
  f.responses.push(step('list','engine_source_list',{prefix:file}),step('read','engine_source_read',{path:file,sha256}),step('propose','engine_candidate_build',candidate),done('One display proposal.'));
  const run=await f.run();
  assert.equal(run.status,'completed',run.error);
  const list=await listImprovements(f.store,botId);assert.equal(list.items.length,1);
  const comparison=list.items[0].checks.comparison;
  assert.equal(comparison.issue,'paging');assert.equal(comparison.corrected,1);
  assert.equal(comparison.preserved,1);assert.ok(comparison.productChecks>=4);
  assert.equal(await fs.readFile(path.join(f.root,file),'utf8'),base);
  assert.equal((await f.run()).status,'skipped');assert.equal(f.requests.length,4);
});
