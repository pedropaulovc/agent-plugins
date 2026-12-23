# session-db plugin

![Session DB plugin icon](icon.svg)

Gives an agent and its subagents one blank SQLite database per session. There is no built-in schema: agents create the tables they need for message boards, task claiming, scratch calculations, time series, or full-text search.

Requires Node.js 24.10 or newer on `PATH`.

## Use

Ask for it, for example "coordinate the subagents through session-db", or let the bundled skill trigger when work is split across agents.

1. The main agent calls `open_db` and gets a handle such as `auth-refactor-202612221530-a1b2c3`.
2. It passes that handle to its subagents through the harness's own prompts or messages.
3. Every agent calls `sql` with the handle.

| Tool | Arguments | Returns |
|---|---|---|
| `open_db` | `name` (optional label) | `db` handle and file `path` |
| `sql` | `db`, `sql`, `params` (optional) | Rows, or the number of changed rows |

The handle is explicit because some harnesses start a separate MCP server for each subagent. Every server opens the same file, so the agents share state either way. A subagent whose tool list excludes MCP tools can open `path` with any SQLite client.

## Behavior

- Each `sql` call is one transaction. Several statements commit together or not at all.
- Concurrent writers wait for each other for up to 10 seconds. A call with a single `SELECT` never waits; a call with several statements queues like a write.
- A call is stopped after 30 seconds (`SESSION_DB_TIMEOUT_MS` changes this) and rolls back.
- Results are limited to 500 rows or about 40,000 characters per call and say when rows were left out.
- `ATTACH` and `VACUUM INTO` are rejected, so a call can only touch its own database. Changing `journal_mode` is rejected too.
- Writing a row does not notify other agents. Use the harness's messaging to wake one.

Databases stay in `~/.session-db/` (or `SESSION_DB_DIR`) until you delete them. See the [privacy policy](PRIVACY.md).
