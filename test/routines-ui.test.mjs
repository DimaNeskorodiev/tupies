import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { validateRoutineWorkflow, prepareRoutineWorkflow } from '../lib/routine-workflow.mjs';

const source=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/\nstart\(\);\s*$/,'\n');
const routines=await readFile(new URL('../public/routines.js',import.meta.url),'utf8');
const usage=await readFile(new URL('../public/run-usage.js',import.meta.url),'utf8');
const flush=async()=>{for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));};
const workflow={version:1,mode:'agent',steps:[{id:'feed',op:'read',path:'feeds/items.json'},{id:'items',op:'json',from:'feed',path:'content'},{id:'newItems',op:'select',from:'items',key:'url',limit:25}],skipIfEmpty:'newItems',context:'Review {{newItems}}. <script>bad()</script>'};

function ui(t,{routine={},runs=[]}={}){
  const dom=new JSDOM('<!doctype html><div id="app"></div><div id="dialog-root"></div><div id="toasts"></div>',{url:'http://studio.local/#/routines',runScripts:'outside-only'});
  const win=dom.window,doc=win.document,context=dom.getInternalVMContext(),requests=[],toasts=[];
  win.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  win.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new win.Event('close'));};
  win.matchMedia=()=>({matches:false,addEventListener(){}});
  vm.runInContext(routines,context,{filename:'routines.js'});
  vm.runInContext(usage,context,{filename:'run-usage.js'});
  vm.runInContext(source,context,{filename:'app.js'});
  const saved={id:'routine_feed',name:'Feed digest',botId:'bot_atlas',prompt:'Review the new items.',schedule:{kind:'daily',time:'08:00'},timezone:'UTC',enabled:true,...routine};
  const state={...JSON.parse(JSON.stringify({bots:[{id:'bot_atlas',name:'Atlas',tools:['web','memory']},{id:'bot_scout',name:'Scout',tools:['workspace']}],routines:[saved],settings:{timezone:'UTC'}}))};
  win.fixture=state;win.requests=requests;win.toasts=toasts;win.runs=runs;win.apiState={};
  win.captureRequest=async(route,options={})=>{requests.push(JSON.parse(JSON.stringify({path:route,method:options.method||'GET',body:options.body})));if(win.apiState.error)throw new Error(win.apiState.error);return route.endsWith('/runs')?{data:runs}:{};};
  vm.runInContext(`data={...initialState,...fixture};auth={authenticated:true,csrf:'fixture'};
    api=captureRequest;
    refresh=async()=>true;toast=(message,error=false)=>toasts.push({message,error});`,context);
  t.after(()=>dom.window.close());
  return {doc,win,requests,toasts,saved,run:code=>vm.runInContext(code,context),
    page(){doc.querySelector('#app').innerHTML='<main id="main-content"></main>';vm.runInContext('showPage()',context);},
    change(selector,value){const input=doc.querySelector(selector);input.value=value;input.dispatchEvent(new win.Event('change',{bubbles:true}));},
    async submit(){doc.querySelector('form').dispatchEvent(new win.Event('submit',{bubbles:true,cancelable:true}));await flush();},async click(button){button.click();await flush();}};
}

test('routine execution options stay collapsed and preserve saved limits and workflow bytes through form submission',async t=>{
  const f=ui(t,{routine:{limits:{mode:'bounded',runtimeMinutes:75,modelTurns:80,toolCalls:300},workflow}});
  f.run('routineDialog("routine_feed")');
  const advanced=f.doc.querySelector('.routine-execution');assert.equal(advanced.open,false);
  assert.equal(f.doc.querySelector('[name=executionMode]').value,'bounded');assert.equal(f.doc.querySelector('[data-routine-budget]').hidden,false);
  assert.equal(f.doc.querySelector('[name=runtimeMinutes]').value,'75');
  assert.equal(f.doc.querySelector('[name=modelTurns]').value,'80');assert.equal(f.doc.querySelector('[name=toolCalls]').value,'300');
  assert.deepEqual(JSON.parse(f.doc.querySelector('[name=workflow]').value),workflow);
  assert.equal(f.doc.querySelector('script'),null,'workflow text is rendered as inert text');
  await f.submit();
  assert.equal(f.requests.length,1);assert.equal(f.requests[0].method,'PATCH');assert.equal(f.requests[0].path,'/api/routines/routine_feed');
  assert.deepEqual(f.requests[0].body.limits,{mode:'bounded',runtimeMinutes:75,modelTurns:80,toolCalls:300});assert.deepEqual(f.requests[0].body.workflow,workflow);
  assert.equal(f.requests[0].body.prompt,f.saved.prompt);assert.deepEqual(f.requests[0].body.schedule,f.saved.schedule);
  assert.equal(f.doc.querySelector('dialog'),null);
});

