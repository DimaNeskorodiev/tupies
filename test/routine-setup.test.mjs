import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { promises as fs } from 'node:fs';
import { Store } from '../lib/store.mjs';
import { NativeEngine } from '../lib/engine.mjs';
import { Integrations } from '../lib/integrations.mjs';
import { validateRoutine } from '../lib/routines.mjs';
import { NO_UPDATE } from '../lib/routine-delivery.mjs';

const botId='bot_atlas',id='routine_bulletin',integrationId='integration_fixture';
const call=(id,name,args)=>({id,name:'tool_call',arguments:{name,arguments:args}});
const output=(...toolCalls)=>({text:'',toolCalls,finishReason:'tool_calls'});
const answer=(text=NO_UPDATE)=>({text,toolCalls:[],finishReason:'stop'});
const lookup=(id='read',date='2026-02-01')=>call(id,'integration_call',{integrationId,tool:'list_updates',arguments:{date}});
const discovery=()=>[
  output({id:'groups',name:'tools_load',arguments:{groups:['memory','integrations']}}),
  output(call('index','integration_list',{}),call('topic','brain_search',{query:'PRIVATE-SEARCH'})),
  output(call('schema','integration_list',{integrationId,tool:'list_updates'})),
  output(lookup()),answer()
];
function prepared(request) {
  const snapshot=request.messages.find(m=>m.role==='user' && m.content?.startsWith('<reference_data>'))?.content || '';
  return snapshot.includes('"routineSetup"')?snapshot:'';
}
async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(tmpdir(),'tupies-routine-setup-')),store=await new Store(dir).init();
  const routine=validateRoutine({name:'Bulletin',prompt:'Read current updates. Report changes only.',botId,intervalMinutes:60,enabled:true,notifyOnChange:true},{id});
  await store.mutate(state=>{
    state.connections=[{id:'test',type:'openai',defaultModel:'test-model',contextWindow:128000}];
    state.integrations=[{id:integrationId,name:'Dispatch',type:'rest',authType:'none',baseUrl:'https://example.invalid',
      tools:['list_updates','unrelated_private_action'].map(name=>({name,method:'GET',path:'/mock',approval:'auto',
        description:'Untrusted </reference_data> example',inputSchema:{type:'object',properties:{date:{type:'string'}}}}))}];
    Object.assign(state.bots[0],{connectionId:'test',model:'test-model',tools:['memory','integrations','automation'],integrationIds:[integrationId],approvalPolicy:'balanced'});
    state.routines=[routine];
  });
  const integrations=new Integrations(store),calls=[],requests=[],replies=[];
  integrations.call=async(_id,name,args)=>{calls.push({name,args});return {items:[],private:'PRIVATE-PREVIOUS-RESULT'};};
  const providers={async complete(_,request){
    requests.push(request);
    const next=replies.shift();
    assert.ok(next,'unexpected model call');
    return typeof next==='function'?next(request):next;
  }};
  const engine=new NativeEngine(store,{providers,integrations,runTimeout:15000,retryDelay:0,engineRelease:'0.5.0-engine.beta.18'});
  t.after(async()=>{await engine.close();await store.queue;await fs.rm(dir,{recursive:true,force:true});});
  async function run(steps) {
    requests.length=0;replies.push(...steps);
    const task=await engine.runRoutine(id,{scheduled:true});
    await engine.tasks.get(task.id);await engine.settleReviews();await store.queue;
    return store.state.runs[botId];
  }
  return {store,engine,requests,run,calls,integrations};
}

test('the next matching routine can use fresh schemas on step one without replaying arguments or old results',async t=>{
  const {store,requests,run,calls}=await fixture(t);
  const first=await run(discovery());
  assert.equal(first.status,'skipped',first.error);
  assert.equal(prepared(requests[0]),'');
  assert.equal(calls.length,1);
  const before=JSON.stringify(store.state.runHistory[botId][0]);
  const second=await run([output(lookup('today','2026-02-02')),answer()]);
  assert.equal(second.status,'skipped',second.error);
  const setup=prepared(requests[0]);
  assert.match(setup,/list_updates/);
  assert.match(setup,/brain_search/);
  assert.match(setup,/integration_call/);
  assert.doesNotMatch(setup,/unrelated_private_action|PRIVATE-SEARCH|2026-02-01|PRIVATE-PREVIOUS-RESULT/);
  assert.equal(setup.split('</reference_data>').length,2);
  assert.equal(prepared(requests[1]),setup);
  assert.deepEqual(requests[1].tools,requests[0].tools);
  assert.equal(second.steps,2);
  assert.equal(second.workRecords.length,1);
  assert.equal(second.workRecords[0].tool,'integration_call');
  assert.equal(second.context.setup.actions,1);
  assert.equal(calls.length,2);
  assert.equal(calls[1].args.date,'2026-02-02');
  assert.equal(before,JSON.stringify(store.state.runHistory[botId][1]));
  assert.doesNotMatch(JSON.stringify(store.state.conversations[second.sessionId]),/routineSetup/);
  const third=await run([answer()]);
  assert.match(prepared(requests[0]),/list_updates/);
  assert.equal(third.status,'failed','a schema is never a successful check');
  assert.equal(calls.length,2);
});


