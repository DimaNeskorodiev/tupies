#!/usr/bin/env node
// Synthetic catalog + lookup through the actual Engine. No network, account or model required.
// A deterministic reader takes a targeted view when offered. For older Engines it follows
// ordinary pages one at a time until the same schema and record can be verified.
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { NativeEngine } from '../lib/engine.mjs';
import { Integrations } from '../lib/integrations.mjs';
import { estimateTokens } from '../lib/context-budget.mjs';

const directory=await mkdtemp(path.join(tmpdir(),'tupies-lookup-'));
const integrationId='sample',tool='read_releases';
const catalog=Array.from({length:48},(_,i)=>({
  name:i===47?tool:'read_category_'+i,description:'Read the selected channel in this synthetic catalog. '.repeat(24),
  inputSchema:{type:'object',properties:{channel:{type:'string',description:'The publication channel.'}},required:['channel'],additionalProperties:false},
}));
const sample={items:Array.from({length:6},(_,i)=>({id:i,title:'Build '+i,notes:'Fixture text. '.repeat(610),version:'5.0.'+i})),count:6};
let engine,integrations,estimatedInputTokens=0,steps=0,remoteCalls=0,phase='catalog',source='';
try {
  const store=await new Store(directory).init();
  const botId=store.state.bots[0].id;
  await store.mutate(state=>{
    state.connections=[{id:'sample',type:'openai',defaultModel:'fixture',contextWindow:272000}];
    state.integrations=[{id:integrationId,name:'Fixture',baseUrl:'https://example.invalid/',type:'mcp',authType:'none',tools:catalog,status:'connected'}];
    Object.assign(state.bots[0],{connectionId:'sample',tools:['integrations'],skills:[],integrationIds:[integrationId],approvalPolicy:'auto'});
  });
  integrations=new Integrations(store);
  integrations.call=async(id,name,args,options)=>{
    assert.equal(id,integrationId);assert.equal(name,tool);assert.deepEqual(args,{channel:'public'});assert.equal(options.approved,true);
    remoteCalls++;
    return {content:[{type:'text',text:JSON.stringify(sample,null,2)}]};
  };
  const propose=(name,args)=>({text:'',toolCalls:[{id:'lookup_'+steps,name,arguments:args}]});
  const providers={async complete(connection,request) {
    estimatedInputTokens+=estimateTokens(request.messages)+estimateTokens(request.tools)+estimateTokens(request.turnContext);
    steps++;
    if(steps===1)return propose('tools_load',{groups:['integrations']});
    const message=request.messages.findLast(row=>row.role==='tool');
    assert.ok(!message.is_error,message.content.slice(0,200));
    const result=JSON.parse(message.content);
    if(steps===2)return propose('integration_list',{});
    if(result.catalog) {
      assert.ok(result.catalog.some(group=>group.actions.some(action=>action.name===tool)));
      return propose('integration_list',{integrationId,tool});
    }
    let data=result.preview || result;
    if(!result.preview && result.resultId) {
      source+=result.content;
      if(result.nextOffset!==null)return propose('tool_result_read',{resultId:result.resultId,offset:result.nextOffset});
      data=JSON.parse(source);source='';
    }
    if(phase==='catalog') {
      const row=data.find(item=>item.name===tool && item.integrationId===integrationId);
      assert.deepEqual(row.parameters.required,['channel']);
      phase='releases';
      return propose('integration_call',{integrationId,tool,arguments:{channel:'public'}});
    }
    const releases=data.items?data:JSON.parse(data.content[0].text);
    const version=releases.items.find(item=>item.id===5).version;
    assert.equal(version,'5.0.5');
    return {text:version,toolCalls:[]};
  }};
  engine=new NativeEngine(store,{providers,integrations,engineLog:false,executionMode:'bounded',runTimeout:30000});
  const task=await engine.start(botId,'Find the version of release 5 on the public channel.');
  await engine.tasks.get(task.id);
  const run=store.state.runs[botId];
  assert.equal(run.status,'completed',run.error);assert.equal(run.output,'5.0.5');assert.equal(remoteCalls,1);
  console.log(JSON.stringify({steps,remoteCalls,tools:run.workRecords.length,pages:run.workRecords.filter(row=>row.tool==='tool_result_read').length,estimatedInputTokens}));
} finally {
  await engine?.close();await integrations?.close();await rm(directory,{recursive:true,force:true});
}
