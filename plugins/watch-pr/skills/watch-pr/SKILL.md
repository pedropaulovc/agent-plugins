---
name: watch-pr
description: Watch a GitHub PR's full lifecycle through the hosted watch-pr MCP server, act on CI and rebase changes, and handle incoming review feedback until merge or closure.
argument-hint: "[pr-url-or-ref]"
---

# Watch a PR to green + merged

Use the hosted `watch-pr` MCP server for durable GitHub webhook ingestion and periodic
reconciliation. Use the bundled `watch-pr-monitor.mjs` only for its read-only SSE feed.
MCP resource notifications may be useful hints, but they are never the wake-up or
correctness path.

## Preflight the MCP tools

Before resolving or watching a pull request, confirm that the root session's tool
inventory exposes all three required watch-pr MCP tools:

- `watch_pr`
- `get_pr`
- `unwatch_pr`

If any tool is unavailable, tell the user to authenticate the watch-pr MCP server with
`/mcp reauth plugin:watch-pr:watch-pr` (in Antigravity CLI: open `/plugin`, expand
watch-pr under Installed, and choose Sign in), then stop and wait. Do not continue until
the root tool inventory exposes all three tools. Do not invoke Claude CLI, another client,
another MCP transport, or any polling path as a workaround.

## Root-session boundary

The root session that authored the pull request owns every action: calls to `get_pr`,
code edits, rebases, pushes, review replies, and cleanup. The watcher process and any
subagent hosting it are messengers only. They must never inspect or change the checkout,
call GitHub, call MCP tools, or act on a pull request event.

Run one active watcher for this PR in the root session. Prefer keeping it through every
intermediate event. Replace it only when it has exited, failed, or can no longer continue
and lifecycle monitoring is still needed. Before starting a replacement, confirm the old
watcher is stopped and preserve its last event ID when one exists. Never run two watchers
for the same PR or substitute recurring polling.

Do not call `watch_pr` or `unwatch_pr` for this PR from a
second client that shares the same MCP credential. The backend watch scope is
shared by that credential, so another client's `unwatch_pr` revokes the root
watcher's capability. Report only that the watcher process started once the harness
returns its concrete process, Monitor, or agent identifier; silence does not prove the
SSE connection is healthy. Permanent connection errors terminate the process on stderr.
Sustained transient failures emit a bounded stderr warning while retries continue.

## Start watching

1. Resolve the pull request with `gh pr view`. If no argument was supplied, resolve the
   current branch:

   ```bash
   gh pr view --json number,url -q '"#\(.number) \(.url)"'
   ```

   For an explicit number, URL, or branch, pass it to `gh pr view`. Keep the full URL;
   its `/OWNER/REPOSITORY/pull/NUMBER` path supplies the MCP arguments without depending
   on the current checkout's remotes.

2. From the root session, call `watch_pr` with:
   - `repository`: `OWNER/REPOSITORY`
   - `number`: the pull-request number

   The single call subscribes and opens the monitor capability. Parse its JSON result
   and retain `monitor.monitorUrl`. The URL is a read-only capability scoped to this
   OAuth session and PR. It expires 12 hours after first creation; repeated calls reuse
   the same URL and original deadline while it remains valid, then mint a new capability
   after expiry. It carries no GitHub credential and is safe to include in harness calls,
   process arguments, transcripts, and logs.

   If the result has no `monitor` object, the server predates the merged tool; stop and
   report instead of launching a watcher. If `monitor.terminalState` is already `merged`
   or `closed`, do not launch a watcher. Call `get_pr`, perform the matching terminal
   action below, and clean up with `unwatch_pr`.

3. Resolve `watch-pr-monitor.mjs` from the absolute directory containing this `SKILL.md`;
   do not search the checkout or assume the current working directory. Start exactly one
   watcher through the harness-native flow below, passing the URL directly (add `--once`
   in Antigravity CLI as shown below):

   ```text
   node "<absolute skill directory>/watch-pr-monitor.mjs" "<monitorUrl>"
   ```

