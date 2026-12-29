import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { NativeEngine } from '../lib/engine.mjs';
import { AgentTools } from '../lib/agent-tools.mjs';
import { createChatSession, migrateChatSessions, sessionMessages, sessionPointer } from '../lib/chat-sessions.mjs';
import { sessionIdFor } from '../lib/sessions.mjs';
import { listDocuments, writeDocument } from '../lib/sync/docs.mjs';
import { recallMessages, historySourceScope, sessionRead, sessionSearch } from '../lib/history.mjs';

const botId='bot_atlas',other=botId+'--chat-bbbb',privateId=sessionIdFor(botId,'telegram:channel:guest');
const context={bot:{id:botId},sessionId:botId,runId:'new'};
function pair(id,text,fields={}) {
  const request={id:id+'_ask',role:'user',source:'chat',runId:id,content:text+' request',createdAt:'2026-03-01T10:00:00Z',...fields};
  const reply={id:id+'_reply',role:'assistant',runId:id,content:text+' answer',createdAt:'2026-03-01T10:01:00Z'};
  return [request,reply];
}
const own=()=>pair('owner','Lisbon owner');
const external=()=>pair('guest','OUTSIDE Telegram',{source:'telegram',sessionId:privateId});
const plain=({role,content})=>({role,content});
const mixed=()=>[...own(),...pair('later','OUTSIDE later chat',{sessionId:other}),
  ...pair('routine','OUTSIDE weekly',{source:'routine',routineId:'weekly',sessionId:sessionIdFor(botId,'routine:weekly')}),
  ...pair('room','OUTSIDE meeting',{source:'room',roomId:'room',sessionId:sessionIdFor(botId,'room:room')}),
  ...pair('helper','OUTSIDE handoff',{source:'delegation',fromBotId:'bot_scout'}),...external()];

async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(tmpdir(),'tupies-chat-recovery-'));
  const store=await new Store(dir).init(),requests=[],connection={id:'fixture',type:'custom',defaultModel:'test-model'};
  await store.mutate(s=>{s.connections=[connection];Object.assign(s.bots[0],{connectionId:connection.id,tools:['workspace'],skills:[]});});
  let engine;
  t.after(async()=>{await engine?.close();await fs.rm(dir,{recursive:true,force:true});});
  async function open(){
    await engine?.close();
    const current=await new Store(dir).init();
    engine=new NativeEngine(current,{providers:{async complete(_,request){
      requests.push(request);
      return {text:'Recorded.',toolCalls:[]};
    }}});
    await engine.recover();
    return {current,engine,async run(id=botId,text='Continue the work.'){
      const task=await engine.start(id,text);
      await engine.tasks.get(task.id);
      assert.equal(current.state.runs[id].status,'completed');
      return JSON.stringify(requests.at(-1));
    }};
  }
  return {store,open,connection,requests};
}

test('restarting without a main history never clones the multi-chat display into a model request',async t=>{
  const f=await fixture(t),rows=mixed();
  await f.store.mutate(s=>{
    assert.ok(writeDocument(s,'conv:'+botId,null,f.store,'other'));s.messages[botId]=rows;
    s.conversations[other]=rows.slice(2,4).map(plain);
    s.conversations[privateId]=external().map(plain);
  });
  const a=await f.open();
  assert.equal(a.current.state.conversations[botId],undefined);
  assert.equal(listDocuments(a.current.state,a.current,'wire').has('conv:'+botId),false);
  assert.deepEqual(a.current.state.conversations[other],rows.slice(2,4).map(plain));
  assert.deepEqual(a.current.state.conversations[privateId],external().map(plain));
  assert.equal(a.current.state.messages[botId].length,rows.length);
  assert.doesNotMatch(await a.run(),/OUTSIDE/);
  const b=await f.open();
  assert.doesNotMatch(await b.run(),/OUTSIDE/);
  assert.equal(sessionRead(b.current.state,context,{messageId:'owner_ask'}).message.content,'Lisbon owner request');
});

test('a legacy workspace recovers direct text only and an explicitly empty conversation stays empty',async t=>{
  const f=await fixture(t),simple=[{role:'user',content:'Plain request'},{role:'assistant',content:'Plain reply'}];
  await f.store.mutate(s=>{
    s.version=1;delete s.conversations[botId];s.messages[botId]=mixed();
    s.messages.bot_nova=simple;delete s.conversations.bot_nova;
    s.conversations.bot_scout=[];s.messages.bot_scout=own();
  });
  const {current,run}=await f.open();
  assert.deepEqual(current.state.conversations[botId].map(plain),own().map(plain));
  assert.deepEqual(current.state.conversations.bot_nova,simple);
  assert.deepEqual(current.state.conversations.bot_scout,[]);
  const request=await run();
  assert.match(request,/Lisbon owner/);assert.doesNotMatch(request,/OUTSIDE/);
});

