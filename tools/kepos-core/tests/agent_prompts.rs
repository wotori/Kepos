//! Public protocol, including the same state transitions used by embedded clients.
use kepos_core::protocol::{Engine, Request};
use serde_json::{Value, json};

fn send(engine: &mut Engine, msg: Value) -> Option<Value> {
    engine
        .handle(serde_json::from_value(msg).unwrap())
        .map(|r| serde_json::to_value(r).unwrap())
}
fn launch() -> Value {
    json!({"type":"generate_guided","purpose":"create","strategy":"repair","max_repairs":1,
        "profile":"compact-v1","style":"general","diagnostic":false})
}

#[test]
fn the_router_cannot_choose_another_file_action_or_change_its_plan() {
    for (action, tool) in [
        (json!({"kind":"conditional","named":true}), "edit"),
        (
            json!({"kind":"diagnostic","check":true,"reply":"cause"}),
            "edit",
        ),
        (
            json!({"kind":"create","check":false,"reply":"standard"}),
            "create",
        ),
        (json!({"kind":"run","named":true}), "run"),
        (json!({"kind":"list"}), "list"),
    ] {
        for preview in [true, false] {
            let mut e = Engine::default();
            let ready=send(&mut e,json!({"type":"resolve_intent","probe":{"action":action,"target":"none","recovery":"absent","previous":false,"strategy":"repair","max_repairs":1}})).unwrap();
            assert_eq!(ready["operation"], tool);
            let prompt = send(&mut e, json!({"type":"route_prompt","preview":preview})).unwrap();
            assert_eq!(prompt["properties"]["tool"]["enum"], json!(["chat", tool]));
            let plan = preview && matches!(tool, "create" | "edit");
            assert_eq!(prompt["limit"], if plan { 128 } else { 64 });
            assert_eq!(prompt["properties"].get("plan").is_some(), plan);
            assert!(!prompt["instruction"].as_str().unwrap().contains("{{"));
            if action["kind"] == "conditional" {
                assert!(
                    prompt["instruction"]
                        .as_str()
                        .unwrap()
                        .contains("только при ошибке")
                );
            }
            let wrong = if tool == "create" { "edit" } else { "create" };
            assert!(send(&mut e, json!({"type":"confirm_intent","decision":wrong})).is_none());
        }
    }
}

#[test]
fn instructions_only_once_for_a_resolved_action_before_admission() {
    let msg = json!({"type":"route_prompt","preview":false});
    let resolve = json!({"type":"resolve_intent","probe":{"action":{"kind":"list"},"target":"none","recovery":"absent","previous":false,"strategy":"once","max_repairs":1}});
    let mut e = Engine::default();
    assert!(send(&mut e, msg.clone()).is_none());
    assert!(send(&mut e, resolve.clone()).is_none());
    for first in [
        msg.clone(),
        json!({"type":"admit","probe":{"calls":0,"max_calls":12,"output":0,"max_output":1024,"requested":64,"power_limit":128}}),
    ] {
        let mut e = Engine::default();
        send(&mut e, resolve.clone()).unwrap();
        send(&mut e, first).unwrap();
        assert!(send(&mut e, msg.clone()).is_none());
        assert!(send(&mut e, json!({"type":"confirm_intent","decision":"list"})).is_none());
    }
}

#[test]
fn generation_keeps_its_profile_and_supplies_the_correct_context_for_each_part() {
    let mut e = Engine::default();
    let first = send(&mut e, launch()).unwrap();
    let next = send(
        &mut e,
        json!({"type":"submit","raw":"{\"source\":\"first\\npartial","truncated":true}),
    )
    .unwrap();
    assert_eq!(next["checkpoint"]["tail"], "first\n");
    let last = send(
        &mut e,
        json!({"type":"submit","raw":"{\"source\":\"second\"}","truncated":false}),
    )
    .unwrap();
    assert_eq!(last["source"], "first\nsecond");
    let repair = send(&mut e, json!({"type":"inspected","verdict":"failed"})).unwrap();
    for state in [&first, &next, &repair] {
        let guide = &state["guide"];
        assert_eq!(guide["profile"], "compact-v1");
        assert_eq!(guide["request_last"], true);
        assert_eq!(guide["include_history"], state["part"] == 1);
        assert_eq!(guide["properties"], json!({"source":{"type":"string"}}));
        assert!(!guide["instruction"].as_str().unwrap().contains("{{"));
    }
    assert!(
        repair["guide"]["instruction"]
            .as_str()
            .unwrap()
            .contains("diagnostic")
    );
    assert!(
        next["guide"]["instruction"]
            .as_str()
            .unwrap()
            .contains("checkpoint.tail")
    );
    assert_eq!(send(&mut e, launch()).unwrap()["code"], "invalid_state");
}

#[test]
fn malformed_profile_unknown_capabilities_and_inconsistent_styles_are_rejected() {
    for (key, value) in [
        ("profile", json!("custom")),
        ("style", json!({"game":null})),
        ("style", json!(0)),
        ("instruction", json!("arbitrary")),
        ("diagnostic", json!("raw")),
        ("path", json!("other")),
    ] {
        let mut msg = launch();
        msg[key] = value;
        assert!(serde_json::from_value::<Request>(msg).is_err());
    }
    for (purpose, style) in [
        ("member", "game_probe"),
        ("edit", "game_probe"),
        ("create", "traceback"),
    ] {
        let mut msg = launch();
        msg["purpose"] = json!(purpose);
        msg["style"] = json!(style);
        assert_eq!(
            send(&mut Engine::default(), msg).unwrap()["code"],
            "invalid_style"
        );
    }
}

#[test]
fn legacy_events_keep_their_shape_and_guided_games_keep_behavioral_constraints() {
    let legacy = send(
        &mut Engine::default(),
        json!({"type":"generate","purpose":"create","strategy":"once","max_repairs":0}),
    )
    .unwrap();
    assert_eq!(
        legacy,
        json!({"type":"draft","attempt":0,"part":1,"invalid":false,"checkpoint":null})
    );
    for profile in ["classic-v1", "compact-v1"] {
        let mut msg = launch();
        msg["profile"] = json!(profile);
        msg["style"] = json!("game_probe");
        let answer = send(&mut Engine::default(), msg).unwrap();
        let text = answer["guide"]["instruction"].as_str().unwrap();
        for phrase in ["curses.wrapper", "После d", "после q", "WASD"] {
            assert!(text.contains(phrase));
        }
    }
}
