import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const VERIFY = join(HERE, "..", "verify-checkout.mjs");
const TMP = realpathSync(tmpdir());

// ---- Disposable sandboxes: owned by us, under the temp dir, scrubbed git environment, no shared config --------

function sandbox(t) {
  const root = realpathSync(mkdtempSync(join(TMP, "vc-test-")));
  assertOwned(root);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function assertOwned(dir) {
  const st = statSync(dir);
  assert.ok(st.isDirectory() && st.uid === process.getuid(), `${dir} must be a directory we own`);
  const real = realpathSync(dir);
  assert.ok(real.startsWith(TMP + sep), `${real} must be under the temp dir`);
  assert.ok(!real.startsWith(realpathSync(join(HERE, "..")) + sep), `${real} must not be inside the repository under test`);
}

const scrubbed = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
});

function git(cwd, ...args) {
  assertOwned(cwd); // checked before every scratch git write
  const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always", ...args], { cwd, env: scrubbed(), encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

const put = (dir, name, content) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), content);
};

function makeParent(root, name = "parent", configure = () => {}) {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, "init", "-q");
  configure(dir);
  put(dir, "a.txt", Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join(""));
  put(dir, "bin.dat", Buffer.from([0, 1, 2, 3, 255, 254, 0, 9]));
  put(dir, "c.txt", "c\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  const base = git(dir, "rev-parse", "HEAD");
  put(dir, "c.txt", "c changed on feature\n");
  git(dir, "commit", "-qam", "feature");
  return { dir, base };
}

// Changes on top of HEAD: "committed" none, "staged", "unstaged", "all" (staged + unstaged + binary + delete + new file).
function dirty(dir, kind) {
  if (kind === "staged" || kind === "all") {
    put(dir, "new.txt", "brand new\n");
    git(dir, "add", "new.txt");
    put(dir, "a.txt", readFileSync(join(dir, "a.txt"), "utf8").replace("line 3\n", "line three\n"));
    git(dir, "add", "a.txt");
  }
  if (kind === "unstaged" || kind === "all") {
    put(dir, "a.txt", readFileSync(join(dir, "a.txt"), "utf8").replace("line 20\n", "line twenty\n"));
    put(dir, "bin.dat", Buffer.from([0, 1, 2, 3, 255, 254, 0, 9, 7, 7]));
  }
  if (kind === "all") rmSync(join(dir, "c.txt"));
}

const cli = (...args) => {
  const r = spawnSync(process.execPath, [VERIFY, ...args, "--json"], { env: scrubbed(), encoding: "utf8", maxBuffer: 1 << 26 });
  let json;
  try {
    json = JSON.parse(r.stdout);
  } catch {}
  return { status: r.status, json, stderr: r.stderr };
};

// A stand-in for a T3 worktree at the parent's HEAD: a separate clone. (One test uses a real linked worktree.)
function makeChild(root, parent, name) {
  const dir = join(root, name);
  git(root, "clone", "-q", "--no-hardlinks", parent.dir, dir);
  git(dir, "checkout", "-q", "--detach", git(parent.dir, "rev-parse", "HEAD"));
  return dir;
}

const THREAD = (n) => `thread:delegated-task:command%3Amcp%3Aaaaa%3Adelegate-task%3Areview-${n}`;
function threadRead(art, file, { n = 1, worktreePath, status, pending, run = "run-1", completedAt }) {
  writeFileSync(join(art, file), JSON.stringify({
    thread: { threadId: THREAD(n), worktreePath, status, pendingRequestCount: pending, pendingQuestionRequestIds: pending ? ["request-1"] : [], latestRunId: run, activeRunId: status === "completed" ? null : run },
    recentRuns: [{ runId: run, completedAt: status === "completed" ? completedAt ?? new Date().toISOString() : null }],
  }));
}

