// Retrieval hints only. These aliases never create facts, grant access or rewrite search results.
// Keep the original words first. A specific project name outranks an inferred synonym.
const concepts=[
  ['budget','cost','price','pricing','expense','бюджет','вартість','витрат','цена','расход','koszt','budżet'],
  ['deadline','due','launch','delivery','термін','дедлайн','срок','termin'],
  ['customer','client','клієнт','клиент','klient'],
  ['agenda','meeting','appointment','calendar','зустріч','календар','дзвінок','дзвінк','встреч','звонок','звонк','spotkani','kalendarz'],
  ['release','deploy','deployment','rollout','реліз','деплой','релиз','wdrożenie'],
  ['font','typeface','typography','шрифт','типограф','czcionka'],
  ['preference','prefer','favorite','favourite','подобається','вподобан','переваг','предпочтен','preferencj'],
  ['invoice','рахунок','рахунк','счёт','счет','faktur'],
  ['flight','переліт','перельот','рейс','перелёт','перелет'],
  ['trip','travel','подорож','поїздк','путешеств','поездк','podróż','wyjazd'],
  ['hotel','готел','отель','отел'],
  ['reminder','remind','нагад','напомн','przypomn'],
  ['subscription','підписк','подписк','subskrypcj'],
  ['language','мовою','мова','язык','język'],
  ['timezone','часопояс','часовойпояс'],
];
const STOP=new Set(`a about again ahead all an and any are as at be by can could did do does for from go have how i in is it just let me my of on or our please should so tell that the their them then there these this those to we what when where which who with would you your yes continue ok okay sure
і й та але або на із за до від по про для що це як не так ти ми ви він вона вони його її їх мені мене нам цей ця ці той ті був була було були буде може треба будь ласка також ще вже лише тільки коли де хто чи який яка які мій моя мої зроби продовжуй давай ок добре
во что он со его да бы вот от меня еще уже или кто этот когда как для который какой какие мой пожалуйста сделай давай
co jak jaki jaka jakie jest się dla czy proszę`.split(/\s+/));

export const words=value=>(String(value ?? '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter(word=>word.length>1 && !STOP.has(word));
export const relatedWord=(word,term)=>word===term || (word.length>=4 && term.length>=4 && Math.abs(word.length-term.length)<=3 && (word.startsWith(term) || term.startsWith(word)));
const inConcept=(term,stem)=>term===stem || (stem.length>=4 && term.startsWith(stem) && term.length<=stem.length+3);
// A translated term and its aliases are a single topic for history coverage.
export const memoryTopic=word=>concepts.find(group=>group.some(stem=>inConcept(word,stem)))?.[0] || word;
export function memoryTerms(query,{expand=true,topicHints=[]}={}) {
  const raw=String(query ?? '').slice(0,4000);
  const original=[...new Set(words(raw))].slice(0,24);
  if(!expand)return original;
  const groups=concepts.filter(group=>original.some(term=>group.some(stem=>inConcept(term,stem))));
  // "call" alone is ambiguous (an API call is not a calendar event).
  if(original.some(term=>term==='call' || term==='calls') && /\b(?:morning|slot|tomorrow|afternoon|schedule|reschedule|book)\b/i.test(raw))groups.push(concepts[3]);
  const result=new Set([...original,...topicHints.slice(0,6)]);
  for(let i=0;i<16 && result.size<48;i++)for(const group of groups)if(group[i] && result.size<48)result.add(group[i]);
  return [...result];
}

export const expandMemoryQuery=query=>memoryTerms(query).join(' ');

// Only an elliptical follow-up can borrow a topic from the previous request in the same lane.
// A fully specified new subject must not inherit a previous topic just because its query is short.
export function isFollowUp(text) {
  const raw=String(text ?? '').trim().toLowerCase();
  if(!raw || raw.length>400)return false;
  return !memoryTerms(raw,{expand:false}).length ||
    /(?:^|[^\p{L}])(?:continue|same|instead|again|previous|last one|those|as before|go ahead|carry on|продовж\p{L}*|як раніше|так само|попередн\p{L}*|замість|ще раз|тепер це|далі|продолж\p{L}*|как раньше|снова|dalej|kontynuuj)(?!\p{L})/u.test(raw) ||
    /^(?:а (?:як|що|коли|там)|так[,.! ]|and (?:what|when)|what about|how about|да[,.! ])/u.test(raw);
}
export function recallQuery(query,previous='') {
  const raw=String(query ?? '').trim();
  return (previous && isFollowUp(raw)?`${raw}\n${previous}`:raw).slice(0,4000);
}

// A reusable score for already scoped background. Repeated aliases count at most once per body word.
export function memoryRanker(query,topicHints=[]) {
  const exact=Array.isArray(query)?query:memoryTerms(query,{expand:false}),expanded=Array.isArray(query)?query:memoryTerms(query,{topicHints});
  const literal=new Set(exact),groups=new Map();
  for(const term of expanded){
    const prefix=term.slice(0,4);
    if(!groups.has(prefix))groups.set(prefix,[]);
    groups.get(prefix).push(term);
  }
  return text=>{
    if(!expanded.length)return 0;
    const matches=new Map();
    for(const word of new Set(words(String(text ?? '').slice(0,8000)))) {
      if(literal.has(word)){matches.set(word,3);continue;}
      for(const term of groups.get(word.slice(0,4)) || [])if(relatedWord(word,term)) {
        const weight=literal.has(term)?2:1;
        matches.set(term,Math.max(weight,matches.get(term) || 0));break;
      }
    }
    let score=0;for(const value of matches.values())score+=value;return score;
  };
}
export const memoryScore=(text,query)=>memoryRanker(query)(text);
