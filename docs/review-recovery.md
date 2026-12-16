# Recovering an interrupted review

Use T3 history to resume a review without replaying it. The [recovery pilot](#evidence) covered a provider handoff and a later, genuine parent context compaction; neither needed a separate checkpoint.

## Two kinds of stop

| | Explicit pause | Unexpected context loss |
|---|---|---|
| Trigger | The user says pause, stop for now, going offline. Never on "keep going". | Compaction, a provider handoff, a failed or out-of-credit run, a new session. |
| Agent's own branch or worktree | `pause-safely` as upstream: finish or back out of the step, cancel nested subagents, one `wip:` commit, resume note. No push or PR to pause. | Nothing was written at the moment of loss. Pick up from T3 history and the branch. |
| Read-only review of the user's checkout | Write nothing: no `wip:` commit, stash, note file or config. The pause is the parent's last reply naming the snapshot and the next step. | Same as the explicit case: T3 history is the only record. |

A review never commits, stashes or resets in the user's checkout to pause, even if upstream's playbook says to make the work durable. In the user's checkout, the work that must survive is the user's own, and it is already on disk.

## Resume procedure

1. **Find the thread's own history.** Your thread id is `parentThreadId` in `orchestrator_capabilities`. Read it with `t3_thread_read`, `view: "activity"`, newest first, at a small `maxCharsPerItem`. After a provider handoff, the first item of the new run is a `handoff` item listing the covered runs and the ids of omitted items. Read an omitted item by `itemId` only when you need it.
2. **Refuse foreign state.** Resume only from your own thread and child threads whose `parentThreadId` is your thread id. `t3_thread_read` will read any thread id, so T3 itself does not block this. A search hit, another thread's report or a same-titled task is not your review.
3. **Rebuild state from records, not memory:**
   - snapshot: the command record of the last pre-review measurement, with its checkout path, merge base, HEAD and diff digest;
   - seats: the thread's `subagent` items (title, status) and `pendingBackgroundTasks` (task id, child thread id);
   - per seat: the child thread's metadata (`status`, `recentRuns`, `executedModel`, `worktreePath`, `branch`, `parentThreadId`, `pendingRequestCount`) and its `user_input_request` items for a pause question;
   - verdicts and reproductions: your earlier replies and the command records that produced them.
4. **Revalidate before reusing anything.** Re-measure the parent and each seat using the [checkout protocol](checkout-verification.md): same canonical toplevel path, HEAD, frozen merge base and tracked-diff digest; no non-ignored untracked files. Isolate Git from inherited `GIT_*` variables and check `rev-parse --show-toplevel`.
   - Everything matches: keep completed seats' results and continue from the first pending step.
   - Anything differs, or a record is missing: the earlier results are unverified. Report that, and ask before starting a new review. Never silently re-delegate.
5. **Replay nothing.** A seat that is running stays running. A completed seat is not re-run. Do not repeat a `delegate_task`, `t3_thread_send`, PR action, `watch_pull_request` or `schedule_task` from history. T3's handoff item says the same: no foreign tool calls are replayed. Before any new delegation, check the thread's subagent items and `pendingBackgroundTasks` for one already doing that job.
6. **Read results once.** Check thread metadata (`status`, runs) first. Use `task_status` for a completed task that still needs its result delivered; don't poll a running task.
7. **Reply as `session-pickup` asks:** where the previous run stopped, which records were inherited, what was revalidated, the resume point, and anything you redid (ideally nothing).

## Evidence

**Parent compaction, 2026-12-12.** The Copilot session recorded `session.compaction_complete` with `trigger: threshold`, `success: true` and `outcome: applied`. In the same T3 thread, the freeze and an outstanding Claude implementation task precede the `compaction` item; the ordinary checkout reviewer starts after it. The resumed parent recovered the existing task ID and freeze, and independently remeasured the original clean parent at the same commit: the same six files, 74,930 diff bytes and tracked-patch SHA256. No second install, freeze or implementation task was needed. The reviewer's pre-measurement matched before release. This was parent recovery, **not** a paused review seat or a native Claude context crossing compaction.

**Earlier handoff, same date.** A real Codex-to-Copilot handoff preserved earlier thread history. The one-seat checkout pilot took place **after** that handoff. Its records were then retrieved by a separate reader; this shows where to find the fields, not that an in-flight review crossed that handoff.

| Needed on resume | Where T3 keeps it | Retrieved? |
|---|---|---|
| What happened before the boundary | `handoff` item: covered runs, 47 included and 5 omitted items, omitted ids readable by `itemId`. Tool output inside it is truncated. | Yes |
| Frozen base, HEAD, diff digest, checkout paths | The parent's measurement command record, with full command and output. | Yes, verbatim |
| Task and child ids | `pendingBackgroundTasks`, and `subagent` items (`itemId`, `subagentId`) | Yes |
| Seat status, model, checkout | Child thread metadata and `recentRuns` (`executedModel`, `worktreePath`, `branch`, `parentThreadId`) | Yes |
| Pending question released | The child's `user_input_request` item (completed) and the parent's `t3_pending_request` call records | Yes |
| Seat verdict and parent reproduction | The parent's replies and reproduction command records (free text, not structured fields) | Yes, as text |
| The provider's in-context reasoning and native tool state | Not carried. The handoff item says so. | No, by design |

**History is not a live checkout.** After the parent recorded the final measurements, it deliberately removed the disposable parent fixture and reversed the planted patch in the reviewer's worktree. The measurement records were still available. The missing parent fixture and now-empty reviewer diff correctly prevented reuse; neither was evidence of T3 losing data.

**Disposable scratch repositories** (two `git init` repositories, with all exported `GIT_*` variables unset, hooks disabled and toplevels verified):

| Case | Result |
|---|---|
| Explicit pause on an agent branch | One `wip:` commit and a resume note. Tree clean. Pickup found one commit past the base. |
| Read-only review paused over staged and unstaged edits | The user's status and stash list were byte-identical before and after. Revalidation matched, so the review could be reused. |
| User edited the patch while paused | Digest changed: **blocked**. After the user reverted the extra edit, it matched again (content, not history, is compared). |
| New untracked file | **Blocked** (unmeasurable). |
| Unrelated repo, identical patch | Same HEAD SHA *and* same digest (identical content and commit metadata). Only the toplevel path differed: **blocked**. The recorded checkout path is therefore required, not optional. |

## Known gaps

- **Compaction coverage is narrow.** One automatic parent compaction was observed, not an on-demand compaction or one between a reviewer's pre and post gates. A recovery in one thread is not a guarantee that every provider will preserve or follow the pickup instructions.
- **Pause before compaction is manual.** T3 has no pre-compaction hook, so upstream's "compaction trigger" for `pause-safely` cannot fire. Automatic reactivation stays deferred until a supported hook exists.
- **Another thread is blocked only by procedure.** T3 does not block one thread from reading another's history. Step 2 is the guard.
- **Verdicts are free text.** Seat verdicts and reproductions exist only in replies and command output, and a handoff item truncates tool output. Read the original item by `itemId` rather than trusting the handoff summary.
- **Duplicate-request handling is untested.** Do not rely on `clientRequestId` to deduplicate a replay; use step 5 instead.
- **Same-provider resume, not handoff.** The Copilot parent's later runs resumed the same provider session (`sessionStart` with source `resume`). That is native continuity, not evidence about compaction.