test('routines default to Work until done and clearing a saved workflow explicitly removes it',async t=>{
  const f=ui(t,{routine:{workflow}});f.run('routineDialog("routine_feed")');
  assert.equal(f.doc.querySelector('[name=executionMode]').value,'autonomous');assert.equal(f.doc.querySelector('[data-routine-budget]').hidden,true);assert.equal(f.doc.querySelector('[name=runtimeMinutes]').disabled,true);
  f.doc.querySelector('[name=workflow]').value=' \n ';
  await f.submit();
  assert.deepEqual(f.requests[0].body.limits,{mode:'autonomous'});assert.equal(f.requests[0].body.workflow,null);
  f.run('routineDialog(null,"bot_atlas")');
  f.doc.querySelector('[name=name]').value='New digest';f.doc.querySelector('[name=prompt]').value='Review.';
  await f.submit();assert.equal(f.requests.at(-1).path,'/api/routines');assert.equal(f.requests.at(-1).method,'POST');
  assert.equal(f.requests.at(-1).body.botId,'bot_atlas');assert.equal(f.requests.at(-1).body.enabled,true);
  assert.deepEqual(f.requests.at(-1).body.limits,{mode:'autonomous'});
});

test('legacy numeric defaults do not silently choose bounded execution',async t=>{
  const f=ui(t,{routine:{limits:{runtimeMinutes:30,modelTurns:50,toolCalls:200}}});f.run('routineDialog("routine_feed")');
  assert.equal(f.doc.querySelector('[name=executionMode]').value,'autonomous');assert.equal(f.doc.querySelector('[data-routine-budget]').hidden,true);
  f.doc.querySelector('[name=runtimeMinutes]').value='121';await f.submit();assert.deepEqual(f.requests[0].body.limits,{mode:'autonomous'},'hidden old numeric values cannot constrain or invalidate autonomous work');
});

test('a script routine preset stays paused until the owner saves it and keeps exact script values when switching report mode',async t=>{
  const f=ui(t),digest='a'.repeat(64),scriptWorkflow={version:1,mode:'agent',steps:[{id:'script',op:'script',scriptId:'daily-brief',digest,args:['--input','data/source.csv'],timeoutMs:120000}],context:'Use {{script}}.',report:'{{script}}'};
  f.win.scriptPreset={name:'Daily brief',prompt:'Review the verified script result.',enabled:false,workflow:scriptWorkflow};
  f.run('routineDialog(undefined,"bot_atlas",scriptPreset)');
  assert.equal(f.requests.length,0,'opening a preset cannot create or enable a routine');
  assert.equal(f.doc.querySelector('[name=enabled]').checked,false);assert.equal(f.doc.querySelector('.routine-execution').open,true);
  assert.deepEqual(JSON.parse(f.doc.querySelector('[name=workflow]').value),scriptWorkflow);
  const mode=f.doc.querySelector('#routine-workflow-mode');assert.equal(mode.value,'agent');mode.value='report';mode.dispatchEvent(new f.win.Event('change',{bubbles:true}));
  assert.equal(JSON.parse(f.doc.querySelector('[name=workflow]').value).mode,'report');
  assert.deepEqual(JSON.parse(f.doc.querySelector('[name=workflow]').value).steps,scriptWorkflow.steps);
  await f.submit();assert.equal(f.requests.length,1);assert.equal(f.requests[0].path,'/api/routines');assert.equal(f.requests[0].body.enabled,false);assert.equal(f.requests[0].body.workflow.mode,'report');assert.deepEqual(f.requests[0].body.workflow.steps,scriptWorkflow.steps);
});

test('saved report workflow choices remain visible and retain their original report configuration',async t=>{
  const reportWorkflow={...workflow,mode:'report',report:'Existing report {{newItems}}',savePath:'outputs/report.md'},f=ui(t,{routine:{workflow:reportWorkflow}});
  f.run('routineDialog("routine_feed")');assert.equal(f.doc.querySelector('#routine-workflow-mode').value,'report');await f.submit();assert.deepEqual(f.requests[0].body.workflow,reportWorkflow);
});

test('script chat requests append to existing drafts without submitting and cannot cross a signed-out session',async t=>{
  const f=ui(t);f.win.history.replaceState(null,'','http://studio.local/#/bot/bot_atlas');
  f.doc.querySelector('#app').innerHTML='<form id="message-form" data-id="bot_atlas"><textarea id="message-input" name="text"></textarea><button type="submit">Send</button></form>';
  const field=f.doc.querySelector('#message-input');field.value='Keep my unsent question.';let submissions=0;f.doc.querySelector('#message-form').addEventListener('submit',()=>submissions++);
  assert.equal(f.run('openBotDraft("bot_atlas","Run the reviewed script.")'),true);
  assert.equal(field.value,'Keep my unsent question.\n\nRun the reviewed script.');assert.equal(submissions,0);assert.equal(f.requests.length,0);assert.equal(f.doc.activeElement,field);
  f.run('pendingBotDraft={botId:"bot_atlas",text:"Old private draft",generation:sendSessionGeneration};sendSessionGeneration++;applyPendingBotDraft()');
  assert.equal(f.run('pendingBotDraft'),null);assert.doesNotMatch(field.value,/Old private/);
  f.run('auth.authenticated=false');assert.equal(f.run('openBotDraft("bot_atlas","Another old request")'),false);assert.equal(submissions,0);
});

