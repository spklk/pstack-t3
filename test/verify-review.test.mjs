import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { syntheticSchema } from "./support.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Synthetic IDs in the shapes T3 and the Claude SDK log really use: `[time] NTIVE: {...}` provider-log lines
// and t3_thread_read activity items whose itemId carries the SDK's own msg_/toolu_ ids.
const INSTANCE = "claudeAgent";
const THREAD = "thread:delegated-task:command%3Amcp%3Aaaaa%3Adelegate-task%3Areview-1";
const RUN = (n) => `run:thread:${encodeURIComponent(THREAD)}:ordinal:${n}`;
const SESSION = `provider-session:provider-instance:${INSTANCE}:thread:${encodeURIComponent(THREAD)}:11111111-1111-1111-1111-111111111111`;

const record = (direction, payload, providerSessionId = SESSION) =>
  `[2026-12-12T10:00:00.000Z] NTIVE: ${JSON.stringify({ provider: INSTANCE, protocol: "claude-agent-sdk.query", kind: "protocol", providerSessionId, event: { direction, stage: "decoded", payload } })}`;
const open = (effort = "high", model = "claude-opus-5-5") => record("outgoing", { type: "query.open", options: { model, effort, sessionId: "sdk-1" } });
const answer = (id, { model = "claude-opus-5-5", tool } = {}) =>
  record("incoming", { type: "assistant", session_id: "sdk-1", message: { id, role: "assistant", ...(model ? { model } : {}), content: [{ type: "text", text: "x" }, ...(tool ? [{ type: "tool_use", id: tool }] : [])] } });
const result = (extra = {}) => record("incoming", { type: "result", subtype: "success", is_error: false, terminal_reason: "completed", ...extra });

// Run 1 answered msg_A (with tool toolu_B) and msg_C; run 2 answered msg_D.
const goodLog = () => [open(), answer("msg_A", { tool: "toolu_B" }), answer("msg_C"), result(), open(), answer("msg_D")];
const item = (position, id, n) => ({ position, itemId: `turn-item:provider:${INSTANCE}:native-item:${id}`, runId: RUN(n), type: "assistant_message" });
const goodItems = () => [item(0, "msg_A%3Atext%3A0", 1), item(1, "toolu_B", 1), item(2, "msg_C%3Atext%3A0", 1), item(3, "msg_D%3Atext%3A0", 2)];
const run = (n, extra = {}) => ({ runId: RUN(n), ordinal: n, status: "completed", providerInstanceId: INSTANCE, model: "claude-opus-5-5", executedModel: "claude-opus-5-5", completedAt: "2026-12-12T10:05:00.000Z", ...extra });
const page = ({ items = goodItems(), runs = [run(2, { status: "running", completedAt: null }), run(1)], hasMore = true, threadId = THREAD } = {}) => ({ thread: { threadId }, recentRuns: runs, items, hasMore });

function seat({ role = {}, args = {}, res = {}, runId = RUN(1) } = {}) {
  const target = { providerInstanceId: INSTANCE, model: "claude-opus-5-5", ...args };
  return {
    seat: "reviewer",
    role: { providerInstanceId: INSTANCE, model: "claude-opus-5-5", ...role },
    delegate: { args: { target }, result: { taskId: "task-1", childThreadId: THREAD, childRunId: runId, providerInstanceId: INSTANCE, model: "claude-opus-5-5", options: [], ...res } },
    thread: ["thread.json"],
    log: "provider.log",
  };
}

function setup({ log = goodLog().join("\n") + "\n", thread = page() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "verify-review-"));
  // A private copy of verify-review and t3call with a synthetic schema, so --live never needs captured evidence.
  for (const name of ["verify-review.mjs", "t3call.mjs"]) cpSync(join(ROOT, name), join(dir, name));
  writeFileSync(join(dir, "t3-mcp-tools.json"), syntheticSchema());
  const VERIFY = join(dir, "verify-review.mjs");
  const write = (name, content) => (writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content)), join(dir, name));
  write("thread.json", thread);
  write("provider.log", log);
  const env = { ...process.env, T3_ACP_MCP_NODE: join(dir, "fake.cjs"), T3_ACP_MCP_ENTRYPOINT: "", T3CALL_STATE: join(dir, "state"), FAKE_CALLS: join(dir, "calls.log") };
  const run = (...args) => spawnSync("node", [VERIFY, ...args], { env, encoding: "utf8", cwd: dir });
  const check = (seats) => {
    const out = run("check", "--seats", write("seats.json", { seats: [].concat(seats) }), "--json");
    return { status: out.status, ...(out.stdout ? JSON.parse(out.stdout).seats[0] : { stderr: out.stderr }) };
  };
  return { dir, write, run, check };
}
const done = (ctx) => rmSync(ctx.dir, { recursive: true, force: true });
const why = (verdict, axis) => (verdict.reasons[axis].mismatch.concat(verdict.reasons[axis].insufficient)).join(" | ");