function measureSeat(art, freezeFile, childDir, { name = "seat-1", n = 1, task = `task-${n}`, gate, status, pending, run = "run-1", completedAt, suffix = "" }) {
  const file = `${name}.${gate}${suffix}.thread.json`;
  threadRead(art, file, { n, worktreePath: childDir, status, pending, run, completedAt });
  const receipt = join(art, `delegate-${n}.json`);
  if (!existsSync(receipt)) writeFileSync(receipt, JSON.stringify({ taskId: task, childThreadId: THREAD(n), childRunId: run }));
  return cli("measure", "--freeze", freezeFile, "--gate", gate, "--thread-read", join(art, file), "--thread", THREAD(n), "--task-result", receipt, "--seat", name, "--out", join(art, `${name}.${gate}${suffix}.json`));
}

const pre = (art, f, dir, o = {}) => measureSeat(art, f, dir, { ...o, gate: "pre", status: "waiting", pending: 1 });
const post = (art, f, dir, o = {}) => measureSeat(art, f, dir, { ...o, gate: "post", status: "completed", pending: 0 });

// Whole manual protocol for one parent and any number of seats. Returns handles so tests can break one step.
function protocol(t, { kind = "all", seats = 1, apply = true } = {}) {
  const root = sandbox(t);
  const art = join(root, "artifacts");
  mkdirSync(art);
  const parent = makeParent(root);
  dirty(parent.dir, kind);
  const fz = cli("freeze", "--repo", parent.dir, "--base", parent.base, "--out", join(art, "freeze"));
  assert.equal(fz.status, 0, fz.stderr + JSON.stringify(fz.json));
  const freezeFile = fz.json.freezeFile;
  const children = [];
  for (let n = 1; n <= seats; n++) {
    const dir = makeChild(root, parent, `child-${n}`);
    if (apply && fz.json.transferBytes) git(dir, "apply", "--binary", "--index", fz.json.patchFile);
    children.push(dir);
  }
  const seatArgs = [];
  const measure = (fn = (n) => ({ n })) => children.map((dir, i) => {
    const n = i + 1;
    const p = pre(art, freezeFile, dir, { name: `seat-${n}`, ...fn(n) });
    return { n, dir, pre: p };
  });
  return { root, art, parent, fz, freezeFile, children, seatArgs, measure };
}

function finish(h, opts = {}) {
  const posts = h.children.map((dir, i) => post(h.art, h.freezeFile, dir, { name: `seat-${i + 1}`, n: i + 1 }));
  const pf = cli("measure", "--freeze", h.freezeFile, "--gate", "parent-final", "--out", join(h.art, "parent-final.json"));
  const seatFlags = h.children.flatMap((_, i) => ["--seat", `seat-${i + 1}=${join(h.art, `seat-${i + 1}.pre.json`)},${join(h.art, `seat-${i + 1}.post.json`)}`]);
  return { posts, pf, ...cli("compare", "--freeze", h.freezeFile, "--parent-final", join(h.art, "parent-final.json"), ...seatFlags, ...(opts.panel ? ["--panel", String(opts.panel)] : [])) };
}

const seat = (r, i = 0) => r.json.seats[i];
const reasons = (r, i = 0) => seat(r, i).issues.map((x) => x.text).join(" | ");

// ---- Tests ---------------------------------------------------------------------------------------------------

for (const kind of ["all", "staged", "unstaged", "committed"]) {
  test(`full protocol verifies a seat: ${kind} changes (binary, delete, new file where present)`, (t) => {
    const h = protocol(t, { kind });
    const pres = h.measure();
    assert.equal(pres[0].pre.status, 0, JSON.stringify(pres[0].pre.json));
    const r = finish(h);
    assert.equal(r.status, 0, JSON.stringify(r.json));
    assert.equal(seat(r).verdict, "verified");
    assert.match(r.json.scope, /model and effort are verified separately/);
    assert.deepEqual(r.json.panel, { required: 1, verified: 1, satisfied: true });
    assert.equal(kind === "committed", h.fz.json.transferBytes === 0, "committed-only changes need no transfer patch");
  });
}

