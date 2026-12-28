import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { NativeEngine, isActive } from '../lib/engine.mjs';
import { Providers } from '../lib/providers.mjs';
import { Notifications } from '../lib/notifications.mjs';
import { sessionMessages, listChatSessions } from '../lib/chat-sessions.mjs';
import { routineRuns, validateRoutine } from '../lib/routines.mjs';
import { canSkipRoutine, NO_UPDATE, notifyOnChange, routineView } from '../lib/routine-delivery.mjs';
import { routineIdentity } from '../lib/routine-checkpoints.mjs';
import { dashboard } from '../lib/dashboard.mjs';
import { AgentTools, writeWorkspace } from '../lib/agent-tools.mjs';
import { setupApprovalSummary } from '../lib/setup-tools.mjs';
import { listDocuments, writeDocument } from '../lib/sync/docs.mjs';

const botId='bot_atlas',id='routine_watch';
const base={name:'Monitor',prompt:'Read updates.json and report changes.',botId,intervalMinutes:60,enabled:true};
const feed={version:1,mode:'agent',steps:[{id:'src',op:'read',path:'updates.json'},{id:'items',op:'json',from:'src',path:'content'},{id:'newItems',op:'select',from:'items',key:'id'}],skipIfEmpty:'newItems'};
const read=(file='updates.json')=>({text:'',toolCalls:[{id:'fresh',name:'workspace_read',arguments:{path:file}}]});
const reply=text=>({text,toolCalls:[],finishReason:'stop',usage:{input_tokens:123,output_tokens:7}});

async function fixture(t,{routine={},responses=[],realProvider=false}={}) {
  const dir=await fs.mkdtemp(path.join(tmpdir(),'tupies-routine-delivery-')),store=await new Store(dir).init();
  await store.mutate(state=>{
    state.connections=[{id:'test',type:'openai',defaultModel:'test-model'}];
    Object.assign(state.bots[0],{connectionId:'test',model:'test-model',tools:['workspace','automation'],approvalPolicy:'balanced'});
    state.routines=[validateRoutine({...base,...routine},{id})];
    state.devices=[{id:'dev_test',kind:'device',platform:'ios',name:'Fixture device'}];
  });
  const requests=[],sent=[],sync={role:()=>'hub',nodeId:'test',devices:{find:key=>store.state.devices.find(d=>d.id===key)}};
  const transport={available:true,environment:'sandbox',async send(request){sent.push(request);return {status:200};},close(){}};
  const notifications=await new Notifications(store,{sync,transport,graceMs:0,intervalMs:100000}).init();
  await notifications.register(store.state.devices[0],{token:'be'.repeat(32),enabled:true,environment:'sandbox',botReplies:true,routines:true});
  const providers=realProvider?new Providers(store):{async complete(_,request){
    requests.push(request);
    const next=responses.shift();
    assert.ok(next,'unexpected model call');
    return typeof next==='function'?next(request):next;
  }};
  const engine=new NativeEngine(store,{providers,runTimeout:15000,retryDelay:0});
  t.after(async()=>{await engine.close();await notifications.close();await fs.rm(dir,{recursive:true,force:true});});
  await writeWorkspace(store,botId,'updates.json','[]');
  async function run(start=()=>engine.runRoutine(id,{scheduled:true})) {
    const task=await start();
    await engine.tasks.get(task.id);await engine.settleReviews();await store.queue;await notifications.flush();
    const result=store.state.runs[botId];
    assert.equal(isActive(result),false);
    return result;
  }
  return {store,engine,run,requests,providers,notifications,sent,routine:()=>store.state.routines[0]};
}

test('explicit change-only mode, original prompt compatibility and bot-managed settings',async t=>{
  assert.equal(notifyOnChange(base),false);
  for(const prompt of ['Якщо немає нічого нового, заверши без повідомлення.','If there are no new matches, send nothing.','Only notify me when a new release is found.']){
    assert.equal(notifyOnChange({prompt}),true);
    assert.equal(notifyOnChange({prompt,notifyOnChange:false}),false);
  }
  assert.equal(notifyOnChange({prompt:'If there is nothing new, send a short report.'}),false);
  assert.throws(()=>validateRoutine({...base,notifyOnChange:1}),/must be true or false/);
  const {store}=await fixture(t),tools=new AgentTools(store),bot=store.state.bots[0];
  const args={name:base.name,intervalMinutes:60,prompt:base.prompt,notifyOnChange:true};
  assert.match(setupApprovalSummary(store.state,'routines_create',args),/only on changes/);
  await assert.rejects(tools.execute(bot,'routines_create',args),/approval/);
  const {routine}=await tools.execute(bot,'routines_create',args,{approved:true});
  assert.equal(routine.notifyOnChange,true);
  const change={routineId:routine.id,notifyOnChange:false};
  await assert.rejects(tools.execute(bot,'routines_update',change),/approval/);
  const updated=await tools.execute(bot,'routines_update',change,{approved:true});
  assert.equal(updated.routine.notifyOnChange,false);
  assert.notEqual(routineIdentity(routine),routineIdentity(updated.routine));
});

