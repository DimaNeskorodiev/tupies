import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { isDeepStrictEqual } from 'node:util';
import { ensure } from './store.mjs';

let active=0;
async function syntax(source,{signal}={}) {
  signal?.throwIfAborted();
  // A fixed syntax-only invocation: no imports, project config, preload or candidate execution.
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['--input-type=module','--check'],{env:{},stdio:['pipe','pipe','pipe'],shell:false});
    let failure,bytes=0;
    const abort=()=>{failure=signal.reason || new Error('Cancelled');child.kill('SIGKILL');};
    const timer=setTimeout(()=>{failure=new Error('Syntax check timed out.');child.kill('SIGKILL');},5000);
    signal?.addEventListener('abort',abort,{once:true});
    for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{bytes+=chunk.length;if(bytes>8192){failure=new Error('Syntax diagnostic limit exceeded.');child.kill('SIGKILL');}});
    child.stdin.on('error',()=>{});
    child.once('error',error=>{failure=error;});
    child.once('close',code=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);if(failure || code!==0)reject(failure || new Error('JavaScript syntax check failed.'));else resolve();});
    child.stdin.end(source);if(signal?.aborted)abort();
  });
}
async function pureTest(files,test,{signal}={}) {
  signal?.throwIfAborted();
  const worker=new Worker(new URL('./engine-candidate-worker.mjs',import.meta.url),{workerData:{files,test},execArgv:[],env:{},stdout:true,stderr:true,resourceLimits:{maxOldGenerationSizeMb:64,maxYoungGenerationSizeMb:16,stackSizeMb:2}});
  return new Promise((resolve,reject)=>{
    let settled=false,bytes=0;
    const finish=async(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);await worker.terminate();error?reject(error):resolve(value);};
    const abort=()=>void finish(signal.reason || new Error('Cancelled'));
    const timer=setTimeout(()=>void finish(new Error('Candidate test timed out.')),8000);
    worker.once('message',message=>{try{ensure(message?.ok&&typeof message.output==='string'&&Buffer.byteLength(message.output)<=65536,422,'Candidate test failed or exceeded its limits.');void finish(null,JSON.parse(message.output));}catch(error){void finish(error);}});
    worker.once('error',()=>void finish(new Error('Candidate worker failed.')));
    worker.once('exit',()=>{if(!settled)void finish(new Error('Candidate worker exited without a result.'));});
    for(const stream of [worker.stdout,worker.stderr])stream.on('data',chunk=>{bytes+=chunk.length;if(bytes>4096)void finish(new Error('Candidate diagnostic limit exceeded.'));});
    signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
  });
}
// Small product-owned invariants for the most common pure modules. A proposed edit
// cannot supply or replace these tests. The full integration suite remains separate.
function controls(path) {
  if(path==='public/usage-highlights.mjs'){
    const meter={modelCalls:5,toolCalls:9,inputTokens:210000,cachedTokens:60000,cacheWriteTokens:5000,
      outputTokens:2000,totalTokens:277000,durationMs:150000,timing:{modelMs:90000,toolMs:40000,waitMs:20000,resultReads:6}};
    const check=(input,expected)=>({path,exportName:'usageHighlights',input,expected});
    return [
      check(meter,{inputPerCall:55000,savedReads:6,modelPercent:60}),
      check({...meter,unreportedCalls:1},{savedReads:6,modelPercent:60}),
      check({...meter,timing:{...meter.timing,resultReads:12,waitMs:100000}},{inputPerCall:55000}),
      check({...meter,modelCalls:0},{}),
    ];
  }
  if(path==='lib/routine-delivery.mjs'){
    const run={source:'routine',routineId:'fixture',workRecords:[{tool:'http_fetch',status:'succeeded',outcome:'observed'}]};
    return [
      {path,exportName:'notifyOnChange',input:{notifyOnChange:false,prompt:'Only notify if something changes.'},expected:false},
      {path,exportName:'canSkipRoutine',input:run,expected:true},
      {path,exportName:'canSkipRoutine',input:{...run,routineCheckIncomplete:true},expected:false},
      {path,exportName:'canSkipRoutine',input:{...run,workRecords:[{tool:'http_fetch',status:'failed'}]},expected:false},
    ];
  }
  if(path==='lib/integration-output.mjs'){
    const small={items:[{id:'0007',ok:false}],count:1};
    return [
      {path,exportName:'integrationPreview',input:small,expected:{preview:small,partial:false}},
      {path,exportName:'integrationPreview',input:{id:'007',body:'a'.repeat(500)},expected:{preview:{id:'007',body:'a'.repeat(420)},partial:true,shortenedPaths:['body'],shortenedCount:1}},
    ];
  }
  if(path==='lib/memory-language.mjs')return [
    {path,exportName:'isFollowUp',input:'Так, продовжуй.',expected:true},
    {path,exportName:'isFollowUp',input:'Find quarterly shipping costs.',expected:false},
  ];
  return [];
}