test("the diff encoding equals the pilot's plain git diff for rename-free changes", (t) => {
  const h = protocol(t);
  const plain = spawnSync("git", ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color", h.parent.base, "--"], { cwd: h.parent.dir, env: scrubbed() });
  assert.equal(h.fz.json.digest.sha256, createHash("sha256").update(plain.stdout).digest("hex"));
});

test("digest is the same across diff settings, quoting and path spelling", (t) => {
  const root = sandbox(t);
  const odd = (dir) => {
    for (const [k, v] of [["diff.noprefix", "true"], ["diff.algorithm", "patience"], ["diff.renames", "copies"], ["core.quotepath", "false"], ["diff.context", "9"], ["diff.indentHeuristic", "false"], ["diff.suppressBlankEmpty", "true"], ["diff.mnemonicPrefix", "true"]]) git(dir, "config", k, v);
  };
  const digests = [];
  for (const [name, configure] of [["plain", () => {}], ["odd", odd]]) {
    const p = makeParent(root, name, configure);
    put(p.dir, "ünï cödé.txt", "x\n\ny\n");
    git(p.dir, "add", "-A");
    dirty(p.dir, "unstaged");
    const art = join(root, `art-${name}`);
    mkdirSync(art);
    const fz = cli("freeze", "--repo", p.dir, "--base", p.base, "--out", join(art, "f"));
    assert.equal(fz.status, 0, fz.stderr);
    digests.push(fz.json.digest.sha256);
  }
  assert.equal(digests[0], digests[1]);
});

test("merge-base selection: freezes the merge base, not HEAD; ambiguity and unknown refs are refused", (t) => {
  const root = sandbox(t);
  const p = makeParent(root);
  git(p.dir, "branch", "trunk", p.base);
  const art = join(root, "art");
  mkdirSync(art);
  const fz = cli("freeze", "--repo", p.dir, "--merge-base-with", "trunk", "--out", join(art, "f"));
  assert.equal(fz.status, 0, fz.stderr);
  assert.equal(fz.json.base, p.base);
  assert.notEqual(fz.json.head, p.base);
  assert.equal(fz.json.selection.mode, "merge-base");
  assert.equal(cli("freeze", "--repo", p.dir, "--out", join(art, "g")).status, 2, "no scope given: no guessing");
  assert.equal(cli("freeze", "--repo", p.dir, "--merge-base-with", "nope", "--out", join(art, "g")).status, 2);
  assert.equal(cli("freeze", "--repo", p.dir, "--base", p.base, "--merge-base-with", "trunk", "--out", join(art, "g")).status, 2);
  // Criss-cross history gives two merge bases.
  git(p.dir, "checkout", "-q", "-b", "left", p.base);
  put(p.dir, "l.txt", "l\n"); git(p.dir, "add", "-A"); git(p.dir, "commit", "-qm", "l");
  git(p.dir, "checkout", "-q", "-b", "right", p.base);
  put(p.dir, "r.txt", "r\n"); git(p.dir, "add", "-A"); git(p.dir, "commit", "-qm", "r");
  const l = git(p.dir, "rev-parse", "left"), r = git(p.dir, "rev-parse", "right");
  git(p.dir, "checkout", "-q", "-b", "lm", "left"); git(p.dir, "merge", "-q", "--no-edit", "right");
  git(p.dir, "checkout", "-q", "-b", "rm", "right"); git(p.dir, "merge", "-q", "--no-edit", "left");
  const amb = cli("freeze", "--repo", p.dir, "--merge-base-with", "rm", "--out", join(art, "g"));
  assert.equal(git(p.dir, "merge-base", "--all", "lm", "rm").split("\n").length, 2);
  git(p.dir, "checkout", "-q", "lm");
  const amb2 = cli("freeze", "--repo", p.dir, "--merge-base-with", "rm", "--out", join(art, "h"));
  assert.equal(amb2.status, 2);
  assert.match(amb2.stderr, /merge bases/);
  assert.ok(l && r && amb);
});

test("wrong base: a child worktree at the frozen base instead of the parent's HEAD does not match", (t) => {
  const h = protocol(t);
  git(h.children[0], "checkout", "-q", "-f", "--detach", h.parent.base);
  git(h.children[0], "clean", "-qfd");
  h.measure();
  const r = finish(h);
  assert.equal(r.status, 1);
  assert.equal(seat(r).verdict, "mismatch");
  assert.match(reasons(r), /HEAD .* differs from frozen/);
});

test("a base that is not an ancestor of HEAD is refused at freeze", (t) => {
  const root = sandbox(t);
  const p = makeParent(root);
  git(p.dir, "checkout", "-q", "-b", "other", p.base);
  put(p.dir, "o.txt", "o\n"); git(p.dir, "add", "-A"); git(p.dir, "commit", "-qm", "o");
  const other = git(p.dir, "rev-parse", "HEAD");
  git(p.dir, "checkout", "-q", "main");
  const art = join(root, "art");
  mkdirSync(art);
  const fz = cli("freeze", "--repo", p.dir, "--base", other, "--out", join(art, "f"));
  assert.equal(fz.status, 1);
  assert.match(fz.json.problems.join(), /not an ancestor/);
});

test("unapplied patch is a mismatch", (t) => {
  const h = protocol(t, { apply: false });
  h.measure();
  const r = finish(h);
  assert.equal(r.status, 1);
  assert.match(reasons(r), /diff against the base differs/);
});

test("new untracked parent file: refused at freeze, and a mismatch at parent-final", (t) => {
  const h = protocol(t);
  h.measure();
  const r0 = finish(h);
  assert.equal(r0.status, 0);
  const root = sandbox(t);
  const p = makeParent(root);
  put(p.dir, "stray.txt", "x\n");
  const art = join(root, "art");
  mkdirSync(art);
  const fz = cli("freeze", "--repo", p.dir, "--base", p.base, "--out", join(art, "f"));
  assert.equal(fz.status, 1);
  assert.match(fz.json.problems.join(), /untracked/);
  // Parent grows an untracked file after the freeze.
  const h2 = protocol(t);
  h2.measure();
  put(h2.parent.dir, "stray.txt", "x\n");
  const r = finish(h2);
  assert.equal(r.status, 1);
  assert.match(reasons(r), /parent-final: 1 non-ignored untracked/);
});

test("an untracked file in the child checkout is a mismatch and fails the measurement", (t) => {
  const h = protocol(t);
  put(h.children[0], "notes.txt", "reviewer scratch\n");
  const p = pre(h.art, h.freezeFile, h.children[0], {});
  assert.equal(p.status, 1);
  assert.equal(p.json.matchesFreeze, false);
  const r = finish(h);
  assert.equal(seat(r).verdict, "mismatch");
});

test("missing pre-review measurement is insufficient evidence", (t) => {
  const h = protocol(t);
  const r = finish(h);
  assert.equal(r.status, 3);
  assert.equal(seat(r).verdict, "insufficient");
  assert.match(reasons(r), /pre: .*unreadable/);
  const omitted = cli("compare", "--freeze", h.freezeFile, "--parent-final", join(h.art, "parent-final.json"), "--seat", `seat-1=,${join(h.art, "seat-1.post.json")}`);
  assert.equal(omitted.status, 3);
  assert.match(reasons(omitted), /no pre-review measurement/);
});

test("missing pause, missing completion, missing parent recheck are insufficient", (t) => {
  const h = protocol(t);
  const p = measureSeat(h.art, h.freezeFile, h.children[0], { gate: "pre", status: "running", pending: 0 });
  assert.equal(p.status, 3, "a matching snapshot is not a license to release the child");
  let r = finish(h);
  assert.equal(r.status, 3);
  assert.match(reasons(r), /no pending question/);

  const h2 = protocol(t);
  h2.measure();
  const noPost = cli("compare", "--freeze", h2.freezeFile, "--seat", `seat-1=${join(h2.art, "seat-1.pre.json")}`);
  assert.equal(noPost.status, 3);
  assert.match(reasons(noPost), /no completion measurement/);
  assert.match(reasons(noPost), /no parent-final measurement/);

  const h3 = protocol(t);
  h3.measure();
  measureSeat(h3.art, h3.freezeFile, h3.children[0], { gate: "post", status: "running", pending: 1 });
  cli("measure", "--freeze", h3.freezeFile, "--gate", "parent-final", "--out", join(h3.art, "parent-final.json"));
  r = cli("compare", "--freeze", h3.freezeFile, "--parent-final", join(h3.art, "parent-final.json"), "--seat", `seat-1=${join(h3.art, "seat-1.pre.json")},${join(h3.art, "seat-1.post.json")}`);
  assert.equal(r.status, 3);
  assert.match(reasons(r), /not completed/);
});

test("a reviewer commit that preserves the overall diff but moves HEAD is a mismatch", (t) => {
  const h = protocol(t);
  h.measure();
  const c = h.children[0];
  git(c, "add", "-A");
  git(c, "commit", "-qm", "reviewer commit"); // working tree vs base is unchanged, HEAD is new
  const r = finish(h);
  assert.equal(r.status, 1);
  assert.match(reasons(r), /overall diff is unchanged, but HEAD moved/);
  assert.doesNotMatch(reasons(r), /diff against the base differs/);
});

test("a reviewer edit of tracked files after the pause is a mismatch at completion", (t) => {
  const h = protocol(t);
  h.measure();
  put(h.children[0], "a.txt", readFileSync(join(h.children[0], "a.txt"), "utf8") + "reviewer was here\n");
  const r = finish(h);
  assert.equal(r.status, 1);
  assert.match(reasons(r), /post: diff against the base differs/);
});

test("stale or foreign records cannot be reused across seats, freezes or repos", (t) => {
  const h = protocol(t, { seats: 2 });
  h.measure();
  const r0 = finish(h, { panel: 2 });
  assert.equal(r0.status, 0, JSON.stringify(r0.json));
  assert.deepEqual(r0.json.panel, { required: 2, verified: 2, satisfied: true });
  const f = (s) => join(h.art, s);
  // seat-2 presents seat-1's records.
  let r = cli("compare", "--freeze", h.freezeFile, "--parent-final", f("parent-final.json"), "--seat", `seat-2=${f("seat-1.pre.json")},${f("seat-1.post.json")}`);
  assert.equal(r.status, 3);
  assert.match(reasons(r), /bound to seat seat-1, not seat-2/);
  // Two seats claiming the same thread and checkout.
  r = cli("compare", "--freeze", h.freezeFile, "--parent-final", f("parent-final.json"), "--seat", `a=${f("seat-1.pre.json")},${f("seat-1.post.json")}`, "--seat", `b=${f("seat-1.pre.json")},${f("seat-1.post.json")}`);
  assert.notEqual(r.status, 0);
  // Records from another freeze of the same repo.
  const fz2 = cli("freeze", "--repo", h.parent.dir, "--base", h.parent.base, "--out", join(h.art, "freeze2"));
  r = cli("compare", "--freeze", fz2.json.freezeFile, "--parent-final", f("parent-final.json"), "--seat", `seat-1=${f("seat-1.pre.json")},${f("seat-1.post.json")}`);
  assert.equal(r.status, 3);
  assert.match(reasons(r), /another freeze \(stale record\)/);
  // Pre and post reusing one T3 snapshot, post before pre.
  r = cli("compare", "--freeze", h.freezeFile, "--parent-final", f("parent-final.json"), "--seat", `seat-1=${f("seat-1.post.json")},${f("seat-1.pre.json")}`);
  assert.equal(r.status, 3);
});

test("a seat reporting the parent's checkout, or a thread-read for another thread, is refused", (t) => {
  const h = protocol(t);
  const file = join(h.art, "tr.json");
  threadRead(h.art, "tr.json", { n: 1, worktreePath: h.parent.dir, status: "waiting", pending: 1 });
  const receipt = join(h.art, "receipt.json");
  writeFileSync(receipt, JSON.stringify({ taskId: "task-1", childThreadId: THREAD(1), childRunId: "run-1" }));
  let r = cli("measure", "--freeze", h.freezeFile, "--gate", "pre", "--thread-read", file, "--thread", THREAD(1), "--task-result", receipt, "--seat", "seat-1", "--out", join(h.art, "x.json"));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /child checkout is the parent's/);
  threadRead(h.art, "tr2.json", { n: 2, worktreePath: h.children[0], status: "waiting", pending: 1 });
  r = cli("measure", "--freeze", h.freezeFile, "--gate", "pre", "--thread-read", join(h.art, "tr2.json"), "--thread", THREAD(1), "--task-result", receipt, "--seat", "seat-1", "--out", join(h.art, "y.json"));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /is for thread/);
  r = cli("measure", "--freeze", h.freezeFile, "--gate", "pre", "--thread-read", join(h.art, "tr2.json"), "--thread", THREAD(2), "--task-result", receipt, "--seat", "seat-1", "--out", join(h.art, "y.json"));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /receipt does not identify/);
});

