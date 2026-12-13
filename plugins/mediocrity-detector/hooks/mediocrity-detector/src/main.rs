//! Stop hook that detects hedging language suggesting shortcuts or deferred work.
//!
//! Strategy: trust but verify. Scans newly appended transcript content since the
//! last check (via a per-session byte-offset file, falling back to the latest
//! turn boundary on first run or when no session ID is present) for patterns
//! indicating corners were cut, then blocks the stop and asks the agent to
//! explicitly report each assumption so the user can make a judgement call.

use serde_json::{json, Value};
use std::collections::HashSet;
use std::env;
use std::fs;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::process;

/// Hedging phrases matched case-insensitively.
const PATTERNS: &[&str] = &[
    // Deferred work
    "for now",
    "revisit later",
    "revisit this",
    "come back to this",
    "should be replaced",
    "should be updated",
    "should be revisited",
    "will need to be",
    // Quality shortcuts
    "good enough",
    "acceptable solution",
    "simple enough",
    "simple approach",
    "basic implementation",
    "simplified version",
    "quick and dirty",
    "not ideal",
    // Version hedging
    "first version",
    "initial version",
    // Placeholder/mock
    "placeholder",
    "hardcoded",
    "hard-coded",
    "workaround",
    "temporary fix",
    "temporary solution",
    "temporary",
];

/// Code markers matched case-sensitively.
const CODE_MARKERS: &[&str] = &["TODO", "FIXME", "HACK", "XXX"];

/// Substrings that legitimately contain a pattern and must not trigger a
/// finding — e.g. `TemporaryDirectory` (an RAII temp-dir handle) contains
/// "temporary". Matched case-insensitively.
const EXCEPTIONS: &[&str] = &["TemporaryDirectory"];

/// Deterministic 128-bit FNV-1a hash (two domain-separated 64-bit lanes) so
/// offset filenames are fixed-length, collision-resistant, and bound to both
/// the session ID and the transcript path without extra crate dependencies.
fn offset_key_hex(session_id: &str, transcript_path: &str) -> String {
    fn fnv1a_64(seed: u64, parts: &[&[u8]]) -> u64 {
        let mut h = seed;
        for part in parts {
            for &b in *part {
                h ^= u64::from(b);
                h = h.wrapping_mul(0x0000_0100_0000_01b3);
            }
            h ^= 0xff;
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
        h
    }
    let lo = fnv1a_64(
        0xcbf2_9ce4_8422_2325,
        &[b"lo", session_id.as_bytes(), transcript_path.as_bytes()],
    );
    let hi = fnv1a_64(
        0x8422_2325_cbf2_9ce4,
        &[b"hi", transcript_path.as_bytes(), session_id.as_bytes()],
    );
    format!("{lo:016x}{hi:016x}")
}

fn offset_path(session_id: &str, transcript_path: &str) -> PathBuf {
    let mut p = env::temp_dir();
    p.push(format!(
        "mediocrity-detector-{}.offset",
        offset_key_hex(session_id, transcript_path)
    ));
    p
}

fn read_offset(session_id: &str, transcript_path: &str) -> Option<u64> {
    fs::read_to_string(offset_path(session_id, transcript_path))
        .ok()
        .and_then(|s| s.trim().parse().ok())
}

fn save_offset(session_id: &str, transcript_path: &str, offset: u64) {
    let dest = offset_path(session_id, transcript_path);
    let pid = process::id();
    let payload = offset.to_string();
    for attempt in 0..8u32 {
        let tmp = dest.with_extension(format!("offset.{pid}.{attempt}.tmp"));
        let Ok(mut f) = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
        else {
            continue;
        };
        let write_ok = f.write_all(payload.as_bytes()).is_ok();
        drop(f); // Close handle before rename/remove (required on Windows).
        if write_ok && fs::rename(&tmp, &dest).is_ok() {
            return;
        }
        let _ = fs::remove_file(&tmp);
        return;
    }
}

/// Returns the byte length of the longest complete JSONL prefix in `buf`.
///
/// If `buf` ends with `\n`, all bytes are complete. Otherwise, if the trailing
/// non-newline-terminated slice is whitespace or parses as valid JSON, all
/// bytes are complete. If the trailing line is a partial flush, stops at the
/// byte right after the last `\n` (or `0` when no complete line has arrived
/// yet) so the next Stop hook re-reads the finished line instead of dropping
/// it.
fn complete_prefix_len(buf: &[u8]) -> usize {
    if buf.is_empty() {
        return 0;
    }
    if buf.last() == Some(&b'\n') {
        return buf.len();
    }
    let after_last_nl = match buf.iter().rposition(|&b| b == b'\n') {
        Some(pos) => pos + 1,
        None => 0,
    };
    let tail = &buf[after_last_nl..];
    if tail.iter().all(|b| b.is_ascii_whitespace())
        || serde_json::from_slice::<Value>(tail).is_ok()
    {
        return buf.len();
    }
    after_last_nl
}

/// Reads unread transcript bytes starting from `saved_offset` when it lies
/// strictly before EOF, or from byte 0 when no offset is saved or the file was
/// truncated/replaced. Returns `None` when there are no new bytes or on error.
fn read_unread_bytes(file: &mut fs::File, saved_offset: Option<u64>) -> Option<(u64, Vec<u8>)> {
    let probe_size = file.seek(SeekFrom::End(0)).ok()?;
    let start_offset = match saved_offset {
        Some(offset) if offset == probe_size => return None,
        Some(offset) if offset < probe_size => offset,
        _ => 0,
    };

    file.seek(SeekFrom::Start(start_offset)).ok()?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf).ok()?;

    // Handle concurrent truncation between probe_size and read_to_end.
    if buf.is_empty() && start_offset > 0 {
        let actual_size = file.seek(SeekFrom::End(0)).ok()?;
        if actual_size < start_offset {
            file.seek(SeekFrom::Start(0)).ok()?;
            file.read_to_end(&mut buf).ok()?;
            return Some((0, buf));
        }
        return None;
    }

    Some((start_offset, buf))
}