test('invalid workflow JSON and out-of-range budgets keep the draft and never dispatch a save',async t=>{
  const f=ui(t);f.run('routineDialog("routine_feed")');const form=f.doc.querySelector('form'),input=f.doc.querySelector('[name=workflow]');
  input.value='{not-json';await f.submit();assert.equal(f.requests.length,0);assert.match(form.querySelector('.form-error').textContent,/Workflow JSON is invalid/);assert.equal(input.value,'{not-json');
  input.value='[]';await f.submit();assert.equal(f.requests.length,0);assert.match(form.querySelector('.form-error').textContent,/must be an object/);
  const mode=f.doc.querySelector('[name=executionMode]');mode.value='bounded';mode.dispatchEvent(new f.win.Event('change',{bubbles:true}));assert.equal(f.doc.querySelector('[data-routine-budget]').hidden,false);assert.equal(f.doc.querySelector('[name=runtimeMinutes]').disabled,false);
  input.value='';f.doc.querySelector('[name=runtimeMinutes]').value='121';await f.submit();assert.equal(f.requests.length,0);assert.match(form.querySelector('.form-error').textContent,/Time budget.*1 to 120/);
  f.doc.querySelector('[name=runtimeMinutes]').value='30';f.doc.querySelector('[name=modelTurns]').value='1.5';await f.submit();assert.equal(f.requests.length,0);assert.match(form.querySelector('.form-error').textContent,/Model turns.*whole number/);
  assert.equal(form.querySelector('button[type=submit]').disabled,false);
  mode.value='autonomous';mode.dispatchEvent(new f.win.Event('change',{bubbles:true}));await f.submit();assert.equal(f.requests.length,1);assert.deepEqual(f.requests[0].body.limits,{mode:'autonomous'});
});

test('routine history reports automatic recovery and never offers a Continue button',async t=>{
  const runs=[{runId:'run_partial',status:'recovering',startedAt:'2026-10-30T10:00:00Z',error:'Generation took too long. <img src=x>',recovery:{status:'retrying',attempt:2,nextAttemptAt:'2026-10-30T10:04:00Z',reason:'Retrying saved progress. <img src=x>'},resume:{checkpointId:'checkpoint_123'}},{runId:'run_remote',status:'failed',startedAt:'2026-10-29T10:00:00Z',recovery:{status:'blocked',reason:'Inspect the uncertain destination.'}},{runId:'run_done',status:'completed',startedAt:'2026-10-28T10:00:00Z'}];
  const f=ui(t,{runs});await f.run('routineHistory("routine_feed")');
  const rows=f.doc.querySelectorAll('.routine-runs li');assert.equal(rows[0].querySelector('.routine-run-status').textContent,'Auto-recovering');assert.equal(rows[1].querySelector('.routine-run-status').textContent,'Needs attention');
  assert.match(rows[0].textContent,/<img src=x>/);assert.match(rows[0].textContent,/Next attempt/);assert.equal(rows[0].querySelector('.routine-run-error'),null);assert.equal(f.doc.querySelector('img'),null);
  assert.equal(f.doc.querySelector('[data-action=resume-routine]'),null);assert.ok(!f.doc.querySelector('dialog').textContent.includes('Continue'));assert.equal(f.requests.length,1);assert.equal(f.requests[0].method,'GET');
});

test('an auto-recovering chat keeps exact Stop and disables sending while presenting recovery as progress',async t=>{
  const f=ui(t);f.win.history.replaceState(null,'','http://studio.local/#/bot/bot_atlas');f.doc.querySelector('#app').innerHTML='<div id="chat-thread"></div><form id="message-form" data-id="bot_atlas"><button class="send" type="submit">Send</button></form>';
  f.run(`activeBot='bot_atlas';chat={messages:[],run:{id:'run_recovering',remoteRunId:'remote_exact',status:'recovering',source:'routine',events:[],recovery:{status:'retrying',reason:'Recovering the next step. <img src=x>'}}};renderThread(botById('bot_atlas'));`);
  const notice=f.doc.querySelector('.run-status');assert.match(notice.textContent,/Auto-recovering/);assert.match(notice.textContent,/<img src=x>/);assert.equal(notice.classList.contains('run-error'),false);assert.equal(notice.querySelector('img'),null);
  const stop=f.doc.querySelector('[data-action=stop-run]');assert.deepEqual(JSON.parse(stop.dataset.run),{runId:'run_recovering',remoteRunId:'remote_exact'});assert.equal(f.doc.querySelector('#message-form .send').disabled,true);assert.equal(f.doc.querySelector('[data-action=resume-routine]'),null);
  assert.equal(f.run('botStatus(botById("bot_atlas")).text'),'Auto-recovering');
  await f.click(stop);assert.deepEqual(f.requests[0],{path:'/api/bots/bot_atlas/stop',method:'POST',body:{runId:'run_recovering',remoteRunId:'remote_exact'}});
});