test("an edited record is rejected; outputs stay outside measured trees and are never overwritten", (t) => {
  const h = protocol(t);
  h.measure();
  const file = join(h.art, "seat-1.pre.json");
  const rec = JSON.parse(readFileSync(file, "utf8"));
  rec.head = "0".repeat(40);
  writeFileSync(file, JSON.stringify(rec));
  const r = finish(h);
  assert.equal(r.status, 3);
  assert.match(reasons(r), /edited after it was written/);
  const into = cli("measure", "--freeze", h.freezeFile, "--gate", "parent-final", "--out", join(h.parent.dir, "inside.json"));
  assert.equal(into.status, 2);
  assert.match(into.stderr, /inside a measured checkout/);
  const again = cli("measure", "--freeze", h.freezeFile, "--gate", "parent-final", "--out", join(h.art, "parent-final.json"));
  assert.notEqual(again.status, 0);
  assert.equal(cli("freeze", "--repo", h.parent.dir, "--base", h.parent.base, "--out", join(h.parent.dir, "freeze")).status, 2);
});

function snapshot(dir, out = {}) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    out[p] = `${st.size}:${st.mtimeNs ?? st.mtimeMs}`;
    if (st.isDirectory()) snapshot(p, out);
  }
  return out;
}

test("measuring and comparing write nothing to the parent or child checkouts, even with stale index stats", (t) => {
  const h = protocol(t);
  const touch = join(h.children[0], "a.txt");
  const body = readFileSync(touch);
  writeFileSync(touch, body); // content unchanged, stat info stale in the index
  const before = [h.parent.dir, ...h.children].map((d) => snapshot(d));
  h.measure();
  const r = finish(h);
  assert.equal(r.status, 0);
  const after = [h.parent.dir, ...h.children].map((d) => snapshot(d));
  assert.deepEqual(after, before);
});

