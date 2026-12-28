import test from 'node:test';
import assert from 'node:assert/strict';
import { executeEngineTool, retainToolResult } from '../lib/task-tools.mjs';
import { AgentTools } from '../lib/agent-tools.mjs';
import { noteWebResearch } from '../lib/web-research.mjs';

const identity=value=>value;
const engine={assertRunning(){},store:{redactValue:identity}};
const page=(context,resultId,args={},owner=engine)=>executeEngineTool(owner,context,'tool_result_read',{resultId,...args});
const keep=(context,serialized,name='integration_call',redact=identity)=>JSON.parse(retainToolResult(context,{name,id:'source',arguments:{}},serialized,redact));
const mcp=text=>JSON.stringify({content:[{type:'text',text}]});

test('literal matches return source offsets, bounded excerpts and continuation within this retained result only',async()=>{
  const text='🚦'.repeat(9000)+('РЕЛІЗ [.*()]$'+'x'.repeat(600)).repeat(19);
  const context={},first=keep(context,text),query='реліз [.*()]$';
  let offset=0,all=[];
  do {
    const found=await page(context,first.resultId,{query,offset});
    assert.ok(found.matches.length<=8 && JSON.stringify(found).length<16000);
    for(const row of found.matches) {
      assert.equal(text.slice(row.start,row.start+row.excerpt.length),row.excerpt);
      assert.equal(text.slice(row.offset,row.offset+query.length).toLowerCase(),query);
      all.push(row.offset);
    }
    assert.ok(found.nextOffset===null || found.nextOffset>offset);
    offset=found.nextOffset;
  }while(offset!==null);
  assert.equal(new Set(all).size,19);assert.equal(all[0],18000);
  assert.equal((await page(context,first.resultId,{query:'does-not-occur'})).matches.length,0);
  for(const query of [[],false,null,'','  ','m'.repeat(161)])await assert.rejects(page(context,first.resultId,{query}),/literal query/);
  await assert.rejects(page({},first.resultId,{query}),/expired/);
  await assert.rejects(page(context,first.resultId,{query,offset:text.length+1}),/offset/);
  await assert.rejects(page(context,first.resultId,{query,limit:1}),/limit/);
  const exact=await page(context,first.resultId,{query,limit:query.length});
  assert.equal(exact.matches.length,1);assert.equal(exact.matches[0].excerpt.length,query.length);
  assert.ok(exact.nextOffset>exact.matches[0].offset);
  const escaped=keep(context,('\u0000'.repeat(500)+'z').repeat(550));
  const result=await page(context,escaped.resultId,{query:'z'});
  assert.equal(result.truncated,true);assert.ok(result.nextOffset>0 && JSON.stringify(result).length<16000);
  assert.equal(noteWebResearch(null,{name:'tool_result_read'},result,{researchPage:true}).novel,1);
  assert.equal(noteWebResearch(null,{name:'tool_result_read'},{matches:[]},{researchPage:true}).empty,1);
});

test('a large assigned catalog exposes all action names and real approval hints, exact filters never query unassigned connections',async()=>{
  const entries=Array.from({length:50},(_,i)=>({integrationId:'service',integrationName:'Sample',name:'action_'+i,description:'d'.repeat(1500),parameters:{required:['id']},requiresApproval:i!==3,...(i===1?{approvalReason:'protected'}:{})}));
  entries.push({integrationId:'disconnected',integrationName:'Disabled',actions:['send'],ready:false,status:'needs_credentials',notice:'Please connect.'});
  const context={},raw=JSON.stringify(entries),index=keep(context,raw,'integration_list');
  assert.equal(index.catalog[0].actions.length,50);assert.equal(index.catalog[1].ready,false);
  assert.equal(index.catalog[0].actions[3].requiresApproval,false);assert.equal(index.catalog[0].actions[1].approvalReason,'protected');
  assert.equal(index.nextOffset,0);assert.ok(JSON.stringify(index).length<raw.length/12);
  assert.equal((await page(context,index.resultId,{offset:0,limit:500})).content,raw.slice(0,500));
  const bot={id:'test',tools:['integrations'],integrationIds:['service','disconnected']};
  const tools=new AgentTools({state:{bots:[bot]}},{integrations:{listTools:assigned=>{assert.equal(assigned.id,bot.id);return entries;}}});
  const list=args=>tools.execute(bot,'integration_list',args);
  assert.deepEqual(await list({}),entries);
  assert.deepEqual(await list({integrationId:'service',tool:'action_38'}),[entries[38]]);
  assert.deepEqual(await list({integrationId:'absent'}),[]);
  assert.deepEqual(await list({tool:'send'}),[entries.at(-1)]);
  await assert.rejects(list({integrationId:[]} ),/nonempty/);
  await assert.rejects(list({tool:' '}),/nonempty/);
  const huge=keep({},JSON.stringify(entries.map(row=>({...row,approvalReason:'a'.repeat(500)}))),'integration_list');
  assert.ok(huge.content && huge.nextOffset>0 && JSON.stringify(huge).length<=16000);
});

