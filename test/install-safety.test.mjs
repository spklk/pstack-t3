// --doctor, --install and --uninstall safety: ownership, visibility, provenance and rollback.
// Every case runs in a temporary home with the build outside it, so a snapshot of the home shows any change.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeCheckout, removeTemp, syntheticSchema, upstream } from "./support.mjs";

// The generator runs from a throwaway checkout with a synthetic schema, so no captured evidence is needed.
const ROOT = makeCheckout();
const UPSTREAM = upstream();
after(() => removeTemp(ROOT));
const HIDE = "disable-model-invocation: true";

function setup({ upstream = UPSTREAM } = {}) {
  const base = mkdtempSync(join(tmpdir(), "pstack-t3-safety-"));
  const home = join(base, "home");
  for (const dir of [".agents/skills", ".claude/skills"]) mkdirSync(join(home, dir), { recursive: true });
  const run = (args, env = {}) =>
    spawnSync("node", [join(ROOT, "generate-pstack-t3-tree.mjs"), "--upstream", upstream, ...args], {
      env: { ...process.env, PSTACK_T3_HOME: home, PSTACK_T3_BUILD: join(base, "build"), PSTACK_T3_HIDDEN: join(home, ".agents", "hidden-skills.txt"), ...env },
      encoding: "utf8",
    });
  const install = join(home, ".agents", "pstack");
  return { base, home, run, install, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

// Every path under dir with its type, link target or contents, read without following links.
function snapshot(dir) {
  const out = {};
  const visit = (at) => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      const stats = lstatSync(path);
      if (stats.isSymbolicLink()) out[path] = `link ${readlinkSync(path)}`;
      else if (stats.isDirectory()) {
        out[path] = "dir";
        visit(path);
      } else out[path] = `file ${stats.mode & 0o777} ${readFileSync(path, "base64")}`;
    }
  };
  visit(dir);
  return out;
}

const ok = (result) => assert.equal(result.status, 0, result.stdout + result.stderr);
const failed = (result, pattern) => {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  if (pattern) assert.match(result.stdout, pattern);
};

test("doctor passes a clean install and changes nothing", () => {
  const { home, run, cleanup } = setup();
  ok(run(["--install"]));
  const before = snapshot(home);
  const result = run(["--doctor"]);
  ok(result);
  assert.match(result.stdout, /all match/);
  assert.deepEqual(snapshot(home), before);
  cleanup();
});

test("doctor reports a missing tree, broken and foreign links, each with a next step", () => {
  const { home, run, install, cleanup } = setup();
  ok(run(["--install"]));
  rmSync(join(home, ".claude", "skills", "why"));
  rmSync(join(home, ".claude", "skills", "how"));
  symlinkSync(join(home, "nowhere", "how"), join(home, ".claude", "skills", "how"));
  rmSync(join(home, ".agents", "skills", "arena"));
  mkdirSync(join(home, ".agents", "skills", "arena"));
  const before = snapshot(home);
  let result = run(["--doctor"]);
  failed(result, /MISSING \S+\/\.claude\/skills\/why is not linked\. Next: run `[^`]+--install`/);
  assert.match(result.stdout, /FOREIGN 2 paths exists and is not a pstack-t3 link\. Next: rename or remove/);
  assert.match(result.stdout, /\.claude\/skills\/how\n/);
  assert.match(result.stdout, /\.agents\/skills\/arena\n/);
  assert.deepEqual(snapshot(home), before);

  rmSync(install, { recursive: true });
  const missing = snapshot(home);
  result = run(["--doctor"]);
  failed(result, /MISSING \S+\/\.agents\/pstack does not exist\. Next: run `[^`]+--install`/);
  assert.match(result.stdout, /MISSING \d+ paths links into the install tree, but its target is missing/);
  assert.deepEqual(snapshot(home), missing);
  cleanup();
});

