import { missionApi } from './mission-api.mjs';
import { improvementReport } from './improvement-report.mjs';
import { listWorkshopTools, inspectWorkshopTool, listImprovements, readImprovement, exportImprovement } from './workshop.mjs';
import { desktopApi } from './desktop-api.mjs';
import { codingApi } from './coding-api.mjs';
import {studyKnowledgeApi} from './study-api.mjs';
import path from 'node:path';
import { ensure, string, now, id, upgradeReasoningPreference, botReasoningPreference } from './store.mjs';
import { isActive } from './runtime.mjs';
import { listWorkspace, readWorkspace, writeWorkspace, readWorkspaceBytes, documentFileMetadata, workspaceMime, workspaceFilename, MAX_DOCUMENT_BYTES, MAX_ATTACHMENTS, rememberFact, undoFact, getWorkspaceRoot, safePath } from './agent-tools.mjs';
import { brainOverview, brainNote } from './brain.mjs';
import { inspectWorkspaceLayout, ensureWorkspaceLayout } from './workspace-layout.mjs';
import { listScripts, inspectScript, registerScript } from './scripts.mjs';
import { ownerListScripts, ownerInspectScript, ownerScriptAction } from './saved-scripts.mjs';
import { imagesForModel, safeImages, safeReasoning, reasoningForModel, effectiveReasoningEffort, connectionProblem } from './providers.mjs';
import { validateFallback } from './model-resilience.mjs';
import { contextLimits, estimateTokens, safeContextWindow } from './context-budget.mjs';
import { safePricing } from './run-usage.mjs';
import { usageReport, USAGE_DAYS } from './usage-report.mjs';
import { proposeBot, validateProposalRequest } from './bot-proposal.mjs';
import { executionStatus } from './exec/index.mjs';
import { findSession } from './sessions.mjs';
import { chiefSettings, setChief, ensureDailyBrief } from './chief-of-staff.mjs';
import { activeChatSession } from './chat-sessions.mjs';
import { decideProposal, listProposals } from './learning.mjs';
import { searchConversations } from './conversation-search.mjs';
import { integrationOAuthApi } from './integration-oauth.mjs';
import { integrationReady } from './integration-readiness.mjs';
import { updateApi } from './update-status.mjs';
import { detectLocalRuntimes } from './local-runtimes.mjs';
import { isLocalConnection, LOCAL_TYPES, firstChatModel } from './local-models.mjs';
import { connectionHostView } from './inference-relay.mjs';

/** `local` and `host:{nodeId,name,online,here}|null` describe which engine runs a local model (lib/inference-relay.mjs). */
const connectionPublic=({secret,oauthSecret,...connection},sync)=>({...connection,hasKey:!!secret,hasOAuth:!!oauthSecret,...connectionHostView(connection,sync)});
/**
 * Records a connection test in the shared record. Only the engine that dials the provider calls this: for a local model
 * hosted by another engine, that engine records its own (relayed) test, so a non-host never marks a working Mac broken.
 */
export async function recordConnectionTest(store,connectionId,{result,error}={}) {
  await store.mutate(state=>{
    const current=state.connections.find(c=>c.id===connectionId);
    if(error){if(current)Object.assign(current,{status:'error',error:store.redact(error.message),testedAt:now()});return;}
    ensure(current,409,'Provider was removed.');
    const listed=store.redactValue(result?.models || []);
    // A new Ollama or MLX connection without a chosen model gets the first chat model its runtime lists.
    if(!current.defaultModel && !current.model){const model=firstChatModel(current,listed);if(model)current.defaultModel=model;}
    Object.assign(current,{status:'connected',testedAt:now(),models:cachedModels(listed,state,current)});delete current.error;store.audit('provider.tested',`${current.name} connected`);
  });
}
const integrationPublic=(store,integration)=>store.integrationPublic(integration);
/** Keep metadata for every configured bot ahead of unrelated catalog entries. */
function cachedModels(models,state,connection) {
  const used=new Set([connection.defaultModel || connection.model,...state.bots.filter(bot=>bot.connectionId===connection.id).map(bot=>bot.model)].filter(Boolean));
  return [...models.filter(model=>used.has(model.id)),...models.filter(model=>!used.has(model.id))].slice(0,200);
}
function inferenceState(bot,connection,models,runs={},state={}) {
  // How full the Bot Chat is now (an estimate) and when it was last summarized, for the context note in Chat options.
  const sessionId=activeChatSession(state,bot.id),session=findSession(state,sessionId),conversation={sessionId,tokens:estimateTokens(state.conversations?.[sessionId] || []),...(session?.compactedAt?{compactedAt:session.compactedAt,compactions:session.compactions || 1}:{})};
  const effectiveModel=bot.model || connection.defaultModel || connection.model || '',selected=models.find(item=>item.id===effectiveModel),run=runs[bot.id];
  // Each model says whether attached images would be shown to it, so Chat options can tell before the owner switches.
  const described=models.map(item=>({...item,imageInput:imagesForModel({...connection,models},item.id)}));
  const reasoning=reasoningForModel({...connection,models},effectiveModel),preference=botReasoningPreference(bot);
  return {botId:bot.id,connectionId:connection.id,provider:{id:connection.id,type:connection.type,name:connection.name},model:bot.model || '',reasoningEffort:preference,effectiveReasoningEffort:effectiveReasoningEffort(preference,reasoning),effectiveModel,defaultModel:connection.defaultModel || connection.model || '',models:described,reasoning,context:contextLimits({...connection,models},effectiveModel,bot),conversation,appliesTo:'next-run',activeRun:isActive(run)?{id:run.id,status:run.status,model:run.model || '',reasoningEffort:run.reasoningEffort || ''}:null};
}

