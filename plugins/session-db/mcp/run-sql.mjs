// Runs one `sql` call against a session database, in its own process so the server can kill a runaway query.
// stdin: {file, sql, params}; stdout: {results} or {error}.
import { DatabaseSync, constants } from "node:sqlite";
import { text } from "node:stream/consumers";
import { Worker } from "node:worker_threads";

const MAX_ROWS = 500;
const MAX_CHARS = 40_000;
const MAX_CELL_CHARS = 10_000;
const BUSY_TIMEOUT_MS = 10_000;

const bindable = (value) => {
  if (typeof value === "boolean") return Number(value);
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return value;
};

const cell = (value) => {
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
  if (value instanceof Uint8Array) return `<blob ${value.length} bytes>`;
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value.length > MAX_CELL_CHARS) {
    return `${value.slice(0, MAX_CELL_CHARS)}… [${value.length} chars; read the rest with substr()]`;
  }
  return value;
};

const isBlank = (sql) => sql.replace(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|[\s;]/g, "") === "";

function run(database, statement, params, budget) {
  const bindings = params === undefined ? [] : Array.isArray(params)
    ? params.map(bindable)
    : [Object.fromEntries(Object.entries(params).map(([name, value]) => [name, bindable(value)]))];

  const columns = statement.columns().map((column) => column.name);
  if (columns.length === 0) {
    // sqlite3_changes() keeps the previous count across DDL, so report it only when something changed.
    const total = database.prepare("SELECT total_changes() AS n");
    const before = total.get().n;
    const { changes } = statement.run(...bindings);
    return { changes: total.get().n === before ? 0 : Number(changes) };
  }

  statement.setReturnArrays(true);
  statement.setReadBigInts(true);
  const rows = [];
  for (const raw of statement.iterate(...bindings)) {
    const row = raw.map(cell);
    const size = JSON.stringify(row).length;
    // The first row of a call is always shown, however wide.
    if (budget.rows === 0 || (size > budget.chars && budget.rows < MAX_ROWS)) {
      return { columns, rows, truncated: `more rows exist; only ${rows.length} shown. Aggregate, or page with LIMIT/OFFSET` };
    }
    budget.rows -= 1;
    budget.chars -= size;
    rows.push(row);
  }
  return { columns, rows };
}

function execute({ file, sql, params }) {
  const database = new DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS });
  let denial;
  let preparing = false;
  database.setAuthorizer((action, argument, value) => {
    // Agent SQL is only ever prepared through prepare(). While VACUUM runs, it attaches a database named "" and
    // begins a transaction itself.
    if (action === constants.SQLITE_ATTACH && (preparing || argument !== "")) {
      denial = "ATTACH and VACUUM INTO are disabled: a call can only touch its own database";
      return constants.SQLITE_DENY;
    }
    if (action === constants.SQLITE_PRAGMA && argument.toLowerCase() === "journal_mode" && value !== null) {
      denial = "changing journal_mode is disabled: every agent relies on WAL";
      return constants.SQLITE_DENY;
    }
    if (action === constants.SQLITE_PRAGMA && argument.toLowerCase() === "application_id" && value !== null) {
      denial = "changing application_id is disabled: it marks the file as a session database";
      return constants.SQLITE_DENY;
    }
    if (action === constants.SQLITE_TRANSACTION && preparing) {
      denial = "BEGIN/COMMIT/ROLLBACK are disabled: each call is already one transaction";
      return constants.SQLITE_DENY;
    }
    return constants.SQLITE_OK;
  });
  const prepare = (source) => {
    preparing = true;
    try {
      return database.prepare(source);
    } finally {
      preparing = false;
    }
  };

  const results = [];
  const budget = { rows: MAX_ROWS, chars: MAX_CHARS };
  let where = "";
  try {
    if (isBlank(sql)) throw new Error("sql contains no statements");
    let statement = prepare(sql);
    let rest = sql.slice(statement.sourceSQL.length);
    // A lone statement is atomic by itself; skipping BEGIN keeps reads lock-free and lets VACUUM work.
    if (isBlank(rest)) return { results: [run(database, statement, params, budget)] };
    if (params !== undefined) throw new Error("params need exactly one statement; this call has several");

    // IMMEDIATE takes the write lock up front, so concurrent callers queue instead of failing mid-script.
    database.exec("BEGIN IMMEDIATE");
    results.push(run(database, statement, undefined, budget));
    while (!isBlank(rest)) {
      where = `statement ${results.length + 1}: `;
      statement = prepare(rest);
      rest = rest.slice(statement.sourceSQL.length);
      results.push(run(database, statement, undefined, budget));
    }
    where = "commit: ";
    database.exec("COMMIT");
    return { results };
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    return { error: `${where}${denial ?? error.message}. Nothing from this call was committed.` };
  } finally {
    database.close();
  }
}

// The server enforces the timeout, so a query must not outlive it and keep the write lock. A synchronous SQLite call
// blocks this thread, so another one watches for the server's death. Windows ends the child with its parent already.
function exitWithServer() {
  const source = `setInterval(() => process.ppid === ${process.ppid} || process.kill(process.pid, "SIGKILL"), 500)`;
  new Worker(source, { eval: true }).unref();
}

function respond(call) {
  try {
    return execute(call);
  } catch (error) {
    return { error: error.message };
  }
}

const call = JSON.parse(await text(process.stdin));
if (process.platform !== "win32") exitWithServer();
process.stdout.write(JSON.stringify(respond(call)));
