// Shared test helpers. Nothing here reads evidence/ or the user's home: the tests build their own checkout in a
// temp folder with a small synthetic T3 tool list, so a public tree (no captured evidence) runs the same tests.
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// The pstack source for generator tests: PSTACK_UPSTREAM, else the generator's own default.
export function upstream() {
  const path = process.env.PSTACK_UPSTREAM ?? join(homedir(), "repos", "cursor-plugins");
  if (!existsSync(join(path, "pstack", "skills"))) {
    throw new Error(`no pstack checkout at ${path}; set PSTACK_UPSTREAM to a clone of cursor/plugins`);
  }
  return path;
}

const tool = (name, description, properties = {}, required = []) => ({
  name,
  description,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
});

// Invented tools shaped like an MCP tools/list entry, just enough for t3call's validation.
export const SYNTHETIC_TOOLS = [
  tool("t3_thread_list", "List threads.", { limit: { type: "integer", minimum: 1 }, cursor: { type: "number" }, settled: { type: "boolean" }, projectId: { type: "string" }, includeSubagents: { type: "boolean" } }),
  tool("t3_thread_search", "Search threads.", { query: { type: "string" } }, ["query"]),
  tool("t3_thread_send", "Send a message.", { threadId: { type: "string" }, message: { type: "string" } }, ["threadId", "message"]),
  tool("t3_project_read", "Read a project.", { projectId: { type: "string" } }, ["projectId"]),
  tool("orchestrator_capabilities", "List providers."),
];

export const syntheticSchema = (tools = SYNTHETIC_TOOLS) => `${JSON.stringify({ capturedAt: "2000-01-01", tools }, null, 2)}\n`;

export const makeTemp = (prefix) => mkdtempSync(join(tmpdir(), prefix));
export const removeTemp = (dir) => rmSync(dir, { recursive: true, force: true });

// A throwaway checkout of this repo's source files: no evidence/, unless a schema is asked for.
export function makeCheckout({ schema = true } = {}) {
  const dir = makeTemp("pstack-t3-checkout-");
  for (const path of ["generate-pstack-t3-tree.mjs", "t3.md", "t3call.mjs"]) cpSync(join(ROOT, path), join(dir, path));
  if (schema) {
    mkdirSync(join(dir, "evidence"));
    writeFileSync(join(dir, "evidence", "t3-mcp-tools.json"), syntheticSchema());
  }
  return dir;
}