test("unsupported checkouts fail closed: attributes, autocrlf, gitlinks, skip-worktree", (t) => {
  const cases = [
    ["text attribute", (d) => { put(d, ".gitattributes", "*.txt text eol=crlf\n"); git(d, "add", "-A"); }, /attributes/],
    ["diff driver", (d) => { put(d, ".gitattributes", "*.txt diff=custom\n"); git(d, "add", "-A"); }, /attributes/],
    ["autocrlf", (d) => git(d, "config", "core.autocrlf", "true"), /autocrlf/],
    ["gitlink", (d) => git(d, "update-index", "--add", "--cacheinfo", `160000,${git(d, "rev-parse", "HEAD")},sub`), /submodule/],
    ["skip-worktree", (d) => git(d, "update-index", "--skip-worktree", "a.txt"), /skip-worktree/],
    ["filemode off", (d) => git(d, "config", "core.fileMode", "false"), /fileMode/],
  ];
  for (const [label, setup, pattern] of cases) {
    const root = sandbox(t);
    const p = makeParent(root);
    setup(p.dir);
    if (label === "text attribute" || label === "diff driver") { git(p.dir, "commit", "-qm", "attrs"); put(p.dir, "a.txt", "changed\n"); }
    if (label === "gitlink") put(p.dir, "a.txt", "changed\n");
    const art = join(root, "art");
    mkdirSync(art);
    const fz = cli("freeze", "--repo", p.dir, "--base", p.base, "--out", join(art, "f"));
    assert.equal(fz.status, 1, `${label}: ${JSON.stringify(fz.json)} ${fz.stderr}`);
    assert.match(fz.json.problems.join(), pattern, label);
  }
});

