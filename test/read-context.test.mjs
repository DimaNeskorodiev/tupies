import test from 'node:test';
import assert from 'node:assert/strict';
import { workReceipt, executeQualityTool } from '../lib/work-quality.mjs';
import { projectReads } from '../lib/read-context.mjs';
import { estimateTokens } from '../lib/context-budget.mjs';

function fixture(tool='workspace_read') {
  const rows=[],run={id:'fixture',source:'chat',historyPolicy:{focusVersion:1},workRecords:[]};
  const u={role:'user',runId:run.id,content:'Review the polaris budget for the expedition.'};
  for(let i=0;i<32;i++) {
    const id=`file_${i}`,path=`reports/${i}.md`;
    const call={id,name:i===0?tool:'workspace_read',arguments:{path}};
    const text='📎'.repeat(3100)+`POLARIS budget cap ${500+i} EUR.`+'c'.repeat(5200);
    const data={path,content:text,offset:0,nextOffset:null,truncated:false};
    if(tool==='http_fetch' && i===0){data.status=200;data.text=text;delete data.content;}
    if(tool==='tool_result_read' && i===0)Object.assign(data,{toolCallId:'source',resultId:'result_1',offset:12000,nextOffset:24000});
    run.workRecords.push(workReceipt(call,data));
    rows.push({role:'assistant',content:'',runId:run.id,tool_calls:[{id,type:'function',function:{name:call.name,arguments:JSON.stringify(call.arguments)}}]},
      {role:'tool',runId:run.id,tool_call_id:id,content:JSON.stringify(data)});
  }
  return {messages:[u,...rows],run,focus:u.content,canRead:true,cache:new Map()};
}

test('older successful reads become recoverable exact ranges only in the model view',async()=>{
  for(const name of ['workspace_read','tool_result_read','http_fetch']) {
    const f=fixture(name),original=structuredClone(f.messages),view=projectReads(f.messages,f);
    assert.ok(view.coverage.excerpted>=16);assert.ok(view.coverage.removedBytes>100000);
    assert.ok(estimateTokens(view.messages)<estimateTokens(f.messages)*0.6);
    assert.equal(view.messages.length,f.messages.length);assert.equal(view.messages[1],f.messages[1]);
    assert.deepEqual(view.messages.slice(-12),f.messages.slice(-12));
    const excerpt=JSON.parse(view.messages[2].content),exact=JSON.parse(original[2].content);
    assert.equal(excerpt.resultCallId,'file_0');assert.equal(excerpt.coverage,'earlier_read_excerpts');
    assert.equal(excerpt.partial,true);assert.ok(excerpt.excerpts.some(item=>item.text.includes('500 EUR')));
    for(const {start,end,text} of excerpt.excerpts){
      assert.ok(text.isWellFormed());assert.equal(text,exact[excerpt.field].slice(start,end));
    }
    assert.equal(excerpt.metadata.nextOffset,exact.nextOffset);
    assert.deepEqual(f.messages,original);
    // Exercise the real scoped reader, including version-pinned follow-up pages. There is no tool executor here.
    const store={state:{conversations:{bot_fixture:f.messages}},redact:value=>value};
    const engine={store,current:()=>f.run,assertRunning(){}},context={runId:f.run.id,bot:{id:'bot_fixture'},sessionId:'bot_fixture'};
    const args={resultCallId:excerpt.resultCallId};
    let text='';
    do {
      const result=await executeQualityTool(engine,context,'work_records_read',args);
      text+=result.content;args.resultVersion=result.resultVersion;args.resultOffset=result.nextResultOffset;
    }while(args.resultOffset!==null);
    assert.equal(text,original[2].content);
  }
});

test('only unambiguous original observations qualify and the cache never masks a change',()=>{
  const changes=[
    f=>{f.run.workRecords[0].status='failed';},
    f=>{f.run.workRecords[0].outcome='unknown';},
    f=>{f.run.workRecords[0].errorCode='denied';},
    f=>{f.run.workRecords[0].status='pending';},
    f=>{f.run.workRecords.shift();},
    f=>{f.run.workRecords.push({...f.run.workRecords[0]});},
    f=>{f.run.outcomeChecks=[{callId:'file_0'}];},
    f=>{f.messages[2].content+=' ';},
    f=>{f.messages[2].images=[{name:'test'}];},
    f=>{f.messages[2].is_error=true;},
    f=>{f.messages[2].providerItems=[{}];},
    f=>{f.messages[2].runId='different';},
    f=>{f.messages[1].tool_calls[0].function.name='integration_call';},
    f=>{f.messages.push({...f.messages[2]});},
    f=>{f.messages.push({...f.messages[1]});},
  ];
  for(const change of changes){
    const f=fixture();assert.notEqual(projectReads(f.messages,f).messages[2],f.messages[2]);
    change(f);assert.equal(projectReads(f.messages,f).messages[2],f.messages[2],change.toString());
  }
  for(const flags of [{truncated:true},{partial:true},{shortened:true},{error:'Failure'},{ok:false},{nextOffset:12},{timedOut:true}]){
    const f=fixture(),data={...JSON.parse(f.messages[2].content),...flags};
    f.messages[2].content=JSON.stringify(data);
    f.run.workRecords[0]=workReceipt({id:'file_0',name:'workspace_read',arguments:{}},data);
    assert.equal(projectReads(f.messages,f).messages[2],f.messages[2]);
  }
});

test('no change for protected tasks, unsupported actions, exhaustive work or small histories',()=>{
  for(const tool of ['integration_call','workspace_write','terminal','web_search','tools_load','work_records_read','memory_refresh']){
    const f=fixture(tool);assert.equal(projectReads(f.messages,f).messages[2],f.messages[2]);
  }
  const f=fixture();
  for(const extra of [{missionId:'fixture'},{source:'routine'},{historyPolicy:null},{continuedFrom:'earlier'}]){
    assert.equal(projectReads(f.messages,{...f,run:{...f.run,...extra}}).messages,f.messages);
  }
  for(const extra of [{canRead:false},{focus:'Compare every line'},{focus:'Опрацюй усі дані повністю.'}]){
    assert.equal(projectReads(f.messages,{...f,...extra}).messages,f.messages);
  }
  const small=f.messages.slice(0,11);assert.equal(projectReads(small,f).messages,small);
});