test('a late history response cannot replace another dialog',async t=>{
  const f=ui(t);let release;
  f.win.waitForHistory=new Promise(resolve=>{release=resolve;});f.run('api=()=>waitForHistory');
  const pending=f.run('routineHistory("routine_feed")');f.run('openDialog("Another dialog","<p>Keep this view.</p>")');
  release({data:[]});await pending;
  assert.equal(f.doc.querySelector('dialog').getAttribute('aria-label'),'Another dialog');assert.match(f.doc.querySelector('dialog').textContent,/Keep this view/);
});

test('the routine editor example executes through the native workflow adapter',async t=>{
  const f=ui(t);f.run('routineDialog("routine_feed")');
  const example=validateRoutineWorkflow(JSON.parse(f.doc.querySelector('.routine-execution .skill-source').textContent)),calls=[];
  const prepared=await prepareRoutineWorkflow(example,{callTool:async(name,args)=>{calls.push({name,args});return {status:200,text:JSON.stringify([{url:'https://example.com/new-item',title:'New example item'}])};}});
  assert.deepEqual(calls,[{name:'http_fetch',args:{url:'https://example.com/feed.json'}}]);assert.equal(prepared.skip,false);assert.match(prepared.context,/New example item/);
});

test('blocked recovery reasons appear as plain text without offering Continue',async t=>{
  const reason='Inspect the uncertain destination. <img src=x onerror=bad()>',f=ui(t,{runs:[{runId:'run_uncertain',status:'failed',startedAt:'2026-10-30T10:00:00Z',error:reason,recovery:{status:'exhausted',reason}}]});
  await f.run('routineHistory("routine_feed")');assert.equal(f.doc.querySelector('.routine-run-status').textContent,'Needs attention');assert.equal(f.doc.querySelectorAll('.routine-run-error').length,1);assert.ok(f.doc.querySelector('.routine-run-error').textContent.includes(reason));
  assert.equal(f.doc.querySelector('img'),null);assert.equal(f.doc.querySelector('[data-action=resume-routine]'),null);
});

test('bot and delivery filters survive refresh, keep the correct latest run and use no per-card requests',async t=>{
  const f=ui(t,{routine:{lastRunStatus:'skipped',lastRunId:'run_old',lastRunAt:'2026-10-28T07:00:00Z',nextRunAt:'2026-10-29T08:00:00Z',notifyOnChange:true}});
  f.run(`data.routines.push(
    {...data.routines[0],id:'earlier',name:'Check first',lastRunId:'run_first',lastRunStatus:'failed',notifyOnChange:false,nextRunAt:'2026-10-29T05:30:00Z',lastError:'<img id="unsafe" onerror="bad()">'},
    {...data.routines[0],id:'paused',name:'Paused check',lastRunId:'run_paused',lastRunStatus:'completed',botId:'bot_scout',enabled:false,notifyOnChange:false}
  );data.runs.bot_atlas={id:'unrelated_chat',status:'running'};`);
  f.page();
  const names=()=>[...f.doc.querySelectorAll('.routine-card h3')].map(node=>node.textContent);
  assert.deepEqual(names(),['Check first','Feed digest','Paused check']);
  assert.match(f.doc.querySelector('.routine-last-error').textContent,/<img/);assert.equal(f.doc.querySelector('#unsafe'),null);
  assert.equal(f.doc.querySelectorAll('.routine-result.needs-attention').length,1);
  f.change('#routine-filter-bot','bot_atlas');f.change('#routine-filter-show','skipped');
  assert.equal(f.win.location.hash,'#/routines?bot=bot_atlas&show=skipped');
  assert.equal(f.doc.activeElement.id,'routine-filter-show');assert.deepEqual(names(),['Feed digest']);
  f.run('showPage()');assert.deepEqual(names(),['Feed digest']);
  assert.match(f.doc.querySelector('.routine-result').textContent,/Skipped/);
  assert.equal(f.doc.querySelector('.routine-mode').textContent,'Changes only');
  assert.equal(f.doc.querySelector('.routine-chat').dataset.nav,'/bot/bot_atlas');
  assert.equal(f.doc.querySelector('.routine-result.needs-attention'),null);
  f.change('#routine-filter-show','needs');assert.deepEqual(names(),['Check first']);
  f.change('#routine-filter-show','paused');assert.deepEqual(names(),[]);
  await f.click(f.doc.querySelector('[data-action=clear-routine-filters]'));
  assert.equal(f.win.location.hash,'#/routines');assert.equal(names().length,3);
  f.change('#routine-filter-show','changes');assert.deepEqual(names(),['Feed digest']);
  f.run("data.runs.bot_atlas={id:'run_old',status:'waiting_for_approval'};showPage()");
  assert.match(f.doc.querySelector('.routine-result.needs-attention').textContent,/Needs approval/);
  assert.equal(f.requests.length,0);
});

