#!/usr/bin/env node
// Checks whether a delegated reviewer ran on the provider instance, model and effort its role intended.
// Offline: reads only the files named in the seats file. Starts no model, warms nothing, retries nothing.
// Usage:
//   verify-review check --seats <seats.json> [--json]
//   verify-review preflight --seats <seats.json> (--capabilities <file|-> | --live) [--json]
// check      A seat is verified only through a recorded chain: T3 run -> T3 items' native ids -> the provider
//            log's own answers, inside one provider session named after the child thread. Claude children are
//            supported; a Copilot session log is read as an observation but never verified, because nothing T3
//            records links a run to it. Exit 0 all verified, 1 a mismatch, 3 insufficient evidence, 2 usage.
// preflight  Opt-in and read-only: are the intended targets in orchestrator_capabilities? --live makes one
//            `t3call orchestrator_capabilities` call. Not execution evidence. Exit 0 ok, 1 unavailable, 3 unknown.
// Details: docs/review-verification.md

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = realpathSync(fileURLToPath(import.meta.url));
const EFFORT_IDS = ["effort", "reasoningEffort", "reasoning_effort"];
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v) => (typeof v === "string" && v !== "" ? v : undefined);

function die(message, code = 2) {
  console.error(`verify-review: ${message}`);
  process.exit(code);
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    return die(`cannot read ${path.replace(homedir(), "~")}: ${error.code ?? error.message}`);
  }
}

// delegate_task options arrive as [{id,value}] or {id:value}; only effort is compared.
function effortOf(options) {
  const entries = Array.isArray(options) ? options.map((o) => [o?.id, o?.value]) : isObject(options) ? Object.entries(options) : [];
  const hit = entries.find(([id]) => EFFORT_IDS.includes(id));
  return hit && str(String(hit[1])) ? String(hit[1]).toLowerCase() : undefined;
}

// ---- T3's record of the run (t3_thread_read, view "activity", every page from afterPosition -1) -------

function readThread(paths, threadId, runId, why) {
  const items = [];
  let runs = [];
  let last;
  for (const [n, path] of paths.entries()) {
    let page;
    try {
      page = JSON.parse(readText(path));
    } catch {
      return why(`thread page ${path} is not JSON`);
    }
    if (page.thread?.threadId !== threadId) return why(`thread page ${n + 1} is for ${page.thread?.threadId ?? "no thread"}, not ${threadId}`);
    for (const item of page.items ?? []) {
      if (item.position !== items.length) return why(`thread items are not contiguous at position ${item.position}`);
      items.push(item);
    }
    if (page.recentRuns?.length) runs = page.recentRuns;
    last = page;
  }
  const run = runs.find((r) => r.runId === runId);
  if (!run) return why(`run ${runId} is not in the thread's recentRuns`);
  // The pages must reach the end of the thread, or at least an item of a later run (so this run is closed).
  const lastOwn = items.findLastIndex((item) => item.runId === runId);
  if (last.hasMore !== false && !items.slice(lastOwn + 1).some((item) => item.runId && item.runId !== runId)) return why("the thread pages stop before this run's last item (hasMore is not false)");
  const owner = new Map(); // native id -> run IDs that T3 recorded it under
  for (const item of items) {
    const id = /:native-item:((?:msg|toolu)_[A-Za-z0-9]+)(?:%3A|:|$)/.exec(item.itemId ?? "")?.[1];
    if (id && item.runId) owner.set(id, new Set([...(owner.get(id) ?? []), item.runId]));
  }
  return { run, owner };
}

// ---- the provider's log ------------------------------------------------------------------------------

