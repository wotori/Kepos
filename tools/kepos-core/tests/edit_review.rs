use kepos_core::protocol::{Engine, Request};
use serde_json::{Value, json};

fn send(e: &mut Engine, msg: Value) -> Value {
    serde_json::to_value(e.handle(serde_json::from_value(msg).unwrap()).unwrap()).unwrap()
}
fn draft() -> Engine {
    let mut e = Engine::default();
    let pack = include_str!("../packs/code.json");
    assert_eq!(
        send(&mut e, json!({"type":"configure_skills","manifest":pack}))["type"],
        "skill_catalog"
    );
    assert_eq!(
        send(&mut e, json!({"type":"enable_review","parallel":true}))["type"],
        "review_enabled"
    );
    let source = "# private\nfn demo() {\n    f(4); // 🌱\n}\n# secret";
    assert_eq!(
        send(
            &mut e,
            json!({"type":"start","source":source,"at":1,"max_repairs":1})
        )["type"],
        "observe"
    );
    assert_eq!(send(&mut e, patch(0, "4", "5"))["type"], "verify");
    e
}
fn patch(revision: u8, old: &str, new: &str) -> Value {
    json!({"type":"replace_exact","revision":revision,"old":old,"new":new,"more":false})
}
fn plan(revision: u8) -> Value {
    json!({"type":"review_draft","revision":revision,"budget":{"calls":2,"max_calls":4,"output":7,"max_output":102,"power_limit":128}})
}
fn votes(revision: u8, a: &str, b: &str) -> Value {
    json!({"type":"review_votes","revision":revision,"votes":[{"role":"intent","verdict":a},{"role":"regression","verdict":b}]})
}
fn check(revision: u8, passed: bool) -> Value {
    json!({"type":"checked","revision":revision,"passed":passed,"at":0})
}

#[test]
fn one_revision_one_join_and_a_separate_host_check() {
    let mut e = draft();
    let response = send(&mut e, plan(1));
    let p = &response["plan"];
    assert_eq!(
        p["changes"],
        json!([{"line":3,"before":"    f(4); // 🌱","after":"    f(5); // 🌱"}])
    );
    assert_eq!(p["parallel"], true);
    assert_eq!(p["limit"], 47);
    assert_eq!(p["jobs"][0]["role"], "intent");
    assert_eq!(p["jobs"][1]["role"], "regression");
    assert_eq!(
        send(&mut e, votes(1, "ok", "ok")),
        json!({"type":"review_decision","revision":1,"issue":null})
    );
    assert_eq!(send(&mut e, check(1, true))["type"], "complete");
    assert_eq!(send(&mut e, check(1, true))["code"], "closed");
}

#[test]
fn no_bypass_replay_role_swap_or_stale_revision() {
    let mut duplicate = votes(1, "ok", "ok");
    duplicate["votes"][1]["role"] = json!("intent");
    for invalid in [
        duplicate,
        votes(1, "syntax", "ok"),
        votes(1, "wrong_change", "missing_change"),
        votes(0, "ok", "ok"),
        plan(1),
        check(1, true),
        check(1, false),
        patch(1, "5", "6"),
    ] {
        let mut e = draft();
        send(&mut e, plan(1));
        assert_eq!(send(&mut e, invalid)["type"], "failed");
        assert_eq!(send(&mut e, votes(1, "ok", "ok"))["code"], "closed");
    }
    for invalid in [check(1, true), votes(1, "ok", "ok"), plan(0)] {
        assert_eq!(send(&mut draft(), invalid)["type"], "failed");
    }
    let mut e = draft();
    send(&mut e, plan(1));
    send(&mut e, votes(1, "ok", "regression"));
    assert_eq!(send(&mut e, check(1, true))["code"], "review_required");
    let mut injected = votes(1, "ok", "ok");
    injected["votes"][0]["command"] = json!("other");
    assert!(serde_json::from_value::<Request>(injected).is_err());
}

#[test]
fn a_repair_needs_fresh_votes_and_includes_earlier_changes() {
    let mut e = draft();
    send(&mut e, plan(1));
    assert_eq!(
        send(&mut e, votes(1, "missing_change", "syntax"))["issue"],
        "missing_change"
    );
    assert_eq!(send(&mut e, check(1, false))["repairs"], 1);
    assert_eq!(send(&mut e, patch(1, "5", "6"))["revision"], 2);
    let mut next = plan(2);
    next["budget"]["calls"] = json!(5);
    next["budget"]["max_calls"] = json!(7);
    let result = send(&mut e, next);
    assert_eq!(
        result["plan"]["changes"],
        json!([{"line":3,"before":"    f(4); // 🌱","after":"    f(6); // 🌱"}])
    );
    assert_eq!(
        send(&mut e, votes(2, "ok", "ok"))["type"],
        "review_decision"
    );
    assert_eq!(send(&mut e, check(2, false))["code"], "check_failed");
}

#[test]
fn admission_reserves_both_calls_before_returning_any_source() {
    for (field, val) in [
        ("calls", 3),
        ("max_calls", 13),
        ("power_limit", 23),
        ("output", 55),
        ("max_output", 32769),
        ("calls", u64::MAX),
    ] {
        let mut event = plan(1);
        event["budget"][field] = json!(val);
        assert_eq!(
            send(&mut draft(), event),
            json!({"type":"failed","code":"review_budget"})
        );
    }
}

#[test]
fn whole_line_edits_do_not_include_the_next_line_and_large_changes_fail_closed() {
    for replacement in ["new\n", "", &"🌱".repeat(2050)] {
        let mut e = Engine::default();
        send(&mut e, json!({"type":"enable_review","parallel":false}));
        send(
            &mut e,
            json!({"type":"start","source":"unrelated\nold\nprivate\n","max_repairs":0,"at":1}),
        );
        let event = send(&mut e, patch(0, "old\n", replacement));
        if replacement.len() > 4096 {
            assert_eq!(event["code"], "review_too_large");
            continue;
        }
        let result = send(&mut e, plan(1));
        assert_eq!(result["plan"]["parallel"], false);
        assert_eq!(
            result["plan"]["changes"],
            json!([{"line":2,"before":"old\n","after":replacement}])
        );
    }
}
