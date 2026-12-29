# Routines, saved steps and autonomous recovery

This page describes **autonomous-work-20261030**, which supersedes the earlier fixed-budget, explicit-Continue routine behavior. Native Apple apps and the Mac bundled fallback have separate versions. See [verification](verification.md) and `PROJECT_CONTEXT.md` for exact release evidence and installation status.

A routine runs a self-contained task on its assigned bot. Ask a bot with Routines enabled to create or change one, or open **Routines** in the app. Bot-created routines and changes require approval of the exact configuration. A paused routine can still be started with **Run now**. Automatic schedules run only on the home engine while it is online; missed-run policy remains **once** or **skip**. Every scheduled occurrence starts a fresh run in the routine's own conversation lane, with the previous successful output supplied as background.

## Choose what reaches your chat

Open **Routines** from the navigation bar, a bot’s chat menu or its profile. Filter by bot, schedule, delivery mode or last result. **History** shows each outcome and the usage reported by the Engine that ran it.

- **Watch a topic** prepares a daily public research task. Choose a bot with Web access and describe the changes you care about. It compares current observations with the last delivered result when available. The bot judges relevance and can spend tokens even when it sends nothing.
- **Track a JSON feed** checks a small public HTTPS feed. Enter a list field such as `items`, or leave it blank for an array at the root. Choose a stable unique ID field. Use strings for large numeric IDs. The first run considers existing entries. Each batch contains up to 10 unseen IDs. Editing an item without changing its ID does not make it new. The optional bot filter applies after this check.

Both templates open an editable draft for 08:00 daily. Check the time zone, sources and tools before saving. Without Web access the draft starts paused. A template grants no access. Keep secrets out of saved URLs.

Turn on **Only message me about changes** to let a bot finish a successful check quietly. **Skipped** means nothing qualified for delivery. There is no final chat message, unread badge or completion push. A fresh observation and an explicit, complete no-update decision are required. A blank provider response, refused action, failed check or unfinished plan cannot serve as that decision. Technical failures stay visible. A time slot missed while the Engine was offline is counted separately.

For older routines, Tupies recognizes some explicit instructions to stay silent when nothing changes. Set the switch yourself to override that interpretation. The current bot, model and reasoning settings still apply.

## How repeated checks start

A bot with Memory can start a repeated check with a short list of tool definitions it recently used on the same routine. This can save a few steps spent looking up tools. In the bot’s run history, open the context details to see how many definitions and service schemas were available on the last step.

Tupies looks back through up to four successful checks with matching instructions, model and tool settings. It checks each suggested service schema against the current local catalog. A failed check interrupts the sequence. A changed setup, a full context or a request for the full tool group can remove the shortcut. Small model windows, Maximum context and routines with saved steps use ordinary discovery.

The list contains no earlier call arguments, results or approvals. The bot still needs to check the source. It can always look up other tools that it has permission to use.

## Work until done

**Advanced execution → Execution** defaults to **Work until done** (`limits.mode:"autonomous"`). The same default applies to ordinary chat tasks. Autonomous work has no lifetime time, model-turn or tool-call cap. Old numeric settings such as 30 minutes / 50 turns / 200 tool calls do not silently select a bounded run.

Choose **Use explicit limits** (`limits.mode:"bounded"`) only when a task should stop at a chosen budget:

| Budget | Bounded-mode default | Allowed values |
| --- | --- | --- |
| Active execution time | 30 minutes | 1–120 whole minutes |
| Model turns | 50 | 1–200 |
| Tool calls | 200 | 1–1000 |

These settings govern execution, not permissions. Exact owner approval and interactive-answer waits pause a bounded task's timers; those waits still expire. Waiting for a teammate also pauses the parent’s active budget while the child keeps its own budget. **Stop** remains available and cancels active work and children. Individual tools, context size, outputs, checkpoint storage and concurrent work retain their bounds.

A model turn is one request to the model; it can propose several tool calls. The visible plan is a separate checklist: “2 of 3 steps done” does not prove that a file was saved. Autonomous work repairs unfinished plan steps or failed declared checks before finishing. Repeated unchanged work is a real blocker: the default detector stops when the same observed work recurs four times within a rolling window of twelve observations, rather than after a fixed number of useful steps.

## Repair a required teammate result

A required delegation returns an engine-owned `deliverable.id`. If it is partial, the bot uses `delegate_task` with that `deliverableId`, the original `botId` and concrete correction instructions in `task`. The original expected result remains binding even if the correction uses different wording. The tool and completion feedback include the exact repair arguments; a completed plan alone is never acceptance evidence.

Each attempt keeps its own result and verification. A verified repair can close the current requirement while its earlier partial receipt remains unchanged. Original declared file checks cannot be weakened; denied and uncertain exact actions remain blocked. Accepted child files are checked again before the parent finishes. A teammate outcome check referencing the original call can pass only through that same requirement’s verified child lineage. Different bots, other tasks and fabricated call IDs cannot certify it. Startup never substitutes an old cached partial reply for actual repair work. Historical failed runs are not rewritten or automatically replayed by this fix.