// Claude: `[timestamp] NTIVE: {provider, protocol, providerSessionId, event:{direction, payload}}` per line.
// Every line must parse. Answers are scoped to the query (query.open ... result) that holds them.
function readClaude(text, sessionPrefix, why) {
  const queries = [];
  for (const [n, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    const match = /^\[[^\]]+\] NTIVE: (.*)$/.exec(line);
    let record;
    try {
      record = JSON.parse(match?.[1]);
    } catch {
      return why(`log line ${n + 1} is unreadable`);
    }
    if (record?.protocol !== "claude-agent-sdk.query" || record.kind !== "protocol" || record.event?.stage !== "decoded") return why(`log line ${n + 1} is not a decoded Claude SDK record`);
    if (!str(record.providerSessionId)?.startsWith(sessionPrefix)) return why(`log line ${n + 1} is from another provider session`);
    const { direction, payload } = record.event ?? {};
    if (!isObject(payload)) return why(`log line ${n + 1} has no payload`);
    if (direction === "outgoing" && payload.type === "query.open") queries.push({ session: record.providerSessionId, options: payload.options ?? {}, sdk: str(payload.options?.sessionId ?? payload.options?.resume), answers: [], result: undefined });
    else if (direction === "incoming" && payload.type === "assistant") {
      if (!queries.length) return why(`log line ${n + 1} answers before any query.open`);
      if (!isObject(payload.message) || record.providerSessionId !== queries.at(-1).session) return why(`log line ${n + 1} has no message in this query's session`);
      const m = payload.message;
      const ids = [m.id, ...(Array.isArray(m.content) ? m.content : []).filter((b) => b?.type === "tool_use").map((b) => b.id)].filter(str);
      queries.at(-1).answers.push({ ids, model: str(m.model), msgId: str(m.id), sdk: str(payload.session_id) });
    } else if (direction === "incoming" && payload.type === "result" && queries.length) {
      if (record.providerSessionId !== queries.at(-1).session || queries.at(-1).result) return why(`log line ${n + 1} is not this query's unique result`);
      Object.assign(queries.at(-1), { result: payload, answersBeforeResult: queries.at(-1).answers.length });
    }
  }
  return { queries };
}

// A transcript can span resumed runs. Join only this run's answer IDs to their
// outgoing requests: agreement proves a configured setting, not reasoning use.
function readTranscript(text, expect) {
  const answers = new Map(); // msg id -> assistant records of that message (one per content block)
  const requests = new Map();
  for (const [n, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      return { fatal: `transcript line ${n + 1} is unreadable` };
    }
    if (!isObject(r)) return { fatal: `transcript line ${n + 1} is not a record` };
    if (r.type === "api-request" && str(r.id)) {
      requests.set(r.id, requests.has(r.id) ? null : { sdk: r.sessionId, model: r.params?.model, effort: r.params?.output_config?.effort });
    } else if (r.type === "assistant" && expect.has(r.message?.id)) {
      answers.set(r.message.id, [...(answers.get(r.message.id) ?? []), r]);
    }
  }
  const verdicts = [];
  const claimed = { request: new Map(), ref: new Map() };
  for (const [id, want] of expect) {
    const recs = answers.get(id) ?? [];
    const bad = (problem) => verdicts.push({ id, problem });
    const one = (pick) => [...new Set(recs.map(pick))];
    if (!recs.length) { bad("is absent from the transcript"); continue; }
    if (!want.sdk || recs.some((r) => r.sessionId !== want.sdk)) { bad("is in a transcript session that is not the log's SDK session"); continue; }
    if (recs.some((r) => r.isSidechain !== false)) { bad("is not a main-thread record"); continue; }
    if (recs.some((r) => !want.model || r.message.model !== want.model)) { bad("has a model the log does not agree with"); continue; }
    const [requestId, requestRef] = [one((r) => str(r.requestId)), one((r) => str(r.requestRef))];
    if (requestId.length !== 1 || !requestId[0]?.startsWith("req_") || requestRef.length !== 1 || !requestRef[0]) { bad("has no single API request id and request reference"); continue; }
    const shared = [[claimed.request, requestId[0]], [claimed.ref, requestRef[0]]].filter(([map, key]) => map.has(key) && map.get(key) !== id);
    for (const [map, key] of [[claimed.request, requestId[0]], [claimed.ref, requestRef[0]]]) map.set(key, map.get(key) ?? id);
    if (shared.length) { bad("shares its API request with another message"); continue; }
    const request = requests.get(requestRef[0]);
    if (!request || request.sdk !== want.sdk || request.model !== want.model) { bad("has no unique matching API request for this session and model"); continue; }
    const efforts = [...new Set([request.effort, ...recs.flatMap((r) => [r.effort, r.perTurnEffort])].map((e) => str(e)?.toLowerCase() ?? "none"))];
    if (efforts.length !== 1 || efforts[0] === "none") { bad(`has no single recorded effort (${efforts.join("/")})`); continue; }
    verdicts.push({ id, effort: efforts[0] });
  }
  return { verdicts };
}

