import { directChatRows } from './chat-recovery.mjs';
import { encodeState } from './state-encoding.mjs';
import { routineView, skippedRequest } from './routine-delivery.mjs';
import { MISSION_EFFORT_PROFILES } from './mission-effort.mjs';
import { DEFAULT_APPROVAL_POLICY } from './action-review.mjs';
import { BOT_TEMPLATES } from './bot-templates.mjs';
import { tupiesProductBundles } from './skill-tupies-catalog.mjs';
import { skillPackageManifest } from './skill-catalog.mjs';
import { publicMissions } from './mission-presentation.mjs';
import { integrationReady } from './integration-readiness.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';

function redactText(value,secrets) {
  let result=String(value);
  for(const secret of secrets)if(result.includes(secret))result=result.split(secret).join('[redacted]');
  return result;
}

export const now = () => new Date().toISOString();
export const id = prefix => `${prefix}_${randomBytes(9).toString('hex')}`;
export class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
export const ensure = (condition, status, message) => { if (!condition) throw new HttpError(status, message); };
export function string(value, label, max = 1000, required = true) {
  ensure(typeof value === 'string', 400, `${label} must be text.`);
  const result = value.trim();
  ensure((!required || result.length > 0) && result.length <= max, 400, `${label} must contain ${required ? '1' : '0'}–${max} characters.`);
  return result;
}
export async function atomicWrite(file, content) {
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try { await fs.writeFile(temp, content, { mode: 0o600, flag: 'wx' }); await fs.rename(temp, file); }
  finally { await fs.rm(temp, { force: true }).catch(() => {}); }
}
/** Tool groups a new bot starts with. */
export const DEFAULT_BOT_TOOLS = ['workspace','memory','skills','web','integrations','delegation','automation','setup'];
/** Bumped when a default tool group is added: 2 added Manage Tupies (setup); Routines (automation) came before it. */
export const TOOL_GROUPS_VERSION = 2;
/** Auto prefers High only when the selected model explicitly advertises it. Empty is an explicit provider default. */
export const REASONING_EFFORT_VERSION = 1;
export function botReasoningPreference(bot={}) {
  const valid=['auto','','none','minimal','low','medium','high','xhigh','max'].includes(bot.reasoningEffort);
  return !valid || ((bot.reasoningEffortVersion || 0)<REASONING_EFFORT_VERSION && !bot.reasoningEffort)?'auto':bot.reasoningEffort;
}
export function upgradeReasoningPreference(bot) {
  bot.reasoningEffort=botReasoningPreference(bot);
  bot.reasoningEffortVersion=REASONING_EFFORT_VERSION;
  return bot;
}
const EARLIER_DEFAULT_TOOLS = [['workspace','memory','skills','web','integrations','delegation'],['workspace','memory','skills','web','integrations','delegation','automation']];
/** Once per version, a bot still on an earlier default tool set gains the groups added since. Any other selection is the owner's and stays. */
export function upgradeToolGroups(bot) {
  if ((bot.toolGroupsVersion || 0) >= TOOL_GROUPS_VERSION) return;
  const tools = Array.isArray(bot.tools) ? bot.tools : [];
  if (EARLIER_DEFAULT_TOOLS.some(set => tools.length === set.length && set.every(group => tools.includes(group)))) bot.tools = [...DEFAULT_BOT_TOOLS];
  bot.toolGroupsVersion = TOOL_GROUPS_VERSION;
}
const initial = () => ({version: 2, password: null, bots: [
  ...BOT_TEMPLATES.map(({id:templateId,prompt,...profile},index)=>({...profile,id:index===0?'bot_atlas':'bot_nova',starterTemplate:templateId})),
  {id:'bot_scout', name:'Scout', title:'Research analyst', description:'Connect the dots, check the sources, and bring back the useful details.', instructions:'You are Scout, a careful researcher. Distinguish facts from inferences, cite primary sources, and keep uncertainty visible.',color:'peach',icon:'compass'}
].map(b => ({...b, connectionId:'',model:'',reasoningEffort:'auto',reasoningEffortVersion:REASONING_EFFORT_VERSION,skills:[],tools:[...DEFAULT_BOT_TOOLS],toolGroupsVersion:TOOL_GROUPS_VERSION,collaborators:[],integrationIds:[],approvalPolicy:DEFAULT_APPROVAL_POLICY,enabled:true,createdAt:now()})), onboarding:{version:1,dismissed:false}, settings:{},connections:[],integrations:[],channels:[],conversations:{},memory:{},routines:[],skills:[],activity:[],messages:{},runs:{},rooms:[],roomMessages:{},roomDrives:{},devices:[],presence:{},seedSkillsInstalled:false});