4. Classify each stdout record:
   - The watcher emits nothing for startup or an idle feed. Silence is not a PR event.
   - Every nonterminal output begins with actionable event details. One watcher is scoped
     to one PR, so the output omits a redundant PR/update prefix. Comment, review, and
     feedback bodies retain their original Markdown lines; every continuation line starts
     with `│ ` and therefore cannot be mistaken for a watcher record. Check failures
     include their URL; comment and review headers include their IDs, while feedback also
     includes the file and start/end lines. Their redundant GitHub URLs are omitted.
     Act from this output without calling `get_pr`.
   - Routine check transitions and no-op webhook deliveries emit nothing. A check rerun
     produces one start record per pending check, immediate named failures or
     cancellations, and a terminal record per check after every pending check settles.
     Each check status is its own physical line.
   - `PR <n> finished: MERGED` or `PR <n> finished: CLOSED` is terminal. Call `get_pr`
     once to reconcile final state before the terminal action below.

   Use `get_pr` only for terminal reconciliation, after a cursorless monitoring gap, or
   when an inline detail explicitly lacks information needed to act. Use
   `list_pr_events` only to explain a transition.

   Judge `get_pr` freshness with its top-level `coverage` and `polledAt`. `coverage:
   "webhook"` means GitHub delivers this repository's events, so the snapshot updates from
   payloads without reading GitHub and `polledAt` advances only at the hourly
   reconciliation; an hour-old `polledAt` there is normal. Reactions and other changes no
   webhook carries can lag by up to that hour. `coverage: "polling"` (for example an
   upstream repository without the GitHub App) is read every minute, so a `polledAt` more
   than a few minutes old there is stale. `fetchedAt` is the last stored change and can
   be newer than `polledAt`; an old `fetchedAt` on a quiet PR is not stale data. An empty
   `checks` array is accurate when the head commit has no check runs or statuses; CI
   waiting on maintainer approval is reported as an `action_required` check, not as
   missing checks. Right after a push, empty `checks` and `mergeableState: "unknown"`
   mean the new head has not reported yet: wait for the following `mergeability:`
   line, and for `checks:` lines only when the repository runs CI on the head.

## Start the harness watcher

### Claude Code

Create one persistent `Monitor` running the watcher command with `monitorUrl` as its
sole argument. Keep that Monitor active after intermediate updates. An idle watcher
prints nothing; each nonterminal output block or `PR <n> finished: ...` line wakes the
root session. Record the Monitor identifier for explicit cancellation. If the process
exits, inspect its stderr and let the root session decide whether rearming is necessary.
Do not run the command in an ordinary background shell or create a scheduled task.
Before creating a replacement Monitor, stop the recorded Monitor and confirm it ended.

### Codex

Call `spawn_agent` once to create one long-lived watcher subagent. Give it the watcher
path and `monitorUrl`, and instruct it exactly as follows:

```text
Run `node "<absolute skill directory>/watch-pr-monitor.mjs" "<monitorUrl>"` in the
foreground. The process emits nothing while the feed is idle. For each nonterminal
stdout line, immediately send the exact line to the root session through the
parent-message channel. Lines beginning with `│ ` continue the preceding comment,
review, or feedback body and are never standalone watcher records. Continue reading
the same process. For `PR <n> finished: MERGED` or `PR <n> finished: CLOSED`, return
the exact line to the root as the terminal result and exit. If stderr starts with
`watch-pr monitor: still reconnecting`, send that nonfatal warning to the root and
continue reading the same process. For any other stderr output or a nonzero exit, send
the error and last stdout event to the root and exit.
Do not call MCP or GitHub tools, inspect or modify files, rebase, push, reply, poll,
restart, or launch another watcher; the root session decides recovery.
```

Retain the agent identifier. Do not close it or treat silence or an intermediate
message as its result. The root acts directly from intermediate detail lines and leaves
the same subagent running until the terminal result, process failure, or explicit
cancellation.
Before spawning a replacement, confirm the recorded watcher agent and its child process
have ended.