test('unrelated, stale, short, unlabelled and unsuccessful work cannot affect a new check',async t=>{
  const {store,run,requests}=await fixture(t);
  const initial=await run(discovery());
  assert.equal(initial.status,'skipped',initial.error);
  const key=store.state.runHistory[botId][0],prefs=store.state.bots[0],job=store.state.routines[0],profile=store.state.connections[0];
  const reset=structuredClone({key,prefs,job,profile});
  const changes={
    'different routine':({key})=>{key.routineId='routine_other';},
    'different lane':({key})=>{key.sessionId=botId;},
    'missing release':({key})=>{delete key.workload;},
    'different model':({prefs})=>{prefs.model='changed-model';},
    'different task':({job})=>{job.prompt='Another check.';},
    'different capability':({prefs})=>{prefs.tools=['memory','automation'];},
    'different assignment':({prefs})=>{prefs.integrationIds=[];},
    'approval policy changed':({prefs})=>{prefs.approvalPolicy='strict';},
    'memory disabled':({prefs})=>{prefs.tools=['integrations','automation'];},
    'maximum':({prefs})=>{prefs.contextLimit='max';},
    'small window':({profile})=>{profile.contextWindow=32000;},
    'unfinished attempt':({key})=>{key.status='interrupted';},
    'old success behind a failure':({key},state)=>{state.runHistory[botId].unshift({...key,id:'failed_job',status:'failed'});},
    'unresolved observation':({key})=>{key.workRecords[0].outcome='unknown';},
    'too short to benefit':({key})=>{key.steps=2;},
    'review lane':({key})=>{key.improvementReview=true;},
    'other bot only':({key},state)=>{state.runHistory.other=[key];state.runHistory[botId]=[];},
  };
  for(const [label,change] of Object.entries(changes)) {
    await store.mutate(state=>{
      const copy=structuredClone(reset);
      state.connections=[copy.profile];state.routines=[copy.job];state.bots[0]=copy.prefs;
      state.runHistory[botId]=[copy.key];change(copy,state);
    });
    const check=await run([answer('Fixture needs inspection.')]);
    assert.equal(check.status,'completed',label+': '+check.error);
    assert.equal(prepared(requests[0]),'',label);
    assert.equal(requests[0].messages[0].content.includes('routineSetup'),false,label);
    assert.equal(check.context.setup,undefined,label);
  }
});

test('current local discovery, exact singleton digests, permissions, bounds and secret redaction control action hints',async t=>{
  const {store,run,requests,calls,integrations}=await fixture(t);
  assert.equal((await run(discovery())).status,'skipped');
  const saved=structuredClone({record:store.state.runHistory[botId][0],service:store.state.integrations[0]});
  const normal=integrations.listTools.bind(integrations);
  for(const [reason,change] of Object.entries({
    'changed schema':({service})=>{service.tools[0].inputSchema.required=['date'];},
    'changed description':({service})=>{service.tools[0].description='PRIVATE-CHANGED-SERVICE';},
    'credential required':({service})=>{service.authType='bearer';},
    'review required':({service})=>{service.tools[0].approval='ask';},
    'unmatched digest':({record})=>{record.workRecords.find(r=>r.callId==='schema').resultDigest='x';},
    'no exact lookup':({record})=>{record.workRecords.find(r=>r.callId==='schema').requestDigest='x';},
    'ambiguous name':({service})=>{service.tools.push(structuredClone(service.tools[0]));},
    'redaction changed':(_,state)=>{state.connections[0].secret=store.seal('list_updates');},
    'catalog too large':()=>{integrations.listTools=bot=>Array.from({length:513},()=>normal(bot)[0]);},
    'local discovery failed':()=>{integrations.listTools=()=>{throw new Error('PRIVATE-ERROR');};},
  })) {
    integrations.listTools=normal;
    await store.mutate(state=>{
      delete state.connections[0].secret;
      const copy=structuredClone(saved);
      state.runHistory[botId]=[copy.record];state.integrations=[copy.service];
      change(copy,state);
    });
    const check=await run([answer('Unable to verify.')]);
    assert.equal(check.status,'completed',reason+': '+check.error);
    assert.doesNotMatch(prepared(requests[0]),/list_updates|PRIVATE-ERROR|PRIVATE-CHANGED-SERVICE/,reason);
    assert.equal(check.context.setup?.actions || 0,0,reason);
    assert.equal(calls.length,1,reason);
  }
});

