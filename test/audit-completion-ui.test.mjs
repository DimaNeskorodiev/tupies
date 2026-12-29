import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { validateRoutine } from '../lib/routines.mjs';
import { Integrations } from '../lib/integrations.mjs';

const appSource=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/\nstart\(\);\s*$/,'\n');
const profileSource=await readFile(new URL('../public/bot-profile.js',import.meta.url),'utf8');
const tick=async()=>{for(let i=0;i<4;i++)await new Promise(resolve=>setImmediate(resolve));};
const plain=value=>JSON.parse(JSON.stringify(value));
const catalog=new Integrations({state:{integrations:[]}}).catalog();
function ui(t,{catalogRequest}={}) {
  const dom=new JSDOM('<div id="dialog-root"></div><div id="toasts"></div>',{url:'http://studio.local/#/bots',runScripts:'outside-only'}),win=dom.window,doc=win.document;
  win.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});win.setInterval=()=>1;
  win.HTMLDialogElement.prototype.showModal=function(){this.open=true;};win.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new win.Event('close'));};
  const context=dom.getInternalVMContext();vm.runInContext(appSource,context);
  win.fixtureData={bots:[{id:'bot_atlas',name:'Atlas',title:'Assistant',skills:[],tools:['workspace','web','integrations'],integrationIds:[],collaborators:[],enabled:true}],connections:[],integrations:[{...catalog.find(item=>item.id==='searxng'),id:'search_fixture',name:'Private search',baseUrl:'https://search.example.com'}],skills:[],runs:{},routines:[],rooms:[],settings:{}};
  const calls=[],toasts=[];win.fixtureApi=async(route,options={})=>{
    calls.push(plain({route,...options}));
    if(route==='/api/integrations/catalog')return catalogRequest?catalogRequest():{integrations:catalog};
    if(options.method==='PATCH'){Object.assign(win.fixtureData.bots[0],options.body);return win.fixtureData.bots[0];}
    throw new Error(`Unexpected request ${route}`);
  };
  win.fixtureToast=(text,error)=>toasts.push({text,error});
  vm.runInContext('data={...initialState,...fixtureData};auth={authenticated:true,csrf:"fixture"};api=fixtureApi;refresh=async()=>{};renderApp=()=>{};toast=fixtureToast;',context);
  const run=code=>vm.runInContext(code,context),submit=async()=>{doc.querySelector('#bot-form').dispatchEvent(new win.Event('submit',{bubbles:true,cancelable:true}));await tick();};
  t.after(()=>win.close());return {win,doc,calls,toasts,run,submit};
}

test('search fallback is optional, saves with an owner assignment, reloads and clears when unassigned',async t=>{
  const h=ui(t);h.run("botDialog('bot_atlas')");let select=h.doc.querySelector('[name="searchFallbackIntegrationId"]');assert.equal(select.value,'');
  assert.match(select.closest('.field').textContent,/exact approval/);select.value='search_fixture';await h.submit();
  const save=h.calls.find(item=>item.method==='PATCH');assert.equal(save.body.searchFallbackIntegrationId,'search_fixture');assert.ok(save.body.integrationIds.includes('search_fixture'));
  h.run("botDialog('bot_atlas')");select=h.doc.querySelector('[name="searchFallbackIntegrationId"]');assert.equal(select.value,'search_fixture');
  const assigned=h.doc.querySelector('[name="integrationId"][value="search_fixture"]');assert.equal(assigned.checked,true);assigned.checked=false;assigned.dispatchEvent(new h.win.Event('change',{bubbles:true}));await tick();assert.equal(select.value,'');
  await h.submit();const last=h.calls.filter(item=>item.method==='PATCH').at(-1);assert.equal(last.body.searchFallbackIntegrationId,'');assert.ok(!last.body.integrationIds.includes('search_fixture'));
  h.run("botDialog('bot_atlas')");assert.equal(h.doc.querySelector('[name="searchFallbackIntegrationId"]').value,'');
});