test('the chat menu opens the bot’s own checks, including a scoped blank draft',async t=>{
  const f=ui(t);f.run(`openMenu=(anchor,items)=>document.querySelector('#app').innerHTML=items;chatMenu(null,'bot_scout');`);
  const target=f.doc.querySelector('[data-nav^="/routines"]').dataset.nav;
  assert.equal(target,'/routines?bot=bot_scout');
  f.win.history.replaceState(null,'','#'+target);f.page();
  assert.equal(f.doc.querySelector('#routine-filter-bot').value,'bot_scout');
  await f.click(f.doc.querySelector('[data-action=create-routine]'));
  assert.equal(f.doc.querySelector('#routine-bot').value,'bot_scout');
  assert.equal(f.requests.length,0);
});

test('workflow previews follow the edited source without echoing URL credentials or query values',t=>{
  const f=ui(t);f.run('routineDialog(undefined,"bot_scout")');
  const field=f.doc.querySelector('#routine-workflow'),source=f.doc.querySelector('[data-routine-preparation]'),tools=f.doc.querySelector('#routine-tools');
  const set=value=>{field.value=value;field.dispatchEvent(new f.win.Event('input',{bubbles:true}));};
  set(JSON.stringify({version:1,steps:[{id:'feed',op:'fetch',url:'https://demo:private@example.com/feed?token=private'}]}));
  assert.match(tools.textContent,/needs Web/);assert.match(source.textContent,/example\.com\/feed/);assert.doesNotMatch(source.textContent,/private/);
  set(JSON.stringify({version:1,steps:[{op:'fetch',url:{toString:null}}]}));assert.equal(source.hidden,true);
  set('');assert.equal(source.hidden,true);assert.doesNotMatch(tools.textContent,/needs Web/);
});

test('a topic watch prepares editable instructions with the selected bot and quietly checks for changes',async t=>{
  const f=ui(t);f.win.history.replaceState(null,'','#/routines?bot=bot_atlas');f.page();
  await f.click(f.doc.querySelector('[data-template=topic]'));
  assert.equal(f.doc.querySelector('#routine-bot').value,'bot_atlas');
  assert.match(f.doc.querySelector('#routine-tools').textContent,/Web · Memory/);
  f.doc.querySelector('#routine-topic').value='  Launches </textarea><script>alert()</script>  ';
  await f.submit();
  assert.ok(f.doc.querySelector('#routine-form'));
  assert.equal(f.requests.length,0,'preparing a draft must not schedule a task or call a provider');
  assert.equal(f.doc.querySelector('script'),null);
  assert.equal(f.doc.querySelector('#routine-name').value,'Launches </textarea><script>alert()</script>');
  assert.match(f.doc.querySelector('#routine-prompt').value,/Launches <\/textarea>/);
  assert.equal(f.doc.querySelector('[name=notifyOnChange]').checked,true);
  assert.match(f.doc.querySelector('#routine-delivery-help').textContent,/bot decides/);
  f.doc.querySelector('#routine-prompt').value='Check announcements about rocket launches.';
  f.doc.querySelector('#routine-time').value='09:15';
  await f.submit();
  const [{path,method,body}]=f.requests;
  assert.equal(path,'/api/routines');assert.equal(method,'POST');
  assert.equal(body.botId,'bot_atlas');assert.equal(body.prompt,'Check announcements about rocket launches.');
  assert.deepEqual(body.schedule,{kind:'daily',time:'09:15'});assert.equal(body.notifyOnChange,true);
  assert.equal(body.workflow,null);assert.equal(body.enabled,true);
  assert.equal(Object.hasOwn(body,'requiresWeb'),false);assert.equal(Object.hasOwn(body,'tools'),false);
});

test('a bot lacking Web stays restricted and its draft starts paused',async t=>{
  const f=ui(t);f.page();await f.click(f.doc.querySelector('[data-template=topic]'));
  f.change('#routine-bot','bot_scout');assert.match(f.doc.querySelector('#routine-tools').textContent,/needs Web/);
  f.doc.querySelector('#routine-topic').value='   ';await f.submit();
  assert.match(f.doc.querySelector('.form-error').textContent,/Enter a topic/);
  f.doc.querySelector('#routine-topic').value='Flight notices';await f.submit();
  assert.equal(f.doc.querySelector('[name=enabled]').checked,false);
  assert.equal(f.requests.length,0);
  f.change('#routine-bot','bot_atlas');assert.doesNotMatch(f.doc.querySelector('#routine-tools').textContent,/needs Web/);
  assert.equal(f.doc.querySelector('[name=enabled]').checked,false,'changing the bot cannot silently enable an edited draft');
  await f.submit();assert.equal(f.requests[0].body.enabled,false);
  assert.deepEqual(f.win.fixture.bots[1].tools,['workspace']);
});

