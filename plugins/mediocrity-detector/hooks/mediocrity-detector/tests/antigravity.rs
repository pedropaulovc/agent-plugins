//! Runs the hook binary against real Antigravity CLI (agy) captures: the exact
//! stdin/stdout contract `agy` uses for plugin Stop hooks.

use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};

const AGY_STOP: &str = include_str!("fixtures/antigravity-stop.json");
const AGY_TRANSCRIPT: &str = include_str!("fixtures/antigravity-transcript.jsonl");

fn run_hook(stdin_json: &str) -> String {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mediocrity-detector"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn hook binary");
    child
        .stdin
        .take()
        .expect("stdin")
        .write_all(stdin_json.as_bytes())
        .expect("write stdin");
    let out = child.wait_with_output().expect("wait");
    assert!(out.status.success());
    String::from_utf8(out.stdout).expect("utf8 stdout")
}

fn offset_file(id: &str) -> std::path::PathBuf {
    std::env::temp_dir().join(format!("mediocrity-detector-{id}.offset"))
}

struct TempCleanup(Vec<std::path::PathBuf>);

impl Drop for TempCleanup {
    fn drop(&mut self) {
        for path in &self.0 {
            std::fs::remove_file(path).ok();
        }
    }
}

/// The captured Stop payload, pointed at a private copy of the captured
/// transcript under a conversation ID unique to this test.
fn stop_payload(test: &str) -> (Value, std::path::PathBuf, TempCleanup) {
    let id = format!("agy-test-{}-{}", std::process::id(), test);
    let transcript = std::env::temp_dir().join(format!("{id}.jsonl"));
    let offset = offset_file(&id);
    std::fs::remove_file(&offset).ok();
    std::fs::write(&transcript, AGY_TRANSCRIPT).expect("write transcript");
    let mut payload: Value = serde_json::from_str(AGY_STOP).expect("parse payload");
    payload["conversationId"] = json!(id);
    payload["transcriptPath"] = json!(transcript.to_str().unwrap());
    let cleanup = TempCleanup(vec![transcript.clone(), offset]);
    (payload, transcript, cleanup)
}

fn append_line(path: &std::path::Path, entry: Value) {
    let mut f = std::fs::OpenOptions::new().append(true).open(path).unwrap();
    writeln!(f, "{entry}").unwrap();
}

#[test]
fn hedging_reply_continues_the_turn_with_a_report_request() {
    let (payload, _transcript, _cleanup) = stop_payload("hedge");
    let stdout = run_hook(&payload.to_string());
    // The offset file advanced, so re-running without new transcript bytes is silent.
    let second = run_hook(&payload.to_string());

    let response: Value = serde_json::from_str(stdout.trim()).expect("JSON response");
    assert_eq!(response["decision"], "continue");
    let reason = response["reason"].as_str().unwrap();
    assert!(reason.contains("placeholder"), "{reason}");
    assert!(reason.contains("for now"), "{reason}");
    // The earlier turn's TODO is out of scope for this stop (the fixed guidance
    // text mentions TODO, so match the quoted finding).
    assert!(!reason.contains("TODO comment"), "{reason}");
    assert!(second.is_empty(), "{second:?}");
}

#[test]
fn stop_hook_continuation_is_silent() {
    let (mut payload, _transcript, _cleanup) = stop_payload("continuation");
    payload["executionNum"] = json!(1);
    let stdout = run_hook(&payload.to_string());
    assert!(stdout.is_empty(), "{stdout:?}");
}

/// Regression: async wakeups (background task completion, subagent message,
/// PR monitor event) arrive as SYSTEM_MESSAGE without a new USER_INPUT and
/// reset executionNum to 0. Earlier turns and the continuation report must not
/// be re-flagged on those wakeups, while a genuinely new hedge in a later
/// wakeup must still be caught.
#[test]
fn async_wakeup_does_not_reflag_previous_turns_or_continuation_report() {
    let (mut payload, transcript, _cleanup) = stop_payload("async-wakeup");

    // Turn 1: triggers on "hardcoded", "placeholder", "for now".
    let first = run_hook(&payload.to_string());
    assert!(first.contains("\"continue\""), "{first:?}");

    // Continuation reply mentions "workaround" to explain why the earlier match
    // was benign; Stop fires with executionNum=1 and must advance the offset.
    append_line(
        &transcript,
        json!({"type": "SYSTEM_MESSAGE", "source": "SYSTEM", "content": "Stop hook blocked termination: ..."}),
    );
    append_line(
        &transcript,
        json!({"type": "PLANNER_RESPONSE", "source": "MODEL", "content": "Those matches are benign, not a shortcut or workaround."}),
    );
    payload["executionNum"] = json!(1);
    let continuation = run_hook(&payload.to_string());
    assert!(continuation.is_empty(), "{continuation:?}");

    // Async wakeup (no USER_INPUT): clean reply with executionNum=0 must be silent.
    append_line(
        &transcript,
        json!({"type": "SYSTEM_MESSAGE", "source": "SYSTEM", "content": "[Message] checks: test -> pass"}),
    );
    append_line(
        &transcript,
        json!({"type": "PLANNER_RESPONSE", "source": "MODEL", "content": "CI passed. Waiting for review."}),
    );
    payload["executionNum"] = json!(0);
    let wakeup_clean = run_hook(&payload.to_string());
    assert!(wakeup_clean.is_empty(), "must not re-flag previous turns: {wakeup_clean:?}");

    // Mid-turn SYSTEM_MESSAGE between a write_file edit and the final reply:
    // the new TODO written before the mid-turn message must still be caught,
    // without re-flagging earlier turns' "placeholder" or "workaround".
    append_line(
        &transcript,
        json!({"type": "SYSTEM_MESSAGE", "source": "SYSTEM", "content": "[Message] review: changes requested"}),
    );
    append_line(
        &transcript,
        json!({"type": "PLANNER_RESPONSE", "source": "MODEL", "tool_calls": [
            {"name": "write_file", "args": {"Content": "// TODO: handle timeout\n", "Path": "a.rs"}}
        ]}),
    );
    append_line(
        &transcript,
        json!({"type": "SYSTEM_MESSAGE", "source": "SYSTEM", "content": "[Message] task-1 finished"}),
    );
    append_line(
        &transcript,
        json!({"type": "PLANNER_RESPONSE", "source": "MODEL", "content": "Pushed the update."}),
    );
    let wakeup_new_hedge = run_hook(&payload.to_string());
    let response: Value = serde_json::from_str(wakeup_new_hedge.trim()).expect("JSON response");
    assert_eq!(response["decision"], "continue");
    let reason = response["reason"].as_str().unwrap();
    assert!(reason.contains("TODO comment"), "{reason}");
    assert!(!reason.contains("\"placeholder\""), "{reason}");
    assert!(!reason.contains("\"workaround\""), "{reason}");
}