// Copilot events.jsonl, observation only: effort in force at each answer, cleared by an effort-less change.
function readCopilot(text) {
  let effort;
  const answers = [];
  for (const line of text.split("\n").filter((l) => l.trim())) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return { unreadable: true };
    }
    const d = event.data;
    if (!isObject(d) || event.agentId) continue;
    if (event.type === "session.start" || event.type === "session.model_change") effort = str(d.reasoningEffort);
    else if (event.type === "assistant.message") answers.push({ model: str(d.model), effort });
  }
  return { answers };
}

// ---- the verdict -------------------------------------------------------------------------------------

function judge(seat, base) {
  const axes = { chain: { m: [], g: [] }, model: { m: [], g: [] }, effort: { m: [], g: [] } };
  const proven = new Set();
  const mis = (axis, s) => (axes[axis].m.includes(s) ? 0 : axes[axis].m.push(s));
  const gap = (axis, s) => axes[axis].g.push(s);
  const chainGap = (s) => (gap("chain", s), undefined);
  const abs = (p) => (isAbsolute(p) ? p : resolve(base, p));
  const role = isObject(seat.role) ? seat.role : {};
  const args = seat.delegate?.args?.target ?? {};
  const res = isObject(seat.delegate?.result) ? seat.delegate.result : {};
  const want = { instance: str(role.providerInstanceId), model: str(role.model), effort: str(role.effort)?.toLowerCase() };
  if (!want.instance || !want.model) chainGap("role intent needs providerInstanceId and model");

  // Role intent, what was submitted, what T3 accepted: each must agree.
  if (!seat.delegate?.args) chainGap("the submitted delegate_task arguments are not recorded");
  else {
    if (want.instance && args.providerInstanceId !== want.instance) mis("chain", `role wants ${want.instance}, submitted ${args.providerInstanceId ?? "no instance"}`);
    if (want.model && args.model !== want.model) mis("model", `role wants ${want.model}, submitted ${args.model ?? "no model"}`);
    if (want.effort && effortOf(args.options) !== want.effort) mis("effort", `role wants effort ${want.effort}, submitted ${effortOf(args.options) ?? "none (option omitted)"}`);
  }
  for (const key of ["taskId", "childThreadId", "childRunId", "providerInstanceId", "model"]) if (!str(res[key])) chainGap(`T3's result has no ${key}`);
  if (str(res.providerInstanceId) && want.instance && res.providerInstanceId !== want.instance) mis("chain", `role wants ${want.instance}, T3 accepted ${res.providerInstanceId}`);
  if (str(res.model) && want.model && res.model !== want.model) mis("model", `role wants ${want.model}, T3 accepted ${res.model}`);
  if (str(res.executedModel) && want.model && res.executedModel !== want.model) mis("model", `role wants ${want.model}, task reports execution on ${res.executedModel}`);
  if (want.effort && effortOf(res.options) === undefined) gap("effort", "T3's result does not echo an effort option");
  else if (want.effort && effortOf(res.options) !== want.effort) mis("effort", `role wants effort ${want.effort}, T3 accepted ${effortOf(res.options)}`);

  // T3's own record of the run.
  const pages = [].concat(seat.thread ?? []).filter(str).map(abs);
  const thread = !pages.length ? chainGap("no T3 thread pages (t3_thread_read, view activity)") : readThread(pages, res.childThreadId, res.childRunId, chainGap);
  const run = thread?.run;
  if (run) {
    if (run.status !== "completed" || !run.completedAt) gap("chain", `run is ${run.status}, not completed`);
    if (want.instance && run.providerInstanceId !== want.instance) mis("chain", `role wants ${want.instance}, T3's run used ${run.providerInstanceId}`);
    if (want.model && str(run.executedModel) && run.executedModel !== want.model) mis("model", `role wants ${want.model}, T3's run reports ${run.executedModel}`);
  }

  // The provider's log, tied to that run by native ids and to the child thread by the session name.
  const logPath = str(seat.log?.path ?? seat.log);
  let seen;
  if (!logPath) chainGap("no provider log");
  else if (existsSync(abs(logPath))) {
    const text = readText(abs(logPath));
    if (/^\[[^\]]+\] NTIVE: /.test(text)) {
      if (thread && want.instance) {
        const prefix = `provider-session:provider-instance:${want.instance}:thread:${encodeURIComponent(res.childThreadId)}:`;
        const log = readClaude(text, prefix, chainGap);
        if (log) {
          const all = log.queries.flatMap((q, index) => q.answers.map((a, at) => ({ ...a, index, at, owners: new Set(a.ids.flatMap((id) => [...(thread.owner.get(id) ?? [])])) })));
          if (all.some((a) => a.owners.size > 1)) chainGap("an answer's native ids belong to more than one T3 run");
          const mine = all.filter((a) => a.owners.has(res.childRunId));
          const have = new Set(mine.flatMap((a) => a.ids));
          const missing = [...thread.owner].filter(([id, runs]) => runs.has(res.childRunId) && !have.has(id));
          if (!mine.length) chainGap("no log answer carries a native id of this run");
          else if (missing.length) chainGap(`${missing.length} native id(s) T3 recorded for this run are absent from the log`);
          else if (new Set(mine.map((a) => a.index)).size > 1) chainGap("this run's answers span more than one provider query");
          else {
            const q = log.queries[mine[0].index];
            if (all.some((a) => a.index === mine[0].index && !a.owners.has(res.childRunId))) chainGap("the log has an answer in this query that no T3 item accounts for on this run");
            const done = q.result?.subtype === "success" && q.result.is_error === false && q.result.terminal_reason === "completed" && q.answersBeforeResult > mine.at(-1).at;
            if (!done) chainGap("the log has no successful result after this run's last answer");
            seen = { models: [...new Set(mine.map((a) => a.model ?? "none"))], requested: str(q.options.effort)?.toLowerCase(), answers: new Set(mine.map((a) => a.ids[0])).size };
            if (!axes.chain.g.length) {
              proven.add("chain");
              if (mine.some((a) => !a.model)) gap("model", "an answer carries no model");
              for (const a of mine) if (a.model && want.model && a.model !== want.model) mis("model", `answered by ${a.model}, role wants ${want.model}`);
              if (!axes.model.g.length && !axes.model.m.length) proven.add("model");
              if (want.effort && seen.requested !== want.effort) mis("effort", `provider query requested effort ${seen.requested ?? "none"}, role wants ${want.effort}`);
              else if (want.effort) {
                const named = str(seat.transcript?.path ?? seat.transcript);
                const none = `requested at the provider (effort ${seen.requested}) but this log never records the effort a run used`;
                const file = named && abs(named);
                if (!named) gap("effort", none);
                else if (axes.chain.m.length || !proven.has("model")) gap("effort", "transcript effort requires a verified provider and answering model");
                else if (!existsSync(file)) gap("effort", `${none}; no transcript at ${named.replace(homedir(), "~")}`);
                else if (!q.sdk || basename(file) !== `${q.sdk}.jsonl` || mine.some((a) => a.sdk !== q.sdk || !a.msgId?.startsWith("msg_"))) gap("effort", `${none}; the named transcript is not <SDK session id>.jsonl for this run or an answer lacks a matching session/message id`);
                else {
                  const expect = new Map(mine.map((a) => [a.msgId, { sdk: q.sdk, model: a.model }]));
                  const t = readTranscript(readText(file), expect);
                  if (t.fatal) gap("effort", `${none}; ${t.fatal}`);
                  else {
                    for (const v of t.verdicts.filter((v) => v.problem)) gap("effort", `${none}; answer ${v.id} ${v.problem}`);
                    const efforts = [...new Set(t.verdicts.filter((v) => v.effort).map((v) => v.effort))];
                    if (efforts.some((e) => e !== want.effort)) mis("effort", `the Claude runtime recorded effort ${efforts.join("/")} on this run's answers, role wants ${want.effort}`);
                    else if (efforts.length && !axes.effort.g.length) Object.assign(seen, { recordedEffort: efforts, recordedAnswers: t.verdicts.filter((v) => v.effort).length });
                    if (efforts.length === 1 && !axes.effort.g.length && !axes.effort.m.length) proven.add("effort");
                  }
                }
              }
            }
          }
        }
      }
    } else {
      const copilot = readCopilot(text);
      chainGap("a Copilot session log is observation only: nothing T3 records links a run to a session id or brief");
      if (!copilot.unreadable) seen = { models: [...new Set(copilot.answers.map((a) => a.model ?? "none"))], efforts: [...new Set(copilot.answers.map((a) => a.effort ?? "none"))], answers: copilot.answers.length, unbridged: true };
    }
  } else chainGap(`no log at ${logPath.replace(homedir(), "~")}`);

  const state = (axis) => (axes[axis].m.length ? "mismatch" : axes[axis].g.length ? "insufficient" : proven.has(axis) ? "verified" : "insufficient");
  const states = { chain: state("chain"), model: state("model"), effort: want.effort ? state("effort") : "not requested" };
  if (states.chain === "insufficient" && !axes.chain.g.length) axes.chain.g.push("no recorded chain from T3 run to provider session");
  // Without an unbroken chain, nothing observed counts for the model either.
  if (states.chain !== "mismatch" && axes.chain.g.length && states.model === "verified") states.model = "insufficient";
  const overall = Object.values(states).includes("mismatch") ? "mismatch" : Object.values(states).some((s) => s === "insufficient") ? "insufficient" : "verified";
  return { seat: str(seat.seat) ?? "seat", overall, states, want, seen, reasons: Object.fromEntries(Object.entries(axes).map(([k, v]) => [k, { mismatch: v.m, insufficient: v.g }])) };
}