test('a verified no-change decision is terminal and metered, with no reply, chat bump, outbox, unread, bridge or replay',async t=>{
  const f=await fixture(t,{routine:{prompt:'Перевір оновлення. Якщо нічого нового немає, заверши без повідомлення.'},responses:[
    read(),async request=>{
      assert.match(request.messages[0].content,/TUPIES_NO_UPDATE/);
      await request.onDelta('TUPIES_NO_');await request.onDelta('UPDATE');
      assert.equal(f.store.state.runs[botId].partialOutput,'');
      return reply(' '+NO_UPDATE+'\n');
    },reply('A regular chat works.'),
  ]});
  const {store,engine}=f,run=await f.run(),state=store.state;
  assert.equal(run.status,'skipped',run.error);assert.equal(run.skipReason,'no_changes');
  assert.equal(run.output,undefined);assert.equal(run.error,undefined);assert.equal(run.partialOutput,'');
  assert.equal(run.events.at(-1).type,'run.skipped');
  assert.ok(!JSON.stringify(run.events).includes(NO_UPDATE));
  assert.equal(state.routineRuntime[id].checkpoint,undefined);
  assert.equal(state.messages[botId].length,1);assert.equal(state.messages[botId][0].taskOutcome.status,'skipped');
  assert.deepEqual(state.conversations[botId],[]);
  assert.deepEqual(sessionMessages(state.messages[botId],botId,botId),[]);
  assert.equal(listChatSessions(state,botId)[0].messageCount,0);
  assert.equal(store.lastBotMessageAt(botId),null);
  assert.equal(store.publicState().routines[0].lastRunStatus,'skipped');
  assert.equal(dashboard(store).routines[0].status,'skipped');
  const row=routineRuns(state,f.routine())[0];
  assert.equal(row.status,'skipped');assert.equal(row.metering.modelCalls,2);
  assert.equal(row.resume,undefined);assert.equal(row.preview,undefined);
  assert.deepEqual(f.notifications.unreadBots(),{});assert.deepEqual(f.notifications.state.outbox,[]);assert.deepEqual(f.sent,[]);
  const replica={routines:[],messages:{},runs:{},runHistory:{}};
  for(const [key,value] of listDocuments(state,store))if(key.startsWith('routine:')||key.startsWith('msg:'))writeDocument(replica,key,structuredClone(value),store);
  assert.equal(routineRuns(replica,replica.routines[0])[0].status,'skipped');
  assert.equal(routineView(replica,replica.routines[0]).lastRunStatus,'skipped');
  await engine.recover();await engine.recoverAutonomous();
  assert.equal(store.state.runs[botId].status,'skipped');assert.equal(f.requests.length,2);
  assert.equal((await f.run(()=>engine.start(botId,'Next task'))).status,'completed');
  assert.equal(f.sent.length,1);assert.equal(store.publicState().routines[0].lastRunStatus,'skipped');
});

test('empty selection costs no model calls and consumes no new keys, explicit nonempty report is respected',async t=>{
  const f=await fixture(t,{routine:{workflow:{...feed,mode:'report',savePath:'out.txt'}}});
  const first=await f.run();
  assert.equal(first.status,'skipped',first.error);assert.equal(first.skipReason,'no_new_items');
  assert.equal(routineRuns(f.store.state,f.routine())[0].metering.modelCalls,0);
  assert.equal(first.workRecords.some(row=>row.tool==='workspace_write'),false);
  assert.equal(f.requests.length,0);assert.equal(f.sent.length,0);
  await f.store.mutate(state=>{state.routines[0].workflow={...feed,mode:'report',emptyReport:'All quiet.'};});
  const report=await f.run();assert.equal(report.status,'completed');assert.equal(report.output,'All quiet.');
  assert.equal(f.sent.length,1);
  await f.store.mutate(state=>{state.routines[0].notifyOnChange=true;});
  assert.equal((await f.run()).status,'skipped');assert.equal(f.sent.length,1);
  await writeWorkspace(f.store,botId,'updates.json','invalid JSON');
  assert.equal((await f.run()).status,'failed');assert.equal(f.sent.length,2);
});

