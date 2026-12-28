import test from 'node:test';
import assert from 'node:assert/strict';
import { recallMessages,sessionRead,sessionSearch } from '../lib/history.mjs';

const bot={id:'fixture'},context={bot,sessionId:bot.id,source:'chat',runId:'new'};
const row=(id,content,extra={})=>({id,content,role:'user',source:'chat',runId:'prior'+id,createdAt:`2026-10-${id.padStart(2,'0')}T12:00:00Z`,...extra});
const state=(...messages)=>({messages:{fixture:messages}});
const read=(data,query)=>recallMessages(data,context,query).map(item=>item.messageId);
const first=row('1','My shipping address is Coral Street.');
const update=row('2','Correction: my shipping address is now Lime Avenue instead of Coral Street.',{sessionId:'fixture--chat-abc'});
const question='What is my shipping address?';

test('a short explicit correction can cover an older owner statement without removing manual or historical access',()=>{
  const data=state(first,update);
  assert.deepEqual(read(data,question),['2']);
  for(const query of ['How did my shipping address change?','What was my previous shipping address?','Яка раніше була shipping address?']){
    assert.deepEqual(read(data,query).sort(),['1','2']);
  }
  assert.equal(sessionRead(data,context,{messageId:'1'}).message.content,first.content);
  assert.equal(sessionSearch(data,context,{query:'shipping address'}).results.length,2);
  assert.equal(data.messages.fixture.length,2);
});

test('same-field corrections respect dates, speaker, private and separate lanes, qualification and competing evidence',()=>{
  for(const change of [{role:'assistant'},{fromBotId:'someone'},{source:'delegation'},{source:'room',sessionId:'fixture--room-abc'},
    {createdAt:first.createdAt},{createdAt:undefined},{createdAt:'not a date'},{messageId:'bad',partial:true},
    {sessionId:'fixture--telegram-abc'},{kind:'progress'},{incomplete:true},{steerStatus:'cancelled'},
    {content:'Should my shipping address be Lime Avenue instead of Coral Street?'},
    {content:'Correction: my shipping address is Lime Avenue.'},
    {content:'Correction: replace the shipping address for Coconut Street with Lime Avenue instead of Balsa Street.'},
    {content:'Correction: my shipping address is Lime Avenue instead of Coral Street. '+('Long evidence. '.repeat(30))}]){
    assert.ok(read(state(first,{...update,...change}),question).includes('1'),JSON.stringify(change));
  }
  for(const prior of ['My shipping address is Coral Street. Keep the amber code.','Never use Coral Street as my shipping address.','My shipping address is Coral Street 7.']){
    assert.ok(read(state({...first,content:prior},update),question).includes('1'),prior);
  }
  for(const [prior,current] of [
    ['My shipping address is Coral Street A.','Correction: my shipping address is Lime Avenue instead of Coral Street B.'],
    ['My shipping address is Coral Street €8.','Correction: my shipping address is Lime Avenue instead of Coral Street $8.'],
  ])assert.ok(read(state(row('1',prior),row('2',current)),question).includes('1'));
  const ordinary=row('3','My shipping address also accepts weekend deliveries.');
  assert.ok(read(state(first,update,ordinary),question).includes('3'));
});

test('a superseding owner message works across languages while preserving the original on historical queries',()=>{
  for(const [prior,current,query,historical] of [
    ['Бюджет проєкту Альфа 850 грн.','Уточнення: бюджет проєкту Альфа тепер 920 грн замість 850 грн.','Який бюджет проєкту Альфа?','Який попередній бюджет проєкту Альфа?'],
    ['Limit projektu Opal to 74 PLN.','Korekta: limit projektu Opal to 85 PLN zamiast 74 PLN.','Jaki jest limit projektu Opal?','Jaki był poprzedni limit projektu Opal?'],
    ['Бюджет встречи Арка 32 евро.','Поправка: бюджет встречи Арка 45 евро вместо 32 евро.','Какой бюджет встречи Арка?','Какой был прежний бюджет встречи Арка?'],
  ]){
    const data=state(row('1',prior),row('2',current));
    assert.deepEqual(read(data,query),['2'],query);
    assert.deepEqual(read(data,historical).sort(),['1','2'],historical);
  }
});

test('a project name alone is weaker than an independent match for the requested topic',()=>{
  const notes=Array.from({length:28},(_,i)=>row(String(3+i),'Water the orchard every morning at sunrise. '+i));
  const data=state(row('1','Rivergate shipping budget is EUR 7200.'),row('2','Rivergate launch deadline is the end of May.'),...notes);
  for(const [query,id] of [['Бюджет Rivergate','1'],['Koszt Rivergate','1'],['Срок Rivergate','2'],['Дедлайн Rivergate','2']])
    assert.deepEqual(read(data,query),[id],query);
  assert.deepEqual(read(data,'Rivergate budget and launch deadline').sort(),['1','2']);
  assert.deepEqual(read(data,'Rivergate').sort(),['1','2']);
});