test("a complete chain verifies the model, and effort the log only records as requested stays insufficient", () => {
  const ctx = setup();
  const model = ctx.check(seat());
  assert.equal(model.status, 0, JSON.stringify(model));
  assert.deepEqual(model.states, { chain: "verified", model: "verified", effort: "not requested" });
  assert.deepEqual(model.seen, { models: ["claude-opus-5-5"], requested: "high", answers: 2 }, "the resumed run's msg_D is not counted");

  const effort = ctx.check(seat({ role: { effort: "high" }, args: { options: { effort: "high" } }, res: { options: [{ id: "effort", value: "high" }] } }));
  assert.equal(effort.status, 3);
  assert.deepEqual(effort.states, { chain: "verified", model: "verified", effort: "insufficient" });
  assert.match(why(effort, "effort"), /requested at the provider \(effort high\) but this log never records/);
  done(ctx);
});

test("a resumed session is scoped per run: run 2's answers never count for run 1, and an unfinished run 2 is not verified", () => {
  const ctx = setup({ log: [open(), answer("msg_A", { tool: "toolu_B" }), answer("msg_C"), result(), open(), answer("msg_D", { model: "claude-haiku-5-5" })].join("\n") });
  assert.equal(ctx.check(seat()).states.model, "verified");
  ctx.write("thread.json", page({ hasMore: false }));
  const second = ctx.check(seat({ runId: RUN(2) }));
  assert.equal(second.states.model, "insufficient", "run 2 is still running and its query has no result");
  assert.match(why(second, "chain"), /run is running/);
  assert.match(why(second, "chain"), /no successful result/);
  done(ctx);
});

test("a same-brief or same-model log from another provider session cannot verify", () => {
  const other = `provider-session:provider-instance:${INSTANCE}:thread:${encodeURIComponent("thread:other")}:22222222-2222-2222-2222-222222222222`;
  const ctx = setup({ log: [record("outgoing", { type: "query.open", options: { model: "claude-opus-5-5", effort: "high" } }, other), answer("msg_A", { tool: "toolu_B" }).replace(SESSION, other), answer("msg_C").replace(SESSION, other), result().replace(SESSION, other)].join("\n") });
  const verdict = ctx.check(seat());
  assert.equal(verdict.overall, "insufficient");
  assert.match(why(verdict, "chain"), /another provider session/);

  // Same thread, but the answers carry native ids T3 recorded under a different run.
  const swapped = setup({ thread: page({ items: goodItems().map((i) => ({ ...i, runId: RUN(2) })) }) });
  assert.match(why(swapped.check(seat()), "chain"), /no log answer carries a native id of this run/);
  done(ctx);
  done(swapped);
});

test("one child run cannot satisfy two panel seats", () => {
  const ctx = setup();
  const verdict = ctx.check([seat(), seat()]);
  assert.equal(verdict.status, 3);
  assert.match(why(verdict, "chain"), /same child run/);
  done(ctx);
});

test("a Copilot session log is observation only, even with the right model and effort", () => {
  const events = [{ type: "session.start", data: { sessionId: "s", reasoningEffort: "high" } }, { type: "user.message", data: { content: "Review round 1: same brief" } }, { type: "assistant.message", data: { model: "gpt-6.2-sol" } }];
  const ctx = setup({ log: events.map((e) => JSON.stringify(e)).join("\n") });
  const copilot = seat({ role: { providerInstanceId: "copilot", model: "gpt-6.2-sol", effort: "high" }, args: { providerInstanceId: "copilot", model: "gpt-6.2-sol", options: { reasoning_effort: "high" } }, res: { providerInstanceId: "copilot", model: "gpt-6.2-sol", options: [{ id: "reasoning_effort", value: "high" }] } });
  const verdict = ctx.check({ ...copilot, thread: [] });
  assert.equal(verdict.overall, "insufficient");
  assert.equal(verdict.states.model, "insufficient");
  assert.match(why(verdict, "chain"), /observation only/);
  assert.equal(verdict.seen.unbridged, true);
  done(ctx);
});

