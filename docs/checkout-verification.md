# Verifying that reviewers saw the same patch

`verify-checkout.mjs` answers, per delegated reviewer seat: did the child review the same tracked-file snapshot the parent froze? It measures and compares checkouts; you orchestrate the review. The verifier starts no model, calls no T3 tool and retries nothing.

It reports **patch verification only**. Model and effort are verified separately by `verify-review.mjs` ([review-verification.md](review-verification.md)); every report says so. Use the same seat label and task ID in both tools so the two verdicts line up.

## Pilot status

On 2026-12-12 one same-host Claude Sonnet 5.5 child, in a T3-prepared worktree, paused with a pending `AskUserQuestion` after applying the parent fixture's transfer diff.

- The parent obtained `worktreePath` from `t3_thread_read`, measured the child before answering with `t3_pending_request` (`respond`) and again after the child completed.
- Parent and child were both at the same commit, with no non-ignored untracked files. `git diff --binary --full-index --no-ext-diff --no-textconv --no-color <base> --` produced the same SHA256 at both gates.
- The disposable clean parent clone carried one uncommitted planted bug: `>` changed to `>=` in `t3call` validate's maximum check. The reviewer found it. The parent then ran the validator independently: with maximum 5, input 5 succeeds in the original and fails in the patched copy.
- The parent removed only the planted changes after the final measurements.

This first pilot used manual measurements. Reconstructing the one-line change at the recorded commit produced the same 943-byte patch and SHA256 with the shipped encoder.