test("doctor reports a corrupt schema copy and leaves it as it is", () => {
  const { home, run, install, cleanup } = setup();
  ok(run(["--install"]));
  writeFileSync(join(install, "t3call", "t3-mcp-tools.json"), "{ not json");
  const before = snapshot(home);
  const result = run(["--doctor"]);
  failed(result, /SCHEMA \S+t3-mcp-tools\.json is unreadable \(.*\)\. Next: run `[^`]+--install` to copy/);
  assert.doesNotMatch(result.stdout, /STALE/);
  assert.deepEqual(snapshot(home), before);
  writeFileSync(join(install, "t3call", "t3-mcp-tools.json"), "[]");
  failed(run(["--doctor"]), /SCHEMA .*no list of named tools/);
  cleanup();
});

// The three ownership cases from docs/port-improvements.md, each rejected by all three commands before any change.
const OWNERSHIP = {
  "a wrapper pointing at a same-prefix sibling": ({ home, install }) => {
    const sibling = `${install}-old/t3call/t3call.mjs`;
    mkdirSync(dirname(sibling), { recursive: true });
    writeFileSync(sibling, "");
    rmSync(join(home, ".local", "bin", "t3call"));
    symlinkSync(sibling, join(home, ".local", "bin", "t3call"));
    return /FOREIGN \S+\/\.local\/bin\/t3call points at \S+pstack-old\/t3call\/t3call\.mjs/;
  },
  "a how link pointing at arena": ({ home, install }) => {
    rmSync(join(home, ".agents", "skills", "how"));
    symlinkSync(join(install, "skills", "arena"), join(home, ".agents", "skills", "how"));
    return /FOREIGN \S+\/\.agents\/skills\/how points at \S+\/skills\/arena, not/;
  },
  "a dangling root link": ({ home, run, install }) => {
    ok(run(["--uninstall"]));
    symlinkSync(join(home, "gone"), install);
    return /FOREIGN \S+\/\.agents\/pstack is a dangling symlink/;
  },
};

for (const [name, arrange] of Object.entries(OWNERSHIP)) {
  test(`doctor, install and uninstall all reject ${name} before changing anything`, () => {
    const context = setup();
    ok(context.run(["--install"]));
    const pattern = arrange(context);
    const before = snapshot(context.home);
    for (const command of ["--doctor", "--install", "--uninstall"]) {
      failed(context.run([command]), pattern);
      assert.deepEqual(snapshot(context.home), before, `${command} changed the home`);
    }
    context.cleanup();
  });
}

test("two installs keep setup-pstack slash-only; the list is read, never written", () => {
  const { home, run, install, cleanup } = setup();
  const list = join(home, ".agents", "hidden-skills.txt");
  writeFileSync(list, "# kept slash-only\nsetup-pstack\nsome-other-skill\n");
  const skill = join(install, "skills", "setup-pstack", "SKILL.md");
  for (let i = 0; i < 2; i++) {
    ok(run(["--install"]));
    const text = readFileSync(skill, "utf8");
    assert.equal(text.split("\n").filter((line) => line === HIDE).length, 1);
    assert.match(text, new RegExp(`^---\\n[\\s\\S]*\\n${HIDE}\\n---\\n`));
  }
  ok(run(["--check"]));
  ok(run(["--doctor"]));
  assert.equal(readFileSync(list, "utf8"), "# kept slash-only\nsetup-pstack\nsome-other-skill\n");
  assert.match(readFileSync(join(install, "skills", "how", "SKILL.md"), "utf8"), new RegExp(HIDE), "upstream flags stay");

  writeFileSync(skill, `${readFileSync(skill, "utf8")}\nlocal edit\n`);
  const result = run(["--check"]);
  failed(result, /install: skills\/setup-pstack\/SKILL\.md\n/);
  failed(run(["--doctor"]), /STALE \S+setup-pstack\/SKILL\.md differs from a fresh render/);
  cleanup();
});

test("an override the list no longer names stops --install; a visibility-only difference is reported as such", () => {
  const { home, run, install, cleanup } = setup();
  ok(run(["--install"]));
  // A local visibility override not recorded in the hidden-skills list.
  const skill = join(install, "skills", "setup-pstack", "SKILL.md");
  writeFileSync(skill, readFileSync(skill, "utf8").replace(/\n---\n/, `\n${HIDE}\n---\n`));
  const before = snapshot(home);
  failed(run(["--check"]), /install: skills\/setup-pstack\/SKILL\.md \(visibility\)/);
  failed(run(["--doctor"]), /VISIBILITY \S+setup-pstack\/SKILL\.md differs only in its slash-only flag/);
  const result = run(["--install"]);
  failed(result, /VISIBILITY \S+setup-pstack\/SKILL\.md is slash-only .* so --install would unhide it\. Next: add setup-pstack to/);
  assert.match(result.stdout, /Nothing was changed/);
  assert.deepEqual(snapshot(home), before);

  writeFileSync(skill, `${readFileSync(skill, "utf8")}\nlocal edit\n`);
  failed(run(["--doctor"]), /STALE \S+setup-pstack\/SKILL\.md differs from a fresh render/);
  cleanup();
});

for (const point of ["write", "link"]) {
  test(`an injected ${point} failure rolls back the tree and links`, () => {
    const { base, home, run, install, cleanup } = setup();
    // Lookalikes of transaction folders that belong to someone else.
    for (const name of [`.pstack-t3-stage-${process.pid}`, ".pstack-t3-txn-keep"]) {
      mkdirSync(join(home, ".agents", name));
      writeFileSync(join(home, ".agents", name, "mine"), "keep");
    }
    const empty = snapshot(base);
    let result = run(["--install"], { PSTACK_T3_INJECT: point });
    failed(result, new RegExp(`FAIL injected ${point} failure\\.\\nRolled back`));
    assert.deepEqual(snapshot(base), empty, "build, created folders and lookalikes are as before");

    // ~/.local holds the user's own file; the run creates only ~/.local/bin.
    mkdirSync(join(home, ".local"));
    writeFileSync(join(home, ".local", "mine"), "keep");
    const withLocal = snapshot(base);
    failed(run(["--install"], { PSTACK_T3_INJECT: point }), /Rolled back/);
    assert.deepEqual(snapshot(base), withLocal, "~/.local and its file stay; the created ~/.local/bin goes");

    ok(run(["--install"]));
    writeFileSync(join(install, "skills", "how", "SKILL.md"), "older content");
    rmSync(join(home, ".claude", "skills", "why"));
    const before = snapshot(base);
    result = run(["--install"], { PSTACK_T3_INJECT: point });
    failed(result, /Rolled back/);
    assert.deepEqual(snapshot(base), before);
    ok(run(["--install"]));
    assert.deepEqual(readdirSync(join(home, ".agents")).filter((name) => name.startsWith(".pstack-t3-")).sort(), [`.pstack-t3-stage-${process.pid}`, ".pstack-t3-txn-keep"].sort());
    ok(run(["--check"]));
    assert.ok(existsSync(join(base, "build", "skills", "how", "SKILL.md")));
    cleanup();
  });
}

test("a failed restore retains the original tree and reports where to find it", () => {
  const { base, run, install, cleanup } = setup();
  ok(run(["--install"]));
  const skill = join("skills", "how", "SKILL.md");
  writeFileSync(join(install, skill), "original contents");
  const preload = join(base, "fail-restore.cjs");
  writeFileSync(preload, `
    const fs = require("node:fs"), rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      if (src.endsWith("/old") && dest === ${JSON.stringify(install)}) throw Error("cannot restore tree");
      return rename(src, dest);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  const result = run(["--install"], { NODE_OPTIONS: `--require="${preload}"`, PSTACK_T3_INJECT: "link" });
  failed(result, /Rollback was incomplete/);
  const backup = result.stdout.match(/original tree retained at (.+?);/)[1];
  assert.equal(readFileSync(join(backup, skill), "utf8"), "original contents");
  cleanup();
});

