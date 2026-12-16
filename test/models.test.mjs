import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./support.mjs";

const FIXTURES = join(ROOT, "test", "fixtures", "capabilities");
const read = (path) => readFileSync(path, "utf8");
const json = (name) => JSON.parse(read(join(FIXTURES, name)));
const expected = json("expected.json");

const adapter = read(join(ROOT, "t3.md"));
const section = (title) => {
  const start = adapter.indexOf(`\n## ${title}\n`);
  assert.ok(start >= 0, `t3.md has a ${title} section`);
  const end = adapter.indexOf("\n## ", start + 1);
  return adapter.slice(start, end < 0 ? undefined : end);
};

// Ids that t3.md may show as marked examples. Any other versioned model id, or any named instance, is a fixed default.
const EXAMPLES = new Set(["claude-opus-5.5", "claude-opus-5-5", "gemini-4-neon-xhigh", "opencode/opencode/gemini-4-hydrogen"]);
const VERSIONED = /\b(?:opencode\/opencode\/)?(?:claude|gpt|gemini|grok|cursor-grok|composer)-(?:[a-z]+-)?\d[\w.]*(?:-\d[\w.]*)*(?:-[a-z]+)*/g;

test("t3.md names no fixed model or instance in Models or setup-pstack", () => {
  for (const title of ["Models", "setup-pstack"]) {
    const text = section(title);
    for (const [id] of text.matchAll(VERSIONED)) assert.ok(EXAMPLES.has(id), `${title} names ${id}`);
    assert.ok(!/acpRegistry_\w+/.test(text), `${title} names a provider instance`);
  }
});

const EFFORT = new Set(["effort", "reasoningEffort", "reasoning_effort", "variant"]);
const vendor = (model) => {
  const id = model.split("/").at(-1);
  for (const name of ["claude", "gpt", "gemini"]) if (id.startsWith(`${name}-`)) return name;
  return id;
};
// "provider/model opt=value, ..." -> entries. The provider id runs to the first "/".
const entries = (value) =>
  value.split(",").map((part) => {
    const [target, ...options] = part.trim().split(/\s+/);
    const slash = target.indexOf("/");
    return { provider: target.slice(0, slash), model: target.slice(slash + 1), options: Object.fromEntries(options.map((o) => o.split("="))) };
  });

const PANELS = ["arena runners", "arena cross-judge pool", "architect runners", "interrogate reviewers"];

for (const [name, answer] of Object.entries(expected).filter(([key]) => !key.startsWith("_"))) {
  test(`expected.json for ${name} matches its fixture`, () => {
    const { providers } = json(`${name}.json`);
    assert.equal(answer.budget, "large");
    assert.equal(Object.keys(answer.roles).length, 17);
    for (const [role, value] of Object.entries(answer.roles)) {
      const picked = entries(value);
      for (const { provider, model, options } of picked) {
        const listed = providers.find((p) => p.providerInstanceId === provider);
        assert.ok(listed?.canRunChildTask, `${role}: ${provider} cannot run child tasks`);
        const spec = listed.models.find((m) => m.id === model);
        assert.ok(spec, `${role}: ${provider} does not list ${model}`);
        for (const [option, optionValue] of Object.entries(options)) {
          assert.ok(EFFORT.has(option), `${role}: unexpected option ${option}`);
          const listedOption = (spec.options ?? []).find((o) => o.id === option);
          // Copilot may not have learned a model's effort option yet, so setup writes the budget's value anyway.
          const unlearned = !listedOption && listed.driverKind === "acpRegistry" && option === "reasoning_effort" && optionValue === "xhigh";
          assert.ok(unlearned || listedOption?.values.includes(optionValue), `${role}: ${model} lists no ${option}=${optionValue}`);
        }
      }
      if (PANELS.includes(role)) {
        const vendors = picked.map((entry) => vendor(entry.model));
        assert.equal(new Set(vendors).size, vendors.length, `${role}: more than one entry for a vendor`);
      }
    }
  });
}