fn main() {
    let mut input = String::new();
    if io::stdin().read_to_string(&mut input).is_err() {
        process::exit(0);
    }

    let data: Value = match serde_json::from_str(&input) {
        Ok(v) => v,
        Err(_) => process::exit(0),
    };

    let harness = Harness::detect(&data);
    let sid = session_id(&data, harness);

    let transcript_path = match transcript_path(&data, harness) {
        Some(p) => p,
        None => process::exit(0),
    };

    let mut file = match fs::File::open(transcript_path) {
        Ok(f) => f,
        Err(_) => process::exit(0),
    };

    // Prevent infinite loops — if we already continued from a Stop hook (or
    // the user canceled), let it stop and advance the offset past the report
    // or canceled draft so the next turn does not re-flag it. On transient
    // error/limit stops, skip blocking without advancing so edits made before
    // the error are still checked if the turn resumes.
    match stop_action(&data, harness) {
        StopAction::SkipWithoutAdvance => process::exit(0),
        StopAction::SkipAndAdvance => {
            if let Some(id) = sid {
                let saved = read_offset(id, transcript_path);
                if let Some((start, buf)) = read_unread_bytes(&mut file, saved) {
                    let consumed = complete_prefix_len(&buf);
                    if consumed > 0 {
                        save_offset(id, transcript_path, start + consumed as u64);
                    }
                }
            }
            process::exit(0);
        }
        StopAction::Scan => {}
    }

    let saved_offset = sid.and_then(|id| read_offset(id, transcript_path));
    let Some((start_offset, buf)) = read_unread_bytes(&mut file, saved_offset) else {
        process::exit(0);
    };

    let consumed = complete_prefix_len(&buf);
    if consumed == 0 {
        process::exit(0);
    }

    // Always advance the offset through the last complete line actually read
    // so concurrent appends are picked up on the next stop and partial flushes
    // are never dropped.
    if let Some(id) = sid {
        save_offset(id, transcript_path, start_offset + consumed as u64);
    }

    let transcript = String::from_utf8_lossy(&buf[..consumed]);
    let lines: Vec<&str> = transcript.lines().collect();
    let turn_start = find_turn_start(&lines);

    let mut findings: Vec<String> = Vec::new();
    let mut seen = HashSet::new();

    for line in &lines[turn_start..] {
        let entry: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => continue,
        };
        scan_entry(&entry, &mut findings, &mut seen);
    }

    if findings.is_empty() {
        process::exit(0);
    }

    let list = findings
        .iter()
        .map(|f| format!("  - {}", f))
        .collect::<Vec<_>>()
        .join("\n");
    let reason = format!(
        "Shortcut/assumption language detected in this turn:\n{}\n\n\
         Before stopping, explicitly report to the user each shortcut or assumption. \
         For each: (1) what exactly you did and where, (2) why you chose this approach, \
         (3) what a complete solution looks like. Be specific — the user needs to make \
         an informed judgement call.\n\n\
         No explanation is needed if the flagged expression is itself a preventative \
         measure against the thing it names (e.g. code that detects a placeholder and \
         throws, a test asserting no TODO remains, a guard rejecting hardcoded values). \
         In that case, briefly note it and stop.",
        list
    );

    println!("{}", block_response(harness, reason));
    process::exit(0);
}

// ---------------------------------------------------------------------------
// Harness payloads
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq)]
enum Harness {
    /// Claude Code and Codex: snake_case payloads (`stop_hook_active`,
    /// `session_id`, `transcript_path`).
    ClaudeOrCodex,
    /// Antigravity CLI (`agy`): camelCase payloads (`hookEventName`,
    /// `conversationId`, `transcriptPath`).
    Antigravity,
}

impl Harness {
    fn detect(data: &Value) -> Self {
        if data.get("hookEventName").is_some() {
            Harness::Antigravity
        } else {
            Harness::ClaudeOrCodex
        }
    }

