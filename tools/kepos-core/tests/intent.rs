//! Test the public JSON contract and the same controller used by local hosts.
use kepos_core::protocol::{Engine, Request};
use serde_json::{Value, from_value, json, to_value};

fn exchange(engine: &mut Engine, event: Value) -> Option<Value> {
    engine
        .handle(from_value(event).unwrap())
        .map(|r| to_value(r).unwrap())
}
fn resolve(action: Value) -> Value {
    json!({"type":"resolve_intent","probe":{"strategy":"repair","max_repairs":2,
        "action":action,"target":"none","recovery":"absent","previous":true}})
}
fn vote(decision: &str) -> Value {
    json!({"type":"confirm_intent","decision":decision})
}
fn observe(seq: u8, observation: Value) -> Value {
    json!({"type":"observed_step","seq":seq,"observation":observation})
}

#[test]
fn retry_can_narrow_but_never_expand_a_previous_launch_limit() {
    for current in [true, false] {
        for old in ["check_allowed", "draft_only"] {
            for clause in [
                json!({"kind":"repeat","check":current}),
                json!({"kind":"edit","named":false,"check":current,"reply":"launch"}),
            ] {
                let mut event = resolve(clause);
                event["probe"]["recovery"] = json!(old);
                let mut engine = Engine::default();
                let expected = current && old == "check_allowed";
                let choice = exchange(&mut engine, event).unwrap();
                assert_eq!(choice["operation"], "create");
                assert_eq!(choice["retry"], true);
                assert_eq!(choice["check"], expected);
                let start = exchange(&mut engine, vote("create")).unwrap();
                assert_eq!(start["step"], "bind");
                assert_eq!(start["plan"]["check"], expected);
                assert_eq!(start["plan"]["max_repairs"], 2);
                assert_eq!(
                    exchange(
                        &mut engine,
                        observe(1, json!({"kind":"bound","runnable":true}))
                    )
                    .unwrap()["step"],
                    "draft"
                );
                let next = exchange(
                    &mut engine,
                    observe(2, json!({"kind":"validated","valid":true})),
                )
                .unwrap();
                if expected {
                    assert_eq!(next["step"], "verify")
                } else {
                    assert_eq!(next["check"], "skipped")
                }
            }
        }
    }
}

#[test]
fn no_recovery_for_tracebacks_conditions_or_absent_turns() {
    for action in [
        json!({"kind":"diagnostic","check":false,"reply":"cause"}),
        json!({"kind":"conditional","named":true}),
    ] {
        let diagnostic = action["kind"] == "diagnostic";
        let mut engine = Engine::default();
        let mut event = resolve(action);
        event["probe"]["recovery"] = json!("check_allowed");
        let intent = exchange(&mut engine, event).unwrap();
        assert_eq!(intent["operation"], "edit");
        assert_eq!(intent["retry"], false);
        assert_eq!(intent["traceback"], diagnostic);
        let plan = exchange(&mut engine, vote("edit")).unwrap();
        assert_eq!(
            plan["plan"]["history_pairs"],
            if diagnostic { 0 } else { 3 }
        );
        let next = exchange(
            &mut engine,
            observe(1, json!({"kind":"bound","runnable":true})),
        )
        .unwrap();
        assert_eq!(next["step"], if diagnostic { "draft" } else { "probe" });
    }
    let mut event = resolve(json!({"kind":"repeat","check":true}));
    event["probe"]["previous"] = json!(false);
    event["probe"]["recovery"] = json!("check_allowed");
    assert_eq!(
        exchange(&mut Engine::default(), event).unwrap()["reason"],
        "retry"
    );
}

#[test]
fn ambiguous_targets_close_before_the_router() {
    for (action, target, reason) in [
        (json!({"kind":"unclear"}), "matched", "action"),
        (json!({"kind":"list"}), "matched", "attachment"),
        (json!({"kind":"run","named":true}), "conflict", "attachment"),
        (json!({"kind":"run","named":false}), "none", "program"),
        (
            json!({"kind":"conditional","named":false}),
            "none",
            "program",
        ),
        (json!({"kind":"repeat","check":true}), "none", "missing"),
        (
            json!({"kind":"edit","named":false,"check":true,"reply":"overview"}),
            "none",
            "missing",
        ),
    ] {
        let mut engine = Engine::default();
        let mut request = resolve(action);
        request["probe"]["target"] = json!(target);
        assert_eq!(
            exchange(&mut engine, request),
            Some(json!({"type":"clarify","reason":reason}))
        );
        assert!(exchange(&mut engine, vote("run")).is_none());
    }
}

#[test]
fn a_router_cannot_change_strategy_action_or_condition() {
    let start = || resolve(json!({"kind":"conditional","named":true}));
    let replacement = json!({"type":"begin_work","condition":"always","task":{"strategy":"repair","max_repairs":5,"target":"none","operation":"edit","decision":"edit","run":true,"traceback":false,"retry":false}});
    for attack in [
        vote("create"),
        vote("run"),
        start(),
        replacement,
        json!({"type":"begin_review","strategy":"repair","max_repairs":3,"count":2}),
        json!({"type":"begin_set","count":2,"max_repairs":1}),
    ] {
        let mut engine = Engine::default();
        exchange(&mut engine, start()).unwrap();
        assert!(exchange(&mut engine, attack).is_none());
        assert!(exchange(&mut engine, vote("edit")).is_none());
    }
    let mut engine = Engine::default();
    exchange(&mut engine, start()).unwrap();
    assert_eq!(
        exchange(&mut engine, vote("chat")),
        Some(json!({"type":"declined"}))
    );
    assert!(exchange(&mut engine, vote("edit")).is_none());
}

#[test]
fn the_vote_and_probe_cannot_carry_paths_or_replacement_settings() {
    for bad in [
        json!({"type":"confirm_intent","decision":"create","run":true}),
        json!({"type":"confirm_intent","decision":{"run":null}}),
        resolve(json!({"kind":"create","check":false,"reply":"standard","name":"file.py"})),
        resolve(json!({"kind":"list","check":true})),
        resolve(json!({"kind":"edit","check":true,"named":false,"reply":{"launch":null}})),
    ] {
        assert!(from_value::<Request>(bad).is_err());
    }
    for max in [0, 6] {
        let mut bad = resolve(json!({"kind":"list"}));
        bad["probe"]["max_repairs"] = json!(max);
        let mut engine = Engine::default();
        assert!(exchange(&mut engine, bad).is_none());
        assert!(exchange(&mut engine, resolve(json!({"kind":"list"}))).is_none());
    }
}
