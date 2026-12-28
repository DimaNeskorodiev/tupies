// The on-disk contract remains one atomic JSON.stringify(state, null, 2) snapshot.
// Avoid re-encoding megabytes of unchanged chat text and archived Missions on each progress event.
// A reference comparison is unsafe: callers can (and do) edit old records in place.
const PARTITIONED = new Set(['conversations','messages','missions']);
const UNCACHEABLE = Symbol('non-JSON value');

function plain(value) {
  return value !== null && typeof value === 'object' && typeof value.toJSON !== 'function' &&
    (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

// Copy the structure, sharing immutable primitive strings. Unusual values still use native JSON.
function snapshot(value) {
  if (value === null || typeof value !== 'object') return value;
  if (!plain(value)) throw UNCACHEABLE;
  if (Array.isArray(value)) return Array.from(value,snapshot);
  const copy = Object.create(null);
  for (const key of Object.keys(value)) copy[key] = snapshot(value[key]);
  return copy;
}

function unchanged(value, saved) {
  if (value === saved) return true;
  if (!saved || typeof saved !== 'object' || !plain(value)) return false;
  if (Array.isArray(value)) {
    if (!Array.isArray(saved) || value.length !== saved.length) return false;
    for (let i=0; i<value.length; i++) if (!unchanged(value[i],saved[i])) return false;
  } else {
    if (Array.isArray(saved)) return false;
    const keys=Object.keys(value), prior=Object.keys(saved);
    if (keys.length !== prior.length) return false;
    for (let i=0; i<keys.length; i++) if (keys[i] !== prior[i] || !unchanged(value[keys[i]],saved[keys[i]])) return false;
  }
  return true;
}

const OPEN=Buffer.from('{\n'), SEP=Buffer.from(',\n'), CLOSE=Buffer.from('\n}'), END_GROUP=Buffer.from('\n  }');

// Strip just the outer object. JSON.stringify still handles all string/number encoding and omission rules.
function property(key,value,nested=false) {
  const json=JSON.stringify({[key]:value},null,2);
  if (json === '{}') return null;
  const text=json.slice(2,-2);
  return Buffer.from(nested ? '  '+text.replaceAll('\n','\n  ') : text);
}

// A busy chat usually grows at its tail. Check every existing record against the
// snapshot first, then join the native array encodings at the two bracket lines.
// JSON string newlines are escaped, so neither boundary can be supplied by text.
function encodedParts(key,value,prior) {
  if (prior && unchanged(value,prior.snapshot)) return {parts:[prior.bytes],capture:()=>prior.snapshot};
  const rows=prior?.snapshot;
  if (Array.isArray(rows) && rows.length && Array.isArray(value) && plain(value) && value.length>rows.length &&
      rows.every((row,index)=>unchanged(value[index],row))) {
    const tail=value.slice(rows.length);
    const suffix=property(key,tail,true);
    const parts=[prior.bytes.subarray(0,prior.bytes.lastIndexOf(10)), SEP, suffix.subarray(suffix.indexOf(10)+1)];
    return {parts,capture:()=>rows.concat(snapshot(tail))};
  }
  const bytes=property(key,value,true);
  return bytes ? {parts:[bytes],capture:()=>snapshot(value)} : null;
}

export function encodeState(state, previous, spare) {
  const cache=new Map(), chunks=[OPEN];
  let length=OPEN.length;
  function add(bytes,separator=false) {
    if (separator) { chunks.push(SEP); length+=SEP.length; }
    chunks.push(bytes); length+=bytes.length;
  }
  for (const [field,group] of Object.entries(state)) {
    if (PARTITIONED.has(field) && plain(group) && !Array.isArray(group)) {
      let count=0;
      const entries=new Map();
      for (const [key,value] of Object.entries(group)) {
        const entry=encodedParts(key,value,previous?.get(field)?.get(key));
        if (!entry) continue;
        if (!count) add(Buffer.from('  '+JSON.stringify(field)+': {\n'),chunks.length>1);
        if (count++) add(SEP);
        const offset=length;
        for (const part of entry.parts) add(part);
        try {
          entries.set(key,{offset,length:length-offset,snapshot:entry.capture()});
        } catch (error) { if (error !== UNCACHEABLE) throw error; }
      }
      if (count) { add(END_GROUP); cache.set(field,entries); continue; }
    }
    const bytes=property(field,group);
    if (bytes) add(bytes,chunks.length>1);
  }
  if (chunks.length===1) return {data:Buffer.from('{}'),cache};
  add(CLOSE);
  // Only recycle an unreferenced *older* snapshot. The current committed bytes (and its
  // cache slices) must stay untouched through the atomic write, including on failure.
  const unit=1024*1024,capacity=Math.ceil(length/unit)*unit;
  const buffer=spare?.length===capacity ? spare : Buffer.allocUnsafeSlow(capacity);
  const data=buffer.subarray(0,length);
  let position=0;
  for (const chunk of chunks) position+=chunk.copy(data,position);
  if (position!==length) throw new Error('Incomplete state encoding.');
  // Point at the committed rollback buffer without keeping another copy of the encoded history.
  for (const entries of cache.values()) for (const entry of entries.values())
    entry.bytes=data.subarray(entry.offset,entry.offset+entry.length);
  return {data,cache};
}