    fn session_key(self) -> &'static str {
        match self {
            Harness::ClaudeOrCodex => "session_id",
            Harness::Antigravity => "conversationId",
        }
    }

    fn transcript_key(self) -> &'static str {
        match self {
            Harness::ClaudeOrCodex => "transcript_path",
            Harness::Antigravity => "transcriptPath",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum StopAction {
    Scan,
    /// Continuation stop or explicit user cancellation: skip scanning and
    /// advance the offset past the report or canceled draft.
    SkipAndAdvance,
    /// Transient error or limit stop: skip blocking now, but leave the offset
    /// unadvanced so edits made before the failure are still scanned on resume.
    SkipWithoutAdvance,
}

/// Decides whether this stop should scan, skip while advancing the offset
/// (continuations and `USER_CANCELED`), or skip without advancing (transient
/// `ERROR` or limit terminations). Claude Code and Codex report
/// `stop_hook_active`. Antigravity documents `continuationActive`, but agy 1.5
/// reports it as `false` during the continuation while `executionNum` (reset
/// per turn) counts the executor runs, so either signal counts.
fn stop_action(data: &Value, harness: Harness) -> StopAction {
    match harness {
        Harness::ClaudeOrCodex => {
            if data["stop_hook_active"].as_bool() == Some(true) {
                StopAction::SkipAndAdvance
            } else {
                StopAction::Scan
            }
        }
        Harness::Antigravity => {
            if data["continuationActive"].as_bool() == Some(true)
                || data["executionNum"].as_u64().is_some_and(|n| n > 0)
            {
                return StopAction::SkipAndAdvance;
            }
            match data["terminationReason"].as_str() {
                None | Some("NO_TOOL_CALL") => StopAction::Scan,
                Some("USER_CANCELED") => StopAction::SkipAndAdvance,
                Some(_) => StopAction::SkipWithoutAdvance,
            }
        }
    }
}

fn session_id(data: &Value, harness: Harness) -> Option<&str> {
    data[harness.session_key()]
        .as_str()
        .filter(|s| !s.is_empty())
}

fn transcript_path(data: &Value, harness: Harness) -> Option<&str> {
    data[harness.transcript_key()]
        .as_str()
        .filter(|p| !p.is_empty())
}

/// Claude Code and Codex block a stop with `decision:"block"`; Antigravity
/// re-enters the loop only for `decision:"continue"` and injects `reason` as a
/// system message.
fn block_response(harness: Harness, reason: String) -> Value {
    let decision = match harness {
        Harness::ClaudeOrCodex => "block",
        Harness::Antigravity => "continue",
    };
    json!({"decision": decision, "reason": reason})
}

// ---------------------------------------------------------------------------
// Transcript parsing
// ---------------------------------------------------------------------------

/// True when `entry` is a real Claude Code user turn boundary (string content
/// or non-empty attachment array without `tool_result` blocks), excluding
/// synthetic meta, compaction-summary, and transcript-only records.
fn is_claude_user_turn(entry: &Value) -> bool {
    if entry["type"].as_str() != Some("user") {
        return false;
    }
    if entry["isMeta"].as_bool() == Some(true)
        || entry["isCompactSummary"].as_bool() == Some(true)
        || entry["isVisibleInTranscriptOnly"].as_bool() == Some(true)
    {
        return false;
    }
    match &entry["message"]["content"] {
        Value::String(_) => true,
        Value::Array(arr) => {
            !arr.is_empty()
                && !arr
                    .iter()
                    .any(|b| b["type"].as_str() == Some("tool_result"))
        }
        _ => false,
    }
}

/// Walk backwards to find the last real turn boundary (a Claude Code user turn
/// with string or attachment content, an Antigravity `USER_INPUT` step, or a
/// Codex `task_started`/user message). Everything from that index onward
/// belongs to the current turn; returns `0` when no boundary appears in `lines`
/// (e.g. an incremental slice from an async wakeup).
fn find_turn_start(lines: &[&str]) -> usize {
    for i in (0..lines.len()).rev() {
        // Quick pre-filter before JSON parsing. Covers the Claude Code user turn
        // marker, the Codex rollout turn boundary (an event_msg/task_started
        // line, or a user response_item), and the Antigravity USER_INPUT step.
        if !lines[i].contains("\"user\"")
            && !lines[i].contains("task_started")
            && !lines[i].contains("USER_INPUT")
        {
            continue;
        }

        let entry: Value = match serde_json::from_str(lines[i]) {
            Ok(v) => v,
            Err(_) => continue,
        };

        if is_claude_user_turn(&entry) {
            return i;
        }

        // Antigravity: {"type":"USER_INPUT","content":"<USER_REQUEST>..."}
        if entry["type"].as_str() == Some("USER_INPUT") {
            return i;
        }

        // Codex rollout: the turn opens with an event_msg/task_started line, or
        // (fallback) a user-authored response_item message.
        let payload = &entry["payload"];
        if entry["type"].as_str() == Some("event_msg")
            && payload["type"].as_str() == Some("task_started")
        {
            return i;
        }
        if entry["type"].as_str() == Some("response_item")
            && payload["type"].as_str() == Some("message")
            && payload["role"].as_str() == Some("user")
        {
            return i;
        }
    }

    0
}

/// Scan one transcript line's assistant-authored text for hedging, supporting
/// the Claude Code transcript schema, the Codex rollout schema, and the
/// Antigravity CLI `transcript_full.jsonl` schema.
///
/// Claude Code: `{"type":"assistant","message":{"content":[ {type:text,text}
/// | {type:tool_use,input:{content,new_string}} ]}}`.
///
/// Codex rollout: `{"type":"response_item","payload": {type:message,
/// role:assistant, content:[{type:output_text,text}]} | {type:function_call,
/// name, arguments:"<json string>"}}`.
///
/// Antigravity: `{"type":"PLANNER_RESPONSE","content":"<text>",
/// "tool_calls":[{name:write_file|edit_file|write_to_file, args:{...}}]}`.
fn scan_entry(entry: &Value, findings: &mut Vec<String>, seen: &mut HashSet<String>) {
    // ---- Claude Code ----
    if entry["type"].as_str() == Some("assistant") {
        let Some(content) = entry["message"]["content"].as_array() else {
            return;
        };
        for block in content {
            match block["type"].as_str().unwrap_or("") {
                "text" => {
                    if let Some(t) = block["text"].as_str() {
                        scan_text(t, findings, seen);
                    }
                }
                "tool_use" => {
                    let input = &block["input"];
                    if let Some(t) = input["content"].as_str() {
                        scan_text(t, findings, seen);
                    }
                    if let Some(t) = input["new_string"].as_str() {
                        scan_text(t, findings, seen);
                    }
                }
                _ => {}
            }
        }
        return;
    }

    // ---- Antigravity ----
    if entry["type"].as_str() == Some("PLANNER_RESPONSE") {
        if let Some(t) = entry["content"].as_str() {
            scan_text(t, findings, seen);
        }
        // Mirror Claude: scan only the file content an edit writes, never shell
        // commands or the text an edit replaces.
        for call in entry["tool_calls"].as_array().into_iter().flatten() {
            let field = match call["name"].as_str().unwrap_or("") {
                "write_file" => "Content",
                "write_to_file" => "CodeContent",
                "edit_file" => "Replacement",
                _ => continue,
            };
            if let Some(t) = call["args"][field].as_str() {
                scan_text(t, findings, seen);
            }
        }
        return;
    }

    // ---- Codex rollout ----
    if entry["type"].as_str() != Some("response_item") {
        return;
    }
    let payload = &entry["payload"];
    match payload["type"].as_str().unwrap_or("") {
        "message" if payload["role"].as_str() == Some("assistant") => {
            if let Some(content) = payload["content"].as_array() {
                for block in content {
                    if matches!(block["type"].as_str(), Some("output_text") | Some("text")) {
                        if let Some(t) = block["text"].as_str() {
                            scan_text(t, findings, seen);
                        }
                    }
                }
            }
        }
        "function_call" => {
            // Mirror Claude, which scanned only file-content fields (Write.content,
            // Edit.new_string), not arbitrary shell commands. In Codex, file edits
            // go through apply_patch; scan only the ADDED lines of the patch. Skip
            // shell/exec calls, and never scan deleted/context lines — a cleanup
            // that removes `// TODO`/`placeholder` must not trip the hook.
            let name = payload["name"].as_str().unwrap_or("");
            if !matches!(name, "apply_patch" | "Edit" | "Write" | "MultiEdit") {
                return;
            }
            let Some(args) = payload["arguments"].as_str() else {
                return;
            };
            // `arguments` is a JSON-encoded string. Prefer structured edit fields
            // (content / new_string); for apply_patch scan the added lines of the
            // patch it carries under `input`/`patch`. Fall back to treating the raw
            // arguments as a patch when no known field is present.
            match serde_json::from_str::<Value>(args) {
                Ok(av) => {
                    let mut matched = false;
                    if let Some(t) = av["content"].as_str() {
                        scan_text(t, findings, seen);
                        matched = true;
                    }
                    if let Some(t) = av["new_string"].as_str() {
                        scan_text(t, findings, seen);
                        matched = true;
                    }
                    if let Some(p) = av["input"].as_str().or_else(|| av["patch"].as_str()) {
                        scan_added_lines(p, findings, seen);
                        matched = true;
                    }
                    if !matched {
                        scan_added_lines(args, findings, seen);
                    }
                }
                Err(_) => scan_added_lines(args, findings, seen),
            }
        }
        _ => {}
    }
}

/// Scan only the ADDED lines of an apply_patch / unified diff — lines that begin
/// with a single `+` (not the `+++` file header). Deleted (`-`) and context
/// (` `) lines are ignored so removing flagged text is treated as a cleanup, not
/// a finding — matching the Claude path, which only ever sees added content.
fn scan_added_lines(patch: &str, findings: &mut Vec<String>, seen: &mut HashSet<String>) {
    for line in patch.lines() {
        let Some(rest) = line.strip_prefix('+') else {
            continue;
        };
        if rest.starts_with("++") {
            continue; // `+++ b/file` header
        }
        scan_text(rest, findings, seen);
    }
}

// ---------------------------------------------------------------------------
// Pattern matching
// ---------------------------------------------------------------------------

/// Scan text for hedging patterns (case-insensitive) and code markers
/// (case-sensitive). Deduplicates via `seen`. Each finding includes the
/// surrounding phrase so the user can see the trigger in context.
fn scan_text(text: &str, findings: &mut Vec<String>, seen: &mut HashSet<String>) {
    for &pattern in PATTERNS {
        if seen.contains(pattern) {
            continue;
        }
        if let Some(pos) = find_pattern(text, pattern) {
            let phrase = extract_phrase(text, pos, pattern.len());
            findings.push(format!("\"{}\" → \"{}\"", pattern, phrase));
            seen.insert(pattern.to_string());
        }
    }

    for &marker in CODE_MARKERS {
        if seen.contains(marker) {
            continue;
        }
        if let Some(pos) = text.find(marker) {
            let phrase = extract_phrase(text, pos, marker.len());
            findings.push(format!("{} comment → \"{}\"", marker, phrase));
            seen.insert(marker.to_string());
        }
    }
}

/// Find the first case-insensitive occurrence of `pattern` that is not part of
/// a known false-positive substring (see EXCEPTIONS).
fn find_pattern(text: &str, pattern: &str) -> Option<usize> {
    let mut from = 0;
    while let Some(rel) = find_case_insensitive(&text[from..], pattern) {
        let pos = from + rel;
        if !within_exception(text, pos, pattern.len()) {
            return Some(pos);
        }
        // Patterns are ASCII, so `pos` is a char boundary and `pos + 1` is too.
        from = pos + 1;
    }
    None
}

/// True if the match at `[pos, pos + len)` lies within an occurrence of any
/// EXCEPTIONS entry.
fn within_exception(text: &str, pos: usize, len: usize) -> bool {
    for &exc in EXCEPTIONS {
        let mut from = 0;
        while let Some(rel) = find_case_insensitive(&text[from..], exc) {
            let start = from + rel;
            let end = start + exc.len();
            if start <= pos && pos + len <= end {
                return true;
            }
            from = start + 1;
        }
    }
    false
}

/// Case-insensitive byte-level substring search (ASCII-folding only).
/// Returns the byte offset of the first match in `haystack`.
fn find_case_insensitive(haystack: &str, needle: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() {
        return None;
    }
    'outer: for i in 0..=(h.len() - n.len()) {
        for j in 0..n.len() {
            if !h[i + j].eq_ignore_ascii_case(&n[j]) {
                continue 'outer;
            }
        }
        return Some(i);
    }
    None
}