test("a binary-only attribute (-diff, binary) does not block the pilot", (t) => {
  const root = sandbox(t);
  const p = makeParent(root);
  put(p.dir, ".gitattributes", "*.dat binary\n");
  git(p.dir, "add", "-A");
  git(p.dir, "commit", "-qm", "attrs");
  put(p.dir, "bin.dat", Buffer.from([9, 9, 0]));
  const art = join(root, "art");
  mkdirSync(art);
  assert.equal(cli("freeze", "--repo", p.dir, "--base", p.base, "--out", join(art, "f")).status, 0);
});

test("a real linked worktree works as the child and reproduces from the patch", (t) => {
  const root = sandbox(t);
  const art = join(root, "artifacts");
  mkdirSync(art);
  const parent = makeParent(root);
  dirty(parent.dir, "all");
  const fz = cli("freeze", "--repo", parent.dir, "--base", parent.base, "--out", join(art, "freeze"));
  assert.equal(fz.status, 0);
  const wt = join(root, "wt");
  git(parent.dir, "worktree", "add", "-q", "--detach", wt, git(parent.dir, "rev-parse", "HEAD"));
  git(wt, "apply", "--binary", "--index", fz.json.patchFile);
  assert.equal(pre(art, fz.json.freezeFile, wt, {}).status, 0);
  assert.equal(post(art, fz.json.freezeFile, wt, {}).status, 0);
  assert.equal(cli("measure", "--freeze", fz.json.freezeFile, "--gate", "parent-final", "--out", join(art, "pf.json")).status, 0);
  const before = snapshot(parent.dir);
  const rep = cli("reproduce", "--freeze", fz.json.freezeFile, "--patch", fz.json.patchFile, "--source", parent.dir, "--scratch", join(root, "scratch"));
  assert.equal(rep.status, 0, JSON.stringify(rep.json));
  assert.equal(rep.json.result, "reproduced");
  assert.deepEqual(snapshot(parent.dir), before, "reproduce only reads the source");
  // A different patch cannot reproduce the frozen snapshot.
  writeFileSync(join(art, "other.patch"), "");
  const bad = cli("reproduce", "--freeze", fz.json.freezeFile, "--patch", join(art, "other.patch"), "--source", parent.dir, "--scratch", join(root, "scratch2"));
  assert.equal(bad.status, 1);
  assert.match(bad.json.problems[0], /not the frozen transfer patch/);
  assert.equal(cli("reproduce", "--freeze", fz.json.freezeFile, "--patch", fz.json.patchFile, "--source", parent.dir, "--scratch", join(root, "scratch")).status, 2, "scratch must be new");
  const insideReviewer = cli("reproduce", "--freeze", fz.json.freezeFile, "--patch", fz.json.patchFile, "--source", parent.dir, "--scratch", join(wt, "scratch"));
  assert.equal(insideReviewer.status, 2, "reproduction must not create files in the reviewer's checkout");
  assert.equal(existsSync(join(wt, "scratch")), false);
});