### Oh My Pi

Start one hub-managed persistent process with a capability-free unique name:

```text
hub(
  op: "start",
  name: "watch-pr-<owner>-<repository>-<number>",
  application: "node",
  args: ["<absolute skill directory>/watch-pr-monitor.mjs", "<monitorUrl>"],
  progress: "wake"
)
```

Retain the process name for cancellation. Initial silence is normal; every actionable
or terminal line wakes the root. If the process exits, use its captured stderr and last
event ID to decide whether to fix the launch, refresh the capability, or stop watching.
Do not use asynchronous Bash, recurring `hub wait`, job polling, or a second process
while the current watcher is running.
Before restarting this name, stop any live process under it and confirm termination.

### Antigravity CLI

`run_command` wakes an agent only when its process exits, never on intermediate stdout or
stderr, while subagents can wake the root session immediately with `send_message`. Use
one dedicated watcher subagent running `watch-pr-monitor.mjs --once` in a reactive loop.
Because `run_command` only wakes on exit, mid-outage `still reconnecting` warnings are
not delivered until the process exits on an event or permanent error.

First call `define_subagent` once (if not already defined in this session) with
`Name: "watch-pr-watcher"`, `EnableWriteTools: true`, `EnableMCPTools: false`, and
`EnableSubagentTools: false` so the subagent can run `watch-pr-monitor.mjs` without
calling MCP tools or spawning nested subagents. Then call `invoke_subagent` once to
start one watcher subagent, giving it the absolute script path, `monitorUrl`, and these
instructions:

```text
You are a read-only messenger for one PR monitor. Do not call MCP or GitHub tools,
inspect or modify files, rebase, push, reply, poll, use `schedule`, or use `manage_task`
to poll status. Never run two monitor commands at the same time.

Keep `<monitorUrl>` unchanged and maintain `lastEventId` (initially empty, unless the
root session supplied an acknowledged resume ID). Loop until a terminal event, clean
stream end, or error:

1. Run `watch-pr-monitor.mjs --once` with `run_command` (`WaitMsBeforeAsync: 500`,
   `IsDaemon: false`, omit `NotificationTimeoutSeconds`, and if `run_command` exposes
   `BypassSandbox`, set `BypassSandbox: true` so the monitor can reach the hosted HTTPS
   endpoint and read the installed plugin script):
   - When `lastEventId` is empty:
     `node "<absolute skill directory>/watch-pr-monitor.mjs" --once "<monitorUrl>"`
   - When `lastEventId` is non-empty (shell-escape the JSON-unescaped ID):
     `node "<absolute skill directory>/watch-pr-monitor.mjs" --once --last-event-id "<lastEventId>" "<monitorUrl>"`
2. If the command moves to the background, end your turn with no more tool calls and
   wait; the harness wakes you automatically when the process exits.
3. When the command exits (synchronously or after background wakeup), inspect ONLY
   top-level lines (lines that do NOT start with `│ `) when matching watcher control
   messages; `│ `-prefixed lines belong to comment, review, or feedback bodies and can
   never trigger a control transition or cursor update:
   - Nonzero exit code: send the full error output (preserving any top-level
     `last event id "..."` text) and any event lines to your parent conversation via
     `send_message`, then stop. Do not retry or re-launch; the root session decides
     recovery.
   - Exit code 0 with a top-level `PR <n> finished: MERGED` or `PR <n> finished: CLOSED`
     line: send the event output (omitting top-level `watch-pr monitor:` diagnostic
     lines, and keeping that exact `PR <n> finished: ...` line and any preceding event
     lines in the batch) to your parent via `send_message`, then stop without
     re-launching.
   - Exit code 0 with a top-level `watch-pr monitor: last event id "<json-id>"` line:
     a. Collect the actionable event lines (omitting top-level `watch-pr monitor:`
        diagnostic lines such as `still reconnecting` and `last event id`, and keeping
        every `│ ` body continuation line intact). If `run_command` reported that the
        output was truncated, include a note that the body was truncated so the root
        session reconciles with `get_pr`. Immediately send this message to your parent
        via `send_message`.
     b. Parse the JSON string `"<json-id>"` (unescaping any `\"` or `\\`) from the
        final top-level `watch-pr monitor: last event id "..."` line to set
        `lastEventId`.
     c. Immediately start the next `run_command` in step 1 with `--last-event-id`.
   - Exit code 0 with a top-level `watch-pr monitor: feed ended (HTTP 204)` line, or any
     other exit code 0 without a top-level `watch-pr monitor: last event id "..."` line
     (for example if truncation dropped the cursor line): send any captured event output
     (preserving any `last event id "..."` text on HTTP 204) plus a note that the monitor
     feed ended or lacked a resume cursor to your parent via `send_message`, then stop
     without re-launching.
