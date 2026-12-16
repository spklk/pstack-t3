import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCheckout, removeTemp, upstream } from "./support.mjs";

// The generator runs from a throwaway checkout with a synthetic schema, so no captured evidence is needed.
const ROOT = makeCheckout();
const UPSTREAM = upstream();
after(() => removeTemp(ROOT));

function setup() {
  const home = mkdtempSync(join(tmpdir(), "pstack-t3-"));
  for (const dir of [".agents/skills", ".claude/skills"]) mkdirSync(join(home, dir), { recursive: true });
  const run = (...args) =>
    spawnSync("node", [join(ROOT, "generate-pstack-t3-tree.mjs"), "--upstream", UPSTREAM, ...args], {
      env: { ...process.env, PSTACK_T3_HOME: home, PSTACK_T3_BUILD: join(home, "build") },
      encoding: "utf8",
    });
  return { home, run, tree: join(home, "build"), install: join(home, ".agents", "pstack") };
}

function mdFiles(dir) {
  return readdirSync(dir, { recursive: true }).filter((p) => p.endsWith(".md")).map((p) => join(dir, p));
}

test("build renames tdd and teach, expands the adapter and absolutizes links", () => {
  const { home, run, tree, install } = setup();
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);

  assert.ok(!existsSync(join(tree, "skills", "tdd")));
  assert.match(readFileSync(join(tree, "skills", "pstack-tdd", "SKILL.md"), "utf8"), /^name: pstack-tdd$/m);
  assert.match(readFileSync(join(tree, "skills", "pstack-teach", "SKILL.md"), "utf8"), /^name: pstack-teach$/m);

  const adapter = readFileSync(join(tree, "docs", "harness", "t3.md"), "utf8");
  assert.ok(!adapter.includes("{{"), "adapter placeholders expanded");
  assert.ok(adapter.includes(`\`<pstack>\` is \`${install}\``));

  const how = readFileSync(join(tree, "skills", "how", "SKILL.md"), "utf8");
  assert.ok(how.includes(`[the T3 adapter](${install}/docs/harness/t3.md)`));

  const help = readFileSync(join(tree, "skills", "poteto-help", "SKILL.md"), "utf8");
  assert.ok(help.includes(`[\`/pstack-teach\`](${install}/skills/pstack-teach/SKILL.md)`));
  assert.ok(!/\]\(\.\.?\//.test(help), "no relative links left");

  for (const path of mdFiles(tree)) {
    const text = readFileSync(path, "utf8");
    for (const [, href] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (!href.startsWith(install)) continue;
      const target = href.slice(install.length).replace(/[#?].*/, "");
      assert.ok(existsSync(join(tree, target)), `${path} links to missing ${href}`);
    }
    if (path.endsWith("t3.md")) continue;
    assert.ok(!/(?<![\w./-])\/(tdd|teach)\b(?!-)|`(tdd|teach)`|\*\*(tdd|teach)\*\*|skills\/(tdd|teach)\//.test(text), `${path} keeps an old name`);
  }
  rmSync(home, { recursive: true, force: true });
});

test("--check passes on a fresh build and fails after drift", () => {
  const { home, run, tree } = setup();
  assert.equal(run().status, 0);
  assert.equal(run("--check").status, 0);
  writeFileSync(join(tree, "skills", "how", "SKILL.md"), "edited");
  assert.equal(run("--check").status, 1);
  rmSync(home, { recursive: true, force: true });
});

test("--install refuses to replace a skill the user owns and writes nothing", () => {
  const { home, run, install } = setup();
  mkdirSync(join(home, ".agents", "skills", "how"));
  const result = run("--install");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /how/);
  assert.ok(!existsSync(install));
  assert.deepEqual(readdirSync(join(home, ".claude", "skills")), []);
  rmSync(home, { recursive: true, force: true });
});

test("--install links every skill into both folders; --uninstall removes only those", () => {
  const { home, run, install } = setup();
  const own = join(home, ".agents", "skills", "tdd");
  mkdirSync(own);
  symlinkSync("../../.agents/skills/tdd", join(home, ".claude", "skills", "tdd"));

  assert.equal(run("--install").status, 0);
  const skills = readdirSync(join(install, "skills"));
  assert.ok(skills.length > 50);
  for (const dir of [".agents/skills", ".claude/skills"]) {
    for (const skill of skills) {
      const link = join(home, dir, skill);
      assert.ok(lstatSync(link).isSymbolicLink(), link);
      assert.equal(readlinkSync(link), join(install, "skills", skill));
    }
  }
  assert.ok(lstatSync(own).isDirectory());
  const t3call = join(home, ".local", "bin", "t3call");
  assert.equal(readlinkSync(t3call), join(install, "t3call", "t3call.mjs"));
  assert.ok(existsSync(join(install, "t3call", "t3-mcp-tools.json")));
  assert.equal(run("--check").status, 0);

  assert.equal(run("--install").status, 0, "reinstall is idempotent");

  assert.equal(run("--uninstall").status, 0);
  assert.ok(!existsSync(install));
  assert.ok(!existsSync(t3call));
  assert.deepEqual(readdirSync(join(home, ".agents", "skills")), ["tdd"]);
  assert.deepEqual(readdirSync(join(home, ".claude", "skills")), ["tdd"]);
  rmSync(home, { recursive: true, force: true });
});
