import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../lib/store.mjs';
import { NativeEngine } from '../lib/engine.mjs';
import { AgentTools } from '../lib/agent-tools.mjs';
import { sessionIdFor } from '../lib/sessions.mjs';

const call=(id,query)=>({id,name:'memory_refresh',arguments:{query}});
async function fixture(t,complete,{memory=true}={}) {
  const directory=await fs.mkdtemp(path.join(tmpdir(),'tupies-memory-refresh-')),store=await new Store(directory).init(),requests=[];
  await store.mutate(state=>{state.connections.push({id:'refresh_provider',type:'custom',defaultModel:'fixture-model'});for(const bot of state.bots){bot.connectionId='refresh_provider';bot.tools=memory?['workspace','memory']:['workspace'];bot.approvalPolicy='balanced';}});
  const engine=new NativeEngine(store,{providers:{async complete(_connection,request){requests.push(request);return complete(request,requests.length);}}}),tools=new AgentTools(store),bot=store.state.bots[0];
  t.after(async()=>{await engine.close();await fs.rm(directory,{recursive:true,force:true});});
  const run=async task=>{const started=await engine.start(bot.id,task);await engine.tasks.get(started.id);return store.state.runs[bot.id];};
  return {store,engine,tools,bot,requests,run};
}

test('explicit subtopic recall refreshes within its own three-pass budget (admission is free) and keeps the cached system prefix',async t=>{
  const {store,tools,bot,run,requests}=await fixture(t,async(request,index)=>{
    // memory_refresh belongs to the memory group: a direct call runs and records the group; the offered list never changes.
    assert.equal(request.tools.some(tool=>tool.name==='memory_refresh'),false);
    if(index===1)return {text:'',toolCalls:[call('garden','tomatoes watering')]};
    if(index===2){assert.match(request.turnContext,/Tomatoes need regular watering/);return {text:'',toolCalls:[call('launch','launch budget')]};}
    if(index===3){assert.match(request.turnContext,/launch budget is EUR 42/);return {text:'',toolCalls:[call('third','third subtopic')]};}
    if(index===4)return {text:'',toolCalls:[call('limit','another subtopic')]};
    if(index===5){const result=JSON.parse(request.messages.find(message=>message.tool_call_id==='limit').content);assert.equal(result.refreshed,false);assert.equal(result.remaining,0);assert.equal(result.errorCode,'recall_budget_exhausted');assert.match(result.notice,/plan edits, admission and compaction do not count/);return {text:'',toolCalls:[call('again','yet another')]};}
    const again=JSON.parse(request.messages.find(message=>message.tool_call_id==='again').content);assert.equal(again.refreshed,false);assert.match(again.notice,/No memory_refresh passes are left/);return {text:'Completed using scoped recalled evidence.',toolCalls:[]};
  });
  await tools.execute(bot,'brain_write',{path:'projects/launch',content:'# Launch\nThe launch budget is EUR 42.'});await tools.execute(bot,'brain_write',{path:'topics/garden',content:'# Tomatoes\nTomatoes need regular watering.'});
  const result=await run('Prepare the launch budget.');assert.equal(result.status,'completed');assert.equal(requests.length,6,'recall does not make additional model calls');
  assert.ok(requests.every(request=>request.messages[0].content===requests[0].messages[0].content));assert.equal(result.events.filter(event=>event.type==='memory.recalled').length,4);assert.equal(result.memoryDiagnostics.refreshes,3);assert.equal(result.memoryDiagnostics.reason,'subtopic');assert.equal(store.state.runHistory[bot.id][0].diagnostics.memory.refreshes,3);
});

test('explicit owner recall cannot read a third-party transcript and disabled Memory cannot refresh',async t=>{
  const h=await fixture(t,async(request,index)=>index===1?{text:'',toolCalls:[call('private','private canary')] }:{text:'No private evidence was used.',toolCalls:[]});
  await h.store.mutate(state=>{state.messages[h.bot.id]=[{id:'private_message',role:'user',runId:'private_run',sessionId:sessionIdFor(h.bot.id,'telegram:channel:person'),content:'private canary PRIVATE-CONTEXT-922'}];});
  assert.equal((await h.run('Find private canary evidence if readable.')).status,'completed');assert.doesNotMatch(JSON.stringify(h.requests),/PRIVATE-CONTEXT-922|private_message/);
  const disabled=await fixture(t,async(request,index)=>{assert.ok(!request.tools.some(tool=>tool.name==='memory_refresh'));return index===1?{text:'',toolCalls:[call('refuse','launch budget')]}:{text:'Memory is disabled.',toolCalls:[]};},{memory:false});
  const result=await disabled.run('Refresh memory.');assert.equal(result.status,'completed');assert.equal(result.workRecords.find(record=>record.callId==='refuse').errorCode,'denied');
});