async function compareExperiment(files,originals,tests,experiment,signal) {
  const results=[],path=tests[0].path;
  let corrected=0,preserved=0;
  ensure(tests.every(test=>test.path===path && test.exportName===tests[0].exportName),400,'Test one existing pure export on distinct synthetic inputs.');
  for(const [index,test] of tests.entries()){
    ensure(!tests.slice(0,index).some(prior=>isDeepStrictEqual(prior.input,test.input)),400,'Use different inputs for each experiment case.');
    // An exception, unavailable import or timeout is not evidence that the old behavior was wrong.
    const before=await pureTest(originals,test,{signal});
    const same=isDeepStrictEqual(before,test.expected);
    const after=await pureTest(files,test,{signal});
    ensure(isDeepStrictEqual(after,test.expected),422,`Candidate synthetic test ${index+1} failed.`);
    if(!same){
      const repeat=await pureTest(originals,test,{signal}),again=await pureTest(files,test,{signal});
      ensure(isDeepStrictEqual(before,repeat) && isDeepStrictEqual(after,again),422,'The proposed change did not reproduce consistently.');
      corrected++;
    }else preserved++;
    results.push({test:index+1,path,exportName:test.exportName,baseline:same?'matched':'different',passed:true});
  }
  ensure(corrected && preserved,422,'An experiment needs a failing example on the original and a passing control that still works.');
  const guards=controls(path);
  for(const test of guards) {
    const actual=await pureTest(files,test,{signal});
    ensure(isDeepStrictEqual(actual,test.expected),422,'A built-in product check failed. The candidate was not retained.');
  }
  return {tests:results,comparison:{issue:experiment,corrected,preserved,productChecks:guards.length,
    scope:'Synthetic examples on the original and candidate. This does not establish a production fix or authorize installation.'}};
}

export async function checkEngineCandidate(files,changedPaths,tests,{signal,experiment,originals}={}) {
  if(experiment)signal=signal?AbortSignal.any([signal,AbortSignal.timeout(45000)]):AbortSignal.timeout(45000);
  ensure(active<2,429,'Engine candidate checks are busy. Wait for the current checks.');active++;
  try {
    const checks=[];
    for(const name of changedPaths){signal?.throwIfAborted();try{if(/\.m?js$/.test(name))await syntax(files[name],{signal});else if(name.endsWith('.json'))JSON.parse(files[name]);checks.push({path:name,check:/\.m?js$/.test(name)?'node-syntax':name.endsWith('.json')?'json-parse':'text-only',passed:true});}catch(error){throw new Error(`${name}: ${error.message}`);}}
    const evidence=experiment?await compareExperiment(files,originals,tests,experiment,signal):{tests:[]};
    if(!experiment)for(const [index,test] of tests.entries()){const actual=await pureTest(files,test,{signal});ensure(isDeepStrictEqual(actual,test.expected),422,`Candidate synthetic test ${index+1} failed.`);evidence.tests.push({test:index+1,path:test.path,exportName:test.exportName,passed:true});}
    signal?.throwIfAborted();
    return {passed:true,checks,...evidence,runtime:'quickjs-wasm-module-v1',fullSuite:false,build:false,scope:experiment?'Syntax, paired synthetic checks and any built-in module controls only. Full regression suite and build still required.':'Syntax/text checks and author-supplied pure-module tests only. No full Engine execution, build, integration tests or security certification.'};
  }finally{active--;}
}