test("a planted tracked regression in the parent is carried by the patch, and the clean tree is unchanged", (t) => {
  // Mirrors the 2026-12-12 pilot: a one-line uncommitted `>` -> `>=` change.
  const root = sandbox(t);
  const art = join(root, "artifacts");
  mkdirSync(art);
  const parent = makeParent(root);
  put(parent.dir, "validate.mjs", "export const tooBig = (v, max) => v > max;\n");
  git(parent.dir, "add", "-A");
  git(parent.dir, "commit", "-qm", "validator");
  put(parent.dir, "validate.mjs", "export const tooBig = (v, max) => v >= max;\n");
  const fz = cli("freeze", "--repo", parent.dir, "--base", parent.base, "--out", join(art, "freeze"));
  assert.equal(fz.status, 0);
  assert.match(readFileSync(fz.json.patchFile, "utf8"), /^\+export const tooBig = \(v, max\) => v >= max;$/m);
  const child = makeChild(root, parent, "child");
  assert.equal(readFileSync(join(child, "validate.mjs"), "utf8").includes(">="), false, "child starts clean at HEAD");
  git(child, "apply", "--index", fz.json.patchFile);
  assert.equal(pre(art, fz.json.freezeFile, child, {}).status, 0);
});

test("usage errors exit 2", () => {
  for (const args of [[], ["bogus"], ["freeze"], ["freeze", "--repo", "relative", "--base", "x", "--out", "/x"], ["measure", "--gate", "pre"], ["compare"], ["freeze", "--wat"]]) {
    assert.equal(cli(...args).status, 2, args.join(" "));
  }
});
