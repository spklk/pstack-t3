#!/usr/bin/env node
// Calls one T3 Code MCP tool through acp-mcp-call after checking its arguments against the tool's schema.
// Usage:
//   t3call <tool> ['<json>'] [--get <key.path>] [--no-validate]
//   t3call --schema <tool>            inputs, output keys and the schema copy's date
//   t3call --plan-delete <projectId>  threads a forced t3_project_delete would remove
//   t3call --refresh-schemas          capture the live tool list into the repo's evidence/t3-mcp-tools.json (local; needs no earlier copy)
// Mutating calls are appended to ~/.local/state/t3call/audit.jsonl ($T3CALL_STATE overrides the folder).

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = realpathSync(fileURLToPath(import.meta.url));
const REPO_TOKEN = "{{REPO}}";
const REPO = REPO_TOKEN.includes("{" + "{") ? dirname(SELF) : REPO_TOKEN;
const SCHEMA_PATHS = [join(dirname(SELF), "t3-mcp-tools.json"), join(REPO, "evidence", "t3-mcp-tools.json")];
const SCHEMAS = SCHEMA_PATHS.find(existsSync);
const STATE = process.env.T3CALL_STATE ?? join(homedir(), ".local", "state", "t3call");
// Treat tools not listed here as mutating.
const READ_ONLY = /(_list|_read|_search|_status|_wait|_links|_snapshot|_capabilities)$|^(tool_search|read_pull_request_guide|list_[a-z_]+)$/;

const argv = process.argv.slice(2);
const takeOption = (name) => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const [, value] = argv.splice(i, 2);
  if (value === undefined) die(`${name} needs a value`);
  return value;
};
const takeFlag = (name) => (argv.includes(name) ? (argv.splice(argv.indexOf(name), 1), true) : false);

function die(message) {
  console.error(`t3call: ${message}`);
  process.exit(1);
}

function loadSchemas() {
  if (!SCHEMAS) {
    die(`no T3 tool schema copy: looked for ${SCHEMA_PATHS.join(" and ")}. Inside a running T3 Code session, capture one with \`node ${SELF} --refresh-schemas\` (it stays local), or call with --no-validate.`);
  }
  let data;
  try {
    data = JSON.parse(readFileSync(SCHEMAS, "utf8"));
  } catch (error) {
    die(`the schema copy ${SCHEMAS} is unreadable (${error.message}). Recapture it with \`node ${SELF} --refresh-schemas\` inside a T3 Code session.`);
  }
  const tools = Array.isArray(data) ? data : data?.tools;
  if (!Array.isArray(tools) || !tools.length || tools.some((tool) => typeof tool?.name !== "string" || !tool.name)) {
    die(`the schema copy ${SCHEMAS} has no list of named tools. Recapture it with \`node ${SELF} --refresh-schemas\` inside a T3 Code session.`);
  }
  const date = Array.isArray(data) ? statSync(SCHEMAS).mtime.toISOString().slice(0, 10) : data.capturedAt;
  return { tools: new Map(tools.map((tool) => [tool.name, tool])), date };
}

function findTool(schemas, name) {
  const tool = schemas.tools.get(name);
  if (tool) return tool;
  const distance = (a, b) => {
    let row = [...Array(b.length + 1).keys()];
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      row = next;
    }
    return row[b.length];
  };
  const near = [...schemas.tools.keys()].filter((key) => key.includes(name) || distance(key, name) <= 3);
  die(`no tool ${name} in the schema copy from ${schemas.date}${near.length ? `; did you mean ${near.join(", ")}?` : ""} (--refresh-schemas if T3 added it)`);
}

const typeOf = (value) =>
  value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;