## Recover automatically

An individual model attempt retains separate defaults of 15 minutes total and five minutes without incoming response data. Streaming data refreshes inactivity, not the total timer. In autonomous mode, a trusted transient provider failure retries the model attempt in the same task with the original model, reasoning and capability snapshot. Backoff starts at two seconds and grows to five minutes, with no retry-count deadline. The engine does not repeat completed tools to retry the model request. Authentication refusals, invalid requests and unknown action outcomes require the appropriate correction or inspection.

The chat and routine history show **Auto-recovering** while waiting or recovering, and **Needs attention** when work cannot progress. There is no Continue button or separate execution-continuation approval. New actions keep their ordinary exact approval requirements. Web reads and other tools retain their own deadlines; a failed source is not evidence that nothing changed.

After startup initializes the process, browser and coding managers, the engine can recover an interrupted direct owner chat or routine from a matching schema-version-2, engine-owned autonomous checkpoint. It keeps the same run ID and original inference snapshot. It rechecks task/configuration, bot permissions and provider destination/account identity before execution. Historical failed tasks, old checkpoints and replaced tasks are not automatically resurrected. **Stop** commits cancellation before aborting work, so a restart cannot turn a stopped task into recovery.

Checkpoints retain bounded redacted progress and completed-effect evidence on the executing engine. An exact completed file action is reused only after checking current file bytes; saved final reports are checked again before completion. A lost acknowledgement or unknown mutation outcome blocks automatic recovery until the actual destination is inspected. Old approvals and expired process/browser handles never become execution authority. A compatibility resume API remains available for eligible local routine checkpoints; ordinary operation recovers automatically.

Checkpoint storage is bounded and can be pruned; recovery is available only while the necessary engine-local evidence remains. Checkpoints and seen-item cursors never sync. Shared history and results on another engine neither supply a checkpoint nor authorize execution.

## Save repeated preparation once

For stable collection work, a saved procedure avoids asking the model to reconstruct every mechanical step on every run. In **Advanced execution → Saved preparation and reports**, enter a version 1 workflow JSON, or ask the bot to prepare one for exact approval. Leave it empty for an ordinary agent task. Existing routines remain ordinary agent tasks until explicitly changed; there is no automatic conversion of prior chats into runnable code.

The procedure supports four operations:

| Operation | Work performed |
| --- | --- |
| `fetch` | Read a fixed public HTTPS text URL through the bot's normal `http_fetch` tool. |
| `read` | Read a fixed relative private-workspace path through `workspace_read`. A truncated read fails explicitly. |
| `json` | Parse text from an earlier result; `path:"text"` selects a fetch body and `path:"content"` a workspace read. |
| `select` | Select previously unseen objects from an earlier array using a stable item key. |

For a feed shaped as `{"items":[{"id":"release-1","title":"New release"}]}`, this example prepares new candidates for the bot:

```json
{
  "version": 1,
  "mode": "agent",
  "steps": [
    {"id": "feed", "op": "fetch", "url": "https://example.com/feed.json"},
    {"id": "parsed", "op": "json", "from": "feed", "path": "text"},
    {"id": "fresh", "op": "select", "from": "parsed", "path": "items", "key": "id", "limit": 25}
  ],
  "skipIfEmpty": "fresh",
  "context": "Assess the reliability, novelty and usefulness of {{fresh}}"
}
```

`example.com/feed.json` is a placeholder; replace it with an accessible JSON source that has the expected fields. The routine's normal `prompt` still specifies the real task, evidence requirements and destination. Fetch/read targets are fixed configuration, not templates chosen from source content. Public-network, private-path, tool-group and approval checks remain in the engine.

In `mode:"agent"`, prepared data enters the ordinary agent loop as untrusted evidence. Use the model for assessing meaning, reliability and useful recommendations. With `skipIfEmpty`, an empty selection skips the model and ends as **Skipped**. Supply an explicit nonempty `emptyReport` to send a fixed status message instead. Turning on change-only delivery suppresses that report. An HTTP error, malformed JSON or blocked source fails the check.

In `mode:"report"`, the engine renders `report`, such as `"New records: {{fresh}}"`, without a model or provider connection. Templates only insert bounded text/JSON from named results; they cannot execute expressions. Optional `savePath`, for example `"reports/releases.md"`, saves the final output through ordinary `workspace_write`. Strict policy and protected Git/automatic-execution paths still require approval of the exact path and bytes. An unchanged skipped run does not overwrite a previously saved report.

Seen-item markers commit after a successful check and any required report save. A successful decision that new items are irrelevant also consumes their IDs. Failed analysis or saving does not consume the candidates. Items beyond `select.limit` remain eligible for later runs. The engine keeps up to 2000 recent key hashes per select step; this bounded cursor is not a permanent archive. Changing the saved workflow invalidates its cursor.