export async function oauthCallback(req,res,url,providers,{standalone=false,beforeWrite}={}){
  let successful=false;
  try{await providers.loginCallback(Object.fromEntries(url.searchParams),{beforeWrite});successful=true;}catch{}
  res.writeHead(successful?200:400,{'Content-Type':'text/html; charset=utf-8'});
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sign-in · Tupies</title>${standalone?'':'<link rel="stylesheet" href="/guide.css">'}<main><h1>${successful?'ChatGPT is connected.':'Sign-in could not be completed.'}</h1><p>${successful?'Return to Tupies to use your connected account. You can close this tab.':'Return to Tupies and start a fresh sign-in. Expired or mismatched requests are refused.'}</p>${standalone?'':'<a href="/">Return to your workspace</a>'}</main></html>`);
}

export async function nativeApi(req,res,url,context){
  const {store,providers,speech,integrations,channels,runtime,rooms,body,json,signInCallback,sync}=context;
  if(await missionApi(req,res,url,context))return true;
  if(await codingApi(req,res,url,context))return true;
  if(await desktopApi(req,res,url,context))return true;
  if(await studyKnowledgeApi(req,res,url,context))return true;
  if(await updateApi(req,res,url,context))return true;
  const route=url.pathname,method=req.method;
  const reply=(data,status)=>{json(res,data,status);return true;};
  /** Tests a just-created local connection. The connection stays even if the test fails; `test` says what happened. */
  const testNewLocalConnection=async connection=>{
    const latest=()=>store.state.connections.find(c=>c.id===connection.id) || connection;
    if(!sync?.inference?.hostedElsewhere(connection)){
      try{const result=store.redactValue(await providers.test(connection));await recordConnectionTest(store,connection.id,{result});return {...connectionPublic(latest(),sync),test:{connected:true,models:Array.isArray(result.models)?result.models.length:0}};}
      catch(error){await recordConnectionTest(store,connection.id,{error}).catch(()=>{});return {...connectionPublic(latest(),sync),test:{connected:false,error:store.redact(String(error?.message || 'The connection test failed.')).slice(0,500)}};}
    }
    let result;
    try{result=store.redactValue(await providers.test(connection));}
    catch(error){return {...connectionPublic(latest(),sync),test:{connected:false,relayed:true,error:store.redact(String(error?.message || 'The connection test failed.')).slice(0,500)}};}
    // The host writes the result (models, status, default model) to its record; wait briefly for it to arrive here.
    const picked=connection.defaultModel || firstChatModel(connection,result.models);
    const until=Date.now()+5000;
    while(Date.now()<until && latest().status!=='connected')await new Promise(resolve=>setTimeout(resolve,50));
    const current=latest();
    return {...connectionPublic(current,sync),defaultModel:current.defaultModel || picked,test:{connected:true,relayed:true,models:Array.isArray(result.models)?result.models.length:0}};
  };
  const connectionIdle=connectionId=>ensure(!Object.values(store.state.runs).some(run=>isActive(run)&&run.connectionId===connectionId),409,'Wait for tasks using this provider to finish.');

  const studyRoute=route.match(/^\/api\/bots\/([a-zA-Z0-9_-]+)\/studies(?:\/(study_[a-f0-9]{18}))?$/);
  if(studyRoute){const [,botId,jobId]=studyRoute;ensure(store.state.bots.some(bot=>bot.id===botId),404,'Bot not found.');
    if(method==='GET')return reply(store.redactValue(jobId?runtime.studies.view(await runtime.studies.read(botId,jobId)):await runtime.studies.list(botId)));
    if(method==='POST'&&!jobId){const input=await body(req,64_000_000);return reply(await runtime.studies.start(botId,input),202);}
    ensure(false,405,'Use GET to inspect learning or POST to start learning.');
  }

  if(route==='/api/onboarding' && method==='PATCH') {
    const input=await body(req);
    ensure(input && typeof input==='object' && !Array.isArray(input) && Object.keys(input).length===1 && typeof input.dismissed==='boolean',400,'Send only a dismissed preference.');
    const onboarding=await store.mutate(state=>state.onboarding={version:1,dismissed:input.dismissed});
    return reply({onboarding});
  }

  if(route==='/api/conversations/search'&&method==='GET')return reply(searchConversations(store.state,Object.fromEntries(url.searchParams),{redact:value=>store.redact(value)}));

  if(route==='/api/speech/catalog'&&method==='GET'){
    const controller=new AbortController(),abort=()=>{if(!res.writableEnded)controller.abort(new Error('Speech request closed.'));};res.once('close',abort);
    try{return reply(await speech.catalog(url.searchParams.get('connectionId'),{signal:controller.signal,refresh:url.searchParams.get('refresh')==='true'}));}finally{res.off('close',abort);}
  }
  if(['/api/speech/synthesize','/api/speech/transcribe'].includes(route)&&method==='POST'){
    const input=await body(req,route.endsWith('/transcribe')?2_600_000:24_000),controller=new AbortController();
    const abort=()=>{if(!res.writableEnded)controller.abort(new Error('Speech request closed.'));};res.once('close',abort);if(req.aborted||res.destroyed)abort();
    try{
      if(route.endsWith('/transcribe'))return reply(await speech.transcribe(input,{signal:controller.signal}));
      const result=await speech.synthesize(input,{signal:controller.signal});
      res.writeHead(200,{'Content-Type':result.contentType,'Content-Length':result.bytes.length});res.end(result.bytes);return true;
    }finally{res.off('close',abort);}
  }

  const grantRoute=route.match(/^\/api\/bots\/([a-zA-Z0-9_-]+)\/workshop-grants(?:\/(grant_[a-f0-9]{18})\/revoke)?$/);
  if(grantRoute){const [,botId,grantId]=grantRoute;ensure(store.state.bots.some(bot=>bot.id===botId),404,'Bot not found.');
    if(method==='GET'&&!grantId)return reply(store.redactValue(await runtime.workshopGrants.list(botId)));
    if(method==='POST'&&grantId){const input=await body(req);ensure(Object.keys(input).length===0,400,'Revocation accepts no replacement grant.');return reply(await runtime.workshopGrants.revoke(botId,grantId));}
    ensure(false,405,'Inspect grants or revoke an exact grant. New grants require a current task approval.');
  }

  const processRoute=route.match(/^\/api\/bots\/([a-zA-Z0-9_-]+)\/processes\/([a-zA-Z0-9_-]+)(\/stop)?$/);
  if(processRoute) {
    const [,botId,processId,stop]=processRoute,run=store.state.runs[botId];
    ensure(store.state.bots.some(bot=>bot.id===botId),404,'Bot not found.');
    if(!stop && method==='GET') {
      ensure(run && url.searchParams.get('runId')===run.id,409,'This output belongs to an older task.');
      return reply(await runtime.backgroundProcesses.read(botId,run.id,processId,{offset:Number(url.searchParams.get('offset') || 0),limit:Number(url.searchParams.get('limit') || 12000),outputVersion:url.searchParams.has('outputVersion')?Number(url.searchParams.get('outputVersion')):undefined}));
    }
    if(stop && method==='POST') {
      const input=await body(req);
      ensure(run && isActive(run) && input.runId===run.id && input.remoteRunId===run.remoteRunId,409,'This action belongs to an older or completed task.');
      const result=await runtime.backgroundProcesses.stop(botId,run.id,processId,{reason:'Stopped by the user.'});
      await store.mutate(()=>store.audit('process.stopped','An owned background command was stopped by the user.',botId,{runId:run.id,processId}));
      return reply(result);
    }
    ensure(false,405,'Use GET for process output or POST to stop the owned process.');
  }

  // Settings › Models "On this Mac": which loopback runtimes answer here. Probes only loopback; never starts anything.
  // On the home server, `macs` lists each linked engine's runtimes, checked there through the inference relay (lib/inference-relay.mjs).
  if(route==='/api/local-runtimes'&&method==='GET'){
    const refresh=url.searchParams.get('refresh')==='1',relay=sync?.inference;
    const [here,macs]=await Promise.all([relay?.detectHere?relay.detectHere():detectLocalRuntimes(providers.options?.localRuntimes || {}),relay?.linkedRuntimes?relay.linkedRuntimes({refresh}):[]]);
    return reply({...here,engine:{nodeId:sync?.nodeId || null,name:sync?.identity?.name || '',role:sync?.role?.() || 'standalone',platform:process.platform},macs});
  }
  if(route==='/api/providers'&&method==='GET')return reply({providers:providers.catalog(),engine:'studio',features:{nativeEngine:true,chatgptOAuth:true,integrations:true,autonomousCollaboration:true,computerUse:false}});
  if(route==='/api/capabilities'&&method==='GET')return reply({version:'0.5.0',engine:'studio',independent:true,features:{tools:true,workspaceSearch:true,conversationSearch:true,ownerGuidance:true,workspaceEdit:true,workspaceStructure:true,scriptCatalog:true,scriptExecution:true,toolWorkshop:true,improvementInbox:true,materialLearning:true,knowledgeRevisions:true,taskPlans:true,outcomeChecks:true,workRecords:true,workspaceImages:true,webSearch:true,parallelReads:true,pagedToolResults:true,backgroundCommands:true,lsp:true,memory:true,skills:true,skillCatalog:true,skillInstall:true,delegation:true,rooms:true,integrations:true,files:true,documents:true,artifacts:true,attachments:true,richOutput:true,modelSelection:true,reasoningControls:true,computerUse:false,mobile:false},documents:{formats:['pdf','docx','pptx','xlsx','md','csv','txt','json'],imageFormats:['png','jpg','jpeg','webp'],maxBytes:MAX_DOCUMENT_BYTES,maxAttachments:MAX_ATTACHMENTS,imageVision:false}});
  if(route==='/api/channels'&&method==='GET')return reply({channels:store.publicState().channels,catalog:channels.catalog()});
  if(route==='/api/channels'&&method==='POST'){
    const input=await body(req),channel={...channels.validate(input),id:id('channel'),createdAt:now(),status:'untested'};
    await store.mutate(state=>{ensure(state.channels.length<20,400,'You can configure up to 20 messaging channels.');state.channels.push(channel);store.audit('channel.created',`${channel.name} configured`);});
    const {secret,...safe}=channel;return reply({...safe,hasToken:!!secret},201);
  }
  let channelMatch=route.match(/^\/api\/channels\/([a-zA-Z0-9_-]+)(?:\/(test))?$/);
  if(channelMatch){const [,channelId,action]=channelMatch,channel=store.state.channels.find(c=>c.id===channelId);ensure(channel,404,'Channel not found.');
    if(!action&&method==='PATCH'){const input=await body(req);await channels.cancel?.(channelId);const updated=await store.mutate(state=>{const current=state.channels.find(c=>c.id===channelId);ensure(current,409,'Channel was removed.');const updated=channels.validate(input,current);state.channels[state.channels.findIndex(c=>c.id===channelId)]=updated;store.audit('channel.updated',`${updated.name} updated`);return updated;});const {secret,...safe}=updated;return reply({...safe,hasToken:!!secret});}
    if(!action&&method==='DELETE'){await channels.cancel?.(channelId);await store.mutate(state=>{const current=state.channels.find(c=>c.id===channelId);ensure(current,409,'Channel was already removed.');ensure(!current.pending,409,'Pause the channel and stop or finish its active bot task before removing it.');state.channels=state.channels.filter(c=>c.id!==channelId);store.audit('channel.deleted',`${channel.name} removed`);});return reply({deleted:true});}
    if(action==='test'&&method==='POST'){await body(req);return reply(await channels.test(channelId));}
  }
  if(route==='/api/connections'&&method==='POST'){
    const {hostNodeId,...input}=await body(req);
    // `hostNodeId` (home server only): an Ollama or MLX runtime that a linked engine reported running at that address.
    const hosted=hostNodeId!==undefined && hostNodeId!==null && hostNodeId!==''?(ensure(sync?.inference?.hostedRuntime,409,'Linked engines are unavailable on this engine.'),sync.inference.hostedRuntime({hostNodeId,type:input.type,baseUrl:input.baseUrl})):null;
    const fields=hosted?{...input,baseUrl:hosted.baseUrl,name:typeof input.name==='string' && input.name.trim()?input.name:input.type==='mlx'?'Mac · MLX':'Mac · Ollama'}:input;
    const connection={...providers.validate(fields),id:id('provider'),createdAt:now(),status:'untested'};
    // A local runtime belongs to the engine where it was added; other linked engines relay to it and never dial its address.
    if(hosted)connection.host=hosted.nodeId;
    else if(isLocalConnection(connection) && sync?.nodeId)connection.host=sync.nodeId;
    const reused=await store.mutate(state=>{
      // Each "Continue to sign in" used to add a new ChatGPT connection, so an abandoned or failed sign-in left a
      // never-signed-in duplicate with the same name beside the working one. A new attempt reuses that unfinished
      // connection instead. One that has ever held an account is never reused: a second account stays a separate connection.
      if(connection.type==='chatgpt'){const unfinished=state.connections.find(c=>c.type==='chatgpt'&&!c.oauthSecret&&!c.oauthAccount?.subject);if(unfinished){
        // Only the name the owner typed carries over (already validated above); nothing else of the new form replaces it.
        if(Object.hasOwn(input,'name')&&connection.name!==unfinished.name){unfinished.name=connection.name;unfinished.updatedAt=now();store.audit('provider.updated',`${connection.name} renamed for a new sign-in`);}
        return connectionPublic(unfinished,sync);}}
      ensure(state.connections.length<100,400,'You can save up to 100 model providers.');
      const first=!state.connections.some(c=>c.type!=='legacy-hermes');
      state.connections.push(connection);
      if(first&&input.assignToUnconfigured!==false)for(const bot of state.bots)if(!bot.connectionId)bot.connectionId=connection.id;
      store.audit('provider.created',`${connection.name} added`);
      return null;
    });
    if(reused)return reply({...reused,reused:true});
    // A runtime on a linked engine is tested there at once (it records the models and its default model); a new Ollama or
    // MLX runtime here is tested when no model was chosen, so the first chat model becomes its default.
    if(hosted || LOCAL_TYPES.has(connection.type) && !connection.defaultModel)return reply(await testNewLocalConnection(connection),201);
    return reply(connectionPublic(connection,sync),201);
  }
  let match=route.match(/^\/api\/connections\/([a-zA-Z0-9_-]+)(?:\/(test|models|login|logout|default-model|host))?$/);
  if(match){
    const [,connectionId,action]=match,connection=store.state.connections.find(c=>c.id===connectionId);
    ensure(connection,404,'Model provider not found.');
    // A local model hosted by another engine: this engine reads its synced model list and never writes test results.
    const remote=!!sync?.inference?.hostedElsewhere(connection),hostName=remote?connectionHostView(connection,sync).host?.name || 'the engine that hosts it':'';
    if(action==='default-model'&&method==='POST'){
      const input=await body(req),model=string(input.model,'Default model',200);
      ensure(input.applyToAllBots===undefined||typeof input.applyToAllBots==='boolean',400,'Apply to all bots must be true or false.');
      const applyToAllBots=input.applyToAllBots!==false;
      connectionIdle(connectionId);
      const catalog=store.redactValue(await providers.models(connection));
      ensure(Array.isArray(catalog.models)&&catalog.models.length>0,409,'This provider returned no available models. Refresh its model list and try again.');
      const models=catalog.models.filter(item=>item&&typeof item.id==='string'&&item.id.length>0&&item.id.length<=200).map(item=>({id:item.id,name:String(item.name||item.id).slice(0,300),reasoning:safeReasoning(connection.type,item.reasoning),...(safeContextWindow(item.contextWindow)?{contextWindow:safeContextWindow(item.contextWindow)}:{}),...(safeImages(item.images)?{images:safeImages(item.images)}:{}),...(safePricing(item.pricing)?{pricing:safePricing(item.pricing)}:{})}));
      const selected=models.find(item=>item.id===model);
      ensure(selected,400,'Choose a model from this provider’s current model list.');
      const result=await store.mutate(state=>{
        const current=state.connections.find(item=>item.id===connectionId);
        ensure(current,409,'This provider was removed. Refresh and choose a provider again.');
        ensure(current.type===connection.type&&current.baseUrl===connection.baseUrl&&current.secret===connection.secret,409,'This provider changed while loading its models. Refresh the model list and try again.');
        if(current.type==='chatgpt')ensure(current.oauthSecret&&current.oauthAccount?.planEnabled&&!current.oauthAccount?.needsLogin,409,'ChatGPT plan access changed. Sign in again before choosing a model.');
        connectionIdle(connectionId);
        const previousDefault=state.settings?.defaultConnectionId;
        const affected=applyToAllBots?state.bots:state.bots.filter(bot=>!bot.model&&(!bot.connectionId||bot.connectionId===connectionId||bot.connectionId===previousDefault));
        ensure(!affected.some(bot=>isActive(state.runs[bot.id])||runtime.starting?.has(bot.id)||rooms.reserved(bot.id)),409,'Wait for bots using the workspace default to finish their active tasks before changing it.');
        if(remote)Object.assign(current,{defaultModel:model,updatedAt:now()});
        else {Object.assign(current,{defaultModel:model,models:cachedModels(models,state,{...current,defaultModel:model}),status:'connected',testedAt:now(),updatedAt:now()});delete current.error;}
        state.settings={...(state.settings||{}),defaultConnectionId:connectionId,defaultModel:model};
        for(const bot of affected){bot.connectionId=connectionId;bot.model='';upgradeReasoningPreference(bot);}
        if(!remote)current.models=cachedModels(models,state,current);
        const appliedBotIds=affected.map(bot=>bot.id);
        store.audit('provider.default_model',`Workspace default model set to ${selected.name}`,null,{connectionId,model,appliedBotIds,applyToAllBots});
        return {connection:connectionPublic(current,sync),model,appliedBotIds,defaultConnectionId:connectionId,applyToAllBots};
      });
      return reply(result);
    }
    if(!action&&method==='PATCH'){
      connectionIdle(connectionId);
      const updated=providers.validate(await body(req),connection);
      if(remote) {
        // Only the host may change what is dialled. Learned and tested fields stay as the host recorded them.
        ensure(updated.type===connection.type && updated.baseUrl===connection.baseUrl,409,`Only “${hostName}” can change this connection’s runtime or address, because the model runs there. Change it on that engine.`);
        for(const field of ['status','models','error','testedAt'])if(Object.hasOwn(connection,field))updated[field]=connection[field];else delete updated[field];
      } else if(!isLocalConnection(updated))delete updated.host;
      else if(!isLocalConnection(connection) && sync?.nodeId)updated.host=sync.nodeId;
      await store.mutate(state=>{state.connections[state.connections.findIndex(c=>c.id===connectionId)]={...updated,status:remote?updated.status:'untested'};store.audit('provider.updated',`${updated.name} updated`);});
      return reply(connectionPublic(store.state.connections.find(c=>c.id===connectionId),sync));
    }
    if(!action&&method==='DELETE'){
      connectionIdle(connectionId);
      ensure(!store.state.bots.some(bot=>bot.connectionId===connectionId || bot.fallback?.connectionId===connectionId) && store.state.settings?.auxiliary?.connectionId!==connectionId,409,'Choose another provider for its bots, their fallback and the review model before removing this one.');
      await providers.loginCancel?.(connection);
      await store.mutate(state=>{
        const current=state.connections.find(c=>c.id===connectionId);ensure(current,409,'This provider was already removed.');
        connectionIdle(connectionId);
        ensure(!state.bots.some(bot=>bot.connectionId===connectionId),409,'Choose another provider for its bots before removing this one.');
        state.connections=state.connections.filter(c=>c.id!==connectionId);
        if(state.settings?.defaultConnectionId===connectionId)state.settings={...state.settings,defaultConnectionId:'',defaultModel:''};
        store.audit('provider.deleted',`${current.name} removed`);
      });
      return reply({deleted:true});
    }
    if(action==='test'&&method==='POST'){
      await body(req);
      // Relayed to the host, which records the outcome itself; a failure here (for example node_offline) writes nothing.
      if(remote)return reply({...store.redactValue(await providers.test(connection)),connected:true,relayed:true});
      try{
        const result=store.redactValue(await providers.test(connection));
        await recordConnectionTest(store,connectionId,{result});
        return reply({...result,connected:true});
      }catch(error){await recordConnectionTest(store,connectionId,{error});throw error;}
    }
    if(action==='models'&&method==='GET')return reply(store.redactValue(await providers.models(connection)));
    // "This Mac hosts this connection": an engine restored with a new identity (or a replacement Mac) takes over a local runtime.
    if(action==='host'&&method==='POST'){
      const input=await body(req);
      ensure(sync?.nodeId,503,'Engine identity is unavailable.');
      ensure(isLocalConnection(connection),400,'Only a connection to a model runtime on this machine (Ollama, MLX or a loopback address) can be hosted by an engine.');
      ensure(input?.confirm===true,400,'Confirm that this engine runs this model runtime.');
      ensure(connection.host!==sync.nodeId,409,'This engine already hosts this connection.');
      ensure(!(connection.host && sync.inference?.hostOnline(connection.host)),409,`“${connectionHostView(connection,sync).host?.name || 'Another engine'}” is online and hosts this connection. Change it there, or unlink that engine first.`);
      connectionIdle(connectionId);
      await store.mutate(state=>{const current=state.connections.find(c=>c.id===connectionId);ensure(current,409,'Provider was removed.');connectionIdle(connectionId);const previous=current.host || null;current.host=sync.nodeId;current.status='untested';current.updatedAt=now();delete current.error;store.audit('provider.hosted',`${current.name} now runs on ${sync.identity?.name || 'this engine'}`,null,{connectionId,previousHost:previous,host:sync.nodeId});});
      return reply(connectionPublic(store.state.connections.find(c=>c.id===connectionId),sync));
    }
    if(action==='login'&&method==='POST'){
      connectionIdle(connectionId);await body(req);
      // An app-owned loopback callback works locally and through a same-port SSH tunnel. With STUDIO_TLS=engine that port
      // speaks only TLS, so the callback gets its own 127.0.0.1 listener while the sign-in is pending (lib/oauth-callback.mjs).
      const redirectUri=signInCallback?await signInCallback.open():`http://127.0.0.1:${req.socket.localPort}/auth/callback`;
      try{return reply(await providers.loginStart(connection,{redirectUri}));}finally{signInCallback?.release();}
    }
    if(action==='login'&&method==='GET')return reply(await providers.loginStatus(connection));
    if(action==='login'&&method==='DELETE'){await providers.loginCancel(connection);signInCallback?.settle();return reply({cancelled:true});}
    if((action==='logout'&&method==='POST')||(action==='login'&&method==='PUT')){connectionIdle(connectionId);try{await providers.logout(connection);}finally{signInCallback?.settle();}return reply({authenticated:false});}
  }

  // What tasks used, per bot and per day, from summaries already kept on this engine.
  if(route==='/api/usage' && method==='GET') {
    const raw=url.searchParams.get('days'),days=raw===null?USAGE_DAYS.default:Number(raw);
    ensure(Number.isInteger(days) && days>=USAGE_DAYS.min && days<=USAGE_DAYS.max,400,`Choose ${USAGE_DAYS.min}–${USAGE_DAYS.max} days.`);
    return reply(store.redactValue(usageReport(store.state,{days})));
  }

  // A proposal for a new bot from a one-sentence description. Creates and stores nothing; the app creates the bot through POST /api/bots after the owner confirms.
  if(route==='/api/bots/proposal' && method==='POST') {
    const description=validateProposalRequest(await body(req,16_000),ensure),state=store.state;
    const aux=state.settings?.auxiliary,auxConnection=aux?.connectionId && state.connections.find(item=>item.id===aux.connectionId);
    const connection=auxConnection && aux.model?.trim()?auxConnection:state.connections.find(item=>item.id===state.settings?.defaultConnectionId),model=connection===auxConnection && auxConnection?aux.model.trim():connection?.defaultModel;
    const complete=connection && connection.type!=='legacy-hermes' && model && typeof providers.complete==='function'?async messages=>(await providers.complete(structuredClone(connection),{model,messages,tools:[],maxOutputTokens:2048,timeoutMs:30_000,signal:AbortSignal.timeout(30_000)}))?.text:null;
    const env={skills:state.skills.filter(skill=>skill.available!==false).map(skill=>({id:skill.id,title:skill.title || skill.name,description:skill.description || ''})),integrations:state.integrations.map(item=>({id:item.id,name:item.name}))};
    return reply(store.redactValue(await proposeBot({description,env,complete})));
  }

  // Chief of staff: which bot oversees the team (empty means the seeded one) and its optional daily brief routine.
  if(route==='/api/settings/chief-of-staff' && ['GET','PATCH'].includes(method)) {
    if(method==='GET')return reply(chiefSettings(store.state));
    return reply(await setChief(store,await body(req)));
  }
  if(route==='/api/settings/chief-of-staff/brief' && method==='POST') {
    await body(req);
    const {routine,created}=await ensureDailyBrief(store,{checkConnection:bot=>runtime.connection(bot)});
    return reply({routine,created,...chiefSettings(store.state)},created?201:200);
  }
  // Where bots' commands can run on this engine (bot settings → Where commands run).
  if(route==='/api/execution' && method==='GET')return reply({backends:await executionStatus()});

  // Owner-level auxiliary model for background memory and skill reviews. Empty means each bot's own model.
  if(route==='/api/settings/auxiliary' && ['GET','PATCH'].includes(method)) {
    if(method==='GET')return reply({auxiliary:store.state.settings?.auxiliary || null});
    const input=await body(req);
    ensure(input && typeof input==='object' && Object.keys(input).every(key=>['connectionId','model'].includes(key)),400,'Choose a provider and a model.');
    const connectionId=input.connectionId ?? '',model=input.model ?? '';
    const result=await store.mutate(state=>{
      if(!connectionId && !model){delete state.settings.auxiliary;store.audit('settings.auxiliary','Auxiliary review model cleared');return null;}
      ensure(typeof connectionId==='string' && typeof model==='string' && model.trim() && model.length<=200,400,'Choose a provider and a model.');
      const connection=state.connections.find(item=>item.id===connectionId);
      ensure(connection && connection.type && connection.type!=='legacy-hermes',400,'Choose a configured model provider.');
      state.settings.auxiliary={connectionId,model:model.trim()};
      store.audit('settings.auxiliary',`Auxiliary review model set to ${model.trim()}`);
      return structuredClone(state.settings.auxiliary);
    });
    return reply({auxiliary:result});
  }

  match=route.match(/^\/api\/bots\/([a-zA-Z0-9_-]+)\/inference$/);
  if(match && ['GET','PATCH'].includes(method)) {
    // One saved provider/model/reasoning choice per bot, edited from Bot settings and the chat composer alike.
    // GET ?connectionId= previews another configured provider's live catalog without saving anything.
    const botId=match[1],bot=store.state.bots.find(item=>item.id===botId);ensure(bot,404,'Bot not found.');
    const before={connectionId:bot.connectionId || '',model:bot.model || '',reasoningEffort:bot.reasoningEffort || ''};
    let input;
    if(method==='PATCH') {
      input=await body(req);
      ensure(input && typeof input==='object' && !Array.isArray(input) && Object.keys(input).length>0 && Object.keys(input).every(key=>['connectionId','model','reasoningEffort'].includes(key)),400,'Choose only a provider, a model and a reasoning effort.');
      if(Object.hasOwn(input,'connectionId'))input.connectionId=string(input.connectionId,'Model provider',100);
      if(Object.hasOwn(input,'model'))input.model=string(input.model,'Model',200,false);
      if(Object.hasOwn(input,'reasoningEffort'))ensure(typeof input.reasoningEffort==='string' && ['auto','', 'none','minimal','low','medium','high','xhigh','max'].includes(input.reasoningEffort),400,'Choose automatic High, a supported reasoning effort or the provider default.');
    }
    const targetId=method==='GET'?(url.searchParams.get('connectionId') || before.connectionId):(Object.hasOwn(input,'connectionId')?input.connectionId:before.connectionId);
    const switching=targetId!==before.connectionId;
    if(!switching)ensure(targetId && store.state.connections.some(item=>item.id===targetId && item.type!=='legacy-hermes'),409,'Choose a direct model provider for this bot first.');
    const connection=store.state.connections.find(item=>item.id===targetId);ensure(connection,404,'Model provider not found. Refresh and choose a configured provider.');
    // A provider that cannot run tasks (an unfinished or expired sign-in, a missing key) is refused before any catalog request.
    const problem=connectionProblem(connection,{blocked:sync?.oauthAccess?.(connection) || ''});ensure(!problem,409,`${connection.name || 'This provider'} can’t be used yet. ${problem}`);
    // Switching the provider follows the Bot settings rule: the bot must be idle, so an interrupted task never resumes on another provider.
    const idle=()=>ensure(!runtime.starting?.has(botId) && !runtime.compactions?.has(botId) && !isActive(store.state.runs[botId]) && !rooms?.reserved?.(botId),409,'Wait for this bot’s current task to finish before switching its provider. A model or reasoning change on the same provider applies to the next task.');
    if(method==='PATCH' && switching){ensure(Object.hasOwn(input,'model'),400,'Choose a model from the new provider.');idle();}
    const providerBefore={type:connection.type,baseUrl:connection.baseUrl,secret:connection.secret};
    const catalog=store.redactValue(await providers.models(connection));
    ensure(Array.isArray(catalog.models) && catalog.models.length>0,409,'This provider returned no available models. Refresh its catalog and try again.');
    const models=catalog.models.map(item=>({id:item.id,name:item.name,reasoning:safeReasoning(connection.type,item.reasoning),...(safeContextWindow(item.contextWindow)?{contextWindow:safeContextWindow(item.contextWindow)}:{}),...(safeImages(item.images)?{images:safeImages(item.images)}:{}),...(safePricing(item.pricing)?{pricing:safePricing(item.pricing)}:{})}));
    const unchanged=state=>{
      const currentBot=state.bots.find(item=>item.id===botId),currentConnection=state.connections.find(item=>item.id===connection.id);
      ensure(currentBot && currentConnection && (currentBot.connectionId || '')===before.connectionId,409,'The bot provider changed while loading models. Refresh its settings.');
      ensure(currentConnection.type===providerBefore.type && currentConnection.baseUrl===providerBefore.baseUrl && currentConnection.secret===providerBefore.secret,409,'This provider changed while loading models. Refresh its settings.');
      return {currentBot,currentConnection};
    };
    if(method==='GET'){
      const result=await store.mutate(state=>{
        const {currentBot,currentConnection}=unchanged(state);
        // A previewed provider has no saved model for this bot yet; its default is shown until the owner chooses one.
        const candidate=switching?{...currentBot,connectionId:currentConnection.id,model:''}:currentBot;
        currentConnection.models=cachedModels(models,state,currentConnection);
        return {...inferenceState(candidate,currentConnection,models,state.runs,state),savedConnectionId:before.connectionId,savedModel:before.model,preview:switching};
      });
      return reply(result);
    }
    const result=await store.mutate(state=>{
      const {currentBot,currentConnection}=unchanged(state);
      ensure((currentBot.model || '')===before.model && (currentBot.reasoningEffort || '')===before.reasoningEffort,409,'The bot model settings changed while loading the catalog. Refresh before saving.');
      if(switching)idle();
      const model=Object.hasOwn(input,'model')?input.model:before.model,effectiveModel=model || currentConnection.defaultModel || currentConnection.model || '',selected=models.find(item=>item.id===effectiveModel);
      ensure(selected,400,'Choose a model from this provider’s current catalog. An inherited selection needs a valid provider default.');
      const supplied=Object.hasOwn(input,'reasoningEffort'),effort=supplied?input.reasoningEffort:botReasoningPreference(currentBot);
      ensure(!supplied || !effort || effort==='auto' || selected.reasoning.efforts.includes(effort),400,'This model does not advertise that reasoning effort. Choose automatic High, the provider default or a listed effort.');
      // The fallback must still differ from the new primary model (the same rule Bot settings apply).
      if(currentBot.fallback)validateFallback(currentBot.fallback,{connections:state.connections,ensure,primary:{connectionId:currentConnection.id,model}});
      upgradeReasoningPreference(currentBot);currentBot.connectionId=currentConnection.id;currentBot.model=model;currentBot.reasoningEffort=effort;
      if(switching)delete currentBot.sessionId;
      // Cache only safe catalog fields; active runs already hold an independent capability snapshot.
      currentConnection.models=cachedModels(models,state,currentConnection);
      store.audit('bot.inference_updated',`${currentBot.name} model settings updated`,botId,{...(switching?{connectionId:currentConnection.id,previousConnectionId:before.connectionId}:{}),model,reasoningEffort:effort,appliesTo:'next-run'});
      return {bot:structuredClone(currentBot),...inferenceState(currentBot,currentConnection,models,state.runs,state),savedConnectionId:currentConnection.id,savedModel:model};
    });
    return reply(result);
  }

  if(route==='/api/integrations/catalog'&&method==='GET')return reply({integrations:integrations.catalog()});
  if(await integrationOAuthApi(req,res,url,{...context,busy:integrationId=>store.state.bots.some(bot=>bot.integrationIds?.includes(integrationId)&&(isActive(store.state.runs[bot.id])||rooms.reserved(bot.id)))}))return true;
  if(route==='/api/integrations'&&method==='POST'){
    const input=await body(req),integration={...integrations.validate(input),id:id('integration'),createdAt:now()};
    await store.mutate(state=>{ensure(state.integrations.length<100,400,'You can save up to 100 integrations.');state.integrations.push(integration);store.audit('integration.created',`${integration.name} added`);});
    return reply(integrationPublic(store,integration),201);
  }
  match=route.match(/^\/api\/integrations\/([a-zA-Z0-9_-]+)(?:\/(test))?$/);
  if(match){
    const [,integrationId,action]=match,integration=store.state.integrations.find(i=>i.id===integrationId);
    ensure(integration,404,'Integration not found.');
    const idle=()=>ensure(!store.state.bots.some(bot=>bot.integrationIds?.includes(integrationId)&&(isActive(store.state.runs[bot.id])||rooms.reserved(bot.id))),409,'Wait for bots using this integration to finish.');
    if(!action&&method==='PATCH'){idle();const updated=integrations.validate(await body(req),integration,{allowMissingCredential:!integrationReady(integration)});await store.mutate(state=>{state.integrations[state.integrations.findIndex(i=>i.id===integrationId)]=updated.authType==='oauth2'||integrationReady(updated)?updated:{...updated,status:'needs_credentials'};store.audit('integration.updated',`${updated.name} updated`);});return reply(integrationPublic(store,store.state.integrations.find(i=>i.id===integrationId)));}
    if(!action&&method==='DELETE'){idle();await store.mutate(state=>{state.integrations=state.integrations.filter(i=>i.id!==integrationId);for(const bot of state.bots){bot.integrationIds=(bot.integrationIds||[]).filter(target=>target!==integrationId);if(bot.searchFallbackIntegrationId===integrationId)bot.searchFallbackIntegrationId='';}store.audit('integration.deleted',`${integration.name} removed`);});return reply({deleted:true});}
    if(action==='test'&&method==='POST'){
      await body(req);
      try{const result=store.redactValue(await integrations.discover(integrationId));await store.mutate(state=>{const current=state.integrations.find(i=>i.id===integrationId);ensure(current,409,'Integration was removed.');Object.assign(current,{status:result.status||'connected',testedAt:now(),discoveredTools:Array.isArray(result)?result:result.tools||[]});delete current.error;});return reply(Array.isArray(result)?{connected:true,tools:result}:{connected:result.status==='connected',...result});}
      catch(error){await store.mutate(state=>{const current=state.integrations.find(i=>i.id===integrationId);if(current)Object.assign(current,{status:!integrationReady(current)?current.status:'error',error:store.redact(error.message)});});throw error;}
    }
  }

  // Suggested memory and skill changes: the owner reviews them; accepting or undoing waits while an involved bot works.
  const proposalRoute=route.match(/^\/api\/bots\/([a-zA-Z0-9_-]+)\/proposals(?:\/([a-zA-Z0-9_-]+)\/(accept|reject|undo))?$/);
  if(proposalRoute){
    const [,botId,proposalId,action]=proposalRoute;ensure(store.state.bots.some(bot=>bot.id===botId),404,'Bot not found.');
    if(!proposalId&&method==='GET')return reply(store.redactValue(await listProposals(store,botId)));
    ensure(proposalId&&method==='POST',405,'Use GET to list suggestions or POST to review one.');
    await body(req);
    const idle=ids=>{for(const id of ids){const name=store.state.bots.find(bot=>bot.id===id)?.name || 'A bot';ensure(!isActive(store.state.runs[id])&&!rooms.reserved(id),409,id===botId?'Wait for this bot to finish its task before changing what it has learned.':`${name} is using this skill right now. Wait for it to finish.`);}};
    return reply(store.redactValue(await decideProposal(store,{botId,proposalId,action,idle})));
  }

  match=route.match(/^\/api\/bots\/([a-zA-Z0-9_-]+)\/(memory|files|attachments|events|documents|brain|workspace|scripts|workshop|improvements)(?:\/([a-zA-Z0-9_-]+))?$/);
  if(match){
    const [,botId,action,child]=match,bot=store.state.bots.find(b=>b.id===botId);ensure(bot,404,'Bot not found.');
    const idle=()=>ensure(!isActive(store.state.runs[botId])&&!rooms.reserved(botId),409,'Wait for this bot and its team task before changing its workspace.');
    if(action==='workshop'&&method==='GET')return reply(store.redactValue(child?await inspectWorkshopTool(store,botId,child):{...await listWorkshopTools(store,botId),...await listImprovements(store,botId),...await runtime.workshopGrants.list(botId),review:improvementReport(store.state,botId,runtime.options?.engineRelease)}));
    if(action==='improvements'){
      if(method==='GET')return reply(store.redactValue(child?await readImprovement(store,botId,child):await listImprovements(store,botId)));
      if(method==='POST'&&child){const input=await body(req);ensure(input.digest===child,400,'The export target must match the reviewed proposal.');return reply(await exportImprovement(store,botId,input));}
      ensure(false,405,'Use GET to review or POST to export the exact reviewed source.');
    }
    if(action==='workspace'||action==='scripts'){
      const writable=()=>{idle();ensure(!runtime.closing&&!runtime.starting?.has(botId)&&!runtime.routineAdmissions?.has(botId)&&!runtime.compactions?.has(botId)&&!sync?.busyElsewhere(botId),409,'Wait for this bot on its active engine before changing its files.');};
      // Reserve admission synchronously before filesystem writes. A task may
      // otherwise start after the idle check while an awaited write is pending.
      const write=async operation=>{writable();runtime.starting.add(botId);try{return await operation();}finally{runtime.starting.delete(botId);}};
      if(action==='workspace'&&method==='GET'&&!child)return reply(await inspectWorkspaceLayout(await getWorkspaceRoot(store,botId)));
      if(action==='workspace'&&method==='POST'&&!child){writable();const input=await body(req);ensure(input&&typeof input==='object'&&!Array.isArray(input)&&Object.keys(input).length===0,400,'Initialize the standard folders with an empty object.');return reply(await write(async()=>{const result=await ensureWorkspaceLayout(await getWorkspaceRoot(store,botId));await store.mutate(()=>store.audit('workspace.organized',`${bot.name} workspace folders initialized`,botId));return result;}));}
      if(action==='scripts'&&method==='GET')return reply(store.redactValue(child?await ownerInspectScript(store,botId,child):await ownerListScripts(store,botId)));
      // Owner run/approve/revoke of one exact version; a run reserves the bot like other workspace writes. No model is involved.
      if(action==='scripts'&&method==='POST'&&child){const input=await body(req);if(input?.action==='run')writable();return reply(store.redactValue(await ownerScriptAction(store,bot,child,input,{write})));}
      if(action==='scripts'&&method==='PUT'&&!child){writable();const input=await body(req);return reply(store.redactValue(await write(()=>registerScript(store,botId,input))));}
      ensure(false,405,'Use GET to inspect, POST to initialize workspace folders, PUT to register a script, or POST /scripts/:scriptId with an action.');
    }
    // Read-only notes view for the owner; no idle check, so it works while the bot is busy.
    if(action==='brain'&&method==='GET'&&(!child||child==='note')){
      const controller=new AbortController(),abort=()=>{if(!res.writableEnded)controller.abort(new Error('Notes request closed.'));};res.once('close',abort);
      try{
        const context={root:await getWorkspaceRoot(store,botId),resolve:safePath,signal:controller.signal};
        return reply(store.redactValue(child?await brainNote(context,{path:url.searchParams.get('path')}):await brainOverview(context)));
      }finally{res.off('close',abort);}
    }
    if(action==='memory'&&method==='GET')return reply({entries:store.redactValue(store.state.memory[botId]||[])});
    if(action==='memory'&&method==='PUT'){
      idle();const input=await body(req),key=store.redact(string(input.key,'Memory key',100)),value=store.redact(string(input.value,'Memory value',4000));
      const entry=await store.mutate(state=>{const entry=rememberFact(state,botId,{key,value,pinned:input.pinned,source:{kind:'owner-edit',observedAt:now()}});store.audit('memory.updated',`${bot.name} memory updated`,botId);return entry;});
      return reply(entry);
    }
    if(action==='memory'&&child&&method==='POST'){
      idle();const input=await body(req);
      ensure(input && typeof input==='object' && input.undo===true && typeof input.revision==='string' && input.revision.length<=128,400,'Send {undo:true, revision} to undo this memory.');
      const result=await store.mutate(state=>{
        const outcome=undoFact(state,botId,child,input.revision);
        // The chat receipt for this save shows that it was undone, also after a reload.
        for(const rows of [...(state.messages[botId] || []).map(message=>message.learningChanges),state.runs[botId]?.learningChanges])for(const row of rows || [])if(row.kind==='memory' && row.entryId===child && row.revision===input.revision)row.status='undone';
        store.audit('memory.undone',`${bot.name} memory ${outcome.restored?'restored to its earlier value':'removed'}`,botId);return outcome;
      });
      return reply(result);
    }
    if(action==='memory'&&child&&method==='DELETE'){idle();await store.mutate(state=>{ensure((state.memory[botId]||[]).some(entry=>entry.id===child),404,'Memory entry not found.');state.memory[botId]=state.memory[botId].filter(entry=>entry.id!==child);store.audit('memory.deleted',`${bot.name} memory removed`,botId);});return reply({deleted:true});}
    if(action==='documents'&&child==='preview'&&method==='GET'){
      const relative=url.searchParams.get('path'),metadata=await documentFileMetadata(store,botId,relative);
      if(metadata.mime.startsWith('image/'))return reply({...metadata,title:metadata.name,text:'',preview:{kind:'image',url:`/api/bots/${encodeURIComponent(botId)}/files/view?path=${encodeURIComponent(relative)}`},warnings:['Image preview only; no OCR text is extracted. A bot whose model can see images is shown an image attached to a message.'],truncated:false});
      const {inspectDocument}=await import('./documents.mjs');
      const result=await inspectDocument(store,botId,relative);return reply({...result,name:metadata.name,downloadUrl:metadata.downloadUrl,previewUrl:metadata.previewUrl});
    }
    if(action==='files'&&method==='GET'){
      const relative=url.searchParams.get('path')||'.';
      if(child==='download'||child==='view'){
        const mime=workspaceMime(relative),inline=child==='view' && (mime==='application/pdf'||mime.startsWith('image/')||mime.startsWith('text/')||mime.startsWith('application/json'));
        const bytes=await readWorkspaceBytes(store,botId,relative);
        const name=workspaceFilename(relative),fallback=name.replace(/[^a-zA-Z0-9._-]/g,'_').slice(0,160)||'workspace-file';
        res.writeHead(200,{'Content-Type':mime,'Content-Length':bytes.length,'Content-Disposition':`${inline?'inline':'attachment'}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name).replace(/'/g,'%27')}`});res.end(bytes);return true;
      }
      if(child==='content'){const result=await readWorkspace(store,botId,relative,{maxBytes:100_000});return reply(typeof result==='string'?{path:relative,content:result}:result);}
      const result=await listWorkspace(store,botId,relative);return reply(Array.isArray(result)?{path:relative,files:result}:result);
    }
    if(action==='files'&&method==='PUT'){idle();const input=await body(req),filePath=string(input.path,'File path',240);ensure(typeof input.content==='string'&&Buffer.byteLength(input.content)<=100_000,400,'File content must be text under 100 KB.');await writeWorkspace(store,botId,filePath,input.content);await store.mutate(()=>store.audit('file.written',`${bot.name}: ${path.posix.basename(filePath)}`,botId));return reply({path:filePath,saved:true});}
    if(action==='attachments'&&method==='POST'){
      idle();const input=await body(req,28_000_000);ensure(Array.isArray(input.files)&&input.files.length>=1&&input.files.length<=MAX_ATTACHMENTS,400,'Choose between 1 and 5 files.');
      let total=0;const uploads=input.files.map(file=>{ensure(file&&typeof file==='object'&&!Array.isArray(file),400,'Each upload must describe a file.');const name=string(file.name,'Filename',160);ensure(!/[\\/\x00-\x1f\x7f]/.test(name)&&name!=='.'&&name!=='..',400,'Use a plain filename.');ensure(typeof file.contentBase64==='string'&&file.contentBase64.length<=26_666_668,413,'Upload file contents as base64 up to 20 MB.');const bytes=Buffer.from(file.contentBase64,'base64');ensure(bytes.toString('base64')===file.contentBase64,400,'Use canonical padded base64.');total+=bytes.length;ensure(total<=MAX_DOCUMENT_BYTES,413,'Uploads exceed the combined 20 MB limit.');return {name,path:`uploads/${id('file')}-${name}`,bytes};});
      for(const file of uploads)await writeWorkspace(store,botId,file.path,file.bytes);
      await store.mutate(()=>store.audit('file.uploaded',`${uploads.length} file${uploads.length===1?'':'s'} added to ${bot.name}`,botId));
      return reply({files:uploads.map(({bytes,...file})=>({...file,size:bytes.length,format:path.posix.extname(file.name).slice(1).toLowerCase(),mime:workspaceMime(file.path),downloadUrl:`/api/bots/${encodeURIComponent(botId)}/files/download?path=${encodeURIComponent(file.path)}`,previewUrl:`/api/bots/${encodeURIComponent(botId)}/documents/preview?path=${encodeURIComponent(file.path)}`}))},201);
    }
    if(action==='events'&&method==='GET'){const run=await runtime.poll(botId),after=Number(url.searchParams.get('after')||0);return reply({runId:run?.id,status:run?.status,events:(run?.events||[]).filter(event=>(event.seq||0)>after),partialOutput:run?.partialOutput||'',partialReasoning:run?.partialReasoning||''});}
  }
  return false;
}
