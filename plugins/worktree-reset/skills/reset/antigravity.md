# Antigravity CLI instructions

Antigravity CLI (`agy`) owns its background-task and subagent teardown. Its tools include
`run_command`, `manage_task`, `manage_subagents`, and `ask_question`. Before running the
reset script:

- Call `manage_task` with `Action: "list"`. Kill each task running `watch-pr-monitor.mjs`
  that is covered by the shared watch-pr cleanup with `Action: "kill"` and its `TaskId`,
  then list again and confirm it ended.
- Kill every other running background task, including `schedule` timers and cron jobs,
  the same way, then list again and confirm none remain.
- Stop active subagents with `manage_subagents` and confirm none remain.
- Do not invent Claude `Monitor`, Codex subagent, or Oh My Pi hub operations.

Use `ask_question` to show the complete untracked-file report and obtain an explicit
affirmative response before a confirmation rerun. Do not infer approval from path
classification.