test("stale, partial or unreadable provider evidence never turns green", () => {
  const cases = {
    "an answer without a model": [[open(), answer("msg_A", { tool: "toolu_B", model: null }), answer("msg_C"), result()], /carries no model/],
    "no result after the last answer": [[open(), answer("msg_A", { tool: "toolu_B" }), answer("msg_C")], /no successful result/],
    "a failed result": [[open(), answer("msg_A", { tool: "toolu_B" }), answer("msg_C"), result({ is_error: true })], /no successful result/],
    "a result before the last answer": [[open(), answer("msg_A", { tool: "toolu_B" }), result(), answer("msg_C")], /no successful result/],
    "a T3 message missing from the log": [[open(), answer("msg_A", { tool: "toolu_B" }), result()], /absent from the log/],
    "a T3 tool-use id missing from the log": [[open(), answer("msg_A"), answer("msg_C"), result()], /absent from the log/],
    "a different run in the same query": [[open(), answer("msg_A", { tool: "toolu_B" }), answer("msg_D"), answer("msg_C"), result()], /on this run/],
    "success from a different session of the same thread": [[open(), answer("msg_A", { tool: "toolu_B" }), answer("msg_C"), result().replace(SESSION, SESSION + "-other")], /unique result/],
    "an answer no T3 item accounts for": [[open(), answer("msg_A", { tool: "toolu_B" }), answer("msg_C"), answer("msg_X"), result()], /no T3 item accounts/],
    "an unreadable line": [[open(), "[2026-12-12T10:00:00.000Z] NTIVE: {not json", answer("msg_A", { tool: "toolu_B" }), answer("msg_C"), result()], /line 2 is unreadable/],
    "an answer before any query": [[answer("msg_A", { tool: "toolu_B" }), open(), answer("msg_C"), result()], /before any query.open/],
    "answers split across queries": [[open(), answer("msg_A", { tool: "toolu_B" }), result(), open(), answer("msg_C"), result()], /span more than one/],
  };
  for (const [name, [lines, pattern]] of Object.entries(cases)) {
    const ctx = setup({ log: lines.join("\n") });
    const verdict = ctx.check(seat());
    assert.equal(verdict.overall, "insufficient", name);
    assert.notEqual(verdict.states.model, "verified", name);
    assert.match(why(verdict, "chain") + why(verdict, "model"), pattern, name);
    done(ctx);
  }
});

