import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { makeCheckout, removeTemp } from "./support.mjs";

// A stand-in for T3's acp-mcp-call that records each call and answers from a fixed table.
const FAKE = `#!/usr/bin/env node
const fs = require("fs");
const [, , cmd, tool, json] = process.argv;
fs.appendFileSync(process.env.FAKE_CALLS, tool + " " + json + "\\n");
const args = JSON.parse(json);
const pages = { undefined: { threads: [{ threadId: "t1", status: "idle", title: "one" }], nextCursor: 1 }, 1: { threads: [{ threadId: "t2", status: "completed", title: "two", parentThreadId: "t1" }], nextCursor: null } };
const answers = {
  t3_thread_list: args.settled ? { threads: [{ threadId: "t3", status: "completed", title: "settled" }], nextCursor: null } : pages[args.cursor],
  t3_thread_send: { threadId: args.threadId, turnId: "turn-9" },
};
if (tool === "t3_project_read") console.log(JSON.stringify({ content: [{ type: "text", text: "Project not found" }], isError: true }));
else console.log(JSON.stringify({ content: [], structuredContent: answers[tool], isError: false }));
`;

// Each case runs a copy of t3call.mjs in a throwaway checkout holding a small synthetic schema, never evidence/.
function setup({ schema = true } = {}) {
  const dir = makeCheckout({ schema });
  const T3CALL = join(dir, "t3call.mjs");
  const fake = join(dir, "fake-node.cjs");
  writeFileSync(fake, FAKE);
  chmodSync(fake, 0o755);
  const calls = join(dir, "calls.log");
  const env = { ...process.env, T3_ACP_MCP_NODE: fake, T3_ACP_MCP_ENTRYPOINT: "", T3CALL_STATE: join(dir, "state"), FAKE_CALLS: calls };
  const run = (...args) => spawnSync("node", [T3CALL, ...args], { env, encoding: "utf8" });
  const runAsync = (extraEnv, ...args) =>
    new Promise((resolve) => {
      const child = spawn("node", [T3CALL, ...args], { env: { ...env, ...extraEnv } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
  const called = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);
  return { dir, run, runAsync, called, target: join(dir, "evidence", "t3-mcp-tools.json"), audit: join(dir, "state", "audit.jsonl") };
}

test("wrong arguments fail before anything is called", () => {
  const { dir, run, called } = setup();
  const result = run("t3_thread_search", '{"q":"x"}');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /query is required.*q is not a field/);
  assert.equal(run("t3_thread_list", '{"limit":"5"}').status, 1);
  assert.match(run("t3_thread_lst", "{}").stderr, /did you mean t3_thread_list/);
  assert.deepEqual(called(), []);
  rmSync(dir, { recursive: true, force: true });
});

test("isError exits non-zero and --get fails on a missing key", () => {
  const { dir, run } = setup();
  const failed = run("t3_project_read", '{"projectId":"p"}');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Project not found/);
  const missing = run("t3_thread_list", '{"limit":1}', "--get", "matches");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no key "matches".*threads/);
  assert.equal(run("t3_thread_list", '{"limit":1}', "--get", "threads.0.title").stdout.trim(), "one");
  rmSync(dir, { recursive: true, force: true });
});

test("mutating calls are logged with returned IDs; read-only calls are not", () => {
  const { dir, run, audit } = setup();
  assert.equal(run("t3_thread_list", '{"limit":1}').status, 0);
  assert.ok(!existsSync(audit));
  assert.equal(run("t3_thread_send", '{"threadId":"t9","message":"hi"}').status, 0);
  const [note, entry] = readFileSync(audit, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.match(note.note, /Native MCP tool calls bypass t3call/);
  assert.equal(entry.tool, "t3_thread_send");
  assert.deepEqual(entry.ids, ["threadId=t9", "turnId=turn-9"]);
  rmSync(dir, { recursive: true, force: true });
});

test("--plan-delete pages through every thread, settled and subagents included, and deletes nothing", () => {
  const { dir, run, called } = setup();
  const result = run("--plan-delete", "p1");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /these 3 threads/);
  assert.match(result.stdout, /t2 {2}completed {2}\(subagent\)/);
  assert.ok(called().every((line) => line.startsWith("t3_thread_list ") && line.includes('"includeSubagents":true')));
  rmSync(dir, { recursive: true, force: true });
});

test("without a schema copy t3call says how to capture one, calls nothing and still allows --no-validate", () => {
  const { dir, run, called } = setup({ schema: false });
  for (const args of [["t3_thread_list", '{"limit":1}'], ["--schema", "t3_thread_list"], ["--plan-delete", "p1"]]) {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, /no T3 tool schema copy: looked for .*t3-mcp-tools\.json.*--refresh-schemas/);
  }
  assert.deepEqual(called(), []);
  assert.equal(run("t3_thread_list", '{"limit":1}', "--no-validate", "--get", "threads.0.title").stdout.trim(), "one");
  removeTemp(dir);
});

test("an unreadable or empty schema copy is reported with the recapture command", () => {
  const { dir, run, target } = setup();
  writeFileSync(target, "{ not json");
  assert.match(run("--schema", "t3_thread_list").stderr, /is unreadable.*--refresh-schemas/);
  writeFileSync(target, "[]");
  assert.match(run("--schema", "t3_thread_list").stderr, /has no list of named tools.*--refresh-schemas/);
  removeTemp(dir);
});