function validate(schema, value, path = "arguments") {
  if (!schema || typeof schema !== "object") return [];
  if (schema.anyOf || schema.oneOf) {
    const branches = (schema.anyOf ?? schema.oneOf).map((branch) => validate(branch, value, path));
    return branches.some((errors) => errors.length === 0) ? [] : branches.sort((a, b) => a.length - b.length)[0];
  }
  const errors = [];
  const types = [schema.type].flat().filter(Boolean);
  const actual = typeOf(value);
  if (types.length && !types.some((type) => type === actual || (type === "number" && actual === "integer"))) {
    return [`${path} is ${actual}, expected ${types.join(" or ")}`];
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path} is ${JSON.stringify(value)}, expected one of ${schema.enum.join(", ")}`);
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path} is below ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path} is above ${schema.maximum}`);
  }
  if (actual === "array") {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path} has more than ${schema.maxItems} items`);
    value.forEach((item, i) => errors.push(...validate(schema.items, item, `${path}[${i}]`)));
  }
  if (actual === "object") {
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) if (!(key in value)) errors.push(`${path}.${key} is required`);
    for (const [key, item] of Object.entries(value)) {
      if (key in properties) errors.push(...validate(properties[key], item, `${path}.${key}`));
      else if (schema.properties && schema.additionalProperties !== true && typeof schema.additionalProperties !== "object") {
        errors.push(`${path}.${key} is not a field (fields: ${Object.keys(properties).join(", ")})`);
      }
    }
  }
  return errors;
}

function callTool(tool, args) {
  const node = process.env.T3_ACP_MCP_NODE;
  if (!node) die("T3_ACP_MCP_NODE is not set; run inside a T3 Code session, or call the tool natively");
  const entry = process.env.T3_ACP_MCP_ENTRYPOINT;
  const result = spawnSync(node, [...(entry ? [entry] : []), "acp-mcp-call", tool, JSON.stringify(args)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) die(`acp-mcp-call exited ${result.status}: ${(result.stderr || result.stdout).trim()}`);
  return JSON.parse(result.stdout);
}

function contentOf(response) {
  if (response.structuredContent !== undefined && response.structuredContent !== null) return response.structuredContent;
  const texts = (response.content ?? []).filter((item) => item.type === "text").map((item) => item.text);
  if (texts.length !== 1) return response.content;
  try {
    return JSON.parse(texts[0]);
  } catch {
    return texts[0];
  }
}

function collectIds(value, out = new Set(), depth = 0) {
  if (depth > 4 || out.size >= 50 || value === null || typeof value !== "object") return out;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string" && /^(id|.+Id)$/.test(key)) out.add(`${key}=${item}`);
    else collectIds(item, out, depth + 1);
  }
  return out;
}

function audit(tool, args, response) {
  mkdirSync(STATE, { recursive: true });
  const file = join(STATE, "audit.jsonl");
  if (!existsSync(file)) {
    appendFileSync(file, `${JSON.stringify({ note: "Mutating T3 calls made through t3call. Native MCP tool calls bypass t3call and are not logged here." })}\n`);
  }
  const entry = { ts: new Date().toISOString(), cwd: process.cwd(), tool, args, isError: Boolean(response.isError), ids: [...collectIds(contentOf(response))] };
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

function pick(value, path) {
  let current = value;
  for (const key of path.split(".")) {
    if (current === null || typeof current !== "object" || !(key in current)) {
      const keys = current && typeof current === "object" ? Object.keys(current).join(", ") : typeOf(current);
      die(`no key "${key}" in the result (keys there: ${keys})`);
    }
    current = current[key];
  }
  return current;
}

function run(tool, args, { validateArgs = true, schemas } = {}) {
  if (validateArgs) {
    const errors = validate(findTool(schemas, tool).inputSchema, args);
    if (errors.length) die(`${tool}: ${errors.join("; ")}. Nothing was called. See \`t3call --schema ${tool}\`.`);
  }
  const response = callTool(tool, args);
  if (!READ_ONLY.test(tool)) audit(tool, args, response);
  if (response.isError) die(`${tool} failed: ${JSON.stringify(contentOf(response))}`);
  return contentOf(response);
}

function describe(schema, indent = "  ") {
  const properties = schema?.properties ?? {};
  return Object.entries(properties).map(([key, item]) => {
    const type = item.enum ? item.enum.join("|") : [item.type ?? (item.anyOf ?? []).map((b) => b.type)].flat().join("|");
    const required = (schema.required ?? []).includes(key) ? " (required)" : "";
    return `${indent}${key}: ${type}${required}${item.description ? ` - ${item.description}` : ""}`;
  });
}

function captureProblem(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return "the tool list is empty";
  const seen = new Set();
  for (const tool of tools) {
    const name = tool?.name;
    if (typeof name !== "string" || !name.trim()) return "a tool has no name";
    if (seen.has(name)) return `${name} is listed twice`;
    seen.add(name);
    if (tool.inputSchema?.type !== "object") return `${name} has no object input schema`;
  }
  return undefined;
}