test('large integration previews expose short fields, targeted values and exact raw paging without another remote call',async()=>{
  const entries=Array.from({length:6},(_,i)=>({id:i,title:'Note '+i,body:'detail '.repeat(1300)+'target '+i}));
  const payload={items:entries,count:6,empty:null,label:'done',enabled:false};
  for(const raw of [mcp(JSON.stringify(payload,null,2)),JSON.stringify(payload)]) {
    const context={},view=keep(context,raw),id=view.resultId;
    assert.equal(view.partial,true);assert.equal(view.preview.items[5].title,'Note 5');assert.equal(view.preview.items[3].body.length,420);
    assert.ok(view.shortenedPaths.includes('items.3.body'));assert.ok(JSON.stringify(view).length<raw.length/10);
    assert.equal((await page(context,id,{jsonPath:'items.3.body'})).content,entries[3].body);
    assert.equal((await page(context,id,{jsonPath:'items.3.body',query:'target'})).matches[0].offset,entries[3].body.indexOf('target'));
    assert.equal((await page(context,id,{jsonPath:'items.2.title'})).content,'Note 2');
    assert.equal((await page(context,id,{jsonPath:'empty'})).content,'null');
    assert.equal((await page(context,id,{jsonPath:'enabled'})).content,'false');
    assert.equal((await page(context,id,{jsonPath:'',limit:120})).content,JSON.stringify(payload).slice(0,120));
    for(const jsonPath of ['items.length','items.01','__proto__','items.0.constructor','items.0.toString','items..body','items.9','foo','a.'.repeat(15)+'a',{}])await assert.rejects(page(context,id,{jsonPath}),/dotted JSON/);
    let offset=0,result='';
    do {const next=await page(context,id,{offset});result+=next.content;offset=next.nextOffset;}while(offset!==null);
    assert.equal(result,raw);
  }
});
test('decoding keeps redaction, never rounds numeric ids or drops metadata, attachments, duplicate fields or raw bytes',async()=>{
  const privateValue='fixture"secret',redact=value=>({...value,token:'[redacted]'});
  const data={token:privateValue,detail:'x'.repeat(22000)},context={};
  const view=keep(context,mcp(JSON.stringify(data)),'integration_call',redact);
  assert.equal(view.preview.token,'[redacted]');
  const owner={...engine,store:{redactValue:redact}};
  assert.equal((await page(context,view.resultId,{jsonPath:'token'},owner)).content,'[redacted]');
  const padding='"x":"'+'x'.repeat(20000)+'"';
  for(const bad of [
    mcp('{"id":12345678901234567890,'+padding+'}'),
    mcp('{"ok":false,"ok":true,'+padding+'}'),
    mcp('{"bad":'+padding+'}'),
    JSON.stringify({isError:true,content:[{type:'text',text:padding}]}),
    JSON.stringify({content:[{type:'text',text:JSON.stringify(data)},{type:'image'}]}),
    JSON.stringify({content:[{type:'text',text:JSON.stringify(data)}],_meta:{more:true}}),
    mcp(JSON.stringify({data:'z'.repeat(260000)})),
  ]) {
    const local={},result=keep(local,bad);
    assert.equal(result.preview,undefined);
    assert.equal(result.content,bad.slice(0,result.nextOffset));
    await assert.rejects(page(local,result.resultId,{jsonPath:'id'}),/only on a retained/);
  }
});
