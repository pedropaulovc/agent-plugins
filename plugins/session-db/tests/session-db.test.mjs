import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../mcp/server.mjs", import.meta.url));
const dataDir = await mkdtemp(join(tmpdir(), "session-db-test-"));
const servers = [];

function startServer(env = {}) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const pending = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)(message);
    pending.delete(message.id);
  });
  let nextId = 0;
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = (method, params) => {
    const id = nextId++;
    const reply = new Promise((resolve) => pending.set(id, resolve));
    send({ id, method, params });
    return Object.assign(reply, { id });
  };
  const call = async (name, args) => {
    const { result } = await request("tools/call", { name, arguments: args });
    const { text } = result.content[0];
    return result.isError ? { error: text } : JSON.parse(text);
  };
  servers.push(child);
  return { request, send, call };
}

const server = startServer();
const freshDb = async (schema) => {
  const { db } = await server.call("open_db", { directory: dataDir, name: "Test DB!" });
  if (schema) await server.call("sql", { db, sql: schema });
  return db;
};

after(async () => {
  await Promise.all(servers.filter((child) => child.exitCode === null && child.signalCode === null)
    .map((child) => new Promise((resolve) => child.on("exit", resolve).stdin.end())));
  await rm(dataDir, { recursive: true, force: true });
});

test("negotiates a protocol version and rejects unknown methods", async () => {
  const known = await server.request("initialize", { protocolVersion: "2025-06-18" });
  assert.equal(known.result.protocolVersion, "2025-06-18");
  const unknown = await server.request("initialize", { protocolVersion: "1999-01-01" });
  assert.equal(unknown.result.protocolVersion, "2025-11-25");
  assert.equal((await server.request("resources/list")).error.code, -32601);
});

test("malformed messages do not take the server down", async () => {
  const child = spawn(process.execPath, [SERVER]);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const reply = async (raw) => {
    child.stdin.write(`${raw}\n`);
    return JSON.parse((await lines.next()).value);
  };
  assert.equal((await reply("null")).error.code, -32600);
  assert.equal((await reply("[]")).error.code, -32600);
  assert.equal((await reply("{")).error.code, -32700);
  assert.ok((await reply('{"id":1,"method":"initialize","params":null}')).result);
  assert.equal((await reply('{"id":2,"method":"tools/call","params":null}')).error.code, -32602);
  const params = { name: "open_db", arguments: { directory: dataDir, name: null } };
  const opened = await reply(JSON.stringify({ id: 3, method: "tools/call", params }));
  assert.match(JSON.parse(opened.result.content[0].text).db, /\/session-\d+-[^/]+\.sqlite$/);
  child.stdin.end();
  await once(child, "exit");
});

test("open_db creates a private database in the given directory", async () => {
  const directory = join(dataDir, "not", "yet there");
  const { db } = await server.call("open_db", { directory, name: "x" });
  assert.equal(resolve(dirname(db)), directory);
  assert.ok(!db.includes("\\"));
  assert.deepEqual(await server.call("sql", { db, sql: "CREATE TABLE t(a)" }), { changes: 0 });
  if (process.platform !== "win32") assert.equal((await stat(db)).mode & 0o777, 0o600);
});

test("open_db requires an absolute local directory", async () => {
  const invalid = [undefined, null, "", "scratch", "~/scratch", "local://"];
  if (process.platform === "win32") invalid.push("/c/tmp", "\\\\host\\share", "C:scratch");
  for (const directory of invalid) {
    assert.match((await server.call("open_db", { directory })).error, /absolute local path/, String(directory));
  }
});

test("sql refuses files that open_db did not create and leaves them unchanged", async () => {
  const foreign = join(dataDir, "foreign.sqlite");
  const database = new DatabaseSync(foreign);
  database.exec("PRAGMA journal_mode = WAL; CREATE TABLE t(a)");
  database.close();
  const contents = await readFile(foreign);
  const before = await readdir(dataDir);
  for (const db of [foreign, SERVER, dataDir]) {
    assert.match((await server.call("sql", { db, sql: "DROP TABLE t" })).error, /not a session database/, db);
  }
  assert.deepEqual(await readFile(foreign), contents);
  assert.deepEqual(await readdir(dataDir), before);
});

test("the session database marker survives VACUUM and cannot be changed", async () => {
  const db = await freshDb("CREATE TABLE t(a)");
  assert.match((await server.call("sql", { db, sql: "PRAGMA application_id = 1" })).error, /disabled/);
  assert.deepEqual(await server.call("sql", { db, sql: "VACUUM" }), { changes: 0 });
  assert.deepEqual((await server.call("sql", { db, sql: "SELECT count(*) FROM t" })).rows, [[0]]);
});

