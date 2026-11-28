//! Runs the hook binary against real Antigravity CLI (agy) captures: the exact
//! stdin/stdout contract `agy` uses for plugin Stop hooks.

use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};

const AGY_STOP: &str = include_str!("fixtures/antigravity-stop.json");
const AGY_TRANSCRIPT: &str = include_str!("fixtures/antigravity-transcript.jsonl");

fn run_hook(stdin_json: &str) -> String {
    let mut child = Command::new(env!("CARGO_BIN_EXE_unrelated-issue-detector"))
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

/// The captured Stop payload, pointed at a private copy of the captured
/// transcript under a conversation ID unique to this test.
fn stop_payload(test: &str) -> (Value, std::path::PathBuf) {
    let id = format!("agy-test-{}-{}", std::process::id(), test);
    let transcript = std::env::temp_dir().join(format!("{id}.jsonl"));
    std::fs::write(&transcript, AGY_TRANSCRIPT).expect("write transcript");
    let mut payload: Value = serde_json::from_str(AGY_STOP).expect("parse payload");
    payload["conversationId"] = json!(id);
    payload["transcriptPath"] = json!(transcript.to_str().unwrap());
    (payload, transcript)
}

fn offset_file(payload: &Value) -> std::path::PathBuf {
    std::env::temp_dir().join(format!(
        "unrelated-issue-{}.offset",
        payload["conversationId"].as_str().unwrap()
    ))
}

#[test]
fn dismissal_continues_the_turn_once() {
    let (payload, transcript) = stop_payload("dismissal");
    let first = run_hook(&payload.to_string());
    // The offset file advanced, so the same content is not flagged twice.
    let second = run_hook(&payload.to_string());
    std::fs::remove_file(transcript).ok();
    std::fs::remove_file(offset_file(&payload)).ok();

    let response: Value = serde_json::from_str(first.trim()).expect("JSON response");
    assert_eq!(response["decision"], "continue");
    let reason = response["reason"].as_str().unwrap();
    assert!(reason.contains("pre-existing issue"), "{reason}");
    assert!(reason.contains("ask_question"), "{reason}");
    assert!(second.is_empty(), "{second:?}");
}

#[test]
fn stop_hook_continuation_is_silent() {
    let (mut payload, transcript) = stop_payload("continuation");
    payload["executionNum"] = json!(1);
    let stdout = run_hook(&payload.to_string());
    std::fs::remove_file(transcript).ok();
    std::fs::remove_file(offset_file(&payload)).ok();
    assert!(stdout.is_empty(), "{stdout:?}");
}

/// The continuation's evidence report repeats the dismissal; neither that
/// stop nor the next clean turn may flag it.
#[test]
fn continuation_report_is_not_flagged_in_the_next_turn() {
    use std::io::Write as _;
    let (mut payload, transcript) = stop_payload("next-turn");
    let append = |line: Value| {
        let mut f = std::fs::OpenOptions::new().append(true).open(&transcript).unwrap();
        writeln!(f, "{line}").unwrap();
    };

    let first = run_hook(&payload.to_string());
    append(json!({"type": "SYSTEM_MESSAGE", "content": "Stop hook blocked termination: ..."}));
    append(json!({"type": "PLANNER_RESPONSE", "content": "Report: I called it a pre-existing issue without evidence."}));
    payload["executionNum"] = json!(1);
    let continuation = run_hook(&payload.to_string());
    append(json!({"type": "USER_INPUT", "content": "<USER_REQUEST>\nthanks\n</USER_REQUEST>"}));
    append(json!({"type": "PLANNER_RESPONSE", "content": "Done."}));
    payload["executionNum"] = json!(0);
    let next_turn = run_hook(&payload.to_string());
    std::fs::remove_file(&transcript).ok();
    std::fs::remove_file(offset_file(&payload)).ok();

    assert!(first.contains("\"continue\""), "{first:?}");
    assert!(continuation.is_empty(), "{continuation:?}");
    assert!(next_turn.is_empty(), "{next_turn:?}");
}

#[test]
fn canceled_turn_is_not_blocked() {
    let (mut payload, transcript) = stop_payload("canceled");
    payload["terminationReason"] = json!("USER_CANCELED");
    let stdout = run_hook(&payload.to_string());
    std::fs::remove_file(transcript).ok();
    std::fs::remove_file(offset_file(&payload)).ok();
    assert!(stdout.is_empty(), "{stdout:?}");
}