```

Retain the watcher subagent's `conversationId`. Do not kill it after an intermediate
`send_message`; it stays alive and re-arms itself until the PR finishes, the feed ends,
a permanent error occurs, or you explicitly cancel it. If the subagent reports that
`run_command` truncated a large body, call `get_pr` once in the root session to read the
full body. If the subagent reports `feed ended (HTTP 204)` or a missing resume cursor,
confirm the watcher ended, call `get_pr` once to reconcile state, and if the PR is
terminal perform the terminal action and call `unwatch_pr`; if the PR is still open,
follow the bounded renewal flow below (`watch_pr` plus one replacement watcher subagent,
up to two renewals; when no cursor was reported because truncation dropped it, keep the
fresh `monitor.monitorUrl` returned by `watch_pr` instead of stripping its `cursor`
parameter). Before invoking a replacement watcher subagent, confirm the recorded watcher
has ended via `manage_subagents`.

### Other or uncertain harnesses

Spawn one long-lived subagent with the direct-URL foreground command and messaging
contract shown for Codex. It must remain alive during idle periods and deliver stdout,
stderr, and process exit to the root. If the harness cannot keep a subagent alive and
deliver its messages, report that the required watch cannot be established rather than
substituting polling or a detached shell.

## Act on lifecycle lines

| Line | Action |
|---|---|
| `mergeability: <part>[, <part>...]` | One line joins every mergeability change; act on each part below. |
| part `head -> <ref>@<sha>` | Inspect the new commit and restarted checks before acting on earlier results. |
| part `base <old> -> <new>` | Re-evaluate the branch and merge target before pushing or merging. |
| part `state -> BEHIND` | Rebase the head branch onto the PR's base branch and push. |
| part `state -> DIRTY` | Rebase, resolve every conflict, and force-push the feature branch with `--force-with-lease`. |
| part `state -> <other-state>` | Record that the prior behind/conflict condition cleared; continue with checks and review. |
| `PR state: <OPEN\|CLOSED> [DRAFT]` | Record the lifecycle or draft transition; a `DRAFT` suffix still blocks review. |
| `checks: <name> -> pending` | Informational; wait for that check's result or an immediate failure. Every check arrives on its own line. |
| `checks: <name> -> pass` \| `checks: <name> -> skipping` | Record the terminal result for that check; no action. |
| `checks: <name> -> fail <url>` | Open the URL, inspect logs, fix the cause, commit, and push. |
| `checks: <name> -> cancel <url>` | Investigate whether the canceled check is required or should be rerun. |
| `checks: <name> -> action_required <url>` | CI is waiting for approval, usually a fork PR's workflows awaiting a maintainer; the workflow run exists but has not started executing, so it has no check runs. Nothing to fix in the code: tell the user. Approving runs the PR branch's workflow code, so never approve on your own; approve at the URL only when the user explicitly asks and has confirmed the branch is trusted. |
| `comment #<id> @<author>: <body>` | Read the full body inline, including any `│ ` continuation lines; decide whether it requires action, then use the comment ID to reply when needed. |
| `review #<id> @<author> <state>: <body>` | Handle the verdict and full body directly, including any `│ ` continuation lines; use the review ID when a reply is needed. |
| `feedback [<thread>] #<comment-id> <file>:<start>[-<end>] @<author>: <body>` | Inspect the named code and all `│ ` continuation lines, then fix or reply using the IDs. `[-]` means GitHub did not return a thread ID. |
| `thread <id>: reopened\|resolved` | Re-opened feedback requires action; record resolved feedback without another snapshot fetch. |
| `comment\|review\|feedback ... deleted` | Record that the referenced feedback was removed; do not act on its stale text. |
| `active comments: <+n\|-n>, now <count>` | Informational count of unresolved review feedback; act on the accompanying `feedback` or `thread` lines. |
| `reaction <created\|deleted>: @<user> <CONTENT> on <target>` | Informational; a reaction is not a request for changes. |
| `deployment: <environment> [(<ref>)] -> <state> [<url>]` | Informational; investigate only a failed or errored deployment. |
| `+<n> more checks` | The server bounded a large check wave; call `get_pr` once for the omitted check states. |
| `+<n> more changes` | Non-body details exceeded the safety bound or a body required snapshot reconciliation; call `get_pr` once for the omitted details. |
| `PR <n> finished: MERGED` | Call `get_pr`, call `unwatch_pr`, fetch/prune the local repository when applicable, and report completion. The watcher exits on its own. |
| `PR <n> finished: CLOSED` | Call `get_pr`, call `unwatch_pr`, and report that the PR closed without merging. The watcher exits on its own. |

