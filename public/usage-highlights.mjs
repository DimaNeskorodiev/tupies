// Optional display calculations only. No pricing, execution or delivery decisions.
// Keep this pure so Workshop can compare the original and a proposal on synthetic counters.
const count=value=>Number.isSafeInteger(value) && value>=0;

export function usageHighlights(usage) {
  const calls=usage?.modelCalls;
  if(!count(calls) || !calls)return {};
  const highlights={};
  const {inputTokens,cachedTokens,cacheWriteTokens,outputTokens,totalTokens,toolCalls,timing,durationMs}=usage;
  if((usage.unreportedCalls===undefined || usage.unreportedCalls===0) &&
     [inputTokens,cachedTokens,cacheWriteTokens,outputTokens,totalTokens].every(count)) {
    const input=inputTokens+cachedTokens+cacheWriteTokens;
    if(input+outputTokens===totalTokens && input>=250_000)highlights.inputPerCall=Math.round(input/calls);
  }
  const reads=timing?.resultReads;
  if(count(reads) && reads>=4 && count(toolCalls) && reads<=toolCalls)highlights.savedReads=reads;
  if(count(durationMs) && durationMs>=60_000 && timing) {
    const {modelMs,toolMs,waitMs}=timing;
    if([modelMs,toolMs,waitMs].every(count) && modelMs>0 && modelMs<=durationMs && modelMs+toolMs+waitMs<=durationMs+4)
      highlights.modelPercent=Math.round(100*modelMs/durationMs);
  }
  return highlights;
}

if(typeof window!=='undefined')window.StudioUsageHighlights=usageHighlights;
