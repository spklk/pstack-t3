#!/usr/bin/env node
// Patch verification for delegated reviewers: did each child review the same tracked-file snapshot the parent froze?
// Offline and read-only: runs git against checkouts, starts no model, calls no T3 tool, retries nothing.
// Usage:
//   verify-checkout freeze  --repo <dir> (--base <rev> | --merge-base-with <ref>) --out <new-dir> [--json]
//   verify-checkout measure --freeze <freeze.json> --gate pre|post --thread-read <file> --thread <id> --task-result <file> --seat <name> --out <new-file> [--json]
//   verify-checkout measure --freeze <freeze.json> --gate parent-final --out <new-file> [--json]
//   verify-checkout compare --freeze <freeze.json> --parent-final <file> --seat <name>=<pre.json>[,<post.json>] ... [--panel <n>] [--json]
//   verify-checkout reproduce --freeze <freeze.json> --patch <transfer.patch> --source <parent-dir> --scratch <new-dir> [--json]
// Exit 0 verified, 1 mismatch (or an ineligible checkout), 3 insufficient evidence, 2 usage.
// This is PATCH verification only. It says nothing about model or effort: use verify-review for that.
// Details and the manual protocol: docs/checkout-verification.md

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA = "verify-checkout/1";
const SCOPE_NOTE = "patch verification only; model and effort are verified separately (verify-review)";
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const tilde = (p) => String(p).replace(homedir(), "~");

class Usage extends Error {}

// ---- Canonical git: one diff encoding, independent of the user's or the repository's diff settings --------

// Overrides for settings that change diff or status output. Attributes and local autocrlf are rejected, not overridden.
const GIT_CONFIG = [
  "core.quotePath=true", "core.autocrlf=false", "core.safecrlf=false", "core.attributesFile=/dev/null",
  "core.excludesFile=/dev/null", "core.hooksPath=/dev/null", "core.fsmonitor=false", "core.untrackedCache=false",
  "diff.renames=false", "diff.noprefix=false", "diff.mnemonicPrefix=false", "diff.algorithm=myers", "diff.indentHeuristic=true",
  "diff.interHunkContext=0", "diff.context=3", "diff.suppressBlankEmpty=false", "diff.orderFile=/dev/null", "diff.relative=false",
  "diff.ignoreSubmodules=none", "diff.colorMoved=false", "color.ui=false",
].flatMap((c) => ["-c", c]);
const DIFF_ARGS = [
  "diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--no-relative",
  "--src-prefix=a/", "--dst-prefix=b/", "--diff-algorithm=myers", "--indent-heuristic", "--inter-hunk-context=0",
  "--color-moved=no", "--ignore-submodules=none", "-U3",
];
const ENCODING = "git-diff-v1";
// Attribute values that change what git diffs or what apply writes. `unset` (-text, -diff, binary) is harmless.
const RISKY_ATTRS = new Set(["text", "eol", "crlf", "filter", "ident", "working-tree-encoding", "diff"]);

function gitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  return {
    ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", LC_ALL: "C", XDG_CONFIG_HOME: "/nonexistent",
  };
}

function git(cwd, args, { input } = {}) {
  const r = spawnSync("git", ["--no-pager", "--no-optional-locks", ...GIT_CONFIG, ...args], { cwd, env: gitEnv(), input, maxBuffer: 1 << 30 });
  if (r.error) throw new Error(`cannot run git: ${r.error.message}`);
  return { ok: r.status === 0, out: r.stdout, text: r.stdout.toString("utf8").trim(), err: r.stderr.toString("utf8").trim() };
}

function gitOutput(cwd, args, options) {
  const result = git(cwd, args, options);
  if (!result.ok) throw new Error(`cannot measure checkout: git ${args[0]} failed: ${result.err}`);
  return result.out;
}