test('a feed draft builds a fixed public read and a real item cursor without fetching anything during setup',async t=>{
  const f=ui(t);f.page();await f.click(f.doc.querySelector('[data-template=feed]'));
  f.change('#routine-bot','bot_atlas');
  const url=f.doc.querySelector('#routine-url');
  for(const unsafe of ['http://example.com/data','https://user:password@example.com/data','https://example.com/data#private']){
    url.value=unsafe;await f.submit();assert.match(f.doc.querySelector('.form-error').textContent,/HTTPS URL/);
    assert.ok(f.doc.querySelector('#routine-template-form'));assert.equal(f.requests.length,0);
  }
  url.value='https://example.com/feed.json';f.doc.querySelector('#routine-array').value='entries.list';f.doc.querySelector('#routine-key').value='link';
  await f.submit();assert.equal(f.requests.length,0);
  assert.equal(f.doc.querySelector('#routine-bot').value,'bot_atlas');
  assert.match(f.doc.querySelector('[data-routine-preparation]').textContent,/example\.com\/feed\.json[\s\S]*no new items/);
  const control=f.doc.querySelector('[name=notifyOnChange]');
  assert.match(control.closest('label').textContent,/filter new items/);
  assert.match(f.doc.querySelector('#routine-delivery-help').textContent,/each batch/);
  await f.click(control);assert.match(f.doc.querySelector('#routine-delivery-help').textContent,/bot decides/);
  await f.click(control);
  await f.submit();const {body}=f.requests[0];assert.equal(f.requests.length,1);assert.equal(body.notifyOnChange,false);
  const spec=validateRoutineWorkflow(body.workflow),calls=[];
  const runFeed=(items,previousState)=>prepareRoutineWorkflow(spec,{previousState,callTool:async(name,args)=>{
    calls.push({name,args});return {status:200,text:JSON.stringify({entries:{list:items}})};
  }});
  const first=await runFeed([{link:'one',title:'First'}]);
  assert.equal(first.skip,false);assert.match(first.context,/First/);
  assert.deepEqual(calls,[{name:'http_fetch',args:{url:'https://example.com/feed.json'}}]);
  const unchanged=await runFeed([{link:'one',title:'Edited'}],first.state);
  assert.equal(unchanged.skip,true,'same ID is not a new feed item');
  const changed=await runFeed([{link:'one',title:'Edited'},{link:'two',title:'Next'}],first.state);
  assert.equal(changed.skip,false);assert.match(changed.context,/Next/);assert.doesNotMatch(changed.context,/Edited/);
  await assert.rejects(runFeed([{title:'Missing link'}],first.state),/missing/i);
});

test('the notification choice follows the actual workflow and preserves an explicit empty report',async t=>{
  const f=ui(t,{routine:{notifyOnChange:true,workflow:{...workflow,mode:'report',emptyReport:'No new events.'}}});
  f.run('routineDialog("routine_feed")');
  const input=f.doc.querySelector('[name=notifyOnChange]'),text=f.doc.querySelector('[name=workflow]');
  assert.equal(input.checked,true);assert.equal(input.disabled,false);
  assert.match(f.doc.querySelector('#routine-delivery-help').textContent,/empty report/);
  const change=value=>{text.value=JSON.stringify(value);text.dispatchEvent(new f.win.Event('input',{bubbles:true}));};
  change({version:1,mode:'report',steps:[workflow.steps[0]]});
  assert.equal(input.disabled,true);assert.equal(input.closest('label').hidden,true);
  change({...workflow,mode:'report'});assert.equal(input.disabled,true);
  assert.match(f.doc.querySelector('[data-routine-preparation]').textContent,/skips the model/);
  change(f.saved.workflow);assert.equal(input.disabled,false);assert.equal(input.checked,true);
  await f.click(input);await f.submit();
  assert.equal(f.requests[0].body.notifyOnChange,false);assert.deepEqual(f.requests[0].body.workflow,f.saved.workflow);
  f.run('routineDialog(undefined,"bot_atlas")');
  assert.equal(f.doc.querySelector('[name=notifyOnChange]').checked,false);
});