function runCheck(spec, base, asJson) {
  const results = spec.seats.map((seat) => judge(seat, base));
  const runs = spec.seats.map((seat) => str(seat.delegate?.result?.childRunId));
  for (const [i, id] of runs.entries()) {
    if (!id || runs.indexOf(id) === runs.lastIndexOf(id)) continue;
    const r = results[i];
    r.reasons.chain.insufficient.push("another seat claims the same child run");
    if (r.states.chain !== "mismatch") r.states.chain = "insufficient";
    if (r.states.effort === "verified") {
      r.states.effort = "insufficient";
      r.reasons.effort.insufficient.push("the run cannot be attributed to a unique seat");
    }
    if (r.overall !== "mismatch") r.overall = "insufficient";
  }
  const counts = { verified: 0, mismatch: 0, insufficient: 0 };
  for (const r of results) counts[r.overall]++;
  const patch = "not assessed (this check never looks at the checkout or the patch)";
  if (asJson) console.log(JSON.stringify({ modelVerification: counts, patchVerification: patch, seats: results }, null, 2));
  else {
    for (const r of results) {
      console.log(`${r.seat}: ${r.overall.toUpperCase()}  (chain ${r.states.chain}, model ${r.states.model}, effort ${r.states.effort})`);
      console.log(`  intent  ${r.want.instance ?? "?"} / ${r.want.model ?? "?"} / effort ${r.want.effort ?? "not requested"}`);
      if (r.seen) console.log(`  seen    ${r.seen.answers} answer(s), models ${r.seen.models.join(",")}${r.seen.requested ? `, effort requested at provider ${r.seen.requested}` : ""}${r.seen.recordedEffort ? `, effort recorded by the Claude runtime on ${r.seen.recordedAnswers} answer(s) ${r.seen.recordedEffort.join(",")} (configured, not reasoning used)` : ""}${r.seen.unbridged ? `, effort ${r.seen.efforts.join(",")} (unbridged observation, not attributed to the run)` : ""}`);
      for (const [axis, v] of Object.entries(r.reasons)) {
        for (const s of v.mismatch) console.log(`  MISMATCH (${axis}): ${s}`);
        for (const s of v.insufficient) console.log(`  insufficient (${axis}): ${s}`);
      }
    }
    console.log(`Model verification: ${counts.verified} verified, ${counts.mismatch} mismatch, ${counts.insufficient} insufficient of ${results.length}`);
    console.log(`Patch verification: ${patch}.`);
  }
  return counts.mismatch ? 1 : counts.insufficient ? 3 : 0;
}

