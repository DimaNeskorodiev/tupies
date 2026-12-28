// Some MCP servers put one pretty-printed JSON document in a text block. Sending
// many escaped pages hides even a short record's identifiers and closing fields.
// A preview is optional. The original, redacted wire result remains available.
function roundTrips(source,compact) {
  let index=0,quoted=false,escaped=false;
  for(const char of source) {
    if(!quoted && (char===' ' || char==='\n' || char==='\r' || char==='\t'))continue;
    if(!compact.startsWith(char,index))return false;
    index+=char.length;
    if(escaped)escaped=false;
    else if(char==='\\')escaped=true;
    else if(char==='"')quoted=!quoted;
  }
  return index===compact.length;
}

export function integrationJSON(source,redact) {
  try {
    const result=JSON.parse(source);
    if(!result || typeof result!=='object' || result.error || result.isError || result.ok===false)return;
    let text=source;
    if(Array.isArray(result.content) && result.content.some(item=>item?.type==='text')) {
      // Do not discard another block, attachment or metadata accompanying this result.
      const [item]=result.content;
      if(result.content.length!==1 || item?.type!=='text' || typeof item.text!=='string' ||
        Object.keys(result).some(key=>key!=='content' && !(key==='isError' && result.isError===false)) ||
        Object.keys(item).some(key=>!['type','text'].includes(key)))return;
      text=item.text;
    }
    const value=text===source?result:JSON.parse(text);
    // Keep the ordinary raw paging path for duplicate keys, rounded numeric ids and non-canonical escapes.
    if(!value || typeof value!=='object' || !roundTrips(text,JSON.stringify(value)))return;
    return redact(value);
  } catch { return; }
}

export function integrationPreview(value) {
  // Bound both the fanout and output, even for many tiny or deeply nested values.
  const omissions=[];
  let budget=6400,nodes=0;
  function sample(input,path,depth) {
    if(++nodes>150 || budget<0 || depth>5){omissions.push(path);return null;}
    if(typeof input==='string') {
      const size=Math.max(0,Math.min(input.length,budget,420));
      if(input.length>size)omissions.push(path);
      budget-=size;
      return input.slice(0,size);
    }
    if(!input || typeof input!=='object')return input;
    const array=Array.isArray(input),out=array?[]:Object.create(null);
    const keys=Object.keys(input);
    for(let i=0;i<keys.length;i++) {
      const key=keys[i];
      if(i>=(array?12:40) || nodes>=150 || budget<=0 || key.length>160){omissions.push(path);break;}
      budget-=key.length;
      out[key]=sample(input[key],path?path+'.'+key:key,depth+1);
    }
    return out;
  }
  const preview=sample(value,'',0);
  return {preview,partial:omissions.length>0,...(omissions.length?{shortenedPaths:omissions.slice(0,16),shortenedCount:omissions.length}:{})};
}

export function selectIntegrationField(value,path) {
  if(typeof path!=='string' || path.length>240)return;
  if(path==='')return value;
  const keys=path.split('.');
  if(keys.length>12)return;
  for(const key of keys) {
    if(!/^[A-Za-z0-9_-]+$/.test(key) || ['__proto__','prototype','constructor'].includes(key) ||
       !value || typeof value!=='object' || !Object.hasOwn(value,key) || Array.isArray(value) && !/^(?:0|[1-9]\d*)$/.test(key))return;
    value=value[key];
  }
  return value;
}