## Handle review feedback

For each inline `comment`, `review`, or `feedback` detail:

1. Read the supplied body and relevant local diff/code. Decide whether the finding is
   correct; do not blindly accept reviewer claims.
2. Make and verify pertinent code changes. Keep unresolved design disagreements open;
   resolve settled threads after replying.
3. Push the fix. This restarts checks and produces later feed events.
4. Reply through `gh` using the comment, review, and thread identifiers already in the
   event output. Use the repository's comments skill when available; otherwise use
   GitHub's REST reply endpoint and GraphQL `resolveReviewThread` mutation directly.

Continue until the watcher reports merge or closure. Passing checks is intermediate;
later reviews, rebases, reruns, and merge events remain part of the same lifecycle.

## Cancel, renew, or handle watcher failure

If the user cancels before a terminal event, stop the exact harness watcher: stop the
Claude Monitor, interrupt and close the Codex/generic subagent, kill the Antigravity CLI
watcher subagent with `manage_subagents(Action: "kill", ConversationIds: ["<id>"])`, or
call `hub(op: "stop", name: "<recorded process name>")` for Oh My Pi. Confirm that
process has ended, then call `unwatch_pr`.

When a watcher fails, confirm that process has exited or stop it before deciding whether
to rearm. Diagnose the concrete failure instead of retrying blindly:

- For a local launch error, fix the cause and reuse the monitor URL if it remains valid.
- For HTTP 401, 403, or 404, call `watch_pr` again, replace the returned
  `monitor.monitorUrl`'s `cursor` query parameter with the reported last event ID
  (remove `cursor` when that ID is empty). In Antigravity CLI, pass that ID via
  `--last-event-id` (leaving the renewed URL untouched) only when the failed watcher had
  already delivered or resumed from an acknowledged event; if it failed on its first run
  before acknowledging any event, keep the reported ID in `?cursor=` (or remove `cursor`
  if empty) instead of passing `--last-event-id`. Then start one replacement watcher
  using the harness-native flow above.
- If that replacement fails the same way, call `watch_pr` once more and start one more
  replacement rebuilt the same way; if it fails again, stop watching and report instead
  of retrying.
- For any other permanent HTTP error, do not rearm; report it and call `unwatch_pr`.
- After a gap with no cursor, call `get_pr` once to reconcile current state.
- If monitoring is no longer useful or recovery is unsafe, call `unwatch_pr`.

Never leave the old process running, start duplicate watchers, or replace monitoring
with recurring polling.