function ownedDir(path, what) {
  if (!isAbsolute(path)) throw new Usage(`${what} must be an absolute path`);
  let st;
  try {
    st = statSync(path);
  } catch {
    throw new Usage(`${what} ${tilde(path)} does not exist`);
  }
  if (!st.isDirectory()) throw new Usage(`${what} ${tilde(path)} is not a directory`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Usage(`${what} ${tilde(path)} is not owned by the current user`);
  return realpathSync(path);
}

const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

// ---- Inspecting one checkout (read-only) ------------------------------------------------------------------

function topology(path) {
  const root = ownedDir(path, "checkout");
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) throw new Usage(`${tilde(root)} is not a git work tree: ${top.err}`);
  if (realpathSync(top.text) !== root) throw new Usage(`${tilde(root)} is not the top of its work tree (${tilde(top.text)})`);
  const dirs = git(root, ["rev-parse", "--path-format=absolute", "--absolute-git-dir", "--git-common-dir"]).text.split("\n");
  return { path: root, gitDir: realpathSync(dirs[0]), commonDir: realpathSync(dirs[1] ?? dirs[0]) };
}

// Measure `base` (a full sha) against the working tree. Returns facts plus `unsupported` reasons; never writes to the checkout.
function inspect(path, baseSha) {
  const t = topology(path);
  const cwd = t.path;
  const unsupported = [];
  const head = git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!head.ok) throw new Usage(`${tilde(cwd)} has no HEAD commit`);
  const m = { ...t, head: head.text, base: baseSha, baseIsAncestor: false, digest: null, untracked: [], unsupported };
  const branch = git(cwd, ["symbolic-ref", "-q", "--short", "HEAD"]);
  m.branch = branch.ok ? branch.text : null;
  const config = (key) => git(cwd, ["config", "--local", "--get", key]).text.toLowerCase();
  if (config("core.sparsecheckout") === "true") unsupported.push("sparse checkout");
  if (["true", "input"].includes(config("core.autocrlf"))) unsupported.push("core.autocrlf rewrites line endings");
  if (config("core.filemode") === "false") unsupported.push("core.fileMode=false hides mode changes");
  if (config("core.symlinks") === "false") unsupported.push("core.symlinks=false");
  const flags = gitOutput(cwd, ["ls-files", "-v", "-z"]).toString("utf8").split("\0").filter(Boolean);
  const hidden = flags.filter((l) => l[0] !== "H");
  if (hidden.length) unsupported.push(`${hidden.length} tracked path(s) flagged skip-worktree, assume-unchanged or unmerged`);
  m.untracked = gitOutput(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).toString("utf8").split("\0").filter(Boolean).sort();
  if (!git(cwd, ["cat-file", "-e", `${baseSha}^{commit}`]).ok) {
    unsupported.push(`base ${baseSha.slice(0, 12)} is not in this checkout`);
    return m;
  }
  m.baseIsAncestor = git(cwd, ["merge-base", "--is-ancestor", baseSha, head.text]).ok;
  const tracked = gitOutput(cwd, ["ls-files", "-z"]);
  const attrs = gitOutput(cwd, ["check-attr", "-z", "-a", "--stdin"], { input: tracked }).toString("utf8").split("\0");
  const risky = new Set();
  for (let i = 0; i + 2 < attrs.length; i += 3) if (RISKY_ATTRS.has(attrs[i + 1]) && attrs[i + 2] !== "unset") risky.add(`${attrs[i + 1]} on ${attrs[i]}`);
  if (risky.size) {
    unsupported.push(`attributes change diff or apply output (${[...risky].slice(0, 3).join(", ")})`);
    return m;
  }
  const raw = git(cwd, ["diff", "--raw", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", baseSha, "--"]);
  if (!raw.ok) {
    unsupported.push(`git diff failed: ${raw.err.slice(0, 120)}`);
    return m;
  }
  // A staged-only gitlink can be invisible in the working-tree diff.
  const hasGitlink = (args) => gitOutput(cwd, args).toString("utf8").split("\0").some((e) => e.startsWith("160000 "));
  if (hasGitlink(["ls-files", "-s", "-z"]) || hasGitlink(["ls-tree", "-r", "-z", baseSha])) unsupported.push("submodule (gitlink) is outside the tracked-file pilot");
  const tokens = raw.out.toString("utf8").split("\0").filter(Boolean);
  const paths = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    if (/^:(160000|\d+ 160000)/.test(tokens[i])) unsupported.push("submodule (gitlink) in the diff");
    paths.push(tokens[i + 1]);
  }
  const diff = git(cwd, [...DIFF_ARGS, baseSha, "--"]);
  if (!diff.ok) unsupported.push(`git diff failed: ${diff.err.slice(0, 120)}`);
  else m.digest = { sha256: sha256(diff.out), bytes: diff.out.length, files: paths.length };
  return m;
}

