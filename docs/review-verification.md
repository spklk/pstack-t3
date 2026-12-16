# Verifying what a reviewer actually ran

`verify-review.mjs` answers, per delegated reviewer seat: did the child run on the provider instance and model its role intended, and what can be said about effort? It is standalone (Node only), works for native T3 tool users and [t3call](../t3call.mjs) users, reads only the files you name, and starts no model.

It reports **model verification only**. It never looks at the checkout or the patch (plan section 4); every report says so.

## What is supported

| Child provider | Result |
|---|---|
| Claude (`claude-agent-sdk.query` provider log) | Can be **verified**, through the chain below. Effort stays **insufficient** from the log alone: it records the effort *requested* at `query.open`, never what a run used. Naming the child's native Claude transcript (see below) can verify the **configured** effort per answer. |
| Copilot (`events.jsonl` session) | **Never verified.** Nothing T3 records links a run to a Copilot session id: a Copilot session holds no T3 thread, run or task id, and a brief's text or a session UUID alone could belong to any run. The session is read as an *unbridged observation* (answering models, effort in force at each answer, cleared by an effort-less model change) and reported as such. |
| Codex, others | Unsupported: insufficient. |

Checked on 2026-12-12 using the parent's saved target, the completed task's `task_status` response, native T3 activity pages and the Claude SDK log: model verified (14 answers, one query), effort requested `high` and reported insufficient. A historical Copilot session (10 answers, `gpt-6.2-sol`, effort `xhigh` observed) was insufficient, since its T3 thread and provider log were no longer available and the session names no T3 id. This verifier does not infer a Copilot run-to-session link from a matching brief.

## The chain (Claude)

A positive verdict needs every link, taken from structured records, never from prompt text:

1. **Role intent** (provider instance, model, optional effort) agrees with the **submitted** `delegate_task` target, and with what T3 **accepted** (`providerInstanceId`, `model`, echoed effort option). An omitted effort the role asked for is a mismatch. A requested effort T3 did not echo is insufficient.
2. **T3's run record** (`t3_thread_read`, view `activity`): the thread is the child thread, positions are contiguous from 0 and reach the end of the thread (or an item of a later run), the run `childRunId` is in `recentRuns` and `completed`, on the intended instance, and any `executedModel` agrees.
3. **Native ids bridge run to provider.** T3 items carry `runId` and the SDK's own ids in their `itemId` (`native-item:msg_…`, `native-item:toolu_…`). A log `assistant` message belongs to the run when its `message.id` or a `tool_use` id is one of that run's items. Ids owned by two runs are ambiguous.
4. **Session**: every log record's `providerSessionId` starts with `provider-session:provider-instance:<instance>:thread:<url-encoded child thread id>:`.
5. **Query scope**: answers are scoped to one `query.open` … `result` in a single provider session. Every native message and tool-use id recorded for the run must be present. Every answer in the query must belong to this run, and its successful terminal result must follow the last answer. Two panel seats cannot claim the same run.
6. **Per answer**: each answer's `message.model` must equal the role's model; an answer without a model is insufficient. Every log line must parse.

Any broken link is insufficient; any contradiction is a mismatch (mismatch wins). An axis is `verified` only with positive evidence. Effort is `not requested` when the role names none.

## Native Claude transcript: configured effort (optional)

Claude Code writes `~/.claude/projects/<project dir>/<SDK session id>.jsonl`. The SDK session id is in the provider log (`query.open` `options.sessionId`, or `options.resume` on a resumed run). The transcript's `assistant` records carry the same `message.id` as the provider log, plus `requestId` (`req_…`), `requestRef` (the outgoing `api-request`), `effort` and `perTurnEffort`. The log alone does not record per-answer effort.

What this proves, and no more: the Claude runtime recorded, for each of the run's answers, the effort its request was configured with. It is **not** backend attestation and **not** reasoning used: no response echoes the setting, and `thinking_tokens` ranged 0 to over 11,000 at one `high` setting (adaptive thinking). A real transcript only ever showed `high` everywhere, so it cannot show the runtime overriding a request; the fields were never seen to disagree.