**Ordinary review with the shipped CLI, 2026-12-12.** A second same-host seat reviewed a committed range with no planted bug and no transfer patch. The parent measured the T3 worktree while its release question was pending, again after the same run completed, and finally remeasured the frozen parent. All three gates matched: six files, 74,930 diff bytes, an identical tracked-patch SHA256, no untracked files. `compare --panel 1` reported **1/1 verified**. The reviewer reported no significant regressions. Separately, [transcript verification](review-verification.md#native-claude-transcript-configured-effort-optional) confirmed Claude Opus 5.5 with configured `high` on all 11 answers. Neither run establishes cross-provider coverage.

## What is measured

All measurements use one canonical encoding (`git-diff-v1`, recorded in `freeze.json`): the pilot's `git diff` flags plus `--no-renames --src-prefix=a/ --dst-prefix=b/ --diff-algorithm=myers --indent-heuristic -U3`, with user, system and global git config ignored and the diff-affecting settings overridden. All `GIT_*` variables are removed from the environment and optional index writes are off, so a measurement writes nothing to a checkout. Only the repository's own `.gitignore` and `info/exclude` count as "ignored"; a global ignore file such as one hiding `.DS_Store` does not.

A seat can only be measured against these facts, all recorded per measurement: the **base** (a full SHA), the **HEAD**, the **SHA256 of the tracked diff from the base through the working tree** (staged and unstaged edits both included, index state irrelevant), and **non-ignored untracked files**. A checkout is **eligible** only with no untracked files and none of the unsupported cases below.

**Scope.** You must name the base: `--base <rev>` or `--merge-base-with <ref>`. The second takes the single merge base of HEAD and the ref (for a review of a branch, this is the usual choice, e.g. `--merge-base-with main`); several merge bases or a shallow clone are refused. A base equal to HEAD means "uncommitted changes only". There is no default, so nothing is guessed.

**Freeze versus transfer.** `freeze` records base, HEAD and diff digest, and writes `transfer.patch`. T3 starts a child at a commit, so only the tracked change against **HEAD** is transferred, as a binary patch. The child must start at the parent's HEAD. Committed changes (base to HEAD) already come with that commit, so a committed-only change has an empty patch. Combined committed, staged and unstaged changes work: the child's diff from the base reproduces the frozen digest once the patch is applied.

The pilot refuses non-ignored untracked files, a base that is not an ancestor of HEAD, sparse checkouts, skip-worktree/assume-unchanged/unmerged entries, submodules, `core.autocrlf` true or input, `core.fileMode=false` and `core.symlinks=false`. It checks attributes **before** diffing: any indexed path with a `text`, `eol`, `crlf`, `filter`, `ident`, `working-tree-encoding` or `diff` attribute other than unset is unsupported (`binary` is fine).

## Protocol

Keep every artifact outside the measured checkouts; the tool refuses to write inside them. `$A` is an artifacts folder you own, for example `~/.local/state/pstack-checkouts/<repo>-<date>`. Records carry ids and local paths, so keep them out of the repo.

1. **Freeze** in the parent, with nothing untracked:

   ```sh
   node verify-checkout.mjs freeze --repo "$PARENT" --merge-base-with main --out "$A/freeze"
   ```

   Output: `$A/freeze/freeze.json` (frozen scope, digest, a self-digest that is the freeze ID) and `$A/freeze/transfer.patch`. Exit 1 lists why the parent is ineligible.

2. **Start the child** in a T3 worktree at the parent's HEAD (not a fetched branch). Tell it to run `git apply --binary --index <A>/freeze/transfer.patch` (skip if empty), then ask for release and wait before analysing. No other edits, commits or new files. Save the original `delegate_task` response as `$A/<seat>.delegate.json`; its task, child thread and child run IDs bind both measurements. Record model verification separately.

3. **Pause check (gate `pre`).** When the child is waiting, read it through T3 and measure the path T3 gave you:

   ```sh
   t3_thread_read {threadId, view: "messages", limit: 1, maxCharsPerItem: 1}     # save the JSON to $A/pre.thread.json
   t3_pending_request {action: "list", threadId}                                  # note the requestId
   node verify-checkout.mjs measure --freeze "$A/freeze/freeze.json" --gate pre \
     --thread-read "$A/pre.thread.json" --thread "<threadId>" --task-result "$A/<seat>.delegate.json" --seat "<seat>" --out "$A/<seat>.pre.json"
   ```

   The path is taken from the saved `t3_thread_read` result, never from a flag, and the thread in it must equal `--thread`. Exit 0 means the child's HEAD and diff match and nothing is untracked. **If exit is not 0, or T3 shows no pending question, do not release the child.** Fix the child or stop; the seat is not verifiable.

4. **Release.** `t3_pending_request {action: "respond", threadId, requestId, answers}`. Do not substitute a model or retry a paid run.

5. **Completion check (gate `post`).** After the child finishes, read the thread again to a new file and measure again:

   ```sh
   node verify-checkout.mjs measure --freeze "$A/freeze/freeze.json" --gate post \
     --thread-read "$A/post.thread.json" --thread "<threadId>" --task-result "$A/<seat>.delegate.json" --seat "<seat>" --out "$A/<seat>.post.json"
   ```

6. **Parent recheck**, after every seat's `post` and before you accept any finding:

   ```sh
   node verify-checkout.mjs measure --freeze "$A/freeze/freeze.json" --gate parent-final --out "$A/parent-final.json"
   ```

7. **Compare.** One `--seat` per reviewer; `--panel` is the number of verified seats the review requires:

   ```sh
   node verify-checkout.mjs compare --freeze "$A/freeze/freeze.json" --parent-final "$A/parent-final.json" \
     --seat "<seat>=$A/<seat>.pre.json,$A/<seat>.post.json" [--panel 2] [--json]
   ```

8. **Reproduce** (optional, any time, read-only on the parent): rebuild the snapshot from the patch alone in a fresh clone and confirm HEAD and digest equal the freeze:

   ```sh
   node verify-checkout.mjs reproduce --freeze "$A/freeze/freeze.json" --patch "$A/freeze/transfer.patch" --source "$PARENT" --scratch "$A/scratch"
   ```

   You can also re-run any `measure` yourself later; a changed checkout gives a different record. Always reproduce each accepted finding yourself, as in the pilot.

Each measurement can be taken once: `--out` never overwrites, so take a new file name rather than reuse an old record.

## Verdicts

Per seat: **verified**, **mismatch** or **insufficient evidence**. Mismatch wins. Only a verified seat counts toward `--panel`; keep useful observations from other seats, labelled unverified. Exit 0 all seats verified; 1 a mismatch or an ineligible checkout; 3 insufficient evidence; 2 usage error.

| Verdict | Cases |
|---|---|
| mismatch | HEAD differs from the frozen HEAD (including a reviewer commit that preserves the overall diff; the report says the diff was unchanged but HEAD moved); diff digest differs (unapplied patch, wrong base, reviewer edit); frozen base is not an ancestor of the child's HEAD; non-ignored untracked files at any gate, parent included; the parent's own checkout changed before `parent-final` |
| insufficient | missing pre, post or parent-final record; T3 showed no pending question at `pre`; the child was not `completed` with no pending question at `post`, or ran a different run than the one paused; records from another freeze, seat, thread, task or checkout (stale reuse); two seats sharing a thread, task or checkout; one `t3_thread_read` file reused for both gates; out-of-order timestamps; an edited record; an unsupported checkout |
| verified | pre, post and parent-final all agree on HEAD and digest with the freeze, bound to this seat, task, thread and T3-reported worktree, in order freeze, pre, post, parent-final |

## Limits

- **Snapshot agreement at the measurement times only.** A child that edits and restores between gates is not detected. The measurements do not prove which files the reviewer read or that every finding is correct.
- **The pause is evidenced, not enforced.** Read T3 live at each gate. The pre gate requires a pending question ID on the active child run; confirm it asks for release after patch setup. The post gate checks that the same run completed after the pre measurement. A saved response cannot itself prove the child was still waiting when you measured.
- **Records are checksummed, not signed.** The self-digest catches accidental edits and stale reuse, not someone who recomputes it. Timestamps are the local clock, so this is same-host only.
- Only tracked files are covered; ignored files are not measured. A repository filter driver in config could run during a diff, so measure only checkouts you trust.
- Everything the child applies lands staged (`--index`); the parent's staged versus unstaged split is not preserved, and the digest does not depend on it.
- Tested with git 2.55 (needs 2.31 or later). `reproduce` needs the frozen HEAD and base in the source repository.
- Not covered: untracked files (out of pilot scope), multi-host runs, other providers, and automatic retries.

Tests: `node --test test/verify-checkout.test.mjs`. They run in disposable temp folders owned by the current user, with `GIT_*` removed, global and system config disabled and no hooks; ownership is asserted before each scratch git write.
