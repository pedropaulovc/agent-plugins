# Privacy policy: session-db

## What the plugin processes

The plugin runs a local MCP server that executes the SQL an agent sends it. The database holds whatever the agents choose to store, which can include excerpts of code, messages, or tool output.

## Storage and data destinations

Each database is a file in `~/.session-db/`, or in `SESSION_DB_DIR` when that variable is set. The server creates the directory readable only by the current user on POSIX systems. It never deletes a database; remove files from that directory when you no longer need them. SQL and results also pass through the host agent, which handles them under its own session-storage and model-provider policies.

The server makes no network request, reads no credentials, and rejects SQL that would attach or write another database file.
