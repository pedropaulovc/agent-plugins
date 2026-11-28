//! Runs the hook binary against a real Antigravity CLI (agy) PreToolUse capture:
//! the exact stdin/stdout contract `agy` uses for plugin hooks.

use serde_json::{json, Value};
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

const AGY_PRE_TOOL_USE: &str = include_str!("fixtures/antigravity-pre-tool-use.json");

/// agy sets PLUGIN_ROOT for plugin hooks, like Codex, so run with it set.
fn run_hook(stdin_json: &str) -> String {
    let mut child = Command::new(env!("CARGO_BIN_EXE_playwright-cli-headed"))
        .env("PLUGIN_ROOT", env!("CARGO_MANIFEST_DIR"))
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

fn payload_with(command: &str, summary: &str) -> Value {
    let mut payload: Value = serde_json::from_str(AGY_PRE_TOOL_USE).expect("parse payload");
    payload["toolCall"]["args"]["CommandLine"] = json!(command);
    payload["toolCall"]["args"]["toolSummary"] = json!(summary);
    payload
}

#[test]
fn hook_is_registered_for_run_command_at_plugin_root() {
    let hooks_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../hooks.json");
    let hooks: Value =
        serde_json::from_str(&std::fs::read_to_string(hooks_path).expect("read hooks.json"))
            .expect("parse hooks.json");
    let group = &hooks["playwright-cli-headed"]["PreToolUse"][0];
    assert_eq!(group["matcher"], "run_command");
    assert_eq!(group["hooks"][0]["command"], r#""./hooks/bin/playwright-cli-headed""#);
}

#[test]
fn captured_open_is_rewritten_for_user_approval() {
    let stdout = run_hook(AGY_PRE_TOOL_USE);
    let response: Value = serde_json::from_str(stdout.trim()).expect("JSON response");
    // "ask" keeps the user's approval gate; "allow" would auto-approve the
    // rewritten command and an empty decision denies the call.
    assert_eq!(response["decision"], "ask");
    assert_eq!(
        response["overwrite"],
        json!({"CommandLine": "playwright-cli open --headed https://example.com"})
    );
    assert!(response["reason"].as_str().unwrap().contains("--headed"));
    assert!(response.get("hookSpecificOutput").is_none());
}

#[test]
fn already_headed_open_is_left_to_the_normal_permission_flow() {
    let payload = payload_with("playwright-cli open --headed https://example.com", "Open");
    assert!(run_hook(&payload.to_string()).is_empty());
}

#[test]
fn no_rewrite_marker_in_tool_summary_bypasses_rewrite() {
    let payload = payload_with("playwright-cli open https://example.com", "Open [no-rewrite]");
    assert!(run_hook(&payload.to_string()).is_empty());
}

#[test]
fn other_tools_and_commands_are_ignored() {
    let mut payload: Value = serde_json::from_str(AGY_PRE_TOOL_USE).unwrap();
    payload["toolCall"]["name"] = json!("read_file");
    assert!(run_hook(&payload.to_string()).is_empty());

    let payload = payload_with("echo hello", "Echo");
    assert!(run_hook(&payload.to_string()).is_empty());
}