Workflows allow up to 16 steps, 1000 source items and 100 selected items per select step, with 64 KiB of combined results. Oversize or truncated data fails instead of silently losing items. A JSON step referring to a saved script uses successful stdout when its path is empty. Fetch/read steps cannot select executable code or tools from source content. Open-ended research, changing page layouts, authentication and CAPTCHA still need the appropriate agent/browser workflow.

## Pre-approve exact commands

A routine can carry exact terminal commands that run unattended: `routines_create`/`routines_update` (or the owner routine API) accept `commands: ["npm run report", …]`, up to 20. The approval card lists every command and the owner approves them; Approve for me never decides this. Dangerous commands (deletion, pushes, publishing, sends, privilege and the rest of the classifier's list) are refused and always ask at run time. In a run of that routine a `terminal` call with the identical command string runs without asking; any other command follows the bot's normal policy and allowlist. Changing the routine's bot drops its pre-approvals. See [Terminal, code snippets and command approval](terminal.md).

## Vault report

A report workflow can use a built-in report step for a public on-chain vault, with a fixed `vault` address and one to four distinct public `wallets`. The Engine sends a separate vault-details request for each wallet to the exchange's public API over HTTPS, with redirects disabled. The step uses the bot’s Web capability and ordinary Web POST review policy. It does not run shell code or send credentials.

The step provides `observedAt`, `positions` with masked wallet labels, and `total`. Each row supplies `equity` (Your Deposits), `pnl` (current participation) and `allTimePnl` from the wallet’s verified follower state. Values are formatted in USDC to two decimals, with totals rounded after addition. A failed request, missing position or mismatched identity stops the report.

## Reuse a registered script

The bot profile's **Scripts → Use in routine** opens an unsaved, paused routine preset for that exact registered revision. Review the literal argument list and save the routine. The saved step is `{ "id":"script", "op":"script", "scriptId":"summarize-expenses", "digest":"<exact 64-character digest from Scripts>", "args":[], "timeoutMs":120000 }`. The digest above is a placeholder; use the inspected actual version. A changed or incomplete source package is refused before dispatch and needs review and registration before updating the routine.

Each occurrence calls `scripts_run` through the same task, tool-capability and exact owner-approval path. Saving a schedule does not grant unattended recurring code execution. The bot needs Files and Terminal; missing access is not enabled automatically. The result includes the real process status, exit code, redacted `stdout` and `stderr`, timeout and truncation flags. Only successful, complete output can feed later JSON/select steps or an agent/model-free report. Refer to `{{script.stdout}}` for just the text output. Failed, stopped, timed-out or truncated execution does not become a successful preparation result.

The existing checkpoint rules retain successful preparation steps for that task. Recovery never blindly repeats an uncertain command; a later scheduled occurrence is a new run and needs its own approval. See [Workspaces and scripts](workspaces.md) for package naming, source manifests, dependency and sync boundaries.

## Optional daily brief from the chief of staff

**Settings → Chief of staff** has an **Add a daily brief** button. It creates one ordinary routine on the chief of staff bot: "Daily brief", every day at 08:30 in the workspace time zone, enabled. Nothing is created until you press it, and pressing it again returns the existing routine instead of a second one (`POST /api/settings/chief-of-staff/brief`, owner session and CSRF token as for every owner route). Edit, pause or delete it like any routine; the settings row then reads "Daily brief is on · every day at 08:30 · Edit".

Each morning the bot calls the read-only `team_activity` tool for the last 24 hours and writes at most ten lines: what finished, what failed and why, what waits for you and what it suggests next. When nothing happened and nothing waits it answers with the single line "Nothing to report since yesterday." The tool is available in this routine because it is the chief of staff's own routine; it grants nothing and cannot act on other bots.

## Research behind the design

- [Windmill AI Flow Chat](https://www.windmill.dev/docs/flows/ai_flows) builds reusable scripts, loops and branches from a natural-language request. This supports preparing a stable procedure once while retaining model reasoning where the task needs it.
- [n8n execution configuration](https://docs.n8n.io/hosting/configuration/environment-variables/executions/) separates workflow duration from the HTTP timeout of AI nodes. Tupies likewise separates task budgets, individual model-response limits and tool deadlines; its defaults are its own.
- [LangGraph checkpointers](https://docs.langchain.com/oss/python/langgraph/checkpointers) retain graph state and completed node results for recovery. Tupies retains its own bounded engine checkpoints and revalidates execution identity before automatic recovery.
- [Temporal activity idempotency](https://docs.temporal.io/activity-definition) explains why an action can complete before its acknowledgement is lost, making a blind retry unsafe. Tupies blocks continuation when a mutation has an uncertain outcome.

These are design references, not a claim of feature or reliability parity. Tupies Engine remains responsible for execution, state and authorization; none of these products is a runtime dependency.