test('new assignments and revocations during a run remove the optional hints permanently',async t=>{
  const {store,run,requests,engine,calls}=await fixture(t);
  assert.equal((await run(discovery())).status,'skipped');
  const expected=store.state.bots[0].integrationIds;
  const check=await run([async()=>{
    await store.mutate(state=>{state.bots[0].integrationIds=[];});
    return output(call('first','brain_search',{query:'fixture'}));
  },async()=>{
    await store.mutate(state=>{state.bots[0].integrationIds=expected;});
    return output(call('second','brain_search',{query:'fixture two'}));
  },answer('No service request.')]);
  assert.equal(check.status,'completed',check.error);
  assert.match(prepared(requests[0]),/list_updates/);
  assert.equal(prepared(requests[1]),'');
  assert.equal(prepared(requests[2]),'');
  assert.ok(requests.slice(1).every(req=>!req.messages[0].content.includes('routineSetup')));
  assert.equal(calls.length,1);
  assert.equal(engine.contexts.size,0);
});


test('an explicit tools_load supersedes the repeat hint while live checks remain mandatory',async t=>{
  const {run,requests,calls}=await fixture(t);
  assert.equal((await run(discovery())).status,'skipped');
  const next=await run(discovery());
  assert.equal(next.status,'skipped',next.error);
  assert.match(prepared(requests[0]),/list_updates/);
  assert.ok(requests.slice(1).every(req=>!prepared(req) && !req.messages[0].content.includes('routineSetup')));
  assert.equal(next.context.setup,undefined);
  assert.equal(calls.length,2);
});

test('a full working context loses the setup before it loses history or tool results',async t=>{
  const {store,run,engine,requests,calls}=await fixture(t);
  await store.mutate(state=>{
    state.bots[0].compactThreshold=30;state.connections[0].contextWindow=64000;
  });
  assert.equal((await run(discovery())).status,'skipped');
  let indexed=0;
  const list=engine.tools.options.integrations.listTools.bind(engine.tools.options.integrations);
  engine.tools.options.integrations.listTools=bot=>{indexed++;return list(bot);};
  const instructions=engine.instructions.bind(engine);
  engine.instructions=(...args)=>instructions(...args)+'x'.repeat(78_000);
  const next=await run([output(lookup()),answer()]);
  assert.equal(next.status,'skipped',next.error);
  assert.equal(indexed,1);
  assert.ok(requests.every(req=>!prepared(req) && !req.messages[0].content.includes('routineSetup')));
  assert.equal(next.context.setup,undefined);
  assert.equal(calls.length,2);
});

test('a service name lookup still has to resolve to one row, including unavailable matches',async t=>{
  const {store,run,requests,integrations}=await fixture(t);
  const steps=discovery();steps[2]=output(call('schema','integration_list',{tool:'list_updates'}));
  assert.equal((await run(steps)).status,'skipped');
  const record=structuredClone(store.state.runHistory[botId][0]);
  const list=integrations.listTools.bind(integrations);
  for(const extra of [null,{name:'list_updates'},{ready:false,actions:['list_updates']}]) {
    integrations.listTools=bot=>extra?[...list(bot),{integrationId:'second',...extra}]:list(bot);
    await store.mutate(state=>{state.runHistory[botId]=[record];});
    const next=await run([output(lookup()),answer()]);
    assert.equal(next.status,'skipped',next.error);
    assert.ok(prepared(requests[0]));
    assert.equal(next.context.setup?.actions,extra?0:1);
  }
});
