## Plugins

- Any changes to plugin code must also bump the plugin's version in its `plugin.json`, NOT the marketplace version. Plugins that also ship a `.codex-plugin/plugin.json` (all except `no-fetch`) or an `.antigravity-plugin/plugin.json` must keep those manifests' `version` in sync with `.claude-plugin/plugin.json`.
- When adding, renaming, or removing a plugin, update the "All plugins" table in `README.md` and every marketplace file: `.claude-plugin/marketplace.json` for Claude Code, `.agents/plugins/marketplace.json` for Codex, and `.omp-plugin/marketplace.json` for OMP. Omit `no-fetch` from the Codex marketplace because Codex routes web access through a hosted `web_search` tool that hooks cannot intercept. Skip these updates only if the user explicitly says so.
- OMP-only plugins (currently `omp-ask-image-guard`) ship only `package.json` with an `omp.extensions` entry: no `.claude-plugin/`, `.codex-plugin/`, or `.antigravity-plugin/` manifest, and no entry in the Claude or Codex marketplace files. List them in the README "All plugins" table and in `.omp-plugin/marketplace.json`. OMP reads that catalog instead of `.claude-plugin/marketplace.json` when it exists, so it must hold every Claude catalog entry plus the OMP-only plugins; mirror every Claude catalog change there. CI treats a plugin directory as OMP-only when it lacks `.claude-plugin/plugin.json` and has a non-empty `omp.extensions`, fails it if it ships a Codex or Antigravity manifest, reports any other directory missing from the Claude marketplace, and fails when the OMP catalog differs from the Claude catalog plus OMP-only plugins.
- A skill marked `disable-model-invocation: true` in Claude Code must also ship `skills/<name>/agents/openai.yaml` with `policy.allow_implicit_invocation: false` when the plugin is exposed to Codex. Codex ignores the Claude frontmatter and enables implicit invocation by default. This rule currently applies to `worktree-reset/reset`, `gh-issue/issue`, and `pr-comments/comments`.
- When bumping the `superpowers` plugin version, also run:
  ```
  python3 plugins/superpowers/hooks/build-hooks.py
  ```
  This bakes the current `skills/using-superpowers/SKILL.md` into `hooks/hooks.json`.
- When bumping any Rust hook plugin version (`windows-bash-guard`, `unrelated-issue-detector`, `mediocrity-detector`, `command-chain-separator`, `playwright-cli-headed`, or `memory-to-repo`), also rebuild the hook binary:
  ```
  python3 plugins/<plugin>/hooks/build-hooks.py
  ```
  Cross-compiles the Rust binary for Linux x86_64 and Windows x86_64.

### Antigravity CLI (`agy`)

- A plugin with `.antigravity-plugin/plugin.json` loads natively: `agy` ignores `.claude-plugin/` and reads `hooks.json`, `mcp_config.json`, and `skills/` only from the plugin root. Keep Claude Code and Codex hook config at `hooks/hooks-claude.json` (declared by both manifests' `hooks` field), because `agy plugin validate --strict` fails on a `hooks/hooks.json` or `commands/` it would never load. Check each changed plugin with `agy plugin validate plugins/<plugin> --strict`.
- `agy` runs hook commands with `cmd /c` on Windows and `sh -c` elsewhere, in the plugin folder, and ignores `commandWindows`. Point `hooks.json` at `"./hooks/run"`: `cmd` resolves the sibling `hooks/run.cmd`, which runs `bin\<plugin>.exe`; `sh` runs the executable `hooks/run` script, which execs `bin/<plugin>` only on Linux x86_64 and exits 0 elsewhere. A failing `PreToolUse` hook blocks the tool call, so the launcher must stay quiet where no binary ships.
- `agy` hook payloads are camelCase (`hookEventName`, `transcriptPath`, `conversationId`, `toolCall`). A Stop hook continues the turn with `{"decision":"continue","reason":...}`; it fires for every `terminationReason`, so act only on `NO_TOOL_CALL`. In agy 1.5 `continuationActive` stays `false` during that continuation while the per-turn `executionNum` advances, so loop guards check both. A `PreToolUse` reply without a `decision`, or with an empty one, denies the call; print nothing to leave the call alone.
- `agy` honors `disable-model-invocation: true` in skill frontmatter.
- `agy` loads only the first 24 KB of a `SKILL.md`. Keep authored `SKILL.md` files under 24 KB by moving bulky reference sections or mode-specific guides into `references/` next to `SKILL.md` and linking them with relative paths.
- `agy` cannot add third-party marketplaces; `<plugin>@<marketplace>` and `agy plugin link` resolve only service-published ones.

## Documentation boundaries

- Keep `README.md` focused on installation, user-visible behavior, and the plugin inventory.
- Put maintainer-only design constraints and implementation details in this file or the affected plugin's documentation.
- Keep the brief descriptions in the "All plugins" table consistent with the detailed behavior below.

## Plugin implementation notes

### Stop hooks

- `mediocrity-detector` is a Rust `Stop` hook. It scans the current turn for hedging, blocks the stop, and asks the agent to report each assumption explicitly.
- `unrelated-issue-detector` is a Rust `Stop` hook. It detects dismissals of findings as unrelated or pre-existing, blocks the stop, and asks for evidence for each dismissal.

### SolidWorks

- `developing-solidworks` is the only skill that drives the SolidWorks .NET COM API directly. `developing-solidworks-mcp` covers the same API through structured documentation lookup, which explains the mutually exclusive installation guidance in `README.md`.
- Many SolidWorks methods accept 10 to 30 positional `bool`, `int`, or `double` arguments. The skill requires named arguments because a changed Boolean can silently alter behavior.
- Preserve its documentation-first workflow, offline API references, COM interop patterns, and guidance for known failures such as `FeatureCut4` returning null, failed extrusions, and faulty geometry detection.

### Alt text

- `alt-text` favors the information a post would lose without the image over exhaustive visual description.
- The platform limits and writing rules published in `README.md` are a subset. Keep them in sync with `plugins/alt-text/skills/alt-text/SKILL.md`, which owns the full list and default length.

### Session database

- `session-db` passes an explicit handle because a harness may start one MCP server per session or one per subagent; the server keeps no state of its own. Never fall back to a per-process default database: subagents would silently get separate ones.
- `open_db` requires `directory` because hosts tell the agent, not the MCP server, where the session's scratch directory is. The handle is the file's full path, since a subagent's server has no other way to find it. `open_db` marks each file with an SQLite `application_id`, and `sql` checks it in the raw header before opening the file; keep that check, or a handle could reach any SQLite file on disk.
- Each `sql` call runs in a child process, because `node:sqlite` cannot interrupt a running statement. The server has no npm dependencies, so no host needs an install step.
- The MCP entry differs per host: Claude Code and OMP expand `${CLAUDE_PLUGIN_ROOT}`, `agy` expands `${PLUGIN_ROOT}` in `mcp_config.json`, and Codex expands neither but resolves a relative `cwd` against the plugin root.

### OMP persistence

- `omp-persist-system-prompt` stores each distinct effective system prompt and provider tool context as hidden custom session metadata for transcript indexing.
- `omp-ask-image-guard` parses `ask` forms with OMP's own `@oh-my-pi/pi-utils/dom` and the same root as `parseHtmlForm`, so it checks exactly the pictures the form draws (`<img src>` and inline `<svg>`). Its node tests remap that import to `linkedom` with `module.registerHooks`.

### Interactive authentication tooling

- `onepassword` establishes the interactive `op` session through tmux when service-account authentication fails.