test('an agent can decline a new but irrelevant item, keeping the cursor and previous delivered report',async t=>{
  const f=await fixture(t,{routine:{notifyOnChange:true,workflow:feed},responses:[reply('First relevant item'),reply(NO_UPDATE),reply('Second relevant item')]});
  const write=data=>writeWorkspace(f.store,botId,'updates.json',JSON.stringify(data.map(id=>({id}))));
  await write([1]);assert.equal((await f.run()).status,'completed');
  await write([1,2]);assert.equal((await f.run()).status,'skipped');
  assert.equal(f.store.state.routineRuntime[id].workflowState.seen.newItems.length,2);
  assert.equal((await f.run()).status,'skipped');assert.equal(f.requests.length,2);
  await write([1,2,3]);assert.equal((await f.run()).status,'completed');
  assert.ok(f.requests.at(-1).messages.some(m=>m.role==='user' && m.content.includes('First relevant item')));
  assert.equal(f.sent.length,2);assert.equal(f.requests.length,3);
  assert.deepEqual(routineRuns(f.store.state,f.routine()).map(r=>r.status),['completed','skipped','skipped','completed']);
});

test('a genuine empty provider response remains a failure after successful reads, including in change-only mode',async t=>{
  const f=await fixture(t,{routine:{notifyOnChange:true},realProvider:true});
  let calls=0;
  f.providers.request=async()=>({status:200,streaming:false,data:{status:'completed',output:++calls===1?
    [{type:'function_call',name:'workspace_read',arguments:'{"path":"updates.json"}',call_id:'read'}]:
    [{type:'message',content:[{type:'output_text',text:''}]}]}});
  const result=await f.run();assert.equal(result.status,'failed');assert.equal(result.failure.code,'empty_response');
  assert.equal(calls,2);assert.equal(f.sent.length,1);
});

for(const [label,responses] of [
  ['no fresh evidence',[reply(NO_UPDATE)]],
  ['source read failed',[read('missing.txt'),reply(NO_UPDATE)]],
  ['an incomplete answer',[read(),{...reply(NO_UPDATE),finishReason:'length'}]],
  ['an open plan',[{text:'',toolCalls:[{id:'plan',name:'task_plan_set',arguments:{steps:[{id:'one',title:'Work',status:'pending'}]}},...read().toolCalls]},reply(NO_UPDATE)]],
])test('no change signal cannot hide '+label,async t=>{
  const f=await fixture(t,{routine:{notifyOnChange:true,limits:{mode:'bounded'}},responses});
  const run=await f.run();assert.equal(run.status,'failed');assert.equal(f.sent.length,1);
  assert.equal(f.store.state.messages[botId].some(m=>m.role==='assistant' && m.content.includes(NO_UPDATE)),false);
});

test('the protocol token is ordinary text in chat or when quoted in a material report',async t=>{
  const f=await fixture(t,{routine:{notifyOnChange:true},responses:[reply('The feed contained '+NO_UPDATE),reply(NO_UPDATE)]});
  assert.equal((await f.run()).output,'The feed contained '+NO_UPDATE);
  assert.equal((await f.run(()=>f.engine.start(botId,'Explain the token'))).output,NO_UPDATE);
  assert.equal(f.sent.length,2);
});

test('legacy instructions for reporting errors or unrelated delivery constraints never opt in',()=>{
  for(const prompt of [
    'Якщо немає доступу до джерела, заверши без повідомлення.',
    'If there are no new messages, send a status report. '+'x'.repeat(240)+' Do not send customer emails.',
    'If no new release is found because the service failed, stay silent.',
    'Перевір, чи є зміни. Не пиши довго.',
  ])assert.equal(notifyOnChange({prompt}),false);
  assert.ok(notifyOnChange({prompt:'Якщо немає відповідних результатів за сьогодні, закінчи без повідомлення.'}));
});

test('missing receipts, incomplete checks, active controls and denials always prevent a quiet finish',()=>{
  const run={source:'routine',routineId:id,workRecords:[{tool:'integration_call',status:'succeeded',outcome:'observed'}]};
  assert.equal(canSkipRoutine(run),true);
  for(const problem of [{routineCheckIncomplete:true},{workReconciliation:{unresolved:1}},{workReconciliation:{added:1}},
    {workReconciliation:{interruptedPending:1}},{stopRequested:true},{pending_controls:[{}]},{deniedCalls:['denied']},
    {artifacts:[{}]},{approval:{}},{source:'chat'}])assert.equal(canSkipRoutine({...run,...problem}),false);
});

test('a technically empty web extraction cannot satisfy a change-only routine',async t=>{
  const f=await fixture(t,{routine:{notifyOnChange:true},responses:[
    {text:'',toolCalls:[{id:'empty-page',name:'http_fetch',arguments:{url:'https://example.test/'}}]},reply(NO_UPDATE),
  ]});
  await f.store.mutate(state=>{state.bots[0].tools.push('web');});
  f.engine.tools.execute=async()=>({status:200,text:'',extraction:{empty:true,limited:true}});
  const result=await f.run();
  assert.equal(result.status,'failed');assert.ok(result.routineCheckIncomplete);
  assert.equal(f.sent.length,1);
});