// ---- preflight ---------------------------------------------------------------------------------------

function preflight(seat, capabilities) {
  const role = isObject(seat.role) ? seat.role : {};
  const out = { seat: str(seat.seat) ?? "seat", state: "unknown", message: "", notes: [] };
  const provider = (capabilities.providers ?? []).find((p) => p.providerInstanceId === role.providerInstanceId);
  const set = (state, message) => Object.assign(out, { state, message });
  if (!role.providerInstanceId || !role.model) return set("unknown", "role intent needs providerInstanceId and model"), out;
  if (!provider) return set("unavailable", `${role.providerInstanceId} is not in the capability list`), out;
  if (provider.canRunChildTask === false) return set("unavailable", `${role.providerInstanceId} cannot run child tasks`), out;
  if (role.providerInstanceId !== capabilities.inheritedProviderInstanceId && provider.canRunCrossProviderChildTask === false) return set("unavailable", "it cannot run a child from the parent's provider"), out;
  out.notes.push(...(provider.constraints ?? []).map((c) => `provider constraint: ${c}`));
  const model = (provider.models ?? []).find((m) => m.id === role.model);
  if (!model) return set(provider.omittedModels > 0 ? "unknown" : "unavailable", `${role.model} is not listed${provider.omittedModels > 0 ? ` (${provider.omittedModels} models omitted from the short list)` : ""}`), out;
  const effort = str(role.effort)?.toLowerCase();
  const option = (model.options ?? []).find((o) => EFFORT_IDS.includes(o.id));
  if (!effort) return set("ok", `${role.model} is listed on ${role.providerInstanceId}`), out;
  if (!option) return set("unknown", `no effort option is listed for ${role.model}; some providers list it only after a first run, and this check does not warm up`), out;
  if (!option.values.map(String).includes(effort)) return set("unavailable", `effort ${effort} is not offered (${option.values.join(", ")})`), out;
  out.notes.push(`submit effort as ${option.id}`);
  return set("ok", `${role.model} on ${role.providerInstanceId} lists effort ${effort}`), out;
}

