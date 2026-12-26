# Privacy policy: session-db

## What the plugin processes

The plugin runs a local MCP server that executes the SQL an agent sends it. The database holds whatever the agents choose to store, which can include excerpts of code, messages, or tool output.

## Storage and data destinations

Each database is a file in the directory the agent passes to `open_db`, normally the scratch directory its harness provides. On POSIX systems the server creates the file readable only by the current user. It never deletes a database; the file remains until the harness, the operating system, or you remove it. SQL and results also pass through the host agent, which handles them under its own session-storage and model-provider policies.

The server makes no network request, reads no credentials, and rejects SQL that would attach or write another database file.