test('an earlier flattened display is filtered from model requests and summary input, without rewriting the transcript',async t=>{
  const f=await fixture(t),rows=mixed(),before=rows.map(plain);
  await f.store.mutate(s=>{s.messages[botId]=rows;s.conversations[botId]=before;});
  const {current,engine,run}=await f.open();
  const request=await run();
  assert.match(request,/Lisbon owner/);assert.doesNotMatch(request,/OUTSIDE/);
  assert.deepEqual(current.state.conversations[botId].slice(0,before.length),before);
  const result=await engine.compactSession({botId,sessionId:botId,connection:f.connection,model:'test-model',effective:16000,keepFrom:-1,topic:true});
  assert.equal(result.coverage.excludedPrivateBridges,before.length-2);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)),/OUTSIDE/);
  assert.deepEqual(current.state.messages[botId].slice(0,rows.length),rows);
  assert.equal(sessionRead(current.state,{...context,sessionId:privateId},{messageId:'guest_reply'}).message.content,'OUTSIDE Telegram answer');
});

test('the previous-chat pointer takes requests and replies from the owner conversation even when another lane appears last',()=>{
  const state={bots:[{id:botId}],messages:{[botId]:[...external(),...own(),...pair('late','OUTSIDE late',{source:'telegram',sessionId:privateId,chatSessionId:botId})]}};
  migrateChatSessions(state);
  assert.equal(state.sessions[0].title,'Lisbon owner request');
  const {record}=createChatSession(state,botId);
  assert.match(record.previous.summary,/Lisbon owner request/);
  assert.match(record.previous.summary,/Lisbon owner answer/);
  assert.doesNotMatch(JSON.stringify(record.previous),/OUTSIDE/);
  assert.equal(sessionMessages(state.messages[botId],botId,botId).length,6);
  state.messages[botId]=[...external(),...pair('r','OUTSIDE scheduled',{source:'routine',routineId:'id'})];
  assert.equal(sessionPointer(state,botId,botId),null);
});

test('an old pointer or automatic chat label cannot reintroduce a third-party message',async t=>{
  const f=await fixture(t);
  await f.store.mutate(state=>{
    state.messages[botId]=[...external(),...own()];
    migrateChatSessions(state);
    const previous=state.sessions.find(s=>s.id===botId);
    previous.title='OUTSIDE Telegram request';previous.titleSource='auto';
    const {record}=createChatSession(state,botId);
    record.previous={id:botId,title:previous.title,summary:'4 messages. Last request: OUTSIDE Telegram request Last reply: OUTSIDE Telegram answer'};
  });
  const {current,run}=await f.open();
  assert.doesNotMatch(await run(),/OUTSIDE/);
  const hits=sessionSearch(current.state,context,{query:'Lisbon'});
  assert.equal(hits.results.length,2);
  assert.doesNotMatch(JSON.stringify(hits),/OUTSIDE/);
  assert.doesNotMatch(JSON.stringify(sessionRead(current.state,context,{messageId:'owner_ask'})),/OUTSIDE/);
});


test('a reply still in transit cannot be recalled, read or cited before its source request arrives',()=>{
  const [request,reply]=external(),state={messages:{[botId]:[reply,...own()]}};
  const query='Telegram answer';
  assert.equal(recallMessages(state,context,query).some(row=>row.messageId===reply.id),false);
  assert.throws(()=>sessionRead(state,context,{messageId:reply.id}),/No stored message/);
  assert.equal(historySourceScope(state,context).messageIds.has(reply.id),false);
  assert.doesNotMatch(JSON.stringify(sessionPointer(state,botId,botId)),/OUTSIDE/);
  state.messages[botId].push(request);
  assert.equal(sessionSearch(state,context,{query:'Telegram'}).results.length,0);
  assert.equal(sessionRead(state,{...context,sessionId:privateId},{messageId:reply.id}).message.content,reply.content);
});

test('direct owner Telegram messages and an explicit title are retained alongside another Telegram lane',()=>{
  const rows=[...pair('owner','Lisbon owner',{source:'telegram',sessionId:other}),...external().map(row=>({...row,chatSessionId:other}))];
  const state={messages:{[botId]:rows},sessions:[{id:other,botId,kind:'chat',key:'chat',title:'Trip planning',titleSource:'owner'}]};
  const pointer=sessionPointer(state,botId,other);
  assert.equal(pointer.title,'Trip planning');assert.match(pointer.summary,/Lisbon owner answer/);
  assert.doesNotMatch(JSON.stringify(pointer),/OUTSIDE/);
  assert.deepEqual(sessionMessages(rows,botId,other),rows);
});

