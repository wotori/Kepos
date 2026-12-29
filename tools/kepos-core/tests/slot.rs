//! Slot acquisition is an explicit capability of a configured v2 process.
//! The Node host separately tests fd 3 inheritance across processes.

use std::io::Write;
use std::process::{Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_kepos-core");

#[test]
fn unconfigured_daemon_rejects_slot_requests_and_keeps_regular_channels() {
    let mut child = Command::new(BIN)
        .arg("serve")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let input = br#"{"v":2,"seq":1,"channel":1,"op":"open","event":{"type":"ping"}}
{"v":2,"seq":2,"channel":2,"op":"open","event":{"type":"acquire_slot"}}
{"v":2,"seq":3,"channel":2,"op":"close"}
{"v":2,"seq":4,"channel":1,"op":"call","event":{"type":"ping"}}
{"v":2,"seq":5,"channel":1,"op":"call","event":{"type":"acquire_slot"}}
"#;
    child.stdin.take().unwrap().write_all(input).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success() && output.stderr.is_empty());
    assert_eq!(
        output.stdout,
        br#"{"v":2,"seq":1,"channel":1,"op":"result","event":{"type":"pong"}}
{"v":2,"seq":2,"channel":2,"op":"rejected"}
{"v":2,"seq":3,"channel":2,"op":"rejected"}
{"v":2,"seq":4,"channel":1,"op":"result","event":{"type":"pong"}}
{"v":2,"seq":5,"channel":1,"op":"rejected"}
"#
    );
}

#[test]
fn model_slot_is_not_a_path_argument_or_a_v1_event() {
    let request = br#"{"type":"acquire_slot"}"#;
    assert!(serde_json::from_slice::<kepos_core::protocol::Request>(request).is_err());
    for args in [
        &["stdio", "--model-slot"][..],
        &["--model-slot"],
        &["serve", "--model-slot", "private-directory"],
        &["serve", "--model-slot", "--model-slot"],
    ] {
        let output = Command::new(BIN).args(args).output().unwrap();
        assert!(!output.status.success() && output.stdout.is_empty());
        assert!(!String::from_utf8_lossy(&output.stderr).contains("private-directory"));
    }
}