test('search presets fill exact backend catalog definitions without inventing an endpoint or token',async t=>{
  const h=ui(t);h.run("integrationDialog(undefined,'rest')");const select=h.doc.querySelector('#integration-preset');select.value='searxng';
  await h.run("applyIntegrationPreset(document.querySelector('#integration-preset'))");
  assert.equal(h.doc.querySelector('#integration-type').value,'rest');assert.equal(h.doc.querySelector('#integration-name').value,'SearXNG (your instance)');assert.equal(h.doc.querySelector('#integration-url').value,'');assert.equal(h.doc.querySelector('#integration-auth').value,'none');assert.equal(h.doc.querySelector('#integration-key-field').hidden,true);
  const actions=JSON.parse(h.doc.querySelector('#integration-tools').value);assert.deepEqual(actions,plain(catalog.find(item=>item.id==='searxng').tools));assert.equal(actions[0].path,'/search');assert.ok(h.doc.querySelector('#integration-tools').required);
  h.doc.querySelector('#integration-key').value='a-token-typed-for-another-service';select.value='tavily';await h.run("applyIntegrationPreset(document.querySelector('#integration-preset'))");assert.equal(h.doc.querySelector('#integration-url').value,'https://api.tavily.com');assert.equal(h.doc.querySelector('#integration-auth').value,'bearer');assert.equal(h.doc.querySelector('#integration-key-field').hidden,false);assert.equal(h.doc.querySelector('#integration-key').value,'');
});

test('a stale catalog response cannot fill a newer preset choice or a replacement dialog',async t=>{
  let release;const pending=new Promise(resolve=>{release=resolve;});const h=ui(t,{catalogRequest:()=>pending});
  h.run("integrationDialog(undefined,'rest')");const select=h.doc.querySelector('#integration-preset');select.value='searxng';const applying=h.run("applyIntegrationPreset(document.querySelector('#integration-preset'))");
  select.value='custom';h.doc.querySelector('#integration-name').value='Owner typed service';release({integrations:catalog});await applying;
  assert.equal(h.doc.querySelector('#integration-name').value,'Owner typed service');
  let finish;h.win.fixtureApi=async()=>new Promise(resolve=>{finish=resolve;});h.run('api=fixtureApi');select.value='tavily';const old=h.run("applyIntegrationPreset(document.querySelector('#integration-preset'))");h.run("botDialog('bot_atlas')");finish({integrations:catalog});await old;
  assert.ok(h.doc.querySelector('#bot-form'));assert.equal(h.doc.querySelector('#integration-form'),null);assert.equal(h.toasts.length,0);
});

function profile(t,{runs=[],memory=[],workshop,tools=['memory'],routines=[]}={}) {
  const dom=new JSDOM('<main id="main"></main>',{url:'http://studio.local/#/bots/bot_atlas',runScripts:'outside-only'}),win=dom.window,doc=win.document;
  vm.runInContext(profileSource,dom.getInternalVMContext());
  const drafts=[],dialogs=[],errors=[],writes=[];
  const data={bots:[{id:'bot_atlas',name:'Atlas',title:'Assistant',tools,skills:[],collaborators:[],enabled:true}],connections:[],skills:[],routines,rooms:[],integrations:[],runs:{},activity:[]};
  const ctx={data,botById:id=>data.bots.find(bot=>bot.id===id),botStatus:()=>({text:'Ready',className:'ready'}),statusPill:()=>'<span>Ready</span>',icon:()=>'<svg></svg>',avatar:()=>'<span></span>',relative:()=>'just now',errorText:error=>error.message,
    openBotDraft:(...args)=>drafts.push(args),routineDialog:(...args)=>dialogs.push(args),toast:error=>errors.push(error),
    api:async (route,options)=>options?.method&&options.method!=='GET'?writes.push(route):route.endsWith('/workshop')?workshop:route.endsWith('/runs')?{data:runs}:route.endsWith('/brain')?{notes:[],total:0,tags:[]}:route.includes('/files')?{files:[]}:route.endsWith('/proposals')?{proposals:[]}:{entries:memory}};
  const show=async(tab='overview')=>{win.location.hash=`#/bots/bot_atlas${tab==='overview'?'':`/${tab}`}`;doc.querySelector('#main').innerHTML=win.StudioBotProfile.render(ctx,'bot_atlas');win.StudioBotProfile.mount(ctx,'bot_atlas',doc);await tick();};
  t.after(()=>win.close());return {win,doc,show,drafts,dialogs,errors,writes,data};
}