function transferPatch(path, head) {
  const r = git(path, [...DIFF_ARGS, head, "--"]);
  if (!r.ok) throw new Usage(`cannot diff against HEAD: ${r.err}`);
  return r.out;
}

// ---- Records: JSON files with a self-digest, written once, outside every measured tree ---------------------

function canon(value) {
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canon(value[k])}`).join(",")}}`;
  return JSON.stringify(value);
}
const seal = (record) => ({ ...record, recordDigest: sha256(canon(record)) });

function readRecord(path, kind) {
  let record;
  try {
    record = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { problem: `${tilde(path)} is unreadable or not JSON (${error.code ?? "parse error"})` };
  }
  if (!isObject(record) || record.schema !== SCHEMA || record.kind !== kind) return { problem: `${tilde(path)} is not a ${SCHEMA} ${kind} record` };
  const { recordDigest, ...rest } = record;
  if (recordDigest !== sha256(canon(rest))) return { problem: `${tilde(path)} was edited after it was written (record digest differs)` };
  return { record };
}

// A record or patch must land outside the work trees and git dirs being measured, and never overwrite anything.
function writeOutside(path, data, trees) {
  if (!isAbsolute(path)) throw new Usage("--out must be an absolute path");
  const dir = ownedDir(dirname(path), "output folder");
  for (const tree of trees) if (inside(dir, tree)) throw new Usage(`output ${tilde(path)} is inside a measured checkout; keep artifacts outside it`);
  writeFileSync(join(dir, basename(path)), data, { flag: "wx", mode: 0o600 });
}

function describeFacts(m) {
  return { head: m.head, base: m.base, digest: m.digest, untracked: m.untracked.length, unsupported: m.unsupported };
}

// ---- freeze ------------------------------------------------------------------------------------------------