test('plan changes reach the provider without repeating the original reference or changing the cached prefix',async t=>{
  const plan=status=>({id:status,name:'task_plan_set',arguments:{steps:[{id:'one',title:'Inspect polaris irrigation',status}]}});
  const h=await fixture(t,async(_,index)=>index===1?{toolCalls:[plan('in_progress')]}:index===2?{toolCalls:[plan('completed')]}:{text:'Reviewed.',toolCalls:[]});
  await h.tools.execute(h.bot,'brain_write',{path:'topics/polaris',content:'# Polaris irrigation\nUse amber valves.'});
  await h.tools.execute(h.bot,'brain_write',{path:'topics/freight',content:'# Freight inventory\nAlways record crate weight.'});
  const result=await h.run('Review freight inventory.');
  assert.equal(result.status,'completed');
  assert.equal(h.requests.length,3);
  const reference=r=>r.messages.find(m=>m.content?.startsWith?.('<reference_data>')).content;
  assert.match(reference(h.requests[0]),/crate weight/);
  assert.doesNotMatch(reference(h.requests[0]),/amber valves/);
  assert.equal(reference(h.requests[1]),reference(h.requests[0]));
  assert.match(h.requests[1].turnContext,/amber valves/);
  assert.doesNotMatch(h.requests[1].turnContext,/crate weight/);
  assert.doesNotMatch(h.requests[2].turnContext,/amber valves/);
});

test('manual recall is highlighted on the next step only and remains in its exact tool reply',async t=>{
  const h=await fixture(t,async(_,index)=>index===1?{toolCalls:[call('garden','polaris irrigation')]}:index===2?{toolCalls:[{id:'read',name:'memory_search',arguments:{query:'unrelated'}}]}:{text:'Reviewed.',toolCalls:[]});
  await h.tools.execute(h.bot,'brain_write',{path:'topics/polaris',content:'# Polaris irrigation\nUse amber valves.'});
  const result=await h.run('Review freight inventory.');
  assert.equal(result.status,'completed');
  assert.match(h.requests[1].turnContext,/amber valves/);
  assert.doesNotMatch(h.requests[2].turnContext,/amber valves/);
  assert.match(h.requests[2].messages.find(message=>message.tool_call_id==='garden').content,/amber valves/);
});

test('short acknowledgements follow the last concrete topic in this chat only and retain the prior speaker',async t=>{
  const h=await fixture(t,async()=>({text:'Checked the referenced notes.',toolCalls:[]}));
  await h.tools.execute(h.bot,'brain_write',{path:'topics/calendar',content:'# Meetings\nKeep appointments after 10 am.'});
  await h.tools.execute(h.bot,'brain_write',{path:'topics/harbor',content:'# Harbor dredging\nUse survey chart 1188.'});
  const botId=h.bot.id;
  await h.store.mutate(state=>{
    state.messages[botId]=[
      {role:'user',runId:'past',id:'message_rule',content:'For the calendar, prefer a later start.',createdAt:'2026-03-10T10:00:00Z'},
      {role:'user',runId:'ask',id:'message_request',content:'Підбери ранковий слот для дзвінка з партнером.',createdAt:'2026-03-11T10:00:00Z'},
      {role:'user',runId:'yes',id:'message_yes',content:'Ок.',createdAt:'2026-03-11T10:01:00Z'},
      {role:'user',id:'private',runId:'other',content:'Review harbor dredging.',sessionId:sessionIdFor(botId,'telegram:channel:person')},
    ];
  });
  assert.equal((await h.run('Так, продовжуй.')).status,'completed');
  const data=h.requests[0].messages.find(m=>m.content?.startsWith?.('<reference_data>')).content;
  assert.match(data,/after 10 am/);
  assert.match(data,/message_rule \(2026-03-10, user, Bot Chat\)/);
  assert.doesNotMatch(data,/dredging|chart 1188/);
  await h.run('Cobalt.');
  assert.doesNotMatch(JSON.stringify(h.requests[1].messages.find(m=>m.content?.startsWith?.('<reference_data>'))),/after 10 am|chart 1188/);
});

test('owner direction can change the recall subject and introduce an older newly relevant fact',async t=>{
  let ready,release;
  const started=new Promise(resolve=>{ready=resolve;}),waiting=new Promise(resolve=>{release=resolve;});
  const h=await fixture(t,async(_,index)=>{
    if(index===1){ready();await waiting;}
    return {text:'Reviewed.',toolCalls:[]};
  });
  await h.tools.execute(h.bot,'brain_write',{path:'topics/harbor',content:'# Harbor dredging\nUse survey chart 1188.'});
  await h.store.mutate(state=>{state.memory[h.bot.id]=[
    ...Array.from({length:48},(_,index)=>({key:'Book '+index,value:'Read later.',updatedAt:'2026-03-10'})),
    {key:'Harbor',value:'Dredging is suspended in May.',updatedAt:'2025-02-01'},
  ];});
  const run=await h.engine.start(h.bot.id,'Check freight inventory.');
  await started;
  try {
    await h.engine.steer(h.bot.id,{runId:run.id,remoteRunId:run.remoteRunId,clientUpdateId:'guidance_recall_001',text:'Also consider harbor dredging.'});
  } finally {release();}
  await h.engine.tasks.get(run.id);
  assert.equal(h.store.state.runs[h.bot.id].status,'completed');
  assert.doesNotMatch(JSON.stringify(h.requests[0].messages),/chart 1188|suspended in May/);
  assert.match(h.requests[1].turnContext,/chart 1188/);assert.match(h.requests[1].turnContext,/suspended in May/);
  assert.equal(h.requests[0].messages[0].content,h.requests[1].messages[0].content);
});