test('task context and recall diagnostics disclose actual limits without claiming complete understanding',async t=>{
  const h=profile(t,{runs:[{id:'diagnostic_run',status:'completed',task:'Prepare a report.',diagnostics:{context:{tokens:1234,effective:16000},memory:{selected:2,total:5,omitted:3,refreshes:3,omittedPins:['budget'],truncated:['details']},compaction:{coverage:{complete:false,summaryCalls:3,mergeFailed:true}}}}]});
  await h.show();const details=h.doc.querySelector('[data-task-evidence]');assert.equal(details.open,false);
  assert.match(details.textContent,/Context and memory coverage/);assert.match(details.textContent,/1234 estimated context tokens/);assert.match(details.textContent,/2 of 5 facts selected; 3 omitted/);assert.match(details.textContent,/3 recall passes/);assert.match(details.textContent,/1 pinned facts did not fit/);assert.match(details.textContent,/1 fact excerpts were shortened/);assert.match(details.textContent,/partial; read original sources/);assert.match(details.textContent,/Summary merge failed/);assert.doesNotMatch(details.textContent,/complete within the selected sources/);
});

test('memory provenance is a collapsed escaped origin disclosure, and legacy facts stay unknown',async t=>{
  const h=profile(t,{memory:[{id:'fact_new',key:'Writing',value:'Use clear prose.',updatedAt:'2026-10-28T12:00:00Z',provenance:{kind:'owner-chat',observedAt:'2026-10-28T12:00:00Z',messageIds:['message_owner','<img src=x onerror=alert(1)>']},supersedes:{revision:'earlier'}},{id:'fact_legacy',key:'Legacy',value:'Existing fact.',updatedAt:'2026-10-27T12:00:00Z'}]});
  await h.show('memory');const details=[...h.doc.querySelectorAll('.bp-fact details')];assert.equal(details.length,2);assert.ok(details.every(item=>!item.open));
  const text=details.map(item=>item.textContent).join('\n');assert.match(text,/Source and changes/);assert.match(text,/Saved from your conversation/);assert.match(text,/Replaces an earlier revision/);assert.match(text,/message_owner/);assert.match(text,/Source not recorded/);assert.match(text,/does not grant permission/);assert.equal(h.doc.querySelectorAll('img,script').length,0);
});

test('last context details show measured categories, history selection and recoverable reads without a billing claim',async t=>{
  const h=profile(t,{runs:[{id:'measured',status:'completed',task:'Review sources.',diagnostics:{context:{tokens:800,parts:{conversation:100,results:450,system:200,reference:50,extra:'<img src=x>'},history:{selected:7,available:72,partial:2},reads:{excerpted:9},setup:{tools:6,actions:3}},memory:{selected:2,total:2,historyCount:1,noteCount:3,autoRefreshes:2}}}]});
  await h.show();const details=h.doc.querySelector('[data-task-evidence]');
  assert.equal(details.open,false);assert.equal(details.querySelector('img'),null);
  assert.match(details.textContent,/Tool results 450 · Instructions 200/);
  assert.match(details.textContent,/7 of 72 text messages \(2 shortened\)/);
  assert.match(details.textContent,/9 older reads shown as excerpts/);
  assert.match(details.textContent,/Repeat check started with 6 tool definitions and 3 service schemas/);
  assert.match(details.textContent,/3 notes and 1 earlier message/);
  assert.doesNotMatch(details.textContent,/charge|billed|saved tokens/);
});