function freeze(opts) {
  const t = topology(need(opts, "repo"));
  const out = need(opts, "out");
  if (!isAbsolute(out)) throw new Usage("--out must be an absolute path");
  const outParent = ownedDir(dirname(out), "output folder");
  for (const tree of [t.path, t.gitDir, t.commonDir]) if (inside(outParent, tree)) throw new Usage("--out is inside the checkout being frozen; keep artifacts outside it");
  if (opts["merge-base-with"] && opts.base) throw new Usage("give --base or --merge-base-with, not both");
  if (!opts["merge-base-with"] && !opts.base) throw new Usage("name the scope: --base <rev> or --merge-base-with <ref> (no guessing)");
  let selection;
  let base;
  if (opts.base) {
    const r = git(t.path, ["rev-parse", "--verify", `${opts.base}^{commit}`]);
    if (!r.ok) throw new Usage(`--base ${opts.base} does not name a commit here`);
    base = r.text;
    selection = { mode: "base", given: opts.base };
  } else {
    if (git(t.path, ["rev-parse", "--is-shallow-repository"]).text === "true") throw new Usage("shallow repository: the merge base is unreliable, pass --base <sha>");
    const ref = git(t.path, ["rev-parse", "--verify", `${opts["merge-base-with"]}^{commit}`]);
    if (!ref.ok) throw new Usage(`--merge-base-with ${opts["merge-base-with"]} does not name a commit here`);
    const bases = git(t.path, ["merge-base", "--all", "HEAD", ref.text]).text.split("\n").filter(Boolean);
    if (bases.length !== 1) throw new Usage(`${bases.length} merge bases with ${opts["merge-base-with"]}: ambiguous, pass --base <sha>`);
    base = bases[0];
    selection = { mode: "merge-base", ref: opts["merge-base-with"], refSha: ref.text };
  }
  const m = inspect(t.path, base);
  const problems = [...m.unsupported];
  if (!m.baseIsAncestor) problems.push("base is not an ancestor of HEAD");
  if (m.untracked.length) problems.push(`${m.untracked.length} non-ignored untracked file(s), e.g. ${m.untracked[0]}`);
  if (problems.length) return { exit: 1, report: { command: "freeze", result: "ineligible", problems } };
  // T3 starts a child at HEAD, so only the tracked change against HEAD travels (staged and unstaged alike).
  const patch = transferPatch(t.path, m.head);
  const record = seal({
    schema: SCHEMA, kind: "freeze", measuredAt: new Date().toISOString(), encoding: { id: ENCODING, args: DIFF_ARGS.slice(1) },
    repo: { path: m.path, gitDir: m.gitDir, branch: m.branch }, selection, base: m.base, head: m.head, digest: m.digest,
    transfer: { file: "transfer.patch", againstHead: m.head, sha256: sha256(patch), bytes: patch.length },
  });
  mkdirSync(out, { mode: 0o700 });
  writeFileSync(join(out, "transfer.patch"), patch, { flag: "wx", mode: 0o600 });
  writeFileSync(join(out, "freeze.json"), JSON.stringify(record, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  return { exit: 0, report: { command: "freeze", result: "frozen", freezeFile: join(out, "freeze.json"), patchFile: join(out, "transfer.patch"), freezeId: record.recordDigest, selection, base: m.base, head: m.head, digest: m.digest, transferBytes: patch.length, note: SCOPE_NOTE } };
}

// ---- measure -----------------------------------------------------------------------------------------------

function loadFreeze(path) {
  const { record, problem } = readRecord(path, "freeze");
  if (problem) throw new Usage(problem);
  return record;
}

// T3's own answer carries the checkout path. Never take the path from a flag.
function readThreadRead(path) {
  let raw;
  let doc;
  try {
    raw = readFileSync(path);
    doc = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    throw new Usage(`${tilde(path)} is unreadable or not JSON (${error.code ?? "parse error"})`);
  }
  const { thread, recentRuns } = doc?.structuredContent ?? doc ?? {};
  if (!isObject(thread) || typeof thread.threadId !== "string") throw new Usage(`${tilde(path)} is not a t3_thread_read result (no thread.threadId)`);
  return { sha256: sha256(raw), thread, recentRuns };
}

function measure(opts) {
  const fr = loadFreeze(need(opts, "freeze"));
  const gate = need(opts, "gate");
  if (!["pre", "post", "parent-final"].includes(gate)) throw new Usage("--gate is pre, post or parent-final");
  const out = need(opts, "out");
  const base = { schema: SCHEMA, kind: "measurement", gate, measuredAt: new Date().toISOString(), freezeId: fr.recordDigest };
  let path;
  let binding;
  if (gate === "parent-final") {
    for (const flag of ["thread-read", "thread", "task-result", "seat"]) if (opts[flag]) throw new Usage(`--${flag} belongs to a child gate, not parent-final`);
    path = fr.repo.path;
    binding = { source: "freeze" };
  } else {
    if (!Array.isArray(opts.seat) || opts.seat.length !== 1 || !NAME.test(opts.seat[0])) throw new Usage("--seat is required once (letters, digits, . _ -)");
    opts.seat = opts.seat[0];
    need(opts, "thread");
    const tr = readThreadRead(need(opts, "thread-read"));
    if (tr.thread.threadId !== need(opts, "thread")) throw new Usage(`the t3_thread_read result is for thread ${tr.thread.threadId}, not ${opts.thread}`);
    if (typeof tr.thread.worktreePath !== "string" || !tr.thread.worktreePath) throw new Usage("the t3_thread_read result has no worktreePath: the child has no T3 worktree");
    const saved = JSON.parse(readFileSync(need(opts, "task-result"), "utf8"));
    const receipt = saved?.structuredContent ?? saved;
    if (!receipt?.taskId || !receipt.childRunId || receipt.childThreadId !== opts.thread || receipt.childRunId !== tr.thread.latestRunId) throw new Usage("delegate_task receipt does not identify this child thread and run");
    path = tr.thread.worktreePath;
    const t3 = Object.fromEntries(["threadId", "worktreePath", "status", "pendingRequestCount", "latestRunId", "activeRunId"].map((k) => [k, tr.thread[k] ?? null]));
    const run = tr.recentRuns?.find(r => r.runId === receipt.childRunId);
    t3.completedAt = run?.completedAt ?? null;
    t3.questionId = tr.thread.pendingQuestionRequestIds?.[0] ?? null;
    binding = { source: "t3_thread_read", threadReadSha256: tr.sha256, t3, seat: opts.seat, task: receipt.taskId, thread: opts.thread };
  }
  const t = topology(path);
  if (gate !== "parent-final" && (t.path === fr.repo.path || t.gitDir === fr.repo.gitDir)) throw new Usage("the child checkout is the parent's checkout");
  const m = inspect(t.path, fr.base);
  const eligible = m.untracked.length === 0 && m.unsupported.length === 0;
  const record = seal({
    ...base, ...binding, checkout: { path: m.path, gitDir: m.gitDir, branch: m.branch }, base: m.base, baseIsAncestor: m.baseIsAncestor, head: m.head,
    digest: m.digest, untracked: m.untracked.slice(0, 50), untrackedCount: m.untracked.length, unsupported: m.unsupported, eligible,
  });
  writeOutside(out, JSON.stringify(record, null, 2) + "\n", [t.path, t.gitDir, t.commonDir, fr.repo.path, fr.repo.gitDir]);
  const same = m.head === fr.head && m.digest?.sha256 === fr.digest.sha256;
  const gateIssue = childGateIssue(record);
  return {
    exit: !eligible || !same ? 1 : gateIssue ? 3 : 0,
    report: { command: "measure", gate, recordFile: out, ...describeFacts(m), matchesFreeze: eligible && same, gateIssue, note: SCOPE_NOTE },
  };
}

// ---- compare -----------------------------------------------------------------------------------------------

const when = (r) => Date.parse(r.measuredAt);

function childGateIssue(r) {
  if (r.gate === "pre" && !(r.t3.activeRunId === r.t3.latestRunId && r.t3.pendingRequestCount >= 1 && r.t3.questionId))
    return "pre: T3 shows no pending question for the active run";
  if (r.gate === "post" && !(r.t3.status === "completed" && !r.t3.activeRunId && r.t3.pendingRequestCount === 0 && Date.parse(r.t3.completedAt) <= when(r)))
    return "post: T3 run not completed at the time of measurement";
}

function judgeMeasurement(r, fr, label, add) {
  if (r.freezeId !== fr.recordDigest) return add("insufficient", `${label}: taken against another freeze (stale record)`);
  if (r.untrackedCount > 0) add("mismatch", `${label}: ${r.untrackedCount} non-ignored untracked file(s), e.g. ${r.untracked[0]}`);
  if (r.unsupported?.length) add("insufficient", `${label}: unsupported checkout (${r.unsupported[0]})`);
  if (r.base !== fr.base) add("mismatch", `${label}: base ${String(r.base).slice(0, 12)} is not the frozen base ${fr.base.slice(0, 12)}`);
  if (r.baseIsAncestor === false && r.base === fr.base && !r.unsupported?.length) add("mismatch", `${label}: the frozen base is not an ancestor of this HEAD (wrong base)`);
  if (!r.digest) return add("insufficient", `${label}: no diff digest was measured`);
  const sameDiff = r.digest.sha256 === fr.digest.sha256;
  if (r.head !== fr.head) add("mismatch", `${label}: HEAD ${String(r.head).slice(0, 12)} differs from frozen ${fr.head.slice(0, 12)}${sameDiff ? " (overall diff is unchanged, but HEAD moved)" : ""}`);
  if (!sameDiff) add("mismatch", `${label}: diff against the base differs (${r.digest.sha256.slice(0, 12)} vs frozen ${fr.digest.sha256.slice(0, 12)})`);
}

function judgeParent(path, fr) {
  const issues = [];
  const add = (level, text) => issues.push({ level, text });
  if (!path) return { issues: [{ level: "insufficient", text: "no parent-final measurement (parent not rechecked)" }] };
  const { record: r, problem } = readRecord(path, "measurement");
  if (problem) return { issues: [{ level: "insufficient", text: `parent-final: ${problem}` }] };
  if (r.gate !== "parent-final") add("insufficient", `parent-final: record is for gate ${r.gate}`);
  else if (r.checkout?.path !== fr.repo.path || r.checkout?.gitDir !== fr.repo.gitDir) add("insufficient", "parent-final: measured a different checkout than the frozen parent");
  else judgeMeasurement(r, fr, "parent-final", add);
  if (!(when(r) > Date.parse(fr.measuredAt))) add("insufficient", "parent-final: not taken after the freeze");
  return { issues, record: r };
}

function judgeSeat(name, files, fr, parent) {
  const issues = parent.issues.map((i) => ({ ...i, level: i.level === "mismatch" ? "mismatch" : "insufficient" }));
  const add = (level, text) => issues.push({ level, text });
  const recs = {};
  for (const [gate, file] of [["pre", files[0]], ["post", files[1]]]) {
    if (!file) {
      add("insufficient", gate === "pre" ? "no pre-review measurement (child not checked while paused)" : "no completion measurement");
      continue;
    }
    const { record, problem } = readRecord(file, "measurement");
    if (problem) add("insufficient", `${gate}: ${problem}`);
    else if (record.gate !== gate) add("insufficient", `${gate}: ${tilde(file)} is a ${record.gate} record`);
    else if (record.seat !== name) add("insufficient", `${gate}: record is bound to seat ${record.seat}, not ${name}`);
    else recs[gate] = record;
  }
  const { pre, post } = recs;
  for (const [gate, r] of Object.entries(recs)) judgeMeasurement(r, fr, gate, add);
  if (pre && post) {
    for (const key of ["task", "thread", "freezeId"]) if (pre[key] !== post[key]) add("insufficient", `pre and post records disagree on ${key}`);
    if (pre.checkout.path !== post.checkout.path || pre.checkout.gitDir !== post.checkout.gitDir) add("insufficient", "pre and post measured different checkouts");
    if (pre.threadReadSha256 === post.threadReadSha256) add("insufficient", "pre and post reuse the same t3_thread_read snapshot");
    if (!(when(pre) < when(post))) add("insufficient", "post was not taken after pre");
  }
  for (const [gate, r] of Object.entries(recs)) {
    if (r.t3.threadId !== r.thread || r.t3.worktreePath !== r.checkout.path) add("insufficient", `${gate}: T3 thread or worktree path does not match the measured checkout`);
    if (r.checkout.path === fr.repo.path || r.checkout.gitDir === fr.repo.gitDir) add("insufficient", `${gate}: measured the parent's checkout, not a child's`);
    if (!(when(r) > Date.parse(fr.measuredAt))) add("insufficient", `${gate}: taken before the freeze`);
    if (parent.record && !(when(r) < when(parent.record))) add("insufficient", `${gate}: taken after the parent-final measurement`);
  }
  for (const r of Object.values(recs)) {
    const issue = childGateIssue(r);
    if (issue) add("insufficient", issue);
  }
  if (post) {
    if (pre && !(when(pre) < Date.parse(post.t3.completedAt))) add("insufficient", "pre: not measured before this run completed");
    if (pre && pre.t3.latestRunId !== post.t3.latestRunId) add("insufficient", "post: T3 shows a different run than the one paused");
  }
  const verdict = issues.some((i) => i.level === "mismatch") ? "mismatch" : issues.length ? "insufficient" : "verified";
  return { seat: name, verdict, issues, bindings: pre ? { task: pre.task, thread: pre.thread, checkout: pre.checkout.path } : undefined };
}

function compare(opts) {
  const fr = loadFreeze(need(opts, "freeze"));
  const specs = [].concat(opts.seat ?? []);
  if (!specs.length) throw new Usage("give at least one --seat <name>=<pre.json>[,<post.json>]");
  const seats = specs.map((s) => {
    const m = /^([^=]+)=([^,]*)(?:,(.*))?$/.exec(s);
    if (!m || !NAME.test(m[1])) throw new Usage(`bad --seat ${s}`);
    return { name: m[1], files: [m[2] || undefined, m[3] || undefined] };
  });
  if (new Set(seats.map((s) => s.name)).size !== seats.length) throw new Usage("duplicate seat names");
  const panel = opts.panel === undefined ? seats.length : Number(opts.panel);
  if (!Number.isInteger(panel) || panel < 1) throw new Usage("--panel must be a positive integer");
  const parent = judgeParent(opts["parent-final"], fr);
  const results = seats.map((s) => judgeSeat(s.name, s.files, fr, parent));
  for (const a of results) {
    for (const b of results) {
      if (a === b || !a.bindings || !b.bindings) continue;
      for (const key of ["task", "thread", "checkout"]) if (a.bindings[key] === b.bindings[key]) a.issues.push({ level: "insufficient", text: `shares ${key} with seat ${b.seat}` });
    }
    a.verdict = a.issues.some((i) => i.level === "mismatch") ? "mismatch" : a.issues.length ? "insufficient" : "verified";
  }
  const verified = results.filter((r) => r.verdict === "verified").length;
  const exit = results.some((r) => r.verdict === "mismatch") ? 1 : verified >= panel && results.every((r) => r.verdict === "verified") ? 0 : 3;
  return { exit, report: { command: "compare", scope: SCOPE_NOTE, freezeId: fr.recordDigest, base: fr.base, head: fr.head, panel: { required: panel, verified, satisfied: verified >= panel }, seats: results.map(({ bindings, ...r }) => r) } };
}

// ---- reproduce: rebuild the snapshot from the patch in a scratch clone ------------------------------------

function reproduce(opts) {
  const fr = loadFreeze(need(opts, "freeze"));
  const source = topology(need(opts, "source"));
  const scratch = need(opts, "scratch");
  if (!isAbsolute(scratch)) throw new Usage("--scratch must be an absolute path");
  if (source.path !== fr.repo.path || source.gitDir !== fr.repo.gitDir) throw new Usage("--source must be the frozen parent checkout");
  if (existsSync(scratch)) throw new Usage(`${tilde(scratch)} already exists: give a new folder`);
  const parentDir = ownedDir(dirname(scratch), "scratch parent");
  for (const tree of [source.path, source.gitDir, source.commonDir]) if (inside(parentDir, tree)) throw new Usage("scratch must be outside the source checkout");
  if (git(parentDir, ["rev-parse", "--git-dir"]).ok) throw new Usage("scratch must be outside existing Git checkouts and repositories");
  const patch = readFileSync(need(opts, "patch"));
  const target = join(parentDir, basename(scratch));
  const result = { command: "reproduce", scratch: target, note: SCOPE_NOTE };
  if (sha256(patch) !== fr.transfer.sha256) return { exit: 1, report: { ...result, result: "mismatch", problems: ["the patch is not the frozen transfer patch (sha256 differs)"] } };
  const clone = git(parentDir, ["clone", "--quiet", "--no-checkout", "--no-hardlinks", source.path, target]);
  if (!clone.ok) return { exit: 3, report: { ...result, result: "insufficient", problems: [`clone failed: ${clone.err.slice(0, 160)}`] } };
  const steps = [["checkout", "--quiet", "--detach", fr.head], ...(patch.length ? [["apply", "--binary", "--index", "--whitespace=nowarn", "-"]] : [])];
  for (const args of steps) {
    const r = git(target, args, { input: args[0] === "apply" ? patch : undefined });
    if (!r.ok) return { exit: 1, report: { ...result, result: "mismatch", problems: [`git ${args[0]} failed: ${r.err.slice(0, 160)}`] } };
  }
  const m = inspect(target, fr.base);
  const problems = [...m.unsupported, ...(m.untracked.length ? ["untracked files after apply"] : [])];
  if (m.head !== fr.head) problems.push(`HEAD ${m.head.slice(0, 12)} is not the frozen HEAD`);
  if (m.digest?.sha256 !== fr.digest.sha256) problems.push("diff digest differs from the frozen digest");
  return { exit: problems.length ? 1 : 0, report: { ...result, result: problems.length ? "mismatch" : "reproduced", problems, digest: m.digest, head: m.head } };
}

// ---- CLI ---------------------------------------------------------------------------------------------------

const VALUE_FLAGS = new Set(["repo", "base", "merge-base-with", "out", "freeze", "gate", "thread-read", "thread", "task-result", "seat", "parent-final", "panel", "patch", "source", "scratch"]);

function need(opts, key) {
  if (opts[key] === undefined || Array.isArray(opts[key])) throw new Usage(`--${key} is required${Array.isArray(opts[key]) ? " once" : ""}`);
  return opts[key];
}

function parse(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg.startsWith("--") && VALUE_FLAGS.has(arg.slice(2))) {
      const key = arg.slice(2);
      const value = argv[++i];
      if (value === undefined) throw new Usage(`${arg} needs a value`);
      if (key === "seat") (opts.seat ??= []).push(value);
      else if (opts[key] !== undefined) throw new Usage(`${arg} given twice`);
      else opts[key] = value;
    } else throw new Usage(`unknown argument ${arg}`);
  }
  return opts;
}

function print(report, json) {
  if (json) return console.log(JSON.stringify(report, null, 2));
  const lines = [];
  if (report.command === "compare") {
    lines.push(`checkout verification (${report.scope})`, `frozen base ${report.base.slice(0, 12)}  head ${report.head.slice(0, 12)}`);
    for (const s of report.seats) {
      lines.push(`seat ${s.seat}: ${s.verdict}`);
      for (const i of s.issues) lines.push(`  - ${i.level}: ${i.text}`);
    }
    lines.push(`panel: ${report.panel.verified} of ${report.panel.required} required seats verified`);
  } else {
    for (const [k, v] of Object.entries(report)) if (v !== undefined && v !== null) lines.push(`${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`);
  }
  console.log(lines.join("\n"));
}

function main(argv) {
  const [command, ...rest] = argv;
  const commands = { freeze, measure, compare, reproduce };
  if (!commands[command]) throw new Usage("usage: verify-checkout freeze|measure|compare|reproduce ... (see the header of verify-checkout.mjs)");
  const opts = parse(rest);
  const { exit, report } = commands[command](opts);
  print(report, opts.json);
  return exit;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`verify-checkout: ${error.message}`);
    process.exitCode = error instanceof Usage ? 2 : 3;
  }
}
