// A quiet routine is finished. It must release the bot and cannot own any more tools or grants.
export const TERMINAL=new Set(['completed','skipped','failed','cancelled','interrupted','unknown']);
export const isActive=run=>Boolean(run && !TERMINAL.has(run.status));