export class Store {
  constructor(directory) { this.directory = path.resolve(directory); this.file = path.join(this.directory,'state.json'); this.queue = Promise.resolve(); this.created = false; this.commitListeners = new Set(); this.revision = 0; this.saved = null; this.secretCache = new Map(); }
  async init() {
    await fs.mkdir(this.directory,{recursive:true,mode:0o700});
    await fs.chmod(this.directory,0o700);
    const keyPath = path.join(this.directory,'vault.key');
    const retainedRuntime=async()=>{for(const name of ['state.json','sync','skills','workspaces','process-homes','notifications.json']){const exists=await fs.lstat(path.join(this.directory,name)).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;});if(exists)return true;}return false;};
    try { this.key = await fs.readFile(keyPath); }
    catch (err) {
      if(err.code !== 'ENOENT') throw err;
      // Missing keys are a recovery failure, never an invitation to re-key existing sealed data.
      const existing=await retainedRuntime();
      ensure(!existing,500,'The vault key is missing from an existing workspace. Restore the complete data backup before starting Tupies.');
      this.key = randomBytes(32); await fs.writeFile(keyPath,this.key,{flag:'wx',mode:0o600});
    }
    ensure(this.key.length === 32,500,'Vault key is invalid. Restore your data backup.');
    await fs.chmod(keyPath,0o600);
    try { this.state = JSON.parse(await fs.readFile(this.file,'utf8')); }
    catch (err) {
      if(err.code !== 'ENOENT') throw err;
      ensure(!await retainedRuntime(),500,'The state file is missing from an existing workspace. Restore the complete data backup before starting Tupies.');
      this.state = initial(); this.created = true; await this.save();
    }
    const legacy=(this.state.version || 1)<2;
    if(legacy)await atomicWrite(path.join(this.directory,'state.v1-backup.json'),JSON.stringify(this.state,null,2));
    this.state.rooms ||= []; this.state.roomMessages ||= {}; this.state.roomDrives ||= {};
    this.state.integrations ||= [];this.state.channels ||= [];this.state.conversations ||= {};this.state.sessions ||= [];this.state.memory ||= {};
    this.state.settings ||= {};this.state.devices ||= [];this.state.presence ||= {};
    for(const bot of this.state.bots){
      bot.approvalPolicy ??= DEFAULT_APPROVAL_POLICY;upgradeReasoningPreference(bot);
      bot.tools ||= [...DEFAULT_BOT_TOOLS];upgradeToolGroups(bot);bot.collaborators ||= [];bot.integrationIds ||= [];
      // A missing v2 chat may still be syncing. Do not invent a local conversation
      // document that could replace it or replay the bot's multi-chat transcript.
      if(this.created)this.state.conversations[bot.id] ??= [];
      else if(legacy)this.state.conversations[bot.id] ??= directChatRows(this.state.messages?.[bot.id] || [],bot.id,bot.id)
        .map(({role,content})=>({role,content}));
    }
    for(const connection of this.state.connections){if(!connection.type){connection.type='legacy-hermes';connection.status='migration_required';connection.migrationMessage='Choose a model provider and enter its credentials. Gateway keys are never reused as provider keys.';}}
    for(const room of this.state.rooms){room.autoCollaborate ??= false;room.maxRounds ??= 4;}
    // Local models (17 November 2026): a loopback compatible endpoint now counts as a local runtime. Ones saved before that
    // keep their earlier behaviour (an explicit local:false, which the owner can clear); new ones are detected.
    if(!this.state.localConnectionsMarked){
      for(const connection of this.state.connections){if(connection.type!=='custom' || connection.local!==undefined)continue;let host='';try{host=new URL(connection.baseUrl || '').hostname.toLowerCase();}catch{}if(['localhost','127.0.0.1','::1','[::1]'].includes(host))connection.local=false;}
      this.state.localConnectionsMarked=true;
    }
    this.state.version=2;
    await fs.chmod(this.file,0o600);
    await fs.mkdir(path.join(this.directory,'skills'),{recursive:true,mode:0o700});
    if (!this.state.seedSkillsInstalled) {
      for (const [name,description,body] of [
        ['daily-brief','Turn scattered priorities into a focused daily brief.','Summarize available context into: priorities, upcoming commitments, blockers, and next actions. Never invent calendar or email access.'],
        ['source-check','Research with evidence and make uncertainty visible.','Use available research tools to verify claims. Prefer original sources, include source URLs, and label assumptions. If tools are unavailable, explain what could not be checked.']
      ]) {
        const content = `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`;
        await fs.mkdir(path.join(this.directory,'skills',name),{recursive:true,mode:0o700});
        await atomicWrite(path.join(this.directory,'skills',name,'SKILL.md'),content);
        if(!this.state.skills.some(s=>s.id===name))this.state.skills.push({id:name,name,description,source:'local',createdAt:now(),size:Buffer.byteLength(content),resourceCount:0,fileCount:1,files:['SKILL.md']});
      }
      // New workspaces ship the local product guide with Ops. Existing workspaces are untouched.
      if(this.state.onboarding?.version===1) {
        const entry=tupiesProductBundles()[0],manifest=skillPackageManifest(entry.files);
        for(const file of entry.files) {
          const target=path.join(this.directory,'skills',entry.name,file.path);
          await fs.mkdir(path.dirname(target),{recursive:true,mode:0o700});
          await atomicWrite(target,file.data);
        }
        this.state.skills.push({id:entry.name,name:entry.name,title:entry.title,description:entry.description,source:'catalog',provenance:{source:'tupies',catalogId:entry.catalogId,version:entry.version,digest:manifest.digest},catalogId:entry.catalogId,version:entry.version,catalogVersion:entry.version,catalogSource:'tupies',immutable:true,trustedCatalog:true,requiredGroups:[],license:entry.license,packageDigest:manifest.digest,fileHashes:manifest.fileHashes,fileSizes:manifest.fileSizes,createdAt:now(),size:entry.files.reduce((n,file)=>n+file.data.length,0),resourceCount:entry.files.length-1,fileCount:entry.files.length,files:entry.files.map(file=>file.path)});
        const ops=this.state.bots.find(bot=>bot.starterTemplate==='ops');if(ops)ops.skills=[entry.name];
      }
      this.state.seedSkillsInstalled = true;
      await this.save();
    }
    await this.save();
    return this;
  }
  #spareSnapshot;
  /** The committed bytes double as the rollback point, so a mutation never has to deep-copy the whole state first. */
  async save() {
    const spare=this.#spareSnapshot;
    this.#spareSnapshot=undefined;
    const {data,cache} = this.saved?.length >= 1_000_000
      ? encodeState(this.state,this.encodingCache,spare)
      : {data:Buffer.from(JSON.stringify(this.state,null,2))};
    await atomicWrite(this.file,data);
    // Keep at most one spare allocation, never the active rollback buffer.
    if (cache && this.encodingCache) this.#spareSnapshot=Buffer.from(this.saved.buffer);
    this.saved=data;
    this.encodingCache=cache;
  }
  /** Applies fn and commits it. `local: true` marks run-progress-only changes that hold no replicated documents. */
  async mutate(fn, { local = false, batch } = {}) {
    // Only sibling progress updates from one read phase opt in. Close on any intervening
    // mutation, serialized read or start of execution. All callers wait for the same durable
    // commit and all see the same failure if a callback or the write fails.
    const key=local && batch;
    if (key && this.openBatch?.key === key) {
      const group=this.openBatch;
      const index=group.actions.push(fn)-1;
      return group.operation.then(results=>results[index]);
    }
    const group=key ? {key,actions:[fn]} : null;
    this.openBatch=group;
    const operation = this.queue.then(async () => {
      if (this.openBatch===group) this.openBatch=null;
      try {
        const result=group?[]:await fn(this.state);
        if(group)for (const action of group.actions) result.push(await action(this.state));
        await this.save();
        this.revision++;
        for (const listener of this.commitListeners) listener({ local });
        return result;
      } catch (err) {
        this.state = JSON.parse(this.saved.toString('utf8'));
        this.revision++;
        throw err;
      }
    });
    this.queue = operation.catch(() => {});
    if (group) group.operation=operation;
    return group?operation.then(results=>results[0]):operation;
  }
  /** Runs fn in the mutation queue without saving, so readers never observe a half-applied mutation. */
  serialize(fn) { this.openBatch=null; const operation = this.queue.then(fn); this.queue = operation.catch(() => {}); return operation; }
  onCommit(listener) { this.commitListeners.add(listener); return () => this.commitListeners.delete(listener); }
  seal(value) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm',this.key,iv);
    const encrypted = Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
    return [iv,cipher.getAuthTag(),encrypted].map(b=>b.toString('base64')).join('.');
  }
  unseal(value) {
    if (!value) return '';
    const [iv,tag,encrypted] = value.split('.').map(v=>Buffer.from(v,'base64'));
    // Only the full 128-bit tag that seal() writes is accepted; a truncated tag would weaken the integrity check.
    ensure(iv?.length===12 && tag?.length===16 && encrypted,500,'A stored credential is damaged. Enter it again.');
    const cipher = createDecipheriv('aes-256-gcm',this.key,iv,{authTagLength:16}); cipher.setAuthTag(tag);
    return Buffer.concat([cipher.update(encrypted),cipher.final()]).toString('utf8');
  }
  lastBotMessageAt(botId) {
    const messages=this.state.messages[botId] || [];
    const requests=new Map(messages.filter(message=>message.role==='user' && message.source).map(message=>[message.runId,message]));
    let latest=0;
    for(const message of messages) {
      if(!['user','assistant'].includes(message.role))continue;
      const request=message.role==='assistant'?requests.get(message.runId):message;
      if(skippedRequest(request) || request?.fromBotId || ['delegation','room'].includes(request?.source) || request?.sessionId && request.sessionId!==botId && !request.sessionId.startsWith(`${botId}--chat-`) && request.source!=='routine')continue;
      const at=Date.parse(message.createdAt);if(Number.isFinite(at))latest=Math.max(latest,at);
    }
    return latest?new Date(latest).toISOString():null;
  }
  hasFirstReply() {
    return this.state.bots.some(bot=>{
      const messages=this.state.messages[bot.id]||[];
      const direct=new Set(messages.filter(message=>message.role==='user' && !message.fromBotId && !['delegation','room','routine'].includes(message.source) && (!message.sessionId || message.sessionId===bot.id || message.sessionId.startsWith(`${bot.id}--chat-`))).map(message=>message.runId).filter(Boolean));
      return messages.some(message=>message.role==='assistant' && message.kind!=='progress' && !message.partial && typeof message.content==='string' && message.content.trim() && direct.has(message.runId));
    });
  }
  publicState() {
    const {bots,connections,integrations,channels,routines,skills,activity,rooms} = this.state;
    const runs = Object.fromEntries(Object.entries(this.state.runs).map(([botId,run])=>[botId,{id:run.id,status:run.status,updatedAt:run.updatedAt,...(run.error?{error:run.error}:{}),...(run.pollError?{pollError:run.pollError}:{})}]));
    const roomDrives = Object.fromEntries(Object.entries(this.state.roomDrives).map(([roomId,d])=>[roomId,{id:d.id,status:d.status,currentBotId:d.currentBotId,remaining:d.remaining,updatedAt:d.updatedAt,...(d.error?{error:d.error}:{})}]));
    // Derive recency from the shared transcript, never local run/activity timestamps.
    const botLastMessageAt=Object.fromEntries(bots.map(bot=>[bot.id,this.lastBotMessageAt(bot.id)]));
    return {version:2,onboardingProgress:{firstReply:this.hasFirstReply()},onboarding:this.state.onboarding?{version:1,dismissed:this.state.onboarding.dismissed===true}:null,botTemplates:structuredClone(BOT_TEMPLATES),missions:publicMissions(this.state),missionsAdmission:true,missionEffortProfiles:structuredClone(MISSION_EFFORT_PROFILES),engine:{name:'Tupies Engine',version:'0.5.0',independent:true},settings:{defaultConnectionId:this.state.settings.defaultConnectionId||'',defaultModel:this.state.settings.defaultModel||'',timezone:this.state.settings.timezone||'',auxiliary:this.state.settings.auxiliary?{connectionId:this.state.settings.auxiliary.connectionId||'',model:this.state.settings.auxiliary.model||''}:null},bots,botLastMessageAt,connections:connections.map(({secret,oauthSecret,...c})=>({...c,hasKey:!!secret,hasOAuth:!!oauthSecret})),integrations:integrations.map(integration=>this.integrationPublic(integration)),channels:channels.map(({secret,...channel})=>({...channel,hasToken:!!secret})),routines:routines.map(routine=>routineView(this.state,routine)),skills,activity,runs,rooms,roomDrives};
  }
  /** An integration without its sealed fields: whether each credential is set, plus the non-secret OAuth settings. */
  integrationPublic({secret,oauthSecret,...integration}) { let client=false; if(oauthSecret) try { client=!!JSON.parse(this.unseal(oauthSecret)).client_secret; } catch {} return {...integration,hasKey:!!secret,hasOAuthClientSecret:client,ready:integrationReady({...integration,secret})}; }
  audit(type, title, botId = null, extra = {}) {
    this.state.activity.unshift({id:id('event'),type,title,botId,createdAt:now(),...extra});
    this.state.activity = this.state.activity.slice(0,500);
  }
  redactValue(value) {
    // One synchronous traversal uses one current credential set, including object keys.
    // Rebuild it on the next call so rotations and removals take effect immediately.
    const secrets=this.knownSecrets();
    const visit=item=>{
      if(typeof item==='string')return redactText(item,secrets);
      if(Array.isArray(item))return item.map(visit);
      if(item && typeof item==='object')return Object.fromEntries(Object.entries(item).map(([k,v])=>[redactText(k,secrets),visit(v)]));
      return item;
    };
    return visit(value);
  }
  /** Plaintext of every stored credential, memoized per sealed value. Replaced credentials drop out of the memo on the next call. */
  knownSecrets() {
    const secrets = [], current = new Set();
    for (const c of [...this.state.connections,...(this.state.integrations || []),...(this.state.channels || [])]) {
      for (const [sealed,bundle] of [[c.secret,false],[c.oauthSecret,true]]) {
        if (!sealed) continue;
        current.add(sealed);
        if (!this.secretCache.has(sealed)) {
          let values = [];
          try { const plain = this.unseal(sealed); values = bundle ? Object.entries(JSON.parse(plain)).filter(([key,value])=>/token|secret/i.test(key) && typeof value==='string' && value).map(([,value])=>value) : plain ? [plain] : []; } catch {}
          this.secretCache.set(sealed,values);
        }
        secrets.push(...this.secretCache.get(sealed));
      }
    }
    if (this.secretCache.size > current.size) for (const sealed of this.secretCache.keys()) if (!current.has(sealed)) this.secretCache.delete(sealed);
    return secrets;
  }
  redact(value) { return redactText(value,this.knownSecrets()); }
}