test('a summary refresh can deliver a newly available note even before any explicit memory_refresh',async t=>{
  let summaries=0;
  const h=await fixture(t,async request=>{
    if(!request.tools?.length){
      if(!summaries++)await h.tools.execute(h.bot,'brain_write',{path:'topics/docks',content:'# Harbor dredging\nUse chart 1722 before arrival.'});
      return {text:'## Goal\nKeep the original harbor requirements.',toolCalls:[]};
    }
    return {text:'Reviewed.',toolCalls:[]};
  });
  await h.store.mutate(state=>{
    state.connections.find(c=>c.id==='refresh_provider').contextWindow=32000;
    state.conversations[h.bot.id]=Array.from({length:24},(_,i)=>[
      {role:'user',content:'Old requirement '+i},{role:'assistant',content:'Earlier answer '+i+'r'.repeat(4800)},
    ]).flat();
  });
  const result=await h.run('Review harbor dredging.');
  assert.equal(result.status,'completed');
  assert.ok(summaries>0);
  assert.equal(result.memoryDiagnostics.reason,'compaction');
  assert.equal(result.memoryDiagnostics.refreshes,0);
  const next=h.requests.find(request=>request.tools?.length);
  assert.doesNotMatch(JSON.stringify(next.messages),/chart 1722/);
  assert.match(next.turnContext,/chart 1722/);
});

test('a named Brain alias can find an older decision and core fact in this bot without an extra inference',async t=>{
  const h=await fixture(t,async()=>({text:'Reviewed.',toolCalls:[]}));
  await h.tools.execute(h.bot,'brain_write',{path:'topics/Borealis',aliases:['Крижана зірка'],content:'Project notebook.'});
  await h.store.mutate(state=>{
    const others=Array.from({length:50},(_,i)=>({key:'Book '+i,value:'Reading list.',updatedAt:'2026-03-02'}));
    state.memory[h.bot.id]=[...others,{key:'Borealis',value:'Keep the burnt orange cover.',updatedAt:'2020-01-01'}];
    state.messages[h.bot.id]=[
      {id:'older',runId:'past',role:'user',sessionId:h.bot.id+'--chat-abc',source:'chat',content:'Borealis uses a felt sleeve.',createdAt:'2025-01-01T10:00:00Z'},
      {id:'foreign',runId:'another',role:'user',sessionId:sessionIdFor(h.bot.id,'telegram:other'),content:'Borealis PRIVATE-SLEEVE.',createdAt:'2026-01-01T10:00:00Z'},
    ];
  });
  const result=await h.run('Підготуй матеріали для «Крижана зірка».');
  assert.equal(result.status,'completed',result.error);assert.equal(h.requests.length,1);
  const reference=h.requests[0].messages.find(message=>message.content?.startsWith?.('<reference_data>')).content;
  assert.match(reference,/burnt orange cover/);assert.match(reference,/felt sleeve/);assert.doesNotMatch(reference,/PRIVATE-SLEEVE/);
  assert.equal(result.memoryDiagnostics.topicHints,1);
});

test('named topic hints require an exact unique title or alias, never a body match or shared label',async t=>{
  const h=await fixture(t,async()=>({text:'ok',toolCalls:[]}));
  const recall=async query=>(await h.tools.recall(h.bot,{query,topicHints:true})).topicHints || [];
  const note=(path,aliases,content='Simple text about the shoreline.')=>h.tools.execute(h.bot,'brain_write',{path:'topics/'+path,aliases,content});
  await note('Clementine',['Мідна хвиля','Shore Map']);
  assert.deepEqual(await recall('Мідна хвиля'),['clementine','shore','map']);
  assert.deepEqual(await recall('Мідна'),[]);
  assert.deepEqual(await recall('Coastal shoreline'),[]);
  await note('Bluebell',['Мідна хвиля']);
  assert.deepEqual(await recall('Мідна хвиля'),[]);
  assert.deepEqual(await recall('Clementine'),['shore','map']);
  assert.deepEqual((await h.tools.recall(h.bot,{query:'Clementine'})).topicHints,undefined);
  await note('Almanac',['<data>','https://example.test/','secret=bad','0101','Table A']);
  assert.deepEqual(await recall('Almanac'),['table']);
});
