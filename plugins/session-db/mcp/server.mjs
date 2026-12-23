#!/usr/bin/env node
// Dependency-free stdio MCP server. Harnesses may start one per session or one per subagent, so all shared
// state lives in the database file and SQLite's file locking serializes writers.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DATA_DIR = process.env.SESSION_DB_DIR || join(homedir(), ".session-db");
const QUERY_TIMEOUT_MS = Number(process.env.SESSION_DB_TIMEOUT_MS) || 30_000;
const RUNNER = fileURLToPath(new URL("./run-sql.mjs", import.meta.url));
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const INSTRUCTIONS =
  "A blank SQLite database for this session's bookkeeping, shared by the main agent and its subagents: message boards, " +
  "task claims, scratch calculations, time series, full-text search. The main agent calls open_db once and passes the " +
  "handle to each subagent in its prompt or a message. An agent that was given a handle uses it and never opens another.";

const TOOLS = [
  {
    name: "open_db",
    title: "Create a session database",
    description:
      "Create an empty SQLite database and return its handle. Call once per session, from the main agent, then put the " +
      "handle in every subagent prompt or message; agents given a handle use it instead of calling this.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Short label for the handle, e.g. the task name" } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "sql",
    title: "Run SQL on a session database",
    description:
      "Run SQLite SQL on the shared session database. Create any tables you need; FTS5, JSON, window and math functions " +
      "are available. One call is one transaction: several statements separated by ; commit together or not at all, and " +
      "concurrent writers queue. New to this database? Start with: SELECT sql FROM sqlite_schema",
    inputSchema: {
      type: "object",
      properties: {
        db: { type: "string", description: "Handle returned by open_db" },
        sql: { type: "string" },
        params: {
          anyOf: [{ type: "array", items: {} }, { type: "object" }],
          description:
            "Values for ? (array) or :name (object); single-statement calls only. Objects and arrays bind as JSON text, " +
            "so bulk insert with: INSERT INTO t SELECT value->>'a', value->>'b' FROM json_each(?)",
        },
      },
      required: ["db", "sql"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
];

async function openDb({ name = "" }) {
  // Imported here so an unsupported Node still starts the server and reports why the tool fails.
  const { DatabaseSync } = await import("node:sqlite").catch(() => ({}));
  if (!DatabaseSync?.prototype.setAuthorizer) {
    throw new Error(`session-db needs Node.js 24.10 or newer; this is ${process.version}`);
  }
  const label = String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "session";
  const stamp = new Date().toISOString().slice(0, 16).replace(/\D/g, "");
  const db = `${label}-${stamp}-${randomBytes(3).toString("hex")}`;
  const path = join(DATA_DIR, `${db}.sqlite`);
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(path);
  // WAL persists in the file: readers never wait for the writer.
  database.exec("PRAGMA journal_mode = WAL");
  database.close();
  return { db, path };
}

function runSql({ db, sql, params }, signal) {
  if (typeof db !== "string" || typeof sql !== "string") throw new Error("db and sql must be strings");
  if (params !== undefined && (params === null || typeof params !== "object")) {
    throw new Error("params must be an array or an object");
  }
  const file = join(DATA_DIR, `${db}.sqlite`);
  if (!/^[a-z0-9-]+$/.test(db) || !existsSync(file)) {
    throw new Error(`no database "${db}" in ${DATA_DIR}; use the exact handle open_db returned`);
  }
  return new Promise((resolve, reject) => {
    const options = { timeout: QUERY_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 16 << 20, windowsHide: true, signal };
    const child = execFile(process.execPath, ["--no-warnings", RUNNER], options, (error, stdout, stderr) => {
      if (error?.killed) {
        return reject(new Error(`stopped after ${QUERY_TIMEOUT_MS / 1000}s; nothing from this call was committed`));
      }
      if (error) return reject(new Error(stderr.trim() || error.message));
      const output = JSON.parse(stdout);
      if (output.error) return reject(new Error(output.error));
      return resolve(output.results.length === 1 ? output.results[0] : output.results);
    });
    child.stdin.on("error", () => {}); // the exit callback reports a child that died before reading
    child.stdin.end(JSON.stringify({ file, sql, params }));
  });
}

const HANDLERS = { open_db: openDb, sql: runSql };
const running = new Map();

async function callTool(id, { name, arguments: args = {} }) {
  const abort = new AbortController();
  running.set(id, abort);
  try {
    const result = await HANDLERS[name](args, abort.signal);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) {
    return { content: [{ type: "text", text: error.message }], isError: true };
  } finally {
    running.delete(id);
  }
}

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

async function handle({ id, method, params = {} }) {
  if (method === "notifications/cancelled") return running.get(params.requestId)?.abort();
  if (id === undefined || method === undefined) return;
  if (method === "initialize") {
    const protocolVersion = PROTOCOL_VERSIONS.includes(params.protocolVersion)
      ? params.protocolVersion
      : PROTOCOL_VERSIONS[0];
    const serverInfo = { name: "session-db", version };
    return send({ id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo, instructions: INSTRUCTIONS } });
  }
  if (method === "ping") return send({ id, result: {} });
  if (method === "tools/list") return send({ id, result: { tools: TOOLS } });
  if (method !== "tools/call") return send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  if (!Object.hasOwn(HANDLERS, params.name)) {
    return send({ id, error: { code: -32602, message: `Unknown tool: ${params.name}` } });
  }
  return send({ id, result: await callTool(id, params) });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: "Parse error" } });
  }
  handle(message);
});