test('Workshop uses measured trends, escapes findings and opens an unsent draft or a paused bounded schedule',async t=>{
  const before={version:'0.5.0-engine.beta.4',runs:5,failed:1,skipped:0,medianModelMs:45000,medianInput:250000,medianPages:9};
  const after={...before,version:'<img src=x>',medianInput:43500,medianPages:null,medianModelMs:null,failed:0};
  const workshop={review:{reviewed:10,findings:[
    {key:'paging',affected:3,measured:5,detail:'<img src=x onerror=alert(1)>',recurringHere:true},
    {key:'unexpected entry',affected:99},
  ],comparison:{source:'routine',before,after}},items:[{title:'Checked',digest:'abc',kind:'engine',
    checks:{syntax:1,tests:2,comparison:{issue:'paging',corrected:1,preserved:1,productChecks:2}}}]};
  const h=profile(t,{workshop,tools:['engine_workshop']});
  await h.show('workshop');const panel=h.doc.querySelector('.bp-review');
  assert.match(panel.textContent,/3 of 5 measured runs/);assert.match(panel.textContent,/43,500/);
  assert.match(panel.textContent,/Same routine/);assert.match(panel.textContent,/45s/);assert.match(panel.textContent,/—/);
  assert.doesNotMatch(panel.textContent,/unexpected entry/);assert.equal(panel.querySelectorAll('img,script').length,0);
  assert.match(h.doc.querySelector('.bp-review-checks').textContent,/1 corrected · 1 preserved · 2 built-in/);
  const draft=panel.querySelector('[data-profile-action="draft-investigation"]');draft.click();await tick();
  assert.equal(h.drafts.length,1);const [bot,text]=h.drafts[0];assert.equal(bot,'bot_atlas');
  assert.match(text,/runs_inspect/);assert.match(text,/experiment "paging"/);assert.doesNotMatch(text,/img|onerror/);
  panel.querySelector('[data-profile-action="draft-review-routine"]').click();await tick();
  assert.equal(h.dialogs.length,1);const [id,botId,config]=h.dialogs[0];assert.equal(id,undefined);
  const validated=validateRoutine({...plain(config),botId});
  assert.equal(validated.workflow.steps[0].op,'improvements');assert.equal(validated.enabled,false);
  assert.deepEqual(validated.schedule,{kind:'weekly',days:['mon'],time:'09:00'});
  assert.deepEqual(validated.limits,{mode:'bounded',runtimeMinutes:12,toolCalls:30,modelTurns:12});
  assert.deepEqual(h.writes,[]);assert.deepEqual(h.errors,[]);
  h.data.bots[0].tools=[];draft.click();await tick();assert.equal(h.drafts.length,1);
  assert.match(h.errors[0],/access/);
});

test('Workshop does not expose a run shortcut without access or duplicate an existing review',async t=>{
  const workshop={review:{reviewed:0,findings:[]}};
  const h=profile(t,{workshop});await h.show('workshop');
  const panel=h.doc.querySelector('.bp-review');assert.equal(panel.querySelector('[data-profile-action="draft-review-routine"]'),null);
  assert.ok(panel.querySelector('[data-profile-action="review-tools"]'));assert.match(panel.textContent,/Check back/);
  const routine={id:'review1',botId:'bot_atlas',enabled:false,workflow:{steps:[{op:'improvements'}]}};
  const second=profile(t,{workshop,routines:[routine],tools:['engine_workshop']});await second.show('workshop');
  const button=second.doc.querySelector('[data-profile-action="draft-review-routine"]');assert.equal(button.textContent,'Edit review');
  button.click();await tick();
  assert.deepEqual(second.dialogs,[['review1','bot_atlas',undefined]]);assert.deepEqual(second.writes,[]);
});
