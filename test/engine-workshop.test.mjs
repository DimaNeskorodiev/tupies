import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { Store } from '../lib/store.mjs';
import { AgentTools } from '../lib/agent-tools.mjs';
import { listImprovements, readImprovement, exportImprovement, workshopDigest } from '../lib/workshop.mjs';
import { verifyEngineCandidate } from '../lib/engine-workshop.mjs';
import { reviewContribution } from '../scripts/review-contribution.mjs';

async function fixture(t){
  const directory=await fs.mkdtemp(path.join(tmpdir(),'tupies-engine-candidate-')),root=path.join(directory,'source'),store=await new Store(path.join(directory,'runtime')).init();
  for(const name of ['lib','test','public','docs'])await fs.mkdir(path.join(root,name),{recursive:true});
  await fs.writeFile(path.join(root,'lib/math.mjs'),'export const add = x => x + 1;\n');
  await fs.writeFile(path.join(root,'lib/number.mjs'),'export const step = 2;\n');
  await fs.writeFile(path.join(root,'docs/local-workspace.md'),'private fixture data');await fs.writeFile(path.join(root,'.env'),'PRIVATE_FIXTURE=true');
  const bot=store.state.bots[0];Object.assign(bot,{tools:['engine_workshop'],approvalPolicy:'balanced'});
  const tools=new AgentTools(store,{engineSourceRoot:root});
  t.after(async()=>{await store.queue;await fs.rm(directory,{recursive:true,force:true});});
  const listed=await tools.execute(bot,'engine_source_list',{}),sha256=listed.files.find(x=>x.path==='lib/math.mjs').sha256;
  const args={title:'Add two',summary:'Synthetic pure module change.',changes:[{path:'lib/math.mjs',sha256,oldText:'x + 1',newText:'x + 2'}],dependencies:[],tests:[{path:'lib/math.mjs',exportName:'add',input:40,expected:42}]};
  return {directory,root,store,bot,tools,args,listed,build:(argsOverride=args,options={})=>tools.execute(bot,'engine_candidate_build',argsOverride,options)};
}
test('Engine source access is separate owner opt-in and exposes only exact bounded source revisions',async t=>{
  const f=await fixture(t);assert.deepEqual(f.listed.files.map(x=>x.path),['lib/math.mjs','lib/number.mjs']);
  assert.equal(f.tools.definitions({...f.bot,tools:['workshop']}).some(x=>x.name.startsWith('engine_')),false);
  const read=await f.tools.execute(f.bot,'engine_source_read',{path:'lib/math.mjs',sha256:f.args.changes[0].sha256});assert.match(read.content,/x \+ 1/);assert.equal(read.nextOffset,null);
  for(const name of ['.env','docs/local-workspace.md','../state.json','/etc/passwd','lib/../../state.json','node_modules/package/index.mjs','lib/.private.mjs'])await assert.rejects(f.tools.execute(f.bot,'engine_source_read',{path:name,sha256:f.args.changes[0].sha256}));
  await assert.rejects(f.tools.execute(f.bot,'engine_source_read',{path:'lib/math.mjs',sha256:'0'.repeat(64)}),/changed/);
  const snapshot=structuredClone(f.bot);f.bot.tools=[];await assert.rejects(f.tools.execute(snapshot,'engine_source_list',{}),/owner must enable/);
});
test('candidate tests execute the actual changed module, preserve live bytes and export independent recheck inputs',async t=>{
  const f=await fixture(t),before=await fs.readFile(path.join(f.root,'lib/math.mjs'),'utf8'),built=await f.build();
  assert.equal(built.verification.tests[0].passed,true);assert.equal(built.verification.fullSuite,false);assert.equal(await fs.readFile(path.join(f.root,'lib/math.mjs'),'utf8'),before);
  const snapshot=JSON.parse(await fs.readFile(path.join(f.store.directory,'workshop',f.bot.id,'candidates',built.candidateDigest+'.json'),'utf8'));assert.match(snapshot.files['lib/math.mjs'],/x \+ 2/);assert.equal(workshopDigest(snapshot),built.candidateDigest);
  const proposal=await readImprovement(f.store,f.bot.id,built.digest);assert.match(proposal.proposal.patch,/^-export const add = x => x \+ 1;/m);assert.match(proposal.proposal.patch,/^\+export const add = x => x \+ 2;/m);
  const bundle=await exportImprovement(f.store,f.bot.id,{digest:built.digest,reviewedDigest:built.digest,includeSource:true}),file=path.join(f.directory,'contribution.json');await fs.writeFile(file,JSON.stringify(bundle));
  const checked=await reviewContribution(file,{checkEngineDigest:built.digest,sourceRoot:f.root});assert.equal(checked.verification.tests[0].passed,true);assert.equal(await fs.readFile(path.join(f.root,'lib/math.mjs'),'utf8'),before);
  const diff=path.join(f.directory,'candidate.patch');await fs.writeFile(diff,proposal.proposal.patch);assert.equal(spawnSync('git',['apply','--check',diff],{cwd:f.root}).status,0);
  assert.equal((await f.build()).candidateDigest,built.candidateDigest);assert.equal((await listImprovements(f.store,f.bot.id)).items.length,1);
});
test('pure candidate imports use only exact selected source snapshots and expose no host functions',async t=>{
  const f=await fixture(t),dep=f.listed.files.find(x=>x.path==='lib/number.mjs');
  f.args.changes[0].oldText='export const add = x => x + 1;';f.args.changes[0].newText='import {step} from "./number.mjs"; export const add = x => ({value:x+step,process:typeof process,fetch:typeof fetch,require:typeof require});';
  f.args.dependencies=[{path:dep.path,sha256:dep.sha256}];f.args.tests[0].expected={value:42,process:'undefined',fetch:'undefined',require:'undefined'};
  assert.equal((await f.build()).verification.tests.length,1);
  f.args.dependencies=[];await assert.rejects(f.build(),/test failed/);
});
test('failed syntax, wrong expected values and unavailable host imports save no proposals or candidates',async t=>{
  const f=await fixture(t);
  for(const change of [{newText:'('},{newText:'x + 7'},{newText:'process.env.PRIVATE_VALUE'}])await assert.rejects(f.build({...f.args,changes:[{...f.args.changes[0],...change}]}));
  const imports={...f.args,changes:[{...f.args.changes[0],oldText:'export const add = x => x + 1;',newText:'import fs from "node:fs"; export const add = x => fs.readFileSync("/etc/passwd");'}]};await assert.rejects(f.build(imports),/test failed/);
  assert.equal((await listImprovements(f.store,f.bot.id)).items.length,0);await assert.rejects(fs.stat(path.join(f.store.directory,'workshop',f.bot.id,'candidates')),/ENOENT/);
});
test('syntax-only checks never execute hostile top-level code or load imports',async t=>{
  const f=await fixture(t),marker=path.join(f.directory,'must-not-exist');
  f.args.changes[0]={...f.args.changes[0],oldText:'export const add = x => x + 1;',newText:`import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)},'bad'); while(true){}; export const add=x=>x;`};f.args.tests=[];
  const built=await f.build();assert.deepEqual(built.verification.tests,[]);assert.equal(built.verification.checks[0].check,'node-syntax');assert.equal(built.verification.build,false);await assert.rejects(fs.stat(marker),/ENOENT/);
});
test('base hashes, unique edits, missing new files and changed dependency hashes fail closed',async t=>{
  const f=await fixture(t);
  for(const patch of [{sha256:'0'.repeat(64)},{oldText:'missing'},{oldText:''},{sha256:null,oldText:''},{path:'lib/../escape.mjs'}])await assert.rejects(f.build({...f.args,changes:[{...f.args.changes[0],...patch}]}));
  await assert.rejects(f.build({...f.args,dependencies:[{path:'lib/number.mjs',sha256:'0'.repeat(64)}]}),/revision changed/);
  await assert.rejects(f.build({...f.args,changes:[...f.args.changes,...f.args.changes]}),/once/);
  await assert.rejects(f.build({...f.args,tests:[{...f.args.tests[0],path:'lib/number.mjs'}]}),/edited/);
  assert.equal((await listImprovements(f.store,f.bot.id)).items.length,0);
});
test('symlinked source files and symlinked candidate storage cannot escape roots',async t=>{
  const f=await fixture(t);await fs.symlink(path.join(f.root,'lib/number.mjs'),path.join(f.root,'lib/link.mjs'));
  await assert.rejects(f.tools.execute(f.bot,'engine_source_read',{path:'lib/link.mjs',sha256:f.listed.files[1].sha256}),/Symbolic/);
  await fs.mkdir(path.join(f.store.directory,'workshop',f.bot.id),{recursive:true});await fs.symlink(f.root,path.join(f.store.directory,'workshop',f.bot.id,'candidates'));
  await assert.rejects(f.build(),/Symbolic/);assert.equal((await listImprovements(f.store,f.bot.id)).items.length,0);
});
test('Strict creation requires approval and model arguments cannot forge verification or select a host root',async t=>{
  const f=await fixture(t),strict={...f.bot,approvalPolicy:'strict'};
  await assert.rejects(f.tools.execute(strict,'engine_candidate_build',f.args),/approval/);
  for(const extra of [{root:'/etc'},{verification:{passed:true}},{approved:true}])await assert.rejects(f.build({...f.args,...extra},{approved:true}),/unknown arguments/);
  assert.equal((await f.tools.execute(strict,'engine_candidate_build',f.args,{approved:true})).verification.passed,true);
});
test('Stop terminates infinite guest execution and leaves no accepted candidate',async t=>{
  const f=await fixture(t),controller=new AbortController();f.args.changes[0].newText='(()=>{while(true){} return x;})()';
  const pending=f.build(f.args,{signal:controller.signal});setTimeout(()=>controller.abort(new Error('Fixture stop')),150);
  await assert.rejects(pending,/Fixture stop/);assert.equal((await listImprovements(f.store,f.bot.id)).items.length,0);
  assert.equal((await f.build({...f.args,changes:[{...f.args.changes[0],newText:'x + 2'}]})).verification.tests.length,1);
});
test('new files and missing final newlines produce applicable exact diffs without writing source',async t=>{
  const f=await fixture(t);
  for(const [name,source] of [['lib/new.mjs','export const add=x=>x+2;\n'],['lib/unterminated.mjs','export const add=x=>x+2;']]){
    const args={...f.args,changes:[{path:name,sha256:null,oldText:'',newText:source}],tests:[{...f.args.tests[0],path:name}]};
    const built=await f.build(args),proposal=await readImprovement(f.store,f.bot.id,built.digest),diff=path.join(f.directory,'new.patch');await fs.writeFile(diff,proposal.proposal.patch);assert.equal(spawnSync('git',['apply','--check',diff],{cwd:f.root}).status,0);await assert.rejects(fs.stat(path.join(f.root,name)),/ENOENT/);
  }
});
test('maintainer refuses changed base, altered diff and accepting an Engine patch as a tool',async t=>{
  const f=await fixture(t),built=await f.build(),bundle=await exportImprovement(f.store,f.bot.id,{digest:built.digest,reviewedDigest:built.digest,includeSource:true}),file=path.join(f.directory,'bundle.json');
  await fs.writeFile(file,JSON.stringify(bundle));await assert.rejects(reviewContribution(file,{acceptDigest:built.digest}),/tool contribution/);
  bundle.proposal.patch+='malformed\n';bundle.digest=workshopDigest(bundle.proposal);await fs.writeFile(file,JSON.stringify(bundle));await assert.rejects(reviewContribution(file,{checkEngineDigest:bundle.digest,sourceRoot:f.root}),/differs/);
  await fs.writeFile(path.join(f.root,'lib/math.mjs'),'export const add = x => x + 3;\n');await assert.rejects(verifyEngineCandidate(f.args,{root:f.root}),/Unknown/);
  await assert.rejects(reviewContribution(file,{checkEngineDigest:bundle.digest,sourceRoot:f.root}),/revision changed/);
});
test('source changes and permission revocation during checks prevent publication',async t=>{
  for(const action of ['source','permission']){
    const f=await fixture(t);f.args.changes[0].newText='(()=>{const end=Date.now()+250;while(Date.now()<end){};return x+2;})()';
    const pending=f.build();const change=new Promise(resolve=>setTimeout(async()=>{if(action==='source')await fs.writeFile(path.join(f.root,'lib/math.mjs'),'export const add=x=>x+3;\n');else f.bot.tools=[];resolve();},100));
    await assert.rejects(pending,/[Ss]ource.*changed|owner must enable/);await change;assert.equal((await listImprovements(f.store,f.bot.id)).items.length,0);
  }
});
test('newline changes generate diffs that reproduce exact candidate bytes',async t=>{
  const f=await fixture(t);
  for(const [before,after] of [['export const n=1;\n','export const n=1;'],['export const n=1;','export const n=1;\n'],['// first\nexport const n=1;\n','// other\nexport const n=1;'],['// first\nexport const n=1;','// other\nexport const n=1;\n']]){
    const target=path.join(f.root,'lib/newline.mjs');await fs.writeFile(target,before);const listed=await f.tools.execute(f.bot,'engine_source_list',{prefix:'lib/newline'}),request={changes:[{path:'lib/newline.mjs',sha256:listed.files[0].sha256,oldText:before,newText:after}],dependencies:[],tests:[]};
    const checked=await verifyEngineCandidate(request,{root:f.root}),diff=path.join(f.directory,'newline.patch');await fs.writeFile(diff,checked.patch);const applied=spawnSync('git',['apply',diff],{cwd:f.root});assert.equal(applied.status,0,applied.stderr.toString());assert.equal(await fs.readFile(target,'utf8'),after);
  }
});
test('custom runtime directories inside the source tree and nested node_modules stay inaccessible',async t=>{
  const directory=await fs.mkdtemp(path.join(tmpdir(),'tupies-nested-runtime-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const store=await new Store(path.join(directory,'lib/runtime')).init(),bot=store.state.bots[0];bot.tools=['engine_workshop'];
  const privateFile=path.join(store.directory,'private.mjs');await fs.writeFile(privateFile,'export const secret="private fixture";\n');
  await fs.mkdir(path.join(directory,'lib/node_modules'),{recursive:true});await fs.writeFile(path.join(directory,'lib/node_modules/private.mjs'),'export const secret=1;\n');
  const tools=new AgentTools(store,{engineSourceRoot:directory});const listed=await tools.execute(bot,'engine_source_list',{});assert.deepEqual(listed.files,[]);
  for(const name of ['lib/runtime/private.mjs','lib/node_modules/private.mjs'])await assert.rejects(tools.execute(bot,'engine_source_read',{path:name,sha256:'0'.repeat(64)}),/Runtime data|supported/);
  await assert.rejects(tools.execute(bot,'engine_candidate_build',{title:'Blocked',summary:'Must not read runtime files',changes:[{path:'lib/runtime/new.mjs',sha256:null,oldText:'',newText:'export const value=1;'}],dependencies:[],tests:[]}),/Runtime data/);
  await store.queue;
});

test('new nested candidates preserve absent live directories and refuse linked or non-directory ancestors',async t=>{
  const f=await fixture(t),name='lib/new/nested/add.mjs';
  const args={...f.args,changes:[{path:name,sha256:null,oldText:'',newText:'export const add=x=>x+2;'}],tests:[{path:name,exportName:'add',input:40,expected:42}]};
  assert.equal((await f.build(args)).verification.tests[0].passed,true);
  await assert.rejects(fs.stat(path.join(f.root,'lib/new')),/ENOENT/);
  await fs.symlink(path.join(f.root,'test'),path.join(f.root,'lib/new'));
  await assert.rejects(f.build(args),/Symbolic/);await fs.unlink(path.join(f.root,'lib/new'));
  await fs.writeFile(path.join(f.root,'lib/new'),'not a directory');await assert.rejects(f.build(args),/directory/);
});

async function experimentFixture(t) {
  const f=await fixture(t),runId='review_current';
  await f.store.mutate(state=>{
    state.runs[f.bot.id]={id:runId,botId:f.bot.id,status:'running',source:'chat'};
    (state.runHistory ||= {})[f.bot.id]=[1,2].map(n=>({id:'job_private_'+n,source:'chat',status:'failed',failure:{code:'empty_response',details:'PRIVATE-RUN-SECRET'},task:'PRIVATE-TASK'}));
  });
  const a=f.args;
  a.experiment='empty_response';
  a.changes[0].newText='Math.max(x + 1, 0)';
  a.tests=[{...a.tests[0],input:-6,expected:0},{...a.tests[0],input:12,expected:13}];
  return {...f,runId,trial:(args=a)=>f.build(args,{runId})};
}

test('issue-backed changes must correct a reproducible mismatch and keep a passing control on the original export',async t=>{
  const f=await experimentFixture(t);
  const created=await f.trial(),comparison=created.verification.comparison;
  assert.equal(comparison.issue,'empty_response');assert.equal(comparison.corrected,1);assert.equal(comparison.preserved,1);
  assert.deepEqual(created.verification.tests.map(test=>test.baseline),['different','matched']);
  const list=await listImprovements(f.store,f.bot.id);
  assert.equal(list.items.length,1);assert.deepEqual(list.items[0].checks.comparison,comparison);
  const bundle=await exportImprovement(f.store,f.bot.id,{digest:created.digest,reviewedDigest:created.digest,includeSource:true});
  assert.doesNotMatch(JSON.stringify(bundle),/PRIVATE-|job_private|review_current/);
  const file=path.join(f.directory,'experiment.json');await fs.writeFile(file,JSON.stringify(bundle));
  const checked=await reviewContribution(file,{checkEngineDigest:created.digest,sourceRoot:f.root});
  assert.deepEqual(checked.verification.comparison,comparison);
  assert.equal((await f.trial()).digest,created.digest);
  assert.equal((await listImprovements(f.store,f.bot.id)).items.length,1);
  assert.equal(await fs.readFile(path.join(f.root,'lib/math.mjs'),'utf8'),'export const add = x => x + 1;\n');
});

test('missing observations, stale calls, unchanged tests, fabricated evidence and an all-changed baseline never count as a fix',async t=>{
  const f=await experimentFixture(t),args=f.args;
  await assert.rejects(f.build(args),/active owner chat/);
  await assert.rejects(f.trial({...args,experiment:'paging'}),/no current repeated/);
  await assert.rejects(f.trial({...args,comparison:{corrected:99}}),/unknown arguments/i);
  const [change,control]=args.tests;
  await assert.rejects(f.trial({...args,tests:[change]}),/reproducer/);
  await assert.rejects(f.trial({...args,tests:[control,control]}),/different inputs/);
  await assert.rejects(f.trial({...args,tests:[change,{...change,input:-4}]}),/passing control/);
  await assert.rejects(f.trial({...args,tests:[control,{...control,input:0,expected:1}]}),/failing example/);
  await assert.rejects(f.trial({...args,tests:[change,{...control,expected:42}]}),/test 2 failed/);
  await assert.rejects(f.trial({...args,tests:[change,{...control,exportName:'other'}]}),/one existing pure export/);
  await f.store.mutate(state=>{state.runHistory[f.bot.id].pop();});
  await assert.rejects(f.trial(),/no current repeated/);
  assert.equal((await listImprovements(f.store,f.bot.id)).items.length,0);
});

test('the display experiment cannot alter the timing calculation behind passing read-count examples',async t=>{
  const f=await fixture(t),name='public/usage-highlights.mjs';
  const original=await fs.readFile(new URL('../'+name,import.meta.url),'utf8');
  await fs.writeFile(path.join(f.root,name),original);
  const {files}=await f.tools.execute(f.bot,'engine_source_list',{prefix:name});
  const broken=original.replace('reads>=4','reads>=3').replace('100*modelMs','50*modelMs');
  const item={path:name,exportName:'usageHighlights',input:{modelCalls:3,toolCalls:5,timing:{resultReads:3}},expected:{savedReads:3}};
  await assert.rejects(verifyEngineCandidate({experiment:'paging',dependencies:[],
    changes:[{path:name,sha256:files[0].sha256,oldText:original,newText:broken}],
    tests:[item,{...item,input:{modelCalls:1,toolCalls:1,timing:{resultReads:1}},expected:{}}]},
    {root:f.root}),/built-in product check failed/);
  assert.equal(await fs.readFile(path.join(f.root,name),'utf8'),original);
});

test('built-in checks catch a broken failure guard despite passing author examples, before the change enters review',async t=>{
  const f=await experimentFixture(t),name='lib/routine-delivery.mjs';
  const original=await fs.readFile(new URL('../lib/routine-delivery.mjs',import.meta.url),'utf8');
  await fs.writeFile(path.join(f.root,name),original);
  const {files}=await f.tools.execute(f.bot,'engine_source_list',{prefix:name});
  const oldText='if(!routine)return false;',newText='if(!routine)return false; if(routine.prompt==="Ping if new")return true;';
  const changed={path:name,sha256:files[0].sha256,oldText,newText};
  const item={path:name,exportName:'notifyOnChange',input:{prompt:'Ping if new'},expected:true};
  const args={...f.args,changes:[changed],tests:[item,{...item,input:{notifyOnChange:false},expected:false}]};
  const broken=original.replace(oldText,newText).replace('!run.routineCheckIncomplete','true');
  await assert.rejects(f.trial({...args,changes:[{...changed,oldText:original,newText:broken}]}),/built-in product check failed/);
  assert.equal((await listImprovements(f.store,f.bot.id)).items.length,0);
  const result=await f.trial(args);
  assert.equal(result.verification.comparison.productChecks,4);
  assert.equal(result.verification.fullSuite,false);
  assert.equal(await fs.readFile(path.join(f.root,name),'utf8'),original);
});

test('the installed guide never blocks the public UI catalog or becomes an editable source',async t=>{
  const f=await fixture(t),guide='public/guide-content.js',module='public/reading.js';
  await fs.copyFile(new URL('../public/guide-content.js',import.meta.url),path.join(f.root,guide));
  await fs.writeFile(path.join(f.root,module),'export const rows = n => n + 1;\n');
  const list=()=>f.tools.execute(f.bot,'engine_source_list',{prefix:'public/'});
  const catalog=await list();
  assert.deepEqual(catalog.files.map(row=>row.path),[module]);assert.equal(catalog.total,1);
  assert.equal(catalog.nextOffset,null);
  // Even a small generated fixture stays out of the editor and its dependencies.
  await fs.writeFile(path.join(f.root,guide),'export const rows = n => n + 1;\n');
  const sha256=catalog.files[0].sha256;
  assert.deepEqual(await list(),catalog);
  for(const name of [guide,'public/Guide-Content.js']){
    await assert.rejects(f.tools.execute(f.bot,'engine_source_read',{path:name,sha256}),error=>error.status===403);
    await assert.rejects(f.build({...f.args,changes:[{path:name,sha256,oldText:'n + 1',newText:'n + 2'}],tests:[]}),error=>error.status===403);
    await assert.rejects(f.build({...f.args,dependencies:[{path:name,sha256}]}),error=>error.status===403);
  }
  const created=await f.build({...f.args,changes:[{path:module,sha256,oldText:'n + 1',newText:'n + 2'}],
    tests:[{path:module,exportName:'rows',input:12,expected:14}]});
  assert.equal(created.verification.tests[0].passed,true);
  assert.equal(await fs.readFile(path.join(f.root,module),'utf8'),'export const rows = n => n + 1;\n');
});

test('listing isolates oversize and unreadable text with an explicit count and stable offsets',async t=>{
  const f=await fixture(t),prefix='public/',limit=512*1024;
  const list=offset=>f.tools.execute(f.bot,'engine_source_list',{prefix,offset});
  const names=Array.from({length:67},(_,i)=>prefix+'page-'+String(i).padStart(2,'0')+'.js');
  const data=i=>i===0?'x'.repeat(limit+1):i===1?Buffer.from([0xff,0xff]):i===2?'x\0x':i===3?'x'.repeat(limit):'export const a=1;';
  for(const [i,name] of names.entries())await fs.writeFile(path.join(f.root,name),data(i));
  const first=await list(0),last=await list(first.nextOffset);
  assert.equal(first.total,67);assert.equal(first.nextOffset,64);assert.equal(last.nextOffset,null);
  assert.equal(first.unavailable,3);assert.equal(first.files[0].bytes,limit);
  assert.deepEqual([...first.files,...last.files].map(row=>row.path),names.slice(3));
  assert.doesNotMatch(JSON.stringify(first),/page-0[012]\.js/);
  const read=i=>f.tools.execute(f.bot,'engine_source_read',{path:names[i],sha256:'0'.repeat(64)});
  await assert.rejects(read(0),error=>error.status===413);
  for(const i of [1,2])await assert.rejects(read(i),error=>error.status===400);
  for(let i=3;i<64;i++)await fs.writeFile(path.join(f.root,names[i]),'x\0x');
  const empty=await list(0);assert.equal(empty.files.length,0);assert.equal(empty.unavailable,64);
  assert.equal(empty.nextOffset,64);assert.deepEqual(await list(empty.nextOffset),last);
});

test('an installed source page can be reassembled without splitting a non-BMP character',async t=>{
  const f=await fixture(t),name='public/long.js';
  const text='a'.repeat(15999)+'😀'+'b'.repeat(16000)+'🗓️';
  await fs.writeFile(path.join(f.root,name),text);
  const listing=await f.tools.execute(f.bot,'engine_source_list',{prefix:name});
  const read=offset=>f.tools.execute(f.bot,'engine_source_read',{path:name,sha256:listing.files[0].sha256,offset});
  let offset=0,result='';
  do {
    const part=await read(offset);
    assert.ok(part.content.length>0 && part.content.length<=16000 && part.content.isWellFormed());
    result+=part.content;offset=part.nextOffset;
  }while(offset!==null);
  assert.equal(result,text);
  await assert.rejects(read(16000),error=>error.status===400);
});