#[test]
fn canceled_turn_advances_offset_past_canceled_content() {
    let (mut payload, transcript, _cleanup) = stop_payload("canceled");
    payload["terminationReason"] = json!("USER_CANCELED");
    let canceled = run_hook(&payload.to_string());
    assert!(canceled.is_empty(), "{canceled:?}");

    append_line(
        &transcript,
        json!({"type": "SYSTEM_MESSAGE", "source": "SYSTEM", "content": "[Message] resumed"}),
    );
    append_line(
        &transcript,
        json!({"type": "PLANNER_RESPONSE", "source": "MODEL", "content": "All set."}),
    );
    payload["terminationReason"] = json!("NO_TOOL_CALL");
    let next = run_hook(&payload.to_string());
    assert!(next.is_empty(), "{next:?}");
}

#[test]
fn truncated_transcript_falls_back_to_latest_turn() {
    let (payload, transcript, _cleanup) = stop_payload("truncated");
    let first = run_hook(&payload.to_string());
    assert!(first.contains("\"continue\""), "{first:?}");

    // Rewrite transcript smaller than the saved offset with a clean latest turn.
    let small = format!(
        "{}\n{}\n{}\n{}\n",
        json!({"type": "USER_INPUT", "content": "turn 1"}),
        json!({"type": "PLANNER_RESPONSE", "content": "Using a placeholder."}),
        json!({"type": "USER_INPUT", "content": "turn 2"}),
        json!({"type": "PLANNER_RESPONSE", "content": "Clean reply."}),
    );
    std::fs::write(&transcript, small).unwrap();
    let after_truncate = run_hook(&payload.to_string());
    assert!(after_truncate.is_empty(), "{after_truncate:?}");
}

#[test]
fn claude_session_offset_and_no_session_fallback() {
    let id = format!("claude-test-{}", std::process::id());
    let transcript = std::env::temp_dir().join(format!("{id}.jsonl"));
    let offset = offset_file(&id);
    std::fs::remove_file(&offset).ok();
    let _cleanup = TempCleanup(vec![transcript.clone(), offset.clone()]);

    let turn1 = format!(
        "{}\n{}\n",
        json!({"type": "user", "message": {"role": "user", "content": "Implement it"}}),
        json!({"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "Used a placeholder for now."}]}}),
    );
    std::fs::write(&transcript, turn1).unwrap();

    // Turn 1 with session_id blocks.
    let first = run_hook(
        &json!({"session_id": id, "transcript_path": transcript, "stop_hook_active": false})
            .to_string(),
    );
    assert!(first.contains("\"block\""), "{first:?}");

    // Continuation stop advances offset past the explanation.
    append_line(
        &transcript,
        json!({"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "Explanation: temporary workaround."}]}}),
    );
    let cont = run_hook(
        &json!({"session_id": id, "transcript_path": transcript, "stop_hook_active": true})
            .to_string(),
    );
    assert!(cont.is_empty(), "{cont:?}");

    // Next stop with clean reply (even without a plain-string user message) is silent.
    append_line(
        &transcript,
        json!({"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "Finished cleanly."}]}}),
    );
    let next = run_hook(
        &json!({"session_id": id, "transcript_path": transcript, "stop_hook_active": false})
            .to_string(),
    );
    assert!(next.is_empty(), "{next:?}");

    // Without session_id (e.g. OpenCode), falls back to find_turn_start without touching an offset file.
    let no_sid_transcript = std::env::temp_dir().join(format!("{id}-nosid.jsonl"));
    let _cleanup2 = TempCleanup(vec![no_sid_transcript.clone()]);
    let two_turns = format!(
        "{}\n{}\n{}\n{}\n",
        json!({"type": "user", "message": {"role": "user", "content": "turn 1"}}),
        json!({"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "Using a placeholder."}]}}),
        json!({"type": "user", "message": {"role": "user", "content": "turn 2"}}),
        json!({"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "All clean."}]}}),
    );
    std::fs::write(&no_sid_transcript, two_turns).unwrap();
    let no_sid = run_hook(
        &json!({"transcript_path": no_sid_transcript, "stop_hook_active": false}).to_string(),
    );
    assert!(no_sid.is_empty(), "{no_sid:?}");
}