// A stand-in for the T3 MCP bridge: initialize, tools/list over two pages (the second as an event stream), and session close.
function bridge(pages, { status = 200 } = {}) {
  const seen = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      seen.push({ method: request.method, authorization: request.headers.authorization, body: body ? JSON.parse(body) : undefined });
      const message = body ? JSON.parse(body) : {};
      if (message.method === "initialize") {
        response.writeHead(status, { "content-type": "application/json", "mcp-session-id": "s1" });
        return response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
      }
      if (message.method === "tools/list") {
        const page = pages[message.params?.cursor ?? "first"];
        const text = JSON.stringify({ jsonrpc: "2.0", id: message.id, result: page });
        response.writeHead(200, { "content-type": message.params?.cursor ? "text/event-stream" : "application/json" });
        return response.end(message.params?.cursor ? `event: message\ndata: ${text}\n\n` : text);
      }
      response.writeHead(202).end();
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ seen, url: `http://127.0.0.1:${server.address().port}/mcp`, close: () => server.close() })));
}

const entry = (name, extra = {}) => ({ name, description: `Does ${name}.`, inputSchema: { type: "object", properties: {} }, ...extra });

test("--refresh-schemas builds the first schema copy from a paged bridge list, with no evidence folder and no earlier copy", async () => {
  const { dir, runAsync, target, run } = setup({ schema: false });
  const api = await bridge({ first: { tools: [entry("zeta_read", { description: undefined }), entry("alpha_list", { outputSchema: { type: "object" } })], nextCursor: "2" }, 2: { tools: [entry("mid_send")] } });
  const result = await runAsync({ T3_ACP_MCP_ENDPOINT: api.url, T3_ACP_MCP_AUTHORIZATION: "Bearer test-token" }, "--refresh-schemas");
  api.close();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Wrote 3 tools to .*t3-mcp-tools\.json\..*keep it out of public commits/);
  const saved = JSON.parse(readFileSync(target, "utf8"));
  assert.deepEqual(saved.tools.map((t) => t.name), ["alpha_list", "mid_send", "zeta_read"]);
  assert.match(saved.capturedAt, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(api.seen.every((call) => call.authorization === "Bearer test-token"));
  assert.ok(api.seen.some((call) => call.method === "DELETE"), "the session is closed");
  assert.deepEqual(readdirSync(join(dir, "evidence")), ["t3-mcp-tools.json"], "no temporary file is left");
  assert.match(run("--schema", "mid_send").stdout, /^mid_send \(schema copy from \d{4}/);
  removeTemp(dir);
});

test("--refresh-schemas keeps the existing copy when the bridge list is unusable", async () => {
  const bad = {
    "an empty list": { tools: [] },
    "a malformed tool": { tools: [null] },
    "a tool without an input schema": { tools: [{ name: "c_tool", description: "x" }] },
    "a duplicate tool": { tools: [entry("d_tool"), entry("d_tool")] },
  };
  for (const [label, page] of Object.entries(bad)) {
    const { dir, runAsync, target } = setup();
    const before = readFileSync(target, "utf8");
    const api = await bridge({ first: page });
    const result = await runAsync({ T3_ACP_MCP_ENDPOINT: api.url, T3_ACP_MCP_AUTHORIZATION: "x" }, "--refresh-schemas");
    api.close();
    assert.equal(result.status, 1, label);
    assert.match(result.stderr, /unusable tool list.*existing copy was kept/, label);
    assert.equal(readFileSync(target, "utf8"), before, label);
    assert.deepEqual(readdirSync(join(dir, "evidence")), ["t3-mcp-tools.json"], label);
    removeTemp(dir);
  }
});

test("--refresh-schemas preserves the capture when a pagination cursor repeats", async () => {
  const { dir, runAsync, target } = setup();
  const before = readFileSync(target, "utf8");
  const api = await bridge({ first: { tools: [entry("a")], nextCursor: "2" }, 2: { tools: [entry("b")], nextCursor: "2" } });
  try {
    const result = await runAsync({ T3_ACP_MCP_ENDPOINT: api.url, T3_ACP_MCP_AUTHORIZATION: "x" }, "--refresh-schemas");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /not saving a partial list/);
    assert.equal(readFileSync(target, "utf8"), before);
  } finally {
    api.close();
    removeTemp(dir);
  }
});

test("--refresh-schemas writes nothing on a failed bridge or without a T3 session", async () => {
  const { dir, runAsync } = setup({ schema: false });
  const missing = await runAsync({ T3_ACP_MCP_ENDPOINT: "", T3_ACP_MCP_AUTHORIZATION: "" }, "--refresh-schemas");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /not set; run inside a T3 Code session/);
  const api = await bridge({ first: { tools: [entry("a_tool")] } }, { status: 401 });
  const refused = await runAsync({ T3_ACP_MCP_ENDPOINT: api.url, T3_ACP_MCP_AUTHORIZATION: "x" }, "--refresh-schemas");
  api.close();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /could not read the tool list.*HTTP 401/);
  assert.ok(!existsSync(join(dir, "evidence")));
  removeTemp(dir);
});
