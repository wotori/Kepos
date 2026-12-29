//! Contract tests also run from the standalone crate with no Kepos host.
use kepos_core::protocol::{Engine, Request};
use kepos_core::skills::catalog;
use serde_json::{Value, json};
use std::process::Command;

fn send(engine: &mut Engine, event: Value) -> Option<Value> {
    let request = serde_json::from_value(event).unwrap();
    engine
        .handle(request)
        .map(|response| serde_json::to_value(response).unwrap())
}

fn start() -> Engine {
    let mut engine = Engine::default();
    let result = send(
        &mut engine,
        json!({"type":"start","source":"a = 1\r\nb = 2\r\n","at":1,"max_repairs":1}),
    )
    .unwrap();
    assert_eq!(result["type"], "observe");
    engine
}

fn invoke(action: &str, old: &str, new: &str, revision: u8) -> Value {
    json!({"type":"invoke","revision":revision,"call":{"action":action,"start":0,"end":0,"old":old,"new":new}})
}

#[test]
fn discovery_agrees_across_hosts_and_precedes_the_draft() {
    let document = catalog();
    let cli = Command::new(env!("CARGO_BIN_EXE_kepos-core"))
        .arg("skills")
        .output()
        .unwrap();
    assert!(cli.status.success() && cli.stderr.is_empty());
    assert_eq!(
        serde_json::from_slice::<Value>(&cli.stdout).unwrap(),
        document
    );
    let mut engine = Engine::default();
    assert_eq!(
        send(&mut engine, json!({"type":"skills"})).unwrap(),
        document
    );
    assert_eq!(document["scope"], "draft");
    assert_eq!(document["version"], 1);
    let actions = &document["input"]["properties"]["action"]["enum"];
    assert_eq!(
        actions,
        &json!([
            "read_range",
            "find_text",
            "replace_exact",
            "replace_more",
            "stop"
        ])
    );
    assert_eq!(
        document["skills"].as_array().unwrap().len(),
        actions.as_array().unwrap().len()
    );
    for (i, skill) in document["skills"].as_array().unwrap().iter().enumerate() {
        assert_eq!(skill["id"], actions[i]);
        assert!(!skill["usage"].as_str().unwrap().is_empty());
    }
    assert!(
        send(
            &mut engine,
            json!({"type":"start","source":"x","at":1,"max_repairs":0})
        )
        .is_some()
    );
    assert!(send(&mut engine, json!({"type":"skills"})).is_none());
}

#[test]
fn searches_see_the_latest_draft_and_cannot_approve_it() {
    let mut engine = start();
    let result = send(&mut engine, invoke("replace_more", "a = 1", "first = 1", 0)).unwrap();
    assert_eq!(result["revision"], 1);
    let result = send(&mut engine, invoke("find_text", "first", "", 1)).unwrap();
    assert_eq!(result["revision"], 1);
    assert!(result["issue"].is_null());
    assert_eq!(result["window"]["text"], "first = 1\r\nb = 2\r\n");
    let result = send(&mut engine, invoke("replace_exact", "b = 2", "last = 2", 1)).unwrap();
    assert_eq!(
        result,
        json!({"type":"verify","revision":2,"source":"first = 1\r\nlast = 2\r\n"})
    );
    assert_eq!(
        send(&mut engine, invoke("find_text", "last", "", 2)).unwrap()["code"],
        "check_required"
    );
}

#[test]
fn model_input_cannot_supply_host_facts_or_non_editor_operations() {
    for key in [
        "path",
        "revision",
        "checked",
        "command",
        "passed",
        "max_repairs",
    ] {
        let mut event = invoke("find_text", "a", "", 0);
        event["call"][key] = json!("extra");
        assert!(serde_json::from_value::<Request>(event).is_err());
    }
    for (request, code) in [
        (invoke("checked", "", "", 0), "invalid_skill"),
        (invoke("find_text", "a", "replacement", 0), "invalid_skill"),
        (invoke("find_text", "b", "", 1), "stale_revision"),
        (invoke("stop", "", "", 0), "stopped"),
        (
            invoke("replace_more", "a", &"🌱".repeat(8193), 0),
            "invalid_skill",
        ),
    ] {
        let mut engine = start();
        assert_eq!(
            send(&mut engine, request).unwrap(),
            json!({"type":"failed","code":code})
        );
        assert_eq!(
            send(&mut engine, invoke("find_text", "a", "", 0)).unwrap()["code"],
            "closed"
        );
    }
}

#[test]
fn switching_input_formats_does_not_reset_retry_guards() {
    for start_line in [0, 1] {
        let mut engine = start();
        let event = json!({"type":"find_text","revision":0,"needle":"missing","start":start_line});
        assert_eq!(send(&mut engine, event).unwrap()["issue"], "not_found");
        assert_eq!(
            send(&mut engine, invoke("find_text", "missing", "", 0)).unwrap()["code"],
            "no_progress"
        );
    }
    let mut engine = start();
    let limit = catalog()["limits"]["steps"].as_u64().unwrap();
    for i in 0..limit {
        assert_eq!(
            send(
                &mut engine,
                invoke("find_text", &format!("missing{i}"), "", 0)
            )
            .unwrap()["issue"],
            "not_found"
        );
    }
    assert_eq!(
        send(&mut engine, invoke("replace_exact", "a", "b", 0)).unwrap()["code"],
        "step_limit"
    );
}
