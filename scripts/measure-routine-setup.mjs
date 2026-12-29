#!/usr/bin/env node
// Compare discovery with a repeated check. This fixture responds to the supplied
// schemas, not to the run number. No remote service or paid model is contacted.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { NativeEngine } from '../lib/engine.mjs';
import { Integrations } from '../lib/integrations.mjs';
import { estimateTokens } from '../lib/context-budget.mjs';
import { NO_UPDATE } from '../lib/routine-delivery.mjs';
import { validateRoutine } from '../lib/routines.mjs';
import { writeWorkspace } from '../lib/agent-tools.mjs';

const directory=await mkdtemp(path.join(tmpdir(),'tupies-routine-setup-'));
const integrationId='sample',id='routine_bulletin',actions=['list_news','list_builds','list_incidents'];
const catalog=Array.from({length:61},(_,i)=>({
  name:actions[i] || 'list_topic_'+i,description:'Current publications. '.repeat(i<3?9:46),
  inputSchema:{type:'object',properties:{channel:{type:'string',description:'The publication channel.'}},required:['channel'],additionalProperties:false},
  method:'GET',path:'/topics/'+i,approval:'auto'
}));
const call=(id,name,args)=>({id,name:'tool_call',arguments:{name,arguments:args}});
const propose=(...toolCalls)=>({text:'',toolCalls});
let engine,steps,estimatedInputTokens,checks,newItem;
try {
  const store=await new Store(directory).init();
  const botId=store.state.bots[0].id;
  await store.mutate(state=>{
    state.connections=[{id:'sample',type:'openai',defaultModel:'test-model',contextWindow:272000}];
    state.integrations=[{id:integrationId,name:'Dispatch',baseUrl:'https://example.invalid/',type:'rest',authType:'none',tools:catalog,status:'connected'}];
    Object.assign(state.bots[0],{connectionId:'sample',tools:['memory','integrations','automation'],skills:[],integrationIds:[integrationId],approvalPolicy:'balanced'});
    state.routines=[validateRoutine({name:'Bulletin',prompt:'Check news, builds and incidents in the channel in the bulletin note. Report changes only.',botId,intervalMinutes:60,enabled:true,notifyOnChange:true},{id})];
  });
  await writeWorkspace(store,botId,'brain/bulletin.md','Channel: public');
  const integrations=new Integrations(store);
  integrations.call=async(id,name,args,options)=>{
    assert.equal(id,integrationId);assert.ok(actions.includes(name));assert.deepEqual(args,{channel:'public'});assert.equal(options.approved,true);
    checks.push(name);
    return {items:newItem && name==='list_news'?[newItem]:[]};
  };
  const providers={async complete(_,request){
    estimatedInputTokens+=estimateTokens(request.messages)+estimateTokens(request.tools)+estimateTokens(request.turnContext);
    assert.ok(++steps<=8);
    const reference=request.messages.find(m=>m.role==='user' && m.content?.startsWith('<reference_data>'));
    const snapshot=JSON.parse(reference.content.split('\n').find(line=>line.startsWith('{"coreMemory"')));
    const results=Object.fromEntries(request.messages.filter(m=>m.role==='tool').map(m=>[m.tool_call_id,JSON.parse(m.content)]));
    const tools=results.group?.tools || snapshot.routineSetup?.tools || [];
    if(!['brain_read','integration_list','integration_call'].every(name=>tools.some(t=>t.name===name && t.parameters.properties)))
      return propose({id:'group',name:'tools_load',arguments:{groups:['memory','integrations']}});
    const rows=[...(snapshot.routineSetup?.integrationList || []),...actions.flatMap(tool=>results['schema_'+tool] || [])];
    const missing=actions.filter(tool=>!rows.some(row=>row.integrationId===integrationId && row.name===tool &&
      row.requiresApproval===false && row.parameters?.required?.includes('channel')));
    const next=[];
    if(!results.note)next.push(call('note','brain_read',{path:'bulletin.md'}));
    if(missing.length) {
      if(!results.index)next.push(call('index','integration_list',{}));
      else for(const tool of missing) {
        assert.ok(results.index.catalog.some(row=>row.integrationId===integrationId && row.actions.some(action=>action.name===tool)));
        next.push(call('schema_'+tool,'integration_list',{integrationId,tool}));
      }
    }
    if(next.length)return propose(...next);
    const channel=results.note.content.split('Channel: ')[1];
    if(!results[actions[0]])return propose(...actions.map(tool=>call(tool,'integration_call',{integrationId,tool,arguments:{channel}})));
    const items=actions.flatMap(tool=>results[tool].items);
    return {text:items.join(', ') || NO_UPDATE,toolCalls:[],finishReason:'stop'};
  }};
  engine=new NativeEngine(store,{providers,integrations,engineRelease:'0.5.0-engine.beta.18',engineLog:false,runTimeout:30_000});
  for(const item of [null,null,'Fresh update']){
    steps=estimatedInputTokens=0;checks=[];newItem=item;
    const task=await engine.runRoutine(id,{scheduled:true});
    await engine.tasks.get(task.id);await engine.settleReviews();await store.queue;
    const run=store.state.runs[botId];
    assert.equal(run.status,item?'completed':'skipped',run.error);
    assert.equal(run.output,item || undefined);
    assert.deepEqual(checks,actions);
    console.log(JSON.stringify({status:run.status,steps,tools:run.workRecords.length,checks:checks.length,prepared:run.context.setup?.actions || 0,estimatedInputTokens}));
  }
} finally {
  await engine?.close();await rm(directory,{recursive:true,force:true});
}