test('history distinguishes a quiet result, a no-model check and a real failure with usage',async t=>{
  const startedAt='2026-10-29T10:00:00Z';
  const f=ui(t,{runs:[
    {startedAt,status:'skipped',error:'Stale',resumeUnavailable:'Stale recovery',metering:{modelCalls:0,totalTokens:0},durationMs:1200},
    {startedAt,status:'skipped',metering:{modelCalls:2,totalTokens:2400,durationMs:1200000,model:'fixture <img src=x>'}},
    {startedAt,status:'failed',error:'The feed failed. <img src=x>'},
    {startedAt,status:'no reply'},
  ]});
  await f.run('routineHistory("routine_feed")');
  const rows=f.doc.querySelectorAll('.routine-runs li');
  assert.deepEqual([...rows].map(row=>row.querySelector('.routine-run-status').textContent),['Skipped','Skipped','Failed','No reply']);
  assert.match(rows[0].textContent,/0 model calls · 1 s/);assert.match(rows[0].textContent,/Nothing new. No message sent./);
  assert.match(rows[1].textContent,/2\.4K tokens/);assert.match(rows[1].textContent,/20 min/);
  for(const row of [rows[0],rows[1]])assert.equal(row.querySelector('.routine-run-error,.fail'),null);
  assert.match(rows[2].querySelector('.routine-run-error').textContent,/The feed failed/);
  assert.ok(rows[3].querySelector('.fail'));assert.equal(f.doc.querySelector('img'),null);
  assert.equal(f.requests.length,1);assert.equal(f.requests[0].method,'GET');
});

test('a failed history request replaces the spinner with an inert, retryable error',async t=>{
  const f=ui(t);f.win.apiState.error='Temporary issue <img src=x>';
  await f.run('routineHistory("routine_feed")');
  assert.equal(f.doc.querySelector('.rich-loading,img'),null);assert.match(f.doc.querySelector('.form-error').textContent,/Temporary issue/);
  delete f.win.apiState.error;await f.click(f.doc.querySelector('dialog [data-action=routine-history]'));
  assert.match(f.doc.querySelector('dialog').textContent,/No runs yet/);
  assert.deepEqual(f.requests.map(item=>item.method),['GET','GET']);
});

test('a skipped check leaves chat quiet and reusable even with earlier activity or stale recovery fields',t=>{
  const f=ui(t);f.win.history.replaceState(null,'','#/bot/bot_atlas');
  f.doc.querySelector('#app').innerHTML='<div id="chat-thread"></div><form id="message-form" data-id="bot_atlas"><button class="send" disabled>Send</button></form>';
  f.run(`activeBot='bot_atlas';data.connections=[{id:'p',status:'connected',defaultModel:'test'}];data.bots[0].connectionId='p';
    chat={messages:[{id:'existing',role:'assistant',content:'Earlier reply'}],run:{id:'quiet',status:'skipped',source:'routine',partialOutput:'Draft only',events:[{type:'run.started'},{type:'tool.completed',tool:'http_fetch'}],recovery:{status:'retrying'}}};
    renderThread(botById('bot_atlas'));`);
  assert.equal(f.doc.querySelector('#chat-thread .run-status,.task-details,.run-activity,.partial-message,.thinking-block,[data-action=stop-run]'),null);
  assert.equal(f.doc.querySelectorAll('.chat-message').length,1);assert.match(f.doc.querySelector('#chat-thread').textContent,/Earlier reply/);
  assert.equal(f.doc.querySelector('.send').disabled,false);
  assert.equal(f.run('botAttention(botById("bot_atlas"))'),'');assert.equal(f.run('liveLoopWanted()'),false);
});

function scheduleChecks(f){
  const checks=[];
  Object.defineProperty(f.doc,'hidden',{value:false,configurable:true});
  f.win.setTimeout=(fn,ms)=>{checks.push({fn,ms});return checks.length;};
  return checks;
}

test('Run now follows only the admitted run with three bounded reads and no repeated dispatch',async t=>{
  const f=ui(t,{routine:{lastRunId:'new',lastRunStatus:'running'},runs:[{runId:'new',status:'running'}]});
  const checks=scheduleChecks(f);
  f.page();
  assert.ok(f.doc.querySelector('[data-action=run-routine]').disabled);
  f.run("followRoutine('routine_feed','different')");
  assert.equal(checks.length,0);
  f.run("followRoutine('routine_feed','new')");
  for(const ms of [600,1500,3500]){
    const check=checks.shift();
    assert.equal(check.ms,ms);
    await check.fn();
  }
  assert.equal(checks.length,0);assert.equal(f.requests.length,3);
  assert.ok(f.requests.every(r=>r.path==='/api/routines/routine_feed/runs'&&r.method==='GET'));
  f.run("followRoutine('routine_feed','new')");
  f.run("data.routines[0].lastRunId='another'");await checks.shift().fn();
  assert.equal(f.requests.length,3);
});

