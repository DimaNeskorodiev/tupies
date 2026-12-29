// A display transcript includes work shown to the owner from other conversations.
// chatSessionId controls where a row is shown. Only the original request's sessionId
// tells us which conversation owns the reply.
const text=row=>typeof row?.content==='string' && !row.partial && !row.incomplete && !row.kind;
const direct=row=>!row.fromBotId && !row.roomId && !row.routineId && !row.missionId &&
  !row.sourceLane && !row.sourceSessionId && (!row.source || row.source==='chat' || row.source==='telegram');

export function ownerRequest(row,botId,sessionId) {
  return row?.role==='user' && text(row) && direct(row) && (row.sessionId || botId)===sessionId &&
    (!row.chatSessionId || row.chatSessionId===sessionId);
}

export function directChatRows(messages,botId,sessionId) {
  const requests=new Map();
  let standalone=botId===sessionId;
  for(const row of messages) {
    if(row?.role!=='user' || row.kind==='answer' || row.kind==='steer')continue;
    const belongs=ownerRequest(row,botId,sessionId);
    if(!belongs)standalone=false;
    // Duplicate request ids cannot establish ownership.
    if(row.runId)requests.set(row.runId,belongs && !requests.has(row.runId));
  }
  return messages.filter(row=>{
    if(row?.role==='user')return ownerRequest(row,botId,sessionId) && (!row.runId || requests.get(row.runId));
    if(row?.role!=='assistant' || !text(row) || !direct(row))return false;
    if(row.sessionId && row.sessionId!==sessionId || row.chatSessionId && row.chatSessionId!==sessionId)return false;
    return row.runId?requests.get(row.runId)===true:standalone && !row.sessionId && !row.chatSessionId;
  });
}

// Older startups may already have copied raw {role,content} pairs. Match the exact
// legacy shape against excluded rows. Do not edit the transcript, reclassify
// compaction summaries or disturb provider/tool history.
export function excludedDisplayText(messages,botId) {
  const allowed=new Set(directChatRows(messages,botId,botId));
  const excluded={user:new Set(),assistant:new Set()};
  for(const row of messages)if(!allowed.has(row) && (row?.role==='user' || row?.role==='assistant'))
    excluded[row.role].add(row.content);
  return excluded;
}
