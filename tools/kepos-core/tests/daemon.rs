//! Exercise the actual pipe boundary with synthetic, deliberately unrelated tasks.
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Output, Stdio};

const PING: &str = r#"{"type":"ping"}"#;
const FIRST: &str = r#"{"v":2,"seq":1,"channel":1,"op":"open","event":{"type":"ping"}}"#;
const PONG: &str = r#"{"v":2,"seq":1,"channel":1,"op":"result","event":{"type":"pong"}}"#;
const DIAGNOSTIC: &[u8] = b"Kepos Core: invalid or interrupted stream\n";

fn child(mode: &str) -> std::process::Child {
    Command::new(env!("CARGO_BIN_EXE_kepos-core"))
        .arg(mode)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap()
}

fn run(mode: &str, input: &[u8]) -> Output {
    let mut process = child(mode);
    process.stdin.take().unwrap().write_all(input).unwrap();
    process.wait_with_output().unwrap()
}

// An empty event string omits the field. Raw JSON also lets us test duplicate
// keys that would be silently collapsed by building the input as a map.
fn transcript(steps: &[(u32, &str, &str, &str)]) -> Vec<Value> {
    let mut input = String::new();
    for (i, (channel, op, event, _)) in steps.iter().enumerate() {
        let seq = i + 1;
        input.push_str(&format!(
            r#"{{"v":2,"seq":{seq},"channel":{channel},"op":"{op}""#
        ));
        if !event.is_empty() {
            input.push_str(r#","event":"#);
            input.push_str(event);
        }
        input.push_str("}\n");
    }
    let output = run("serve", input.as_bytes());
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
    let lines = String::from_utf8(output.stdout).unwrap();
    assert_eq!(lines.lines().count(), steps.len());
    lines
        .lines()
        .zip(steps)
        .enumerate()
        .map(|(i, (line, (channel, _, _, op)))| {
            let mut reply: Value = serde_json::from_str(line).unwrap();
            let event = if *op == "result" {
                let event = reply.as_object_mut().unwrap().remove("event").unwrap();
                assert!(event["type"].is_string());
                event
            } else {
                Value::Null
            };
            assert_eq!(reply, json!({"v":2,"seq":i+1,"channel":channel,"op":op}));
            event
        })
        .collect()
}

#[test]
fn responses_flush_while_stdin_is_open_and_eof_drops_live_channels() {
    let mut process = child("serve");
    let mut input = process.stdin.take().unwrap();
    let mut output = BufReader::new(process.stdout.take().unwrap());
    writeln!(input, "{FIRST}").unwrap();
    let mut line = String::new();
    output.read_line(&mut line).unwrap();
    assert_eq!(line, format!("{PONG}\n"));
    drop(input);
    assert_eq!(output.read_line(&mut line).unwrap(), 0);
    let status = process.wait_with_output().unwrap();
    assert!(status.status.success() && status.stderr.is_empty());
    transcript(&[(1, "call", PING, "rejected")]);
}

#[test]
fn conditional_work_shares_admission_and_cannot_infer_before_the_probe_or_after_receipt() {
    let task = json!({"operation":"edit","decision":"edit","strategy":"repair","max_repairs":1,
                      "run":true,"traceback":false,"retry":false,"target":"matched"});
    let start = json!({"type":"begin_work","task":task,"condition":"on_failure"}).to_string();
    let plan = json!({"type":"plan","task":task}).to_string();
    let admit = |calls: u8| {
        json!({"type":"admit","probe":{"calls":calls,"output":0,
          "max_calls":3,"max_output":32,"requested":16,"power_limit":32}})
        .to_string()
    };
    let bound =
        r#"{"type":"observed_step","seq":1,"observation":{"kind":"bound","runnable":true}}"#;
    let failed =
        r#"{"type":"observed_step","seq":2,"observation":{"kind":"checked","result":"failed"}}"#;
    let validated =
        r#"{"type":"observed_step","seq":3,"observation":{"kind":"validated","valid":true}}"#;
    let passed =
        r#"{"type":"observed_step","seq":4,"observation":{"kind":"checked","result":"passed"}}"#;
    let events = transcript(&[
        (1, "open", &admit(0), "result"),
        (1, "call", &start, "result"),
        (1, "call", bound, "result"),
        (1, "call", failed, "result"),
        (1, "call", &admit(1), "result"),
        (1, "call", validated, "result"),
        (1, "call", passed, "result"),
        (1, "call", &admit(2), "rejected"),
    ]);
    assert_eq!(events[2]["step"], "probe");
    assert_eq!(events[3]["step"], "draft");
    assert_eq!(events[4]["limit"], 16);
    assert_eq!(events[5]["step"], "verify");
    assert_eq!(
        events[6],
        json!({"type":"receipt","seq":5,"operation":"edit","check":"passed",
                              "publish":true,"outcome":"completed"})
    );
    for denied in [
        &admit(1)[..],
        validated,
        &plan,
        r#"{"type":"begin_set","count":2,"max_repairs":1}"#,
    ] {
        transcript(&[
            (1, "open", &admit(0), "result"),
            (1, "call", &start, "result"),
            (1, "call", bound, "result"),
            (1, "call", denied, "rejected"),
            (1, "call", failed, "rejected"),
        ]);
    }
    transcript(&[
        (1, "open", &admit(0), "result"),
        (1, "call", &start, "result"),
        (1, "call", bound, "result"),
        (1, "call", failed, "result"),
        (1, "call", &admit(0), "rejected"),
    ]);
    transcript(&[
        (1, "open", &plan, "result"),
        (1, "call", &start, "rejected"),
    ]);
}

#[test]
fn interleaved_roles_keep_independent_state_and_role_changes_reject_locally() {
    let generate = r#"{"type":"generate","purpose":"create","strategy":"once","max_repairs":0}"#;
    let submit = r#"{"type":"submit","raw":"{\"source\":\"sample\"}","truncated":false}"#;
    let events = transcript(&[
        (
            1,
            "open",
            r#"{"type":"begin_set","count":2,"max_repairs":0}"#,
            "result",
        ),
        (2, "open", generate, "result"),
        (1, "call", r#"{"type":"member_ready","index":0}"#, "result"),
        (2, "call", submit, "result"),
        (1, "call", submit, "rejected"),
        (
            2,
            "call",
            r#"{"type":"inspected","verdict":"passed"}"#,
            "result",
        ),
        (1, "close", "", "rejected"),
        (2, "close", "", "closed"),
        (2, "call", generate, "rejected"),
    ]);
    assert_eq!(
        events[0],
        json!({"type":"draft_member","index":0,"repair":false})
    );
    assert_eq!(events[1]["type"], "draft");
    assert_eq!(
        events[2],
        json!({"type":"draft_member","index":1,"repair":false})
    );
    assert_eq!(events[3], json!({"type":"verify","source":"sample"}));
    assert_eq!(events[5], json!({"type":"complete"}));
}

#[test]
fn cancel_drops_pending_bytes_without_interrupting_a_second_provider() {
    let inference = r#"{"type":"inference","settings":{"provider":"ollama","capacity":4096,"limit":512,"supported":true,"structured":false,"preview":false,"threads":null}}"#;
    let data = |chunk: &str| json!({"type":"provider_data","chunk":chunk}).to_string();
    let events = transcript(&[
        (1, "open", inference, "result"),
        (2, "open", inference, "result"),
        (
            1,
            "call",
            &data(r#"{"message":{"content":"cancelled"#),
            "result",
        ),
        (2, "call", &data(r#"{"message":{"content":"kept"#), "result"),
        (1, "cancel", "", "cancelled"),
        (1, "call", r#"{"type":"provider_end"}"#, "rejected"),
        (2, "call", &data("\"},\"done\":true}\n"), "result"),
        (2, "close", "", "closed"),
    ]);
    assert_eq!(
        events[2],
        json!({"type":"provider_events","events":[],"outcome":null})
    );
    assert_eq!(events[6]["events"], json!([{"kind":"text","text":"kept"}]));
    assert_eq!(events[6]["outcome"]["status"], "done");
}

#[test]
fn invalid_events_reject_one_channel_without_echo_or_resurrection() {
    for bad in [
        "",
        "null",
        "[]",
        "123",
        r#""private""#,
        r#"{"type":"ping","type":"ping"}"#,
        r#"{"type":"ping","path":"private"}"#,
        r#"{"type":"unknown","secret":"private"}"#,
        r#"{"type":"provider_end"}"#,
        r#"{"type":"begin_set","count":2,"count":3,"max_repairs":0}"#,
    ] {
        transcript(&[
            (1, "open", PING, "result"),
            (2, "open", PING, "result"),
            (1, "call", bad, "rejected"),
            (1, "call", PING, "rejected"),
            (2, "call", PING, "result"),
            (6, "open", bad, "rejected"),
            (2, "close", "", "closed"),
        ]);
    }
}

#[test]
fn channel_ids_and_lifecycle_are_strict() {
    transcript(&[
        (0, "open", PING, "rejected"),
        (7, "open", PING, "rejected"),
        (3, "open", PING, "result"),
        (3, "open", PING, "rejected"),
        (3, "call", PING, "rejected"),
        (6, "open", PING, "result"),
        (6, "close", "null", "rejected"),
        (6, "close", "", "rejected"),
        (9, "open", PING, "result"),
        (9, "cancel", PING, "rejected"),
        (9, "call", PING, "rejected"),
        (12, "open", PING, "result"),
        (12, "cancel", "", "cancelled"),
        (12, "open", PING, "rejected"),
        (12, "cancel", "", "rejected"),
    ]);
}

#[test]
fn only_live_channels_count_toward_capacity() {
    let mut steps: Vec<_> = (1..=32).map(|id| (id, "open", PING, "result")).collect();
    steps.extend([
        (33, "open", PING, "rejected"),
        (1, "call", PING, "result"),
        (32, "close", "", "closed"),
        (36, "open", PING, "result"),
        (1, "cancel", "", "cancelled"),
        (38, "open", PING, "result"),
        (38, "call", "null", "rejected"),
        (40, "open", PING, "result"),
        (41, "open", PING, "rejected"),
    ]);
    transcript(&steps);
}

#[test]
fn invalid_envelopes_fail_closed_with_static_diagnostics() {
    for bad in [
        FIRST.to_owned(),
        FIRST.replacen("\"seq\":1", "\"seq\":3", 1),
        FIRST.replace("\"v\":2", "\"v\":1"),
        FIRST.replace("\"channel\":1", "\"channel\":1,\"channel\":1"),
        FIRST.replace("\"op\":\"open\"", "\"op\":{\"open\":null}"),
        FIRST.replace("\"op\":\"open\"", "\"op\":0"),
        FIRST.replace("\"op\":\"open\"", "\"op\":\"private\""),
        FIRST.replace("\"channel\":1,", ""),
        FIRST.replace("\"channel\":1", "\"channel\":-1"),
        FIRST.replace("\"channel\":1", "\"channel\":4294967296"),
        FIRST.replace("\"channel\":1", "\"channel\":1,\"extra\":\"private\""),
        FIRST.replace("\"event\":", "\"event\":null,\"event\":"),
        "[2,1,1,\"open\",{\"type\":\"ping\"}]".to_owned(),
        "{\"v\":2,\"private\":".to_owned(),
    ] {
        let input = if bad == FIRST {
            bad
        } else {
            format!("{bad}\n")
        };
        let output = run("serve", input.as_bytes());
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert_eq!(output.stderr, DIAGNOSTIC);
    }
    let output = run("serve", format!("{FIRST}\n{FIRST}\n").as_bytes());
    assert!(!output.status.success());
    assert_eq!(output.stdout, format!("{PONG}\n").as_bytes());
    assert_eq!(output.stderr, DIAGNOSTIC);
}

#[test]
fn frame_boundary_is_shared_with_stdio_v1() {
    let first = r#"{"v":1,"seq":1,"event":{"type":"ping"}}"#;
    let pong = r#"{"v":1,"seq":1,"event":{"type":"pong"}}"#;
    for (mode, line, expected) in [("stdio", first, pong), ("serve", FIRST, PONG)] {
        let mut frame = line.as_bytes().to_vec();
        frame.resize(256 * 1024, b' ');
        frame.push(b'\n');
        let output = run(mode, &frame);
        assert!(output.status.success() && output.stderr.is_empty());
        assert_eq!(output.stdout, format!("{expected}\n").as_bytes());
        frame.insert(1, b' ');
        let output = run(mode, &frame);
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert_eq!(output.stderr, DIAGNOSTIC);
    }
}