async function refreshSchemas() {
  const { T3_ACP_MCP_ENDPOINT: endpoint, T3_ACP_MCP_AUTHORIZATION: authorization } = process.env;
  if (!endpoint || !authorization) die("T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION are not set; run inside a T3 Code session");
  if (!existsSync(REPO)) die(`${REPO} does not exist, so there is nowhere to write the capture; run t3call from the checkout`);
  const target = join(REPO, "evidence", "t3-mcp-tools.json");
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization };
  const parse = (text) => JSON.parse(text.trim().startsWith("{") ? text : text.split("\n").filter((l) => l.startsWith("data:")).at(-1)?.slice(5) ?? "");
  const post = async (body, extra = {}) => {
    const res = await fetch(endpoint, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${body.method}`);
    return res;
  };
  let tools = [];
  let session;
  let failure;
  try {
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t3call", version: "1" } } });
    const sessionId = init.headers.get("mcp-session-id");
    session = sessionId ? { "mcp-session-id": sessionId } : {};
    const reply = parse(await init.text());
    if (!reply.result || reply.error) throw new Error("initialize returned no successful result");
    session["mcp-protocol-version"] = reply.result.protocolVersion ?? "2025-06-18";
    await (await post({ jsonrpc: "2.0", method: "notifications/initialized" }, session)).text();
    let cursor;
    const cursors = new Set();
    for (let id = 2; ; id++) {
      const listed = parse(await (await post({ jsonrpc: "2.0", id, method: "tools/list", params: cursor ? { cursor } : {} }, session)).text());
      if (!Array.isArray(listed.result?.tools) || listed.error) throw new Error("tools/list returned no successful tool list");
      tools.push(...listed.result.tools);
      cursor = listed.result.nextCursor;
      if (cursor == null) break;
      if (typeof cursor !== "string" || !cursor || cursors.has(cursor) || cursors.size >= 1000) throw new Error("tools/list pagination did not terminate normally; not saving a partial list");
      cursors.add(cursor);
    }
  } catch (error) {
    failure = error.message;
  }
  if (session?.["mcp-session-id"]) {
    try {
      const closed = await fetch(endpoint, { method: "DELETE", headers: { ...headers, ...session }, signal: AbortSignal.timeout(5_000) });
      if (!closed.ok && closed.status !== 405) console.error(`t3call: could not close schema capture session (HTTP ${closed.status})`);
    } catch (error) {
      console.error(`t3call: could not close schema capture session: ${error.message}`);
    }
  }
  if (failure) die(`could not read the tool list from the T3 bridge: ${failure}`);
  const problem = captureProblem(tools);
  if (problem) die(`the T3 bridge returned an unusable tool list (${problem}); ${existsSync(target) ? "the existing copy was kept" : "nothing was written"}`);
  tools = tools.map(({ name, description, inputSchema, outputSchema, annotations }) => ({ name, description, inputSchema, outputSchema, annotations }));
  tools.sort((a, b) => a.name.localeCompare(b.name));
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  let owned = false;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    owned = true;
    try {
      writeFileSync(fd, `${JSON.stringify({ capturedAt: new Date().toISOString().slice(0, 10), tools }, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, target);
  } catch (error) {
    if (owned) rmSync(temporary, { force: true });
    die(`could not write ${target}: ${error.message}`);
  }
  console.log(`Wrote ${tools.length} tools to ${target}. It is a local capture of this machine's T3 Code: keep it out of public commits. Then run \`node generate-pstack-t3-tree.mjs --install\` to copy it into the install.`);
}

function planDelete(projectId, schemas) {
  const threads = new Map();
  for (const settled of [undefined, true]) {
    let cursor;
    do {
      const args = { projectId, includeSubagents: true, limit: 100, ...(settled ? { settled } : {}), ...(cursor !== undefined ? { cursor } : {}) };
      const page = run("t3_thread_list", args, { schemas });
      for (const thread of page.threads) threads.set(thread.threadId, thread);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
  }
  console.log(`A forced t3_project_delete of ${projectId} also deletes these ${threads.size} threads:`);
  for (const t of threads.values()) console.log(`  ${t.threadId}  ${t.status}${t.parentThreadId ? "  (subagent)" : ""}  ${t.title}`);
  console.log("Show this list to the user. The user deletes the project; t3call does not run forced deletes.");
}

const getKey = takeOption("--get");
if (argv.length === 0 || takeFlag("--help") || takeFlag("-h")) {
  const lines = readFileSync(SELF, "utf8").split("\n").slice(1);
  console.log(lines.slice(0, lines.findIndex((line) => !line.startsWith("//"))).map((line) => line.slice(3)).join("\n"));
  process.exit(0);
}
const noValidate = takeFlag("--no-validate");
const schemaTool = takeOption("--schema");
const deleteProject = takeOption("--plan-delete");

if (takeFlag("--refresh-schemas")) {
  await refreshSchemas();
} else if (schemaTool) {
  const schemas = loadSchemas();
  const tool = findTool(schemas, schemaTool);
  console.log(`${tool.name} (schema copy from ${schemas.date}; ${READ_ONLY.test(tool.name) ? "read-only" : "mutating, logged"})`);
  if (tool.description) console.log(tool.description);
  console.log("inputs:");
  console.log(describe(tool.inputSchema).join("\n") || "  (none)");
  if (tool.outputSchema) console.log(`output keys: ${Object.keys(tool.outputSchema.properties ?? {}).join(", ")}`);
} else if (deleteProject) {
  planDelete(deleteProject, loadSchemas());
} else {
  const [tool, json = "{}", ...extra] = argv;
  if (!tool || extra.length) die("usage: t3call <tool> ['<json>'] [--get <key>] [--no-validate] | --schema <tool> | --plan-delete <projectId> | --refresh-schemas");
  let args;
  try {
    args = JSON.parse(json);
  } catch (error) {
    die(`arguments are not JSON: ${error.message}`);
  }
  const result = run(tool, args, { validateArgs: !noValidate, schemas: noValidate ? undefined : loadSchemas() });
  const output = getKey ? pick(result, getKey) : result;
  console.log(typeof output === "string" ? output : JSON.stringify(output, null, 2));
}