export function parseSkill(content) {
  string(content,'SKILL.md',100_000);
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  ensure(match,400,'SKILL.md must start with YAML frontmatter containing name and description.');
  const extract = key => {
    const lines=match[1].split(/\r?\n/),matches=lines.map((line,index)=>({match:line.match(new RegExp(`^${key}:\\s*(.*)$`)),index})).filter(item=>item.match);
    ensure(matches.length<=1,400,`Skill ${key} appears more than once.`);if(!matches.length)return undefined;
    const {match:field,index}=matches[0],value=field[1].trim();
    if(/^[>|][+-]?$/.test(value)) {
      const block=[];for(let i=index+1;i<lines.length;i++){if(lines[i] && !/^\s/.test(lines[i]))break;block.push(lines[i].trim());}
      return block.join(value[0]==='>'?' ':'\n').trim();
    }
    if(value.startsWith("'") && value.endsWith("'"))return value.slice(1,-1).replace(/''/g,"'");
    if(value.startsWith('"') && value.endsWith('"')){try{return JSON.parse(value);}catch{ensure(false,400,`Skill ${key} has invalid quoted text.`);}}
    const comment=value.search(/\s#/);
    return (comment<0?value:value.slice(0,comment)).trim();
  };
  const name = extract('name'), description = extract('description');
  ensure(name && /^[a-z0-9][a-z0-9-]{0,63}$/.test(name),400,'Skill name must be a lowercase slug of up to 64 characters.');
  ensure(description && description.length <= 1024,400,'Skill description must contain 1–1024 characters.');
  return {id:name,name,description};
}

export function parseSkillPackage(input) {
  let files;
  if (Object.hasOwn(input,'files')) {
    ensure(!Object.hasOwn(input,'content'),400,'Provide either content or files, not both.');
    ensure(Array.isArray(input.files) && input.files.length>=1 && input.files.length<=100,400,'A skill package must contain 1–100 files.');
    const seen=new Set();let total=0;
    files=input.files.map(file=>{
      ensure(file && typeof file==='object' && !Array.isArray(file),400,'Each skill file must be an object.');
      const filePath=string(file.path,'File path',240);
      ensure(!filePath.startsWith('/') && !/^[a-zA-Z]:/.test(filePath) && !/[\\\x00-\x1f\x7f]/.test(filePath) && filePath.split('/').every(part=>part && part!=='.' && part!=='..'),400,'Skill file paths must be safe relative paths.');
      ensure(!seen.has(filePath),400,'Skill package contains duplicate file paths.');seen.add(filePath);
      ensure(typeof file.contentBase64==='string' && file.contentBase64.length<=6_700_000 && file.contentBase64.length%4===0 && !/[^A-Za-z0-9+/=]/.test(file.contentBase64),400,'Skill files must use canonical padded base64.');
      const data=Buffer.from(file.contentBase64,'base64');
      ensure(data.toString('base64')===file.contentBase64,400,'Skill files must use canonical padded base64.');
      total+=data.length;ensure(total<=5_000_000,413,'Skill package exceeds the 5 MB decoded limit.');
      return {path:filePath,data};
    });
    ensure(seen.has('SKILL.md'),400,'Skill package needs SKILL.md at its root.');
    // A file cannot also be a parent directory of another file.
    for(const filePath of seen){const segments=filePath.split('/');segments.pop();while(segments.length){ensure(!seen.has(segments.join('/')),400,'A skill file conflicts with a directory path.');segments.pop();}}
  } else {
    const content=input.content;string(content,'SKILL.md',100_000);
    files=[{path:'SKILL.md',data:Buffer.from(content,'utf8')}];
  }
  const root=files.find(file=>file.path==='SKILL.md');let content;
  try {content=new TextDecoder('utf-8',{fatal:true}).decode(root.data);}catch{ensure(false,400,'SKILL.md must contain valid UTF-8 text.');}
  const skill=parseSkill(content);
  return {skill:{...skill,source:'local',createdAt:now(),size:files.reduce((sum,file)=>sum+file.data.length,0),resourceCount:files.length-1,fileCount:files.length,files:files.map(file=>file.path)},files,content};
}