test("agents on separate server processes share one database without losing writes", async () => {
  const db = await freshDb("CREATE TABLE task(id INTEGER PRIMARY KEY, owner TEXT); INSERT INTO task(id) SELECT value FROM json_each('[1,2,3,4,5,6,7,8,9,10,11,12]')");
  const agents = [server, startServer(), startServer()];
  const claims = await Promise.all(
    Array.from({ length: 15 }, (_, index) => agents[index % 3].call("sql", {
      db,
      sql: "UPDATE task SET owner = ? WHERE id = (SELECT id FROM task WHERE owner IS NULL ORDER BY id LIMIT 1) RETURNING id",
      params: [`agent-${index}`],
    })),
  );
  const ids = claims.flatMap((claim) => claim.rows.flat()).sort((a, b) => a - b);
  assert.deepEqual(ids, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

test("concurrent read-modify-write scripts serialize", async () => {
  const db = await freshDb("CREATE TABLE counter(n INTEGER); CREATE TABLE seen(n INTEGER); INSERT INTO counter VALUES (0)");
  const agents = [server, startServer()];
  await Promise.all(Array.from({ length: 12 }, (_, index) => agents[index % 2].call("sql", {
    db,
    sql: "INSERT INTO seen SELECT n FROM counter; UPDATE counter SET n = n + 1;",
  })));
  assert.deepEqual((await server.call("sql", { db, sql: "SELECT count(DISTINCT n), max(n) FROM seen" })).rows, [[12, 11]]);
});

test("a failing script rolls back completely", async () => {
  const db = await freshDb("CREATE TABLE t(a UNIQUE)");
  const { error } = await server.call("sql", { db, sql: "INSERT INTO t VALUES (1); INSERT INTO t VALUES (1);" });
  assert.match(error, /statement 2: UNIQUE constraint failed/);
  assert.deepEqual((await server.call("sql", { db, sql: "SELECT count(*) FROM t" })).rows, [[0]]);
});

test("splits scripts around strings, comments and trigger bodies", async () => {
  const db = await freshDb();
  const results = await server.call("sql", {
    db,
    sql: `CREATE TABLE t(a); CREATE TABLE log(a);
      CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO log VALUES ('x;y'); INSERT INTO log VALUES (NEW.a); END;
      INSERT INTO t VALUES (1); -- done; really
      SELECT a FROM log; /* trailing; */`,
  });
  assert.deepEqual(results, [
    { changes: 0 }, { changes: 0 }, { changes: 0 }, { changes: 1 }, { columns: ["a"], rows: [["x;y"], [1]] },
  ]);
});

test("binds JSON for bulk insert and keeps duplicate columns, big integers and blobs readable", async () => {
  const db = await freshDb("CREATE TABLE s(t INTEGER, v REAL)");
  const inserted = await server.call("sql", {
    db,
    sql: "INSERT INTO s SELECT value->>'t', value->>'v' FROM json_each(?)",
    params: [[{ t: 1, v: 1.5 }, { t: 2, v: 2.5 }]],
  });
  assert.deepEqual(inserted, { changes: 2 });
  const row = await server.call("sql", {
    db,
    sql: "SELECT sum(v) AS a, :flag AS a, 9007199254740993 AS big, x'0102' AS b FROM s",
    params: { flag: true },
  });
  assert.deepEqual(row, { columns: ["a", "a", "big", "b"], rows: [[4, 1, "9007199254740993", "<blob 2 bytes>"]] });
});

test("full-text search works", async () => {
  const db = await freshDb("CREATE VIRTUAL TABLE note USING fts5(source, body); INSERT INTO note VALUES ('a', 'parser drops the tail'), ('b', 'unrelated')");
  const hits = await server.call("sql", { db, sql: "SELECT source FROM note WHERE note MATCH ? ORDER BY rank", params: ["tail"] });
  assert.deepEqual(hits.rows, [["a"]]);
});

test("reports truncated results, and RETURNING past the limit still writes every row", async () => {
  const db = await freshDb("CREATE TABLE t(a)");
  const result = await server.call("sql", {
    db,
    sql: "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600) INSERT INTO t SELECT i FROM n RETURNING a",
  });
  assert.equal(result.rows.length, 500);
  assert.match(result.truncated, /only 500 shown/);
  assert.deepEqual((await server.call("sql", { db, sql: "SELECT count(*) FROM t" })).rows, [[600]]);
});

test("the character budget covers the whole call, not each statement", async () => {
  const db = await freshDb();
  const results = await server.call("sql", { db, sql: "SELECT hex(zeroblob(4500));".repeat(20) });
  assert.ok(JSON.stringify(results).length < 45_000);
  assert.equal(results[0].rows.length, 1);
  assert.match(results.at(-1).truncated, /only 0 shown/);
});

test("a constraint checked at commit is reported as a commit failure", async () => {
  const db = await freshDb("CREATE TABLE p(id PRIMARY KEY); CREATE TABLE c(p REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED)");
  const { error } = await server.call("sql", { db, sql: "INSERT INTO c VALUES (1); SELECT 1;" });
  assert.match(error, /^commit: FOREIGN KEY constraint failed/);
  assert.deepEqual((await server.call("sql", { db, sql: "SELECT count(*) FROM c" })).rows, [[0]]);
});

test("rejects SQL that escapes the database or its transaction", async () => {
  const db = await freshDb("CREATE TABLE t(a)");
  const before = await readdir(dataDir);
  const outside = join(dataDir, "outside.sqlite").replaceAll("'", "''");
  for (const sql of [`ATTACH '${outside}' AS x`, `VACUUM INTO '${outside}'`]) {
    assert.match((await server.call("sql", { db, sql })).error, /disabled/, sql);
  }
  assert.match((await server.call("sql", { db, sql: "ATTACH ? AS x", params: [outside] })).error, /disabled/);
  assert.match((await server.call("sql", { db, sql: "ATTACH '' AS x" })).error, /disabled/);
  assert.match((await server.call("sql", { db, sql: "PRAGMA journal_mode = DELETE" })).error, /disabled/);
  assert.deepEqual((await server.call("sql", { db, sql: "PRAGMA journal_mode" })).rows, [["wal"]]);
  assert.deepEqual(await readdir(dataDir), before);
  assert.match((await server.call("sql", { db, sql: "INSERT INTO t VALUES (1); COMMIT; SELECT bad" })).error, /already one transaction/);
  assert.deepEqual((await server.call("sql", { db, sql: "SELECT count(*) FROM t" })).rows, [[0]]);
  assert.deepEqual(await server.call("sql", { db, sql: "VACUUM" }), { changes: 0 });
});

test("bad calls return errors and create nothing", async () => {
  const db = await freshDb();
  const before = await readdir(dataDir);
  assert.match((await server.call("sql", { db: "typo", sql: "SELECT 1" })).error, /"typo" is not a session database/);
  assert.match((await server.call("sql", { db: `${db}x`, sql: "SELECT 1" })).error, /not a session database/);
  assert.match((await server.call("sql", { db, sql: " -- nothing" })).error, /no statements/);
  assert.match((await server.call("sql", { db, sql: "SELECT ?; SELECT ?", params: [1] })).error, /exactly one statement/);
  assert.deepEqual(await readdir(dataDir), before);
});

for (const [ending, stop] of [["closes stdin", (child) => child.stdin.end()], ["is killed", (child) => child.kill("SIGKILL")]]) {
  test(`a runaway query releases its write lock after the server ${ending}`, async () => {
    const db = await freshDb("CREATE TABLE t(a)");
    const doomed = startServer();
    const endless = "INSERT INTO t VALUES (0); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n;";
    doomed.call("sql", { db, sql: endless });
    await new Promise((resolve) => setTimeout(resolve, 700));
    stop(servers.at(-1));
    assert.deepEqual(await server.call("sql", { db, sql: "INSERT INTO t VALUES (1)" }), { changes: 1 });
    assert.deepEqual((await server.call("sql", { db, sql: "SELECT a FROM t" })).rows, [[1]]);
  });
}

test("runaway and cancelled queries stop without blocking other calls", async () => {
  const endless = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) INSERT INTO t SELECT count(*) FROM n";
  const db = await freshDb("CREATE TABLE t(a)");
  const impatient = startServer({ SESSION_DB_TIMEOUT_MS: "1000" });
  const stopped = impatient.call("sql", { db, sql: endless });
  assert.deepEqual((await impatient.call("sql", { db, sql: "SELECT 1" })).rows, [[1]]);
  assert.match((await stopped).error, /stopped after 1s/);

  const cancelled = server.request("tools/call", { name: "sql", arguments: { db, sql: endless } });
  server.send({ method: "notifications/cancelled", params: { requestId: cancelled.id } });
  assert.equal((await cancelled).result.isError, true);
  assert.deepEqual(await server.call("sql", { db, sql: "INSERT INTO t VALUES (1)" }), { changes: 1 });
});