test('deleted or later edited chats cannot be replayed through a previously valid pointer',async t=>{
  for(const mode of ['deleted','edited']){
    const f=await fixture(t);
    await f.store.mutate(state=>{
      state.messages[botId]=own();
      migrateChatSessions(state);
      const {record}=createChatSession(state,botId);
      assert.match(record.previous.summary,/Lisbon owner/);
      if(mode==='deleted'){
        state.messages[botId]=[];
        state.sessions=state.sessions.filter(s=>s.id!==botId);
      }else state.messages[botId].push(...pair('newer','Later content'));
    });
    const {run}=await f.open();
    assert.doesNotMatch(await run(),/previousChat|Lisbon owner|Later content/);
  }
});

test('conflicting request lanes and a foreign chat id cannot lend ownership to a reply or expose a label',()=>{
  const [guest,reply]=external(),foreign='bot_scout--chat-aaaa';
  const conflicting={...guest,id:'conflicting',sessionId:botId,source:'chat',content:'Remote conflict'};
  const state={messages:{[botId]:[...own(),guest,conflicting,reply,...pair('other','OUTSIDE another bot',{sessionId:foreign})]},
    sessions:[{id:foreign,kind:'chat',key:'chat',botId:'bot_scout',titleSource:'owner',title:'Private title'}]};
  const hits=sessionSearch(state,context,{query:'OUTSIDE'});
  assert.equal(hits.results.length,0);
  assert.throws(()=>sessionRead(state,context,{messageId:'other_ask'}),/No stored message/);
  assert.throws(()=>sessionRead(state,{...context,sessionId:privateId},{messageId:reply.id}),/No stored message/);
});

test('a guest task before the first owner chat stays out of that chat through restart and New chat',async t=>{
  const f=await fixture(t);
  await f.store.mutate(state=>{delete state.conversations[botId];state.bots[0].tools=['memory','workspace'];});
  const first=await f.open();
  const task=await first.engine.start(botId,'OUTSIDE guest material.',{source:'telegram',lane:'telegram:channel:guest'});
  await first.engine.tasks.get(task.id);
  assert.equal(first.current.state.runs[botId].status,'completed');
  assert.match(JSON.stringify(f.requests[0]),/OUTSIDE/);
  const second=await f.open();
  assert.doesNotMatch(await second.run(),/OUTSIDE/);
  const {record}=await second.current.mutate(s=>createChatSession(s,botId));
  assert.doesNotMatch(JSON.stringify(record.previous),/OUTSIDE/);
  assert.match(record.previous.summary,/Continue the work/);
  const third=await f.open(),call=await third.run();
  assert.doesNotMatch(call,/OUTSIDE/);assert.match(call,/previousChat/);
  assert.equal(sessionSearch(third.current.state,{...context,sessionId:privateId},{query:'guest material'}).results.length,1);
});

test('bots with the same project alias recall only their own decisions through restart and a short follow-up',async t=>{
  const f=await fixture(t),tools=new AgentTools(f.store);
  const ids=[botId,'bot_nova'];
  await f.store.mutate(s=>{
    for(const id of ids){
      const bot=s.bots.find(b=>b.id===id);
      Object.assign(bot,{connectionId:f.connection.id,tools:['memory','workspace'],skills:[]});
      delete s.conversations[id];
      s.messages[id]=[
        pair(id+'_plan','Borealis plan for MARK-'+id,{sessionId:id+'--chat-earlier'})[0],
        pair(id+'_guest','Borealis OUTSIDE',{source:'telegram',sessionId:sessionIdFor(id,'telegram:guest')})[0],
      ];
    }
  });
  for(const id of ids)await tools.execute(f.store.state.bots.find(b=>b.id===id),'brain_write',
    {path:'topics/Borealis',aliases:['Крижана зірка'],content:'Project notebook NOTE-'+id});
  for(const question of ['Підготуй матеріали для «Крижана зірка».','Так, продовжуй.']){
    const {run}=await f.open();
    for(const id of ids){
      const text=await run(id,question),otherId=ids.find(name=>name!==id);
      for(const tag of ['MARK-','NOTE-']){
        assert.ok(text.includes(tag+id));assert.ok(!text.includes(tag+otherId));
      }
      assert.doesNotMatch(text,/OUTSIDE/);
    }
  }
  assert.equal(f.requests.length,4);
});
