import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { encodeState } from '../lib/state-encoding.mjs';

function match(state,cache) {
  const next=encodeState(state,cache);
  assert.deepEqual(next.data,Buffer.from(JSON.stringify(state,null,2)));
  return next.cache;
}

test('cached snapshots are byte-for-byte identical through in-place edits, new lanes, deletions and key order changes',()=>{
  const lane='0\n"\\💡', rows=[{a:1,b:2,content:'\\\nПривіт 😄'.repeat(100)},null,undefined,-0,NaN];
  const state={version:5,conversations:{[lane]:rows,keep:[{content:'old'}]},messages:{},missions:{p:{refs:['a']}},notes:undefined,order:[1,null]};
  let cache=match(state);
  cache=match(state,cache);
  rows[0].content='New text';rows[0].a=99;rows.splice(1,1,false);
  state.conversations.other=rows;state.missions.p.refs.push('b');
  cache=match(state,cache);
  delete state.conversations.keep;
  delete rows[0].a;rows[0].a=99;
  rows.push(JSON.parse('{"__proto__":{"constructor":"not code"},"toJSON":true}'));
  state.messages.z={time:new Date(1000)};
  cache=match(state,cache);
  state.messages.z.time.setTime(3000);
  state.conversations.other=[{},[],[[],undefined]];
  state.missions={};delete state.messages;
  match(state,cache);
  match({conversations:{none:undefined},messages:null,missions:[],data:false});
  match({});
});

async function fixture(t) {
  const dir=await mkdtemp(path.join(tmpdir(),'tupies-stores-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return new Store(dir).init();
}
test('large-store rollback restores the last successful snapshot, including edited history',async t=>{
  const store=await fixture(t);
  await store.mutate(state=>{state.conversations.long=[{content:'ї'.repeat(510000)}];});
  await store.mutate(state=>{state.messages.other=[{role:'user',content:'visible'}];});
  assert.ok(store.encodingCache?.has('conversations'));
  const save=store.save.bind(store);
  store.save=async()=>{throw new Error('test disk failure');};
  await assert.rejects(store.mutate(state=>{state.messages.other[0].content='discarded';state.conversations.long.pop();}),/disk failure/);
  store.save=save;
  await store.mutate(state=>{state.conversations.long[0].content+='!';});
  assert.equal(store.state.messages.other[0].content,'visible');
  assert.equal(store.state.conversations.long[0].content.length,510001);
  assert.deepEqual(await readFile(store.file),Buffer.from(JSON.stringify(store.state,null,2)));
});
test('only consecutive local siblings share a durable commit, preserving queue barriers and per-call results',async t=>{
  const store=await fixture(t),first={},second={},events=[];
  store.onCommit(({local})=>events.push(local));
  const add=(value,batch=first,local=true)=>store.mutate(state=>(state.testLog ||= []).push(value),{local,batch});
  const result=await Promise.all([
    add('a'),add('b'),store.serialize(()=>store.state.testLog.join('')),add('c'),add('d',second),
    add('e',second,false),add('f',second),add('g',second),
  ]);
  assert.deepEqual(result,[1,2,'ab',3,4,5,6,7]);
  assert.deepEqual(events,[true,true,true,false,true]);
  assert.deepEqual(JSON.parse(await readFile(store.file,'utf8')).testLog,[...'abcdefg']);
  const failed=await Promise.allSettled([add('x'),store.mutate(()=>{throw new Error('aborted batch');},{local:true,batch:first}),add('y')]);
  assert.ok(failed.every(row=>row.status==='rejected' && row.reason.message==='aborted batch'));
  assert.equal(events.length,5);
  assert.equal(await add('z'),8);
  assert.deepEqual(JSON.parse(await readFile(store.file,'utf8')).testLog,[...'abcdefgz']);
});

test('an appended tail can never mask an earlier edit, a sparse entry, or a reorder in its old prefix',()=>{
  const key='session "інше"\n[ ]',rows=Array(5);
  rows[2]={text:'line\n\n    ]',data:[null,{more:true}]};
  const state={conversations:{[key]:rows}};
  let cache=match(state);
  for(let i=0;i<30;i++){
    rows.push({role:'tool',content:'data '+i+'📎',more:{sample:[true,false,undefined]}});
    if(i===2)rows[0]='formerly empty';
    if(i===6)rows[2].data[1].more=false;
    if(i===8)rows.unshift(null);
    if(i===12)rows.reverse();
    if(i===19)rows.splice(0,8);
    cache=match(state,cache);
  }
});

test('each redaction walks one current secret set, masks keys and nested values, and observes rotation',async t=>{
  const store=await fixture(t),first='test-credential-one',second='test-credential-two';
  store.state.connections=[{secret:store.seal(first)}];
  const known=store.knownSecrets.bind(store);let snapshots=0;
  store.knownSecrets=()=>{snapshots++;return known();};
  const obj={[first]:[first,{key:first+' '+second}]};
  assert.deepEqual(store.redactValue(obj),{'[redacted]':['[redacted]',{key:'[redacted] '+second}]});
  assert.equal(snapshots,1);
  store.state.connections[0].secret=store.seal(second);
  assert.deepEqual(store.redactValue(obj),{[first]:[first,{key:first+' [redacted]'}]});
  assert.equal(snapshots,2);
});

test('recycling large snapshot buffers preserves committed bytes on a real write failure and shrink',async t=>{
  const store=await fixture(t),location=store.file;
  await store.mutate(s=>{s.messages.a=[{content:'x'.repeat(1_100_000)}];});
  const allocations=new Set();
  for(let i=0;i<8;i++){
    await store.mutate(s=>{s.messages.a.push({content:String(i)});});
    allocations.add(store.saved.buffer);
    assert.deepEqual(store.saved,Buffer.from(JSON.stringify(store.state,null,2)));
  }
  assert.equal(allocations.size,2);
  const committed=await readFile(location);
  store.file=path.join(location,'missing');
  await assert.rejects(store.mutate(s=>{s.messages.a[0].content='lost';}),/ENOTDIR|ENOENT/);
  store.file=location;
  assert.deepEqual(store.saved,committed);
  assert.deepEqual(store.state,JSON.parse(committed));
  await store.mutate(s=>{s.messages.a.shift();});
  await store.mutate(s=>{s.messages.a.push({content:'ok'});});
  assert.deepEqual(await readFile(location),Buffer.from(JSON.stringify(store.state,null,2)));
});