function runPreflight(spec, capabilities, asJson) {
  const results = spec.seats.map((seat) => preflight(seat, capabilities));
  if (asJson) console.log(JSON.stringify({ evidence: false, seats: results }, null, 2));
  else {
    for (const r of results) console.log(`${r.seat}: ${r.state.toUpperCase()}  ${r.message}${r.notes.map((n) => `\n  ${n}`).join("")}`);
    console.log("Preflight read the capability list only. It started no model and is not evidence of what a run used.");
  }
  return results.some((r) => r.state === "unavailable") ? 1 : results.some((r) => r.state === "unknown") ? 3 : 0;
}

function liveCapabilities() {
  const t3call = join(dirname(SELF), "t3call.mjs");
  if (!existsSync(t3call)) die("--live needs t3call.mjs next to verify-review; otherwise save the native orchestrator_capabilities result and pass --capabilities");
  const run = spawnSync("node", [t3call, "orchestrator_capabilities", "{}"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) die(`t3call orchestrator_capabilities failed: ${(run.stderr || run.stdout).trim()}`, 1);
  return JSON.parse(run.stdout);
}

// ---- command line ------------------------------------------------------------------------------------

const argv = process.argv.slice(2);
const takeOption = (flag) => {
  const i = argv.indexOf(flag);
  if (i < 0) return undefined;
  const [, value] = argv.splice(i, 2);
  return value ?? die(`${flag} needs a value`);
};
const takeFlag = (flag) => (argv.includes(flag) ? (argv.splice(argv.indexOf(flag), 1), true) : false);

if (argv.length === 0 || takeFlag("--help") || takeFlag("-h")) {
  const lines = readFileSync(SELF, "utf8").split("\n").slice(1);
  console.log(lines.slice(0, lines.findIndex((line) => !line.startsWith("//"))).map((line) => line.slice(3)).join("\n"));
  process.exit(0);
}
const asJson = takeFlag("--json");
const seatsPath = takeOption("--seats");
const capabilitiesPath = takeOption("--capabilities");
const live = takeFlag("--live");
const [command, ...extra] = argv;
if (!seatsPath || extra.length || !["check", "preflight"].includes(command)) die("usage: verify-review check --seats <file> [--json] | preflight --seats <file> (--capabilities <file|-> | --live) [--json]");
let spec;
try {
  spec = JSON.parse(readText(seatsPath));
} catch {
  die("the seats file is not JSON");
}
if (!Array.isArray(spec?.seats) || !spec.seats.length || !spec.seats.every(isObject)) die("the seats file needs a non-empty seats array");
if (command === "check") process.exit(runCheck(spec, dirname(resolve(seatsPath)), asJson));
if (Boolean(capabilitiesPath) === live) die("preflight needs exactly one of --capabilities <file|-> or --live");
process.exit(runPreflight(spec, live ? liveCapabilities() : JSON.parse(capabilitiesPath === "-" ? readFileSync(0, "utf8") : readText(capabilitiesPath)), asJson));
