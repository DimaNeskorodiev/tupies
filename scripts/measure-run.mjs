#!/usr/bin/env node
// Synthetic latency probe for the real Engine and atomic store, with no network or private workspace.
// Run with node scripts/measure-run.mjs [history MiB] [read rounds] [active chat MiB]. No provider time is simulated.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { NativeEngine } from '../lib/engine.mjs';
import { estimateTokens } from '../lib/context-budget.mjs';

const size=Number(process.argv[2] ?? 32),rounds=Number(process.argv[3] ?? 3),active=Number(process.argv[4] ?? 0);
assert.ok(Number.isInteger(active) && active>=0 && active<=size && Number.isInteger(size) && size>=0 && size<=64 && Number.isInteger(rounds) && rounds>=1 && rounds<=12);
const directory=await mkdtemp(path.join(tmpdir(),'tupies-run-benchmark-'));
let engine;
try {
  const store=await new Store(directory).init();
  const botId=store.state.bots[0].id;
  await store.mutate(state=>{
    const connection={id:'fixture',type:'openai',defaultModel:'test',contextWindow:272000};
    state.connections.push(connection);
    Object.assign(state.bots[0],{connectionId:connection.id,tools:['workspace','memory'],skills:[]});
    // A mix of ASCII and non-ASCII text in many other conversations. None should appear in the model input.
    for(let i=0;i<size-active;i++)state.conversations['background_'+i]=Array.from({length:64},(_,n)=>({role:'assistant',content:'Synthetic background дані '+i+' '+n+' '+'z'.repeat(16340)}));
    state.conversations[botId]=Array.from({length:30},(_,i)=>[
      {role:'user',runId:'past_'+i,content:'Earlier question '+i},
      {role:'assistant',runId:'past_'+i,content:'',tool_calls:[{id:'p'+i,type:'function',function:{name:'workspace_read',arguments:'{}'}}]},
      {role:'tool',runId:'past_'+i,tool_call_id:'p'+i,content:'x'.repeat(12000)},
      {role:'assistant',runId:'past_'+i,content:'Earlier reply '+i},
    ]).flat();
    for(let i=0;i<active*64;i++) {
      const runId='previous_'+i;
      state.conversations[botId].push({role:'user',runId,content:'Read a source.'},
        {role:'assistant',runId,content:'',tool_calls:[{id:runId,type:'function',function:{name:'workspace_read',arguments:'{}'}}]},
        {role:'tool',runId,tool_call_id:runId,content:'Archived дані '+'v'.repeat(16100)},
        {role:'assistant',runId,content:'Archived answer.'});
    }
  });
  const startBytes=(await stat(store.file)).size;
  let commits=0,saveMs=0,written=0,steps=0,estimatedInputTokens=0;
  const save=store.save.bind(store);
  store.save=async(...args)=>{const at=performance.now();await save(...args);saveMs+=performance.now()-at;commits++;written+=store.saved.length;};
  const providers={async complete(connection,request){
    estimatedInputTokens+=estimateTokens(request.messages)+estimateTokens(request.tools)+estimateTokens(request.turnContext);
    const step=steps++;
    if(step===rounds)return {text:'Verified the requested data.',toolCalls:[]};
    return {text:'',toolCalls:Array.from({length:4},(_,i)=>({id:'read_'+step+'_'+i,name:'workspace_read',arguments:{path:'reports/item-'+step+'-'+i+'.txt'}}))};
  }};
  engine=new NativeEngine(store,{providers,engineLog:false,runTimeout:300000});
  const execute=engine.tools.execute.bind(engine.tools);
  engine.tools.execute=(bot,name,args,options)=>name==='workspace_read'?{path:args.path,content:args.path+' '+'a'.repeat(11500),truncated:false}:execute(bot,name,args,options);
  const started=performance.now();
  const task=await engine.start(botId,'Compare the synthetic reports.');
  await engine.tasks.get(task.id);
  await engine.settleReviews();
  await store.queue;
  const elapsedMs=Math.round(performance.now()-started);
  const finished=store.state.runs[botId];
  assert.equal(finished.status,'completed',finished.error);
  assert.equal(finished.workRecords.length,rounds*4);
  assert.equal(steps,rounds+1);
  assert.deepEqual(await readFile(store.file),Buffer.from(JSON.stringify(store.state,null,2)));
  console.log(JSON.stringify({startBytes,steps,reads:rounds*4,commits,written,saveMs:Math.round(saveMs),elapsedMs,estimatedInputTokens}));
} finally {
  await engine?.close();
  await rm(directory,{recursive:true,force:true});
}