Add `"transcript": "<SDK session id>.jsonl"` to a seat (relative to the seats file, or absolute). The file must be named for the SDK session. Each main-thread answer attributed to the run must match the log's message ID, session and model, and carry one `req_…` ID and one request reference, neither shared with another answer in the run. The reference must resolve to exactly one `api-request` for that session and model. Its `output_config.effort`, the answer's `effort` and its `perTurnEffort` must all agree. Other runs in the file are ignored. A consistently recorded value that differs from the role's is a **mismatch**, including a switch mid-run. Incomplete or contradictory records are **insufficient**. Reports omit message and tool content. Without `transcript`, behaviour is unchanged.

On the [ordinary checkout review](checkout-verification.md#pilot-status), the parent used the original submitted target, completed T3 receipt, activity page and provider log. Adding the native transcript verified configured `high` for all 11 Opus 5.5 answers; omitting it left effort insufficient.

## Obtaining the records

Seat file (`seats.json`), one entry per reviewer:

```json
{ "seats": [ {
  "seat": "adversary-1",
  "role": { "providerInstanceId": "claudeAgent", "model": "claude-opus-5-5", "effort": "high" },
  "delegate": { "args": { "target": { "providerInstanceId": "claudeAgent", "model": "claude-opus-5-5", "options": { "effort": "high" } } },
                "result": { "taskId": "…", "childThreadId": "…", "childRunId": "…", "providerInstanceId": "…", "model": "…", "options": [ ] } },
  "thread": ["thread-p1.json"],
  "log": "events.thread-delegated-task-….log"
} ] }
```

- `delegate.args`: the arguments you passed to `delegate_task` (native: copy them; t3call: its audit file under `$T3CALL_STATE`, default `~/.local/state/t3call`, holds them).
- `delegate.result`: the `task_status` output after the child finished (it has `childRunId`; the `delegate_task` return can predate the run). Reading it marks it delivered, as `task_status` always does.
- `thread`: pages of `t3_thread_read {threadId: <childThreadId>, view: "activity", afterPosition: -1, limit: 100, maxCharsPerItem: 1, runLimit: 50}`, then `afterPosition = nextPosition` while `hasMore`. Save each page as JSON. `maxCharsPerItem: 1` keeps message bodies out of the file. With t3call: `t3call t3_thread_read '<json>' > thread-p1.json`.
- `log`: the event log for that child in T3's provider log directory (`userdata/logs/provider/` under the T3 data directory). Use the file that records this child thread, not another session using the same model. Paths are relative to the seats file or absolute; nothing is globbed or searched.
- Keep seats files and saved pages out of the repo; they carry ids and local paths.

## Running it

```sh
node verify-review.mjs check --seats seats.json [--json]
```

Exit `0` all verified, `1` a mismatch, `3` insufficient evidence only, `2` usage error. Text output never prints log or message content.

### Optional preflight

```sh
node verify-review.mjs preflight --seats seats.json --capabilities caps.json   # saved native orchestrator_capabilities result, or "-" for stdin
node verify-review.mjs preflight --seats seats.json --live                     # one orchestrator_capabilities call through t3call
```

Reads only each seat's `role`. `ok`, `unknown` (model not in the short list, or an effort option the provider has not listed yet; it never warms up) or `unavailable` (instance missing or unable to run children, model or effort value not offered). Exit `0` all ok, `1` unavailable, `3` unknown. A preflight is not execution evidence. No retries, searches or provider changes happen unless you run them.

## Limits

- Transcript effort is the runtime's configured value, never consumption; it needs the transcript the run's SDK session wrote on this machine.
- Only the `role` effort is compared; other options (`agent`, `mode`, …) are not verified.
- `childRunId` must equal a T3 run id from the thread pages. This was confirmed with the completed task's `task_status` return, including after its child thread had been resumed.
- A model other than the role's can be reported by T3 or the log; both are compared, but only the log's per-answer `message.model` is the evidence of what answered.
- Claude sub-agent messages that T3 does not list make the query "unaccounted" and therefore insufficient, by design.
- Logs are read whole; point it at one child's log.