test('open routine history replaces only the running row and keeps other rows intact',async t=>{
  const runs=[{runId:'new',status:'running',startedAt:'2026-10-30T10:00:00Z'},{runId:'past',status:'completed',startedAt:'2026-10-29T10:00:00Z'}];
  const f=ui(t,{runs}),checks=scheduleChecks(f);
  await f.run('routineHistory("routine_feed")');
  const dialog=f.doc.querySelector('dialog'),previous=dialog.querySelector('.routine-runs > li:last-child');
  assert.match(dialog.textContent,/Running/);
  runs[0]={...runs[0],status:'skipped',metering:{modelCalls:0}};
  const check=checks.find(x=>x.ms===600);assert.ok(check);
  await check.fn();
  assert.equal(f.doc.querySelector('dialog'),dialog);
  assert.equal(dialog.querySelector('.routine-runs > li:last-child'),previous);
  assert.match(dialog.textContent,/Skipped/);assert.match(dialog.textContent,/0 model calls/);
  assert.equal(f.requests.length,2);
  assert.ok(f.requests.every(row=>row.method==='GET'));
});

test('a late status read cannot replace another sheet or a new workspace session',async t=>{
  const f=ui(t,{runs:[{runId:'new',status:'running',startedAt:'2026-10-30T10:00:00Z'}]}),checks=scheduleChecks(f);
  await f.run('routineHistory("routine_feed")');
  let done;
  f.win.waitForUpdate=new Promise(resolve=>{done=resolve;});
  f.run('api=()=>waitForUpdate;refresh=async()=>{throw new Error("should not refresh");}');
  const pending=checks.find(x=>x.ms===600).fn();
  f.run('openDialog("Another view","<p>Keep this view.</p>");sendSessionGeneration++');
  done({data:[{runId:'new',status:'completed',preview:'Not visible'}]});await pending;
  assert.match(f.doc.querySelector('dialog').textContent,/Keep this view/);
  assert.doesNotMatch(f.doc.body.textContent,/Not visible/);
  assert.equal(checks.filter(x=>x.ms===1500).length,0);
});

test('a short manual run updates its card before normal polling, with exactly one POST',async t=>{
  const f=ui(t,{runs:[{runId:'new',status:'skipped'}]}),checks=scheduleChecks(f);
  f.page();
  f.run(`
    api=async(path,options)=>{const response=await captureRequest(path,options);return path.endsWith('/run')?{run:{id:'new'}}:response;};
    refresh=async()=>{Object.assign(data.routines[0],{lastRunId:'new',lastRunStatus:requests.length===1?'running':'skipped'});showPage();return true;};
  `);
  await f.click(f.doc.querySelector('[data-action=run-routine]'));
  assert.ok(f.doc.querySelector('[data-action=run-routine]').disabled);
  await checks.find(x=>x.ms===600).fn();
  assert.match(f.doc.querySelector('.routine-result').textContent,/Skipped/);
  assert.equal(f.doc.querySelector('[data-action=run-routine]').disabled,false);
  assert.deepEqual(f.requests.map(r=>r.method),['POST','GET']);
  assert.equal(f.doc.querySelector('.routine-result').getAttribute('role'),'status');
  assert.ok(!f.toasts.some(item=>item.message==='Routine started.'));
});

test('a recurring improvement draft explains the actual capabilities, starts paused and saves exact limits',async t=>{
  const f=ui(t);
  f.run(`data.bots[0].tools.push('engine_workshop');
    routineDialog(undefined,'bot_atlas',{name:'Review issues',prompt:'Find a minimal fix.',schedule:{kind:'weekly',days:['mon'],time:'09:00'},enabled:false,
      limits:{mode:'bounded',runtimeMinutes:12,modelTurns:12,toolCalls:30},
      workflow:{version:1,mode:'agent',steps:[{op:'improvements',id:'signals'},{op:'select',id:'finding',from:'signals',path:'findings',key:'reviewKey',limit:1}],skipIfEmpty:'finding'}})`);
  assert.equal(f.doc.querySelector('[name=enabled]').checked,false);
  assert.equal(f.doc.querySelector('[name=notifyOnChange]').disabled,true);
  assert.match(f.doc.querySelector('#routine-tools').textContent,/Engine workshop enabled/);
  assert.doesNotMatch(f.doc.querySelector('#routine-tools').textContent,/Web|Memory/);
  assert.match(f.doc.querySelector('[data-routine-preparation]').textContent,/skipped without a message/);
  f.change('#routine-bot','bot_scout');assert.match(f.doc.querySelector('#routine-tools').textContent,/Choose a bot/);
  f.change('#routine-bot','bot_atlas');await f.submit();
  const {body}=f.requests[0];assert.equal(body.enabled,false);assert.equal(body.notifyOnChange,false);
  assert.deepEqual(body.schedule,{kind:'weekly',days:['mon'],time:'09:00'});
  assert.deepEqual(body.limits,{mode:'bounded',runtimeMinutes:12,modelTurns:12,toolCalls:30});
  assert.equal(validateRoutineWorkflow(body.workflow).steps[0].op,'improvements');
});
