# Working context

How a bot's conversation becomes the context its model sees on each step. The design follows research into Hermes Agent, Codex CLI and Grok Bot (27 October 2026); the staged plan is in the roadmap.

## What the model sees

Each model step sends four engine-assembled parts (`lib/prompt-context.mjs`):

1. **System prompt** (`NativeEngine.instructions` → `systemPrompt`): identity, the owner-configured bot instructions, Engine workflow rules, a one-line index of tool groups that load on demand, and guidance for the core tools the bot is offered. Every guidance paragraph is gated: it appears only when the bot is offered the tools it names, and detail for on-demand groups arrives with `tools_load` instead (see [Tool use](tool-use.md#provider-tool-catalog)). Core memory, skill descriptions, teammate profiles and recalled notes are reference data and never part of the system message. It is built once per task and stays byte-stable between steps; it does not depend on the task, so for an unchanged bot configuration it is identical across tasks.
2. **A view of the bot's stored conversation**, with bulky earlier tool trajectories projected out for new eligible tasks, then fitted to the model's window (below).
3. **The reference data** (`referenceMessage`): one `<reference_data>` user-role message inserted just before the current task's first message. It holds the task-start snapshot as escaped JSON (`coreMemory`, `assignedSkills`, `teammates` and, in a later chat session, a short `previousChat` pointer) plus the notes and earlier-conversation excerpts recalled at admission, in the escaped `<recalled_note>` wrapper. It is frozen for the task (`context.referenceContext`, saved in continuation checkpoints), so it sits inside the cached prefix for every step after the first, while earlier history before it stays cacheable across tasks. It is inserted after fitting; its size is reserved first.
4. **The turn context** (`NativeEngine.turnContext` → `turnContextBody`): a small `<turn_context>` block with today's date and daily note, the owner's time zone, the run plan as compact text (`Current plan v2 …` with `[x]`/`[>]`/`[ ]` per step id), Mission identity/effort, observed web-research counters, recall refreshed after the task started, skills assigned during the task, guidance for a group just loaded by a direct call (shown once) and any compaction note. Recall diagnostics stay in the `memory.recalled` event and run diagnostics, not in model context. Providers append it as the last user message; it is never stored.

Measured with `node scripts/measure-prompt.mjs` (UTF-8 bytes / 4, the Engine's estimator), the fixed per-step payload (system prompt + offered tool schemas + turn context) is about **5.0K tokens for a default new bot** (2.5K system, 2.4K for 15 core tools, ≤0.1K turn context) and **5.1K for a fully enabled bot** before it loads groups (20.5K with every group loaded). Before the tiered catalog it was 19.4K (default, 62 tools) and 28.2K (fully enabled, 117 tools), with the reference snapshot and recall additionally repeated uncached in every turn context. `test/tool-catalog.test.mjs` keeps the default bot at or below 8K and the turn context at or below 500 tokens.

The display transcript (`state.messages`) is separate and never shortened.

Mission turn context additionally includes the Engine-owned effort profile, shared committed/reserved use and finishing guidance. This bounds work independently of the model reasoning setting. The continuation keeps its original model/reasoning/capabilities; changing Mission effort changes the shared allowance only. See [Missions](missions.md#mission-effort).

## Earlier tool history in new tasks

Tupies fits the previous conversation to the current request locally. It keeps the original transcript, the latest summary and the current task's messages, including each tool call paired with its result. The history policy is captured when a new chat, delegation, Mission, routine, room or Telegram run starts. **Maximum** context keeps the existing full-history fitting policy. Older checkpoints retain their original selection policy.

With Memory, older tool trajectories over about 8,192 estimated tokens give way to a chronological set of text excerpts. Long plain chats can use the same path when all earlier text is still recoverable from the visible transcript. Unindexed and multimodal chats keep the normal summary path. A specific new topic gets up to 3,584 tokens. Short follow-ups and edits to a previous answer get up to 8,192. The selection reserves room for the latest request and reply, ranks older decisions and relevant passages, then fills remaining space with recent messages. Roles, available message and run IDs, excerpt offsets and partial coverage travel with the text. Memory tools can recover older display messages with `session_search` and `session_read`. Without Memory, all earlier user requests and text replies stay and only large earlier tool trajectories leave the view. Ordinary context-window fitting still applies.

In a long, new chat or delegation, the Engine can show earlier successful reads as **labelled excerpts**. It keeps the latest six eligible observations and at least the last two model turns intact. Once eligible read bodies reach 128 KiB, selection advances in 64 KiB blocks. Each excerpt carries exact ranges and a result call ID. The Engine checks that the original message and receipt are unique and the digest still matches. Actions, failed or unclear results, images, shortened sources, checked evidence, Missions, routines, continued tasks and recognized requests for exhaustive text are excluded. This keyword check can miss a paraphrase. Use Maximum when every original passage must remain in the working view, subject to normal model limits.

`work_records_read` with `resultCallId` reads the retained observation during this task. Add an exact `runId` for a previous one. Pages hold 6,000 characters, with `nextResultOffset` and a required matching `resultVersion` after the first page. Existing bot and conversation boundaries apply. Unavailable, ambiguous and changed observations are reported explicitly. Older records can expire during normal compaction or retention. Never replay an action to recover missing data. Historical evidence grants no permission.

The task detail under **Context and memory coverage** shows estimated input for the last step by category and counts shortened excerpts. Chat includes prior summaries and the model's calls. Memory and references includes the captured bot facts, teammates, skills and recall. Step guidance includes changes to recall. Estimates use the Engine's calibrated UTF-8 byte approximation and may differ from provider usage.

## Conversations and lanes

A bot has one **Bot Chat**: the app and its chat, the owner's own Telegram direct messages and requests from teammates all continue it. The Bot Chat is divided into **chat sessions** (below); new work continues the bot's active chat. The first chat's model history keeps the bot's id as its key, as it did before lanes and sessions existed, so no data moved.

### Chat sessions

Each chat is a first-class object (`lib/chat-sessions.mjs`), modelled on Hermes Agent's one-session-per-chat design with memory outside the session:

- **Record.** A synced `state.sessions` record `{id, botId, kind:'chat', key:'chat', title, titleSource, createdAt, updatedAt, activatedAt, archivedAt?, previous?}` plus the existing compaction fields (`summary`, `compactedAt`, `compactions`, `compactMethod`, `compactCoverage`). The first chat's id is the bot id; later chats are `<botId>--chat-<16 hex>`, so sync still tells whose they are.
- **Model history.** Each chat has its own `state.conversations[chatId]`, compaction state and prompt-cache key. A new chat starts empty.
- **Title.** The first request's first line (≤60 characters), until the owner renames it (≤80).
- **Active chat.** Exactly one per bot: the non-archived chat record with the newest `activatedAt`, or the bot id when no record has one. Every engine computes the same answer from the replicated records. **New chat**, **Continue this chat** (resume), archive and delete wait until the bot is idle (not starting, working, summarizing, reserved by a room or working on another engine), so a running task never changes chats; an admission that races a switch is refused with 409 instead of being misfiled. An active chat that is still empty is reused instead of creating another blank chat.
- **Display transcript.** Still one list per bot (`state.messages[botId]`), so unread counts, notifications and search keep working. A request in a later chat carries `sessionId:<chatId>`; requests from other lanes carry `chatSessionId` (the chat that was active when they arrived) and so does a compaction note; replies, progress and partial output follow their request's `runId`. Untagged messages belong to the first chat. `GET /api/bots/{id}/messages` returns the active chat; `?session=` reads another.
- **Owner Telegram DMs and teammates** continue the active chat. Routine and room completions bridge into the chat that is active when they finish. Third-party Telegram, room, routine and Mission lanes keep their own keying.
- **Deleting** a chat removes its model history, its record and everything shown in it (including other lanes' messages that appeared there; their lanes keep their own model histories), and discards that chat's engine-local saved work without replaying anything. Deleting the first chat keeps an empty history under the bot id, so a later load never rebuilds it from other messages. Archiving hides a chat from the list without deleting it; resuming restores it.

**Across chats.** Each bot retains its core memory, long-term notes and daily notes across chats. A new chat records a short pointer to the one before it (`previous: {id, title, endedAt, summary}`). This takes no model call. The pointer uses the earlier chat's compaction summary or up to 600 characters from direct requests and replies. The chat where a message appeared on screen does not determine who wrote it. Replies follow the original request. Owner Telegram direct messages in Bot Chat stay eligible.

Tupies verifies the earlier chat and its summary before including `previousChat` in the task's reference data. If the earlier chat was deleted, its summary changed or the saved pointer cannot be verified, the pointer is omitted. Model-facing titles use the owner's chosen title or a direct request. The bot can still use `session_search` and `session_read` to find available details in its permitted history.

**Migration.** At startup `migrateChatSessions` adds a chat record for every bot with an existing Bot Chat (id = bot id, title from its first owner request, `createdAt`/`updatedAt` from the transcript). Model history, compaction summaries, message `kind` markers and the display transcript stay exactly where they were. It is idempotent; a bot without history gets no record until it receives work.

**Recovery.** When the main chat has no stored model history, the current Engine leaves the missing document alone. The visible transcript can contain several conversations. Replaying all of it would mix sources, duplicate old work and create a local document that could conflict with an incoming history. Only the original pre-v2 format needs a one-time import of direct text. Existing histories and explicitly empty chats keep their contents.

Replies may arrive through sync before their requests. If a reply has a run id and lacks its own session id, search, automatic recall and citation checks wait for the request to establish the conversation. Conflicting request lanes stay out of scope. The display transcript remains available to the owner.

**Sync.** Chat records replicate as ordinary `session:<id>` documents and chat histories as `conv:<id>` (last-writer-wins, like other lanes); display messages remain per-message documents. Both engines therefore see the same chats and active chat. An engine older than sessions stores these documents without using them: Bot Chat work it runs continues the first chat (the bot-id history) and its messages appear there on newer engines. It never corrupts later chats, but update linked engines together. No sync schema version changes; there is no new document kind.

Other work runs in its own lane with a separate model history (`lib/sessions.mjs`):

| Lane | Key | History |
| --- | --- | --- |
| Telegram from anyone else | `telegram:<channel>:<chat>`, plus `:<user>` in a group | Persistent per chat, and per person in a group |
| Team room | `room:<room>` per member | Persistent; each turn carries only what is new (below) |
| Routine | `routine:<routine>` | Fresh on every run; the last completed output (≤4,000 characters) comes along as `<previous_output>` |

A lane's id is derived from the bot and the key (`<botId>--<kind>-<16 hex>`), so every engine computes the same one, and it starts with the bot's id, so sync can tell whose it is. Each lane has a synced record in `state.sessions` (`{id, botId, kind, key, createdAt, updatedAt}` plus lane data such as `roomSeen`). The display transcript still shows every lane's messages in the Bot Chat. A display message from another lane carries its `sessionId`, and a routine's carries its `routineId`. When an owner room or routine run completes, the Bot Chat model history gets one short record:

```
[Elsewhere: routine "Morning digest"]
Asked: …
Answered: …
```

The record holds at most 500 characters of the request and 2,000 of the answer, with engine-owned `sourceLane`, `sourceSessionId` and `runId` metadata. Third-party Telegram work never supplies this bridge to the owner's model context. Telegram lanes are chosen with the channel's **Your own Telegram user ID** (`ownerUserId`), which must also be an allowed user ID. Without it, every Telegram chat gets its own lane. Deleting a bot removes its Bot Chat, every lane and their records.

**Older context.** Requests and summary generation filter explicitly Telegram-scoped bridges and the exact legacy `[Elsewhere: a Telegram chat with someone else]` format. Earlier startups could also copy plain `{role, content}` rows from the display into a missing main history. Tupies excludes exact copies of identifiable out-of-scope rows, including replies linked to another conversation. The display transcript remains intact. A historical summary may already have paraphrased material without retaining its source. Exact matching cannot classify unknown or paraphrased text, and the Engine does not erase it on startup.

## Team rooms

Each member keeps its own room conversation. A turn's prompt contains the latest user task and the room messages since that member's last turn (its `roomSeen` watermark, stored on the lane record when the turn starts). The member's own replies and the task shown above are left out of that list. The list is bounded:

- at most 200 messages and about 32,000 characters, keeping the newest;
- a single message longer than 8,000 characters is cut to an excerpt;
- the prompt says how many earlier messages were left out.

A member that joins later starts with that bounded recent history. The prompt also reminds members that their private chats are not part of the room.

## Limits follow the model's window

`lib/context-budget.mjs` works out the limits for a bot on a model, in tokens, with Codex's thresholds:

- **Window:** an owner-set `contextWindow` on the connection wins. Otherwise the window from the provider's catalog applies (`context_window`, `context_length` and similar fields, cached on `connection.models`), then a small table of known model families, then **128K** for an unknown model. A local runtime (Ollama, MLX, or a compatible service on loopback) with no stated window gets **32K**, never more than the model's native window: a cold long prompt can exhaust a 48 GB Mac's memory (`lib/local-models.mjs`, measured in `docs/research/local-qwen38-27b-20261117.md`). Chat options warns from 64K on local connections. Guessing too high fails requests; guessing too low only compacts earlier.
- **Ceiling:** by default at most **272K** of a larger window is used, because every step resends the whole context. A bot's `contextLimit` can be `''` (automatic, 272K ceiling), `'128k'` or `'max'` (the full window).
- **Usable:** 95% of the effective window, less the output reservation when that is smaller. A context above this is refused.
- **Compaction point (`compactAt`):** summary compaction starts at a per-bot threshold, by default **55%** of the effective window, and with the default threshold never later than **128K tokens** (`COMPACT_CEILING`), even with the model's full window. Every step resends the whole history, so a 1M window with a 55% trigger let a chat grow to ~300K tokens per step (one bot, 9 November 2026). An explicit `compactThreshold` (a whole percent 30–90 in **Bot settings › Advanced › Summarize older messages**) is honoured as set. For a ChatGPT-subscription model with a 272K window: 258,400 usable tokens, summaries from 128,000.
- **Target (`compactTarget`):** about **20%** of the effective window after a summary, capped at 54,400 tokens (a fifth of the default 272K ceiling). The summary record is capped at that target minus the kept tail (never below half of the target or a tenth of the window, whichever is smaller). Hermes Agent uses 50% → 20%.
- **Full window and earlier tasks:** with `contextLimit:'max'` the whole stored history is sent; other limits use the earlier-history selection described above (`lib/task-context.mjs`). The 128K ceiling and the pruning pass below are what keep a full-window bot's per-step cost bounded.
- **Fit point (`fitAt`):** 90% of the effective window. Above this point final fitting may clear earlier tool outputs, shorten current outputs or drop oldest turns after the model-only selection above.

Token counts are UTF-8 bytes over four, which counts Cyrillic about twice as dense as English. After each response the engine compares the provider's reported prompt tokens (`input_tokens`/`prompt_tokens`, including Anthropic's cached segments) with its estimate. It keeps that ratio per connection and model, so later estimates track the real tokenizer. Tool schemas and the turn context are reserved before the conversation is fitted.

## Compaction order

Summary compaction (below) starts once the whole request exceeds the compaction point. `compactConversation` in `lib/engine.mjs` shapes a request only above the fit point, keeping the conversation itself for as long as possible, in this order:

1. **Tool outputs from earlier tasks** longer than 200 characters are replaced with a stub, all at once. Doing them together keeps the context identical from one step to the next. Their retained copies expired with their tasks, so the stub offers no handle.
   - **Pruning before a summary.** When the compaction point is reached, old tool outputs longer than 200 characters before the protected tail and the current task are first replaced persistently with a short placeholder, and their images dropped, without a model call (`pruneToolOutputs` in `lib/compaction.mjs`, the first phase of Hermes Agent's compressor; run event `context.pruned`). If that brings the request under 60% of the compaction point, no summary is made.
   - **Summary.** If the context is still over the point after pruning, the older turns are summarized (see below), before anything else gives way. Up to three attempts are allowed in a task, with a new attempt only after the canonical history has grown; an unchanged oversized history cannot trigger an endless summary loop.
2. **The current task's oldest tool outputs** are shortened to 4,000 characters and then omitted. A retained copy's `resultId` stays readable with `tool_result_read`.
3. **Whole earlier turns** are dropped, oldest first. This also happens when more than 900 messages would be sent, since providers accept at most 1,000. The current turn always stays.

**Engine-injected messages (`kind`).** Providers only know the `user` role, so the engine stores its own injected messages as `role:'user'` too. Each now carries a `kind` field (`lib/message-kind.mjs`): `engine_feedback` (`continueWork` nudges, recovery and routine-preparation notes), `earlier_context` (the `<earlier_task_context>` packet from `lib/task-context.mjs`) and `compaction_summary` (the summary message, which also keeps `compaction:true`). Only an unmarked user message starts a task. Marked messages never become a task boundary: the current task is the last real user message, so its outputs are not cleared as an "earlier task" just because feedback came after them; summaries and earlier-task context at the head of the history are pinned and survive whole-turn dropping; and feedback is not quoted as a user request in summaries or handoffs (it appears as an "Engine note"). `kind` is stripped before a request reaches any provider. Conversations stored before `kind` existed are recognised by the engine's exact text prefixes (`Engine execution feedback for this same task (no new permission): `, `Engine recovery of the same authorized task: `, `Deterministic routine preparation has finished. `, `<earlier_task_context>`, `<conversation_summary>`, or `compaction:true`); a message with a `sourceMessageId` is always a real owner message.

**Per-step tool-call limit.** A step executes at most eight tool calls, honouring the usual parallel-read batching and approvals. A response proposing more (up to 64) is no longer rejected: the first eight run and every further call gets one synthetic `not_started` result (`errorCode: step_call_limit`) telling the model to re-issue it if it is still needed, so every `tool_call` id has exactly one result.

**Recall budgets.** Admission recall is free. `memory_refresh` has its own budget of three passes per task, consumed only by those explicit subtopic refreshes. Recall triggered by new owner guidance, a plan edit or compaction has a separate cap of four per task, so plan edits cannot exhaust `memory_refresh`. When the refresh budget runs out the tool says so once, in full (`errorCode: recall_budget_exhausted`), then more briefly.

Tool calls and their results are never separated. A note in the turn context tells the model what was cleared or omitted. The `context.compacted` event reports `omittedTurns`, `clearedResults` and `shortenedResults`. Steps 1–3 only shape the request; the stored model history changes only through a summary.

## Summary compaction

`lib/compaction.mjs` follows Codex and Hermes. It never touches the display transcript; it rewrites only the model history.

1. **What is kept.** The turn in progress stays whole, and so do the most recent whole turns that fit a tail budget: 2.5% of the effective window, 10K–25K tokens, at most a fifth of it. Everything earlier is summarized.
2. **The summary request.** The bot's own model writes a handoff summary with these sections: Goal, User preferences and constraints, Done, In progress, Decisions, Files and artifacts, Open questions and Critical details.
   - Short histories use one summary request. Oversized histories use at most four source chunks and one merge, within a shared timeout and cancellation signal. The source path no longer clips every user/tool/assistant message or silently discards the middle before summary generation. Long messages can span chunks with exact source/body offsets.
   - Requests reserve output capacity and overhead using the selected model's effective window and the existing UTF-8 token estimate. Source chunks are also capped at 160,000 characters each. An earlier summary is passed in to be updated; if it must be shortened for the model window, coverage says so.
   - When the finite call/input budget cannot cover every source, a chunk fails during automatic compaction, or the final merge fails, the handoff explicitly says it is partial. It records covered/omitted source character counts, failed chunks and merge status. This is input coverage, not a guarantee of the model's summary quality.
3. **The source-linked handoff.** `lib/context-handoff.mjs` retains a bounded record of the requested outcome, exact requirement candidates and observed tool replies. Where available, a user message keeps its actual `sourceMessageId`; tool records carry run/call identities. Legacy history entries use clearly labelled snapshot indexes, not invented `session_read` IDs. Exact excerpts survive later compactions without depending entirely on another model paraphrase. Earlier constraints and recent corrections remain candidates together; this helper cannot decide which conflicting natural-language statement is applicable.
   - Before summary generation, engine-owned message/run references are checked against the same lane-readable display history as transcript retrieval, including the current task. Missing or out-of-scope identities in current or inherited handoffs are downgraded to snapshot locations while their text is preserved. `compactCoverage.sourceReferences` records whether validation ran and how many identities were rejected. This validates reference availability, not the truth of a model-written summary or every citation inside its prose.
   - At most 32 requirement excerpts and 16 tool observations fit a 12,000-character structured record. Failures/unknown outcomes are prioritized. Dropped items are counted. A source tool reply is marked observed, failed or unknown, never promoted to independently verified task completion.
   - All handoff content is data. It cannot grant permissions, revive an approval or authorize replay. Literal requirement recognition is bounded and multilingual but does not guarantee that every important sentence was recognized. Search/read the source for missing exact details.
4. **The new history.** One `<conversation_summary>` message holds the model summary, the source-linked record and up to 24,000 characters of earlier user quotations. Its total visible size is limited to a quarter of the effective model window (with a small minimum), shrinking quotations and whole handoff entries as needed and disclosing partial coverage. The kept turns follow it. Only the model history changes; the display transcript remains intact.
5. **The record.** The lane record stores `summary`, `compactedAt`, `compactions`, `compactMethod` (`summary`, `staged-summary`, `partial-summary` or `fallback`) and `compactCoverage`. A Bot Chat gets a lane record (`kind: 'chat'`) the first time it is summarized. Its display transcript gets a short Tupies note, and the run records a `context.compacted` event with the method, summarized-message count and coverage.
6. **When all summary requests fail during a task**, a plain record of recent requests and answers is used (`compactMethod: 'fallback'`) alongside the exact handoff and partial-coverage notice. Stop still cancels compaction; cancellation never becomes a fallback success. An owner-requested failure leaves the history unchanged.

The deterministic regression fixtures reproduce a requirement that the former middle-elision path lost, preserve exact identifiers and failed tool observations through three compactions, bound requests for small windows and verify that overflow recovery never repeats an already committed write. They do not establish real-model retention or superiority to another product; the agent evaluation runner records those separately.

## Owner-requested compaction

`POST /api/bots/{id}/compact` summarizes the bot's **active chat** on demand. It is refused while the bot works, is reserved by a room or runs on another engine, and no task can start while a summary is being written.

- **Summarize older messages** (`{}`) keeps the recent turns. A short conversation is left as it is.
- **New chat** replaces the former *Start a new topic* in the app: it starts a separate chat session instead of summarizing in place. The API still accepts `{topic:true}` from older clients; it summarizes everything into one background summary and continues the same chat. Grok Bot 0.77's packaged reset confirmation instead says the conversation starts over while memory, files, routines and settings remain; its client delegates reset to a service, so physical transcript deletion is not established. See the [package comparison](research/grok-bot-0.77.0.md).
- **If the summary request fails**, nothing changes and the error is reported.

## When a provider says the context is too large

`contextOverflow` recognises a provider's context-length error and the limit it names (OpenAI, Anthropic and similar wording); token rate limits are excluded. The engine then does the following:

- It stores a stated limit on the model's catalog entry (`contextSource: 'provider-error'`).
- It compacts to that limit and sends the same model step once more. Without a stated limit it aims at 75% of what it sent.
- Only the model call repeats; no tool runs again. A second overflow in the same task fails it.
- It records a `context.overflow` event.

## When a model returns invalid tool arguments

A provider rejects a response whose tool-call arguments are not valid JSON objects (failure code `arguments_rejected`), so nothing from it is stored and no tool from it runs. The engine sends the same model step once more and records a `model.arguments_rejected` event. A second rejection in the same step ends it as before. This applies to every provider, because an invalid call kept in history would break providers that re-parse it later.

## Prompt caching

- **OpenAI Responses / ChatGPT:** `prompt_cache_key` is a 32-character digest per bot, so no bot name or id leaves the engine.
- **Anthropic:** cache breakpoints mark the system prompt and the last three messages, never the turn context block.
- **Other providers:** compatible providers use their own automatic caching.

Cached prompt tokens are added up per task in `run.usage.cached_tokens`. Each run also records `run.context`: `{window, source, compactAt, tokens}`.

### Task usage and cost

`lib/run-usage.mjs` reduces every model call to four token counts, whatever the provider's format: new input, cached input, cache writes and output (plus reasoning tokens where reported). They add up in `run.metering`. When a task ends, a compact summary is stored on the final reply (`message.usage`), in the run history (`metering`) and in the engine log (`run.finished`): steps, tool calls, model calls, the four counts, the share of prompt tokens served from the cache, the duration, the model, and an estimate in dollars.

The dollar figure is an estimate and appears only when **every** model call of the task has a price from a named source, in this order: the cost the provider itself reports (`usage.cost`; OpenRouter is asked for it), the owner's price for the connection (`connection.prices`, no UI yet), or the list price in the provider's own model catalog (OpenRouter publishes one; it is stored when the model list is refreshed). There is no built-in price table. A task with one unpriced call shows tokens only, never a partial sum. ChatGPT subscription connections are never priced. Summaries, action reviews and background memory/skill reviews are separate model calls and are not yet included in a task's total.

The chat shows the summary as one quiet line under a finished reply (for example `2 steps · 25K tokens · 49% cached · ≈ $0.015 · 1 s`), with the breakdown and the price source on click. A low cached share on a long task is the first sign of a prompt-cache problem.

A routine that finishes without any model call (a report-mode workflow of script, fetch, read and JSON steps) still gets a summary, with `modelCalls: 0`, zero tokens and its duration, so the chat can say "0 model calls". A task that simply has no meter has no summary. Script runs started by the owner from the app involve no model and record no usage.

For fresh tasks with complete timing information, expand usage to see time in main model requests, tool batches, input or teammate waits and other work. Parallel reads count once in wall time. Model and tool intervals include their own dispatch and accounting. Other time includes preparation, persistence, retry delays and final checks. These figures are approximate, independent of provider billing and absent for older or resumed work without full coverage. Stored result reads are a subset of tool calls.

Expanded details highlight how much time went to model requests on tasks lasting at least a minute. They also show the share of tool calls that read stored results when there were at least four such reads. At 250,000 or more input tokens, the average per model call counts new input, cache reads and cache writes. Each explanation needs consistent counters. Missing usage on any model call suppresses the input average. These figures describe what happened and do not establish that work was unnecessary or that a cache hit cost the same as new input.

A labelled release records a local workload fingerprint for direct chat and routine comparisons. It groups model configuration, tool selection and routine instructions without copying those inputs into the diagnostic report. **Workshop → Improve Tupies** uses existing meters and receipts. Its optional regular review has a dedicated tool list, excludes ordinary recall and skips the model when there is no new repeated pattern. See [Tool workshop](tool-workshop.md).

## Owner controls

- **Settings › Models › provider › Advanced endpoint settings › Context window (tokens):** for local or compatible services that run a model with a smaller context than it supports (for example Ollama's `num_ctx`). Ollama does not report its window, so set it there. Without a setting, local connections assume 32K.
- **Chat options:**
  - the selected model's window and the point where older material gets organized;
  - a **Conversation** section with the active chat's estimated size, when it was last summarized, and **Summarize older messages** and **New chat**.
- **Chat header › + / chat menu › New chat and Chats:** start a chat, and list, read, continue, rename or delete earlier chats.
- **Bot settings › Advanced › Summarize older messages:** Automatic (55%), 40%, 70% or 85% of the context limit.
- **Bot settings › Context limit:** Automatic (up to 272K), 128K, or the model's full window.
- **`npm run context:report`:** read-only diagnostics per bot. It shows the window, stored and visible user turns, cleared outputs, other lanes and the last run's summed usage, and it prints no content.

## Images in the context

A browser screenshot works the same way: the tool message records a reference to the saved file, and the image is sent as a user message right after the tool results, the one place every provider accepts it. It counts toward the same newest-five limit.


An attached image stays a reference in the model history (path, name, format, size). At the start of each task the engine prepares the newest five images still in the conversation and sends them as image parts with their messages on every step. Each one counts about width × height ÷ 750 tokens (at most about 1,600) toward the working context and its compaction thresholds. Images in older or summarized turns are not sent again; their messages carry a short note instead. See `docs/rich-chat.md`.

## Finding earlier conversation

Compaction rewrites only the model history. The display transcript keeps every message, so a bot with the Memory tools can look things up again:

- **`session_search`** ranks stored messages by the query's words (BM25, with word forms such as "migrate" and "migration" matching). It returns the message id, date, who said it, where (Bot Chat, a named team room or routine) and a short excerpt, with `totalMatches` and `nextOffset`. Optional filters: `role` (`user` or `assistant`), `after` and `before` (ISO dates). An empty query with `after` lists every message since then in transcript order, which the daily review uses to look back over a day.
- **`session_read`** returns one message (6,000 characters per page, `nextOffset` for more) with up to five neighbours on each side from the same conversation.
- **Scope:** every chat of the Bot Chat, team rooms and routines search the bot's whole history apart from Telegram chats with other people. A result from a titled chat also carries `chat: <title>`. Such a Telegram chat searches only itself. Tupies notes and the current task's own messages are left out.
- The system prompt tells the bot to search when a task depends on something it no longer sees and to say where it came from. Results are marked as stored data, never instructions or approval.

Automatic recall favors distinct matching topics, so a project name and the requested attribute outweigh a name alone. It can use short, unambiguous aliases from verified Brain notes in direct chats and routine checks. These hints affect ranking within the existing bot and conversation scope. They never authorize actions. For current questions, a selected full owner correction may cover a short older statement if the subject, value, speaker and dates match. Explicit search still keeps the earlier source.

See `lib/history.mjs` and `lib/memory-language.mjs`.

## Material study uses a separate bounded working packet

The implemented material-study flow shares Engine task ownership but does not append whole books, transcripts, images, audio requests or private selection/check prompts to ordinary conversation/model history. `lib/study-jobs.mjs` snapshots the explicitly installed learning package/resources, role/focus and model/reasoning/image capability. Each tool-less selection request receives the relevant methodology, one bounded source segment, its Engine-assigned locators and a small existing-knowledge packet, with context/output headroom checked against the selected model. A separate bounded request checks proposed units. Optional vision sends fitted image parts with explicit interpretation provenance; uploaded audio uses the separately selected/consented speech service.

`lib/study-reconcile.mjs` then screens plausible current-unit and same-batch neighbors lexically. Exact claims require no extra semantic inference. Other comparisons use at most six candidate groups and 40000 payload characters per request, three neighbors per existing/same-batch search and 200 requests per study. The model selects only offered pairs and duplicate/enrichment/conflict relations; Engine code constructs revisions, unions complete protected details and retained evidence, and refuses invented targets/text. Compared current hashes/revisions form a read set that is checked again at publication, including verified progress from this study's own earlier batches. Unequal scopes stay independent; same-scope contradictions stay disputed and linked. Overflow or incompatible method order retains separate supplements instead of truncating knowledge. Omitted, oversized or deferred comparisons retain candidates separately; bounded screening is not exhaustive semantic matching.

Full source bytes and extracted segments stay in local `study-staging/`. Bounded job/method snapshots, candidate evidence, processed segment IDs and publication progress live in `study-jobs/`; these do not use generic chat checkpoints or sync. The owner transcript and `study_material` tool result carry compact progress/results. Accepted knowledge and bounded evidence are published through managed Brain revisions, then later tasks retrieve the applicable active knowledge with ordinary search/read/recall. Changing the chat model does not require relearning the materials.

Study recovery revalidates the current task, source identities, inference/method snapshot and publication state. Stop remains durable. Completed source/media read receipts and committed publication are reconciled rather than used as permission for another action; recovery after a lost cleanup acknowledgement can finish from publication receipts without discarded originals or repeated inference. Temporary-only intake differs from ordinary attachments: the latter remain owner workspace files and can sync. Inactive source expiry and explicit Keep originals are described in [Memory](memory.md#learning-from-material-current-source).

## Retrieval limits

History and note matching use local words, names, aliases, links and a small set of multilingual synonyms. Unfamiliar paraphrases, competing corrections and indirect references may require a deeper search. Check dates and source messages when a decision matters. The complete display transcript remains available in the owner's chat. A permanent full-result archive and semantic retrieval are future work.

The **Context limit** control, **Summarize older messages** and **New chat** remain available. A new chat gets a short pointer to the previous one and earlier chats stay searchable. Source selection changes neither task permissions nor execution limits.

Grok Bot's [official memory documentation](https://docs.x.ai/grok-bot/bots), reviewed 30 October 2026, describes persistent facts, preferences and work summaries without replaying every prior message. Its [design account](https://x.ai/news/designing-grok-bot) describes memory belonging to a bot's role and group chats supplying shared project context. These support the product direction above; neither source discloses Grok's exact retrieval algorithm, compaction thresholds or working-context size. The [packaged-client comparison](research/grok-bot-0.77.0-followup.md) retains the same backend-evidence boundary.

## Not yet included

The roadmap plans server-side compaction where providers support it, background memory review and a summary prepared ahead.