test("a legacy marker reports unknown provenance even when every file matches", () => {
  const { home, run, install, cleanup } = setup();
  ok(run(["--install"]));
  const marker = join(install, ".pstack-t3");
  writeFileSync(marker, readFileSync(marker, "utf8").split("\n")[0] + "\n");
  const before = snapshot(home);
  const result = run(["--doctor"]);
  failed(result, /PROVENANCE \S+\.pstack-t3 records paths only, so the upstream commit is unknown even if every file matches/);
  assert.match(result.stdout, /\(provenance 1\)/);
  assert.deepEqual(snapshot(home), before);
  cleanup();
});

test("the marker records the upstream commit and dirty state", () => {
  const scratch = mkdtempSync(join(tmpdir(), "pstack-t3-upstream-"));
  cpSync(join(UPSTREAM, "pstack"), join(scratch, "pstack"), { recursive: true });
  // A git hook exports GIT_DIR and GIT_INDEX_FILE; drop every GIT_* so these commands cannot reach this repository.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => spawnSync("git", ["-C", scratch, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { env, encoding: "utf8" });
  ok(git("init", "-q"));
  assert.equal(realpathSync(git("rev-parse", "--show-toplevel").stdout.trim()), realpathSync(scratch));
  ok(git("add", "-A"));
  ok(git("commit", "-q", "--no-verify", "-m", "pin"));
  const commit = git("rev-parse", "HEAD").stdout.trim();

  const { run, install, cleanup } = setup({ upstream: scratch });
  ok(run(["--install"]));
  const marker = () => readFileSync(join(install, ".pstack-t3"), "utf8");
  assert.match(marker(), new RegExp(`^upstream-commit: ${commit}\\nupstream-dirty: false\\n`, "m"));

  writeFileSync(join(scratch, "pstack", "untracked.txt"), "x");
  failed(run(["--doctor"]), /PROVENANCE \S+ records upstream \w+ \(dirty: false\), but the checkout is \w+ \(dirty: true\)/);
  ok(run(["--install"]));
  assert.match(marker(), /^upstream-dirty: true$/m);
  cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

test("a file nobody generated stops --install and --uninstall; doctor names it", () => {
  const { base, run, install, cleanup } = setup();
  ok(run(["--install"]));
  writeFileSync(join(install, "skills", "how", "my-notes.md"), "keep");
  const before = snapshot(base);
  failed(run(["--doctor"]), /FOREIGN \S+my-notes\.md is not a file this generator wrote; --install and --uninstall refuse while it is there\. Next: move it out of/);
  for (const command of ["--install", "--uninstall"]) {
    const result = run([command]);
    failed(result, /FAIL FOREIGN \S+my-notes\.md is not a file this generator wrote\. Next: move it out of/);
    assert.match(result.stdout, /Nothing was changed/);
    assert.deepEqual(snapshot(base), before, command);
  }
  cleanup();
});

test("a file an earlier build listed in its manifest is removed as a leftover", () => {
  const { home, run, install, cleanup } = setup();
  ok(run(["--install"]));
  const old = join(install, "skills", "how", "dropped-upstream.md");
  writeFileSync(old, "generated once");
  const manifest = join(install, ".pstack-t3-files");
  writeFileSync(manifest, `${readFileSync(manifest, "utf8")}skills/how/dropped-upstream.md\n`);
  failed(run(["--doctor"]), /STALE \S+dropped-upstream\.md was written by an earlier build and is no longer generated/);
  ok(run(["--install"]));
  assert.ok(!existsSync(old));
  ok(run(["--doctor"]));
  ok(run(["--uninstall"]));
  assert.ok(!existsSync(install));
  assert.ok(existsSync(join(home, ".agents", "skills")));
  cleanup();
});

test("an empty or unrecognizable marker does not make a tree ours", () => {
  for (const marker of ["", "Generated by me. Do not edit.\n", "pstack\n"]) {
    const { base, run, install, cleanup } = setup();
    mkdirSync(join(install, "skills", "how"), { recursive: true });
    writeFileSync(join(install, ".pstack-t3"), marker);
    writeFileSync(join(install, "skills", "how", "SKILL.md"), "the user's own");
    const before = snapshot(base);
    for (const command of ["--doctor", "--install", "--uninstall"]) {
      failed(run([command]), /FOREIGN \S+\/\.agents\/pstack has no recognizable \.pstack-t3 marker/);
      assert.deepEqual(snapshot(base), before, `${command} with marker ${JSON.stringify(marker)}`);
    }
    cleanup();
  }
});

test("an install with a legacy marker and no manifest still reinstalls and uninstalls", () => {
  const { run, install, cleanup } = setup();
  ok(run(["--install"]));
  const marker = join(install, ".pstack-t3");
  const legacy = () => writeFileSync(marker, readFileSync(marker, "utf8").split("\n")[0] + "\n");
  legacy();
  rmSync(join(install, ".pstack-t3-files"));
  writeFileSync(join(install, "extra.md"), "not generated");
  failed(run(["--install"]), /FAIL FOREIGN \S+extra\.md is not a file this generator wrote/);
  rmSync(join(install, "extra.md"));
  ok(run(["--install"]));
  ok(run(["--check"]));
  legacy();
  ok(run(["--uninstall"]));
  assert.ok(!existsSync(install));
  cleanup();
});

test("the build target never replaces the home, install, checkout, upstream or an unowned tree", () => {
  // A copied checkout and upstream, so a broken guard could only hit copies.
  const scratch = mkdtempSync(join(tmpdir(), "pstack-t3-build-guard-"));
  const checkout = join(scratch, "checkout");
  cpSync(ROOT, checkout, { recursive: true });
  mkdirSync(join(checkout, "docs"));
  writeFileSync(join(checkout, "docs", "keep.md"), "keep");
  const upstream = join(scratch, "upstream");
  cpSync(join(UPSTREAM, "pstack"), join(upstream, "pstack"), { recursive: true });
  const unowned = join(scratch, "unowned");
  mkdirSync(unowned);
  writeFileSync(join(unowned, "keep"), "keep");
  const { base, home, cleanup } = setup();
  writeFileSync(join(home, "keep"), "keep");
  const run = (out, ...args) =>
    spawnSync("node", [join(checkout, "generate-pstack-t3-tree.mjs"), "--upstream", upstream, ...args], {
      env: { ...process.env, PSTACK_T3_HOME: home, PSTACK_T3_BUILD: out, PSTACK_T3_HIDDEN: join(home, "none") },
      encoding: "utf8",
    });
  ok(run(join(base, "build"), "--install"));
  const cases = [
    [home, /would replace the home/],
    [base, /would replace the home/],
    [join(home, ".agents", "pstack"), /would replace the install/],
    [join(home, ".agents", "pstack", "skills"), /is inside the install/],
    [join(home, ".claude", "skills", "other"), /is inside a skill folder/],
    [join(home, ".local", "bin", "other"), /is inside the t3call folder/],
    [checkout, /would replace this checkout/],
    [join(checkout, "docs"), /is inside this checkout but outside its build\/ folder/],
    [join(upstream, "pstack"), /is inside the upstream checkout/],
    [unowned, /unowned has no recognizable \.pstack-t3 marker/],
  ];
  for (const [out, pattern] of cases) {
    const before = [snapshot(scratch), snapshot(base)];
    for (const args of [[], ["--install"]]) {
      const result = run(out, ...args);
      failed(result, pattern);
      assert.match(result.stdout, /Next: (set PSTACK_T3_BUILD to a folder of its own|move it aside if it is yours, or choose another PSTACK_T3_BUILD)/);
    }
    assert.deepEqual([snapshot(scratch), snapshot(base)], before, out);
  }
  ok(run(join(checkout, "build", "pstack")));
  cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

test("a filesystem error is reported, not read as an absent path", () => {
  const { base, home, run, cleanup } = setup();
  writeFileSync(join(home, ".local"), "a file where a folder belongs");
  const before = snapshot(base);
  const result = run(["--install"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /ENOTDIR/);
  assert.deepEqual(snapshot(base), before);
  cleanup();
});

test("doctor never calls an upstream without git provenance clean", () => {
  const scratch = mkdtempSync(join(tmpdir(), "pstack-t3-nogit-"));
  cpSync(join(UPSTREAM, "pstack"), join(scratch, "pstack"), { recursive: true });
  const { run, install, cleanup } = setup({ upstream: scratch });
  ok(run(["--install"]));
  assert.match(readFileSync(join(install, ".pstack-t3"), "utf8"), /^upstream-commit: unknown\nupstream-dirty: unknown\n/m);
  const result = run(["--doctor"]);
  failed(result, /revision unknown/);
  assert.match(result.stdout, /PROVENANCE \S+ cannot be confirmed: the tree records upstream unknown/);
  assert.doesNotMatch(result.stdout, /clean|all match/);
  cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

// ---- a public-style checkout has no captured schema: t3call.mjs --refresh-schemas makes the first one --------------

// A checkout with no evidence/ at all, and the same generator pointed at it.
function bare() {
  const checkout = makeCheckout({ schema: false });
  const { base, home, install, cleanup } = setup();
  const run = (args, env = {}) =>
    spawnSync("node", [join(checkout, "generate-pstack-t3-tree.mjs"), "--upstream", UPSTREAM, ...args], {
      env: { ...process.env, PSTACK_T3_HOME: home, PSTACK_T3_BUILD: join(base, "build"), PSTACK_T3_HIDDEN: join(home, "none"), ...env },
      encoding: "utf8",
    });
  const capture = () => {
    mkdirSync(join(checkout, "evidence"));
    writeFileSync(join(checkout, "evidence", "t3-mcp-tools.json"), syntheticSchema());
  };
  return { checkout, home, install, run, capture, cleanup: () => (cleanup(), removeTemp(checkout)) };
}

test("without a schema copy the build and install work, say so, and doctor reports it read-only", () => {
  const { checkout, home, install, run, cleanup } = bare();
  ok(run([]));
  const installed = run(["--install"]);
  ok(installed);
  assert.match(installed.stdout, /No T3 tool schema copy yet.*--refresh-schemas/);
  assert.ok(existsSync(join(install, "t3call", "t3call.mjs")));
  assert.ok(!existsSync(join(install, "t3call", "t3-mcp-tools.json")));
  ok(run(["--check"]));

  const before = [snapshot(home), snapshot(checkout)];
  const result = run(["--doctor"]);
  failed(result, new RegExp(`SCHEMA \\S+evidence/t3-mcp-tools\\.json is absent .*Next: capture it with \`node \\S+t3call\\.mjs --refresh-schemas\` inside a running T3 Code session, then run`));
  assert.equal(result.stdout.match(/^[A-Z]+ /gm).join("").replace(/\s/g, ""), "SCHEMA", "schema is the only finding");
  assert.deepEqual([snapshot(home), snapshot(checkout)], before, "doctor wrote nothing");
  assert.ok(!existsSync(join(checkout, "evidence")));
  cleanup();
});

test("a captured schema is installed on the next --install, and doctor then finds nothing", () => {
  const { checkout, install, run, capture, cleanup } = bare();
  ok(run(["--install"]));
  capture();
  failed(run(["--check"]), /t3call\/t3-mcp-tools\.json \(missing\)/);
  ok(run(["--install"]));
  assert.equal(readFileSync(join(install, "t3call", "t3-mcp-tools.json"), "utf8"), readFileSync(join(checkout, "evidence", "t3-mcp-tools.json"), "utf8"));
  ok(run(["--check"]));
  assert.match(run(["--doctor"]).stdout, /schema all match/);
  cleanup();
});

test("a locally added schema in a schema-less install is not adopted or deleted", () => {
  const { install, run, cleanup } = bare();
  ok(run(["--install"]));
  const foreign = join(install, "t3call", "t3-mcp-tools.json");
  writeFileSync(foreign, syntheticSchema());
  for (const command of ["--install", "--uninstall"]) {
    failed(run([command]), /FOREIGN .*t3-mcp-tools\.json/);
    assert.equal(readFileSync(foreign, "utf8"), syntheticSchema());
  }
  cleanup();
});

test("reinstalling from a checkout that lost its capture keeps the installed schema copy", () => {
  const { checkout, install, run, capture, cleanup } = bare();
  capture();
  ok(run(["--install"]));
  const copy = readFileSync(join(install, "t3call", "t3-mcp-tools.json"), "utf8");
  removeTemp(join(checkout, "evidence"));
  failed(run(["--doctor"]), /SCHEMA \S+evidence\/t3-mcp-tools\.json is absent/);
  ok(run(["--install"]));
  assert.equal(readFileSync(join(install, "t3call", "t3-mcp-tools.json"), "utf8"), copy);
  // A damaged installed copy is not carried forward.
  writeFileSync(join(install, "t3call", "t3-mcp-tools.json"), "{ not json");
  ok(run(["--install"]));
  assert.ok(!existsSync(join(install, "t3call", "t3-mcp-tools.json")));
  cleanup();
});