test("T3's own record must be complete, for this thread, and show a completed run", () => {
  const cases = {
    "another thread": [page({ threadId: "thread:other" }), /is for thread:other/],
    "a gap in positions": [page({ items: [goodItems()[0], { ...goodItems()[2], position: 5 }] }), /not contiguous/],
    "pages that stop early": [page({ items: goodItems().slice(0, 3), hasMore: true }), /stop before this run's last item/],
    "an unknown run": [page({ runs: [run(2)] }), /not in the thread's recentRuns/],
    "a run that has not completed": [page({ runs: [run(1, { status: "running", completedAt: null })] }), /run is running/],
  };
  for (const [name, [thread, pattern]] of Object.entries(cases)) {
    const ctx = setup({ thread });
    const verdict = ctx.check(seat());
    assert.equal(verdict.overall, "insufficient", name);
    assert.match(why(verdict, "chain"), pattern, name);
    done(ctx);
  }
});

test("requests and answers that differ from the role are mismatches", () => {
  const ctx = setup();
  const model = ctx.check(seat({ role: { model: "claude-sonnet-5-5" } }));
  assert.equal(model.status, 1);
  assert.match(why(model, "model"), /answered by claude-opus-5-5, role wants claude-sonnet-5-5/);
  assert.match(why(ctx.check(seat({ role: { effort: "high" }, args: {}, res: { options: [{ id: "effort", value: "high" }] } })), "effort"), /submitted none \(option omitted\)/);
  assert.match(why(ctx.check(seat({ role: { effort: "xhigh" }, args: { options: { effort: "xhigh" } }, res: { options: [{ id: "effort", value: "xhigh" }] } })), "effort"), /provider query requested effort high, role wants xhigh/);
  assert.match(why(ctx.check(seat({ role: { providerInstanceId: "codex" } })), "chain"), /role wants codex/);
  assert.match(why(ctx.check(seat({ res: { providerInstanceId: "copilot" } })), "chain"), /T3 accepted copilot/);
  assert.match(why(ctx.check(seat({ role: { effort: "high" }, args: { options: { effort: "high" } }, res: { options: [] } })), "effort"), /does not echo an effort option/);
  done(ctx);
});

test("check is read-only and rejects bad usage", () => {
  const ctx = setup();
  const seats = ctx.write("seats.json", { seats: [seat()] });
  const before = [readdirSync(ctx.dir).sort(), readFileSync(seats, "utf8"), readFileSync(join(ctx.dir, "provider.log"), "utf8")];
  const out = ctx.run("check", "--seats", seats);
  assert.equal(out.status, 0, out.stdout);
  assert.match(out.stdout, /Patch verification: not assessed/);
  assert.equal(out.stdout.includes("\"text\""), false);
  assert.deepEqual([readdirSync(ctx.dir).sort(), readFileSync(seats, "utf8"), readFileSync(join(ctx.dir, "provider.log"), "utf8")], before);
  assert.equal(ctx.run("check").status, 2);
  assert.equal(ctx.run("check", "--seats", ctx.write("empty.json", { seats: [] })).status, 2);
  done(ctx);
});

// ---- preflight ----------------------------------------------------------------------------------------

const CAPABILITIES = {
  inheritedProviderInstanceId: "codex",
  providers: [
    { providerInstanceId: "codex", canRunChildTask: true, canRunCrossProviderChildTask: true, models: [{ id: "gpt-6.1-sol", options: [{ id: "reasoningEffort", values: ["low", "high"] }] }] },
    { providerInstanceId: "copilot", canRunChildTask: true, canRunCrossProviderChildTask: true, constraints: ["no worktrees"], omittedModels: 2, models: [{ id: "gemini-4-argon", options: [] }] },
    { providerInstanceId: "opencode", canRunChildTask: false, canRunCrossProviderChildTask: false, models: [] },
  ],
};
const intent = (providerInstanceId, model, effort) => ({ seat: `${providerInstanceId}/${model}`, role: { providerInstanceId, model, effort } });

test("preflight reads a saved capability list and reports ok, unknown and unavailable without evidence claims", () => {
  const ctx = setup();
  const seats = ctx.write("pre.json", { seats: [intent("codex", "gpt-6.1-sol", "high"), intent("codex", "gpt-6.1-sol", "max"), intent("copilot", "gemini-4-argon", "high"), intent("copilot", "other"), intent("opencode", "m"), intent("nope", "m")] });
  const out = ctx.run("preflight", "--seats", seats, "--capabilities", ctx.write("caps.json", CAPABILITIES), "--json");
  const body = JSON.parse(out.stdout);
  assert.equal(out.status, 1);
  assert.equal(body.evidence, false);
  assert.deepEqual(body.seats.map((s) => s.state), ["ok", "unavailable", "unknown", "unknown", "unavailable", "unavailable"]);
  assert.match(body.seats[0].notes.join(), /submit effort as reasoningEffort/);
  assert.match(body.seats[2].message, /does not warm up/);
  done(ctx);
});

test("--live makes exactly one orchestrator_capabilities call and is never implicit", () => {
  const ctx = setup();
  ctx.write("fake.cjs", `#!/usr/bin/env node\nrequire("fs").appendFileSync(process.env.FAKE_CALLS, process.argv[3] + " " + process.argv[4] + "\\n");\nconsole.log(JSON.stringify({ content: [], structuredContent: ${JSON.stringify(CAPABILITIES)}, isError: false }));\n`);
  chmodSync(join(ctx.dir, "fake.cjs"), 0o755);
  const seats = ctx.write("pre.json", { seats: [intent("codex", "gpt-6.1-sol", "high"), intent("codex", "gpt-6.1-sol")] });
  assert.equal(ctx.run("preflight", "--seats", seats, "--live").status, 0);
  assert.deepEqual(readFileSync(join(ctx.dir, "calls.log"), "utf8").trim().split("\n"), ["orchestrator_capabilities {}"]);
  assert.equal(existsSync(join(ctx.dir, "state")), false, "a read-only call writes no audit entry");
  assert.equal(ctx.run("preflight", "--seats", seats).status, 2);
  done(ctx);
});

// ---- native Claude transcript (<sdk session id>.jsonl): the runtime's record of the CONFIGURED effort -----------
// Sanitized, evidence-shaped: one `assistant` record per content block, `api-request` records, msg_ ids equal to the
// provider log's, req_ ids, `effort` + `perTurnEffort`. The SECRET marker proves no content is ever printed.
const SECRET = "SECRET-PROMPT-TEXT";
const tAnswer = (id, req, { effort = "high", per = effort, model = "claude-opus-5-5", session = "sdk-1", side = false, blocks = 2, ref = `ref-${req}` } = {}) =>
  Array.from({ length: blocks }, (_, i) => JSON.stringify({ type: "assistant", isSidechain: side, sessionId: session, requestId: `req_${req}`, requestRef: ref, requestedModel: model, effort, perTurnEffort: per, message: { id, model, content: [{ type: "text", text: SECRET }], usage: { output_tokens_details: { thinking_tokens: i * 700 } } } }));
const tRequest = (req, effort = "high", ref = `ref-${req}`) => JSON.stringify({ type: "api-request", sessionId: "sdk-1", id: ref, params: { model: "claude-opus-5-5", output_config: { effort } } });
const tUser = () => JSON.stringify({ type: "user", sessionId: "sdk-1", message: { role: "user", content: SECRET } });
// Run 1: msg_A, msg_C. Run 2 (resumed, same SDK session and file): msg_D, deliberately at another effort.
const goodTranscript = () => [tUser(), tRequest("A"), ...tAnswer("msg_A", "A"), tRequest("C"), ...tAnswer("msg_C", "C"), tRequest("D", "low"), ...tAnswer("msg_D", "D", { effort: "low" })].join("\n") + "\n";
const effortSeat = (extra = {}) => seat({ role: { effort: "high" }, args: { options: { effort: "high" } }, res: { options: [{ id: "effort", value: "high" }] }, ...extra });
const withTranscript = (ctx, lines, name = "sdk-1.jsonl") => (ctx.write(name, lines), { ...effortSeat(), transcript: name });

test("a native transcript bound by msg ids verifies the configured effort, per run, and keeps the answer text out of the output", () => {
  const ctx = setup();
  const verdict = ctx.check(withTranscript(ctx, goodTranscript()));
  assert.equal(verdict.status, 0, JSON.stringify(verdict));
  assert.deepEqual(verdict.states, { chain: "verified", model: "verified", effort: "verified" });
  assert.deepEqual(verdict.seen, { models: ["claude-opus-5-5"], requested: "high", answers: 2, recordedEffort: ["high"], recordedAnswers: 2 }, "run 2's msg_D at effort low is not counted for run 1");
  const text = ctx.run("check", "--seats", join(ctx.dir, "seats.json"));
  assert.match(text.stdout, /effort recorded by the Claude runtime on 2 answer\(s\) high \(configured, not reasoning used\)/);
  assert.equal((text.stdout + text.stderr).includes(SECRET), false);

  // The resumed run is judged on its own answers: its recorded `low` is a mismatch against a `high` role.
  const resumed = setup({ log: [...goodLog(), result()].join("\n"), thread: page({ hasMore: false, runs: [run(2), run(1)] }) });
  const second = resumed.check({ ...withTranscript(resumed, goodTranscript()), delegate: effortSeat({ runId: RUN(2) }).delegate });
  assert.match(why(second, "effort"), /recorded effort low on this run's answers, role wants high/);
  done(ctx);
  done(resumed);
});

test("no named transcript, or a missing one, leaves effort insufficient as before", () => {
  const ctx = setup();
  const plain = ctx.check(effortSeat());
  assert.equal(plain.states.effort, "insufficient");
  assert.equal(why(plain, "effort"), "requested at the provider (effort high) but this log never records the effort a run used");
  assert.equal(plain.seen.recordedEffort, undefined);
  const gone = ctx.check({ ...effortSeat(), transcript: "sdk-1.jsonl" });
  assert.equal(gone.states.effort, "insufficient");
  assert.match(why(gone, "effort"), /no transcript at sdk-1\.jsonl/);
  // A transcript never replaces the other links: without T3's echoed effort option the axis stays insufficient.
  const noEcho = withTranscript(ctx, goodTranscript());
  noEcho.delegate.result.options = [];
  const verdict = ctx.check(noEcho);
  assert.equal(verdict.states.effort, "insufficient");
  assert.match(why(verdict, "effort"), /does not echo an effort option/);
  const s = withTranscript(ctx, goodTranscript());
  assert.equal(ctx.check([s, s]).states.effort, "insufficient");
  s.delegate.result.providerInstanceId = "other-instance";
  assert.equal(ctx.check(s).states.effort, "insufficient");
  done(ctx);
});

test("a transcript that is unrelated, partial, ambiguous or contradictory never verifies effort", () => {
  const ctx = setup();
  const good = goodTranscript().trim().split("\n");
  const cases = {
    "same session file, other messages": [tRequest("X"), ...tAnswer("msg_X", "X"), ...tAnswer("msg_Y", "Y")],
    "one answer of the run is absent": good.filter((l) => !l.includes('"msg_C"')),
    "another SDK session id in the records": good.map((l) => l.replaceAll('"sdk-1"', '"sdk-9"')),
    "a sidechain record": [...good.slice(0, 3), ...tAnswer("msg_C", "C", { side: true }), ...good.slice(5)].filter((l, i, all) => !(l.includes('"msg_C"') && l.includes('"isSidechain":false') && all.some((m) => m.includes('"isSidechain":true')))),
    "effort and perTurnEffort disagree": good.map((l) => l.replace('"perTurnEffort":"high"', '"perTurnEffort":"xhigh"')),
    "the outgoing request disagrees with the stamp": good.map((l) => (l.includes('"id":"ref-C"') ? l.replace('"effort":"high"', '"effort":"low"') : l)),
    "the referenced request is absent": good.filter((l) => !l.includes('"id":"ref-C"')),
    "the request id is ambiguous": [...good, tRequest("C")],
    "the reference resolves to another session": good.map((l) => l.includes('"id":"ref-C"') ? l.replace("sdk-1", "sdk-9") : l),
    "the reference resolves to another model": good.map((l) => l.includes('"id":"ref-C"') ? l.replace("claude-opus-5-5", "claude-haiku-5-5") : l),
    "no effort stamped": good.map((l) => l.replace(/"effort":"high",?/, "").replace(/"perTurnEffort":"high",?/, "")),
    "a model that differs from the log": good.map((l) => (l.includes('"msg_C"') ? l.replace('"claude-opus-5-5","content"', '"claude-haiku-5-5","content"') : l)),
    "two messages share one API request": good.map((l) => l.replaceAll("req_C", "req_A").replaceAll("ref-C", "ref-A")),
    "no req_ id": good.map((l) => l.replaceAll("req_A", "A")),
    "one message under two request ids": [...good, ...tAnswer("msg_A", "Z", { blocks: 1 })],
    "an unreadable line": [...good, "{ not json"],
  };
  for (const [name, lines] of Object.entries(cases)) {
    const verdict = ctx.check(withTranscript(ctx, lines.join("\n") + "\n"));
    assert.equal(verdict.states.effort, "insufficient", `${name}: ${JSON.stringify(verdict.reasons.effort)}`);
    assert.equal(verdict.status, 3, name);
    assert.equal(verdict.seen.recordedEffort, undefined, name);
  }
  // The file must be named for the SDK session the log shows.
  const misnamed = ctx.check(withTranscript(ctx, goodTranscript(), "other.jsonl"));
  assert.equal(misnamed.states.effort, "insufficient");
  assert.match(why(misnamed, "effort"), /not <SDK session id>\.jsonl/);
  done(ctx);
});

test("a recorded effort other than the role's, or a switch inside the run, is a mismatch, never a verification", () => {
  const ctx = setup();
  const lower = [tRequest("A", "medium"), ...tAnswer("msg_A", "A", { effort: "medium" }), tRequest("C", "medium"), ...tAnswer("msg_C", "C", { effort: "medium" })].join("\n");
  const verdict = ctx.check(withTranscript(ctx, lower));
  assert.equal(verdict.status, 1);
  assert.equal(verdict.states.effort, "mismatch");
  assert.match(why(verdict, "effort"), /recorded effort medium on this run's answers, role wants high/);
  const switched = ctx.check(withTranscript(ctx, [tRequest("A"), ...tAnswer("msg_A", "A"), tRequest("C", "low"), ...tAnswer("msg_C", "C", { effort: "low" })].join("\n")));
  assert.equal(switched.states.effort, "mismatch");
  assert.match(why(switched, "effort"), /high\/low|low/);
  // The provider query itself asked for another effort: already a mismatch, the transcript cannot rescue it.
  const asked = setup({ log: goodLog().join("\n").replace('"effort":"high"', '"effort":"low"') });
  assert.equal(asked.check(withTranscript(asked, goodTranscript())).states.effort, "mismatch");
  done(ctx);
  done(asked);
});