/// Extract the surrounding sentence containing the match at `match_start`.
/// Sentence boundaries are `.`, `!`, `?`, `\n`. A per-side cap of 120 bytes
/// keeps runaway paragraphs short. Result is whitespace-trimmed and has
/// newlines flattened to spaces.
fn extract_phrase(text: &str, match_start: usize, match_len: usize) -> String {
    const MAX_PER_SIDE: usize = 120;
    let bytes = text.as_bytes();

    let lo_bound = match_start.saturating_sub(MAX_PER_SIDE);
    let hi_bound = (match_start + match_len + MAX_PER_SIDE).min(bytes.len());

    let mut start = match_start;
    while start > lo_bound {
        if matches!(bytes[start - 1], b'.' | b'!' | b'?' | b'\n') {
            break;
        }
        start -= 1;
    }

    let mut end = match_start + match_len;
    while end < hi_bound {
        if matches!(bytes[end], b'.' | b'!' | b'?' | b'\n') {
            end += 1; // include the punctuation
            break;
        }
        end += 1;
    }

    // Snap to UTF-8 char boundaries.
    while start > 0 && !text.is_char_boundary(start) {
        start -= 1;
    }
    while end < text.len() && !text.is_char_boundary(end) {
        end += 1;
    }

    let snippet: String = text[start..end]
        .replace('\n', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");

    let prefix = if start > 0 && !matches!(bytes[start - 1], b'.' | b'!' | b'?' | b'\n') {
        "…"
    } else {
        ""
    };
    let suffix = if end < bytes.len() && !matches!(bytes[end - 1], b'.' | b'!' | b'?' | b'\n') {
        "…"
    } else {
        ""
    };

    format!("{}{}{}", prefix, snippet, suffix)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;

    #[test]
    fn windows_hook_command_uses_explicit_powershell_launcher() {
        let hooks_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../hooks-claude.json");
        let hooks: Value =
            serde_json::from_str(&fs::read_to_string(hooks_path).expect("read hooks-claude.json"))
                .expect("parse hooks-claude.json");

        let command = hooks["hooks"]["Stop"][0]["hooks"][0]["commandWindows"]
            .as_str()
            .expect("Stop commandWindows");

        assert_eq!(
            command,
            r#"powershell.exe -NoLogo -NoProfile -NonInteractive -Command "if ([Environment]::GetEnvironmentVariable('PLUGIN_ROOT')) { & (Join-Path ([Environment]::GetEnvironmentVariable('PLUGIN_ROOT')) 'hooks\bin\mediocrity-detector.exe') } else { & (Join-Path ([Environment]::GetEnvironmentVariable('CLAUDE_PLUGIN_ROOT')) 'hooks\bin\mediocrity-detector.exe') }""#
        );
    }

    // -- Antigravity CLI (agy) ----------------------------------------------
    //
    // Fixtures are real agy 1.5 captures with paths and injected context
    // sanitized. The transcript stitches two real single-turn sessions: an
    // earlier turn that writes and edits a file, then a hedging reply.

    const AGY_STOP: &str = include_str!("../tests/fixtures/antigravity-stop.json");
    const AGY_TRANSCRIPT: &str = include_str!("../tests/fixtures/antigravity-transcript.jsonl");

    fn agy_findings(lines: &[&str]) -> Vec<String> {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        for line in lines {
            scan_entry(&serde_json::from_str(line).unwrap(), &mut findings, &mut seen);
        }
        findings
    }

    #[test]
    fn antigravity_hook_runs_platform_launcher_from_plugin_root() {
        // agy reads hooks.json only from the plugin root and runs it with
        // `cmd /c` on Windows and `sh -c` elsewhere, in the plugin folder. The
        // quoted relative path is valid in both: cmd resolves `run.cmd`, sh
        // runs the `run` script, which exits quietly off Linux x86_64.
        let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let hooks: Value = serde_json::from_str(
            &fs::read_to_string(plugin_root.join("hooks.json")).expect("read hooks.json"),
        )
        .expect("parse hooks.json");

        let handler = &hooks["mediocrity-detector"]["Stop"][0];
        assert_eq!(handler["command"], r#""./hooks/run""#);
        let run = fs::read_to_string(plugin_root.join("hooks/run")).expect("read hooks/run");
        assert!(run.contains(r#"Linux-x86_64) exec "$(dirname "$0")/bin/mediocrity-detector""#));
        assert!(run.contains("*) exit 0"));
        let run_cmd = fs::read_to_string(plugin_root.join("hooks/run.cmd")).expect("read run.cmd");
        assert_eq!(run_cmd.trim_end(), r#"@"%~dp0bin\mediocrity-detector.exe""#);
    }

    #[test]
    fn antigravity_stop_payload_is_recognized() {
        let data: Value = serde_json::from_str(AGY_STOP).unwrap();
        assert_eq!(Harness::detect(&data), Harness::Antigravity);
        assert_eq!(stop_action(&data, Harness::Antigravity), StopAction::Scan);
        assert!(transcript_path(&data, Harness::Antigravity)
            .unwrap()
            .ends_with(r"\.system_generated\logs\transcript_full.jsonl"));
        assert_eq!(transcript_path(&data, Harness::ClaudeOrCodex), None);
    }

    #[test]
    fn antigravity_continuation_and_abnormal_stops_are_skipped() {
        // agy 1.5 leaves continuationActive false during a Stop-hook
        // continuation; executionNum is what advances.
        let mut data: Value = serde_json::from_str(AGY_STOP).unwrap();
        data["executionNum"] = json!(1);
        assert_eq!(
            stop_action(&data, Harness::Antigravity),
            StopAction::SkipAndAdvance
        );

        let mut data: Value = serde_json::from_str(AGY_STOP).unwrap();
        data["continuationActive"] = json!(true);
        assert_eq!(
            stop_action(&data, Harness::Antigravity),
            StopAction::SkipAndAdvance
        );

        // Explicit cancellation advances past the canceled draft.
        let mut data: Value = serde_json::from_str(AGY_STOP).unwrap();
        data["terminationReason"] = json!("USER_CANCELED");
        assert_eq!(
            stop_action(&data, Harness::Antigravity),
            StopAction::SkipAndAdvance
        );

        // Transient error and limit stops skip blocking without advancing so
        // edits made before the failure are still scanned if the turn resumes.
        for reason in ["ERROR", "MAX_TOKEN_BUDGET_EXCEEDED"] {
            let mut data: Value = serde_json::from_str(AGY_STOP).unwrap();
            data["terminationReason"] = json!(reason);
            assert_eq!(
                stop_action(&data, Harness::Antigravity),
                StopAction::SkipWithoutAdvance,
                "{reason}"
            );
        }
    }

    #[test]
    fn claude_payload_keeps_snake_case_contract() {
        let data = json!({"transcript_path": "/t.jsonl", "stop_hook_active": true});
        assert_eq!(Harness::detect(&data), Harness::ClaudeOrCodex);
        assert_eq!(
            stop_action(&data, Harness::ClaudeOrCodex),
            StopAction::SkipAndAdvance
        );
        assert_eq!(transcript_path(&data, Harness::ClaudeOrCodex), Some("/t.jsonl"));
        assert_eq!(block_response(Harness::ClaudeOrCodex, "r".into())["decision"], "block");
    }

    #[test]
    fn antigravity_blocks_with_continue_decision() {
        let response = block_response(Harness::Antigravity, "r".into());
        assert_eq!(response["decision"], "continue");
        assert_eq!(response["reason"], "r");
    }

    #[test]
    fn antigravity_turn_starts_at_last_user_input() {
        let lines: Vec<&str> = AGY_TRANSCRIPT.lines().collect();
        assert_eq!(find_turn_start(&lines), 7);
    }

    #[test]
    fn antigravity_scans_only_current_turn_reply() {
        let lines: Vec<&str> = AGY_TRANSCRIPT.lines().collect();
        let findings = agy_findings(&lines[find_turn_start(&lines)..]);
        assert!(findings.iter().any(|f| f.contains("hardcoded")), "{findings:?}");
        assert!(findings.iter().any(|f| f.contains("placeholder")), "{findings:?}");
        assert!(findings.iter().any(|f| f.contains("for now")), "{findings:?}");
        assert!(!findings.iter().any(|f| f.contains("TODO")), "{findings:?}");
    }

    #[test]
    fn antigravity_scans_written_and_replacement_content() {
        let lines: Vec<&str> = AGY_TRANSCRIPT.lines().collect();
        let findings = agy_findings(&lines[..7]);
        // write_file Content.
        assert!(findings.iter().any(|f| f.contains("TODO")), "{findings:?}");
        assert!(findings.iter().any(|f| f.contains("revisit later")), "{findings:?}");
        // edit_file Replacement.
        assert!(findings.iter().any(|f| f.contains("workaround")), "{findings:?}");
    }

    #[test]
    fn antigravity_ignores_user_input_thinking_and_edit_targets() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        for entry in [
            json!({"type": "USER_INPUT", "content": "<USER_REQUEST>\nuse a placeholder for now\n</USER_REQUEST>"}),
            json!({"type": "PLANNER_RESPONSE", "thinking": "a temporary workaround", "content": "Done."}),
            json!({"type": "PLANNER_RESPONSE", "tool_calls": [
                {"name": "edit_file", "args": {"Target": "// TODO: remove", "Replacement": "let port = config.port();"}},
                {"name": "run_command", "args": {"CommandLine": "rm placeholder.txt"}}
            ]}),
        ] {
            scan_entry(&entry, &mut findings, &mut seen);
        }
        assert!(findings.is_empty(), "{findings:?}");
    }

    // -- Codex rollout transcript format ------------------------------------

    #[test]
    fn scans_codex_assistant_message() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        let entry = json!({
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "I hardcoded it as a placeholder for now."}]
            }
        });
        scan_entry(&entry, &mut findings, &mut seen);
        assert!(findings.iter().any(|f| f.contains("hardcoded")));
        assert!(findings.iter().any(|f| f.contains("placeholder")));
        assert!(findings.iter().any(|f| f.contains("for now")));
    }

    #[test]
    fn scans_codex_apply_patch_arguments() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        let entry = json!({
            "type": "response_item",
            "payload": {
                "type": "function_call",
                "name": "apply_patch",
                "arguments": "{\"input\":\"*** Begin Patch\\n+ // TODO: revisit later\\n*** End Patch\"}"
            }
        });
        scan_entry(&entry, &mut findings, &mut seen);
        assert!(findings.iter().any(|f| f.contains("TODO")));
        assert!(findings.iter().any(|f| f.contains("revisit later")));
    }

    #[test]
    fn codex_apply_patch_ignores_deleted_lines() {
        // A cleanup that DELETES flagged text must not trip the hook; only added
        // lines count. Here the added line is clean, the removed line has markers.
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        let entry = json!({
            "type": "response_item",
            "payload": {
                "type": "function_call",
                "name": "apply_patch",
                "arguments": "{\"input\":\"*** Begin Patch\\n- // TODO: remove this placeholder for now\\n+ let value = config.resolve();\\n*** End Patch\"}"
            }
        });
        scan_entry(&entry, &mut findings, &mut seen);
        assert!(findings.is_empty(), "deleted-line markers must not trip: {findings:?}");
    }

    #[test]
    fn ignores_codex_shell_function_call() {
        // Mirror Claude: shell commands are not scanned, only file-content edits.
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        let entry = json!({
            "type": "response_item",
            "payload": {
                "type": "function_call",
                "name": "shell",
                "arguments": "{\"command\":\"rm placeholder_tmp && echo hardcoded\"}"
            }
        });
        scan_entry(&entry, &mut findings, &mut seen);
        assert!(findings.is_empty(), "shell command text must not trigger: {findings:?}");
    }

    #[test]
    fn ignores_codex_user_message() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        let entry = json!({
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": "just use a placeholder for now"}]
            }
        });
        scan_entry(&entry, &mut findings, &mut seen);
        assert!(findings.is_empty(), "user text must not trigger: {findings:?}");
    }

    #[test]
    fn find_turn_start_codex_task_started() {
        let lines = vec![
            r#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"old"}]}}"#,
            r#"{"type":"event_msg","payload":{"type":"task_started"}}"#,
            r#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"new"}]}}"#,
        ];
        assert_eq!(find_turn_start(&lines), 1);
    }

    #[test]
    fn detects_for_now() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        scan_text("I used a simple implementation for now.", &mut findings, &mut seen);
        assert!(findings.iter().any(|f| f.contains("for now")));
    }

    #[test]
    fn detects_multiple_patterns() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        scan_text(
            "This is good enough for now. I'll revisit later.",
            &mut findings,
            &mut seen,
        );
        assert!(findings.iter().any(|f| f.contains("good enough")));
        assert!(findings.iter().any(|f| f.contains("for now")));
        assert!(findings.iter().any(|f| f.contains("revisit later")));
    }

    #[test]
    fn detects_todo_case_sensitive() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        scan_text("// TODO: handle edge case", &mut findings, &mut seen);
        assert!(findings.iter().any(|f| f.contains("TODO")));
    }

    #[test]
    fn ignores_todo_lowercase() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        scan_text("I updated the todo list component", &mut findings, &mut seen);
        assert!(findings.iter().all(|f| !f.contains("TODO")));
    }

    #[test]
    fn deduplicates() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        scan_text("for now this is fine", &mut findings, &mut seen);
        scan_text("I did this for now", &mut findings, &mut seen);
        let count = findings.iter().filter(|f| f.contains("for now")).count();
        assert_eq!(count, 1);
    }

    #[test]
    fn clean_text_no_findings() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        scan_text(
            "I implemented the feature with full error handling and comprehensive tests.",
            &mut findings,
            &mut seen,
        );
        assert!(findings.is_empty());
    }

    #[test]
    fn case_insensitive_match() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        scan_text("This is a Basic Implementation.", &mut findings, &mut seen);
        assert!(findings.iter().any(|f| f.contains("basic implementation")));
    }

    #[test]
    fn detects_temporary() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        scan_text(
            "I added a temporary workaround for the race condition.",
            &mut findings,
            &mut seen,
        );
        assert!(findings.iter().any(|f| f.contains("temporary")));
    }

    #[test]
    fn ignores_temporary_directory() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        scan_text(
            "with tempfile.TemporaryDirectory() as tmp:",
            &mut findings,
            &mut seen,
        );
        assert!(findings.is_empty(), "got: {:?}", findings);
    }

    #[test]
    fn detects_temporary_after_exception() {
        // A real "temporary" hedge later in the text must still fire even when a
        // TemporaryDirectory occurrence precedes it.
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        scan_text(
            "I used a TemporaryDirectory. This is a temporary hack.",
            &mut findings,
            &mut seen,
        );
        assert!(findings.iter().any(|f| f.starts_with("\"temporary\"")), "got: {:?}", findings);
    }

    #[test]
    fn detects_placeholder() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        scan_text(
            "I added a placeholder for the authentication logic.",
            &mut findings,
            &mut seen,
        );
        assert!(findings.iter().any(|f| f.contains("placeholder")));
    }

    #[test]
    fn detects_workaround() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        scan_text(
            "I used a workaround to avoid the API limitation.",
            &mut findings,
            &mut seen,
        );
        assert!(findings.iter().any(|f| f.contains("workaround")));
    }

    #[test]
    fn detects_fixme_in_code() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        scan_text(
            "function init() {\n  // FIXME: needs proper error handling\n}",
            &mut findings,
            &mut seen,
        );
        assert!(findings.iter().any(|f| f.contains("FIXME")));
    }

    // -- Phrase extraction ----------------------------------------------------

    #[test]
    fn finding_includes_surrounding_phrase() {
        let mut findings = Vec::new();
        let mut seen = HashSet::new();
        scan_text(
            "I added a temporary workaround for the race condition.",
            &mut findings,
            &mut seen,
        );
        // The "temporary" finding should include the full sentence as context.
        let temp = findings
            .iter()
            .find(|f| f.starts_with("\"temporary\""))
            .expect("temporary finding present");
        assert!(
            temp.contains("temporary workaround for the race condition"),
            "expected surrounding phrase, got: {}",
            temp
        );
    }

    #[test]
    fn phrase_uses_sentence_boundary() {
        let phrase = extract_phrase(
            "Here is some context. I added a temporary fix. Then I moved on.",
            "Here is some context. I added a ".len(),
            "temporary".len(),
        );
        assert_eq!(phrase, "I added a temporary fix.");
    }

    #[test]
    fn phrase_handles_newline_boundary() {
        let text = "Line one\nThis is a temporary thing\nLine three";
        let pos = text.find("temporary").unwrap();
        let phrase = extract_phrase(text, pos, "temporary".len());
        assert_eq!(phrase, "This is a temporary thing");
    }

    #[test]
    fn phrase_caps_long_runs() {
        // No sentence punctuation — should cap and emit ellipsis markers.
        let prefix = "a ".repeat(200);
        let suffix = " b".repeat(200);
        let text = format!("{}temporary{}", prefix, suffix);
        let pos = prefix.len();
        let phrase = extract_phrase(&text, pos, "temporary".len());
        assert!(phrase.contains("temporary"));
        assert!(phrase.starts_with('…'), "expected leading ellipsis, got: {}", phrase);
        assert!(phrase.ends_with('…'), "expected trailing ellipsis, got: {}", phrase);
        assert!(phrase.len() < text.len(), "expected truncation");
    }

    #[test]
    fn phrase_handles_utf8() {
        // Multi-byte chars on both sides; should not panic.
        let text = "Résumé note — added a temporary fix — café.";
        let pos = text.find("temporary").unwrap();
        let phrase = extract_phrase(text, pos, "temporary".len());
        assert!(phrase.contains("temporary"));
    }

    // -- Transcript parsing ---------------------------------------------------

    #[test]
    fn finds_turn_start_skips_tool_results() {
        let lines = vec![
            r#"{"type":"user","message":{"role":"user","content":"Fix the bug"}}"#,
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"On it."}]}}"#,
            r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"123"}]}}"#,
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done."}]}}"#,
        ];
        assert_eq!(find_turn_start(&lines), 0);
    }

    #[test]
    fn finds_latest_user_message() {
        let lines = vec![
            r#"{"type":"user","message":{"role":"user","content":"First task"}}"#,
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done."}]}}"#,
            r#"{"type":"user","message":{"role":"user","content":"Second task"}}"#,
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Working."}]}}"#,
        ];
        assert_eq!(find_turn_start(&lines), 2);
    }

    #[test]
    fn finds_claude_attachment_user_message_and_skips_synthetic_entries() {
        let lines = vec![
            r#"{"type":"user","message":{"role":"user","content":"First task"}}"#,
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Used a placeholder."}]}}"#,
            r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"See screenshot"},{"type":"image","source":{"type":"base64"}}]}}"#,
            r#"{"type":"user","isMeta":true,"message":{"role":"user","content":[{"type":"text","text":"Base directory for this skill: ..."}]}}"#,
            r#"{"type":"user","isCompactSummary":true,"message":{"role":"user","content":[{"type":"text","text":"Summary..."}]}}"#,
            r#"{"type":"user","isVisibleInTranscriptOnly":true,"message":{"role":"user","content":[{"type":"text","text":"Note..."}]}}"#,
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done."}]}}"#,
        ];
        assert_eq!(find_turn_start(&lines), 2);
    }

    #[test]
    fn offset_path_is_fixed_length_and_bound_to_session_and_transcript() {
        let long_id = "x".repeat(400);
        let p1 = offset_path(&long_id, "/tmp/a.jsonl");
        let p2 = offset_path(&long_id, "/tmp/b.jsonl");
        let p3 = offset_path("../evil/path\\x", "/tmp/a.jsonl");
        assert_ne!(p1, p2);
        assert_ne!(p1, p3);
        let name = p1.file_name().unwrap().to_str().unwrap();
        assert!(name.starts_with("mediocrity-detector-"));
        assert!(name.ends_with(".offset"));
        assert_eq!(name.len(), "mediocrity-detector-".len() + 32 + ".offset".len());
    }

    #[test]
    fn complete_prefix_len_handles_partial_flushes_and_final_json_lines() {
        let two_lines = b"{\"a\":1}\n{\"b\":2}\n";
        assert_eq!(complete_prefix_len(two_lines), two_lines.len());

        let no_trailing_nl = b"{\"a\":1}\n{\"b\":2}";
        assert_eq!(complete_prefix_len(no_trailing_nl), no_trailing_nl.len());

        let partial_second = b"{\"a\":1}\n{\"b\":";
        assert_eq!(complete_prefix_len(partial_second), 8);

        let partial_first = b"{\"a\":";
        assert_eq!(complete_prefix_len(partial_first), 0);
    }
}
