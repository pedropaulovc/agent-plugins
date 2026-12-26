#!/usr/bin/env node
// Dependency-free stdio MCP server. Harnesses may start one per session or one per subagent, so all shared
// state lives in the database file and SQLite's file locking serializes writers.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
// A Git Bash path such as /c/tmp would land in C:\c\tmp, and WAL does not work on network shares.
const LOCAL_PATH = process.platform === "win32" ? /^[a-z]:[\\/]/i : /^\//;
// Stored in the SQLite header of every database open_db creates, so `sql` refuses any other file.
const APPLICATION_ID = 0x53444231; // "SDB1"
const APPLICATION_ID_OFFSET = 68;
const QUERY_TIMEOUT_MS = Number(process.env.SESSION_DB_TIMEOUT_MS) || 30_000;
const RUNNER = fileURLToPath(new URL("./run-sql.mjs", import.meta.url));
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const SCRATCH_DIRECTORY =
  "the scratch directory your harness gives this session (the scratchpad in Claude Code, the output of " +
  "`realpath local://` in OMP, the artifact directory in Antigravity)";

// Some hosts show tool schemas only on demand, so the directory hint is needed here as well.
const INSTRUCTIONS =
  "A blank SQLite database for this session's bookkeeping, shared by the main agent and its subagents: message boards, " +
  "task claims, scratch calculations, time series, full-text search. The main agent calls open_db once, with " +
  `${SCRATCH_DIRECTORY} as its directory, and passes the handle to each subagent in its prompt or a message. ` +
  "An agent that was given a handle uses it and never opens another.";

const TOOLS = [
  {
    name: "open_db",
    title: "Create a session database",
    description:
      "Create an empty SQLite database in your scratch directory and return its handle. Call once per session, from the " +
      "main agent, then put the handle in every subagent prompt or message; agents given a handle use it instead of " +
      "calling this.",
    inputSchema: {
      type: "object",
      properties: {
        directory: {
          type: "string",
          description:
            `Absolute path of ${SCRATCH_DIRECTORY}. Only if there is none, use a new directory under the system temp ` +
            "directory, never the project. Created if missing",
        },
        name: { type: "string", description: "Short label for the file name, e.g. the task name" },
      },
      required: ["directory"],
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
        db: { type: "string", description: "Handle returned by open_db: the database's full path" },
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

async function openDb({ directory, name }) {
  if (typeof directory !== "string" || !LOCAL_PATH.test(directory)) {
    const example = process.platform === "win32" ? "C:/Users/me/AppData/Local/Temp/my-session" : "/tmp/my-session";
    throw new Error(`directory must be an absolute local path such as ${example}`);
  }
  // Imported here so an unsupported Node still starts the server and reports why the tool fails.
  const { DatabaseSync } = await import("node:sqlite").catch(() => ({}));
  if (!DatabaseSync?.prototype.setAuthorizer) {
    throw new Error(`session-db needs Node.js 24.10 or newer; this is ${process.version}`);
  }
  const slug = String(name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);
  const label = slug.replace(/^-|-$/g, "") || "session";
  const stamp = new Date().toISOString().slice(0, 16).replace(/\D/g, "");
  const path = join(directory, `${label}-${stamp}-${randomBytes(3).toString("hex")}.sqlite`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // The directory may be readable by others. SQLite gives its -wal and -shm files the same mode as this one.
  closeSync(openSync(path, "wx", 0o600));
  let database;
  try {
    database = new DatabaseSync(path);
    // Set before WAL, so it reaches the main file immediately.
    database.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
    // WAL persists in the file: a lone SELECT never waits for the writer. SQLite keeps the old mode, without an
    // error, where the file system cannot support WAL.
    const { journal_mode: mode } = database.prepare("PRAGMA journal_mode = WAL").get();
    if (mode !== "wal") throw new Error(`${directory} does not support SQLite WAL; use a directory on a local disk`);
  } catch (error) {
    database?.close();
    rmSync(path, { force: true });
    throw error;
  }
  database.close();
  // Agents retype the handle inside JSON, where backslashes are easily mangled.
  return { db: process.platform === "win32" ? path.replaceAll("\\", "/") : path };
}

// Reads the header without SQLite, which could create or checkpoint files next to a database that is not ours.
function isSessionDb(file) {
  if (!LOCAL_PATH.test(file) || !statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
  const header = Buffer.alloc(APPLICATION_ID_OFFSET + 4);
  const descriptor = openSync(file, "r");
  try {
    readSync(descriptor, header, 0, header.length, 0);
  } finally {
    closeSync(descriptor);
  }
  return header.readUInt32BE(APPLICATION_ID_OFFSET) === APPLICATION_ID;
}

const execFileAsync = promisify(execFile);

async function runSql({ db, sql, params }, signal) {
  if (typeof db !== "string" || typeof sql !== "string") throw new Error("db and sql must be strings");
  if (params !== undefined && (params === null || typeof params !== "object")) {
    throw new Error("params must be an array or an object");
  }
  if (!isSessionDb(db)) throw new Error(`"${db}" is not a session database; use the exact handle open_db returned`);
  const options = { timeout: QUERY_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 16 << 20, windowsHide: true, signal };
  const finished = execFileAsync(process.execPath, ["--no-warnings", RUNNER], options);
  finished.child.stdin.on("error", () => {}); // a child that died before reading is reported through `finished`
  finished.child.stdin.end(JSON.stringify({ file: db, sql, params }));
  const { stdout } = await finished.catch((error) => {
    if (error.killed) throw new Error(`stopped after ${QUERY_TIMEOUT_MS / 1000}s; nothing from this call was committed`);
    throw new Error(error.stderr?.trim() || error.message);
  });
  const output = JSON.parse(stdout);
  if (output.error) throw new Error(output.error);
  return output.results.length === 1 ? output.results[0] : output.results;
}

const HANDLERS = { open_db: openDb, sql: runSql };
const running = new Map();

async function callTool(id, { name, arguments: args }) {
  const abort = new AbortController();
  running.set(id, abort);
  try {
    const result = await HANDLERS[name](args ?? {}, abort.signal);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) {
    return { content: [{ type: "text", text: error.message }], isError: true };
  } finally {
    running.delete(id);
  }
}

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

async function handle(message) {
  const { id, method } = message;
  const params = message.params ?? {};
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

const input = createInterface({ input: process.stdin });
input.on("close", () => {
  for (const abort of running.values()) abort.abort();
});
input.on("line", (line) => {
  if (line.trim() === "") return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: "Parse error" } });
  }
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    return send({ id: null, error: { code: -32600, message: "Invalid Request" } });
  }
  handle(message);
});
